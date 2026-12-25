import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, Pencil } from 'lucide-react'
import {
  Button,
  CapsuleBadge,
  Dialog,
  Eyebrow,
  Select,
  Textarea,
  Tooltip,
  type SelectOption,
} from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import {
  repoInteractiveRebasePreview,
  type InteractiveRebaseAction,
  type InteractiveRebasePlanEntry,
  type InteractiveRebasePreview,
} from '@/lib/tauri'
import { cn } from '@/lib/utils'
import {
  buildCombinedSquashMessage,
  buildInitialInteractivePlan,
  buildInteractiveRebaseEntries,
  computeInteractiveRebaseStats,
  findOldestKeptIndex,
  getInteractiveRebaseBlockReason,
  hasIncomingSquashes,
  moveInteractivePlanItem,
  normalizeInteractivePlan,
  type InteractivePlanRow,
  type InteractiveRebaseRequest,
} from './rebase-helpers'

export interface InteractiveRebaseDialogProps {
  open: boolean
  repoPath: string | null
  request: InteractiveRebaseRequest | null
  isDetached: boolean
  hasInProgressOp: boolean
  mutating: boolean
  onClose: () => void
  onSubmit: (params: {
    baseHash: string | null
    isRoot: boolean
    entries: InteractiveRebasePlanEntry[]
    autostash: boolean
    stats: ReturnType<typeof computeInteractiveRebaseStats>
  }) => Promise<boolean>
}

function InteractiveTopologyDiagram({
  ariaLabel,
  beforeCount,
  afterCount,
}: {
  ariaLabel: string
  beforeCount: number
  afterCount: number
}) {
  const bShown = Math.min(Math.max(beforeCount, 1), 6)
  const aShown = Math.min(Math.max(afterCount, 1), 6)
  const beforeEnd = 16 + (bShown - 1) * 20
  const afterStart = 204
  const afterEnd = afterStart + (aShown - 1) * 24

  return (
    <div className="flex items-center justify-between gap-3 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] px-3.5 py-2">
      <svg
        viewBox="0 0 360 40"
        className="h-10 w-full max-w-[360px]"
        role="img"
        aria-label={ariaLabel}
      >
        <line
          x1="16"
          y1="20"
          x2={beforeEnd}
          y2="20"
          stroke="var(--chart-1)"
          strokeWidth="1.6"
        />
        {Array.from({ length: bShown }).map((_, idx) => (
          <circle
            key={`b-${idx}`}
            cx={16 + idx * 20}
            cy="20"
            r="3.8"
            fill={idx === 0 ? 'var(--chart-1)' : 'var(--surface)'}
            stroke="var(--chart-1)"
            strokeWidth="1.6"
          />
        ))}
        <text x="166" y="24" fill="var(--text-tertiary)" fontSize="12">
          →
        </text>
        <line
          x1={afterStart}
          y1="20"
          x2={afterEnd}
          y2="20"
          stroke="var(--chart-2)"
          strokeWidth="1.6"
        />
        {Array.from({ length: aShown }).map((_, idx) => (
          <circle
            key={`a-${idx}`}
            cx={afterStart + idx * 24}
            cy="20"
            r="4"
            fill="var(--chart-2)"
            stroke="var(--surface)"
            strokeWidth="1.4"
          />
        ))}
      </svg>
      <span className="type-meta-mono shrink-0 tabular-nums text-[var(--text-secondary)]">
        {beforeCount} → {afterCount}
      </span>
    </div>
  )
}

function buildSeededInteractivePlan(
  preview: InteractiveRebasePreview,
  squashHeadHash?: string,
): { rows: InteractivePlanRow[]; initialEditingHash: string | null } {
  const initialRows = buildInitialInteractivePlan(preview, squashHeadHash)
  if (!squashHeadHash || initialRows.length === 0) {
    return { rows: initialRows, initialEditingHash: null }
  }
  const oldestIdx = findOldestKeptIndex(initialRows)
  if (oldestIdx !== -1 && hasIncomingSquashes(initialRows, oldestIdx).hasSquash) {
    const combined = buildCombinedSquashMessage(initialRows, oldestIdx)
    const seededRows = initialRows.map((row, idx) =>
      idx === oldestIdx
        ? { ...row, customTitle: combined.title, customBody: combined.body }
        : row,
    )
    return {
      rows: seededRows,
      initialEditingHash: seededRows[oldestIdx].commit.hash,
    }
  }
  return {
    rows: initialRows,
    initialEditingHash: initialRows[initialRows.length - 1].commit.hash,
  }
}

/**
 * 交互式变基编排弹窗（Mono 2.0 `size="xl"` 800px、`24px` 圆角）：
 * - 视觉顺序对齐历史时间轴（最新 `HEAD` 在上，区间起点在底）；
 * - 支持上下重排、`Pick / Reword / Squash / Fixup / Drop`、一键全压缩/全部保留/重置；
 * - 支持 `Reword` 与 `Squash` 目标提交前置行内展开标题/正文编辑，确保执行过程零弹窗打断；
 * - 含合并提交阻断、已推送历史重写警告、脏工作区 `--autostash` 护栏与拓扑对比条。
 */
export function InteractiveRebaseDialog({
  open,
  repoPath,
  request,
  isDetached,
  hasInProgressOp,
  mutating,
  onClose,
  onSubmit,
}: InteractiveRebaseDialogProps) {
  const { t } = useI18n()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const lastRequestRef = useRef<InteractiveRebaseRequest | null>(null)
  if (request) {
    lastRequestRef.current = request
  }
  const displayRequest = request ?? lastRequestRef.current

  const [preview, setPreview] = useState<InteractiveRebasePreview | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [rows, setRows] = useState<InteractivePlanRow[]>([])
  const [editingHash, setEditingHash] = useState<string | null>(null)
  const [autostash, setAutostash] = useState(false)
  const seqRef = useRef(0)

  useEffect(() => {
    if (!open || !repoPath || !request) {
      seqRef.current += 1
      return
    }

    setPreview(null)
    setRows([])
    setEditingHash(null)
    setAutostash(false)
    setLoadError(null)
    setLoading(true)

    const seq = ++seqRef.current
    void repoInteractiveRebasePreview(repoPath, request.startCommitHash)
      .then((res) => {
        if (seqRef.current !== seq) return
        setPreview(res)
        const seeded = buildSeededInteractivePlan(res, request.squashHeadHash)
        setRows(seeded.rows)
        setEditingHash(seeded.initialEditingHash)
      })
      .catch((err) => {
        if (seqRef.current !== seq) return
        setLoadError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (seqRef.current === seq) {
          setLoading(false)
        }
      })
  }, [open, repoPath, request])

  const stats = useMemo(() => computeInteractiveRebaseStats(rows), [rows])
  const oldestKeptIdx = useMemo(() => findOldestKeptIndex(rows), [rows])
  const blockReason = getInteractiveRebaseBlockReason({
    preview,
    stats,
    autostash,
    isDetached,
    hasInProgressOp,
  })

  const canSubmit =
    Boolean(request && preview) &&
    !loading &&
    !loadError &&
    !mutating &&
    blockReason === null

  const allActionOptions = useMemo<SelectOption[]>(
    () => [
      { value: 'pick', label: t('irebase.action.pick') },
      { value: 'reword', label: t('irebase.action.reword') },
      { value: 'squash', label: t('irebase.action.squash') },
      { value: 'fixup', label: t('irebase.action.fixup') },
      { value: 'drop', label: t('irebase.action.drop') },
    ],
    [t],
  )

  const oldestActionOptions = useMemo<SelectOption[]>(
    () => [
      { value: 'pick', label: t('irebase.action.pick') },
      { value: 'reword', label: t('irebase.action.reword') },
      { value: 'drop', label: t('irebase.action.drop') },
    ],
    [t],
  )

  const handleActionChange = (idx: number, nextAction: InteractiveRebaseAction) => {
    setRows((prev) => {
      const updated = normalizeInteractivePlan(
        prev.map((item, i) => (i === idx ? { ...item, action: nextAction } : item)),
      )
      const targetRow = updated[idx]
      if (targetRow && nextAction === 'reword') {
        setEditingHash(targetRow.commit.hash)
      }
      return updated
    })
  }

  const handleOpenMessageEditor = (idx: number) => {
    const row = rows[idx]
    if (!row) return
    const hash = row.commit.hash
    if (editingHash === hash) {
      setEditingHash(null)
      return
    }
    if (!row.messageEdited) {
      const incoming = hasIncomingSquashes(rows, idx)
      if (incoming.hasSquash) {
        const combined = buildCombinedSquashMessage(rows, idx)
        setRows((prev) =>
          prev.map((item, i) =>
            i === idx
              ? {
                  ...item,
                  customTitle: combined.title,
                  customBody: combined.body,
                }
              : item,
          ),
        )
      }
    }
    setEditingHash(hash)
  }

  const handleSquashAll = () => {
    if (!preview) return
    const baseRows = buildInitialInteractivePlan(preview)
    if (baseRows.length === 0) return
    const oldest = baseRows.length - 1
    const squashed = baseRows.map((item, idx) => ({
      ...item,
      action: (idx === oldest ? 'pick' : 'squash') as InteractiveRebaseAction,
      messageEdited: false,
    }))
    const combined = buildCombinedSquashMessage(squashed, oldest)
    squashed[oldest] = {
      ...squashed[oldest],
      customTitle: combined.title,
      customBody: combined.body,
    }
    setRows(squashed)
    setEditingHash(squashed[oldest].commit.hash)
  }

  const handlePickAll = () => {
    if (!preview) return
    setRows(buildInitialInteractivePlan(preview))
    setEditingHash(null)
  }

  const handleReset = () => {
    if (!preview || !displayRequest) return
    const seeded = buildSeededInteractivePlan(preview, displayRequest.squashHeadHash)
    setRows(seeded.rows)
    setEditingHash(seeded.initialEditingHash)
  }

  const subtitleText = preview
    ? preview.isRoot
      ? t('irebase.dialog.subtitleRoot', { count: preview.commits.length })
      : t('irebase.dialog.subtitleBase', {
          base: preview.baseShortHash ?? preview.baseHash?.slice(0, 7) ?? '',
          count: preview.commits.length,
        })
    : displayRequest?.startShortHash
      ? t('irebase.dialog.subtitleLoading', { hash: displayRequest.startShortHash })
      : t('irebase.dialog.subtitleDefault')

  return (
    <Dialog
      open={open && displayRequest !== null}
      onOpenChange={(next) => {
        if (!next && !mutating) onClose()
      }}
      title={t('irebase.dialog.title')}
      description={subtitleText}
      size="xl"
      initialFocusRef={cancelRef}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <span className="type-meta text-[var(--text-tertiary)]">
            {t('irebase.dialog.reflogSafetyHint')}
          </span>
          <div className="flex items-center gap-2">
            <Button
              ref={cancelRef}
              variant="secondary"
              size="md"
              disabled={mutating}
              onClick={onClose}
            >
              {t('ui.cancel')}
            </Button>
            <Button
              variant="primary"
              size="md"
              isLoading={mutating}
              disabled={!canSubmit}
              onClick={() => {
                if (!preview) return
                const entries = buildInteractiveRebaseEntries(rows)
                void onSubmit({
                  baseHash: preview.baseHash,
                  isRoot: preview.isRoot,
                  entries,
                  autostash,
                  stats,
                }).then((ok) => {
                  if (ok) onClose()
                })
              }}
            >
              {t('irebase.dialog.confirmAction', { count: stats.resultCount })}
            </Button>
          </div>
        </div>
      }
    >
      {loading ? (
        <div className="flex min-h-[220px] items-center justify-center">
          <span className="type-compact text-[var(--text-tertiary)]">
            {t('irebase.dialog.loadingPreview')}
          </span>
        </div>
      ) : loadError ? (
        <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-4 py-3">
          <Eyebrow className="text-[var(--danger)]">ERROR</Eyebrow>
          <p className="type-compact text-[var(--text-primary)]">{loadError}</p>
        </div>
      ) : preview ? (
        <div className="space-y-3.5">
          {blockReason === 'merge-commits' && (
            <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3.5 py-2.5">
              <Eyebrow className="text-[var(--danger)]">MERGE COMMITS IN RANGE</Eyebrow>
              <p className="type-compact text-[var(--text-primary)]">
                {t('irebase.dialog.mergeCommitsBlocked', {
                  count: preview.mergeCommitCount,
                })}
              </p>
            </div>
          )}

          {blockReason === 'in-progress' && (
            <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-2.5">
              <Eyebrow className="text-[var(--warning)]">IN PROGRESS</Eyebrow>
              <p className="type-compact text-[var(--text-primary)]">
                {t('commitOp.common.inProgressBlocked')}
              </p>
            </div>
          )}

          {blockReason === 'detached' && (
            <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-2.5">
              <Eyebrow className="text-[var(--warning)]">DETACHED HEAD</Eyebrow>
              <p className="type-compact text-[var(--text-primary)]">
                {t('commitOp.common.detachedBlocked')}
              </p>
            </div>
          )}

          {/* 顶部实时统计与快捷编排工具条 */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <CapsuleBadge variant="subtle" mono>
                {t('irebase.dialog.summaryBadge', {
                  original: stats.originalCount,
                  result: stats.resultCount,
                })}
              </CapsuleBadge>
              <span className="type-meta text-[var(--text-tertiary)]">
                {t('irebase.dialog.directionHint')}
              </span>
            </div>

            <div className="flex items-center gap-1.5">
              <Button
                variant="secondary"
                size="sm"
                disabled={mutating || rows.length < 2}
                onClick={handleSquashAll}
              >
                {t('irebase.dialog.squashAllBtn')}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={mutating}
                onClick={handlePickAll}
              >
                {t('irebase.dialog.pickAllBtn')}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={mutating}
                onClick={handleReset}
              >
                {t('irebase.dialog.resetBtn')}
              </Button>
            </div>
          </div>

          {/* 编排清单（16px 圆角内嵌表） */}
          <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)]">
            {rows.map((row, idx) => {
              const isFirst = idx === 0
              const isLast = idx === rows.length - 1
              const isOldestKept = idx === oldestKeptIdx
              const isSquashed = row.action === 'squash' || row.action === 'fixup'
              const isDrop = row.action === 'drop'
              const incoming = hasIncomingSquashes(rows, idx)
              const canEditMsg = row.action === 'reword' || incoming.hasSquash
              const isEditing = canEditMsg && editingHash === row.commit.hash
              const options = isOldestKept ? oldestActionOptions : allActionOptions
              const displayTitle =
                row.messageEdited && row.customTitle.trim()
                  ? row.customTitle.trim()
                  : row.commit.subject

              return (
                <div
                  key={row.commit.hash}
                  className={cn(
                    'px-3 py-2.5 transition-[background-color,opacity] duration-150',
                    isDrop
                      ? 'bg-[var(--bg)] opacity-55'
                      : isSquashed
                        ? 'bg-[var(--surface-raised)]'
                        : 'bg-[var(--surface)]',
                  )}
                >
                  <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
                    <div className="flex shrink-0 items-center gap-0.5">
                      <Tooltip content={t('irebase.dialog.moveUpTooltip')} side="top">
                        <button
                          type="button"
                          disabled={mutating || isFirst}
                          aria-label={t('irebase.dialog.moveUpTooltip')}
                          onClick={() =>
                            setRows((prev) => moveInteractivePlanItem(prev, idx, idx - 1))
                          }
                          className="focus-ring inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] border border-[var(--border)] bg-[var(--surface)] text-[var(--text-secondary)] transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-35"
                        >
                          <ArrowUp className="h-3.5 w-3.5" strokeWidth={1.65} />
                        </button>
                      </Tooltip>
                      <Tooltip content={t('irebase.dialog.moveDownTooltip')} side="top">
                        <button
                          type="button"
                          disabled={mutating || isLast}
                          aria-label={t('irebase.dialog.moveDownTooltip')}
                          onClick={() =>
                            setRows((prev) => moveInteractivePlanItem(prev, idx, idx + 1))
                          }
                          className="focus-ring inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] border border-[var(--border)] bg-[var(--surface)] text-[var(--text-secondary)] transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-35"
                        >
                          <ArrowDown className="h-3.5 w-3.5" strokeWidth={1.65} />
                        </button>
                      </Tooltip>
                    </div>

                    <div className="w-[144px] shrink-0">
                      <Select
                        options={options}
                        value={row.action}
                        disabled={mutating}
                        ariaLabel={t('irebase.dialog.actionSelectAria', {
                          hash: row.commit.shortHash,
                        })}
                        onChange={(val) =>
                          handleActionChange(idx, val as InteractiveRebaseAction)
                        }
                        triggerClassName="h-8 rounded-[var(--radius-sm)] px-2.5 type-compact-medium"
                      />
                    </div>

                    <div
                      className={cn(
                        'flex min-w-0 flex-1 items-center gap-2',
                        isSquashed && 'ml-1 border-l-2 border-[var(--info)] pl-3',
                      )}
                    >
                      {isSquashed && (
                        <span className="type-meta-mono shrink-0 text-[var(--info)]">
                          └─ {t('irebase.dialog.squashIntoBelow')}
                        </span>
                      )}
                      <span className="type-meta-mono shrink-0 text-[var(--text-tertiary)]">
                        {row.commit.shortHash}
                      </span>
                      <span
                        title={displayTitle}
                        className={cn(
                          'type-compact truncate',
                          isDrop
                            ? 'text-[var(--text-tertiary)] line-through'
                            : row.action === 'fixup'
                              ? 'text-[var(--text-tertiary)]'
                              : 'font-medium text-[var(--text-primary)]',
                        )}
                      >
                        {displayTitle}
                        {row.action === 'fixup' && (
                          <span className="type-meta ml-1.5 text-[var(--text-quaternary)]">
                            {t('irebase.dialog.fixupDiscardHint')}
                          </span>
                        )}
                      </span>
                    </div>

                    <div className="ml-auto flex shrink-0 items-center gap-1.5">
                      {isOldestKept && (
                        <Tooltip content={t('irebase.dialog.oldestKeptTooltip')} side="top">
                          <span>
                            <CapsuleBadge variant="subtle">
                              {t('irebase.dialog.oldestKeptBadge')}
                            </CapsuleBadge>
                          </span>
                        </Tooltip>
                      )}
                      {row.commit.isPushed && (
                        <CapsuleBadge variant="warning">
                          {t('workspace.changes.pushedBadge')}
                        </CapsuleBadge>
                      )}
                      {canEditMsg && (
                        <Button
                          variant={isEditing ? 'secondary' : 'ghost'}
                          size="sm"
                          disabled={mutating}
                          leftIcon={<Pencil className="h-3 w-3" strokeWidth={1.65} />}
                          onClick={() => handleOpenMessageEditor(idx)}
                          className="h-7 px-2 type-meta"
                        >
                          {isEditing
                            ? t('irebase.dialog.collapseMsgBtn')
                            : incoming.hasSquash
                              ? t('irebase.dialog.editSquashMsgBtn')
                              : t('irebase.dialog.editRewordMsgBtn')}
                        </Button>
                      )}
                    </div>
                  </div>

                  {isEditing && (
                    <div className="mt-2.5 space-y-2 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] p-3">
                      <div className="flex items-center justify-between gap-2">
                        <Eyebrow>
                          {incoming.hasSquash ? 'SQUASH MESSAGE' : 'REWORD MESSAGE'}
                        </Eyebrow>
                        <button
                          type="button"
                          onClick={() => setEditingHash(null)}
                          className="type-meta focus-ring cursor-pointer rounded-[var(--radius-xs)] px-1.5 py-0.5 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                        >
                          {t('irebase.dialog.collapseMsgBtn')}
                        </button>
                      </div>
                      <input
                        type="text"
                        value={row.customTitle}
                        disabled={mutating}
                        onChange={(event) => {
                          const nextVal = event.target.value
                          setRows((prev) =>
                            prev.map((item, i) =>
                              i === idx
                                ? { ...item, customTitle: nextVal, messageEdited: true }
                                : item,
                            ),
                          )
                        }}
                        placeholder={t('irebase.dialog.msgTitlePlaceholder')}
                        aria-label={t('irebase.dialog.msgTitlePlaceholder')}
                        className="type-compact focus-ring h-8 w-full rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)]"
                      />
                      <Textarea
                        rows={2}
                        value={row.customBody}
                        disabled={mutating}
                        onChange={(event) => {
                          const nextVal = event.target.value
                          setRows((prev) =>
                            prev.map((item, i) =>
                              i === idx
                                ? { ...item, customBody: nextVal, messageEdited: true }
                                : item,
                            ),
                          )
                        }}
                        placeholder={t('irebase.dialog.msgBodyPlaceholder')}
                        aria-label={t('irebase.dialog.msgBodyPlaceholder')}
                        className="type-compact min-h-[58px] resize-none bg-[var(--surface)]"
                      />
                    </div>
                  )}
                </div>
              )
            })}
          </div>

          <InteractiveTopologyDiagram
            ariaLabel={t('irebase.dialog.topologyAria')}
            beforeCount={stats.originalCount}
            afterCount={Math.max(1, stats.resultCount)}
          />

          {stats.touchedPushedCount > 0 && (
            <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-2.5">
              <Eyebrow className="text-[var(--warning)]">REWRITES HISTORY</Eyebrow>
              <p className="type-compact text-[var(--text-primary)]">
                {t('rebase.dialog.rewritesHistoryDesc', {
                  count: stats.touchedPushedCount,
                })}
              </p>
            </div>
          )}

          {preview.isProtectedBranch && stats.hasChanges && (
            <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-2.5">
              <Eyebrow className="text-[var(--warning)]">PROTECTED BRANCH</Eyebrow>
              <p className="type-compact text-[var(--text-primary)]">
                {t('rebase.dialog.protectedBranchDesc', {
                  branch: preview.currentBranch || 'HEAD',
                })}
              </p>
            </div>
          )}

          {preview.dirtyCount > 0 && (
            <>
              <label
                className={cn(
                  'flex cursor-pointer items-start gap-2.5 rounded-[var(--radius-control)] border px-3.5 py-2.5 transition-[background-color,border-color] duration-150',
                  'border-[var(--border)] bg-[var(--surface)] hover:border-[var(--border-hover)] hover:bg-[var(--surface-hover)]',
                  mutating && 'pointer-events-none opacity-40',
                )}
              >
                <input
                  type="checkbox"
                  checked={autostash}
                  disabled={mutating}
                  onChange={(event) => setAutostash(event.target.checked)}
                  className="focus-ring mt-0.5 h-4 w-4 shrink-0 rounded-[var(--radius-2xs)] accent-[var(--accent)]"
                />
                <div className="min-w-0 flex-1">
                  <div className="type-compact-medium text-[var(--text-primary)]">
                    {t('rebase.dialog.autostashDirtyLabel', {
                      count: preview.dirtyCount,
                    })}
                  </div>
                  <p className="type-meta mt-0.5 text-[var(--text-tertiary)]">
                    {t('rebase.dialog.autostashDirtyDesc')}
                  </p>
                </div>
              </label>

              {blockReason === 'dirty' && (
                <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3.5 py-2.5">
                  <Eyebrow className="text-[var(--danger)]">DIRTY WORKSPACE</Eyebrow>
                  <p className="type-compact text-[var(--text-primary)]">
                    {t('rebase.dialog.dirtyBlockedDesc', {
                      count: preview.dirtyCount,
                    })}
                  </p>
                </div>
              )}
            </>
          )}
        </div>
      ) : null}
    </Dialog>
  )
}
