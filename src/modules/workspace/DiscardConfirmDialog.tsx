import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Button, Dialog } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import type { DiffHunk, FileDiff, StatusFile } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { summarizeDiscardFiles } from './changes-tree-helpers'
import type { LinePatchPayload } from './diff-line-patch'

export type DiscardFilesScope = 'selection' | 'dir' | 'all-unstaged' | 'all-workspace'

export interface DiscardConfirmOptions {
  includeUntracked: boolean
}

export type PendingDiscard =
  | { type: 'file'; file: StatusFile; repoPath?: string }
  | {
      type: 'files'
      files: StatusFile[]
      label?: string
      scope?: DiscardFilesScope
      repoPath?: string
    }
  | { type: 'hunk'; diff: FileDiff; hunk: DiffHunk; repoPath?: string }
  | { type: 'lines'; patch: LinePatchPayload; repoPath?: string }

export interface DiscardConfirmDialogProps {
  pendingDiscard: PendingDiscard | null
  stagedCount: number
  mutating: boolean
  onCancel: () => void
  onConfirm: (options: DiscardConfirmOptions) => Promise<void>
  onStashInstead?: (pending: PendingDiscard) => void
}

const PREVIEW_FILE_LIMIT = 80

const STATUS_TEXT_CLASSES: Record<string, string> = {
  M: 'text-[var(--warning)]',
  A: 'text-[var(--success)]',
  D: 'text-[var(--danger)]',
  R: 'text-[var(--info)]',
  C: 'text-[var(--info)]',
  U: 'text-[var(--danger)]',
  '?': 'text-[var(--text-tertiary)]',
}

/**
 * 丢弃工作区变更二次确认弹窗（MW-L3）：
 * - 默认焦点落在「取消」按钮；
 * - 针对单文件、批量未暂存、清空全工作区分别展示受影响范围与已跟踪/未跟踪明细；
 * - 批量丢弃支持按需保留未跟踪文件，并提供「改为储藏…」非破坏性退路。
 */
export function DiscardConfirmDialog({
  pendingDiscard,
  stagedCount,
  mutating,
  onCancel,
  onConfirm,
  onStashInstead,
}: DiscardConfirmDialogProps) {
  const { t } = useI18n()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const includeUntrackedId = useId()
  const ackStagedId = useId()
  const lastPendingRef = useRef<PendingDiscard | null>(null)
  if (pendingDiscard) {
    lastPendingRef.current = pendingDiscard
  }
  const displayPending = pendingDiscard ?? lastPendingRef.current

  const [includeUntracked, setIncludeUntracked] = useState(true)
  const [ackWorkspaceStaged, setAckWorkspaceStaged] = useState(false)

  useEffect(() => {
    if (!pendingDiscard) return
    setIncludeUntracked(true)
    setAckWorkspaceStaged(false)
  }, [pendingDiscard])

  const isFilesDiscard = displayPending?.type === 'files'
  const filesScope: DiscardFilesScope =
    displayPending?.type === 'files' ? (displayPending.scope ?? 'selection') : 'selection'
  const includeStagedFiles = filesScope === 'all-workspace'

  const filesSummary = useMemo(() => {
    if (displayPending?.type !== 'files') {
      return {
        trackedFiles: [] as StatusFile[],
        untrackedOrNewFiles: [] as StatusFile[],
        skippedConflictCount: 0,
      }
    }
    return summarizeDiscardFiles(displayPending.files, includeStagedFiles)
  }, [displayPending, includeStagedFiles])

  const effectiveFiles = useMemo(() => {
    if (!isFilesDiscard) return []
    return includeUntracked
      ? [...filesSummary.trackedFiles, ...filesSummary.untrackedOrNewFiles]
      : filesSummary.trackedFiles
  }, [filesSummary.trackedFiles, filesSummary.untrackedOrNewFiles, includeUntracked, isFilesDiscard])

  const previewRows = useMemo(() => {
    const visible = effectiveFiles.slice(0, PREVIEW_FILE_LIMIT)
    const remaining = Math.max(0, effectiveFiles.length - visible.length)
    return { visible, remaining }
  }, [effectiveFiles])

  const title = (() => {
    if (!displayPending) return ''
    if (displayPending.type === 'lines') return t('workspace.discard.linesTitle')
    if (displayPending.type === 'hunk') return t('workspace.discard.hunkTitle')
    if (displayPending.type === 'file') return t('workspace.discard.fileTitle')
    if (filesScope === 'all-workspace') return t('workspace.discard.allWorkspaceTitle')
    if (filesScope === 'all-unstaged') {
      return displayPending.label
        ? t('workspace.discard.filteredUnstagedTitle')
        : t('workspace.discard.allUnstagedTitle')
    }
    return t('workspace.discard.filesTitle')
  })()

  const description = (() => {
    if (!displayPending) return undefined
    if (displayPending.type === 'file' || displayPending.type === 'files') {
      return t('workspace.discard.subtitle')
    }
    return undefined
  })()

  const singleFile = displayPending?.type === 'file' ? displayPending.file : null
  const singleIsUntracked = singleFile?.status === '?'
  const untrackedCount = filesSummary.untrackedOrNewFiles.length
  const trackedCount = filesSummary.trackedFiles.length

  const canStashInstead = Boolean(
    onStashInstead &&
      displayPending &&
      ((displayPending.type === 'file' && displayPending.file.status !== 'U') ||
        (displayPending.type === 'files' && effectiveFiles.length > 0)),
  )

  const confirmDisabled =
    mutating ||
    !pendingDiscard ||
    (isFilesDiscard &&
      (effectiveFiles.length === 0 ||
        (includeStagedFiles && stagedCount > 0 && !ackWorkspaceStaged)))

  const confirmLabel = (() => {
    if (displayPending?.type === 'file' && singleIsUntracked) {
      return t('workspace.discard.confirmDeleteFileAction')
    }
    if (isFilesDiscard) {
      return t('workspace.discard.confirmCountAction', { count: effectiveFiles.length })
    }
    return t('workspace.discard.confirmAction')
  })()

  return (
    <Dialog
      open={pendingDiscard !== null}
      onOpenChange={(open) => {
        if (!open && !mutating) onCancel()
      }}
      title={title}
      description={description}
      size="sm"
      initialFocusRef={cancelRef}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <div>
            {canStashInstead && pendingDiscard && (
              <Button
                variant="ghost"
                size="md"
                disabled={mutating}
                onClick={() => onStashInstead?.(pendingDiscard)}
              >
                {t('workspace.discard.stashInsteadAction')}
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              ref={cancelRef}
              variant="secondary"
              size="md"
              disabled={mutating}
              onClick={onCancel}
            >
              {t('ui.cancel')}
            </Button>
            <Button
              variant="destructive"
              size="md"
              isLoading={mutating}
              disabled={confirmDisabled}
              onClick={() => {
                void onConfirm({
                  includeUntracked: isFilesDiscard ? includeUntracked : true,
                })
              }}
            >
              {confirmLabel}
            </Button>
          </div>
        </div>
      }
    >
      {displayPending?.type === 'lines' ? (
        <p className="type-body text-[var(--text-secondary)]">
          {t('workspace.discard.linesDesc', {
            path: displayPending.patch.path,
            count: displayPending.patch.selectedCount,
            additions: displayPending.patch.additions,
            deletions: displayPending.patch.deletions,
          })}
        </p>
      ) : displayPending?.type === 'hunk' ? (
        <p className="type-body text-[var(--text-secondary)]">
          {t('workspace.discard.hunkDesc', {
            path: displayPending.diff.path,
            header: displayPending.hunk.header,
          })}
        </p>
      ) : displayPending?.type === 'file' && singleFile ? (
        <div className="space-y-3">
          <dl className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)]">
            <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
              <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                {t('workspace.discard.singleFileLabel')}
              </dt>
              <dd className="type-meta-mono min-w-0 break-all text-right text-[var(--text-primary)]">
                {singleFile.path}
              </dd>
            </div>
            <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
              <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                {t('workspace.discard.singleEffectLabel')}
              </dt>
              <dd
                className={cn(
                  'type-compact-medium text-right',
                  singleIsUntracked
                    ? 'text-[var(--danger)]'
                    : 'text-[var(--text-primary)]',
                )}
              >
                {singleIsUntracked
                  ? t('workspace.discard.singleEffectUntracked')
                  : t('workspace.discard.singleEffectTracked')}
              </dd>
            </div>
          </dl>
        </div>
      ) : displayPending?.type === 'files' ? (
        <div className="space-y-3">
          {displayPending.label && filesScope === 'dir' && (
            <p className="type-compact text-[var(--text-secondary)]">
              {t('workspace.discard.dirFilesDesc', {
                dir: displayPending.label,
                count: effectiveFiles.length,
              })}
            </p>
          )}

          {/* 已跟踪 / 未跟踪分项明细 */}
          <dl className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)]">
            <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
              <dt className="type-compact text-[var(--text-secondary)]">
                {t('workspace.discard.trackedCountLabel')}
              </dt>
              <dd className="type-meta-mono shrink-0 font-medium tabular-nums text-[var(--text-primary)]">
                {t('workspace.discard.countUnit', { count: trackedCount })}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
              <dt className="type-compact text-[var(--text-secondary)]">
                {t('workspace.discard.untrackedCountLabel')}
              </dt>
              <dd
                className={cn(
                  'type-meta-mono shrink-0 font-medium tabular-nums',
                  untrackedCount > 0 && includeUntracked
                    ? 'text-[var(--danger)]'
                    : 'text-[var(--text-tertiary)]',
                )}
              >
                {t('workspace.discard.countUnit', {
                  count: includeUntracked ? untrackedCount : 0,
                })}
                {!includeUntracked && untrackedCount > 0
                  ? t('workspace.discard.keptTag')
                  : ''}
              </dd>
            </div>
          </dl>

          {/* 未跟踪新建文件可选开关 */}
          {untrackedCount > 0 && (
            <label
              htmlFor={includeUntrackedId}
              className="flex cursor-pointer items-start gap-2.5 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5 transition-[border-color,background-color] duration-150 hover:border-[var(--border-hover)] hover:bg-[var(--surface-hover)]"
            >
              <input
                id={includeUntrackedId}
                type="checkbox"
                checked={includeUntracked}
                disabled={mutating}
                onChange={(event) => setIncludeUntracked(event.target.checked)}
                className="focus-ring mt-0.5 h-3.5 w-3.5 shrink-0 cursor-pointer rounded-[var(--radius-xs)] accent-[var(--accent)]"
              />
              <span className="min-w-0 space-y-0.5">
                <span className="type-compact-medium block text-[var(--text-primary)]">
                  {t('workspace.discard.includeUntrackedLabel', { count: untrackedCount })}
                </span>
                <span className="type-meta block text-[var(--text-tertiary)]">
                  {t('workspace.discard.includeUntrackedDesc')}
                </span>
              </span>
            </label>
          )}

          {/* 已暂存保留提示或清空全工作区警示确认 */}
          {!includeStagedFiles && stagedCount > 0 && (
            <div className="flex items-center gap-2 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] px-3.5 py-2">
              <span
                aria-hidden="true"
                className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--success)]"
              />
              <span className="type-compact text-[var(--text-primary)]">
                {t('workspace.discard.stagedSafeNote', { count: stagedCount })}
              </span>
            </div>
          )}

          {includeStagedFiles && stagedCount > 0 && (
            <div className="space-y-2 rounded-[var(--radius-control)] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3.5 py-2.5">
              <p className="type-compact text-[var(--danger)]">
                {t('workspace.discard.workspaceStagedWarn', { count: stagedCount })}
              </p>
              <label
                htmlFor={ackStagedId}
                className="flex cursor-pointer items-center gap-2 text-[var(--text-primary)]"
              >
                <input
                  id={ackStagedId}
                  type="checkbox"
                  checked={ackWorkspaceStaged}
                  disabled={mutating}
                  onChange={(event) => setAckWorkspaceStaged(event.target.checked)}
                  className="focus-ring h-3.5 w-3.5 shrink-0 cursor-pointer rounded-[var(--radius-xs)] accent-[var(--danger)]"
                />
                <span className="type-compact-medium">
                  {t('workspace.discard.workspaceAckLabel', { count: stagedCount })}
                </span>
              </label>
            </div>
          )}

          {/* 受影响文件清单 */}
          <div className="max-h-36 overflow-y-auto overscroll-contain rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] divide-y divide-[var(--border-subtle)]">
            {effectiveFiles.length === 0 ? (
              <p className="type-compact px-3.5 py-3 text-center text-[var(--text-tertiary)]">
                {t('workspace.discard.emptySelectionHint')}
              </p>
            ) : (
              <>
                {previewRows.visible.map((file) => {
                  const isDelete =
                    (!file.staged && file.status === '?') ||
                    (includeStagedFiles && file.staged && file.status === 'A')
                  const actionTag = isDelete
                    ? t('workspace.discard.rowTagDelete')
                    : file.staged
                      ? t('workspace.discard.rowTagUnstageRestore')
                      : t('workspace.discard.rowTagRestore')
                  return (
                    <div
                      key={`${file.staged ? 's' : 'u'}:${file.path}`}
                      className="flex items-center justify-between gap-2 px-3 py-1.5"
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span
                          className={cn(
                            'type-badge w-3 shrink-0 text-center font-mono',
                            STATUS_TEXT_CLASSES[file.status] ?? 'text-[var(--text-tertiary)]',
                          )}
                        >
                          {file.status}
                        </span>
                        <span className="type-meta-mono truncate text-[var(--text-primary)]">
                          {file.path}
                        </span>
                      </span>
                      <span
                        className={cn(
                          'type-meta shrink-0',
                          isDelete
                            ? 'text-[var(--danger)]'
                            : 'text-[var(--text-tertiary)]',
                        )}
                      >
                        {actionTag}
                      </span>
                    </div>
                  )
                })}
                {previewRows.remaining > 0 && (
                  <div className="type-meta px-3 py-1.5 text-center text-[var(--text-tertiary)]">
                    {t('workspace.discard.moreFilesHint', {
                      count: previewRows.remaining,
                    })}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      ) : null}
    </Dialog>
  )
}
