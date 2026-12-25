import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  CapsuleBadge,
  Dialog,
  Eyebrow,
  Textarea,
} from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import type { MergeStrategy, WorktreeInfo } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import {
  formatDefaultSquashMessage,
  formatWorktreeShortLabel,
  getWorktreeMergeBlockReason,
} from './worktree-helpers'

export interface MergeAndCleanupWorktreeDialogProps {
  open: boolean
  target: WorktreeInfo | null
  mainWorktree: WorktreeInfo | null
  mutating: boolean
  onClose: () => void
  onGoReviewWorktree?: (worktreePath: string) => void
  onSubmit: (params: {
    worktreePath: string
    strategy: MergeStrategy
    squashCommitMessage: string | null
    removeWorktree: boolean
    deleteBranch: boolean
  }) => Promise<boolean>
}

export function MergeAndCleanupWorktreeDialog({
  open,
  target,
  mainWorktree,
  mutating,
  onClose,
  onGoReviewWorktree,
  onSubmit,
}: MergeAndCleanupWorktreeDialogProps) {
  const { t } = useI18n()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const lastTargetRef = useRef<WorktreeInfo | null>(null)
  if (target) {
    lastTargetRef.current = target
  }
  const displayTarget = target ?? lastTargetRef.current

  const [strategy, setStrategy] = useState<MergeStrategy>('squash')
  const [squashMessage, setSquashMessage] = useState('')
  const [removeWorktree, setRemoveWorktree] = useState(true)
  const [deleteBranch, setDeleteBranch] = useState(true)

  useEffect(() => {
    if (!open || !target) return
    setStrategy('squash')
    setSquashMessage(formatDefaultSquashMessage(target.branch))
    setRemoveWorktree(!target.isLocked)
    setDeleteBranch(!target.isLocked)
  }, [open, target])

  const blockReason = useMemo(() => {
    if (!displayTarget) return null
    return getWorktreeMergeBlockReason({
      target: displayTarget,
      mainWorktree,
      removeWorktree,
    })
  }, [displayTarget, mainWorktree, removeWorktree])

  const mainBranchLabel =
    displayTarget?.mainBranch ?? mainWorktree?.branch ?? 'main'
  const sourceBranchLabel = displayTarget?.branch ?? 'HEAD'
  const aheadCount = displayTarget?.aheadOfMain ?? 0

  const strategies: Array<{ id: MergeStrategy; label: string; desc: string }> = [
    {
      id: 'squash',
      label: t('worktree.merge.strategySquash'),
      desc: t('worktree.merge.strategySquashDesc'),
    },
    {
      id: 'default',
      label: t('worktree.merge.strategyDefault'),
      desc: t('worktree.merge.strategyDefaultDesc'),
    },
    {
      id: 'no-ff',
      label: t('worktree.merge.strategyNoFf'),
      desc: t('worktree.merge.strategyNoFfDesc'),
    },
  ]

  const canSubmit =
    Boolean(target) &&
    !mutating &&
    blockReason === null &&
    (strategy !== 'squash' || squashMessage.trim().length > 0)

  return (
    <Dialog
      open={open && displayTarget !== null}
      onOpenChange={(next) => {
        if (!next && !mutating) onClose()
      }}
      title={t('worktree.merge.title')}
      description={
        displayTarget
          ? t('worktree.merge.desc', {
              name: formatWorktreeShortLabel(displayTarget),
              target: mainBranchLabel,
            })
          : ''
      }
      size="md"
      initialFocusRef={cancelRef}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <span className="type-meta text-[var(--text-tertiary)]">
            {t('worktree.merge.conflictSafetyNote')}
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
                if (!target) return
                void onSubmit({
                  worktreePath: target.path,
                  strategy,
                  squashCommitMessage:
                    strategy === 'squash' ? squashMessage.trim() : null,
                  removeWorktree,
                  deleteBranch: removeWorktree && deleteBranch,
                }).then((ok) => {
                  if (ok) onClose()
                })
              }}
            >
              {t('worktree.merge.submitAction')}
            </Button>
          </div>
        </div>
      }
    >
      {displayTarget && (
        <div className="space-y-4">
          <dl className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)]">
            <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
              <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                {t('worktree.merge.directionLabel')}
              </dt>
              <dd className="type-meta-mono min-w-0 truncate text-right text-[var(--text-primary)]">
                {sourceBranchLabel} → {mainBranchLabel}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
              <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                {t('worktree.merge.commitsLabel')}
              </dt>
              <dd className="flex items-center gap-2">
                <CapsuleBadge variant={aheadCount > 0 ? 'subtle' : 'success'} mono>
                  {aheadCount > 0
                    ? t('worktree.aheadBadge', { count: aheadCount })
                    : t('worktree.mergedIntoMainBadge', { target: mainBranchLabel })}
                </CapsuleBadge>
              </dd>
            </div>
            <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
              <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                {t('worktree.merge.pathLabel')}
              </dt>
              <dd className="type-meta-mono min-w-0 break-all text-right text-[var(--text-secondary)]">
                {displayTarget.path}
              </dd>
            </div>
          </dl>

          {blockReason === 'locked' && (
            <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-2.5">
              <Eyebrow className="text-[var(--warning)]">LOCKED WORKTREE</Eyebrow>
              <p className="type-compact text-[var(--text-primary)]">
                {displayTarget.lockReason
                  ? t('worktree.merge.lockedWithReason', {
                      reason: displayTarget.lockReason,
                    })
                  : t('worktree.merge.lockedNoReason')}
              </p>
            </div>
          )}

          {(blockReason === 'source-dirty' || blockReason === 'main-dirty') && (
            <div className="flex flex-wrap items-start justify-between gap-3 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-2.5">
              <div className="min-w-0 flex-1 space-y-0.5">
                <Eyebrow className="text-[var(--warning)]">UNCOMMITTED CHANGES</Eyebrow>
                <p className="type-compact text-[var(--text-primary)]">
                  {blockReason === 'source-dirty'
                    ? t('worktree.merge.sourceDirtyBlocked', {
                        count: displayTarget.changeCount,
                      })
                    : t('worktree.merge.mainDirtyBlocked', {
                        count: mainWorktree?.changeCount ?? 0,
                      })}
                </p>
              </div>
              {onGoReviewWorktree && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={mutating}
                  onClick={() => {
                    const reviewPath =
                      blockReason === 'source-dirty'
                        ? displayTarget.path
                        : mainWorktree?.path
                    if (!reviewPath) return
                    onClose()
                    onGoReviewWorktree(reviewPath)
                  }}
                >
                  {t('worktree.merge.goReviewChanges')}
                </Button>
              )}
            </div>
          )}

          <div className="space-y-2">
            <span className="type-compact-medium block text-[var(--text-secondary)]">
              {t('branch.merge.strategyLabel')}
            </span>
            <div
              role="radiogroup"
              aria-label={t('branch.merge.strategyLabel')}
              className="grid grid-cols-1 gap-2 sm:grid-cols-3"
            >
              {strategies.map((item) => {
                const selected = strategy === item.id
                return (
                  <label
                    key={item.id}
                    className={cn(
                      'flex cursor-pointer flex-col gap-0.5 rounded-[var(--radius-control)] border px-3 py-2 transition-[background-color,border-color] duration-150',
                      selected
                        ? 'border-[var(--border-hover)] bg-[var(--selected-strong)]'
                        : 'border-[var(--border)] bg-[var(--surface)] hover:border-[var(--border-hover)] hover:bg-[var(--surface-hover)]',
                      mutating && 'pointer-events-none opacity-40',
                    )}
                  >
                    <div className="flex items-center gap-2">
                      <input
                        type="radio"
                        name="wt-merge-strategy"
                        value={item.id}
                        checked={selected}
                        disabled={mutating}
                        onChange={() => setStrategy(item.id)}
                        className="accent-[var(--accent)]"
                      />
                      <span className="type-compact-medium text-[var(--text-primary)]">
                        {item.label}
                      </span>
                    </div>
                    <span className="type-meta pl-5 text-[var(--text-tertiary)]">
                      {item.desc}
                    </span>
                  </label>
                )
              })}
            </div>
          </div>

          {strategy === 'squash' && (
            <div className="space-y-1.5">
              <label
                htmlFor="wt-squash-message-input"
                className="type-compact-medium block text-[var(--text-secondary)]"
              >
                {t('worktree.merge.squashMsgLabel')}
              </label>
              <Textarea
                id="wt-squash-message-input"
                rows={3}
                value={squashMessage}
                disabled={mutating}
                onChange={(e) => setSquashMessage(e.target.value)}
                placeholder={t('worktree.merge.squashMsgPlaceholder')}
              />
            </div>
          )}

          <div className="space-y-2 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-3">
            <label
              className={cn(
                'flex cursor-pointer items-start gap-2.5',
                mutating && 'pointer-events-none opacity-40',
              )}
            >
              <input
                type="checkbox"
                checked={removeWorktree}
                disabled={mutating}
                onChange={(e) => {
                  const next = e.target.checked
                  setRemoveWorktree(next)
                  if (!next) setDeleteBranch(false)
                }}
                className="focus-ring mt-0.5 h-4 w-4 shrink-0 rounded-[var(--radius-2xs)] accent-[var(--accent)]"
              />
              <div className="min-w-0 flex-1">
                <div className="type-compact-medium text-[var(--text-primary)]">
                  {t('worktree.merge.removeAfterLabel')}
                </div>
                <p className="type-meta text-[var(--text-tertiary)]">
                  {t('worktree.merge.removeAfterDesc')}
                </p>
              </div>
            </label>

            <label
              className={cn(
                'flex cursor-pointer items-start gap-2.5',
                (!removeWorktree || mutating) && 'pointer-events-none opacity-45',
              )}
            >
              <input
                type="checkbox"
                checked={removeWorktree && deleteBranch}
                disabled={!removeWorktree || mutating}
                onChange={(e) => setDeleteBranch(e.target.checked)}
                className="focus-ring mt-0.5 h-4 w-4 shrink-0 rounded-[var(--radius-2xs)] accent-[var(--accent)]"
              />
              <div className="min-w-0 flex-1">
                <div className="type-compact-medium text-[var(--text-primary)]">
                  {t('worktree.merge.deleteBranchLabel', { branch: sourceBranchLabel })}
                </div>
                <p className="type-meta text-[var(--text-tertiary)]">
                  {t('worktree.merge.deleteBranchDesc')}
                </p>
              </div>
            </label>
          </div>
        </div>
      )}
    </Dialog>
  )
}

export interface RemoveWorktreeDialogProps {
  open: boolean
  target: WorktreeInfo | null
  mutating: boolean
  onClose: () => void
  onConfirm: (options: {
    force: boolean
    unlockIfLocked: boolean
    deleteBranch: boolean
    forceDeleteBranch: boolean
  }) => Promise<void>
}

export function RemoveWorktreeDialog({
  open,
  target,
  mutating,
  onClose,
  onConfirm,
}: RemoveWorktreeDialogProps) {
  const { t } = useI18n()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const lastTargetRef = useRef<WorktreeInfo | null>(null)
  if (target) {
    lastTargetRef.current = target
  }
  const displayTarget = target ?? lastTargetRef.current

  const [unlockIfLocked, setUnlockIfLocked] = useState(false)
  const [deleteBranch, setDeleteBranch] = useState(false)

  useEffect(() => {
    if (!open || !target) return
    setUnlockIfLocked(false)
    setDeleteBranch(Boolean(!target.isDetached && target.branch && target.isMergedIntoMain))
  }, [open, target])

  const isMissing = Boolean(displayTarget && (displayTarget.isPrunable || !displayTarget.exists))
  const hasBranch = Boolean(displayTarget && !displayTarget.isDetached && displayTarget.branch)
  const isMerged = Boolean(displayTarget?.isMergedIntoMain)
  const aheadCount = displayTarget?.aheadOfMain ?? 0
  const lockBlocked = Boolean(displayTarget?.isLocked && !unlockIfLocked)
  const canConfirm = Boolean(target) && !mutating && !lockBlocked

  const description = displayTarget
    ? isMissing
      ? t('worktree.remove.descPrunable', { path: displayTarget.path })
      : displayTarget.isDirty
        ? t('worktree.remove.descDirty', {
            path: displayTarget.path,
            count: displayTarget.changeCount,
          })
        : t('worktree.remove.descClean', { path: displayTarget.path })
    : ''

  return (
    <Dialog
      open={open && displayTarget !== null}
      onOpenChange={(next) => {
        if (!next && !mutating) onClose()
      }}
      title={t('worktree.remove.title')}
      description={description}
      size="sm"
      initialFocusRef={cancelRef}
      footer={
        <div className="flex w-full items-center justify-end gap-2">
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
            variant="destructive"
            size="md"
            isLoading={mutating}
            disabled={!canConfirm}
            onClick={() => {
              if (!target) return
              void onConfirm({
                force: target.isDirty,
                unlockIfLocked: target.isLocked && unlockIfLocked,
                deleteBranch: hasBranch && deleteBranch,
                forceDeleteBranch: hasBranch && deleteBranch && !isMerged,
              })
            }}
          >
            {isMissing
              ? t('worktree.remove.confirmPrune')
              : displayTarget?.isDirty
                ? t('worktree.remove.confirmForce')
                : t('worktree.remove.confirmClean')}
          </Button>
        </div>
      }
    >
      {displayTarget && (
        <div className="space-y-3">
          <dl className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)]">
            <div className="flex items-start justify-between gap-3 px-3 py-2">
              <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                {t('worktree.merge.pathLabel')}
              </dt>
              <dd className="type-meta-mono min-w-0 break-all text-right text-[var(--text-secondary)]">
                {displayTarget.path}
              </dd>
            </div>
            {hasBranch && displayTarget.branch && (
              <div className="flex items-center justify-between gap-3 px-3 py-2">
                <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                  {t('worktree.remove.branchStatusLabel')}
                </dt>
                <dd className="flex items-center gap-1.5">
                  <CapsuleBadge variant={isMerged ? 'success' : 'warning'} mono>
                    {isMerged
                      ? t('worktree.mergedIntoMainBadge', {
                          target: displayTarget.mainBranch ?? 'main',
                        })
                      : t('worktree.aheadBadge', { count: aheadCount })}
                  </CapsuleBadge>
                </dd>
              </div>
            )}
          </dl>

          {displayTarget.isLocked && (
            <div className="space-y-2 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3 py-2.5">
              <Eyebrow className="text-[var(--warning)]">LOCKED</Eyebrow>
              <p className="type-compact text-[var(--text-primary)]">
                {displayTarget.lockReason
                  ? t('worktree.remove.lockedWithReason', {
                      reason: displayTarget.lockReason,
                    })
                  : t('worktree.remove.lockedNoReason')}
              </p>
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={unlockIfLocked}
                  disabled={mutating}
                  onChange={(e) => setUnlockIfLocked(e.target.checked)}
                  className="focus-ring h-4 w-4 rounded-[var(--radius-2xs)] accent-[var(--accent)]"
                />
                <span className="type-compact-medium text-[var(--text-primary)]">
                  {t('worktree.remove.unlockAndForceLabel')}
                </span>
              </label>
            </div>
          )}

          {hasBranch && displayTarget.branch && (
            <div className="space-y-2">
              <label
                className={cn(
                  'flex cursor-pointer items-start gap-2.5 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5',
                  mutating && 'pointer-events-none opacity-40',
                )}
              >
                <input
                  type="checkbox"
                  checked={deleteBranch}
                  disabled={mutating}
                  onChange={(e) => setDeleteBranch(e.target.checked)}
                  className="focus-ring mt-0.5 h-4 w-4 shrink-0 rounded-[var(--radius-2xs)] accent-[var(--accent)]"
                />
                <div className="min-w-0 flex-1">
                  <div className="type-compact-medium text-[var(--text-primary)]">
                    {t('worktree.remove.deleteBranchLabel', {
                      branch: displayTarget.branch,
                    })}
                  </div>
                </div>
              </label>

              {deleteBranch && !isMerged && (
                <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3 py-2.5">
                  <Eyebrow className="text-[var(--danger)]">UNMERGED BRANCH</Eyebrow>
                  <p className="type-compact text-[var(--text-primary)]">
                    {t('worktree.remove.unmergedBranchWarning', {
                      branch: displayTarget.branch,
                      target: displayTarget.mainBranch ?? 'main',
                      count: aheadCount,
                    })}
                  </p>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </Dialog>
  )
}

export interface LockWorktreeDialogProps {
  open: boolean
  target: WorktreeInfo | null
  mutating: boolean
  onClose: () => void
  onConfirm: (reason: string | null) => Promise<void>
}

export function LockWorktreeDialog({
  open,
  target,
  mutating,
  onClose,
  onConfirm,
}: LockWorktreeDialogProps) {
  const { t } = useI18n()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const [reason, setReason] = useState('')

  useEffect(() => {
    if (open) setReason('')
  }, [open, target?.path])

  return (
    <Dialog
      open={open && target !== null}
      onOpenChange={(next) => {
        if (!next && !mutating) onClose()
      }}
      title={t('worktree.lock.title')}
      description={
        target
          ? t('worktree.lock.desc', { name: formatWorktreeShortLabel(target) })
          : ''
      }
      size="sm"
      initialFocusRef={cancelRef}
      footer={
        <div className="flex w-full items-center justify-end gap-2">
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
            disabled={mutating || !target}
            onClick={() => {
              void onConfirm(reason.trim() || null)
            }}
          >
            {t('worktree.lock.submitAction')}
          </Button>
        </div>
      }
    >
      <div className="space-y-1.5">
        <label
          htmlFor="wt-lock-reason-input"
          className="type-compact-medium block text-[var(--text-secondary)]"
        >
          {t('worktree.lock.reasonLabel')}
        </label>
        <input
          id="wt-lock-reason-input"
          type="text"
          value={reason}
          disabled={mutating}
          onChange={(e) => setReason(e.target.value)}
          placeholder={t('worktree.lock.reasonPlaceholder')}
          className="focus-ring h-9 w-full rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] px-3 type-compact text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)] hover:border-[var(--border-hover)] disabled:cursor-not-allowed disabled:opacity-45"
        />
      </div>
    </Dialog>
  )
}
