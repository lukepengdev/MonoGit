import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertCircle, ArrowDown, ArrowUp, Check, Clock, GitBranch, Loader2, Minus } from 'lucide-react'
import { Button, CapsuleBadge, Dialog, Tooltip } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import type { RepoGroupRecord, RepoRecord, RepoStatusSummary } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import {
  buildBatchPushCandidates,
  computeBatchSelectState,
  toggleBatchRangeSelection,
  toggleBatchSelectIds,
  type BatchPushCandidate,
  type BatchPushScope,
} from './batch-push-helpers'

const BATCH_PUSH_CONCURRENCY = 3

export interface BatchPushDialogProps {
  scope: BatchPushScope | null
  groups: readonly RepoGroupRecord[]
  repos: readonly RepoRecord[]
  summaries: Readonly<Record<string, RepoStatusSummary>>
  pushRemotesByRepo: Readonly<Record<string, readonly string[]>>
  onClose: () => void
  onOpenRepo: (repoId: string) => void
  onRefreshScope: (paths: readonly string[]) => Promise<void>
  onPushRepo: (repo: RepoRecord, candidate: BatchPushCandidate) => Promise<{ summary: string }>
  onAfterBatchPush: (paths: readonly string[]) => Promise<void>
}

type DialogPhase = 'select' | 'running' | 'done'
type RunItemStatus = 'queued' | 'pushing' | 'succeeded' | 'failed'

interface BatchPushRunItem {
  candidate: BatchPushCandidate
  status: RunItemStatus
  message?: string
}

function MonoCheckbox({ state }: { state: 'none' | 'partial' | 'all' }) {
  const checked = state !== 'none'
  return (
    <span
      aria-hidden="true"
      className={cn(
        'inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[var(--radius-xs)] border transition-[background-color,border-color,color] duration-150',
        checked
          ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]'
          : 'border-[var(--border-hover)] bg-[var(--surface)] text-transparent',
      )}
    >
      {state === 'all' ? (
        <Check className="h-3 w-3" strokeWidth={2.25} />
      ) : state === 'partial' ? (
        <Minus className="h-3 w-3" strokeWidth={2.25} />
      ) : null}
    </span>
  )
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false
  for (const item of a) {
    if (!b.has(item)) return false
  }
  return true
}

/**
 * 总览台批量推送弹窗（MW-L3 / MWP4–MWP5）：
 * - 同时覆盖「全部待推送」「勾选/Shift 区间多选」「按分组推送」与「按需发布未设上游分支」；
 * - 遵循单仓记忆的 `workspace.pushRemotesByRepo` 多远端配置；
 * - 默认焦点落在取消按钮，避免误回车立即触发批量远端推送。
 */
export function BatchPushDialog({
  scope,
  groups,
  repos,
  summaries,
  pushRemotesByRepo,
  onClose,
  onOpenRepo,
  onRefreshScope,
  onPushRepo,
  onAfterBatchPush,
}: BatchPushDialogProps) {
  const { t } = useI18n()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const lastScopeRef = useRef<BatchPushScope | null>(null)
  if (scope) {
    lastScopeRef.current = scope
  }

  const open = scope !== null
  const displayScope = scope ?? lastScopeRef.current
  const scopeKey = scope ? (scope.kind === 'all' ? 'all' : `group:${scope.groupId}`) : null

  const [phase, setPhase] = useState<DialogPhase>('select')
  const [checking, setChecking] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [runItems, setRunItems] = useState<BatchPushRunItem[]>([])

  const hasUserInteractedRef = useRef(false)
  const lastClickedIndexRef = useRef<number | null>(null)
  const openSessionRef = useRef(0)
  const runSessionRef = useRef(0)
  const prevScopeKeyRef = useRef<string | null>(null)

  const candidates = useMemo(() => {
    if (!displayScope) {
      return {
        ready: [] as BatchPushCandidate[],
        readyBuckets: [],
        unpublished: [] as BatchPushCandidate[],
        diverged: [] as BatchPushCandidate[],
        scopePaths: [] as string[],
      }
    }
    return buildBatchPushCandidates({
      groups,
      repos,
      summaries,
      pushRemotesByRepo,
      scope: displayScope,
      labels: {
        pinned: t('shell.sidebar.pinnedTitle'),
        ungrouped: t('shell.sidebar.ungroupedTitle'),
        reposTitle: t('shell.sidebar.reposTitle'),
      },
    })
  }, [displayScope, groups, pushRemotesByRepo, repos, summaries, t])

  const selectableCandidates = useMemo(
    () => [...candidates.ready, ...candidates.unpublished],
    [candidates.ready, candidates.unpublished],
  )
  const selectableIds = useMemo(
    () => selectableCandidates.map((item) => item.repo.id),
    [selectableCandidates],
  )
  const selectableIndexById = useMemo(() => {
    const map = new Map<string, number>()
    selectableIds.forEach((id, index) => map.set(id, index))
    return map
  }, [selectableIds])

  const latestRef = useRef({
    candidates,
    onRefreshScope,
    onPushRepo,
    onAfterBatchPush,
  })
  latestRef.current = {
    candidates,
    onRefreshScope,
    onPushRepo,
    onAfterBatchPush,
  }

  // 打开弹窗或切换范围时初始化默认勾选项并后台复核范围内仓库状态
  useEffect(() => {
    const prevKey = prevScopeKeyRef.current
    prevScopeKeyRef.current = scopeKey

    if (!scopeKey) {
      openSessionRef.current += 1
      runSessionRef.current += 1
      setChecking(false)
      return
    }
    if (prevKey === scopeKey) return

    const session = ++openSessionRef.current
    runSessionRef.current += 1
    setPhase('select')
    setRunItems([])
    hasUserInteractedRef.current = false
    lastClickedIndexRef.current = null

    const initial = latestRef.current.candidates
    setSelectedIds(new Set(initial.ready.map((item) => item.repo.id)))

    if (initial.scopePaths.length === 0) {
      setChecking(false)
      return
    }

    setChecking(true)
    void latestRef.current
      .onRefreshScope(initial.scopePaths)
      .finally(() => {
        if (openSessionRef.current === session) {
          setChecking(false)
        }
      })
  }, [scopeKey])

  // 状态复核返回后同步默认勾选项（用户主动勾选后仅剔除已不可推的仓库）
  useEffect(() => {
    if (!open || phase !== 'select') return
    if (!hasUserInteractedRef.current) {
      const nextDefault = new Set(candidates.ready.map((item) => item.repo.id))
      setSelectedIds((prev) => (setsEqual(prev, nextDefault) ? prev : nextDefault))
      return
    }

    const validSet = new Set(selectableIds)
    setSelectedIds((prev) => {
      let changed = false
      const next = new Set<string>()
      for (const id of prev) {
        if (validSet.has(id)) next.add(id)
        else changed = true
      }
      return changed ? next : prev
    })
  }, [candidates.ready, open, phase, selectableIds])

  const selectAllState = useMemo(
    () => computeBatchSelectState(selectableIds, selectedIds),
    [selectableIds, selectedIds],
  )

  const selectedCandidates = useMemo(
    () => selectableCandidates.filter((item) => selectedIds.has(item.repo.id)),
    [selectableCandidates, selectedIds],
  )

  const handleToggleAll = () => {
    hasUserInteractedRef.current = true
    lastClickedIndexRef.current = null
    setSelectedIds((prev) => toggleBatchSelectIds(selectableIds, prev))
  }

  const handleToggleBucket = (bucketIds: readonly string[]) => {
    hasUserInteractedRef.current = true
    lastClickedIndexRef.current = null
    setSelectedIds((prev) => toggleBatchSelectIds(bucketIds, prev))
  }

  const handleToggleRow = (repoId: string, shiftKey: boolean) => {
    const index = selectableIndexById.get(repoId)
    if (index === undefined) return
    hasUserInteractedRef.current = true
    setSelectedIds((prev) =>
      toggleBatchRangeSelection(
        selectableIds,
        prev,
        shiftKey ? lastClickedIndexRef.current : null,
        index,
      ),
    )
    lastClickedIndexRef.current = index
  }

  const executeRunQueue = useCallback(
    async (snapshot: BatchPushRunItem[], indices: number[]) => {
      if (indices.length === 0) return
      const session = ++runSessionRef.current
      setRunItems(snapshot)
      setPhase('running')

      const queue = [...indices]
      const workerCount = Math.min(BATCH_PUSH_CONCURRENCY, queue.length)
      const worker = async () => {
        for (let idx = queue.shift(); idx !== undefined; idx = queue.shift()) {
          if (runSessionRef.current !== session) return
          const target = snapshot[idx]?.candidate
          if (!target) continue

          setRunItems((prev) =>
            prev.map((item, i) =>
              i === idx ? { ...item, status: 'pushing', message: undefined } : item,
            ),
          )
          try {
            const result = await latestRef.current.onPushRepo(target.repo, target)
            if (runSessionRef.current !== session) return
            setRunItems((prev) =>
              prev.map((item, i) =>
                i === idx
                  ? { ...item, status: 'succeeded', message: result.summary || undefined }
                  : item,
              ),
            )
          } catch (err) {
            if (runSessionRef.current !== session) return
            const message = err instanceof Error ? err.message : String(err)
            setRunItems((prev) =>
              prev.map((item, i) =>
                i === idx ? { ...item, status: 'failed', message } : item,
              ),
            )
          }
        }
      }

      await Promise.all(Array.from({ length: workerCount }, worker))
      if (runSessionRef.current !== session) return
      setPhase('done')
      const executedPaths = indices
        .map((idx) => snapshot[idx]?.candidate.repo.path)
        .filter((path): path is string => Boolean(path))
      if (executedPaths.length > 0) {
        void latestRef.current.onAfterBatchPush(executedPaths)
      }
    },
    [],
  )

  const handleStartBatchPush = () => {
    if (phase !== 'select' || selectedCandidates.length === 0) return
    const snapshot: BatchPushRunItem[] = selectedCandidates.map((candidate) => ({
      candidate,
      status: 'queued',
    }))
    const allIndices = snapshot.map((_, idx) => idx)
    void executeRunQueue(snapshot, allIndices)
  }

  const handleRetryFailed = () => {
    if (phase !== 'done') return
    const failedIndices: number[] = []
    const snapshot = runItems.map((item, idx) => {
      if (item.status === 'failed') {
        failedIndices.push(idx)
        return { ...item, status: 'queued' as const, message: undefined }
      }
      return item
    })
    void executeRunQueue(snapshot, failedIndices)
  }

  const title =
    displayScope?.kind === 'group'
      ? t('overview.batchPush.titleGroup', { name: displayScope.groupName })
      : t('overview.batchPush.titleAll')

  const selectSummaryText = useMemo(() => {
    if (candidates.ready.length > 0 && candidates.unpublished.length > 0) {
      return t('overview.batchPush.summaryWithUnpublished', {
        ready: candidates.ready.length,
        unpublished: candidates.unpublished.length,
      })
    }
    if (candidates.ready.length > 0) {
      return t('overview.batchPush.summaryReady', { count: candidates.ready.length })
    }
    if (candidates.unpublished.length > 0) {
      return t('overview.batchPush.summaryUnpublishedOnly', {
        count: candidates.unpublished.length,
      })
    }
    return t('overview.batchPush.summaryEmpty')
  }, [candidates.ready.length, candidates.unpublished.length, t])

  const runStats = useMemo(() => {
    let completed = 0
    let succeeded = 0
    let failed = 0
    for (const item of runItems) {
      if (item.status === 'succeeded') {
        completed += 1
        succeeded += 1
      } else if (item.status === 'failed') {
        completed += 1
        failed += 1
      }
    }
    return { total: runItems.length, completed, succeeded, failed }
  }, [runItems])

  const displayedRunItems = useMemo(() => {
    if (phase !== 'done') return runItems
    return [...runItems].sort((a, b) => {
      if (a.status === 'failed' && b.status !== 'failed') return -1
      if (a.status !== 'failed' && b.status === 'failed') return 1
      return 0
    })
  }, [phase, runItems])

  const showGroupedReady = displayScope?.kind === 'all' && candidates.readyBuckets.length > 1
  const hasAnyRows =
    candidates.ready.length > 0 ||
    candidates.unpublished.length > 0 ||
    candidates.diverged.length > 0

  const renderSelectableRow = (candidate: BatchPushCandidate) => {
    const { repo, summary, kind, configuredRemotes, hasLocalChanges } = candidate
    const checked = selectedIds.has(repo.id)
    const branchDisplay = summary.branch ?? repo.headLabel ?? 'HEAD'
    const targetDisplay = summary.upstream
      ? `${branchDisplay} → ${summary.upstream}`
      : branchDisplay
    const hasMultiRemoteOverride = configuredRemotes.length >= 2

    return (
      <button
        key={repo.id}
        type="button"
        role="checkbox"
        aria-checked={checked}
        onClick={(event) => handleToggleRow(repo.id, event.shiftKey)}
        className="focus-ring flex min-h-[42px] w-full cursor-pointer items-center justify-between gap-3 px-3 py-2 text-left transition-[background-color] duration-150 hover:bg-[var(--surface-hover)]"
      >
        <span className="flex min-w-0 flex-1 items-center gap-2.5">
          <MonoCheckbox state={checked ? 'all' : 'none'} />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-2">
              <span className="type-compact-medium truncate text-[var(--text-primary)]">
                {repo.name}
              </span>
              {hasMultiRemoteOverride && (
                <Tooltip
                  content={t('overview.batchPush.multiRemotesHint', {
                    remotes: configuredRemotes.join(' · '),
                  })}
                  side="top"
                >
                  <span className="type-badge shrink-0 rounded-[var(--radius-pill)] border border-[var(--border)] bg-[var(--surface)] px-1.5 py-0.5 font-mono text-[var(--text-tertiary)]">
                    {configuredRemotes.join(' · ')}
                  </span>
                </Tooltip>
              )}
            </span>
            <span className="type-meta-mono mt-0.5 flex items-center gap-1.5 text-[var(--text-tertiary)]">
              <GitBranch aria-hidden="true" className="h-3 w-3 shrink-0" strokeWidth={1.65} />
              <span className="truncate">{targetDisplay}</span>
            </span>
          </span>
        </span>

        <span className="flex shrink-0 items-center gap-2">
          {hasLocalChanges && (
            <Tooltip
              content={t('overview.batchPush.localChangesHint', { count: summary.changeCount })}
              side="top"
            >
              <span
                aria-label={t('overview.batchPush.localChangesHint', {
                  count: summary.changeCount,
                })}
                className="inline-flex h-4 w-4 items-center justify-center"
              >
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 rounded-[var(--radius-pill)] bg-[var(--warning)]"
                />
              </span>
            </Tooltip>
          )}
          {kind === 'ready' ? (
            <span className="type-meta-mono inline-flex items-center gap-0.5 tabular-nums text-[var(--info)]">
              <ArrowUp aria-hidden="true" className="h-3 w-3" strokeWidth={1.75} />
              {summary.ahead}
            </span>
          ) : (
            <CapsuleBadge variant="dashed" className="shrink-0">
              {t('overview.batchPush.unpublishedBadge')}
            </CapsuleBadge>
          )}
        </span>
      </button>
    )
  }

  const footer =
    phase === 'select' ? (
      !hasAnyRows && !checking ? (
        <Button ref={cancelRef} variant="secondary" size="md" onClick={onClose}>
          {t('overview.batchPush.closeAction')}
        </Button>
      ) : (
        <>
          <Button ref={cancelRef} variant="secondary" size="md" onClick={onClose}>
            {t('ui.cancel')}
          </Button>
          <Button
            variant="primary"
            size="md"
            disabled={selectedCandidates.length === 0}
            onClick={handleStartBatchPush}
          >
            {t('overview.batchPush.confirmAction', { count: selectedCandidates.length })}
          </Button>
        </>
      )
    ) : phase === 'running' ? (
      <Button variant="secondary" size="md" disabled>
        {t('overview.batchPush.runningProgress', {
          completed: runStats.completed,
          total: runStats.total,
        })}
      </Button>
    ) : (
      <>
        {runStats.failed > 0 ? (
          <>
            <Button ref={cancelRef} variant="secondary" size="md" onClick={onClose}>
              {t('overview.batchPush.closeAction')}
            </Button>
            <Button variant="primary" size="md" onClick={handleRetryFailed}>
              {t('overview.batchPush.retryFailed', { count: runStats.failed })}
            </Button>
          </>
        ) : (
          <Button ref={cancelRef} variant="primary" size="md" onClick={onClose}>
            {t('overview.batchPush.doneAction')}
          </Button>
        )}
      </>
    )

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && phase !== 'running') onClose()
      }}
      title={title}
      description={phase === 'select' ? selectSummaryText : undefined}
      size="lg"
      initialFocusRef={cancelRef}
      footer={footer}
    >
      {phase === 'select' ? (
        <div className="space-y-4">
          {checking && (
            <div className="type-meta flex items-center gap-2 text-[var(--text-tertiary)]">
              <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" strokeWidth={1.75} />
              <span>{t('overview.batchPush.checking')}</span>
            </div>
          )}

          {!hasAnyRows ? (
            !checking && (
              <div className="type-compact rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)] px-4 py-10 text-center text-[var(--text-tertiary)]">
                {displayScope?.kind === 'group'
                  ? t('overview.batchPush.emptyGroup')
                  : t('overview.batchPush.emptyAll')}
              </div>
            )
          ) : (
            <>
              {selectableIds.length > 0 && (
                <div className="flex items-center justify-between gap-3 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 py-2">
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={
                      selectAllState === 'all'
                        ? true
                        : selectAllState === 'partial'
                          ? 'mixed'
                          : false
                    }
                    onClick={handleToggleAll}
                    className="focus-ring flex cursor-pointer items-center gap-2.5 rounded-[var(--radius-xs)] text-left"
                  >
                    <MonoCheckbox state={selectAllState} />
                    <span className="type-compact-medium text-[var(--text-primary)]">
                      {t('overview.batchPush.selectAll')}
                    </span>
                  </button>
                  <span className="type-meta-mono tabular-nums text-[var(--text-tertiary)]">
                    {t('overview.batchPush.selectedCount', {
                      selected: selectedCandidates.length,
                      total: selectableIds.length,
                    })}
                  </span>
                </div>
              )}

              {candidates.ready.length > 0 && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="type-compact-medium text-[var(--text-secondary)]">
                      {t('overview.batchPush.readySection')}
                    </span>
                    <span className="type-meta-mono tabular-nums text-[var(--text-quaternary)]">
                      {candidates.ready.length}
                    </span>
                  </div>

                  {showGroupedReady ? (
                    <div className="space-y-2.5">
                      {candidates.readyBuckets.map((bucket) => {
                        const bucketIds = bucket.items.map((item) => item.repo.id)
                        const bucketState = computeBatchSelectState(bucketIds, selectedIds)
                        return (
                          <div
                            key={bucket.key}
                            className="overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)]"
                          >
                            <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-raised)] px-3 py-1.5">
                              <button
                                type="button"
                                role="checkbox"
                                aria-checked={
                                  bucketState === 'all'
                                    ? true
                                    : bucketState === 'partial'
                                      ? 'mixed'
                                      : false
                                }
                                onClick={() => handleToggleBucket(bucketIds)}
                                className="focus-ring flex cursor-pointer items-center gap-2 rounded-[var(--radius-xs)] text-left"
                              >
                                <MonoCheckbox state={bucketState} />
                                <span className="type-meta font-medium text-[var(--text-secondary)]">
                                  {bucket.label}
                                </span>
                              </button>
                              <span className="type-meta-mono tabular-nums text-[var(--text-quaternary)]">
                                {bucket.items.length}
                              </span>
                            </div>
                            <div className="divide-y divide-[var(--border-subtle)]">
                              {bucket.items.map(renderSelectableRow)}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  ) : (
                    <div className="overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)]">
                      <div className="divide-y divide-[var(--border-subtle)]">
                        {candidates.ready.map(renderSelectableRow)}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {candidates.unpublished.length > 0 && (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="type-compact-medium text-[var(--text-secondary)]">
                      {t('overview.batchPush.unpublishedSection')}
                    </span>
                    <span className="type-meta text-[var(--text-tertiary)]">
                      {t('overview.batchPush.unpublishedHint')}
                    </span>
                  </div>
                  <div className="overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)]">
                    <div className="divide-y divide-[var(--border-subtle)]">
                      {candidates.unpublished.map(renderSelectableRow)}
                    </div>
                  </div>
                </div>
              )}

              {candidates.diverged.length > 0 && (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="type-compact-medium text-[var(--text-secondary)]">
                      {t('overview.batchPush.divergedSection')}
                    </span>
                    <span className="type-meta text-[var(--text-tertiary)]">
                      {t('overview.batchPush.divergedHint')}
                    </span>
                  </div>
                  <div className="overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)]">
                    <div className="divide-y divide-[var(--border-subtle)]">
                      {candidates.diverged.map((item) => {
                        const branchDisplay = item.summary.branch ?? item.repo.headLabel ?? 'HEAD'
                        const targetDisplay = item.summary.upstream
                          ? `${branchDisplay} → ${item.summary.upstream}`
                          : branchDisplay
                        return (
                          <div
                            key={item.repo.id}
                            className="flex min-h-[42px] items-center justify-between gap-3 px-3 py-2"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="type-compact-medium truncate text-[var(--text-secondary)]">
                                {item.repo.name}
                              </div>
                              <div className="type-meta-mono mt-0.5 flex items-center gap-1.5 text-[var(--text-tertiary)]">
                                <GitBranch
                                  aria-hidden="true"
                                  className="h-3 w-3 shrink-0"
                                  strokeWidth={1.65}
                                />
                                <span className="truncate">{targetDisplay}</span>
                              </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-2.5">
                              <span className="type-meta-mono inline-flex items-center gap-1.5 tabular-nums">
                                <span className="inline-flex items-center gap-0.5 text-[var(--info)]">
                                  <ArrowUp aria-hidden="true" className="h-3 w-3" strokeWidth={1.65} />
                                  {item.summary.ahead}
                                </span>
                                <span className="inline-flex items-center gap-0.5 text-[var(--warning)]">
                                  <ArrowDown aria-hidden="true" className="h-3 w-3" strokeWidth={1.65} />
                                  {item.summary.behind}
                                </span>
                              </span>
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => {
                                  onClose()
                                  onOpenRepo(item.repo.id)
                                }}
                              >
                                {t('overview.batchPush.openRepo')}
                              </Button>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {phase === 'running' ? (
            <div className="space-y-2 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="type-compact-medium text-[var(--text-primary)]">
                  {t('overview.batchPush.runningProgress', {
                    completed: runStats.completed,
                    total: runStats.total,
                  })}
                </span>
                <span className="type-meta-mono tabular-nums text-[var(--text-tertiary)]">
                  {runStats.total > 0
                    ? `${Math.round((runStats.completed / runStats.total) * 100)}%`
                    : '0%'}
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-[var(--radius-pill)] bg-[var(--surface)]">
                <div
                  className="h-full rounded-[var(--radius-pill)] bg-[var(--accent)] transition-[width] duration-200"
                  style={{
                    width:
                      runStats.total > 0
                        ? `${Math.round((runStats.completed / runStats.total) * 100)}%`
                        : '0%',
                  }}
                />
              </div>
            </div>
          ) : (
            <div
              className={cn(
                'type-compact-medium rounded-[var(--radius-control)] border px-3.5 py-2.5',
                runStats.failed === 0
                  ? 'border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]'
                  : runStats.succeeded > 0
                    ? 'border-[var(--warning-border)] bg-[var(--warning-soft)] text-[var(--warning)]'
                    : 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]',
              )}
            >
              {runStats.failed === 0
                ? t('overview.batchPush.doneAllSuccess', { count: runStats.succeeded })
                : runStats.succeeded > 0
                  ? t('overview.batchPush.donePartial', {
                      succeeded: runStats.succeeded,
                      failed: runStats.failed,
                    })
                  : t('overview.batchPush.doneAllFailed', { count: runStats.failed })}
            </div>
          )}

          <div className="overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)]">
            <div className="divide-y divide-[var(--border-subtle)]">
              {displayedRunItems.map(({ candidate, status, message }) => {
                const branchDisplay =
                  candidate.summary.branch ?? candidate.repo.headLabel ?? 'HEAD'
                const targetDisplay = candidate.summary.upstream
                  ? `${branchDisplay} → ${candidate.summary.upstream}`
                  : branchDisplay
                return (
                  <div
                    key={candidate.repo.id}
                    className="flex items-start justify-between gap-3 px-3 py-2.5"
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-2.5">
                      <span className="mt-0.5 shrink-0">
                        {status === 'queued' ? (
                          <Clock
                            aria-hidden="true"
                            className="h-4 w-4 text-[var(--text-quaternary)]"
                            strokeWidth={1.65}
                          />
                        ) : status === 'pushing' ? (
                          <Loader2
                            aria-hidden="true"
                            className="h-4 w-4 animate-spin text-[var(--info)]"
                            strokeWidth={1.75}
                          />
                        ) : status === 'succeeded' ? (
                          <Check
                            aria-hidden="true"
                            className="h-4 w-4 text-[var(--success)]"
                            strokeWidth={2}
                          />
                        ) : (
                          <AlertCircle
                            aria-hidden="true"
                            className="h-4 w-4 text-[var(--danger)]"
                            strokeWidth={1.75}
                          />
                        )}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="type-compact-medium truncate text-[var(--text-primary)]">
                            {candidate.repo.name}
                          </span>
                          <span className="type-meta-mono truncate text-[var(--text-tertiary)]">
                            {targetDisplay}
                          </span>
                        </div>
                        {status === 'failed' ? (
                          <p className="type-meta mt-1 whitespace-pre-wrap text-[var(--danger)] [overflow-wrap:anywhere]">
                            {message || t('overview.batchPush.statusFailed')}
                          </p>
                        ) : (
                          <p className="type-meta mt-0.5 truncate text-[var(--text-tertiary)]">
                            {status === 'queued'
                              ? t('overview.batchPush.statusQueued')
                              : status === 'pushing'
                                ? t('overview.batchPush.statusPushing')
                                : message || t('overview.batchPush.statusSucceeded')}
                          </p>
                        )}
                      </div>
                    </div>

                    {phase === 'done' && status === 'failed' && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          onClose()
                          onOpenRepo(candidate.repo.id)
                        }}
                      >
                        {t('overview.batchPush.openRepo')}
                      </Button>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      )}
    </Dialog>
  )
}
