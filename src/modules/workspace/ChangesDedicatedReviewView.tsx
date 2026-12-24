import { useEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { motion, useReducedMotion } from 'framer-motion'
import {
  ArrowLeft,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Code2,
  Copy,
  Folder,
  FolderOpen,
  FolderTree,
  GitBranch,
  List,
  Minus,
  PanelLeft,
  Plus,
  RefreshCw,
  Search,
  WrapText,
  X,
} from 'lucide-react'
import {
  Button,
  CapsuleBadge,
  EmptyState,
  Eyebrow,
  Kbd,
  Tooltip,
  hasOpenDialog,
} from '@/components/ui'
import { resolvePreferredEditor, useExternalTools } from '@/lib/external-tools'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import { appendShortcutHint, useShortcuts } from '@/lib/shortcuts'
import type {
  ConflictResolution,
  DiffHunk,
  FileDiff,
  RepoStatus,
  StatusFile,
} from '@/lib/tauri'
import { codeRowHeight, useTheme } from '@/lib/theme'
import { cn } from '@/lib/utils'
import {
  buildScopedChangeFiles,
  changeFileKey,
  getReadyChangeDiff,
  resolveChangeFileStats,
  resolveNextActiveChangeIndex,
  sumStatusStats,
  type ChangesReviewDisplayMode,
  type ChangesReviewScope,
} from './changes-review-helpers'
import {
  buildCompressedDirTree,
  filterStatusFiles,
  type ChangesDirNode,
  type ChangesViewMode,
} from './changes-tree-helpers'
import { resolveInProgressOp } from './commit-ops-helpers'
import { ChangesReviewPane, WorkingHunkHeaderRow } from './ChangesReviewPane'
import {
  ConflictResolverCanvas,
  useConflictFile,
} from './ConflictResolverCanvas'
import { formatCommitFileDisplay } from './commit-review-helpers'
import { resolveWorkingContextSource, workingContextKey } from './diff-context-expand'
import {
  DiffFileMetaBadges,
  IgnoreWhitespaceLockBanner,
} from './DiffDisplayOptions'
import { DiffFindBar } from './DiffFindBar'
import { buildSplitRows, buildUnifiedRows } from './diff-helpers'
import {
  buildLinePatch,
  canSelectLinesInDiff,
  clearHunkLineSelection,
  getHunkSelectionStats,
  getValidHunkSelection,
  hasAnyActiveLineSelection,
  makeHunkSelectionKey,
  pruneStaleLineSelections,
  selectAllLinesInHunk,
  toggleHunkLineSelection,
  type LinePatchPayload,
  type LineSelectionMap,
} from './diff-line-patch'
import {
  ContextExpandRow,
  SplitLineRow,
  STATUS_BADGE_CLASSES,
  UnifiedLineRow,
  useSyncedCodeScroll,
} from './diff-rows'
import { useDiffContextExpand, useDiffFindController } from './useDiffEnhancements'
import type { DiffViewMode } from './DiffViewerPane'
import {
  imageFormatLabel,
  isImagePath,
  isVectorImage,
  resolveWorkingImageSources,
} from './image-helpers'
import { ImageCompareCanvas, useImageCompareMode } from './ImageCompareCanvas'
import { SegmentedControl } from './ImagePreviewParts'
import { detectLanguage } from './syntax'
import {
  useWorkingTreeFileDiffs,
  type WorkingTreeSeedDiff,
} from './useWorkingTreeFileDiffs'

export interface ChangesDedicatedReviewViewProps {
  repoPath: string
  branchLabel: string
  worktreeLabel?: string | null
  backLabel?: string
  status: RepoStatus | null
  loadingStatus: boolean
  mutating: boolean
  diffMode: DiffViewMode
  ignoreWhitespace?: boolean
  wordWrap?: boolean
  mode: ChangesReviewDisplayMode
  scope: ChangesReviewScope
  activeFileKey: string | null
  seedDiff?: WorkingTreeSeedDiff | null
  viewMode?: ChangesViewMode
  onViewModeChange?: (mode: ChangesViewMode) => void
  onIgnoreWhitespaceChange?: (next: boolean) => void
  onWordWrapChange?: (next: boolean) => void
  isVisible: boolean
  onModeChange: (mode: ChangesReviewDisplayMode) => void
  onScopeChange: (scope: ChangesReviewScope) => void
  onActiveFileKeyChange: (fileKey: string | null, file: StatusFile | null) => void
  onDiffModeChange: (mode: DiffViewMode) => void
  onRefreshStatus: () => void
  onClose: () => void
  onStagePaths: (paths: string[]) => void
  onUnstagePaths: (paths: string[]) => void
  onRequestDiscardFile: (file: StatusFile) => void
  onStageHunk: (diff: FileDiff, hunk: DiffHunk) => void
  onUnstageHunk: (diff: FileDiff, hunk: DiffHunk) => void
  onRequestDiscardHunk: (diff: FileDiff, hunk: DiffHunk) => void
  onStageLines?: (patch: LinePatchPayload) => void
  onUnstageLines?: (patch: LinePatchPayload) => void
  onRequestDiscardLines?: (patch: LinePatchPayload) => void
  onResolveConflict?: (path: string, resolution: ConflictResolution) => void
  onSaveResolvedConflict?: (path: string, content: string) => Promise<void>
  onOpenInEditor?: (filePath: string, line?: number, toolId?: string) => void
  onOpenInTerminal?: (dirPath: string) => void
  onCopyPath: (path: string) => void
  onRevealPath: (path: string) => void
}

type RailRow =
  | {
      type: 'header'
      key: string
      group: 'staged' | 'unstaged'
      count: number
      additions: number
      deletions: number
    }
  | {
      type: 'dir'
      key: string
      group: 'staged' | 'unstaged'
      dirPath: string
      displayName: string
      depth: number
      fileCount: number
      additions: number
      deletions: number
      collapsed: boolean
    }
  | {
      type: 'file'
      key: string
      fileKey: string
      file: StatusFile
      depth: number
      insideTree: boolean
    }

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  return (
    ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) ||
    target.closest('[role="menu"]') !== null
  )
}

function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

/**
 * 工作区变更「专职 Diff 审阅模式」：
 * - 覆盖左侧栏与主内容顶栏，仅保留顶部 44px 仓库标签栏，释放全画幅审阅空间
 * - 支持「全部 / 更改 / 已暂存」范围筛选、「单文件 / 全部文件」「统一 / 分栏」、⌘B 显隐 256px 文件清单、⌥↑↓ 跳文件与 Esc 秒回变更
 * - 保留文件级与 Hunk 级暂存、取消暂存、丢弃、冲突裁决与图片对比能力
 */
export function ChangesDedicatedReviewView({
  repoPath,
  branchLabel,
  worktreeLabel = null,
  backLabel,
  status,
  loadingStatus,
  mutating,
  diffMode,
  ignoreWhitespace: controlledIgnoreWhitespace,
  wordWrap: controlledWordWrap,
  mode,
  scope,
  activeFileKey,
  seedDiff = null,
  viewMode: controlledViewMode,
  onViewModeChange,
  onIgnoreWhitespaceChange,
  onWordWrapChange,
  isVisible,
  onModeChange,
  onScopeChange,
  onActiveFileKeyChange,
  onDiffModeChange,
  onRefreshStatus,
  onClose,
  onStagePaths,
  onUnstagePaths,
  onRequestDiscardFile,
  onStageHunk,
  onUnstageHunk,
  onRequestDiscardHunk,
  onStageLines,
  onUnstageLines,
  onRequestDiscardLines,
  onResolveConflict,
  onSaveResolvedConflict,
  onOpenInEditor,
  onOpenInTerminal,
  onCopyPath,
  onRevealPath,
}: ChangesDedicatedReviewViewProps) {
  const { locale, t } = useI18n()
  const resolvedBackLabel = backLabel ?? t('changesReview.backToChanges')
  const shortcuts = useShortcuts()
  const { codeFontSize } = useTheme()
  const { detected, editorPref } = useExternalTools()
  const preferredEditor = useMemo(
    () =>
      resolvePreferredEditor(
        detected.editors,
        editorPref,
        t('settings.externalTools.customOption'),
        t('settings.externalTools.systemDefault'),
      ),
    [detected.editors, editorPref, t],
  )
  const reducedMotion = useReducedMotion()
  const lineHeight = codeRowHeight(codeFontSize)

  const [drawerOpen, setDrawerOpen] = useState(true)
  const [localViewMode, setLocalViewMode] = useState<ChangesViewMode>('flat')
  const [localIgnoreWhitespace, setLocalIgnoreWhitespace] = useState(false)
  const [localWordWrap, setLocalWordWrap] = useState(false)
  const ignoreWhitespace = controlledIgnoreWhitespace ?? localIgnoreWhitespace
  const wordWrap = controlledWordWrap ?? localWordWrap
  const handleIgnoreWhitespaceChange = onIgnoreWhitespaceChange ?? setLocalIgnoreWhitespace
  const handleWordWrapChange = onWordWrapChange ?? setLocalWordWrap
  const [allFindRequest, setAllFindRequest] = useState<{ seq: number } | null>(null)
  const findReqSeqRef = useRef(0)
  const [drawerQuery, setDrawerQuery] = useState('')
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(() => new Set())
  const [compareMode, setCompareMode] = useImageCompareMode()
  const [svgSourceState, setSvgSourceState] = useState<{
    repoPath: string
    keys: Set<string>
  }>(() => ({ repoPath, keys: new Set() }))
  const [allModeActiveFileKey, setAllModeActiveFileKey] = useState<string | null>(null)
  const [jumpFileRequest, setJumpFileRequest] = useState<{
    fileKey: string
    seq: number
  } | null>(null)
  const jumpSeqRef = useRef(0)

  const drawerScrollRef = useRef<HTMLDivElement>(null)
  const singleScrollRef = useRef<HTMLDivElement>(null)
  const clearAllModeSelectionRef = useRef<(() => boolean) | null>(null)
  const [singleLineSelections, setSingleLineSelections] = useState<LineSelectionMap>(
    () => new Map(),
  )

  const allFiles = useMemo(() => buildScopedChangeFiles(status, 'all'), [status])
  const scopedFiles = useMemo(() => buildScopedChangeFiles(status, scope), [status, scope])
  const stagedCount = status?.staged.length ?? 0
  const unstagedCount = status?.unstaged.length ?? 0
  const totalCount = stagedCount + unstagedCount
  const stagedStats = useMemo(() => sumStatusStats(status?.staged ?? []), [status])
  const unstagedStats = useMemo(() => sumStatusStats(status?.unstaged ?? []), [status])
  const totalStats = useMemo(
    () => ({
      additions: stagedStats.additions + unstagedStats.additions,
      deletions: stagedStats.deletions + unstagedStats.deletions,
    }),
    [stagedStats, unstagedStats],
  )
  const scopedStats = useMemo(() => sumStatusStats(scopedFiles), [scopedFiles])
  const inProgressOp = resolveInProgressOp(status)
  const isMerging = Boolean(inProgressOp)
  const unresolvedCount = useMemo(
    () => (status?.unstaged ?? []).filter((file) => file.status === 'U').length,
    [status],
  )
  const nonConflictUnstagedPaths = useMemo(
    () => scopedFiles.filter((file) => !file.staged && file.status !== 'U').map((file) => file.path),
    [scopedFiles],
  )

  const { diffs, ensureLoaded, retryFile } = useWorkingTreeFileDiffs(
    repoPath,
    allFiles,
    seedDiff,
    ignoreWhitespace,
  )

  const prevActiveRef = useRef<{ index: number; wasConflict: boolean }>({
    index: 0,
    wasConflict: false,
  })
  const safeSingleIndex = resolveNextActiveChangeIndex({
    files: scopedFiles,
    activeKey: activeFileKey,
    prevIndex: prevActiveRef.current.index,
    prevWasConflict: prevActiveRef.current.wasConflict,
  })
  const activeFile = safeSingleIndex >= 0 ? (scopedFiles[safeSingleIndex] ?? null) : null
  const activeKey = activeFile ? changeFileKey(activeFile) : null

  prevActiveRef.current = {
    index: safeSingleIndex >= 0 ? safeSingleIndex : 0,
    wasConflict: Boolean(activeFile && !activeFile.staged && activeFile.status === 'U'),
  }

  useEffect(() => {
    if (activeKey !== activeFileKey) {
      onActiveFileKeyChange(activeKey, activeFile)
    }
  }, [activeFile, activeFileKey, activeKey, onActiveFileKeyChange])

  useEffect(() => {
    setAllModeActiveFileKey(null)
    setJumpFileRequest(null)
    setDrawerQuery('')
    setCollapsedDirs(new Set())
    if (drawerScrollRef.current) {
      drawerScrollRef.current.scrollTop = 0
    }
  }, [repoPath, scope])

  const drawerViewMode = controlledViewMode ?? localViewMode
  const handleToggleDrawerViewMode = () => {
    const next: ChangesViewMode = drawerViewMode === 'tree' ? 'flat' : 'tree'
    if (onViewModeChange) {
      onViewModeChange(next)
    } else {
      setLocalViewMode(next)
    }
  }

  const railActiveKey = mode === 'all' ? allModeActiveFileKey : activeKey

  const railRows = useMemo<RailRow[]>(() => {
    const appendTree = (
      rows: RailRow[],
      node: ChangesDirNode,
      group: 'staged' | 'unstaged',
      depth: number,
    ) => {
      for (const sub of node.subDirs) {
        const dirKey = `${group}:${sub.dirPath}`
        const collapsed = collapsedDirs.has(dirKey)
        rows.push({
          type: 'dir',
          key: `dir:${dirKey}`,
          group,
          dirPath: sub.dirPath,
          displayName: sub.displayName,
          depth,
          fileCount: sub.fileCount,
          additions: sub.additions,
          deletions: sub.deletions,
          collapsed,
        })
        if (!collapsed) {
          appendTree(rows, sub, group, depth + 1)
        }
      }
      for (const file of node.files) {
        const key = changeFileKey(file)
        rows.push({
          type: 'file',
          key,
          fileKey: key,
          file,
          depth,
          insideTree: true,
        })
      }
    }

    const filtered = filterStatusFiles(
      scopedFiles.filter((file) => file.staged),
      scopedFiles.filter((file) => !file.staged),
      drawerQuery,
      'all',
    )

    if (scope === 'all' && stagedCount > 0 && unstagedCount > 0) {
      const stagedItems = filtered.staged
      const unstagedItems = filtered.unstaged
      const sStats = sumStatusStats(stagedItems)
      const uStats = sumStatusStats(unstagedItems)
      const rows: RailRow[] = []

      if (stagedItems.length > 0) {
        rows.push({
          type: 'header',
          key: 'hdr:staged',
          group: 'staged',
          count: stagedItems.length,
          additions: sStats.additions,
          deletions: sStats.deletions,
        })
        if (drawerViewMode === 'tree') {
          appendTree(rows, buildCompressedDirTree(stagedItems), 'staged', 0)
        } else {
          for (const file of stagedItems) {
            const key = changeFileKey(file)
            rows.push({ type: 'file', key, fileKey: key, file, depth: 0, insideTree: false })
          }
        }
      }

      if (unstagedItems.length > 0) {
        rows.push({
          type: 'header',
          key: 'hdr:unstaged',
          group: 'unstaged',
          count: unstagedItems.length,
          additions: uStats.additions,
          deletions: uStats.deletions,
        })
        if (drawerViewMode === 'tree') {
          appendTree(rows, buildCompressedDirTree(unstagedItems), 'unstaged', 0)
        } else {
          for (const file of unstagedItems) {
            const key = changeFileKey(file)
            rows.push({ type: 'file', key, fileKey: key, file, depth: 0, insideTree: false })
          }
        }
      }
      return rows
    }

    const singleList = [...filtered.staged, ...filtered.unstaged]
    if (singleList.length === 0) return []
    const rows: RailRow[] = []
    const fallbackGroup: 'staged' | 'unstaged' = scope === 'staged' ? 'staged' : 'unstaged'
    if (drawerViewMode === 'tree') {
      appendTree(rows, buildCompressedDirTree(singleList), fallbackGroup, 0)
    } else {
      for (const file of singleList) {
        const key = changeFileKey(file)
        rows.push({ type: 'file', key, fileKey: key, file, depth: 0, insideTree: false })
      }
    }
    return rows
  }, [
    collapsedDirs,
    drawerQuery,
    drawerViewMode,
    scope,
    scopedFiles,
    stagedCount,
    unstagedCount,
  ])

  const svgSourceKeys = useMemo(
    () =>
      svgSourceState.repoPath === repoPath
        ? svgSourceState.keys
        : new Set<string>(),
    [repoPath, svgSourceState],
  )

  const isConflicted = Boolean(activeFile && !activeFile.staged && activeFile.status === 'U')
  const {
    data: conflictData,
    loading: loadingConflict,
    canBlockResolve,
    externalEditDetected,
  } = useConflictFile(
    repoPath,
    activeFile,
    mode === 'single' && Boolean(onSaveResolvedConflict),
  )
  const showConflictBlockResolver = Boolean(
    isConflicted &&
      conflictData &&
      (canBlockResolve || externalEditDetected) &&
      onSaveResolvedConflict,
  )
  const isImage = Boolean(activeFile && isImagePath(activeFile.path) && activeFile.status !== 'U')
  const isSvg = Boolean(activeFile && isVectorImage(activeFile.path))
  const svgShowSource = Boolean(activeKey && isSvg && svgSourceKeys.has(activeKey))
  const showImage = Boolean(isImage && !svgShowSource)
  const imageSources = useMemo(
    () => (showImage && activeFile ? resolveWorkingImageSources(activeFile) : null),
    [activeFile, showImage],
  )
  const canCompareImages = Boolean(imageSources?.before && imageSources?.after)

  useEffect(() => {
    if (mode !== 'single' || !activeFile || !activeKey) return
    if (showImage) return
    if (!diffs.has(activeKey)) {
      ensureLoaded([activeFile])
    }
  }, [activeFile, activeKey, diffs, ensureLoaded, mode, showImage])

  const diffState = activeKey ? diffs.get(activeKey) : undefined
  const readyDiff = activeFile ? getReadyChangeDiff(diffs, activeFile) : null
  const singleLineSelectionEnabled = useMemo(
    () =>
      canSelectLinesInDiff(readyDiff, {
        fileStatus: activeFile?.status,
        ignoreWhitespace,
      }),
    [activeFile?.status, ignoreWhitespace, readyDiff],
  )
  const singlePatchLockedByWhitespace = Boolean(
    ignoreWhitespace && readyDiff && !readyDiff.isUntracked && activeFile?.status !== 'U',
  )
  const singleFileSelectionKey = activeKey ?? ''
  const singleHunksById = useMemo(
    () => new Map((readyDiff?.hunks ?? []).map((hunk) => [hunk.id, hunk])),
    [readyDiff],
  )
  const singleValidHunkSignatures = useMemo(() => {
    const map = new Map<string, string>()
    if (singleLineSelectionEnabled && readyDiff) {
      for (const hunk of readyDiff.hunks) {
        map.set(makeHunkSelectionKey(singleFileSelectionKey, hunk.id), hunk.rawPatch)
      }
    }
    return map
  }, [readyDiff, singleFileSelectionKey, singleLineSelectionEnabled])

  useEffect(() => {
    setSingleLineSelections((prev) => pruneStaleLineSelections(prev, singleValidHunkSignatures))
  }, [singleValidHunkSignatures])

  useEffect(() => {
    setSingleLineSelections(new Map())
  }, [activeKey, repoPath])

  const handleToggleSingleLine = (hunkId: string, lineIndex: number, shiftKey: boolean) => {
    if (!singleLineSelectionEnabled) return
    const hunk = singleHunksById.get(hunkId)
    if (!hunk) return
    const selectionKey = makeHunkSelectionKey(singleFileSelectionKey, hunkId)
    setSingleLineSelections((prev) =>
      toggleHunkLineSelection({
        selections: prev,
        selectionKey,
        hunk,
        lineIndex,
        shiftKey,
      }),
    )
  }

  const handleApplySingleSelectedLines = (
    hunk: DiffHunk,
    action: 'stage' | 'unstage' | 'discard',
  ) => {
    if (!readyDiff || !singleLineSelectionEnabled) return
    const selectionKey = makeHunkSelectionKey(singleFileSelectionKey, hunk.id)
    const selected = getValidHunkSelection(singleLineSelections, selectionKey, hunk)
    const patch = buildLinePatch(readyDiff, hunk, selected, action)
    if (!patch) return
    if (action === 'stage') {
      onStageLines?.(patch)
    } else if (action === 'unstage') {
      onUnstageLines?.(patch)
    } else {
      onRequestDiscardLines?.(patch)
    }
  }

  const language = useMemo(
    () => (activeFile ? detectLanguage(activeFile.path) : null),
    [activeFile],
  )

  const singleContextSource = useMemo(
    () =>
      activeFile && readyDiff ? resolveWorkingContextSource(activeFile, readyDiff) : null,
    [activeFile, readyDiff],
  )
  const singleExpandResetKey = `${repoPath}\0${activeKey ?? ''}\0${ignoreWhitespace ? '1' : '0'}`
  const { entries: singleExpandedEntries, expandGap: expandSingleGap } = useDiffContextExpand(
    workingContextKey(singleExpandResetKey, activeFile),
    repoPath,
  )
  const singleExpandedContext = activeKey ? (singleExpandedEntries.get(activeKey) ?? null) : null

  const unifiedRows = useMemo(
    () =>
      readyDiff && diffMode === 'unified'
        ? buildUnifiedRows(readyDiff, {
            supportsContextExpand: Boolean(singleContextSource),
            expandedContext: singleExpandedContext,
          })
        : [],
    [readyDiff, diffMode, singleContextSource, singleExpandedContext],
  )
  const splitRows = useMemo(
    () =>
      readyDiff && diffMode === 'split'
        ? buildSplitRows(readyDiff, {
            supportsContextExpand: Boolean(singleContextSource),
            expandedContext: singleExpandedContext,
          })
        : [],
    [readyDiff, diffMode, singleContextSource, singleExpandedContext],
  )
  const rowCount = diffMode === 'unified' ? unifiedRows.length : splitRows.length

  const singleVirtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => singleScrollRef.current,
    estimateSize: (index) => {
      const row = diffMode === 'unified' ? unifiedRows[index] : splitRows[index]
      if (!row) return lineHeight
      if (row.type === 'hunk-header') return 34
      if (row.type === 'context-expand') return 28
      return lineHeight
    },
    overscan: 20,
  })

  useEffect(() => {
    singleVirtualizer.measure()
  }, [singleVirtualizer, lineHeight, wordWrap, diffMode, activeKey, rowCount])

  const canSearchSingleDiff = Boolean(
    mode === 'single' &&
      activeFile &&
      readyDiff &&
      !readyDiff.isBinary &&
      !readyDiff.tooLarge &&
      !showImage &&
      !showConflictBlockResolver &&
      rowCount > 0,
  )
  const singleFind = useDiffFindController({
    diffMode,
    unifiedRows,
    splitRows,
    resetKey: singleExpandResetKey,
    enabled: isVisible && canSearchSingleDiff,
    scrollToRow: (rowIndex) => {
      singleVirtualizer.scrollToIndex(rowIndex, { align: 'center' })
    },
  })

  const findTooltip = appendShortcutHint(
    t('diff.find.openTooltip'),
    shortcuts.format('diffFind'),
    locale,
  )

  useEffect(() => {
    if (singleScrollRef.current) {
      singleScrollRef.current.scrollTop = 0
    }
  }, [activeKey, repoPath, diffMode, mode])

  const splitScrollKey = `changes-dedicated:${repoPath}:${activeKey ?? ''}:${diffMode}`
  const { getInitialScrollLeft, handleCodeScroll, handleCodeWheel } = useSyncedCodeScroll(
    singleScrollRef,
    splitScrollKey,
  )

  const drawerVirtualizer = useVirtualizer({
    count: railRows.length,
    getScrollElement: () => drawerScrollRef.current,
    estimateSize: (idx) => {
      const item = railRows[idx]
      if (!item) return 34
      if (item.type === 'header' || item.type === 'dir') return 28
      return !item.insideTree && formatCommitFileDisplay(item.file).dirPath ? 48 : 34
    },
    overscan: 12,
  })

  useEffect(() => {
    drawerVirtualizer.measure()
  }, [collapsedDirs, drawerViewMode, drawerVirtualizer, railRows.length])

  useEffect(() => {
    if (!drawerOpen || !railActiveKey) return
    const targetIdx = railRows.findIndex(
      (row) => row.type === 'file' && row.fileKey === railActiveKey,
    )
    if (targetIdx >= 0) {
      drawerVirtualizer.scrollToIndex(targetIdx, { align: 'auto' })
    }
  }, [drawerOpen, drawerVirtualizer, railActiveKey, railRows])

  useEffect(() => {
    if (!isVisible) return

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || hasOpenDialog()) return

      if (event.key === 'Escape') {
        event.preventDefault()
        if (mode === 'single' && singleFind.open) {
          singleFind.closeFind()
          return
        }
        if (mode === 'single') {
          if (hasAnyActiveLineSelection(singleLineSelections, singleValidHunkSignatures)) {
            setSingleLineSelections(new Map())
            return
          }
        } else if (clearAllModeSelectionRef.current?.()) {
          return
        }
        onClose()
        return
      }

      if (shortcuts.matches('reviewToggleDrawer', event)) {
        event.preventDefault()
        setDrawerOpen((prev) => !prev)
        return
      }

      if (isEditableTarget(event.target)) return

      if (mode === 'single') {
        const fileDelta = shortcuts.matches('reviewNextFile', event)
          ? 1
          : shortcuts.matches('reviewPrevFile', event)
            ? -1
            : 0
        if (fileDelta !== 0) {
          if (scopedFiles.length === 0) return
          event.preventDefault()
          const nextIdx = Math.max(
            0,
            Math.min(scopedFiles.length - 1, safeSingleIndex + fileDelta),
          )
          const nextFile = scopedFiles[nextIdx]
          if (nextFile && nextIdx !== safeSingleIndex) {
            onActiveFileKeyChange(changeFileKey(nextFile), nextFile)
          }
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [
    isVisible,
    mode,
    onActiveFileKeyChange,
    onClose,
    safeSingleIndex,
    scopedFiles,
    shortcuts,
    singleFind,
    singleLineSelections,
    singleValidHunkSignatures,
  ])

  const prevFileTooltip = appendShortcutHint(
    t('review.prevFileTooltip'),
    shortcuts.format('reviewPrevFile'),
    locale,
  )
  const nextFileTooltip = appendShortcutHint(
    t('review.nextFileTooltip'),
    shortcuts.format('reviewNextFile'),
    locale,
  )
  const toggleDrawerTooltip = appendShortcutHint(
    t('review.toggleDrawerTooltip'),
    shortcuts.format('reviewToggleDrawer'),
    locale,
  )
  const refreshTooltip = appendShortcutHint(
    t('workspace.changes.refreshTooltip'),
    shortcuts.format('refresh'),
    locale,
  )
  const prevFileShortcut = shortcuts.format('reviewPrevFile')
  const nextFileShortcut = shortcuts.format('reviewNextFile')
  const jumpFileShortcut =
    prevFileShortcut && nextFileShortcut
      ? prevFileShortcut === '⌥↑' && nextFileShortcut === '⌥↓'
        ? '⌥↑↓'
        : `${prevFileShortcut}/${nextFileShortcut}`
      : prevFileShortcut || nextFileShortcut
  const drawerShortcut = shortcuts.format('reviewToggleDrawer')
  const jumpFileHintLabel = jumpFileShortcut
    ? t('review.shortcut.jumpFile', { shortcut: jumpFileShortcut })
    : t('review.shortcut.jumpFilePlain')
  const toggleDrawerHintLabel = drawerShortcut
    ? t('review.shortcut.toggleDrawer', { shortcut: drawerShortcut })
    : t('review.shortcut.toggleDrawerPlain')

  const toggleSvgSource = (key: string, showSource: boolean) => {
    setSvgSourceState((prev) => {
      const base = prev.repoPath === repoPath ? prev.keys : new Set<string>()
      const next = new Set(base)
      if (showSource) {
        next.add(key)
      } else {
        next.delete(key)
      }
      return { repoPath, keys: next }
    })
  }

  const renderEmptyScopeState = () => {
    if (loadingStatus && status === null) {
      return (
        <div className="flex flex-1 items-center justify-center p-6">
          <span className="type-compact text-[var(--text-tertiary)]">
            {t('workspace.changes.loading')}
          </span>
        </div>
      )
    }

    if (totalCount === 0) {
      return (
        <div className="flex flex-1 items-center justify-center p-6">
          <EmptyState
            variant="embedded"
            eyebrow="CLEAN"
            title={t('workspace.changes.cleanTitle')}
            description={t('workspace.changes.cleanDesc')}
            action={
              <Button variant="secondary" size="sm" onClick={onClose}>
                {resolvedBackLabel}
              </Button>
            }
            className="max-w-[460px]"
          />
        </div>
      )
    }

    if (scope === 'unstaged' && stagedCount > 0) {
      return (
        <div className="flex flex-1 items-center justify-center p-6">
          <EmptyState
            variant="embedded"
            eyebrow="UNSTAGED"
            title={t('changesReview.emptyScopeTitle')}
            description={t('changesReview.emptyUnstagedDesc')}
            action={
              <>
                <Button variant="primary" size="sm" onClick={() => onScopeChange('staged')}>
                  {t('changesReview.switchToStaged')}
                </Button>
                <Button variant="secondary" size="sm" onClick={onClose}>
                  {resolvedBackLabel}
                </Button>
              </>
            }
            className="max-w-[460px]"
          />
        </div>
      )
    }

    if (scope === 'staged' && unstagedCount > 0) {
      return (
        <div className="flex flex-1 items-center justify-center p-6">
          <EmptyState
            variant="embedded"
            eyebrow="STAGED"
            title={t('changesReview.emptyScopeTitle')}
            description={t('changesReview.emptyStagedDesc')}
            action={
              <>
                <Button variant="primary" size="sm" onClick={() => onScopeChange('unstaged')}>
                  {t('changesReview.switchToUnstaged')}
                </Button>
                <Button variant="secondary" size="sm" onClick={onClose}>
                  {resolvedBackLabel}
                </Button>
              </>
            }
            className="max-w-[460px]"
          />
        </div>
      )
    }

    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <EmptyState
          variant="embedded"
          eyebrow="CHANGES"
          title={t('changesReview.emptyScopeTitle')}
          description={t('workspace.changes.cleanListHint')}
          action={
            <Button variant="secondary" size="sm" onClick={onClose}>
              {resolvedBackLabel}
            </Button>
          }
          className="max-w-[440px]"
        />
      </div>
    )
  }

  const renderSingleCanvas = () => {
    if (!activeFile || !activeKey) {
      return loadingStatus ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <span className="type-compact text-[var(--text-tertiary)]">
            {t('workspace.changes.loading')}
          </span>
        </div>
      ) : (
        renderEmptyScopeState()
      )
    }

    const { fullPath } = formatCommitFileDisplay(activeFile)
    const statusColor = STATUS_BADGE_CLASSES[activeFile.status] ?? 'text-[var(--text-tertiary)]'
    const absolutePath = `${repoPath}/${activeFile.path}`
    const activeStats = resolveChangeFileStats(activeFile, diffState)

    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--bg)]">
        {/* 44px 单文件次级工具条 */}
        <div className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className={cn('type-badge w-3.5 shrink-0 text-center font-mono', statusColor)}>
              {activeFile.status}
            </span>
            <span
              title={fullPath}
              className="type-compact min-w-0 truncate font-mono text-[var(--text-primary)]"
            >
              {fullPath}
            </span>
            {activeFile.staged && (
              <CapsuleBadge variant="success" className="shrink-0">
                {t('workspace.diff.stagedBadge')}
              </CapsuleBadge>
            )}
            {!activeFile.staged && activeFile.status === '?' && (
              <CapsuleBadge variant="subtle" className="shrink-0">
                {t('workspace.diff.untrackedBadge')}
              </CapsuleBadge>
            )}
            {isConflicted && (
              <CapsuleBadge
                variant={externalEditDetected ? 'success' : 'danger'}
                className="shrink-0"
              >
                {externalEditDetected
                  ? t('workspace.conflict.externalEditBadge')
                  : t('workspace.diff.conflictBadge')}
              </CapsuleBadge>
            )}
            {isImage ? (
              <span className="type-badge shrink-0 font-mono text-[var(--text-tertiary)]">
                {imageFormatLabel(activeFile.path)}
              </span>
            ) : (
              activeStats && (
                <span className="type-meta-mono flex shrink-0 items-center gap-1.5 tabular-nums">
                  <span className="text-[var(--success)]">+{activeStats.additions}</span>
                  <span className="text-[var(--danger)]">−{activeStats.deletions}</span>
                </span>
              )
            )}
            <DiffFileMetaBadges diff={readyDiff} />
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {!isConflicted && (
              <div className="flex items-center gap-1.5">
                {activeFile.staged ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={mutating}
                    className="h-7 px-2.5 type-meta"
                    onClick={() => onUnstagePaths([activeFile.path])}
                  >
                    {t('workspace.diff.unstage')}
                  </Button>
                ) : (
                  <>
                    <Button
                      variant="destructive"
                      size="sm"
                      disabled={mutating}
                      className="h-7 border-[var(--border)] px-2.5 type-meta"
                      onClick={() => onRequestDiscardFile(activeFile)}
                    >
                      {t('workspace.diff.discard')}
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={mutating}
                      className="h-7 px-2.5 type-meta"
                      onClick={() => onStagePaths([activeFile.path])}
                    >
                      {t('workspace.diff.stage')}
                    </Button>
                  </>
                )}
              </div>
            )}

            {isSvg && (
              <SegmentedControl
                size="sm"
                ariaLabel={t('workspace.image.svgAria')}
                value={svgShowSource ? 'source' : 'preview'}
                onChange={(next) => toggleSvgSource(activeKey, next === 'source')}
                options={[
                  { value: 'preview', label: t('workspace.image.preview') },
                  { value: 'source', label: t('workspace.image.source') },
                ]}
              />
            )}

            {showImage && canCompareImages && (
              <SegmentedControl
                size="sm"
                ariaLabel={t('workspace.image.compareAria')}
                value={compareMode}
                onChange={setCompareMode}
                options={[
                  { value: 'side', label: t('workspace.image.modeSide') },
                  { value: 'swipe', label: t('workspace.image.modeSwipe') },
                  { value: 'onion', label: t('workspace.image.modeOnion') },
                ]}
              />
            )}

            <span className="type-meta-mono tabular-nums text-[var(--text-quaternary)]">
              {safeSingleIndex + 1} / {scopedFiles.length}
            </span>

            <Tooltip content={prevFileTooltip} side="bottom">
              <Button
                variant="secondary"
                size="icon-sm"
                className="h-7 w-7"
                disabled={safeSingleIndex <= 0}
                aria-label={prevFileTooltip}
                onClick={() => {
                  const target = scopedFiles[Math.max(0, safeSingleIndex - 1)]
                  if (target) onActiveFileKeyChange(changeFileKey(target), target)
                }}
              >
                <ChevronLeft className="h-3.5 w-3.5" strokeWidth={1.65} />
              </Button>
            </Tooltip>

            <Tooltip content={nextFileTooltip} side="bottom">
              <Button
                variant="secondary"
                size="icon-sm"
                className="h-7 w-7"
                disabled={safeSingleIndex >= scopedFiles.length - 1}
                aria-label={nextFileTooltip}
                onClick={() => {
                  const target =
                    scopedFiles[Math.min(scopedFiles.length - 1, safeSingleIndex + 1)]
                  if (target) onActiveFileKeyChange(changeFileKey(target), target)
                }}
              >
                <ChevronRight className="h-3.5 w-3.5" strokeWidth={1.65} />
              </Button>
            </Tooltip>

            {activeFile.status !== 'D' && onOpenInEditor && !showConflictBlockResolver && (
              <Tooltip
                content={t('externalTools.openInEditor', { editor: preferredEditor.name })}
                side="bottom"
              >
                <Button
                  variant="secondary"
                  size="icon-sm"
                  className="h-7 w-7"
                  aria-label={t('externalTools.openInEditor', { editor: preferredEditor.name })}
                  onClick={() => onOpenInEditor(absolutePath)}
                >
                  <Code2 className="h-3.5 w-3.5" strokeWidth={1.65} />
                </Button>
              </Tooltip>
            )}

            <Tooltip content={t('topbar.copyPath')} side="bottom">
              <Button
                variant="secondary"
                size="icon-sm"
                className="h-7 w-7"
                aria-label={t('topbar.copyPath')}
                onClick={() => onCopyPath(absolutePath)}
              >
                <Copy className="h-3.5 w-3.5" strokeWidth={1.65} />
              </Button>
            </Tooltip>

            <Tooltip content={t('topbar.revealInFinder')} side="bottom">
              <Button
                variant="secondary"
                size="icon-sm"
                className="h-7 w-7"
                aria-label={t('topbar.revealInFinder')}
                onClick={() => onRevealPath(absolutePath)}
              >
                <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.65} />
              </Button>
            </Tooltip>
          </div>
        </div>

        {/* 16px surface-raised Diff 审阅容器 */}
        <div className="flex min-h-0 flex-1 flex-col p-4">
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface-raised)]">
            {singlePatchLockedByWhitespace && !showConflictBlockResolver && !showImage && (
              <IgnoreWhitespaceLockBanner
                onDisable={() => handleIgnoreWhitespaceChange(false)}
              />
            )}
            <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
              {singleFind.open && canSearchSingleDiff && (
                <div className="absolute right-3 top-3 z-20">
                <DiffFindBar
                  query={singleFind.query}
                  caseSensitive={singleFind.caseSensitive}
                  activeIndex={singleFind.activeIndex}
                  totalMatches={singleFind.totalMatches}
                  focusToken={singleFind.focusToken}
                  onQueryChange={singleFind.setQuery}
                  onCaseSensitiveChange={singleFind.setCaseSensitive}
                  onNext={singleFind.goNext}
                  onPrev={singleFind.goPrev}
                  onClose={singleFind.closeFind}
                />
              </div>
            )}
            {isConflicted &&
              !showConflictBlockResolver &&
              !(loadingConflict && !conflictData) &&
              onResolveConflict && (
                <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-2.5">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <Eyebrow className="text-[var(--warning)]">CONFLICT</Eyebrow>
                    <p className="type-compact text-[var(--text-primary)]">
                      {t('workspace.diff.conflictBanner')}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={mutating}
                      onClick={() => onResolveConflict(activeFile.path, 'ours')}
                    >
                      {t('workspace.diff.resolveOurs')}
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={mutating}
                      onClick={() => onResolveConflict(activeFile.path, 'theirs')}
                    >
                      {t('workspace.diff.resolveTheirs')}
                    </Button>
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={mutating}
                      leftIcon={<Check className="h-3.5 w-3.5" strokeWidth={1.85} />}
                      onClick={() => onResolveConflict(activeFile.path, 'mark-resolved')}
                    >
                      {t('workspace.diff.markResolved')}
                    </Button>
                  </div>
                </div>
              )}

            {showConflictBlockResolver && conflictData && onSaveResolvedConflict ? (
              <ConflictResolverCanvas
                repoPath={repoPath}
                filePath={activeFile.path}
                conflictData={conflictData}
                externalEditDetected={externalEditDetected}
                mutating={mutating}
                onSaveResolved={onSaveResolvedConflict}
                onMarkResolved={(path) => onResolveConflict?.(path, 'mark-resolved')}
                onOpenInEditor={(targetPath, line, toolId) =>
                  onOpenInEditor?.(targetPath, line, toolId)
                }
                onOpenInTerminal={(dirPath) => onOpenInTerminal?.(dirPath)}
              />
            ) : isConflicted && loadingConflict && !conflictData ? (
              <div className="flex flex-1 items-center justify-center p-6">
                <span className="type-compact text-[var(--text-tertiary)]">
                  {t('workspace.conflict.loading')}
                </span>
              </div>
            ) : showImage && imageSources ? (
              <ImageCompareCanvas
                repoPath={repoPath}
                filePath={activeFile.path}
                sources={imageSources}
                mode={compareMode}
              />
            ) : !diffState || diffState.status === 'loading' ? (
              <div className="flex flex-1 items-center justify-center p-6">
                <span className="type-compact text-[var(--text-tertiary)]">
                  {t('review.loading')}
                </span>
              </div>
            ) : diffState.status === 'error' ? (
              <div className="flex flex-1 items-center justify-center p-6">
                <EmptyState
                  variant="embedded"
                  eyebrow="ERROR"
                  title={t('review.loadFailed')}
                  description={diffState.message}
                  action={
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => retryFile(activeFile)}
                    >
                      {t('review.retry')}
                    </Button>
                  }
                  className="max-w-[440px]"
                />
              </div>
            ) : diffState.diff.isBinary ? (
              <div className="flex flex-1 items-center justify-center p-6">
                <EmptyState
                  variant="embedded"
                  eyebrow="BINARY"
                  title={t('workspace.diff.binaryTitle')}
                  description={t('workspace.diff.binaryDesc')}
                  className="max-w-[440px]"
                />
              </div>
            ) : diffState.diff.tooLarge ? (
              <div className="flex flex-1 items-center justify-center p-6">
                <EmptyState
                  variant="embedded"
                  eyebrow="LARGE DIFF"
                  title={t('workspace.diff.tooLargeTitle', {
                    size: formatByteSize(diffState.diff.byteSize),
                  })}
                  description={t('workspace.diff.tooLargeDesc')}
                  className="max-w-[460px]"
                />
              </div>
            ) : rowCount === 0 ? (
              <div className="flex flex-1 items-center justify-center p-6">
                <EmptyState
                  variant="embedded"
                  eyebrow={isConflicted ? 'CONFLICT' : 'NO DIFF'}
                  title={
                    isConflicted
                      ? t('workspace.diff.conflictEmptyTitle')
                      : t('workspace.diff.emptyTitle')
                  }
                  description={
                    isConflicted
                      ? t('workspace.diff.conflictEmptyDesc')
                      : t('workspace.diff.emptyDesc')
                  }
                  className="max-w-[440px]"
                />
              </div>
            ) : (
              <div
                ref={singleScrollRef}
                className={cn(
                  'min-h-0 flex-1 overscroll-contain',
                  wordWrap ? 'overflow-x-hidden overflow-y-auto' : 'overflow-auto',
                )}
              >
                <div
                  className={cn(
                    'relative',
                    wordWrap
                      ? 'w-full'
                      : diffMode === 'split'
                        ? 'w-full min-w-[640px]'
                        : 'min-w-full w-max',
                  )}
                  style={{ height: `${singleVirtualizer.getTotalSize()}px` }}
                >
                  {singleVirtualizer.getVirtualItems().map((vItem) => {
                    if (diffMode === 'unified') {
                      const row = unifiedRows[vItem.index]
                      if (!row) return null
                      if (row.type === 'context-expand') {
                        return (
                          <div
                            key={row.key}
                            style={{
                              position: 'absolute',
                              top: 0,
                              left: 0,
                              minWidth: '100%',
                              height: `${vItem.size}px`,
                              transform: `translateY(${vItem.start}px)`,
                            }}
                          >
                            <ContextExpandRow
                              gap={row.gap}
                              onExpand={(gap, direction) =>
                                void expandSingleGap({
                                  fileKey: singleFileSelectionKey,
                                  source: singleContextSource,
                                  gap,
                                  direction,
                                })
                              }
                            />
                          </div>
                        )
                      }
                      if (row.type === 'hunk-header') {
                        const selectionKey = makeHunkSelectionKey(
                          singleFileSelectionKey,
                          row.hunk.id,
                        )
                        const selectedIndices = singleLineSelectionEnabled
                          ? getValidHunkSelection(singleLineSelections, selectionKey, row.hunk)
                          : null
                        const stats =
                          singleLineSelectionEnabled && selectedIndices
                            ? getHunkSelectionStats(row.hunk, selectedIndices)
                            : null
                        return (
                          <div
                            key={row.key}
                            style={{
                              position: 'absolute',
                              top: 0,
                              left: 0,
                              minWidth: '100%',
                              height: `${vItem.size}px`,
                              transform: `translateY(${vItem.start}px)`,
                            }}
                          >
                            <WorkingHunkHeaderRow
                              diff={readyDiff}
                              hunk={row.hunk}
                              file={activeFile}
                              patchLocked={singlePatchLockedByWhitespace}
                              mutating={mutating}
                              borderTop={vItem.index > 0}
                              lineSelection={
                                stats && stats.total > 0
                                  ? {
                                      stats,
                                      onSelectAll: () =>
                                        setSingleLineSelections((prev) =>
                                          selectAllLinesInHunk(prev, selectionKey, row.hunk),
                                        ),
                                      onClear: () =>
                                        setSingleLineSelections((prev) =>
                                          clearHunkLineSelection(prev, selectionKey),
                                        ),
                                      onStageSelected: () =>
                                        handleApplySingleSelectedLines(row.hunk, 'stage'),
                                      onUnstageSelected: () =>
                                        handleApplySingleSelectedLines(row.hunk, 'unstage'),
                                      onRequestDiscardSelected: () =>
                                        handleApplySingleSelectedLines(row.hunk, 'discard'),
                                    }
                                  : null
                              }
                              onStageFilePath={(path) => onStagePaths([path])}
                              onStageHunk={onStageHunk}
                              onUnstageHunk={onUnstageHunk}
                              onRequestDiscardFile={onRequestDiscardFile}
                              onRequestDiscardHunk={onRequestDiscardHunk}
                            />
                          </div>
                        )
                      }
                      const hunk = singleHunksById.get(row.hunkId)
                      const selectionKey = makeHunkSelectionKey(singleFileSelectionKey, row.hunkId)
                      const selectedIndices =
                        singleLineSelectionEnabled && hunk
                          ? getValidHunkSelection(singleLineSelections, selectionKey, hunk)
                          : null
                      return (
                        <div
                          key={row.key}
                          ref={wordWrap ? singleVirtualizer.measureElement : undefined}
                          data-index={wordWrap ? vItem.index : undefined}
                          style={{
                            position: 'absolute',
                            top: 0,
                            left: 0,
                            width: wordWrap ? '100%' : undefined,
                            minWidth: '100%',
                            height: wordWrap ? undefined : `${vItem.size}px`,
                            minHeight: wordWrap ? `${lineHeight}px` : undefined,
                            transform: `translateY(${vItem.start}px)`,
                          }}
                        >
                          <UnifiedLineRow
                            row={row}
                            language={language}
                            wordWrap={wordWrap}
                            findHighlight={singleFind.getUnifiedHighlight(vItem.index)}
                            lineSelection={
                              singleLineSelectionEnabled && selectedIndices
                                ? {
                                    enabled: true,
                                    selected: selectedIndices.has(row.lineIndex),
                                    hunkHasSelection: selectedIndices.size > 0,
                                    disabled: mutating,
                                    onToggle: (shiftKey) =>
                                      handleToggleSingleLine(row.hunkId, row.lineIndex, shiftKey),
                                  }
                                : undefined
                            }
                          />
                        </div>
                      )
                    }

                    const row = splitRows[vItem.index]
                    if (!row) return null
                    if (row.type === 'context-expand') {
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
                        >
                          <ContextExpandRow
                            gap={row.gap}
                            onExpand={(gap, direction) =>
                              void expandSingleGap({
                                fileKey: singleFileSelectionKey,
                                source: singleContextSource,
                                gap,
                                direction,
                              })
                            }
                          />
                        </div>
                      )
                    }
                    if (row.type === 'hunk-header') {
                      const selectionKey = makeHunkSelectionKey(
                        singleFileSelectionKey,
                        row.hunk.id,
                      )
                      const selectedIndices = singleLineSelectionEnabled
                        ? getValidHunkSelection(singleLineSelections, selectionKey, row.hunk)
                        : null
                      const stats =
                        singleLineSelectionEnabled && selectedIndices
                          ? getHunkSelectionStats(row.hunk, selectedIndices)
                          : null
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
                        >
                          <WorkingHunkHeaderRow
                            diff={readyDiff}
                            hunk={row.hunk}
                            file={activeFile}
                            patchLocked={singlePatchLockedByWhitespace}
                            mutating={mutating}
                            borderTop={vItem.index > 0}
                            lineSelection={
                              stats && stats.total > 0
                                ? {
                                    stats,
                                    onSelectAll: () =>
                                      setSingleLineSelections((prev) =>
                                        selectAllLinesInHunk(prev, selectionKey, row.hunk),
                                      ),
                                    onClear: () =>
                                      setSingleLineSelections((prev) =>
                                        clearHunkLineSelection(prev, selectionKey),
                                      ),
                                    onStageSelected: () =>
                                      handleApplySingleSelectedLines(row.hunk, 'stage'),
                                    onUnstageSelected: () =>
                                      handleApplySingleSelectedLines(row.hunk, 'unstage'),
                                    onRequestDiscardSelected: () =>
                                      handleApplySingleSelectedLines(row.hunk, 'discard'),
                                  }
                                : null
                            }
                            onStageFilePath={(path) => onStagePaths([path])}
                            onStageHunk={onStageHunk}
                            onUnstageHunk={onUnstageHunk}
                            onRequestDiscardFile={onRequestDiscardFile}
                            onRequestDiscardHunk={onRequestDiscardHunk}
                          />
                        </div>
                      )
                    }

                    const splitHunk = singleHunksById.get(row.hunkId)
                    const splitSelectionKey = makeHunkSelectionKey(
                      singleFileSelectionKey,
                      row.hunkId,
                    )
                    const splitSelected =
                      singleLineSelectionEnabled && splitHunk
                        ? getValidHunkSelection(singleLineSelections, splitSelectionKey, splitHunk)
                        : null

                    return (
                      <div
                        key={row.key}
                        ref={wordWrap ? singleVirtualizer.measureElement : undefined}
                        data-index={wordWrap ? vItem.index : undefined}
                        onWheel={
                          wordWrap
                            ? undefined
                            : (event) => handleCodeWheel(splitScrollKey, true, event)
                        }
                        style={{
                          position: 'absolute',
                          top: 0,
                          left: 0,
                          width: '100%',
                          height: wordWrap ? undefined : `${vItem.size}px`,
                          minHeight: wordWrap ? `${lineHeight}px` : undefined,
                          transform: `translateY(${vItem.start}px)`,
                        }}
                      >
                        <SplitLineRow
                          row={row}
                          language={language}
                          wordWrap={wordWrap}
                          leftFindHighlight={singleFind.getSplitHighlight(vItem.index, 'left')}
                          rightFindHighlight={singleFind.getSplitHighlight(vItem.index, 'right')}
                          leftSelection={
                            singleLineSelectionEnabled && splitSelected
                              ? {
                                  enabled: true,
                                  selected: Boolean(
                                    row.left && splitSelected.has(row.left.lineIndex),
                                  ),
                                  hunkHasSelection: splitSelected.size > 0,
                                  disabled: mutating,
                                  onToggle: row.left
                                    ? (shiftKey) =>
                                        handleToggleSingleLine(
                                          row.left!.hunkId,
                                          row.left!.lineIndex,
                                          shiftKey,
                                        )
                                    : undefined,
                                }
                              : undefined
                          }
                          rightSelection={
                            singleLineSelectionEnabled && splitSelected
                              ? {
                                  enabled: true,
                                  selected: Boolean(
                                    row.right && splitSelected.has(row.right.lineIndex),
                                  ),
                                  hunkHasSelection: splitSelected.size > 0,
                                  disabled: mutating,
                                  onToggle: row.right
                                    ? (shiftKey) =>
                                        handleToggleSingleLine(
                                          row.right!.hunkId,
                                          row.right!.lineIndex,
                                          shiftKey,
                                        )
                                    : undefined,
                                }
                              : undefined
                          }
                          scrollInsideCell={!wordWrap}
                          codeScrollKey={splitScrollKey}
                          initialScrollLeft={getInitialScrollLeft(`${splitScrollKey}:L`)}
                          initialScrollLeftRight={getInitialScrollLeft(`${splitScrollKey}:R`)}
                          onCodeScroll={handleCodeScroll}
                        />
                      </div>
                    )
                  })}
                </div>
              </div>
            )}
            </div>
          </div>
        </div>
      </div>
    )
  }

  const scopeOptions: ReadonlyArray<{
    id: ChangesReviewScope
    label: string
    count: number
  }> = [
    { id: 'all', label: t('changesReview.scopeAll'), count: totalCount },
    { id: 'unstaged', label: t('changesReview.scopeUnstaged'), count: unstagedCount },
    { id: 'staged', label: t('changesReview.scopeStaged'), count: stagedCount },
  ]

  const showQuickUnstageAll = scope === 'staged' && stagedCount > 0
  const showQuickStageAll = scope !== 'staged' && nonConflictUnstagedPaths.length > 0

  return (
    <motion.section
      initial={reducedMotion ? false : { opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={
        reducedMotion
          ? motionTransitions.reduced
          : { duration: 0.18, ease: [0.22, 1, 0.36, 1] }
      }
      className="flex min-h-0 flex-1 flex-col bg-[var(--bg)]"
    >
      {/* 48px 专职审阅顶栏（覆盖侧栏与顶栏，仅保留顶部 44px 仓库标签栏） */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-[var(--border)] bg-[var(--bg)] px-4">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <Button
            variant="secondary"
            size="sm"
            onClick={onClose}
            leftIcon={<ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.65} />}
            className="h-7 shrink-0 px-2.5 type-meta font-medium"
          >
            <span>{resolvedBackLabel}</span>
            <Kbd className="h-[18px] min-w-[18px] px-1 py-0 leading-none">Esc</Kbd>
          </Button>

          <span aria-hidden="true" className="h-4 w-px shrink-0 bg-[var(--border)]" />

          {worktreeLabel && (
            <span
              title={repoPath}
              className="type-meta-mono inline-flex max-w-[200px] items-center gap-1.5 rounded-[var(--radius-xs)] border border-[var(--border)] bg-[var(--surface-raised)] px-2 py-0.5 text-[var(--text-primary)]"
            >
              <FolderTree
                aria-hidden="true"
                className="h-3 w-3 shrink-0 text-[var(--text-tertiary)]"
                strokeWidth={1.65}
              />
              <span className="truncate">{worktreeLabel}</span>
            </span>
          )}

          <span className="type-meta-mono inline-flex max-w-[200px] items-center gap-1.5 rounded-[var(--radius-xs)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] px-2 py-0.5 text-[var(--text-secondary)]">
            <GitBranch
              aria-hidden="true"
              className="h-3 w-3 shrink-0 text-[var(--text-tertiary)]"
              strokeWidth={1.65}
            />
            <span className="truncate">{branchLabel}</span>
          </span>

          <span className="type-meta hidden truncate tabular-nums text-[var(--text-tertiary)] md:inline">
            {t('changesReview.summaryCounts', {
              staged: stagedCount,
              unstaged: unstagedCount,
            })}
          </span>

          {(totalStats.additions > 0 || totalStats.deletions > 0) && (
            <span className="type-meta-mono hidden shrink-0 items-center gap-1.5 tabular-nums lg:inline-flex">
              <span className="text-[var(--success)]">+{totalStats.additions}</span>
              <span className="text-[var(--danger)]">−{totalStats.deletions}</span>
            </span>
          )}

          {inProgressOp && (
            <CapsuleBadge variant="warning" dot className="hidden sm:inline-flex">
              {inProgressOp.kind === 'rebase'
                ? t('workspace.rebase.badge')
                : inProgressOp.kind === 'cherry-pick'
                  ? t('workspace.cherryPick.badge')
                  : inProgressOp.kind === 'revert'
                    ? t('workspace.revert.badge')
                    : t('workspace.merge.mergingBadge')}
            </CapsuleBadge>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {/* 全部 / 更改 / 已暂存 范围切换 */}
          <div
            role="group"
            aria-label={t('changesReview.scopeAria')}
            className="inline-flex h-7 items-center gap-0.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-0.5"
          >
            {scopeOptions.map((option) => {
              const active = scope === option.id
              return (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onScopeChange(option.id)}
                  className={cn(
                    'type-meta focus-ring inline-flex h-[22px] items-center gap-1 rounded-[var(--radius-xs)] border px-2 cursor-pointer transition-[color,background-color,border-color] duration-150',
                    active
                      ? 'border-[var(--border)] bg-[var(--surface)] font-medium text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                      : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                  )}
                >
                  <span>{option.label}</span>
                  <span className="font-mono tabular-nums text-[var(--text-tertiary)]">
                    {option.count}
                  </span>
                </button>
              )
            })}
          </div>

          {/* 单文件 / 全部文件 矩形切换 */}
          <div
            role="group"
            aria-label={t('review.modeAria')}
            className="inline-flex h-7 items-center gap-0.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-0.5"
          >
            {(['single', 'all'] as const).map((option) => {
              const active = mode === option
              return (
                <button
                  key={option}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onModeChange(option)}
                  className={cn(
                    'type-meta focus-ring inline-flex h-[22px] items-center rounded-[var(--radius-xs)] border px-2 cursor-pointer transition-[color,background-color,border-color] duration-150',
                    active
                      ? 'border-[var(--border)] bg-[var(--surface)] font-medium text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                      : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                  )}
                >
                  {option === 'single' ? t('review.modeSingle') : t('review.modeAll')}
                </button>
              )
            })}
          </div>

          {/* 统一 / 分栏 矩形切换 */}
          <div
            role="group"
            aria-label={t('workspace.diff.viewModeAria')}
            className="inline-flex h-7 items-center gap-0.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-0.5"
          >
            {(['unified', 'split'] as const).map((option) => {
              const active = diffMode === option
              return (
                <button
                  key={option}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onDiffModeChange(option)}
                  className={cn(
                    'type-meta focus-ring inline-flex h-[22px] items-center rounded-[var(--radius-xs)] border px-2 cursor-pointer transition-[color,background-color,border-color] duration-150',
                    active
                      ? 'border-[var(--border)] bg-[var(--surface)] font-medium text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                      : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                  )}
                >
                  {option === 'unified'
                    ? t('workspace.diff.unified')
                    : t('workspace.diff.split')}
                </button>
              )
            })}
          </div>

          <Tooltip content={t('diff.displayOptions.ignoreWhitespace')} side="bottom">
            <Button
              variant={ignoreWhitespace ? 'secondary' : 'ghost'}
              size="sm"
              aria-pressed={ignoreWhitespace}
              aria-label={t('diff.displayOptions.ignoreWhitespace')}
              onClick={() => handleIgnoreWhitespaceChange(!ignoreWhitespace)}
              className="type-meta-mono h-7 px-2"
            >
              -w
            </Button>
          </Tooltip>

          <Tooltip content={t('diff.displayOptions.wordWrap')} side="bottom">
            <Button
              variant={wordWrap ? 'secondary' : 'ghost'}
              size="icon-sm"
              aria-pressed={wordWrap}
              aria-label={t('diff.displayOptions.wordWrap')}
              onClick={() => handleWordWrapChange(!wordWrap)}
              className="h-7 w-7"
            >
              <WrapText className="h-3.5 w-3.5" strokeWidth={1.65} />
            </Button>
          </Tooltip>

          <Tooltip content={findTooltip} side="bottom">
            <Button
              variant={mode === 'single' && singleFind.open ? 'secondary' : 'ghost'}
              size="icon-sm"
              aria-label={findTooltip}
              onClick={() => {
                if (mode === 'single') {
                  singleFind.openFind()
                } else {
                  findReqSeqRef.current += 1
                  setAllFindRequest({ seq: findReqSeqRef.current })
                }
              }}
              className="h-7 w-7"
            >
              <Search className="h-3.5 w-3.5" strokeWidth={1.65} />
            </Button>
          </Tooltip>

          <Tooltip content={toggleDrawerTooltip} side="bottom">
            <Button
              variant="secondary"
              size="icon-sm"
              className={cn(
                'h-7 w-7',
                !drawerOpen && 'border-[var(--border-hover)] bg-[var(--selected)]',
              )}
              aria-pressed={drawerOpen}
              aria-label={toggleDrawerTooltip}
              onClick={() => setDrawerOpen((prev) => !prev)}
            >
              <PanelLeft className="h-3.5 w-3.5" strokeWidth={1.65} />
            </Button>
          </Tooltip>

          <Tooltip content={refreshTooltip} side="bottom">
            <Button
              variant="secondary"
              size="icon-sm"
              className="h-7 w-7"
              isLoading={loadingStatus}
              aria-label={refreshTooltip}
              onClick={onRefreshStatus}
            >
              <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.65} />
            </Button>
          </Tooltip>
        </div>
      </header>

      {/* 主审阅区：可折叠 256px 文件清单 + 单文件 / 全部文件画布 */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {drawerOpen && (
          <aside className="flex w-[240px] shrink-0 flex-col border-r border-[var(--border)] bg-[var(--bg)] max-sm:absolute max-sm:inset-y-0 max-sm:left-0 max-sm:z-30 max-sm:shadow-[var(--shadow-elevated)] lg:w-[256px]">
            <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3.5">
              <div className="flex min-w-0 items-center gap-2">
                <span className="type-compact-medium truncate text-[var(--text-primary)]">
                  {t('review.filesSummary', { count: scopedFiles.length })}
                </span>
                {(scopedStats.additions > 0 || scopedStats.deletions > 0) && (
                  <span className="type-meta-mono flex shrink-0 items-center gap-1 tabular-nums">
                    <span className="text-[var(--success)]">+{scopedStats.additions}</span>
                    <span className="text-[var(--danger)]">−{scopedStats.deletions}</span>
                  </span>
                )}
              </div>
              {(showQuickStageAll || showQuickUnstageAll || (scope === 'all' && stagedCount > 0)) && (
                <button
                  type="button"
                  disabled={mutating}
                  onClick={() =>
                    showQuickUnstageAll || (scope === 'all' && !showQuickStageAll)
                      ? onUnstagePaths([])
                      : onStagePaths(nonConflictUnstagedPaths)
                  }
                  className="type-meta focus-ring shrink-0 rounded-[var(--radius-xs)] px-1.5 py-0.5 text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer"
                >
                  {showQuickUnstageAll || (scope === 'all' && !showQuickStageAll)
                    ? t('workspace.changes.unstageAll')
                    : t('workspace.changes.stageAll')}
                </button>
              )}
            </div>

            {scopedFiles.length > 0 && (
              <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-[var(--border-subtle)] px-2.5">
                <div className="relative flex min-w-0 flex-1 items-center">
                  <Search
                    aria-hidden="true"
                    className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-[var(--text-tertiary)]"
                    strokeWidth={1.65}
                  />
                  <input
                    type="text"
                    value={drawerQuery}
                    onChange={(event) => setDrawerQuery(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape' && drawerQuery.length > 0) {
                        event.preventDefault()
                        event.stopPropagation()
                        setDrawerQuery('')
                      }
                    }}
                    placeholder={t('workspace.changes.searchPlaceholder')}
                    aria-label={t('workspace.changes.searchAria')}
                    className={cn(
                      'type-compact focus-ring h-7 w-full rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] pl-7 text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)]',
                      drawerQuery.length > 0 ? 'pr-6' : 'pr-2',
                    )}
                  />
                  {drawerQuery.length > 0 && (
                    <Tooltip content={t('workspace.changes.clearSearch')} side="bottom">
                      <button
                        type="button"
                        onClick={() => setDrawerQuery('')}
                        aria-label={t('workspace.changes.clearSearch')}
                        className="focus-ring absolute right-1 inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                      >
                        <X className="h-3 w-3" strokeWidth={1.75} />
                      </button>
                    </Tooltip>
                  )}
                </div>
                <Tooltip
                  content={
                    drawerViewMode === 'tree'
                      ? t('workspace.changes.viewModeFlatTooltip')
                      : t('workspace.changes.viewModeTreeTooltip')
                  }
                  side="bottom"
                >
                  <Button
                    variant={drawerViewMode === 'tree' ? 'secondary' : 'ghost'}
                    size="icon-sm"
                    aria-pressed={drawerViewMode === 'tree'}
                    aria-label={
                      drawerViewMode === 'tree'
                        ? t('workspace.changes.viewModeFlatTooltip')
                        : t('workspace.changes.viewModeTreeTooltip')
                    }
                    onClick={handleToggleDrawerViewMode}
                    className="h-7 w-7 shrink-0"
                  >
                    {drawerViewMode === 'tree' ? (
                      <List className="h-3.5 w-3.5" strokeWidth={1.65} />
                    ) : (
                      <FolderTree className="h-3.5 w-3.5" strokeWidth={1.65} />
                    )}
                  </Button>
                </Tooltip>
              </div>
            )}

            <div
              ref={drawerScrollRef}
              className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5"
            >
              {loadingStatus && scopedFiles.length === 0 ? (
                <div className="py-8 text-center">
                  <span className="type-meta text-[var(--text-tertiary)]">
                    {t('workspace.changes.loading')}
                  </span>
                </div>
              ) : scopedFiles.length === 0 ? (
                <div className="py-8 text-center">
                  <span className="type-meta text-[var(--text-tertiary)]">
                    {t('workspace.changes.cleanListHint')}
                  </span>
                </div>
              ) : railRows.length === 0 ? (
                <div className="space-y-2 py-8 text-center">
                  <span className="type-meta block text-[var(--text-tertiary)]">
                    {t('workspace.changes.filterEmptyHint')}
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setDrawerQuery('')}
                  >
                    {t('workspace.changes.filter.all')}
                  </Button>
                </div>
              ) : (
                <div
                  className="relative w-full"
                  style={{ height: `${drawerVirtualizer.getTotalSize()}px` }}
                >
                  {drawerVirtualizer.getVirtualItems().map((vItem) => {
                    const row = railRows[vItem.index]
                    if (!row) return null

                    if (row.type === 'header') {
                      return (
                        <div
                          key={row.key}
                          ref={drawerVirtualizer.measureElement}
                          data-index={vItem.index}
                          style={{
                            position: 'absolute',
                            top: 0,
                            left: 0,
                            width: '100%',
                            transform: `translateY(${vItem.start}px)`,
                          }}
                          className="flex h-7 items-center justify-between gap-2 px-2.5 pt-1"
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span className="type-meta font-medium text-[var(--text-tertiary)]">
                              {row.group === 'staged'
                                ? t('workspace.changes.stagedGroup')
                                : t('workspace.changes.unstagedGroup')}
                            </span>
                            <span className="type-meta-mono tabular-nums text-[var(--text-quaternary)]">
                              {row.count}
                            </span>
                          </span>
                          {(row.additions > 0 || row.deletions > 0) && (
                            <span className="type-meta-mono flex shrink-0 items-center gap-1 tabular-nums">
                              <span className="text-[var(--success)]">+{row.additions}</span>
                              <span className="text-[var(--danger)]">−{row.deletions}</span>
                            </span>
                          )}
                        </div>
                      )
                    }

                    if (row.type === 'dir') {
                      const dirKey = `${row.group}:${row.dirPath}`
                      return (
                        <div
                          key={row.key}
                          ref={drawerVirtualizer.measureElement}
                          data-index={vItem.index}
                          style={{
                            position: 'absolute',
                            top: 0,
                            left: 0,
                            width: '100%',
                            transform: `translateY(${vItem.start}px)`,
                          }}
                        >
                          <button
                            type="button"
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
                            style={{ paddingLeft: `${10 + row.depth * 14}px` }}
                            className="focus-ring flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-[var(--radius-sm)] pr-2.5 text-left text-[var(--text-secondary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                          >
                            {row.collapsed ? (
                              <ChevronRight
                                className="h-3.5 w-3.5 shrink-0 text-[var(--text-quaternary)]"
                                strokeWidth={1.75}
                              />
                            ) : (
                              <ChevronDown
                                className="h-3.5 w-3.5 shrink-0 text-[var(--text-quaternary)]"
                                strokeWidth={1.75}
                              />
                            )}
                            <Folder
                              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                              strokeWidth={1.65}
                            />
                            <span className="type-meta-mono min-w-0 flex-1 truncate text-[var(--text-secondary)]">
                              {row.displayName}
                            </span>
                            <span className="type-meta-mono shrink-0 tabular-nums text-[var(--text-quaternary)]">
                              {row.fileCount}
                            </span>
                          </button>
                        </div>
                      )
                    }

                    const { file, fileKey } = row
                    const { fileName, dirPath, fullPath } = formatCommitFileDisplay(file)
                    const active = fileKey === railActiveKey
                    const statusColor =
                      STATUS_BADGE_CLASSES[file.status] ?? 'text-[var(--text-tertiary)]'
                    const fileIsImage = isImagePath(file.path) && file.status !== 'U'
                    const itemDiffState = diffs.get(fileKey)
                    const itemIsBinary =
                      itemDiffState?.status === 'ready' && itemDiffState.diff.isBinary
                    const itemStats = resolveChangeFileStats(file, itemDiffState)

                    return (
                      <div
                        key={row.key}
                        ref={drawerVirtualizer.measureElement}
                        data-index={vItem.index}
                        style={{
                          position: 'absolute',
                          top: 0,
                          left: 0,
                          width: '100%',
                          transform: `translateY(${vItem.start}px)`,
                        }}
                        className="group relative flex items-center"
                      >
                        <button
                          type="button"
                          title={fullPath}
                          onClick={() => {
                            onActiveFileKeyChange(fileKey, file)
                            if (mode === 'all') {
                              jumpSeqRef.current += 1
                              setJumpFileRequest({
                                fileKey,
                                seq: jumpSeqRef.current,
                              })
                            }
                          }}
                          style={{
                            paddingLeft: row.insideTree ? `${10 + row.depth * 14}px` : undefined,
                          }}
                          className={cn(
                            'focus-ring relative flex min-h-8 w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1 text-left cursor-pointer transition-[color,background-color] duration-150 group-hover:pr-9 group-focus-within:pr-9',
                            active
                              ? 'bg-[var(--selected-strong)] text-[var(--text-primary)] before:absolute before:left-0 before:top-1.5 before:bottom-1.5 before:w-0.5 before:rounded-full before:bg-[var(--accent)]'
                              : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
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
                          <span className="min-w-0 flex-1">
                            <span
                              className={cn(
                                'type-compact block truncate font-mono',
                                active
                                  ? 'font-medium text-[var(--text-primary)]'
                                  : 'text-[var(--text-secondary)]',
                              )}
                            >
                              {fileName}
                            </span>
                            {dirPath && !row.insideTree && (
                              <span className="type-meta block truncate text-[var(--text-quaternary)]">
                                {dirPath}
                              </span>
                            )}
                          </span>

                          {fileIsImage ? (
                            <span className="type-badge shrink-0 font-mono text-[var(--text-tertiary)] group-hover:hidden group-focus-within:hidden">
                              {imageFormatLabel(file.path)}
                            </span>
                          ) : itemIsBinary ? (
                            <span className="type-badge shrink-0 font-mono text-[var(--text-tertiary)] group-hover:hidden group-focus-within:hidden">
                              BIN
                            </span>
                          ) : (
                            itemStats && (
                              <span className="type-meta-mono flex shrink-0 items-center gap-1 tabular-nums group-hover:hidden group-focus-within:hidden">
                                <span className="text-[var(--success)]">
                                  +{itemStats.additions}
                                </span>
                                <span className="text-[var(--danger)]">
                                  −{itemStats.deletions}
                                </span>
                              </span>
                            )
                          )}
                        </button>

                        <div className="pointer-events-none absolute right-1.5 flex items-center opacity-0 transition-[opacity] duration-150 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100">
                          <Tooltip
                            content={
                              file.staged
                                ? t('workspace.changes.unstageFile')
                                : file.status === 'U'
                                  ? t('workspace.changes.markResolved')
                                  : t('workspace.changes.stageFile')
                            }
                            side="top"
                          >
                            <button
                              type="button"
                              disabled={mutating}
                              onClick={(event) => {
                                event.stopPropagation()
                                if (file.staged) {
                                  onUnstagePaths([file.path])
                                } else {
                                  onStagePaths([file.path])
                                }
                              }}
                              aria-label={
                                file.staged
                                  ? t('workspace.changes.unstageFile')
                                  : file.status === 'U'
                                    ? t('workspace.changes.markResolved')
                                    : t('workspace.changes.stageFile')
                              }
                              className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] bg-[var(--surface)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer"
                            >
                              {file.staged ? (
                                <Minus className="h-3.5 w-3.5" strokeWidth={1.75} />
                              ) : file.status === 'U' ? (
                                <CheckCheck className="h-3.5 w-3.5" strokeWidth={1.75} />
                              ) : (
                                <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
                              )}
                            </button>
                          </Tooltip>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>

            <div className="flex shrink-0 items-center justify-between border-t border-[var(--border-subtle)] px-3 py-2 type-meta text-[var(--text-quaternary)]">
              <span>{jumpFileHintLabel}</span>
              <span>{toggleDrawerHintLabel}</span>
            </div>
          </aside>
        )}

        {mode === 'single' ? (
          renderSingleCanvas()
        ) : (
          <ChangesReviewPane
            repoPath={repoPath}
            branchLabel={branchLabel}
            isMerging={isMerging}
            inProgressKind={inProgressOp?.kind ?? null}
            scope={scope}
            files={scopedFiles}
            stagedCount={stagedCount}
            unstagedCount={unstagedCount}
            unresolvedCount={unresolvedCount}
            loadingStatus={loadingStatus}
            mutating={mutating}
            diffMode={diffMode}
            ignoreWhitespace={ignoreWhitespace}
            wordWrap={wordWrap}
            findRequest={allFindRequest}
            onIgnoreWhitespaceChange={handleIgnoreWhitespaceChange}
            diffs={diffs}
            ensureLoaded={ensureLoaded}
            retryFile={retryFile}
            isVisible={isVisible}
            hideOutline={drawerOpen}
            jumpFileRequest={jumpFileRequest}
            clearSelectionRef={clearAllModeSelectionRef}
            emptyState={renderEmptyScopeState()}
            onActiveFileChange={(nextKey) => {
              setAllModeActiveFileKey(nextKey)
              if (nextKey) {
                const matched = scopedFiles.find((file) => changeFileKey(file) === nextKey) ?? null
                if (matched) onActiveFileKeyChange(nextKey, matched)
              }
            }}
            onFocusSingleFile={(file) => {
              onActiveFileKeyChange(changeFileKey(file), file)
              onModeChange('single')
            }}
            onStagePaths={onStagePaths}
            onUnstagePaths={onUnstagePaths}
            onRequestDiscardFile={onRequestDiscardFile}
            onStageHunk={onStageHunk}
            onUnstageHunk={onUnstageHunk}
            onRequestDiscardHunk={onRequestDiscardHunk}
            onStageLines={onStageLines}
            onUnstageLines={onUnstageLines}
            onRequestDiscardLines={onRequestDiscardLines}
            onResolveConflict={onResolveConflict}
            onCopyPath={onCopyPath}
            onRevealPath={onRevealPath}
          />
        )}
      </div>
    </motion.section>
  )
}
