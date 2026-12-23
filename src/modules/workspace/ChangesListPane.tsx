import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Images,
  Maximize2,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Undo2,
} from 'lucide-react'
import { Button, CapsuleBadge, Eyebrow, Textarea, Tooltip } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { appendShortcutHint, useShortcuts } from '@/lib/shortcuts'
import type { RepoStatus, StatusFile } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { buildDefaultMergeCommitMessage } from './branch-helpers'
import {
  resolveChangeFileStats,
  sumStatusStats,
  type ChangesReviewDisplayMode,
} from './changes-review-helpers'
import { formatFileDir } from './diff-helpers'
import { resolveWorkingImageSources } from './image-helpers'
import { useCanvasBackground } from './image-preview'
import { ImageMicroThumbnail } from './ImagePreviewParts'
import { sortChangesWithConflictsFirst } from './merge-helpers'

export interface ChangesListPaneProps {
  repoPath: string
  branchLabel?: string
  status: RepoStatus | null
  loading: boolean
  mutating: boolean
  committing: boolean
  selectedFile: StatusFile | null
  headerSlot?: ReactNode
  imageCount: number
  galleryOpen: boolean
  onToggleGallery: () => void
  onOpenReview?: (mode: ChangesReviewDisplayMode) => void
  onSelectFile: (file: StatusFile) => void
  onRefresh: () => void
  onStagePaths: (paths: string[]) => void
  onUnstagePaths: (paths: string[]) => void
  onRequestDiscardFile: (file: StatusFile) => void
  onRequestAbortMerge?: () => void
  onOpenFileMenu?: (
    file: StatusFile,
    clientX: number,
    clientY: number,
    triggerEl: HTMLElement | null,
  ) => void
  onCommit: (message: string) => Promise<boolean>
}

type FlatRow =
  | {
      type: 'header'
      key: string
      group: 'staged' | 'unstaged'
      count: number
      additions: number
      deletions: number
      showGroupStats: boolean
      collapsed: boolean
    }
  | {
      type: 'file'
      key: string
      file: StatusFile
    }

const STATUS_BADGE_CLASSES: Record<string, string> = {
  M: 'text-[var(--warning)]',
  A: 'text-[var(--success)]',
  D: 'text-[var(--danger)]',
  R: 'text-[var(--info)]',
  C: 'text-[var(--info)]',
  U: 'text-[var(--danger)]',
  '?': 'text-[var(--text-tertiary)]',
}

function renderCommitBranchLabel(template: string, branch: string): ReactNode {
  const token = '{branch}'
  const idx = template.indexOf(token)
  if (idx === -1) return template
  const prefix = template.slice(0, idx).trim()
  const suffix = template.slice(idx + token.length).trim()
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1">
      {prefix && <span className="shrink-0">{prefix}</span>}
      <span className="max-w-[140px] truncate font-mono">{branch}</span>
      {suffix && <span className="shrink-0">{suffix}</span>}
    </span>
  )
}

/**
 * 中栏工作区变更列表与提交区：
 * 采用 @tanstack/react-virtual 虚拟滚动，严格收敛列表行高至 32px（tokens.css 例外 #4）。
 */
export function ChangesListPane({
  repoPath,
  branchLabel,
  status,
  loading,
  mutating,
  committing,
  selectedFile,
  headerSlot,
  imageCount,
  galleryOpen,
  onToggleGallery,
  onOpenReview,
  onSelectFile,
  onRefresh,
  onStagePaths,
  onUnstagePaths,
  onRequestDiscardFile,
  onRequestAbortMerge,
  onOpenFileMenu,
  onCommit,
}: ChangesListPaneProps) {
  const { locale, t } = useI18n()
  const shortcuts = useShortcuts()
  const [thumbBackground] = useCanvasBackground()
  const scrollRef = useRef<HTMLDivElement>(null)
  const [stagedCollapsed, setStagedCollapsed] = useState(false)
  const [unstagedCollapsed, setUnstagedCollapsed] = useState(false)
  const [commitMessage, setCommitMessage] = useState('')
  const prevMergingRef = useRef(false)
  const autoMergeMessageRef = useRef<string | null>(null)

  const isMerging = Boolean(status?.isMerging)

  useEffect(() => {
    if (isMerging && !prevMergingRef.current && status) {
      if (commitMessage.trim().length === 0) {
        const defaultMsg = buildDefaultMergeCommitMessage(status)
        autoMergeMessageRef.current = defaultMsg
        setCommitMessage(defaultMsg)
      }
    } else if (!isMerging && prevMergingRef.current) {
      if (
        autoMergeMessageRef.current &&
        commitMessage.trim() === autoMergeMessageRef.current.trim()
      ) {
        setCommitMessage('')
      }
      autoMergeMessageRef.current = null
    }
    prevMergingRef.current = isMerging
  }, [commitMessage, isMerging, status])

  const staged = useMemo(() => status?.staged ?? [], [status])
  const unstaged = useMemo(
    () => sortChangesWithConflictsFirst(status?.unstaged ?? []),
    [status],
  )
  const stagedStats = useMemo(() => sumStatusStats(staged), [staged])
  const unstagedStats = useMemo(() => sumStatusStats(unstaged), [unstaged])
  const totalStats = useMemo(
    () => ({
      additions: stagedStats.additions + unstagedStats.additions,
      deletions: stagedStats.deletions + unstagedStats.deletions,
    }),
    [stagedStats, unstagedStats],
  )
  const unresolvedCount = useMemo(
    () => unstaged.filter((file) => file.status === 'U').length,
    [unstaged],
  )
  const totalCount = staged.length + unstaged.length

  const flatRows = useMemo<FlatRow[]>(() => {
    const rows: FlatRow[] = []
    const hasBothGroups = staged.length > 0 && unstaged.length > 0
    if (staged.length > 0) {
      rows.push({
        type: 'header',
        key: 'header-staged',
        group: 'staged',
        count: staged.length,
        additions: stagedStats.additions,
        deletions: stagedStats.deletions,
        showGroupStats:
          hasBothGroups && (stagedStats.additions > 0 || stagedStats.deletions > 0),
        collapsed: stagedCollapsed,
      })
      if (!stagedCollapsed) {
        for (const file of staged) {
          rows.push({
            type: 'file',
            key: `staged:${file.path}`,
            file,
          })
        }
      }
    }

    if (unstaged.length > 0) {
      rows.push({
        type: 'header',
        key: 'header-unstaged',
        group: 'unstaged',
        count: unstaged.length,
        additions: unstagedStats.additions,
        deletions: unstagedStats.deletions,
        showGroupStats:
          hasBothGroups && (unstagedStats.additions > 0 || unstagedStats.deletions > 0),
        collapsed: unstagedCollapsed,
      })
      if (!unstagedCollapsed) {
        for (const file of unstaged) {
          rows.push({
            type: 'file',
            key: `unstaged:${file.path}`,
            file,
          })
        }
      }
    }

    return rows
  }, [staged, unstaged, stagedCollapsed, unstagedCollapsed, stagedStats, unstagedStats])

  const virtualizer = useVirtualizer({
    count: flatRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 32,
    overscan: 12,
  })

  const canCommit =
    (staged.length > 0 || isMerging) &&
    unresolvedCount === 0 &&
    commitMessage.trim().length > 0 &&
    !committing &&
    !mutating

  const handleCommitSubmit = async () => {
    if (!canCommit) return
    const ok = await onCommit(commitMessage)
    if (ok) {
      setCommitMessage('')
    }
  }

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (shortcuts.matches('commitStaged', event)) {
      event.preventDefault()
      void handleCommitSubmit()
    }
  }

  const commitShortcut = shortcuts.format('commitStaged')
  const commitPlaceholder = commitShortcut
    ? t('workspace.changes.commitPlaceholder', { shortcut: commitShortcut })
    : t('workspace.changes.commitPlaceholderPlain')
  const refreshTooltip = appendShortcutHint(
    t('workspace.changes.refreshTooltip'),
    shortcuts.format('refresh'),
    locale,
  )

  return (
    <section className="flex h-[280px] max-h-[48%] w-full shrink-0 flex-col border-b border-[var(--border-subtle)] bg-[var(--bg)] md:h-auto md:max-h-none md:w-[300px] md:border-b-0 md:border-r xl:w-[320px]">
      {/* 头部 */}
      <div className="flex h-[52px] shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-4">
        <div className="flex min-w-0 items-center gap-2">
          <span className="type-compact-medium truncate text-[var(--text-primary)]">
            {t('workspace.changes.title')}
          </span>
          <CapsuleBadge variant="subtle" mono>
            {totalCount}
          </CapsuleBadge>
        </div>

        <div className="flex items-center gap-1">
          {totalCount > 0 && onOpenReview && (
            <Tooltip content={t('workspace.changes.reviewAllTooltip')} side="bottom">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t('workspace.changes.reviewAllAction')}
                onClick={() => onOpenReview('all')}
              >
                <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.65} />
              </Button>
            </Tooltip>
          )}
          {imageCount > 0 && (
            <Tooltip content={t('workspace.gallery.toggle')} side="bottom">
              <button
                type="button"
                onClick={onToggleGallery}
                aria-pressed={galleryOpen}
                aria-label={t('workspace.gallery.toggle')}
                className={cn(
                  'focus-ring inline-flex h-8 items-center gap-1.5 rounded-[var(--radius-sm)] px-2 cursor-pointer',
                  'transition-[color,background-color] duration-150',
                  galleryOpen
                    ? 'bg-[var(--selected-strong)] text-[var(--text-primary)]'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                )}
              >
                <Images className="h-3.5 w-3.5" strokeWidth={1.65} />
                <span className="type-meta-mono tabular-nums">{imageCount}</span>
              </button>
            </Tooltip>
          )}
          {headerSlot}
          <Tooltip content={refreshTooltip} side="bottom">
            <Button
              variant="ghost"
              size="icon-sm"
              isLoading={loading}
              aria-label={refreshTooltip}
              onClick={onRefresh}
            >
              <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.65} />
            </Button>
          </Tooltip>
        </div>
      </div>

      {/* 工作区增删总行数汇总条 */}
      {totalCount > 0 && (totalStats.additions > 0 || totalStats.deletions > 0) && (() => {
        const lineTotal = totalStats.additions + totalStats.deletions
        const addPct = lineTotal > 0 ? (totalStats.additions / lineTotal) * 100 : 0
        const delPct = lineTotal > 0 ? (totalStats.deletions / lineTotal) * 100 : 0
        const statsLabel = t('workspace.changes.lineStatsAria', totalStats)
        return (
          <div
            title={statsLabel}
            aria-label={statsLabel}
            className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4"
          >
            <span className="type-meta-mono flex items-center gap-2 tabular-nums">
              <span className="text-[var(--success)]">+{totalStats.additions}</span>
              <span className="text-[var(--danger)]">−{totalStats.deletions}</span>
            </span>
            <span
              aria-hidden="true"
              className="flex h-1 w-14 shrink-0 overflow-hidden rounded-[var(--radius-pill)] bg-[var(--surface-raised)]"
            >
              {totalStats.additions > 0 && (
                <span style={{ width: `${addPct}%` }} className="h-full bg-[var(--success)]" />
              )}
              {totalStats.deletions > 0 && (
                <span style={{ width: `${delPct}%` }} className="h-full bg-[var(--danger)]" />
              )}
            </span>
          </div>
        )
      })()}

      {/* 合并进行中状态横幅（MERGE_HEAD） */}
      {isMerging && (
        <div className="mx-3 mt-3 shrink-0 space-y-2 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <Eyebrow className="text-[var(--warning)]">MERGE IN PROGRESS</Eyebrow>
            {status?.mergeHead && (
              <span className="type-meta-mono text-[var(--text-tertiary)]">
                {status.mergeHead.slice(0, 7)}
              </span>
            )}
          </div>
          <p className="type-compact text-[var(--text-primary)]">
            {unresolvedCount > 0
              ? t('workspace.merge.inProgressDesc', { count: unresolvedCount })
              : t('workspace.merge.readyToCommitDesc')}
          </p>
          {onRequestAbortMerge && (
            <div className="flex justify-end">
              <Button
                variant="destructive"
                size="sm"
                disabled={mutating || committing}
                leftIcon={<Undo2 className="h-3.5 w-3.5" strokeWidth={1.65} />}
                onClick={onRequestAbortMerge}
              >
                {t('workspace.merge.abortAction')}
              </Button>
            </div>
          )}
        </div>
      )}

      {/* 虚拟滚动变更列表 */}
      <div
        ref={scrollRef}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 py-2"
      >
        {loading && !status ? (
          <div className="flex h-full items-center justify-center p-4">
            <span className="type-compact text-[var(--text-tertiary)]">
              {t('workspace.changes.loading')}
            </span>
          </div>
        ) : totalCount === 0 ? (
          <div className="flex h-full items-center justify-center px-6 text-center">
            <span className="type-compact text-[var(--text-tertiary)]">
              {t('workspace.changes.cleanListHint')}
            </span>
          </div>
        ) : (
          <div
            className="relative w-full"
            style={{ height: `${virtualizer.getTotalSize()}px` }}
          >
            {virtualizer.getVirtualItems().map((vItem) => {
              const row = flatRows[vItem.index]
              if (!row) return null

              if (row.type === 'header') {
                const isStagedGroup = row.group === 'staged'
                const bulkLabel = isStagedGroup
                  ? t('workspace.changes.unstageAll')
                  : t('workspace.changes.stageAll')

                return (
                  <div
                    key={row.key}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      height: `${vItem.size}px`,
                      transform: `translateY(${vItem.start}px)`,
                    }}
                    className="flex items-center justify-between gap-1 px-1.5"
                  >
                    <button
                      type="button"
                      onClick={() =>
                        isStagedGroup
                          ? setStagedCollapsed((prev) => !prev)
                          : setUnstagedCollapsed((prev) => !prev)
                      }
                      className="focus-ring inline-flex min-w-0 items-center gap-1 rounded-[var(--radius-xs)] px-1 py-0.5 text-left text-[var(--text-secondary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      {row.collapsed ? (
                        <ChevronRight className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
                      )}
                      <span className="type-compact-medium truncate">
                        {isStagedGroup
                          ? t('workspace.changes.stagedGroup')
                          : t('workspace.changes.unstagedGroup')}
                      </span>
                      <span className="type-meta-mono text-[var(--text-tertiary)]">
                        {row.count}
                      </span>
                      {row.showGroupStats && (
                        <span className="type-meta-mono ml-1 flex shrink-0 items-center gap-1 tabular-nums">
                          <span className="text-[var(--success)]">+{row.additions}</span>
                          <span className="text-[var(--danger)]">−{row.deletions}</span>
                        </span>
                      )}
                    </button>

                    <button
                      type="button"
                      disabled={mutating}
                      onClick={() =>
                        isStagedGroup
                          ? onUnstagePaths([])
                          : onStagePaths([])
                      }
                      className="type-meta focus-ring shrink-0 rounded-[var(--radius-xs)] px-1.5 py-0.5 text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer"
                    >
                      {bulkLabel}
                    </button>
                  </div>
                )
              }

              const { file } = row
              const isSelected =
                selectedFile?.path === file.path && selectedFile?.staged === file.staged
              const { fileName, dirPath } = formatFileDir(file.path)
              const statusColor =
                STATUS_BADGE_CLASSES[file.status] ?? 'text-[var(--text-tertiary)]'
              const imageSources = resolveWorkingImageSources(file)
              const fileStats = resolveChangeFileStats(file)

              return (
                <div
                  key={row.key}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    height: `${vItem.size}px`,
                    transform: `translateY(${vItem.start}px)`,
                  }}
                  className="group relative flex items-center"
                >
                  <button
                    type="button"
                    aria-haspopup={onOpenFileMenu ? 'menu' : undefined}
                    onClick={() => onSelectFile(file)}
                    onKeyDown={(event) => {
                      if (event.shiftKey && event.key === 'F10' && onOpenFileMenu) {
                        event.preventDefault()
                        const rect = event.currentTarget.getBoundingClientRect()
                        onOpenFileMenu(
                          file,
                          rect.left + Math.min(rect.width * 0.5, 160),
                          rect.bottom + 4,
                          event.currentTarget,
                        )
                      }
                    }}
                    onContextMenu={(event) => {
                      if (!onOpenFileMenu) return
                      event.preventDefault()
                      event.stopPropagation()
                      onOpenFileMenu(
                        file,
                        event.clientX,
                        event.clientY,
                        event.currentTarget,
                      )
                    }}
                    aria-current={isSelected ? 'true' : undefined}
                    className={cn(
                      'focus-ring relative flex h-8 w-full items-center gap-2 rounded-[var(--radius-sm)] border px-2 text-left cursor-pointer',
                      'transition-[color,background-color,border-color] duration-150',
                      file.staged || file.status === 'U'
                        ? 'group-hover:pr-8 group-focus-within:pr-8'
                        : 'group-hover:pr-14 group-focus-within:pr-14',
                      isSelected
                        ? 'border-transparent bg-[var(--selected-strong)] text-[var(--text-primary)] before:absolute before:left-0.5 before:top-2 before:bottom-2 before:w-0.5 before:rounded-full before:bg-[var(--accent)]'
                        : 'border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    <span
                      className={cn(
                        'type-badge w-3.5 shrink-0 text-center font-mono',
                        statusColor,
                      )}
                    >
                      {file.status}
                    </span>

                    {imageSources && (
                      <ImageMicroThumbnail
                        repoPath={repoPath}
                        source={imageSources.after ?? imageSources.before}
                        background={thumbBackground}
                        dimmed={!imageSources.after}
                      />
                    )}

                    <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
                      <span
                        className={cn(
                          'type-compact truncate text-[var(--text-primary)]',
                          dirPath ? 'shrink-0 max-w-[65%]' : 'min-w-0',
                          isSelected && 'font-medium',
                        )}
                      >
                        {fileName}
                      </span>
                      {dirPath && (
                        <span className="type-meta min-w-0 truncate text-[var(--text-quaternary)]">
                          {dirPath}
                        </span>
                      )}
                    </span>

                    {fileStats && (
                      <span className="type-meta-mono flex shrink-0 items-center gap-1 tabular-nums group-hover:hidden group-focus-within:hidden">
                        <span className="text-[var(--success)]">+{fileStats.additions}</span>
                        <span className="text-[var(--danger)]">−{fileStats.deletions}</span>
                      </span>
                    )}
                  </button>

                  {/* 悬停快捷操作 */}
                  <div className="pointer-events-none absolute right-1.5 flex items-center gap-0.5 opacity-0 transition-[opacity] duration-150 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100">
                    {file.staged ? (
                      <Tooltip
                        content={t('workspace.changes.unstageFile')}
                        side="top"
                      >
                        <button
                          type="button"
                          disabled={mutating}
                          onClick={(event) => {
                            event.stopPropagation()
                            onUnstagePaths([file.path])
                          }}
                          aria-label={t('workspace.changes.unstageFile')}
                          className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] bg-[var(--surface)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer"
                        >
                          <Minus className="h-3.5 w-3.5" strokeWidth={1.75} />
                        </button>
                      </Tooltip>
                    ) : file.status === 'U' ? (
                      <Tooltip
                        content={t('workspace.changes.markResolved')}
                        side="top"
                      >
                        <button
                          type="button"
                          disabled={mutating}
                          onClick={(event) => {
                            event.stopPropagation()
                            onStagePaths([file.path])
                          }}
                          aria-label={t('workspace.changes.markResolved')}
                          className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] bg-[var(--surface)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer"
                        >
                          <CheckCheck className="h-3.5 w-3.5" strokeWidth={1.75} />
                        </button>
                      </Tooltip>
                    ) : (
                      <>
                        <Tooltip
                          content={t('workspace.changes.discardFile')}
                          side="top"
                        >
                          <button
                            type="button"
                            disabled={mutating}
                            onClick={(event) => {
                              event.stopPropagation()
                              onRequestDiscardFile(file)
                            }}
                            aria-label={t('workspace.changes.discardFile')}
                            className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] bg-[var(--surface)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] disabled:opacity-40 cursor-pointer"
                          >
                            <RotateCcw className="h-3 w-3" strokeWidth={1.75} />
                          </button>
                        </Tooltip>
                        <Tooltip
                          content={t('workspace.changes.stageFile')}
                          side="top"
                        >
                          <button
                            type="button"
                            disabled={mutating}
                            onClick={(event) => {
                              event.stopPropagation()
                              onStagePaths([file.path])
                            }}
                            aria-label={t('workspace.changes.stageFile')}
                            className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] bg-[var(--surface)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer"
                          >
                            <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
                          </button>
                        </Tooltip>
                      </>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* 底部提交区：无变更且无草稿且非合并态时不占位，保留居中空白态呼吸感 */}
      {totalCount === 0 && !isMerging && commitMessage.trim().length === 0 ? null : (
        <div className="shrink-0 space-y-2 border-t border-[var(--border-subtle)] p-3">
          <Textarea
            rows={3}
            value={commitMessage}
            disabled={committing}
            onChange={(event) => setCommitMessage(event.target.value)}
            onKeyDown={handleTextareaKeyDown}
            placeholder={commitPlaceholder}
            aria-label={commitPlaceholder}
            className="type-compact min-h-[72px] resize-none"
          />
          <Button
            variant="primary"
            size="sm"
            fullWidth
            isLoading={committing}
            disabled={!canCommit}
            onClick={() => void handleCommitSubmit()}
          >
            {isMerging
              ? unresolvedCount > 0
                ? t('workspace.merge.unresolvedHint')
                : t('workspace.merge.completeAction')
              : renderCommitBranchLabel(
                  staged.length > 0
                    ? t('workspace.changes.commitToBranchCount', {
                        branch: '{branch}',
                        count: staged.length,
                      })
                    : t('workspace.changes.commitToBranch', { branch: '{branch}' }),
                  branchLabel || 'HEAD',
                )}
          </Button>
        </div>
      )}
    </section>
  )
}
