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
  Archive,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  ClipboardCopy,
  Download,
  FileUp,
  Filter,
  Folder,
  FolderTree,
  GitCommitHorizontal,
  History,
  Images,
  List,
  Maximize2,
  Minus,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  SlidersHorizontal,
  Undo2,
  X,
} from 'lucide-react'
import {
  Button,
  CapsuleBadge,
  Eyebrow,
  Textarea,
  Tooltip,
  hasOpenDialog,
  useFloatingPopover,
} from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import { appendShortcutHint, useShortcuts } from '@/lib/shortcuts'
import type {
  InProgressOpKind,
  RepoStatus,
  StashPushMode,
  StatusFile,
} from '@/lib/tauri'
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
  changeFileKey,
  sumStatusStats,
  type ChangesReviewDisplayMode,
} from './changes-review-helpers'
import {
  CHANGES_STATUS_FILTERS,
  collectStashablePaths,
  computeChangesStagedLayout,
  computeRangeSelection,
  countChangesStatusFilters,
  filterStatusFiles,
  flattenChangesRows,
  partitionDiscardFiles,
  pruneSelectionKeys,
  type ChangesStatusFilter,
  type ChangesViewMode,
} from './changes-tree-helpers'
import type { DiscardFilesScope } from './DiscardConfirmDialog'
import { formatFileDir } from './diff-helpers'
import { resolveWorkingImageSources } from './image-helpers'
import { useCanvasBackground } from './image-preview'
import { ImageMicroThumbnail } from './ImagePreviewParts'
import { sortChangesWithConflictsFirst } from './merge-helpers'

export interface ChangeDirContextTarget {
  group: 'staged' | 'unstaged'
  dirPath: string
  displayName: string
  files: StatusFile[]
}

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
  onRequestDiscardFiles?: (
    files: StatusFile[],
    label?: string,
    scope?: DiscardFilesScope,
  ) => void
  onRequestStashPaths?: (paths: string[]) => void
  onRequestCreateStash?: (defaultMode?: StashPushMode) => void
  viewMode?: ChangesViewMode
  onViewModeChange?: (mode: ChangesViewMode) => void
  initialDraft?: string
  onCommitDraftChange?: (repoPath: string, text: string) => void
  onRequestAbortOperation?: (kind: InProgressOpKind) => void
  onContinueRebase?: () => void
  onRequestSkipRebase?: () => void
  onOpenFileMenu?: (
    file: StatusFile,
    clientX: number,
    clientY: number,
    triggerEl: HTMLElement | null,
    selectedFiles?: StatusFile[],
  ) => void
  onOpenDirMenu?: (
    dir: ChangeDirContextTarget,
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
  onRequestDiscardFiles,
  onRequestStashPaths,
  onRequestCreateStash,
  viewMode: controlledViewMode,
  onViewModeChange,
  initialDraft = '',
  onCommitDraftChange,
  onRequestAbortOperation,
  onContinueRebase,
  onRequestSkipRebase,
  onOpenFileMenu,
  onOpenDirMenu,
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
  const searchInputRef = useRef<HTMLInputElement>(null)
  const commitTextareaRef = useRef<HTMLTextAreaElement>(null)
  const commitMenuTriggerRef = useRef<HTMLButtonElement>(null)
  const commitMenuPanelRef = useRef<HTMLDivElement>(null)
  const unstagedMenuTriggerRef = useRef<HTMLButtonElement>(null)
  const unstagedMenuPanelRef = useRef<HTMLDivElement>(null)
  const filterMenuTriggerRef = useRef<HTMLButtonElement>(null)
  const filterMenuPanelRef = useRef<HTMLDivElement>(null)

  const [trackedRepoPath, setTrackedRepoPath] = useState(repoPath)
  const [stagedCollapsed, setStagedCollapsed] = useState(false)
  const [unstagedCollapsed, setUnstagedCollapsed] = useState(false)
  const [localViewMode, setLocalViewMode] = useState<ChangesViewMode>('flat')
  const [searchQuery, setSearchQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<ChangesStatusFilter>('all')
  const [filterMenuOpen, setFilterMenuOpen] = useState(false)
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(() => new Set())
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set())
  const [anchorKey, setAnchorKey] = useState<string | null>(null)
  const [commitMessage, setCommitMessage] = useState(() => initialDraft)
  const [amendMode, setAmendMode] = useState(false)
  const [noVerify, setNoVerify] = useState(false)
  const [commitMenuOpen, setCommitMenuOpen] = useState(false)
  const [unstagedMenuOpen, setUnstagedMenuOpen] = useState(false)
  const draftBeforeAmendRef = useRef('')
  const handledDraftSeqRef = useRef(0)
  const prevRepoPathRef = useRef(repoPath)
  const userEditedDraftRef = useRef(false)
  const prevInProgressRef = useRef(false)
  const autoInProgressMessageRef = useRef<string | null>(null)

  if (trackedRepoPath !== repoPath) {
    setTrackedRepoPath(repoPath)
    setAmendMode(false)
    setNoVerify(false)
    setCommitMenuOpen(false)
    setUnstagedMenuOpen(false)
    setFilterMenuOpen(false)
    setSearchQuery('')
    setStatusFilter('all')
    setCollapsedDirs(new Set())
    setSelectedKeys(new Set())
    setAnchorKey(null)
    setCommitMessage(initialDraft)
  }

  const viewMode = controlledViewMode ?? localViewMode
  const handleToggleViewMode = () => {
    const next: ChangesViewMode = viewMode === 'tree' ? 'flat' : 'tree'
    if (onViewModeChange) {
      onViewModeChange(next)
    } else {
      setLocalViewMode(next)
    }
  }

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

  const closeUnstagedMenu = useCallback((restoreFocus: boolean) => {
    setUnstagedMenuOpen(false)
    if (restoreFocus) {
      unstagedMenuTriggerRef.current?.focus()
    }
  }, [])

  const closeFilterMenu = useCallback((restoreFocus: boolean) => {
    setFilterMenuOpen(false)
    if (restoreFocus) {
      filterMenuTriggerRef.current?.focus()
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
    estimatedHeight: 280,
  })

  const unstagedMenuPosition = useFloatingPopover({
    open: unstagedMenuOpen,
    onClose: closeUnstagedMenu,
    triggerRef: unstagedMenuTriggerRef,
    panelRef: unstagedMenuPanelRef,
    align: 'end',
    preferredSide: 'bottom',
    sideOffset: 6,
    preferredWidth: 224,
    estimatedHeight: 136,
  })

  const filterMenuPosition = useFloatingPopover({
    open: filterMenuOpen,
    onClose: closeFilterMenu,
    triggerRef: filterMenuTriggerRef,
    panelRef: filterMenuPanelRef,
    align: 'end',
    preferredSide: 'bottom',
    sideOffset: 6,
    preferredWidth: 208,
    estimatedHeight: 248,
  })

  useEffect(() => {
    const repoChanged = prevRepoPathRef.current !== repoPath
    prevRepoPathRef.current = repoPath
    if (repoChanged) {
      draftBeforeAmendRef.current = ''
      userEditedDraftRef.current = false
      return
    }
    if (!userEditedDraftRef.current && !amendMode && !isMerging) {
      setCommitMessage((prev) => (prev === '' && initialDraft !== '' ? initialDraft : prev))
    }
  }, [amendMode, initialDraft, isMerging, repoPath])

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
    const isCleared = commitDraftSeed.text.trim().length === 0
    userEditedDraftRef.current = !isCleared
    setAmendMode(false)
    setNoVerify(false)
    setCommitMessage(commitDraftSeed.text)
    onCommitDraftChange?.(repoPath, commitDraftSeed.text)
    if (!isCleared) {
      window.setTimeout(() => {
        commitTextareaRef.current?.focus()
      }, 0)
    }
  }, [commitDraftSeed, onCommitDraftChange, repoPath])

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

  useEffect(() => {
    if (!filterMenuOpen) return
    const timer = window.setTimeout(() => {
      const first = filterMenuPanelRef.current?.querySelector<HTMLButtonElement>(
        '[role="menuitemradio"]:not([disabled])',
      )
      first?.focus()
    }, 0)

    const handleMenuKeyDown = (event: globalThis.KeyboardEvent) => {
      const panel = filterMenuPanelRef.current
      if (!panel) return
      const items = Array.from(
        panel.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not([disabled])'),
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
  }, [filterMenuOpen])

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

  const filteredFiles = useMemo(
    () => filterStatusFiles(staged, unstaged, searchQuery, statusFilter),
    [searchQuery, staged, statusFilter, unstaged],
  )
  const isFilterActive = searchQuery.trim().length > 0 || statusFilter !== 'all'
  const filteredTotalCount =
    filteredFiles.staged.length + filteredFiles.unstaged.length
  const filteredStagedStats = useMemo(
    () => sumStatusStats(filteredFiles.staged),
    [filteredFiles.staged],
  )
  const filteredUnstagedStats = useMemo(
    () => sumStatusStats(filteredFiles.unstaged),
    [filteredFiles.unstaged],
  )
  const filterCounts = useMemo(
    () => countChangesStatusFilters(staged, unstaged, searchQuery),
    [searchQuery, staged, unstaged],
  )

  const flatRows = useMemo(
    () =>
      flattenChangesRows({
        staged: filteredFiles.staged,
        unstaged: filteredFiles.unstaged,
        viewMode,
        stagedCollapsed,
        unstagedCollapsed,
        collapsedDirs,
        stagedStats: filteredStagedStats,
        unstagedStats: filteredUnstagedStats,
      }),
    [
      collapsedDirs,
      filteredFiles.staged,
      filteredFiles.unstaged,
      filteredStagedStats,
      filteredUnstagedStats,
      stagedCollapsed,
      unstagedCollapsed,
      viewMode,
    ],
  )

  const allFilesByKey = useMemo(() => {
    const map = new Map<string, StatusFile>()
    for (const file of staged) {
      map.set(changeFileKey(file), file)
    }
    for (const file of unstaged) {
      map.set(changeFileKey(file), file)
    }
    return map
  }, [staged, unstaged])

  const orderedVisibleFileKeys = useMemo(
    () =>
      flatRows
        .filter((row) => row.type === 'file')
        .map((row) => row.fileKey),
    [flatRows],
  )

  useEffect(() => {
    const validKeys = new Set(allFilesByKey.keys())
    setSelectedKeys((prev) => {
      const next = pruneSelectionKeys(prev, validKeys)
      return next.size === prev.size ? prev : next
    })
  }, [allFilesByKey])

  const selectedFilesList = useMemo(() => {
    const list: StatusFile[] = []
    for (const key of selectedKeys) {
      const file = allFilesByKey.get(key)
      if (file) list.push(file)
    }
    return list
  }, [allFilesByKey, selectedKeys])

  const isMultiSelectActive = selectedFilesList.length >= 2

  useEffect(() => {
    if (!unstagedMenuOpen) return
    const timer = window.setTimeout(() => {
      const first = unstagedMenuPanelRef.current?.querySelector<HTMLButtonElement>(
        '[role="menuitem"]:not([disabled])',
      )
      first?.focus()
    }, 0)

    const handleMenuKeyDown = (event: globalThis.KeyboardEvent) => {
      const panel = unstagedMenuPanelRef.current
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
  }, [unstagedMenuOpen])

  useEffect(() => {
    if (selectedKeys.size === 0) return
    const handleEscape = (event: globalThis.KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        hasOpenDialog() ||
        filterMenuOpen ||
        commitMenuOpen ||
        unstagedMenuOpen
      ) {
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setSelectedKeys(new Set())
        setAnchorKey(null)
      }
    }
    window.addEventListener('keydown', handleEscape)
    return () => window.removeEventListener('keydown', handleEscape)
  }, [commitMenuOpen, filterMenuOpen, selectedKeys.size, unstagedMenuOpen])

  const allUnstagedDiscardableFiles = useMemo(() => {
    const source = isFilterActive ? filteredFiles.unstaged : unstaged
    const { trackedPaths, untrackedPaths } = partitionDiscardFiles(source)
    const allowed = new Set([...trackedPaths, ...untrackedPaths])
    return source.filter((file) => !file.staged && allowed.has(file.path))
  }, [filteredFiles.unstaged, isFilterActive, unstaged])

  const allWorkspaceDiscardableFiles = useMemo(() => {
    const combined = [...staged, ...unstaged]
    return combined.filter((file) => file.status !== 'U')
  }, [staged, unstaged])

  useEffect(() => {
    if (unstagedMenuOpen && filteredFiles.unstaged.length === 0) {
      setUnstagedMenuOpen(false)
    }
  }, [filteredFiles.unstaged.length, unstagedMenuOpen])

  const batchUnstagedPaths = useMemo(
    () =>
      selectedFilesList
        .filter((file) => !file.staged && file.status !== 'U')
        .map((file) => file.path),
    [selectedFilesList],
  )
  const batchStagedPaths = useMemo(
    () => selectedFilesList.filter((file) => file.staged).map((file) => file.path),
    [selectedFilesList],
  )
  const batchStashPaths = useMemo(
    () => collectStashablePaths(selectedFilesList),
    [selectedFilesList],
  )
  const batchDiscardableFiles = useMemo(() => {
    const { trackedPaths, untrackedPaths } = partitionDiscardFiles(selectedFilesList)
    const allowedSet = new Set([...trackedPaths, ...untrackedPaths])
    return selectedFilesList.filter((file) => !file.staged && allowedSet.has(file.path))
  }, [selectedFilesList])

  const stagedLayout = useMemo(
    () => computeChangesStagedLayout(flatRows, stagedCollapsed),
    [flatRows, stagedCollapsed],
  )

  const virtualizer = useVirtualizer({
    count: flatRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: stagedLayout.getRowHeight,
    overscan: 12,
  })

  useEffect(() => {
    virtualizer.measure()
  }, [
    collapsedDirs,
    flatRows.length,
    stagedCollapsed,
    stagedLayout.stagedRowCount,
    unstagedCollapsed,
    viewMode,
    virtualizer,
  ])

  const updateDraftMessage = useCallback(
    (nextText: string, markUserEdited = true) => {
      setCommitMessage(nextText)
      if (markUserEdited) {
        userEditedDraftRef.current = true
      }
      if (!amendMode && !isMerging) {
        onCommitDraftChange?.(repoPath, nextText)
      }
    },
    [amendMode, isMerging, onCommitDraftChange, repoPath],
  )

  const canCommit =
    (staged.length > 0 || isMerging || (amendMode && rewriteGuard.allowed)) &&
    unresolvedCount === 0 &&
    commitMessage.trim().length > 0 &&
    !committing &&
    !mutating

  const handleCommitSubmit = async () => {
    if (!canCommit) return
    const amend = amendMode && onAmendCommit
    const submit = amend || onCommit
    const ok = noVerify
      ? await submit(commitMessage, { noVerify: true })
      : await submit(commitMessage)
    if (!ok || prevRepoPathRef.current !== repoPath) return

    if (amend) {
      setAmendMode(false)
      draftBeforeAmendRef.current = ''
    }
    userEditedDraftRef.current = false
    setCommitMessage('')
    setNoVerify(false)
    if (amend || !isMerging) {
      onCommitDraftChange?.(repoPath, '')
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
  const showCommitActionsMenu = !inProgressOp || (totalCount > 0 && Boolean(onOpenReview))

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
            {commitMenuOpen && (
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
                  top: `${commitMenuPosition?.top ?? 0}px`,
                  left: `${commitMenuPosition?.left ?? 0}px`,
                  width: `${commitMenuPosition?.width ?? 256}px`,
                  maxWidth: commitMenuPosition
                    ? `${commitMenuPosition.maxWidth}px`
                    : undefined,
                  maxHeight: commitMenuPosition
                    ? `${commitMenuPosition.maxHeight}px`
                    : undefined,
                  transformOrigin: commitMenuPosition?.transformOrigin ?? '100% 0%',
                  visibility: commitMenuPosition ? 'visible' : 'hidden',
                }}
                className="z-[75] overflow-y-auto overscroll-contain rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] p-1 shadow-[var(--shadow-elevated)] outline-none select-none"
              >
                {totalCount > 0 && onOpenReview && (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        closeCommitMenu(false)
                        onOpenReview('all')
                      }}
                      className={menuItemClass}
                    >
                      <Maximize2
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                        strokeWidth={1.65}
                      />
                      <span className="truncate">{t('workspace.changes.reviewAllTooltip')}</span>
                    </button>
                    {!inProgressOp && (
                      <div className="my-1 border-t border-[var(--border-subtle)]" />
                    )}
                  </>
                )}

                {!inProgressOp && headCommit && hasHeadCommitMenuItems && (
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

                {!inProgressOp && (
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
                )}

                {!inProgressOp && hasPatchMenuItems && (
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

                {!inProgressOp && onOpenRepoConfig && (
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

                {!inProgressOp &&
                  onRequestDiscardFiles &&
                  (allUnstagedDiscardableFiles.length > 0 ||
                    (staged.length > 0 && allWorkspaceDiscardableFiles.length > 0)) && (
                    <>
                      <div className="my-1 border-t border-[var(--border-subtle)]" />
                      {allUnstagedDiscardableFiles.length > 0 && (
                        <button
                          type="button"
                          role="menuitem"
                          disabled={mutating || committing}
                          onClick={() => {
                            closeCommitMenu(false)
                            onRequestDiscardFiles(
                              allUnstagedDiscardableFiles,
                              isFilterActive
                                ? t('workspace.changes.filteredScopeLabel')
                                : undefined,
                              'all-unstaged',
                            )
                          }}
                          className={cn(
                            menuItemClass,
                            'text-[var(--danger)] hover:bg-[var(--danger-soft)]',
                          )}
                        >
                          <RotateCcw
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">
                            {isFilterActive
                              ? t('workspace.changes.discardFilteredUnstagedAction', {
                                  count: allUnstagedDiscardableFiles.length,
                                })
                              : t('workspace.changes.discardAllUnstagedAction', {
                                  count: allUnstagedDiscardableFiles.length,
                                })}
                          </span>
                        </button>
                      )}
                      {staged.length > 0 && allWorkspaceDiscardableFiles.length > 0 && (
                        <button
                          type="button"
                          role="menuitem"
                          disabled={mutating || committing || unresolvedCount > 0}
                          onClick={() => {
                            closeCommitMenu(false)
                            onRequestDiscardFiles(
                              allWorkspaceDiscardableFiles,
                              undefined,
                              'all-workspace',
                            )
                          }}
                          className={cn(
                            menuItemClass,
                            'text-[var(--danger)] hover:bg-[var(--danger-soft)]',
                          )}
                        >
                          <RotateCcw
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">
                            {t('workspace.changes.discardAllWorkspaceAction')}
                          </span>
                        </button>
                      )}
                    </>
                  )}
              </motion.div>
            )}
          </AnimatePresence>,
          document.body,
        )
      : null

  const unstagedMenuStagePaths = (isFilterActive ? filteredFiles.unstaged : unstaged)
    .filter((file) => !file.staged && file.status !== 'U')
    .map((file) => file.path)
  const unstagedMenuStashPaths = collectStashablePaths(
    isFilterActive ? filteredFiles.unstaged : unstaged,
  )

  const unstagedGroupPopover =
    typeof document !== 'undefined'
      ? createPortal(
          <AnimatePresence>
            {unstagedMenuOpen && (
              <motion.div
                ref={unstagedMenuPanelRef}
                role="menu"
                aria-label={t('workspace.changes.unstagedGroupMenuAria')}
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
                  top: `${unstagedMenuPosition?.top ?? 0}px`,
                  left: `${unstagedMenuPosition?.left ?? 0}px`,
                  width: `${unstagedMenuPosition?.width ?? 224}px`,
                  maxWidth: unstagedMenuPosition
                    ? `${unstagedMenuPosition.maxWidth}px`
                    : undefined,
                  maxHeight: unstagedMenuPosition
                    ? `${unstagedMenuPosition.maxHeight}px`
                    : undefined,
                  transformOrigin: unstagedMenuPosition?.transformOrigin ?? '100% 0%',
                  visibility: unstagedMenuPosition ? 'visible' : 'hidden',
                }}
                className="z-[75] overflow-y-auto overscroll-contain rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] p-1 shadow-[var(--shadow-elevated)] outline-none select-none"
              >
                <button
                  type="button"
                  role="menuitem"
                  disabled={mutating || unstagedMenuStagePaths.length === 0}
                  onClick={() => {
                    closeUnstagedMenu(false)
                    if (isFilterActive) {
                      if (unstagedMenuStagePaths.length > 0) {
                        onStagePaths(unstagedMenuStagePaths)
                      }
                    } else {
                      onStagePaths([])
                    }
                  }}
                  className={menuItemClass}
                >
                  <Plus
                    aria-hidden="true"
                    className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                    strokeWidth={1.65}
                  />
                  <span className="truncate">{t('workspace.changes.stageAll')}</span>
                </button>

                {(onRequestCreateStash || onRequestStashPaths) && (
                  <button
                    type="button"
                    role="menuitem"
                    disabled={mutating || unstagedMenuStashPaths.length === 0}
                    onClick={() => {
                      closeUnstagedMenu(false)
                      if (!isFilterActive && onRequestCreateStash) {
                        onRequestCreateStash(staged.length > 0 ? 'keep-index' : 'all')
                      } else if (onRequestStashPaths && unstagedMenuStashPaths.length > 0) {
                        onRequestStashPaths(unstagedMenuStashPaths)
                      }
                    }}
                    className={menuItemClass}
                  >
                    <Archive
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                      strokeWidth={1.65}
                    />
                    <span className="truncate">
                      {t('workspace.changes.stashUnstagedAction')}
                    </span>
                  </button>
                )}

                {onRequestDiscardFiles && allUnstagedDiscardableFiles.length > 0 && (
                  <>
                    <div className="my-1 border-t border-[var(--border-subtle)]" />
                    <button
                      type="button"
                      role="menuitem"
                      disabled={mutating || committing}
                      onClick={() => {
                        closeUnstagedMenu(false)
                        onRequestDiscardFiles(
                          allUnstagedDiscardableFiles,
                          isFilterActive
                            ? t('workspace.changes.filteredScopeLabel')
                            : undefined,
                          'all-unstaged',
                        )
                      }}
                      className={cn(
                        menuItemClass,
                        'text-[var(--danger)] hover:bg-[var(--danger-soft)]',
                      )}
                    >
                      <RotateCcw
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0"
                        strokeWidth={1.65}
                      />
                      <span className="truncate">
                        {isFilterActive
                          ? t('workspace.changes.discardFilteredUnstagedAction', {
                              count: allUnstagedDiscardableFiles.length,
                            })
                          : t('workspace.changes.discardAllUnstagedAction', {
                              count: allUnstagedDiscardableFiles.length,
                            })}
                      </span>
                    </button>
                  </>
                )}
              </motion.div>
            )}
          </AnimatePresence>,
          document.body,
        )
      : null

  const filterPopover =
    typeof document !== 'undefined'
      ? createPortal(
          <AnimatePresence>
            {filterMenuOpen && filterMenuPosition && (
              <motion.div
                ref={filterMenuPanelRef}
                role="menu"
                aria-label={t('workspace.changes.filterStatusAria')}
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
                  top: `${filterMenuPosition.top}px`,
                  left: `${filterMenuPosition.left}px`,
                  width: `${filterMenuPosition.width}px`,
                  maxWidth: `${filterMenuPosition.maxWidth}px`,
                  maxHeight: `${filterMenuPosition.maxHeight}px`,
                  transformOrigin: filterMenuPosition.transformOrigin,
                }}
                className="z-[75] overflow-y-auto overscroll-contain rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] p-1 shadow-[var(--shadow-elevated)] outline-none select-none"
              >
                {CHANGES_STATUS_FILTERS.map((filter) => {
                  const active = statusFilter === filter
                  const count = filterCounts[filter]
                  return (
                    <button
                      key={filter}
                      type="button"
                      role="menuitemradio"
                      aria-checked={active}
                      onClick={() => {
                        setStatusFilter(filter)
                        closeFilterMenu(true)
                      }}
                      className={cn(
                        menuItemClass,
                        'justify-between',
                        active && 'bg-[var(--selected)] font-medium',
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Check
                          aria-hidden="true"
                          className={cn(
                            'h-3.5 w-3.5 shrink-0 text-[var(--accent)]',
                            active ? 'opacity-100' : 'opacity-0',
                          )}
                          strokeWidth={2}
                        />
                        <span className="truncate">
                          {t(`workspace.changes.filter.${filter}`)}
                        </span>
                      </span>
                      <span className="type-meta-mono shrink-0 tabular-nums text-[var(--text-tertiary)]">
                        {count}
                      </span>
                    </button>
                  )
                })}
              </motion.div>
            )}
          </AnimatePresence>,
          document.body,
        )
      : null

  return (
    <section className="flex h-[280px] max-h-[48%] w-full shrink-0 flex-col border-b border-[var(--border-subtle)] bg-[var(--bg)] md:h-auto md:max-h-none md:w-[300px] md:border-b-0 md:border-r xl:w-[320px]">
      {/* 头部（44px 精简内联：短标题 + 总计数 + 总增删，右侧仅储藏/更多/刷新） */}
      <div className="flex h-[44px] shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="type-compact-medium shrink-0 text-[var(--text-primary)]">
            {t('workspace.changes.title')}
          </span>
          {totalCount > 0 && (
            <CapsuleBadge variant="subtle" mono className="shrink-0">
              {isFilterActive ? `${filteredTotalCount}/${totalCount}` : totalCount}
            </CapsuleBadge>
          )}
          {totalCount > 0 && (totalStats.additions > 0 || totalStats.deletions > 0) && (() => {
            const hasBothGroups = staged.length > 0 && unstaged.length > 0
            const statsLabel = hasBothGroups
              ? t('workspace.changes.lineStatsBreakdownAria', {
                  ...totalStats,
                  stagedAdditions: stagedStats.additions,
                  stagedDeletions: stagedStats.deletions,
                  unstagedAdditions: unstagedStats.additions,
                  unstagedDeletions: unstagedStats.deletions,
                })
              : t('workspace.changes.lineStatsAria', totalStats)
            return (
              <span
                title={statsLabel}
                aria-label={statsLabel}
                className="type-meta-mono inline-flex shrink-0 items-center gap-1 tabular-nums"
              >
                <span className="text-[var(--success)]">+{totalStats.additions}</span>
                <span className="text-[var(--danger)]">−{totalStats.deletions}</span>
              </span>
            )
          })()}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {imageCount > 0 && (
            <Tooltip content={t('workspace.gallery.toggle')} side="bottom">
              <button
                type="button"
                onClick={onToggleGallery}
                aria-pressed={galleryOpen}
                aria-label={t('workspace.gallery.toggle')}
                className={cn(
                  'focus-ring inline-flex h-7 items-center gap-1.5 rounded-[var(--radius-sm)] px-2 cursor-pointer',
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
                className="h-7 w-7"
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
              className="h-7 w-7"
            >
              <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.65} />
            </Button>
          </Tooltip>
        </div>
      </div>

      {/* 工作区筛选与目录树切换工具栏 */}
      {totalCount > 0 && (
        <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-[var(--border-subtle)] px-3">
          <div className="relative flex min-w-0 flex-1 items-center">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-[var(--text-tertiary)]"
              strokeWidth={1.65}
            />
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && searchQuery.length > 0) {
                  event.preventDefault()
                  event.stopPropagation()
                  setSearchQuery('')
                }
              }}
              placeholder={t('workspace.changes.searchPlaceholder')}
              aria-label={t('workspace.changes.searchAria')}
              className={cn(
                'type-compact focus-ring h-7 w-full rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] pl-7 text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)]',
                searchQuery.length > 0 ? 'pr-6' : 'pr-2',
              )}
            />
            {searchQuery.length > 0 && (
              <Tooltip content={t('workspace.changes.clearSearch')} side="bottom">
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('')
                    searchInputRef.current?.focus()
                  }}
                  aria-label={t('workspace.changes.clearSearch')}
                  className="focus-ring absolute right-1 inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3 w-3" strokeWidth={1.75} />
                </button>
              </Tooltip>
            )}
          </div>

          <Tooltip content={t('workspace.changes.filterStatusAria')} side="bottom">
            <Button
              ref={filterMenuTriggerRef}
              variant={statusFilter !== 'all' ? 'secondary' : 'ghost'}
              size="icon-sm"
              aria-haspopup="menu"
              aria-expanded={filterMenuOpen}
              aria-label={t('workspace.changes.filterStatusAria')}
              onClick={() => setFilterMenuOpen((prev) => !prev)}
              className="relative h-7 w-7 shrink-0"
            >
              <Filter className="h-3.5 w-3.5" strokeWidth={1.65} />
              {statusFilter !== 'all' && (
                <span
                  aria-hidden="true"
                  className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-[var(--accent)]"
                />
              )}
            </Button>
          </Tooltip>

          <Tooltip
            content={
              viewMode === 'tree'
                ? t('workspace.changes.viewModeFlatTooltip')
                : t('workspace.changes.viewModeTreeTooltip')
            }
            side="bottom"
          >
            <Button
              variant={viewMode === 'tree' ? 'secondary' : 'ghost'}
              size="icon-sm"
              aria-pressed={viewMode === 'tree'}
              aria-label={
                viewMode === 'tree'
                  ? t('workspace.changes.viewModeFlatTooltip')
                  : t('workspace.changes.viewModeTreeTooltip')
              }
              onClick={handleToggleViewMode}
              className="h-7 w-7 shrink-0"
            >
              {viewMode === 'tree' ? (
                <List className="h-3.5 w-3.5" strokeWidth={1.65} />
              ) : (
                <FolderTree className="h-3.5 w-3.5" strokeWidth={1.65} />
              )}
            </Button>
          </Tooltip>
        </div>
      )}

      {/* 多选批量操作条（>= 2 项时显式出现） */}
      {isMultiSelectActive && (
        <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface)] px-3">
          <span className="type-meta-mono truncate font-medium tabular-nums text-[var(--text-primary)]">
            {t('workspace.changes.multiSelectCount', { count: selectedFilesList.length })}
          </span>
          <div className="flex shrink-0 items-center gap-0.5">
            {batchUnstagedPaths.length > 0 && (
              <Tooltip content={t('workspace.changes.multiSelectStage')} side="bottom">
                <button
                  type="button"
                  disabled={mutating}
                  onClick={() => onStagePaths(batchUnstagedPaths)}
                  aria-label={t('workspace.changes.multiSelectStage')}
                  className="focus-ring inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-secondary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
                >
                  <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
                </button>
              </Tooltip>
            )}
            {batchStagedPaths.length > 0 && (
              <Tooltip content={t('workspace.changes.multiSelectUnstage')} side="bottom">
                <button
                  type="button"
                  disabled={mutating}
                  onClick={() => onUnstagePaths(batchStagedPaths)}
                  aria-label={t('workspace.changes.multiSelectUnstage')}
                  className="focus-ring inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-secondary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
                >
                  <Minus className="h-3.5 w-3.5" strokeWidth={1.75} />
                </button>
              </Tooltip>
            )}
            {onRequestStashPaths && batchStashPaths.length > 0 && (
              <Tooltip content={t('workspace.changes.multiSelectStash')} side="bottom">
                <button
                  type="button"
                  disabled={mutating}
                  onClick={() => onRequestStashPaths(batchStashPaths)}
                  aria-label={t('workspace.changes.multiSelectStash')}
                  className="focus-ring inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-secondary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
                >
                  <Archive className="h-3.5 w-3.5" strokeWidth={1.75} />
                </button>
              </Tooltip>
            )}
            {onRequestDiscardFiles && batchDiscardableFiles.length > 0 && (
              <Tooltip content={t('workspace.changes.multiSelectDiscard')} side="bottom">
                <button
                  type="button"
                  disabled={mutating}
                  onClick={() => onRequestDiscardFiles(batchDiscardableFiles)}
                  aria-label={t('workspace.changes.multiSelectDiscard')}
                  className="focus-ring inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-secondary)] transition-[color,background-color] duration-150 hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] disabled:opacity-40"
                >
                  <RotateCcw className="h-3 w-3" strokeWidth={1.75} />
                </button>
              </Tooltip>
            )}
            <Tooltip content={t('workspace.changes.multiSelectClear')} side="bottom">
              <button
                type="button"
                onClick={() => {
                  setSelectedKeys(new Set())
                  setAnchorKey(null)
                }}
                aria-label={t('workspace.changes.multiSelectClear')}
                className="focus-ring inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3.5 w-3.5" strokeWidth={1.75} />
              </button>
            </Tooltip>
          </div>
        </div>
      )}

      {/* 进行中操作状态横幅（MERGE / CHERRY-PICK / REVERT / REBASE / INTERACTIVE REBASE） */}
      {inProgressOp &&
        (isRebase ? (() => {
          const rebaseProgress = inProgressOp.rebaseProgress ?? null
          const isInteractiveRebase = Boolean(rebaseProgress?.isInteractive)
          const totalSteps = rebaseProgress?.totalSteps ?? 0
          const currentStep = rebaseProgress?.currentStep ?? 0
          const currentAction = rebaseProgress?.currentAction ?? null

          return (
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
                  {isInteractiveRebase
                    ? 'INTERACTIVE REBASE IN PROGRESS'
                    : 'REBASE IN PROGRESS'}
                </Eyebrow>
                <div className="flex items-center gap-1.5">
                  {currentAction && (
                    <CapsuleBadge variant="subtle" mono>
                      {currentAction}
                    </CapsuleBadge>
                  )}
                  {rebaseStepBadge && (
                    <CapsuleBadge variant="subtle" mono>
                      {rebaseStepBadge}
                    </CapsuleBadge>
                  )}
                </div>
              </div>
              {isInteractiveRebase && totalSteps > 0 && (
                totalSteps <= 16 ? (
                  <div
                    className="flex items-center gap-1"
                    role="progressbar"
                    aria-valuemin={1}
                    aria-valuemax={totalSteps}
                    aria-valuenow={Math.min(Math.max(currentStep, 1), totalSteps)}
                  >
                    {Array.from({ length: totalSteps }).map((_, idx) => {
                      const stepNum = idx + 1
                      const isDone = stepNum < currentStep
                      const isCurrent = stepNum === currentStep
                      return (
                        <span
                          key={stepNum}
                          className={cn(
                            'h-1.5 flex-1 rounded-full transition-[background-color] duration-150',
                            isDone
                              ? 'bg-[var(--text-primary)]'
                              : isCurrent
                                ? unresolvedCount > 0
                                  ? 'bg-[var(--warning)]'
                                  : 'bg-[var(--success)]'
                                : 'bg-[var(--border)]',
                          )}
                        />
                      )
                    })}
                  </div>
                ) : (
                  <div
                    className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--border)]"
                    role="progressbar"
                    aria-valuemin={1}
                    aria-valuemax={totalSteps}
                    aria-valuenow={Math.min(Math.max(currentStep, 1), totalSteps)}
                  >
                    <div
                      className={cn(
                        'h-full rounded-full transition-[width] duration-150',
                        unresolvedCount > 0 ? 'bg-[var(--warning)]' : 'bg-[var(--success)]',
                      )}
                      style={{
                        width: `${Math.min(100, Math.max(4, Math.round((currentStep / totalSteps) * 100)))}%`,
                      }}
                    />
                  </div>
                )
              )}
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
          )
        })() : (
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
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2.5 py-2.5"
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
        ) : flatRows.length === 0 ? (
          <div className="space-y-2 py-8 text-center">
            <span className="type-meta block text-[var(--text-tertiary)]">
              {t('workspace.changes.filterEmptyHint')}
            </span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setSearchQuery('')
                setStatusFilter('all')
              }}
            >
              {t('workspace.changes.filter.all')}
            </Button>
          </div>
        ) : (
          <div
            className="relative w-full"
            style={{ height: `${virtualizer.getTotalSize()}px` }}
          >
            {stagedLayout.stagedRowCount > 0 && (
              <div
                aria-hidden="true"
                data-staged-card="true"
                style={{ top: 0, height: `${stagedLayout.stagedCardHeight}px` }}
                className="pointer-events-none absolute inset-x-0 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)]"
              />
            )}
            {virtualizer.getVirtualItems().map((vItem) => {
              const row = flatRows[vItem.index]
              if (!row) return null

              if (row.type === 'header') {
                const isStagedGroup = row.group === 'staged'
                const bulkLabel = isStagedGroup
                  ? t('workspace.changes.unstageAll')
                  : t('workspace.changes.stageAll')
                const filteredStagedPaths = isFilterActive
                  ? filteredFiles.staged.map((f) => f.path)
                  : []
                const filteredStageableUnstagedPaths = isFilterActive
                  ? filteredFiles.unstaged
                      .filter((f) => f.status !== 'U')
                      .map((f) => f.path)
                  : []
                const bulkDisabled =
                  mutating ||
                  (isFilterActive &&
                    (isStagedGroup
                      ? filteredStagedPaths.length === 0
                      : filteredStageableUnstagedPaths.length === 0))
                const groupStatsTitle =
                  row.additions > 0 || row.deletions > 0
                    ? t('workspace.changes.lineStatsAria', {
                        additions: row.additions,
                        deletions: row.deletions,
                      })
                    : undefined

                return (
                  <div
                    key={row.key}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: isStagedGroup ? '1px' : 0,
                      width: isStagedGroup ? 'calc(100% - 2px)' : '100%',
                      height: `${vItem.size}px`,
                      transform: `translateY(${vItem.start}px)`,
                    }}
                    className={cn(
                      'z-[1] flex items-center justify-between gap-1',
                      isStagedGroup
                        ? cn(
                            'px-2.5',
                            !row.collapsed && 'border-b border-[var(--border-subtle)]',
                          )
                        : cn(
                            'px-1.5',
                            stagedLayout.stagedRowCount > 0 && 'pt-3',
                          ),
                    )}
                  >
                    <button
                      type="button"
                      title={groupStatsTitle}
                      onClick={() =>
                        isStagedGroup
                          ? setStagedCollapsed((prev) => !prev)
                          : setUnstagedCollapsed((prev) => !prev)
                      }
                      className="focus-ring inline-flex min-w-0 items-center gap-1.5 rounded-[var(--radius-xs)] px-1 py-0.5 text-left text-[var(--text-primary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] cursor-pointer"
                    >
                      {row.collapsed ? (
                        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" strokeWidth={1.65} />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" strokeWidth={1.65} />
                      )}
                      <span
                        aria-hidden="true"
                        className={cn(
                          'h-1.5 w-1.5 shrink-0 rounded-full',
                          isStagedGroup ? 'bg-[var(--success)]' : 'bg-[var(--warning)]',
                        )}
                      />
                      <span className="type-compact-medium truncate font-semibold text-[var(--text-primary)]">
                        {isStagedGroup
                          ? t('workspace.changes.stagedGroup')
                          : t('workspace.changes.unstagedGroup')}
                      </span>
                      <span
                        className={cn(
                          'type-meta-mono rounded-[var(--radius-pill)] px-1.5 py-0.25 tabular-nums',
                          isStagedGroup
                            ? 'bg-[var(--success-soft)] text-[var(--success)]'
                            : 'bg-[var(--surface-raised)] text-[var(--text-secondary)]',
                        )}
                      >
                        {row.count}
                      </span>
                    </button>

                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        disabled={bulkDisabled}
                        onClick={() => {
                          if (isStagedGroup) {
                            if (isFilterActive) {
                              if (filteredStagedPaths.length > 0) {
                                onUnstagePaths(filteredStagedPaths)
                              }
                            } else {
                              onUnstagePaths([])
                            }
                          } else if (isFilterActive) {
                            if (filteredStageableUnstagedPaths.length > 0) {
                              onStagePaths(filteredStageableUnstagedPaths)
                            }
                          } else {
                            onStagePaths([])
                          }
                        }}
                        className="type-meta focus-ring shrink-0 rounded-[var(--radius-xs)] px-1.5 py-0.5 text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer"
                      >
                        {bulkLabel}
                      </button>

                      {!isStagedGroup && (
                        <Tooltip
                          content={t('workspace.changes.unstagedGroupMenuAria')}
                          side="bottom"
                        >
                          <button
                            ref={unstagedMenuTriggerRef}
                            type="button"
                            aria-haspopup="menu"
                            aria-expanded={unstagedMenuOpen}
                            aria-label={t('workspace.changes.unstagedGroupMenuAria')}
                            onClick={() => setUnstagedMenuOpen((prev) => !prev)}
                            className={cn(
                              'focus-ring inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                              unstagedMenuOpen && 'bg-[var(--selected)] text-[var(--text-primary)]',
                            )}
                          >
                            <MoreHorizontal className="h-3.5 w-3.5" strokeWidth={1.65} />
                          </button>
                        </Tooltip>
                      )}
                    </div>
                  </div>
                )
              }

              const inStagedCard =
                !stagedCollapsed &&
                vItem.index > 0 &&
                vItem.index < stagedLayout.stagedRowCount
              const isFirstStagedItem = inStagedCard && vItem.index === 1
              const isLastStagedItem =
                inStagedCard && vItem.index === stagedLayout.stagedRowCount - 1
              const stagedCardEdgeClass = inStagedCard
                ? cn(
                    'px-1.5',
                    isFirstStagedItem && 'pt-1',
                    isLastStagedItem && 'pb-1',
                  )
                : undefined
              const rowActionBtnBg = inStagedCard
                ? 'bg-[var(--bg)] border border-[var(--border-subtle)]'
                : 'bg-[var(--surface)] border border-[var(--border-subtle)]'

              if (row.type === 'dir') {
                const dirKey = `${row.group}:${row.dirPath}`
                const isStagedDir = row.group === 'staged'
                const dirPaths = row.files.map((file) => file.path)
                const dirStagePaths = row.files
                  .filter((file) => !file.staged && file.status !== 'U')
                  .map((file) => file.path)
                const dirPrimaryVisible = isStagedDir || dirStagePaths.length > 0
                const dirHoverBtnCount =
                  (dirPrimaryVisible ? 1 : 0) + (onOpenDirMenu ? 1 : 0)
                const hoverPadClass =
                  dirHoverBtnCount >= 2
                    ? 'group-hover:pr-14 group-focus-within:pr-14'
                    : dirHoverBtnCount === 1
                      ? 'group-hover:pr-8 group-focus-within:pr-8'
                      : ''
                const dirStatsTitle =
                  row.additions > 0 || row.deletions > 0
                    ? `${row.displayName} · ${t('workspace.changes.lineStatsAria', {
                        additions: row.additions,
                        deletions: row.deletions,
                      })}`
                    : row.displayName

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
                    className={cn('group relative z-[1] flex items-center', stagedCardEdgeClass)}
                  >
                    <div className="relative flex w-full items-center">
                      <button
                        type="button"
                        title={dirStatsTitle}
                        aria-haspopup={onOpenDirMenu ? 'menu' : undefined}
                        onClick={() =>
                          setCollapsedDirs((prev) => {
                            const next = new Set(prev)
                            if (next.has(dirKey)) {
                              next.delete(dirKey)
                            } else {
                              next.add(dirKey)
                            }
                            return next
                          })
                        }
                        onKeyDown={(event) => {
                          if (event.shiftKey && event.key === 'F10' && onOpenDirMenu) {
                            event.preventDefault()
                            const rect = event.currentTarget.getBoundingClientRect()
                            onOpenDirMenu(
                              {
                                group: row.group,
                                dirPath: row.dirPath,
                                displayName: row.displayName,
                                files: row.files,
                              },
                              rect.left + Math.min(rect.width * 0.5, 160),
                              rect.bottom + 4,
                              event.currentTarget,
                            )
                          }
                        }}
                        onContextMenu={(event) => {
                          if (!onOpenDirMenu) return
                          event.preventDefault()
                          event.stopPropagation()
                          onOpenDirMenu(
                            {
                              group: row.group,
                              dirPath: row.dirPath,
                              displayName: row.displayName,
                              files: row.files,
                            },
                            event.clientX,
                            event.clientY,
                            event.currentTarget,
                          )
                        }}
                        style={{ paddingLeft: `${8 + row.depth * 14}px` }}
                        className={cn(
                          'focus-ring flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-[var(--radius-sm)] pr-2 text-left text-[var(--text-secondary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                          hoverPadClass,
                        )}
                      >
                        {row.collapsed ? (
                          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-quaternary)]" strokeWidth={1.75} />
                        ) : (
                          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-quaternary)]" strokeWidth={1.75} />
                        )}
                        <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" strokeWidth={1.65} />
                        <span className="type-meta-mono min-w-0 flex-1 truncate text-[var(--text-secondary)]">
                          {row.displayName}
                        </span>
                        <span className="type-meta-mono shrink-0 tabular-nums text-[var(--text-quaternary)] group-hover:hidden group-focus-within:hidden">
                          {row.fileCount}
                        </span>
                      </button>

                      <div className="pointer-events-none absolute right-1.5 flex items-center gap-0.5 opacity-0 transition-[opacity] duration-150 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100">
                        {isStagedDir ? (
                          <Tooltip content={t('workspace.changes.dir.unstage')} side="top">
                            <button
                              type="button"
                              disabled={mutating}
                              onClick={(event) => {
                                event.stopPropagation()
                                onUnstagePaths(dirPaths)
                              }}
                              aria-label={t('workspace.changes.dir.unstage')}
                              className={cn(
                                'focus-ring inline-flex h-5.5 w-5.5 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40',
                                rowActionBtnBg,
                              )}
                            >
                              <Minus className="h-3 w-3" strokeWidth={1.75} />
                            </button>
                          </Tooltip>
                        ) : (
                          dirStagePaths.length > 0 && (
                            <Tooltip content={t('workspace.changes.dir.stage')} side="top">
                              <button
                                type="button"
                                disabled={mutating}
                                onClick={(event) => {
                                  event.stopPropagation()
                                  onStagePaths(dirStagePaths)
                                }}
                                aria-label={t('workspace.changes.dir.stage')}
                                className={cn(
                                  'focus-ring inline-flex h-5.5 w-5.5 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40',
                                  rowActionBtnBg,
                                )}
                              >
                                <Plus className="h-3 w-3" strokeWidth={1.75} />
                              </button>
                            </Tooltip>
                          )
                        )}
                        {onOpenDirMenu && (
                          <Tooltip content={t('workspace.changes.dir.moreActions')} side="top">
                            <button
                              type="button"
                              aria-haspopup="menu"
                              onClick={(event) => {
                                event.stopPropagation()
                                const rect = event.currentTarget.getBoundingClientRect()
                                onOpenDirMenu(
                                  {
                                    group: row.group,
                                    dirPath: row.dirPath,
                                    displayName: row.displayName,
                                    files: row.files,
                                  },
                                  rect.right,
                                  rect.bottom + 4,
                                  event.currentTarget,
                                )
                              }}
                              aria-label={t('workspace.changes.dir.moreActions')}
                              className={cn(
                                'focus-ring inline-flex h-5.5 w-5.5 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                                rowActionBtnBg,
                              )}
                            >
                              <MoreHorizontal className="h-3 w-3" strokeWidth={1.75} />
                            </button>
                          </Tooltip>
                        )}
                      </div>
                    </div>
                  </div>
                )
              }

              const { file, fileKey } = row
              const isSelected =
                selectedFile?.path === file.path && selectedFile?.staged === file.staged
              const isMultiSelected = isMultiSelectActive && selectedKeys.has(fileKey)
              const { fileName } = formatFileDir(file.path)
              const statusColor =
                STATUS_BADGE_CLASSES[file.status] ?? 'text-[var(--text-tertiary)]'
              const imageSources = resolveWorkingImageSources(file)
              const fileStatsTitle =
                (file.additions ?? 0) > 0 || (file.deletions ?? 0) > 0
                  ? `${file.path} · +${file.additions ?? 0} −${file.deletions ?? 0}`
                  : file.path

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
                  className={cn('group relative z-[1] flex items-center', stagedCardEdgeClass)}
                >
                  <div className="relative flex w-full items-center">
                    <button
                      type="button"
                      title={fileStatsTitle}
                      aria-haspopup={onOpenFileMenu ? 'menu' : undefined}
                      onClick={(event) => {
                        if (event.metaKey || event.ctrlKey) {
                          setSelectedKeys((prev) => {
                            const next = new Set(prev)
                            if (next.has(fileKey)) {
                              next.delete(fileKey)
                            } else {
                              if (next.size === 0 && selectedFile) {
                                const currentKey = changeFileKey(selectedFile)
                                if (allFilesByKey.has(currentKey)) {
                                  next.add(currentKey)
                                }
                              }
                              next.add(fileKey)
                            }
                            return next
                          })
                          setAnchorKey(fileKey)
                          onSelectFile(file)
                          return
                        }

                        if (event.shiftKey) {
                          setSelectedKeys((prev) => {
                            const seed =
                              prev.size === 0 && selectedFile
                                ? new Set([changeFileKey(selectedFile)])
                                : prev
                            return computeRangeSelection(
                              orderedVisibleFileKeys,
                              anchorKey ?? (selectedFile ? changeFileKey(selectedFile) : null),
                              fileKey,
                              seed,
                            )
                          })
                          if (!anchorKey) {
                            setAnchorKey(fileKey)
                          }
                          onSelectFile(file)
                          return
                        }

                        if (selectedKeys.size > 0) {
                          setSelectedKeys(new Set())
                        }
                        setAnchorKey(fileKey)
                        onSelectFile(file)
                      }}
                      onKeyDown={(event) => {
                        if (event.shiftKey && event.key === 'F10' && onOpenFileMenu) {
                          event.preventDefault()
                          const rect = event.currentTarget.getBoundingClientRect()
                          const contextBatch =
                            isMultiSelectActive && selectedKeys.has(fileKey)
                              ? selectedFilesList
                              : undefined
                          onOpenFileMenu(
                            file,
                            rect.left + Math.min(rect.width * 0.5, 160),
                            rect.bottom + 4,
                            event.currentTarget,
                            contextBatch,
                          )
                        }
                      }}
                      onContextMenu={(event) => {
                        if (!onOpenFileMenu) return
                        event.preventDefault()
                        event.stopPropagation()
                        const contextBatch =
                          isMultiSelectActive && selectedKeys.has(fileKey)
                            ? selectedFilesList
                            : undefined
                        onOpenFileMenu(
                          file,
                          event.clientX,
                          event.clientY,
                          event.currentTarget,
                          contextBatch,
                        )
                      }}
                      aria-current={isSelected ? 'true' : undefined}
                      style={{
                        paddingLeft: row.insideTree ? `${8 + row.depth * 14}px` : undefined,
                      }}
                      className={cn(
                        'focus-ring relative flex h-8 w-full items-center gap-2 rounded-[var(--radius-sm)] border px-2 text-left cursor-pointer',
                        'transition-[color,background-color,border-color] duration-150',
                        onOpenFileMenu
                          ? 'group-hover:pr-14 group-focus-within:pr-14'
                          : 'group-hover:pr-8 group-focus-within:pr-8',
                        isMultiSelected
                          ? 'border-[var(--border)] bg-[var(--selected)] text-[var(--text-primary)]'
                          : isSelected
                            ? 'border-transparent bg-[var(--selected-strong)] text-[var(--text-primary)] before:absolute before:left-0.5 before:top-2 before:bottom-2 before:w-0.5 before:rounded-full before:bg-[var(--accent)]'
                            : 'border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                      )}
                    >
                      {isMultiSelectActive && (
                        <span
                          aria-hidden="true"
                          className={cn(
                            'inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[var(--radius-xs)] border transition-[background-color,border-color] duration-150',
                            isMultiSelected
                              ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                              : 'border-[var(--border-strong)] bg-[var(--surface)]',
                          )}
                        >
                          {isMultiSelected && (
                            <Check className="h-2.5 w-2.5" strokeWidth={2.5} />
                          )}
                        </span>
                      )}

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

                      <span
                        className={cn(
                          'type-compact min-w-0 flex-1 truncate text-[var(--text-primary)]',
                          (isSelected || isMultiSelected) && 'font-medium',
                        )}
                      >
                        {fileName}
                      </span>
                    </button>

                    {/* SourceTree 风格安全行尾动作：暂存/取消暂存 + 更多菜单（移除裸露丢弃防误触） */}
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
                            className={cn(
                              'focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer',
                              rowActionBtnBg,
                            )}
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
                            className={cn(
                              'focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer',
                              rowActionBtnBg,
                            )}
                          >
                            <CheckCheck className="h-3.5 w-3.5" strokeWidth={1.75} />
                          </button>
                        </Tooltip>
                      ) : (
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
                            className={cn(
                              'focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer',
                              rowActionBtnBg,
                            )}
                          >
                            <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
                          </button>
                        </Tooltip>
                      )}

                      {onOpenFileMenu && (
                        <Tooltip
                          content={t('workspace.changes.moreFileActions')}
                          side="top"
                        >
                          <button
                            type="button"
                            aria-haspopup="menu"
                            onClick={(event) => {
                              event.stopPropagation()
                              const rect = event.currentTarget.getBoundingClientRect()
                              const contextBatch =
                                isMultiSelectActive && selectedKeys.has(fileKey)
                                  ? selectedFilesList
                                  : undefined
                              onOpenFileMenu(
                                file,
                                rect.right,
                                rect.bottom + 4,
                                event.currentTarget,
                                contextBatch,
                              )
                            }}
                            aria-label={t('workspace.changes.moreFileActions')}
                            className={cn(
                              'focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer',
                              rowActionBtnBg,
                            )}
                          >
                            <MoreHorizontal className="h-3.5 w-3.5" strokeWidth={1.75} />
                          </button>
                        </Tooltip>
                      )}
                    </div>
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
            onChange={(event) => updateDraftMessage(event.target.value, true)}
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
      {unstagedGroupPopover}
      {filterPopover}
    </section>
  )
}
