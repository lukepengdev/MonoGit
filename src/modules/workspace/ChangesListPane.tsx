import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { useVirtualizer } from '@tanstack/react-virtual'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import {
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  ClipboardCopy,
  Download,
  FileUp,
  GitCommitHorizontal,
  History,
  Images,
  Maximize2,
  Minus,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  SlidersHorizontal,
  Undo2,
} from 'lucide-react'
import {
  Button,
  CapsuleBadge,
  Eyebrow,
  Textarea,
  Tooltip,
  useFloatingPopover,
} from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import { appendShortcutHint, useShortcuts } from '@/lib/shortcuts'
import type { InProgressOpKind, RepoStatus, StatusFile } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import {
  buildDefaultInProgressCommitMessage,
  checkHeadRewriteAllowed,
  composeHeadCommitMessage,
  isRebaseInProgress,
  resolveInProgressOp,
} from './commit-ops-helpers'
import {
  canContinueRebase,
  formatRebaseCommitLine,
  formatRebaseStepBadge,
} from './rebase-helpers'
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
  onRequestAbortOperation?: (kind: InProgressOpKind) => void
  onContinueRebase?: () => void
  onRequestSkipRebase?: () => void
  onOpenFileMenu?: (
    file: StatusFile,
    clientX: number,
    clientY: number,
    triggerEl: HTMLElement | null,
  ) => void
  onCommit: (message: string, options?: { noVerify?: boolean }) => Promise<boolean>
  onAmendCommit?: (message: string, options?: { noVerify?: boolean }) => Promise<boolean>
  onRequestUndoLastCommit?: () => void
  onRequestRevertHead?: () => void
  onOpenRepoConfig?: () => void
  onCopyAllDiff?: () => void
  onExportWorkspacePatch?: () => void
  onOpenApplyPatch?: () => void
  commitDraftSeed?: { text: string; seq: number } | null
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
  onRequestAbortOperation,
  onContinueRebase,
  onRequestSkipRebase,
  onOpenFileMenu,
  onCommit,
  onAmendCommit,
  onRequestUndoLastCommit,
  onRequestRevertHead,
  onOpenRepoConfig,
  onCopyAllDiff,
  onExportWorkspacePatch,
  onOpenApplyPatch,
  commitDraftSeed = null,
}: ChangesListPaneProps) {
  const { locale, t } = useI18n()
  const shortcuts = useShortcuts()
  const reducedMotion = useReducedMotion()
  const [thumbBackground] = useCanvasBackground()
  const scrollRef = useRef<HTMLDivElement>(null)
  const commitTextareaRef = useRef<HTMLTextAreaElement>(null)
  const commitMenuTriggerRef = useRef<HTMLButtonElement>(null)
  const commitMenuPanelRef = useRef<HTMLDivElement>(null)

  const [stagedCollapsed, setStagedCollapsed] = useState(false)
  const [unstagedCollapsed, setUnstagedCollapsed] = useState(false)
  const [commitMessage, setCommitMessage] = useState('')
  const [amendMode, setAmendMode] = useState(false)
  const [noVerify, setNoVerify] = useState(false)
  const [commitMenuOpen, setCommitMenuOpen] = useState(false)
  const draftBeforeAmendRef = useRef('')
  const handledDraftSeqRef = useRef(0)
  const prevInProgressRef = useRef(false)
  const autoInProgressMessageRef = useRef<string | null>(null)

  const inProgressOp = resolveInProgressOp(status)
  const isRebase = isRebaseInProgress(inProgressOp)
  const isMerging = Boolean(inProgressOp)
  const rebaseStepBadge = isRebase
    ? formatRebaseStepBadge(inProgressOp?.rebaseProgress)
    : null
  const rebaseCommitLine = isRebase
    ? formatRebaseCommitLine(inProgressOp?.rebaseProgress, inProgressOp?.head)
    : null
  const headCommit = status?.headCommit ?? null
  const rewriteGuard = checkHeadRewriteAllowed(status)

  const closeCommitMenu = useCallback((restoreFocus: boolean) => {
    setCommitMenuOpen(false)
    if (restoreFocus) {
      commitMenuTriggerRef.current?.focus()
    }
  }, [])

  const commitMenuPosition = useFloatingPopover({
    open: commitMenuOpen,
    onClose: closeCommitMenu,
    triggerRef: commitMenuTriggerRef,
    panelRef: commitMenuPanelRef,
    align: 'end',
    preferredSide: 'bottom',
    sideOffset: 6,
    preferredWidth: 256,
    estimatedHeight: 204,
  })

  useEffect(() => {
    setAmendMode(false)
    setNoVerify(false)
    setCommitMenuOpen(false)
    draftBeforeAmendRef.current = ''
  }, [repoPath])

  useEffect(() => {
    if (!commitMenuOpen) return
    const timer = window.setTimeout(() => {
      const first = commitMenuPanelRef.current?.querySelector<HTMLButtonElement>(
        '[role="menuitem"]:not([disabled])',
      )
      first?.focus()
    }, 0)

    const handleMenuKeyDown = (event: globalThis.KeyboardEvent) => {
      const panel = commitMenuPanelRef.current
      if (!panel) return
      const items = Array.from(
        panel.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])'),
      )
      if (items.length === 0) return
      const currentIdx = items.indexOf(document.activeElement as HTMLButtonElement)
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        items[(currentIdx + 1) % items.length]?.focus()
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        items[(currentIdx - 1 + items.length) % items.length]?.focus()
      } else if (event.key === 'Home') {
        event.preventDefault()
        items[0]?.focus()
      } else if (event.key === 'End') {
        event.preventDefault()
        items[items.length - 1]?.focus()
      }
    }

    window.addEventListener('keydown', handleMenuKeyDown)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('keydown', handleMenuKeyDown)
    }
  }, [commitMenuOpen])

  useEffect(() => {
    if (!rewriteGuard.allowed && amendMode) {
      setAmendMode(false)
    }
  }, [amendMode, rewriteGuard.allowed])

  useEffect(() => {
    if (!commitDraftSeed || commitDraftSeed.seq === handledDraftSeqRef.current) return
    handledDraftSeqRef.current = commitDraftSeed.seq
    setAmendMode(false)
    setNoVerify(false)
    setCommitMessage(commitDraftSeed.text)
    if (commitDraftSeed.text.trim().length > 0) {
      window.setTimeout(() => {
        commitTextareaRef.current?.focus()
      }, 0)
    }
  }, [commitDraftSeed])

  useEffect(() => {
    if (isMerging && !prevInProgressRef.current && status) {
      setAmendMode(false)
      if (!isRebase && commitMessage.trim().length === 0) {
        const defaultMsg = buildDefaultInProgressCommitMessage(status)
        if (defaultMsg) {
          autoInProgressMessageRef.current = defaultMsg
          setCommitMessage(defaultMsg)
        }
      }
    } else if (!isMerging && prevInProgressRef.current) {
      if (
        autoInProgressMessageRef.current &&
        commitMessage.trim() === autoInProgressMessageRef.current.trim()
      ) {
        setCommitMessage('')
      }
      autoInProgressMessageRef.current = null
    }
    prevInProgressRef.current = isMerging
  }, [commitMessage, isMerging, isRebase, status])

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
    (staged.length > 0 || isMerging || (amendMode && rewriteGuard.allowed)) &&
    unresolvedCount === 0 &&
    commitMessage.trim().length > 0 &&
    !committing &&
    !mutating

  const handleCommitSubmit = async () => {
    if (!canCommit) return
    if (amendMode && onAmendCommit) {
      const ok = noVerify
        ? await onAmendCommit(commitMessage, { noVerify: true })
        : await onAmendCommit(commitMessage)
      if (ok) {
        setAmendMode(false)
        setNoVerify(false)
        draftBeforeAmendRef.current = ''
        setCommitMessage('')
      }
      return
    }
    const ok = noVerify
      ? await onCommit(commitMessage, { noVerify: true })
      : await onCommit(commitMessage)
    if (ok) {
      setCommitMessage('')
      setNoVerify(false)
    }
  }

  const handleEnterAmendMode = () => {
    if (!headCommit || !rewriteGuard.allowed) return
    draftBeforeAmendRef.current = commitMessage
    setAmendMode(true)
    setCommitMessage(composeHeadCommitMessage(headCommit))
    closeCommitMenu(false)
    window.setTimeout(() => {
      commitTextareaRef.current?.focus()
    }, 0)
  }

  const handleExitAmendMode = () => {
    setAmendMode(false)
    setCommitMessage(draftBeforeAmendRef.current)
    draftBeforeAmendRef.current = ''
  }

  const hasHeadCommitMenuItems =
    Boolean(headCommit) &&
    Boolean(onAmendCommit || onRequestUndoLastCommit || onRequestRevertHead)
  const hasPatchMenuItems = Boolean(
    onCopyAllDiff || onExportWorkspacePatch || onOpenApplyPatch,
  )
  const showCommitActionsMenu = !inProgressOp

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

  const menuItemClass =
    'type-compact focus-ring flex h-8 w-full cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--text-primary)] transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-40'

  const commitPopover =
    typeof document !== 'undefined'
      ? createPortal(
          <AnimatePresence>
            {commitMenuOpen && commitMenuPosition && (
              <motion.div
                ref={commitMenuPanelRef}
                role="menu"
                aria-label={t('workspace.changes.moreCommitActions')}
                initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
                animate={reducedMotion ? { opacity: 1 } : { opacity: 1, scale: 1 }}
                exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
                transition={
                  reducedMotion
                    ? motionTransitions.reduced
                    : motionTransitions.springSnappy
                }
                style={{
                  position: 'fixed',
                  top: `${commitMenuPosition.top}px`,
                  left: `${commitMenuPosition.left}px`,
                  width: `${commitMenuPosition.width}px`,
                  maxWidth: `${commitMenuPosition.maxWidth}px`,
                  maxHeight: `${commitMenuPosition.maxHeight}px`,
                  transformOrigin: commitMenuPosition.transformOrigin,
                }}
                className="z-[75] overflow-y-auto overscroll-contain rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] p-1 shadow-[var(--shadow-elevated)] outline-none select-none"
              >
                {headCommit && hasHeadCommitMenuItems && (
                  <>
                    <div className="mb-1 space-y-0.5 border-b border-[var(--border-subtle)] px-2.5 py-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="type-meta-mono font-medium text-[var(--text-primary)]">
                          {t('workspace.changes.lastCommitLabel')} · {headCommit.shortHash}
                        </span>
                        {headCommit.isPushed && (
                          <CapsuleBadge variant="warning">
                            {t('workspace.changes.pushedBadge')}
                          </CapsuleBadge>
                        )}
                      </div>
                      <p className="type-meta truncate text-[var(--text-tertiary)]">
                        {headCommit.subject}
                      </p>
                    </div>

                    {rewriteGuard.reason === 'pushed' && (
                      <div className="mx-1 mb-1 rounded-[var(--radius-sm)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-2.5 py-2">
                        <p className="type-meta text-[var(--text-primary)]">
                          {t('workspace.changes.amendLockedPushed')}
                        </p>
                      </div>
                    )}

                    {rewriteGuard.reason === 'detached' && (
                      <div className="mx-1 mb-1 rounded-[var(--radius-sm)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-2.5 py-2">
                        <p className="type-meta text-[var(--text-primary)]">
                          {t('workspace.changes.amendLockedDetached')}
                        </p>
                      </div>
                    )}

                    {onAmendCommit && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={mutating || committing || !rewriteGuard.allowed}
                        onClick={handleEnterAmendMode}
                        className={menuItemClass}
                      >
                        <Pencil
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">{t('workspace.changes.amendAction')}</span>
                      </button>
                    )}

                    {onRequestUndoLastCommit && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={mutating || committing || !rewriteGuard.allowed}
                        onClick={() => {
                          closeCommitMenu(false)
                          onRequestUndoLastCommit()
                        }}
                        className={menuItemClass}
                      >
                        <Undo2
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">{t('workspace.changes.undoLastAction')}</span>
                      </button>
                    )}

                    {rewriteGuard.reason === 'pushed' && onRequestRevertHead && (
                      <>
                        <div className="my-1 border-t border-[var(--border-subtle)]" />
                        <button
                          type="button"
                          role="menuitem"
                          disabled={mutating || committing}
                          onClick={() => {
                            closeCommitMenu(false)
                            onRequestRevertHead()
                          }}
                          className={menuItemClass}
                        >
                          <History
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--success)]"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">
                            {t('workspace.changes.goRevertInHistory')}
                          </span>
                        </button>
                      </>
                    )}

                    <div className="my-1 border-t border-[var(--border-subtle)]" />
                  </>
                )}

                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={noVerify}
                  disabled={committing}
                  onClick={() => {
                    setNoVerify((prev) => !prev)
                    closeCommitMenu(false)
                  }}
                  className={cn(menuItemClass, 'justify-between')}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <ShieldAlert
                      aria-hidden="true"
                      className={cn(
                        'h-3.5 w-3.5 shrink-0',
                        noVerify ? 'text-[var(--warning)]' : 'text-[var(--text-tertiary)]',
                      )}
                      strokeWidth={1.65}
                    />
                    <span className="truncate">{t('commitOptions.noVerifyToggle')}</span>
                  </span>
                  {noVerify && (
                    <Check
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-[var(--warning)]"
                      strokeWidth={1.75}
                    />
                  )}
                </button>

                {hasPatchMenuItems && (
                  <>
                    <div className="my-1 border-t border-[var(--border-subtle)]" />
                    {onCopyAllDiff && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={totalCount === 0}
                        onClick={() => {
                          closeCommitMenu(false)
                          onCopyAllDiff()
                        }}
                        className={menuItemClass}
                      >
                        <ClipboardCopy
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">{t('patch.copyAllDiff')}</span>
                      </button>
                    )}
                    {onExportWorkspacePatch && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={totalCount === 0}
                        onClick={() => {
                          closeCommitMenu(false)
                          onExportWorkspacePatch()
                        }}
                        className={menuItemClass}
                      >
                        <Download
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">{t('patch.exportWorkspace')}</span>
                      </button>
                    )}
                    {onOpenApplyPatch && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={mutating || committing}
                        onClick={() => {
                          closeCommitMenu(false)
                          onOpenApplyPatch()
                        }}
                        className={menuItemClass}
                      >
                        <FileUp
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">{t('patch.applyAction')}</span>
                      </button>
                    )}
                  </>
                )}

                {onOpenRepoConfig && (
                  <>
                    <div className="my-1 border-t border-[var(--border-subtle)]" />
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        closeCommitMenu(false)
                        onOpenRepoConfig()
                      }}
                      className={menuItemClass}
                    >
                      <SlidersHorizontal
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                        strokeWidth={1.65}
                      />
                      <span className="truncate">{t('repoConfig.openAction')}</span>
                    </button>
                  </>
                )}
              </motion.div>
            )}
          </AnimatePresence>,
          document.body,
        )
      : null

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
          {showCommitActionsMenu && (
            <Tooltip content={t('workspace.changes.moreCommitActions')} side="bottom">
              <Button
                ref={commitMenuTriggerRef}
                variant={amendMode || noVerify ? 'secondary' : 'ghost'}
                size="icon-sm"
                aria-haspopup="menu"
                aria-expanded={commitMenuOpen}
                aria-label={t('workspace.changes.moreCommitActions')}
                onClick={() => setCommitMenuOpen((prev) => !prev)}
              >
                <MoreHorizontal className="h-3.5 w-3.5" strokeWidth={1.65} />
              </Button>
            </Tooltip>
          )}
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

      {/* 进行中操作状态横幅（MERGE / CHERRY-PICK / REVERT / REBASE 四态统一） */}
      {inProgressOp &&
        (isRebase ? (
          <div
            className={cn(
              'mx-3 mt-3 shrink-0 space-y-2 rounded-[var(--radius-control)] border px-3 py-2.5',
              unresolvedCount > 0
                ? 'border-[var(--warning-border)] bg-[var(--warning-soft)]'
                : 'border-[var(--success-border)] bg-[var(--success-soft)]',
            )}
          >
            <div className="flex items-center justify-between gap-2">
              <Eyebrow
                className={
                  unresolvedCount > 0
                    ? 'text-[var(--warning)]'
                    : 'text-[var(--success)]'
                }
              >
                REBASE IN PROGRESS
              </Eyebrow>
              {rebaseStepBadge && (
                <CapsuleBadge variant="subtle" mono>
                  {rebaseStepBadge}
                </CapsuleBadge>
              )}
            </div>
            {rebaseCommitLine && (
              <p
                title={rebaseCommitLine}
                className="type-meta-mono truncate text-[var(--text-secondary)]"
              >
                {rebaseCommitLine}
              </p>
            )}
            <p className="type-compact text-[var(--text-primary)]">
              {unresolvedCount > 0
                ? t('workspace.rebase.inProgressDesc', { count: unresolvedCount })
                : t('workspace.rebase.readyToContinueDesc')}
            </p>
            <div className="flex flex-wrap items-center justify-end gap-1.5 pt-0.5">
              {onRequestAbortOperation && (
                <Button
                  variant="destructive"
                  size="sm"
                  disabled={mutating || committing}
                  onClick={() => onRequestAbortOperation('rebase')}
                >
                  {t('workspace.rebase.abortAction')}
                </Button>
              )}
              {onRequestSkipRebase && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={mutating || committing}
                  onClick={onRequestSkipRebase}
                >
                  {t('workspace.rebase.skipAction')}
                </Button>
              )}
              {onContinueRebase && (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={
                    !canContinueRebase(unresolvedCount, mutating || committing)
                  }
                  onClick={onContinueRebase}
                >
                  {t('workspace.rebase.continueAction')}
                </Button>
              )}
            </div>
          </div>
        ) : (
          <div className="mx-3 mt-3 shrink-0 space-y-2 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <Eyebrow className="text-[var(--warning)]">
                {inProgressOp.kind === 'cherry-pick'
                  ? 'CHERRY-PICK IN PROGRESS'
                  : inProgressOp.kind === 'revert'
                    ? 'REVERT IN PROGRESS'
                    : 'MERGE IN PROGRESS'}
              </Eyebrow>
              {inProgressOp.head && (
                <span className="type-meta-mono text-[var(--text-tertiary)]">
                  {inProgressOp.head.slice(0, 7)}
                </span>
              )}
            </div>
            <p className="type-compact text-[var(--text-primary)]">
              {inProgressOp.kind === 'cherry-pick'
                ? unresolvedCount > 0
                  ? t('workspace.cherryPick.inProgressDesc', { count: unresolvedCount })
                  : t('workspace.cherryPick.readyToCommitDesc')
                : inProgressOp.kind === 'revert'
                  ? unresolvedCount > 0
                    ? t('workspace.revert.inProgressDesc', { count: unresolvedCount })
                    : t('workspace.revert.readyToCommitDesc')
                  : unresolvedCount > 0
                    ? t('workspace.merge.inProgressDesc', { count: unresolvedCount })
                    : t('workspace.merge.readyToCommitDesc')}
            </p>
            {onRequestAbortOperation && (
              <div className="flex justify-end">
                <Button
                  variant="destructive"
                  size="sm"
                  disabled={mutating || committing}
                  leftIcon={<Undo2 className="h-3.5 w-3.5" strokeWidth={1.65} />}
                  onClick={() => onRequestAbortOperation(inProgressOp.kind)}
                >
                  {inProgressOp.kind === 'cherry-pick'
                    ? t('workspace.cherryPick.abortAction')
                    : inProgressOp.kind === 'revert'
                      ? t('workspace.revert.abortAction')
                      : t('workspace.merge.abortAction')}
                </Button>
              </div>
            )}
          </div>
        ))}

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

      {/* 底部提交区：变基态隐藏普通提交框；无变更且无草稿且非进行中/Amend态时不占位 */}
      {isRebase ||
      (totalCount === 0 && !isMerging && !amendMode && commitMessage.trim().length === 0) ? null : (
        <div className="shrink-0 space-y-2 border-t border-[var(--border-subtle)] p-3">
          {noVerify && (
            <div className="space-y-1 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3 py-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <CapsuleBadge variant="warning">SKIP HOOKS</CapsuleBadge>
                  <span className="type-meta truncate font-medium text-[var(--text-primary)]">
                    {t('commitOptions.noVerifyActiveTitle')}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setNoVerify(false)}
                  className="type-meta focus-ring shrink-0 cursor-pointer rounded-[var(--radius-xs)] px-1 text-[var(--text-secondary)] underline underline-offset-2 transition-[color] duration-150 hover:text-[var(--text-primary)]"
                >
                  {t('commitOptions.noVerifyCancel')}
                </button>
              </div>
              <p className="type-meta text-[var(--text-secondary)]">
                {t('commitOptions.noVerifyActiveDesc')}
              </p>
            </div>
          )}
          {amendMode && headCommit && (
            <div className="space-y-1 rounded-[var(--radius-control)] border border-[var(--info-border)] bg-[var(--info-soft)] px-3 py-2">
              <div className="flex items-center justify-between gap-2">
                <Eyebrow className="text-[var(--info)]">
                  {t('workspace.changes.amendModeEyebrow', { hash: headCommit.shortHash })}
                </Eyebrow>
                <button
                  type="button"
                  onClick={handleExitAmendMode}
                  className="type-meta focus-ring cursor-pointer rounded-[var(--radius-xs)] px-1 text-[var(--text-secondary)] underline underline-offset-2 transition-[color] duration-150 hover:text-[var(--text-primary)]"
                >
                  {t('workspace.changes.amendExit')}
                </button>
              </div>
              <p className="type-meta text-[var(--text-primary)]">
                {staged.length > 0
                  ? t('workspace.changes.amendDescWithStaged', { count: staged.length })
                  : t('workspace.changes.amendDescMessageOnly')}
              </p>
            </div>
          )}
          <Textarea
            ref={commitTextareaRef}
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
            leftIcon={
              amendMode ? (
                <GitCommitHorizontal className="h-3.5 w-3.5" strokeWidth={1.65} />
              ) : undefined
            }
            onClick={() => void handleCommitSubmit()}
          >
            {inProgressOp
              ? unresolvedCount > 0
                ? t('workspace.merge.unresolvedHint')
                : inProgressOp.kind === 'cherry-pick'
                  ? t('workspace.cherryPick.completeAction')
                  : inProgressOp.kind === 'revert'
                    ? t('workspace.revert.completeAction')
                    : t('workspace.merge.completeAction')
              : amendMode
                ? staged.length > 0
                  ? t('workspace.changes.amendSubmitWithStaged', { count: staged.length })
                  : t('workspace.changes.amendSubmitMessageOnly')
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
      {commitPopover}
    </section>
  )
}
