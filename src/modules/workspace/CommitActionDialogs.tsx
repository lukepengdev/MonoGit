import { useEffect, useMemo, useRef, useState } from 'react'
import { Archive, ArrowRight, Check, ShieldAlert, ShieldCheck } from 'lucide-react'
import { Button, CapsuleBadge, Dialog, Eyebrow } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import {
  repoCommitDetail,
  repoResetPreview,
  type CommitSummary,
  type HeadCommitInfo,
  type ResetMode,
  type ResetPreview,
} from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { canResetSubmit, canRunCommitTransferOp } from './commit-ops-helpers'

export interface UndoCommitDialogProps {
  open: boolean
  headCommit: HeadCommitInfo | null
  mutating: boolean
  onClose: () => void
  onConfirm: () => Promise<boolean>
}

/**
 * 撤回上次提交（Undo Last Commit）二次确认弹窗（MW-L3）：
 * 默认焦点落在取消按钮，明确告知代码将完整保留在暂存区且原提交说明将回填输入框。
 */
export function UndoCommitDialog({
  open,
  headCommit,
  mutating,
  onClose,
  onConfirm,
}: UndoCommitDialogProps) {
  const { t } = useI18n()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const lastHeadRef = useRef<HeadCommitInfo | null>(null)
  if (headCommit) {
    lastHeadRef.current = headCommit
  }
  const displayHead = headCommit ?? lastHeadRef.current

  return (
    <Dialog
      open={open && displayHead !== null}
      onOpenChange={(next) => {
        if (!next && !mutating) onClose()
      }}
      title={t('commitOp.undo.title')}
      size="sm"
      initialFocusRef={cancelRef}
      footer={
        <>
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
            disabled={!headCommit}
            onClick={() => {
              void onConfirm().then((ok) => {
                if (ok) onClose()
              })
            }}
          >
            {t('commitOp.undo.confirm')}
          </Button>
        </>
      }
    >
      {displayHead && (
        <div className="space-y-3.5">
          <dl className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)]">
            <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
              <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                {t('commitOp.common.targetCommit')}
              </dt>
              <dd className="type-meta-mono min-w-0 text-right font-medium text-[var(--text-primary)]">
                {displayHead.shortHash}
                {displayHead.isMerge
                  ? ` · ${t('commitOp.common.mergeCommitSuffix')}`
                  : ''}
              </dd>
            </div>
            <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
              <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                {t('commitOp.common.commitSubject')}
              </dt>
              <dd className="type-compact min-w-0 break-words text-right text-[var(--text-primary)]">
                {displayHead.subject}
              </dd>
            </div>
            <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
              <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                {t('commitOp.undo.codeDestLabel')}
              </dt>
              <dd className="type-compact-medium text-right text-[var(--success)]">
                {t('commitOp.undo.codeDestValue')}
              </dd>
            </div>
          </dl>

          <p className="type-compact text-[var(--text-secondary)]">
            {t('commitOp.undo.desc')}
          </p>

          {displayHead.parentCount === 0 && (
            <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--info-border)] bg-[var(--info-soft)] px-3.5 py-2.5">
              <Eyebrow className="text-[var(--info)]">INITIAL COMMIT</Eyebrow>
              <p className="type-compact text-[var(--text-primary)]">
                {t('commitOp.undo.rootNote')}
              </p>
            </div>
          )}

          {displayHead.isMerge && (
            <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-2.5">
              <Eyebrow className="text-[var(--warning)]">MERGE COMMIT</Eyebrow>
              <p className="type-compact text-[var(--text-primary)]">
                {t('commitOp.undo.mergeNote')}
              </p>
            </div>
          )}
        </div>
      )}
    </Dialog>
  )
}

interface ParentDetailMap {
  [hash: string]: CommitSummary | null
}

function useMergeCommitParents(
  open: boolean,
  repoPath: string | null,
  commit: CommitSummary | null,
) {
  const [details, setDetails] = useState<ParentDetailMap>({})

  useEffect(() => {
    if (!open || !repoPath || !commit || commit.parents.length <= 1) {
      setDetails({})
      return
    }
    let active = true
    void Promise.all(
      commit.parents.map((pHash) =>
        repoCommitDetail(repoPath, pHash)
          .then((res) => [pHash, res] as const)
          .catch(() => [pHash, null] as const),
      ),
    ).then((entries) => {
      if (!active) return
      const map: ParentDetailMap = {}
      for (const [hash, summary] of entries) {
        map[hash] = summary
      }
      setDetails(map)
    })

    return () => {
      active = false
    }
  }, [commit, open, repoPath])

  return details
}

function GuardrailNotice({
  isDetached,
  hasInProgressOp,
  dirtyCount,
  mutating,
  onGoStash,
}: {
  isDetached: boolean
  hasInProgressOp: boolean
  dirtyCount: number
  mutating: boolean
  onGoStash?: () => void
}) {
  const { t } = useI18n()

  if (hasInProgressOp) {
    return (
      <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-2.5">
        <Eyebrow className="text-[var(--warning)]">IN PROGRESS</Eyebrow>
        <p className="type-compact text-[var(--text-primary)]">
          {t('commitOp.common.inProgressBlocked')}
        </p>
      </div>
    )
  }

  if (isDetached) {
    return (
      <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-2.5">
        <Eyebrow className="text-[var(--warning)]">DETACHED HEAD</Eyebrow>
        <p className="type-compact text-[var(--text-primary)]">
          {t('commitOp.common.detachedBlocked')}
        </p>
      </div>
    )
  }

  if (dirtyCount > 0) {
    return (
      <div className="space-y-2 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-2.5">
        <Eyebrow className="text-[var(--warning)]">DIRTY WORKSPACE</Eyebrow>
        <p className="type-compact text-[var(--text-primary)]">
          {t('commitOp.common.dirtyBlocked', { count: dirtyCount })}
        </p>
        {onGoStash && (
          <Button
            variant="secondary"
            size="sm"
            disabled={mutating}
            leftIcon={<Archive className="h-3.5 w-3.5" strokeWidth={1.65} />}
            onClick={onGoStash}
          >
            {t('commitOp.common.goStashAction')}
          </Button>
        )}
      </div>
    )
  }

  return null
}

function MainlineSelector({
  parents,
  parentDetails,
  mainline,
  disabled,
  onChange,
}: {
  parents: readonly string[]
  parentDetails: ParentDetailMap
  mainline: number
  disabled: boolean
  onChange: (next: number) => void
}) {
  const { t } = useI18n()

  return (
    <div className="space-y-2">
      <span className="type-compact-medium block text-[var(--text-secondary)]">
        {t('commitOp.common.mainlineLabel')}
      </span>
      <div className="space-y-1.5">
        {parents.map((pHash, idx) => {
          const num = idx + 1
          const checked = mainline === num
          const detail = parentDetails[pHash]
          const shortHash = detail?.shortHash ?? pHash.slice(0, 7)
          const subject = detail?.subject || t('commitOp.common.noParentSubject')
          return (
            <label
              key={pHash}
              className={cn(
                'flex cursor-pointer items-start gap-2.5 rounded-[var(--radius-control)] border p-3 transition-[border-color,background-color] duration-150',
                checked
                  ? 'border-[var(--border-hover)] bg-[var(--surface-raised)]'
                  : 'border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-hover)]',
                disabled && 'pointer-events-none opacity-40',
              )}
            >
              <input
                type="radio"
                name="commit-mainline"
                value={num}
                checked={checked}
                disabled={disabled}
                onChange={() => onChange(num)}
                className="focus-ring mt-0.5 h-4 w-4 shrink-0 accent-[var(--accent)]"
              />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="type-compact-medium font-mono text-[var(--text-primary)]">
                    {t('commitOp.common.mainlineOption', { index: num, hash: shortHash })}
                  </span>
                  {num === 1 && (
                    <CapsuleBadge variant="success">
                      {t('commitOp.common.mainlineFirstHint')}
                    </CapsuleBadge>
                  )}
                </div>
                <p className="type-meta mt-0.5 truncate text-[var(--text-tertiary)]">
                  {subject}
                </p>
              </div>
            </label>
          )
        })}
      </div>
    </div>
  )
}

export interface RevertCommitDialogProps {
  open: boolean
  repoPath: string | null
  commit: CommitSummary | null
  targetBranchLabel: string
  isDetached: boolean
  hasInProgressOp: boolean
  dirtyCount: number
  mutating: boolean
  onClose: () => void
  onGoStash: () => void
  onSubmit: (
    commit: CommitSummary,
    options: { mainline: number | null; noCommit: boolean },
  ) => Promise<boolean>
}

/**
 * 安全还原提交（git revert）确认弹窗：
 * 自动处理合并提交 `-m` 主线选择，严格拦截脏工作区与进行中操作。
 */
export function RevertCommitDialog({
  open,
  repoPath,
  commit,
  targetBranchLabel,
  isDetached,
  hasInProgressOp,
  dirtyCount,
  mutating,
  onClose,
  onGoStash,
  onSubmit,
}: RevertCommitDialogProps) {
  const { t } = useI18n()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const lastCommitRef = useRef<CommitSummary | null>(null)
  if (commit) {
    lastCommitRef.current = commit
  }
  const displayCommit = commit ?? lastCommitRef.current

  const [mainline, setMainline] = useState(1)
  const [noCommit, setNoCommit] = useState(false)

  useEffect(() => {
    if (!open) return
    setMainline(1)
    setNoCommit(false)
  }, [open, commit?.hash])

  const parentDetails = useMergeCommitParents(open, repoPath, displayCommit)
  const isMergeCommit = Boolean(displayCommit && displayCommit.parents.length > 1)

  const canSubmit =
    Boolean(commit) &&
    !mutating &&
    canRunCommitTransferOp({
      dirtyCount,
      isDetached,
      hasInProgressOp,
      isMergeCommit,
      mainline: isMergeCommit ? mainline : null,
    })

  return (
    <Dialog
      open={open && displayCommit !== null}
      onOpenChange={(next) => {
        if (!next && !mutating) onClose()
      }}
      title={t('commitOp.revert.title')}
      description={t('commitOp.revert.subtitle')}
      size="md"
      initialFocusRef={cancelRef}
      footer={
        <>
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
              if (!commit) return
              void onSubmit(commit, {
                mainline: isMergeCommit ? mainline : null,
                noCommit,
              }).then((ok) => {
                if (ok) onClose()
              })
            }}
          >
            {noCommit
              ? t('commitOp.revert.confirmStageOnly')
              : t('commitOp.revert.confirmCommit')}
          </Button>
        </>
      }
    >
      {displayCommit && (
        <div className="space-y-4">
          <dl className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)]">
            <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
              <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                {t('commitOp.common.targetCommit')}
              </dt>
              <dd className="type-meta-mono min-w-0 text-right font-medium text-[var(--text-primary)]">
                {displayCommit.shortHash}
                {isMergeCommit
                  ? ` · ${t('commitOp.common.mergeCommitSuffix')}`
                  : ''}
              </dd>
            </div>
            <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
              <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                {t('commitOp.common.commitSubject')}
              </dt>
              <dd className="type-compact min-w-0 break-words text-right text-[var(--text-primary)]">
                {displayCommit.subject}
              </dd>
            </div>
            <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
              <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                {t('commitOp.common.currentBranch')}
              </dt>
              <dd className="type-meta-mono min-w-0 truncate text-right font-medium text-[var(--text-primary)]">
                {targetBranchLabel || 'HEAD'}
              </dd>
            </div>
          </dl>

          <GuardrailNotice
            isDetached={isDetached}
            hasInProgressOp={hasInProgressOp}
            dirtyCount={dirtyCount}
            mutating={mutating}
            onGoStash={() => {
              onClose()
              onGoStash()
            }}
          />

          {isMergeCommit && (
            <MainlineSelector
              parents={displayCommit.parents}
              parentDetails={parentDetails}
              mainline={mainline}
              disabled={mutating}
              onChange={setMainline}
            />
          )}

          <label className="flex cursor-pointer items-start justify-between gap-3 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] px-3.5 py-3 transition-[background-color,border-color] duration-150 hover:border-[var(--border-hover)] hover:bg-[var(--surface-hover)]">
            <div className="min-w-0">
              <div className="type-compact-medium text-[var(--text-primary)]">
                {t('commitOp.revert.noCommitLabel')}
              </div>
              <p className="type-meta mt-0.5 text-[var(--text-tertiary)]">
                {t('commitOp.revert.noCommitDesc')}
              </p>
            </div>
            <input
              type="checkbox"
              checked={noCommit}
              disabled={mutating}
              onChange={(event) => setNoCommit(event.target.checked)}
              className="focus-ring mt-0.5 h-4 w-4 shrink-0 rounded-[var(--radius-2xs)] accent-[var(--accent)]"
            />
          </label>

          <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--success-border)] bg-[var(--success-soft)] px-3.5 py-2.5">
            <div className="flex items-center gap-1.5">
              <ShieldCheck
                aria-hidden="true"
                className="h-3.5 w-3.5 text-[var(--success)]"
                strokeWidth={1.75}
              />
              <Eyebrow className="text-[var(--success)]">SAFE FOR SHARED BRANCHES</Eyebrow>
            </div>
            <p className="type-compact text-[var(--text-primary)]">
              {t('commitOp.revert.safeNote')}
            </p>
          </div>
        </div>
      )}
    </Dialog>
  )
}

export interface ResetBranchDialogProps {
  open: boolean
  repoPath: string | null
  commit: CommitSummary | null
  targetBranchLabel: string
  isDetached: boolean
  hasInProgressOp: boolean
  mutating: boolean
  onClose: () => void
  onSwitchToRevertHead?: () => void
  onSubmit: (commit: CommitSummary, mode: ResetMode) => Promise<boolean>
}

/**
 * 重置分支到此提交（git reset）弹窗：
 * 强防呆设计：若待回退提交包含已推送历史则永久锁定 Reset，仅引导改用安全还原（Revert）；
 * 选中 Hard 模式时需手动勾选风险确认复选框后才解锁红色确认按钮，默认焦点落「取消」。
 */
export function ResetBranchDialog({
  open,
  repoPath,
  commit,
  targetBranchLabel,
  isDetached,
  hasInProgressOp,
  mutating,
  onClose,
  onSwitchToRevertHead,
  onSubmit,
}: ResetBranchDialogProps) {
  const { t } = useI18n()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const lastCommitRef = useRef<CommitSummary | null>(null)
  if (commit) {
    lastCommitRef.current = commit
  }
  const displayCommit = commit ?? lastCommitRef.current

  const [mode, setMode] = useState<ResetMode>('mixed')
  const [hardConfirmed, setHardConfirmed] = useState(false)
  const [preview, setPreview] = useState<ResetPreview | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState(false)
  const seqRef = useRef(0)

  useEffect(() => {
    if (!open || !repoPath || !commit) {
      seqRef.current += 1
      return
    }
    setMode('mixed')
    setHardConfirmed(false)
    setPreview(null)
    setPreviewError(false)
    setPreviewLoading(true)

    const seq = ++seqRef.current
    void repoResetPreview(repoPath, commit.hash)
      .then((res) => {
        if (seqRef.current !== seq) return
        setPreview(res)
      })
      .catch(() => {
        if (seqRef.current !== seq) return
        setPreviewError(true)
      })
      .finally(() => {
        if (seqRef.current === seq) {
          setPreviewLoading(false)
        }
      })
  }, [commit, open, repoPath])

  const pushedBlocked = Boolean(preview && preview.pushedCommitsCount > 0)
  const optionsDisabled =
    mutating || previewLoading || pushedBlocked || Boolean(preview?.isSameAsHead) || isDetached || hasInProgressOp

  const canSubmit =
    Boolean(commit) &&
    !mutating &&
    !previewLoading &&
    canResetSubmit(preview, mode, hardConfirmed, isDetached, hasInProgressOp)

  const modeOptions = useMemo(
    () => [
      {
        id: 'soft' as const,
        title: t('commitOp.reset.modeSoftTitle'),
        badge: t('commitOp.reset.modeSoftBadge'),
        desc: t('commitOp.reset.modeSoftDesc'),
        tags: [
          { label: t('commitOp.reset.tagHistoryRewind'), tone: 'neutral' as const },
          { label: t('commitOp.reset.tagIndexKept'), tone: 'success' as const },
          { label: t('commitOp.reset.tagWorktreeKept'), tone: 'success' as const },
        ],
      },
      {
        id: 'mixed' as const,
        title: t('commitOp.reset.modeMixedTitle'),
        badge: t('commitOp.reset.modeMixedBadge'),
        desc: t('commitOp.reset.modeMixedDesc'),
        tags: [
          { label: t('commitOp.reset.tagHistoryRewind'), tone: 'neutral' as const },
          { label: t('commitOp.reset.tagIndexCleared'), tone: 'neutral' as const },
          { label: t('commitOp.reset.tagWorktreeKept'), tone: 'success' as const },
        ],
      },
      {
        id: 'hard' as const,
        title: t('commitOp.reset.modeHardTitle'),
        badge: t('commitOp.reset.modeHardBadge'),
        desc: t('commitOp.reset.modeHardDesc', { dirty: preview?.dirtyCount ?? 0 }),
        tags: [
          { label: t('commitOp.reset.tagHistoryRewind'), tone: 'neutral' as const },
          { label: t('commitOp.reset.tagIndexCleared'), tone: 'danger' as const },
          { label: t('commitOp.reset.tagWorktreeWiped'), tone: 'danger' as const },
        ],
      },
    ],
    [preview?.dirtyCount, t],
  )

  const confirmText =
    mode === 'soft'
      ? t('commitOp.reset.confirmSoft')
      : mode === 'hard'
        ? t('commitOp.reset.confirmHard')
        : t('commitOp.reset.confirmMixed')

  return (
    <Dialog
      open={open && displayCommit !== null}
      onOpenChange={(next) => {
        if (!next && !mutating) onClose()
      }}
      title={t('commitOp.reset.title')}
      description={t('commitOp.reset.subtitle')}
      size="md"
      initialFocusRef={cancelRef}
      footer={
        <>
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
            variant={mode === 'hard' ? 'destructive' : 'primary'}
            size="md"
            isLoading={mutating}
            disabled={!canSubmit}
            onClick={() => {
              if (!commit) return
              void onSubmit(commit, mode).then((ok) => {
                if (ok) onClose()
              })
            }}
          >
            {confirmText}
          </Button>
        </>
      }
    >
      {displayCommit && (
        <div className="space-y-4">
          <dl className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)]">
            <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
              <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                {t('commitOp.common.currentBranch')}
              </dt>
              <dd className="type-meta-mono min-w-0 truncate text-right font-medium text-[var(--text-primary)]">
                {targetBranchLabel || preview?.currentBranch || 'HEAD'}
                {preview?.currentHeadShortHash ? ` (${preview.currentHeadShortHash})` : ''}
              </dd>
            </div>
            <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
              <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                {t('commitOp.reset.targetLabel')}
              </dt>
              <dd className="type-compact min-w-0 break-words text-right text-[var(--text-primary)]">
                <span className="font-mono font-medium">{displayCommit.shortHash}</span>
                <span className="text-[var(--text-secondary)]"> · {displayCommit.subject}</span>
              </dd>
            </div>
            <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
              <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                {t('commitOp.reset.scopeLabel')}
              </dt>
              <dd className="type-compact-medium min-w-0 text-right">
                {previewLoading ? (
                  <span className="text-[var(--text-tertiary)]">
                    {t('commitOp.reset.previewLoading')}
                  </span>
                ) : previewError ? (
                  <span className="text-[var(--danger)]">
                    {t('commitOp.reset.previewFailed')}
                  </span>
                ) : preview?.isSameAsHead ? (
                  <span className="text-[var(--text-tertiary)]">
                    {t('commitOp.reset.scopeSameHead')}
                  </span>
                ) : preview ? (
                  <span className="text-[var(--warning)]">
                    {preview.isTargetAncestor
                      ? t('commitOp.reset.scopeRewindCount', {
                          count: preview.commitsToRewind,
                        })
                      : t('commitOp.reset.scopeMoveBranch', {
                          count: preview.commitsToRewind,
                        })}
                  </span>
                ) : null}
              </dd>
            </div>
          </dl>

          {hasInProgressOp || isDetached ? (
            <GuardrailNotice
              isDetached={isDetached}
              hasInProgressOp={hasInProgressOp}
              dirtyCount={0}
              mutating={mutating}
            />
          ) : null}

          {pushedBlocked && preview && commit && (
            <div className="space-y-2.5 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-3">
              <div className="flex items-center gap-1.5">
                <ShieldAlert
                  aria-hidden="true"
                  className="h-4 w-4 shrink-0 text-[var(--warning)]"
                  strokeWidth={1.75}
                />
                <span className="type-compact-medium text-[var(--text-primary)]">
                  {t('commitOp.reset.pushedBlockedTitle', {
                    count: preview.pushedCommitsCount,
                  })}
                </span>
              </div>
              <p className="type-compact text-[var(--text-secondary)]">
                {preview.commitsToRewind === 1 && preview.isTargetAncestor
                  ? t('commitOp.reset.pushedBlockedDesc')
                  : t('commitOp.reset.pushedBlockedDescMulti')}
              </p>
              {preview.commitsToRewind === 1 &&
                preview.isTargetAncestor &&
                onSwitchToRevertHead && (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={mutating}
                    onClick={() => {
                      onClose()
                      onSwitchToRevertHead()
                    }}
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <span>
                        {t('commitOp.reset.switchToRevert', {
                          hash: preview.currentHeadShortHash,
                        })}
                      </span>
                      <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.65} />
                    </span>
                  </Button>
                )}
            </div>
          )}

          <div className={cn('space-y-2', optionsDisabled && 'opacity-50')}>
            <span className="type-compact-medium block text-[var(--text-secondary)]">
              {t('commitOp.reset.modeTitle')}
            </span>

            {modeOptions.map((item) => {
              const selected = mode === item.id
              const isHard = item.id === 'hard'
              return (
                <label
                  key={item.id}
                  className={cn(
                    'block cursor-pointer rounded-[var(--radius-control)] border p-3 transition-[border-color,background-color] duration-150',
                    selected
                      ? isHard
                        ? 'border-[var(--danger-border)] bg-[var(--danger-soft)]'
                        : 'border-[var(--border-hover)] bg-[var(--surface-raised)]'
                      : 'border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-hover)]',
                    optionsDisabled && 'pointer-events-none',
                  )}
                >
                  <div className="flex items-start gap-2.5">
                    <input
                      type="radio"
                      name="reset-mode"
                      value={item.id}
                      checked={selected}
                      disabled={optionsDisabled}
                      onChange={() => {
                        setMode(item.id)
                        if (item.id !== 'hard') {
                          setHardConfirmed(false)
                        }
                      }}
                      className="focus-ring mt-0.5 h-4 w-4 shrink-0 accent-[var(--accent)]"
                    />
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span
                          className={cn(
                            'type-compact-medium',
                            selected && isHard
                              ? 'text-[var(--danger)]'
                              : 'text-[var(--text-primary)]',
                          )}
                        >
                          {item.title}
                        </span>
                        <span className="type-meta-mono text-[var(--text-tertiary)]">
                          {item.badge}
                        </span>
                      </div>
                      <p className="type-meta text-[var(--text-secondary)]">{item.desc}</p>
                      <div className="flex flex-wrap gap-1.5">
                        {item.tags.map((tag) => (
                          <CapsuleBadge
                            key={tag.label}
                            variant={
                              tag.tone === 'success'
                                ? 'success'
                                : tag.tone === 'danger'
                                  ? 'danger'
                                  : 'subtle'
                            }
                          >
                            {tag.label}
                          </CapsuleBadge>
                        ))}
                      </div>
                    </div>
                  </div>
                </label>
              )
            })}
          </div>

          {mode === 'hard' && !optionsDisabled && preview && (
            <div className="space-y-2 rounded-[var(--radius-control)] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3.5 py-3">
              <Eyebrow className="text-[var(--danger)]">IRREVERSIBLE</Eyebrow>
              <p className="type-compact text-[var(--text-primary)]">
                {t('commitOp.reset.hardDangerNote', { count: preview.commitsToRewind })}
              </p>
              <label className="type-compact-medium flex cursor-pointer items-center gap-2 pt-0.5 text-[var(--danger)]">
                <input
                  type="checkbox"
                  checked={hardConfirmed}
                  disabled={mutating}
                  onChange={(event) => setHardConfirmed(event.target.checked)}
                  className="focus-ring h-4 w-4 shrink-0 rounded-[var(--radius-2xs)] accent-[var(--danger)]"
                />
                <span>{t('commitOp.reset.hardAckLabel')}</span>
              </label>
            </div>
          )}
        </div>
      )}
    </Dialog>
  )
}

export interface CherryPickDialogProps {
  open: boolean
  repoPath: string | null
  commit: CommitSummary | null
  targetBranchLabel: string
  isDetached: boolean
  hasInProgressOp: boolean
  dirtyCount: number
  mutating: boolean
  onClose: () => void
  onGoStash: () => void
  onSubmit: (
    commit: CommitSummary,
    options: { mainline: number | null; noCommit: boolean; appendOrigin: boolean },
  ) => Promise<boolean>
}

/**
 * 拣选提交（git cherry-pick）确认弹窗：
 * 支持单摘其他分支或 Worktree 的指定提交到当前分支，内置脏工作区拦截与合并提交 `-m` 选择。
 */
export function CherryPickDialog({
  open,
  repoPath,
  commit,
  targetBranchLabel,
  isDetached,
  hasInProgressOp,
  dirtyCount,
  mutating,
  onClose,
  onGoStash,
  onSubmit,
}: CherryPickDialogProps) {
  const { t } = useI18n()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const lastCommitRef = useRef<CommitSummary | null>(null)
  if (commit) {
    lastCommitRef.current = commit
  }
  const displayCommit = commit ?? lastCommitRef.current

  const [mainline, setMainline] = useState(1)
  const [noCommit, setNoCommit] = useState(false)
  const [appendOrigin, setAppendOrigin] = useState(true)

  useEffect(() => {
    if (!open) return
    setMainline(1)
    setNoCommit(false)
    setAppendOrigin(true)
  }, [open, commit?.hash])

  const parentDetails = useMergeCommitParents(open, repoPath, displayCommit)
  const isMergeCommit = Boolean(displayCommit && displayCommit.parents.length > 1)

  const canSubmit =
    Boolean(commit) &&
    !mutating &&
    canRunCommitTransferOp({
      dirtyCount,
      isDetached,
      hasInProgressOp,
      isMergeCommit,
      mainline: isMergeCommit ? mainline : null,
    })

  return (
    <Dialog
      open={open && displayCommit !== null}
      onOpenChange={(next) => {
        if (!next && !mutating) onClose()
      }}
      title={t('commitOp.cherryPick.title')}
      description={t('commitOp.cherryPick.subtitle')}
      size="md"
      initialFocusRef={cancelRef}
      footer={
        <>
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
            leftIcon={<Check className="h-3.5 w-3.5" strokeWidth={1.85} />}
            onClick={() => {
              if (!commit) return
              void onSubmit(commit, {
                mainline: isMergeCommit ? mainline : null,
                noCommit,
                appendOrigin: noCommit ? false : appendOrigin,
              }).then((ok) => {
                if (ok) onClose()
              })
            }}
          >
            {noCommit
              ? t('commitOp.cherryPick.confirmStageOnly')
              : t('commitOp.cherryPick.confirmCommit')}
          </Button>
        </>
      }
    >
      {displayCommit && (
        <div className="space-y-4">
          <dl className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)]">
            <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
              <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                {t('commitOp.common.targetCommit')}
              </dt>
              <dd className="type-meta-mono min-w-0 text-right font-medium text-[var(--text-primary)]">
                {displayCommit.shortHash}
                {isMergeCommit
                  ? ` · ${t('commitOp.common.mergeCommitSuffix')}`
                  : ''}
              </dd>
            </div>
            <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
              <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                {t('commitOp.common.commitSubject')}
              </dt>
              <dd className="type-compact min-w-0 break-words text-right text-[var(--text-primary)]">
                {displayCommit.subject}
              </dd>
            </div>
            <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
              <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                {t('commitOp.common.currentBranch')}
              </dt>
              <dd className="type-meta-mono min-w-0 truncate text-right font-medium text-[var(--text-primary)]">
                {targetBranchLabel || 'HEAD'}
              </dd>
            </div>
          </dl>

          <GuardrailNotice
            isDetached={isDetached}
            hasInProgressOp={hasInProgressOp}
            dirtyCount={dirtyCount}
            mutating={mutating}
            onGoStash={() => {
              onClose()
              onGoStash()
            }}
          />

          {isMergeCommit && (
            <MainlineSelector
              parents={displayCommit.parents}
              parentDetails={parentDetails}
              mainline={mainline}
              disabled={mutating}
              onChange={setMainline}
            />
          )}

          <div className="space-y-2">
            <label className="flex cursor-pointer items-start justify-between gap-3 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] px-3.5 py-3 transition-[background-color,border-color] duration-150 hover:border-[var(--border-hover)] hover:bg-[var(--surface-hover)]">
              <div className="min-w-0">
                <div className="type-compact-medium text-[var(--text-primary)]">
                  {t('commitOp.cherryPick.noCommitLabel')}
                </div>
                <p className="type-meta mt-0.5 text-[var(--text-tertiary)]">
                  {t('commitOp.cherryPick.noCommitDesc')}
                </p>
              </div>
              <input
                type="checkbox"
                checked={noCommit}
                disabled={mutating}
                onChange={(event) => setNoCommit(event.target.checked)}
                className="focus-ring mt-0.5 h-4 w-4 shrink-0 rounded-[var(--radius-2xs)] accent-[var(--accent)]"
              />
            </label>

            <label
              className={cn(
                'flex cursor-pointer items-start justify-between gap-3 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] px-3.5 py-3 transition-[background-color,border-color] duration-150 hover:border-[var(--border-hover)] hover:bg-[var(--surface-hover)]',
                noCommit && 'pointer-events-none opacity-40',
              )}
            >
              <div className="min-w-0">
                <div className="type-compact-medium text-[var(--text-primary)]">
                  {t('commitOp.cherryPick.appendOriginLabel')}
                </div>
                <p className="type-meta mt-0.5 text-[var(--text-tertiary)]">
                  {t('commitOp.cherryPick.appendOriginDesc')}
                </p>
              </div>
              <input
                type="checkbox"
                checked={appendOrigin}
                disabled={mutating || noCommit}
                onChange={(event) => setAppendOrigin(event.target.checked)}
                className="focus-ring mt-0.5 h-4 w-4 shrink-0 rounded-[var(--radius-2xs)] accent-[var(--accent)]"
              />
            </label>
          </div>
        </div>
      )}
    </Dialog>
  )
}
