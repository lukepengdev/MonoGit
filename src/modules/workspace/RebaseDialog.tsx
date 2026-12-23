import { useEffect, useRef, useState } from 'react'
import { Button, Dialog, Eyebrow } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { repoRebasePreview, type RebasePreview } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import {
  canSubmitRebase,
  getRebaseBlockReason,
  type RebaseRequestTarget,
} from './rebase-helpers'

export interface RebaseDialogProps {
  open: boolean
  repoPath: string | null
  target: RebaseRequestTarget | null
  currentBranchLabel: string
  isDetached: boolean
  hasInProgressOp: boolean
  mutating: boolean
  onClose: () => void
  onSubmit: (onto: string, autostash: boolean) => Promise<boolean>
}

function RebaseTopologyDiagram({
  ariaLabel,
  isFastForward,
}: {
  ariaLabel: string
  isFastForward: boolean
}) {
  return (
    <div className="rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] px-3.5 py-2.5">
      <svg
        viewBox="0 0 380 48"
        className="h-12 w-full"
        role="img"
        aria-label={ariaLabel}
      >
        {isFastForward ? (
          <>
            <line
              x1="18"
              y1="24"
              x2="132"
              y2="24"
              stroke="var(--chart-1)"
              strokeWidth="1.6"
            />
            <circle cx="18" cy="24" r="4" fill="var(--chart-2)" />
            <circle
              cx="74"
              cy="24"
              r="3.5"
              fill="var(--surface)"
              stroke="var(--chart-1)"
              strokeWidth="1.6"
            />
            <circle cx="132" cy="24" r="4" fill="var(--chart-1)" />
            <text x="158" y="28" fill="var(--text-tertiary)" fontSize="12">
              →
            </text>
            <line
              x1="188"
              y1="24"
              x2="356"
              y2="24"
              stroke="var(--chart-1)"
              strokeWidth="1.6"
            />
            <circle cx="188" cy="24" r="4" fill="var(--chart-1)" />
            <circle cx="272" cy="24" r="4" fill="var(--chart-1)" />
            <circle cx="356" cy="24" r="4.5" fill="var(--chart-2)" />
          </>
        ) : (
          <>
            <circle cx="16" cy="34" r="4" fill="var(--chart-1)" />
            <line
              x1="20"
              y1="34"
              x2="132"
              y2="34"
              stroke="var(--chart-1)"
              strokeWidth="1.6"
            />
            <circle cx="132" cy="34" r="4" fill="var(--chart-1)" />
            <path
              d="M16 34 C 38 34, 42 14, 64 14 L 112 14"
              fill="none"
              stroke="var(--chart-2)"
              strokeWidth="1.6"
            />
            <circle
              cx="64"
              cy="14"
              r="3.5"
              fill="var(--surface)"
              stroke="var(--chart-2)"
              strokeWidth="1.6"
            />
            <circle
              cx="88"
              cy="14"
              r="3.5"
              fill="var(--surface)"
              stroke="var(--chart-2)"
              strokeWidth="1.6"
            />
            <circle cx="112" cy="14" r="3.5" fill="var(--chart-2)" />
            <text x="158" y="28" fill="var(--text-tertiary)" fontSize="12">
              →
            </text>
            <line
              x1="188"
              y1="24"
              x2="242"
              y2="24"
              stroke="var(--chart-1)"
              strokeWidth="1.6"
            />
            <circle cx="188" cy="24" r="4" fill="var(--chart-1)" />
            <circle cx="242" cy="24" r="4" fill="var(--chart-1)" />
            <line
              x1="246"
              y1="24"
              x2="356"
              y2="24"
              stroke="var(--chart-2)"
              strokeWidth="1.6"
            />
            <circle
              cx="284"
              cy="24"
              r="3.5"
              fill="var(--surface)"
              stroke="var(--chart-2)"
              strokeWidth="1.6"
            />
            <circle
              cx="320"
              cy="24"
              r="3.5"
              fill="var(--surface)"
              stroke="var(--chart-2)"
              strokeWidth="1.6"
            />
            <circle cx="356" cy="24" r="4" fill="var(--chart-2)" />
          </>
        )}
      </svg>
    </div>
  )
}

/**
 * 变基当前分支预检与执行弹窗（Mono 2.0 MW-L3）：
 * - 默认焦点落在「取消」按钮防误触；
 * - 展示 <dl> 重放范围预检、微型线性重放拓扑图（--chart-1 / --chart-2）、已推送历史改写提示；
 * - 脏工作区未勾选 --autostash 时显式阻断。
 */
export function RebaseDialog({
  open,
  repoPath,
  target,
  currentBranchLabel,
  isDetached,
  hasInProgressOp,
  mutating,
  onClose,
  onSubmit,
}: RebaseDialogProps) {
  const { t } = useI18n()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const lastTargetRef = useRef<RebaseRequestTarget | null>(null)
  if (target) {
    lastTargetRef.current = target
  }
  const displayTarget = target ?? lastTargetRef.current

  const [autostash, setAutostash] = useState(false)
  const [preview, setPreview] = useState<RebasePreview | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState(false)
  const seqRef = useRef(0)

  useEffect(() => {
    if (!open || !repoPath || !target) {
      seqRef.current += 1
      return
    }
    setAutostash(false)
    setPreview(null)
    setPreviewError(false)
    setPreviewLoading(true)

    const seq = ++seqRef.current
    void repoRebasePreview(repoPath, target.ref)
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
  }, [open, repoPath, target])

  const blockReason = getRebaseBlockReason({
    preview,
    autostash,
    isDetached,
    hasInProgressOp,
  })

  const canSubmit =
    Boolean(target) &&
    !mutating &&
    !previewLoading &&
    canSubmitRebase({
      preview,
      autostash,
      isDetached,
      hasInProgressOp,
    })

  const isFastForward = Boolean(
    preview &&
      !preview.isAlreadyAncestor &&
      !preview.isSameAsHead &&
      preview.commitsToReplay === 0 &&
      preview.ontoAheadCount > 0,
  )

  const branchDisplay =
    currentBranchLabel || preview?.currentBranch || 'HEAD'

  const showAutostashCard = Boolean(
    preview &&
      !preview.isSameAsHead &&
      !preview.isAlreadyAncestor &&
      !isDetached &&
      !preview.isDetached &&
      !hasInProgressOp,
  )

  return (
    <Dialog
      open={open && displayTarget !== null}
      onOpenChange={(next) => {
        if (!next && !mutating) onClose()
      }}
      title={t('rebase.dialog.title')}
      description={t('rebase.dialog.subtitle')}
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
              if (!target) return
              void onSubmit(target.ref, autostash).then((ok) => {
                if (ok) onClose()
              })
            }}
          >
            {isFastForward
              ? t('rebase.dialog.confirmFastForward')
              : t('rebase.dialog.confirmAction')}
          </Button>
        </>
      }
    >
      {displayTarget && (
        <div className="space-y-3.5">
          <dl className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)]">
            <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
              <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                {t('rebase.dialog.rangeLabel')}
              </dt>
              <dd className="type-meta-mono min-w-0 break-all text-right font-medium text-[var(--text-primary)]">
                {branchDisplay} → {displayTarget.displayName}
              </dd>
            </div>

            <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
              <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                {t('rebase.dialog.commitsLabel')}
              </dt>
              <dd className="type-compact-medium min-w-0 text-right">
                {previewLoading ? (
                  <span className="text-[var(--text-tertiary)]">
                    {t('rebase.dialog.loadingPreview')}
                  </span>
                ) : previewError ? (
                  <span className="text-[var(--danger)]">
                    {t('rebase.dialog.previewFailed')}
                  </span>
                ) : preview?.isSameAsHead || preview?.isAlreadyAncestor ? (
                  <span className="text-[var(--text-tertiary)]">
                    {t('rebase.dialog.upToDateValue')}
                  </span>
                ) : isFastForward && preview ? (
                  <span className="text-[var(--success)]">
                    {t('rebase.dialog.fastForwardValue', {
                      count: preview.ontoAheadCount,
                    })}
                  </span>
                ) : preview ? (
                  <span className="type-meta-mono tabular-nums text-[var(--text-primary)]">
                    {preview.pushedCommitsCount > 0
                      ? t('rebase.dialog.replayCountWithPushed', {
                          count: preview.commitsToReplay,
                          pushed: preview.pushedCommitsCount,
                        })
                      : t('rebase.dialog.replayCount', {
                          count: preview.commitsToReplay,
                        })}
                  </span>
                ) : null}
              </dd>
            </div>

            {preview && preview.ontoAheadCount > 0 && (
              <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
                <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                  {t('rebase.dialog.ontoAheadLabel')}
                </dt>
                <dd className="type-meta-mono min-w-0 text-right tabular-nums text-[var(--text-secondary)]">
                  {t('rebase.dialog.ontoAheadValue', {
                    count: preview.ontoAheadCount,
                  })}
                  {preview.ontoShortHash ? ` · ${preview.ontoShortHash}` : ''}
                </dd>
              </div>
            )}
          </dl>

          {preview && !preview.isSameAsHead && !preview.isAlreadyAncestor && (
            <RebaseTopologyDiagram
              ariaLabel={t('rebase.dialog.topologyAria')}
              isFastForward={isFastForward}
            />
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

          {(blockReason === 'same-head' || blockReason === 'already-ancestor') && (
            <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--info-border)] bg-[var(--info-soft)] px-3.5 py-2.5">
              <Eyebrow className="text-[var(--info)]">UP TO DATE</Eyebrow>
              <p className="type-compact text-[var(--text-primary)]">
                {t('rebase.dialog.upToDateDesc')}
              </p>
            </div>
          )}

          {preview &&
            preview.isProtectedBranch &&
            preview.commitsToReplay > 0 &&
            blockReason !== 'in-progress' &&
            blockReason !== 'detached' && (
              <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-2.5">
                <Eyebrow className="text-[var(--warning)]">PROTECTED BRANCH</Eyebrow>
                <p className="type-compact text-[var(--text-primary)]">
                  {t('rebase.dialog.protectedBranchDesc', {
                    branch: branchDisplay,
                  })}
                </p>
              </div>
            )}

          {preview && preview.pushedCommitsCount > 0 && (
            <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-2.5">
              <Eyebrow className="text-[var(--warning)]">REWRITES HISTORY</Eyebrow>
              <p className="type-compact text-[var(--text-primary)]">
                {t('rebase.dialog.rewritesHistoryDesc', {
                  count: preview.pushedCommitsCount,
                })}
              </p>
            </div>
          )}

          {showAutostashCard && preview && (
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
                  {preview.dirtyCount > 0
                    ? t('rebase.dialog.autostashDirtyLabel', {
                        count: preview.dirtyCount,
                      })
                    : t('rebase.dialog.autostashCleanLabel')}
                </div>
                <p className="type-meta mt-0.5 text-[var(--text-tertiary)]">
                  {preview.dirtyCount > 0
                    ? t('rebase.dialog.autostashDirtyDesc')
                    : t('rebase.dialog.autostashCleanDesc')}
                </p>
              </div>
            </label>
          )}

          {blockReason === 'dirty' && preview && (
            <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3.5 py-2.5">
              <Eyebrow className="text-[var(--danger)]">DIRTY WORKSPACE</Eyebrow>
              <p className="type-compact text-[var(--text-primary)]">
                {t('rebase.dialog.dirtyBlockedDesc', {
                  count: preview.dirtyCount,
                })}
              </p>
            </div>
          )}
        </div>
      )}
    </Dialog>
  )
}
