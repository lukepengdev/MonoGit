import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FolderOpen,
  GitBranch,
} from 'lucide-react'
import { Button, CapsuleBadge, Eyebrow, Tooltip, hasOpenDialog } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { useShortcuts } from '@/lib/shortcuts'
import type {
  ConflictResolution,
  DiffHunk,
  FileDiff,
  InProgressOpKind,
  StatusFile,
} from '@/lib/tauri'
import { codeRowHeight, useTheme } from '@/lib/theme'
import { cn } from '@/lib/utils'
import {
  autoCollapseChangeReason,
  buildChangesReviewRows,
  changeFileKey,
  getReadyChangeDiff,
  isChangeFileExpanded,
  resolveChangeFileStats,
  sumStatusStats,
  type ChangesReviewScope,
} from './changes-review-helpers'
import {
  activeFileIndexAt,
  formatCommitFileDisplay,
  resolveReviewFileStep,
  type CollapseReason,
  type FileDiffState,
} from './commit-review-helpers'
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
import { resolveWorkingContextSource, workingContextKey } from './diff-context-expand'
import {
  DiffFileMetaBadges,
  IgnoreWhitespaceLockBanner,
} from './DiffDisplayOptions'
import { DiffFindBar } from './DiffFindBar'
import {
  ContextExpandRow,
  SplitLineRow,
  STATUS_BADGE_CLASSES,
  UnifiedLineRow,
  WorkingHunkHeaderRow,
  useSyncedCodeScroll,
} from './diff-rows'
import type { DiffViewMode } from './DiffViewerPane'
import { useDiffContextExpand, useDiffFindController } from './useDiffEnhancements'
import {
  imageFormatLabel,
  isImagePath,
  isVectorImage,
  resolveWorkingImageSources,
} from './image-helpers'
import { ImageCompareCanvas, useImageCompareMode } from './ImageCompareCanvas'
import { SegmentedControl } from './ImagePreviewParts'
import { ReviewOutline, type ReviewOutlineFile } from './ReviewOutline'
import { detectLanguage } from './syntax'

const FILE_HEADER_HEIGHT = 44
const CONFLICT_BANNER_HEIGHT = 56
const HUNK_HEADER_HEIGHT = 34
const CONTEXT_EXPAND_HEIGHT = 28
const NOTICE_HEIGHT = 44
const IMAGE_PREVIEW_HEIGHT = 360
const FILE_GAP_HEIGHT = 20
const END_ROW_HEIGHT = 64

export interface ChangesReviewPaneProps {
  repoPath: string
  branchLabel: string
  isMerging: boolean
  inProgressKind?: InProgressOpKind | null
  scope: ChangesReviewScope
  files: readonly StatusFile[]
  stagedCount: number
  unstagedCount: number
  unresolvedCount: number
  loadingStatus: boolean
  mutating: boolean
  diffMode: DiffViewMode
  ignoreWhitespace?: boolean
  wordWrap?: boolean
  findRequest?: { seq: number } | null
  onIgnoreWhitespaceChange?: (next: boolean) => void
  diffs: ReadonlyMap<string, FileDiffState>
  ensureLoaded: (files: readonly StatusFile[]) => void
  retryFile: (file: StatusFile) => void
  isVisible?: boolean
  hideOutline?: boolean
  jumpFileRequest?: { fileKey: string; seq: number } | null
  clearSelectionRef?: MutableRefObject<(() => boolean) | null>
  emptyState?: ReactNode
  onActiveFileChange?: (fileKey: string | null) => void
  onFocusSingleFile?: (file: StatusFile) => void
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
  onCopyPath: (path: string) => void
  onRevealPath: (path: string) => void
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

function ChangeRatioBar({
  additions,
  deletions,
  widthClass,
}: {
  additions: number
  deletions: number
  widthClass: string
}) {
  const total = additions + deletions
  if (total <= 0) return null
  const addPct = (additions / total) * 100
  const delPct = (deletions / total) * 100
  return (
    <span
      aria-hidden="true"
      className={cn(
        'flex h-1 shrink-0 overflow-hidden rounded-[var(--radius-pill)] bg-[var(--surface-raised)]',
        widthClass,
      )}
    >
      {additions > 0 && (
        <span style={{ width: `${addPct}%` }} className="h-full bg-[var(--success)]" />
      )}
      {deletions > 0 && (
        <span style={{ width: `${delPct}%` }} className="h-full bg-[var(--danger)]" />
      )}
    </span>
  )
}

export { WorkingHunkHeaderRow } from './diff-rows'

/**
 * 工作区「全部文件」连续文档流审阅画布：
 * - 顶部工作区摘要卡 + `scrollMargin` 虚拟滚动文件 Diff 卡片，全宽自适应
 * - 支持文件级/Hunk 级暂存、取消暂存、丢弃、冲突裁决与图片对比
 * - 按视口内可见且已展开文件懒加载 Diff，保持按 fileKey 的滚动锚点稳定
 */
export function ChangesReviewPane({
  repoPath,
  branchLabel,
  isMerging,
  inProgressKind = null,
  scope,
  files,
  stagedCount,
  unstagedCount,
  unresolvedCount,
  loadingStatus,
  mutating,
  diffMode,
  ignoreWhitespace = false,
  wordWrap = false,
  findRequest = null,
  onIgnoreWhitespaceChange,
  diffs,
  ensureLoaded,
  retryFile,
  isVisible = true,
  hideOutline = false,
  jumpFileRequest = null,
  clearSelectionRef,
  emptyState,
  onActiveFileChange,
  onFocusSingleFile,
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
  onCopyPath,
  onRevealPath,
}: ChangesReviewPaneProps) {
  const { t } = useI18n()
  const shortcuts = useShortcuts()
  const { uiFontSize, codeFontSize } = useTheme()
  const lineHeight = codeRowHeight(codeFontSize)
  const scopeKey = `${repoPath}\0${scope}`

  const paneRootRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const headerRef = useRef<HTMLDivElement>(null)
  const pinnedHeaderRef = useRef<HTMLDivElement>(null)
  const { getInitialScrollLeft, handleCodeScroll, handleCodeWheel } = useSyncedCodeScroll(
    scrollRef,
    scopeKey,
  )

  const pendingJumpFileKeyRef = useRef<string | null>(null)
  const handledJumpSeqRef = useRef<number>(0)
  const lockedActiveRef = useRef<{ fileKey: string; scrollTop: number } | null>(null)
  const focusHeaderRafRef = useRef<number | null>(null)
  const suppressAnchorRef = useRef(false)
  const anchorRef = useRef<{
    scopeKey: string
    diffMode: DiffViewMode
    fileKey: string
    fileStart: number
  } | null>(null)
  const syncOverlayRef = useRef<() => void>(() => {})

  const [headerHeight, setHeaderHeight] = useState(0)
  const [scrollbarWidth, setScrollbarWidth] = useState(0)
  const [compareMode, setCompareMode] = useImageCompareMode()
  const [lineSelections, setLineSelections] = useState<LineSelectionMap>(() => new Map())

  const { validHunkSignatures, selectableHunksByKey } = useMemo(() => {
    const sigs = new Map<string, string>()
    const lookup = new Map<string, { diff: FileDiff; hunk: DiffHunk }>()
    for (const file of files) {
      const readyDiff = getReadyChangeDiff(diffs, file)
      if (
        !canSelectLinesInDiff(readyDiff, {
          fileStatus: file.status,
          ignoreWhitespace,
        }) ||
        !readyDiff
      ) {
        continue
      }
      const fKey = changeFileKey(file)
      for (const hunk of readyDiff.hunks) {
        const sKey = makeHunkSelectionKey(fKey, hunk.id)
        sigs.set(sKey, hunk.rawPatch)
        lookup.set(sKey, { diff: readyDiff, hunk })
      }
    }
    return { validHunkSignatures: sigs, selectableHunksByKey: lookup }
  }, [diffs, files, ignoreWhitespace])

  useEffect(() => {
    setLineSelections((prev) => pruneStaleLineSelections(prev, validHunkSignatures))
  }, [validHunkSignatures])

  useEffect(() => {
    setLineSelections(new Map())
  }, [scopeKey])

  const hasActiveLineSelection = useMemo(
    () => hasAnyActiveLineSelection(lineSelections, validHunkSignatures),
    [lineSelections, validHunkSignatures],
  )

  useEffect(() => {
    if (!clearSelectionRef) return
    clearSelectionRef.current = () => {
      if (!hasActiveLineSelection) return false
      setLineSelections(new Map())
      return true
    }
    return () => {
      clearSelectionRef.current = null
    }
  }, [clearSelectionRef, hasActiveLineSelection])

  // 当未由外层接管 Esc 时，提供独立 Esc 清空行选区能力
  useEffect(() => {
    if (!isVisible || clearSelectionRef || !hasActiveLineSelection) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || hasOpenDialog()) return
      if (event.key === 'Escape') {
        event.preventDefault()
        setLineSelections(new Map())
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [clearSelectionRef, hasActiveLineSelection, isVisible])

  const handleToggleLine = useCallback(
    (fileKey: string, hunkId: string, lineIndex: number, shiftKey: boolean) => {
      const selectionKey = makeHunkSelectionKey(fileKey, hunkId)
      const entry = selectableHunksByKey.get(selectionKey)
      if (!entry) return
      setLineSelections((prev) =>
        toggleHunkLineSelection({
          selections: prev,
          selectionKey,
          hunk: entry.hunk,
          lineIndex,
          shiftKey,
        }),
      )
    },
    [selectableHunksByKey],
  )

  const handleApplySelectedLines = useCallback(
    (fileKey: string, hunkId: string, action: 'stage' | 'unstage' | 'discard') => {
      const selectionKey = makeHunkSelectionKey(fileKey, hunkId)
      const entry = selectableHunksByKey.get(selectionKey)
      if (!entry) return
      const selected = getValidHunkSelection(lineSelections, selectionKey, entry.hunk)
      const patch = buildLinePatch(entry.diff, entry.hunk, selected, action)
      if (!patch) return
      if (action === 'stage') {
        onStageLines?.(patch)
      } else if (action === 'unstage') {
        onUnstageLines?.(patch)
      } else {
        onRequestDiscardLines?.(patch)
      }
    },
    [lineSelections, onRequestDiscardLines, onStageLines, onUnstageLines, selectableHunksByKey],
  )

  const [expandedState, setExpandedState] = useState<{
    scopeKey: string
    overrides: Map<string, boolean>
  }>(() => ({ scopeKey, overrides: new Map() }))
  const [svgSourceState, setSvgSourceState] = useState<{
    scopeKey: string
    keys: Set<string>
  }>(() => ({ scopeKey, keys: new Set() }))

  const [overlay, setOverlay] = useState<{
    activeFileIndex: number
    pinnedFileIndex: number | null
  }>({
    activeFileIndex: -1,
    pinnedFileIndex: null,
  })

  const expandedOverrides = useMemo(
    () =>
      expandedState.scopeKey === scopeKey
        ? expandedState.overrides
        : new Map<string, boolean>(),
    [expandedState, scopeKey],
  )
  const svgSourceKeys = useMemo(
    () =>
      svgSourceState.scopeKey === scopeKey
        ? svgSourceState.keys
        : new Set<string>(),
    [scopeKey, svgSourceState],
  )

  const fileIndexByKey = useMemo(() => {
    const map = new Map<string, number>()
    files.forEach((file, idx) => {
      map.set(changeFileKey(file), idx)
    })
    return map
  }, [files])

  const nonConflictUnstagedPaths = useMemo(
    () => files.filter((file) => !file.staged && file.status !== 'U').map((file) => file.path),
    [files],
  )

  const scopedStats = useMemo(() => sumStatusStats(files), [files])

  const allExpanded =
    files.length > 0 &&
    files.every((file) => isChangeFileExpanded(file, files.length, expandedOverrides))

  const expandResetKey = `${scopeKey}\0${ignoreWhitespace ? '1' : '0'}`
  const { entries: expandedByFile, expandGap } = useDiffContextExpand(expandResetKey, repoPath)

  const { rows, fileHeaderIndexes, fileEndIndexes } = useMemo(
    () =>
      buildChangesReviewRows({
        scopeKey,
        files,
        expandedOverrides,
        svgSourceKeys,
        diffs,
        mode: diffMode,
        expandedByFile,
      }),
    [scopeKey, files, expandedOverrides, svgSourceKeys, diffs, diffMode, expandedByFile],
  )

  const fileLanguages = useMemo(
    () => files.map((file) => detectLanguage(file.path)),
    [files],
  )

  const virtualizer = useVirtualizer({
    count: rows.length,
    scrollMargin: headerHeight,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => rows[index]?.key ?? index,
    estimateSize: (index) => {
      const row = rows[index]
      if (!row) return lineHeight
      switch (row.type) {
        case 'file-header':
          return FILE_HEADER_HEIGHT
        case 'conflict-banner':
          return CONFLICT_BANNER_HEIGHT
        case 'hunk-header':
          return HUNK_HEADER_HEIGHT
        case 'context-expand':
          return CONTEXT_EXPAND_HEIGHT
        case 'image-preview':
          return IMAGE_PREVIEW_HEIGHT
        case 'notice':
          return NOTICE_HEIGHT
        case 'file-gap':
          return FILE_GAP_HEIGHT
        case 'end':
          return END_ROW_HEIGHT
        case 'line':
        case 'split-line':
          return lineHeight
      }
    },
    overscan: 16,
  })

  const allFind = useDiffFindController({
    diffMode,
    unifiedRows: diffMode === 'unified' ? rows : [],
    splitRows: diffMode === 'split' ? rows : [],
    resetKey: expandResetKey,
    enabled: isVisible && rows.length > 0,
    scrollToRow: (rowIndex) => {
      lockedActiveRef.current = null
      virtualizer.scrollToIndex(rowIndex, { align: 'center' })
    },
  })

  const handledFindSeqRef = useRef(0)
  useEffect(() => {
    if (!findRequest || findRequest.seq === handledFindSeqRef.current) return
    handledFindSeqRef.current = findRequest.seq
    allFind.openFind()
  }, [allFind, findRequest])

  const virtualItems = virtualizer.getVirtualItems()
  const totalListSize = virtualizer.getTotalSize()

  useLayoutEffect(() => {
    virtualizer.measure()
    virtualizer.getTotalSize()
  }, [virtualizer, codeFontSize, diffMode, wordWrap, rows.length])

  useLayoutEffect(() => {
    pendingJumpFileKeyRef.current = null
    lockedActiveRef.current = null
    suppressAnchorRef.current = false
    anchorRef.current = null
    if (focusHeaderRafRef.current !== null) {
      window.cancelAnimationFrame(focusHeaderRafRef.current)
      focusHeaderRafRef.current = null
    }
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0
    }
    setOverlay({ activeFileIndex: -1, pinnedFileIndex: null })
  }, [scopeKey])

  useEffect(
    () => () => {
      if (focusHeaderRafRef.current !== null) {
        window.cancelAnimationFrame(focusHeaderRafRef.current)
        focusHeaderRafRef.current = null
      }
    },
    [],
  )

  const measureHeaderAndScrollbar = useCallback(() => {
    const headerEl = headerRef.current
    const scroller = scrollRef.current
    if (headerEl) {
      const nextHeight = headerEl.offsetHeight
      setHeaderHeight((prev) => (prev === nextHeight ? prev : nextHeight))
    }
    if (scroller) {
      const nextScrollbar = Math.max(0, scroller.offsetWidth - scroller.clientWidth)
      setScrollbarWidth((prev) => (prev === nextScrollbar ? prev : nextScrollbar))
    }
  }, [])

  useLayoutEffect(() => {
    measureHeaderAndScrollbar()
  }, [measureHeaderAndScrollbar, files.length, uiFontSize, diffMode, rows.length, isMerging, stagedCount, unstagedCount])

  useEffect(() => {
    const headerEl = headerRef.current
    const scroller = scrollRef.current
    if (!headerEl && !scroller) return
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      measureHeaderAndScrollbar()
      syncOverlayRef.current()
    })
    if (headerEl) observer.observe(headerEl)
    if (scroller) observer.observe(scroller)
    return () => observer.disconnect()
  }, [measureHeaderAndScrollbar])

  // 视口内可见且已展开的文本文件按需懒加载
  useEffect(() => {
    if (loadingStatus && files.length === 0) return
    const needed: StatusFile[] = []
    const seen = new Set<string>()
    for (const vItem of virtualItems) {
      const row = rows[vItem.index]
      if (!row || row.type === 'file-gap' || row.type === 'end') {
        continue
      }
      const file = files[row.fileIndex]
      if (!file) continue
      const key = changeFileKey(file)
      if (seen.has(key) || !isChangeFileExpanded(file, files.length, expandedOverrides)) {
        continue
      }
      const showImage =
        isImagePath(file.path) &&
        file.status !== 'U' &&
        !(isVectorImage(file.path) && svgSourceKeys.has(key))
      if (showImage) continue
      if (!diffs.has(key)) {
        seen.add(key)
        needed.push(file)
      }
    }
    if (needed.length > 0) {
      ensureLoaded(needed)
    }
  }, [
    diffs,
    ensureLoaded,
    expandedOverrides,
    files,
    loadingStatus,
    rows,
    svgSourceKeys,
    virtualItems,
  ])

  const recordAnchor = useCallback(() => {
    const scroller = scrollRef.current
    if (!scroller || scroller.scrollTop <= 0 || fileHeaderIndexes.length === 0) {
      anchorRef.current = null
      return
    }
    virtualizer.getTotalSize()
    const cache = virtualizer.measurementsCache
    const stickyTop = scroller.scrollTop
    let anchorFile = 0
    for (let i = 0; i < fileHeaderIndexes.length; i += 1) {
      const start = cache[fileHeaderIndexes[i]]?.start ?? 0
      if (start <= stickyTop) {
        anchorFile = i
      } else {
        break
      }
    }
    const file = files[anchorFile]
    if (!file) {
      anchorRef.current = null
      return
    }
    const rowIndex = fileHeaderIndexes[anchorFile]
    const fileStart = rowIndex !== undefined ? (cache[rowIndex]?.start ?? 0) : 0
    anchorRef.current = {
      scopeKey,
      diffMode,
      fileKey: changeFileKey(file),
      fileStart,
    }
  }, [diffMode, fileHeaderIndexes, files, scopeKey, virtualizer])

  const syncOverlayFromScroll = useCallback(() => {
    const scroller = scrollRef.current
    if (!scroller) return
    virtualizer.getTotalSize()
    const cache = virtualizer.measurementsCache
    const scrollTop = scroller.scrollTop
    const summaryEnd = headerHeight || (cache[0]?.start ?? 100)

    const stickyTop = scrollTop
    let nextActiveFileIndex = -1
    const lockedKey = lockedActiveRef.current?.fileKey ?? null
    const lockedIdx = lockedKey !== null ? (fileIndexByKey.get(lockedKey) ?? -1) : -1
    if (lockedIdx >= 0) {
      nextActiveFileIndex = lockedIdx
    } else if (fileHeaderIndexes.length > 0) {
      const atBottom =
        scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 8
      if (atBottom) {
        nextActiveFileIndex = fileHeaderIndexes.length - 1
      } else {
        const firstFileStart = cache[fileHeaderIndexes[0]]?.start ?? summaryEnd
        if (stickyTop + 24 >= firstFileStart) {
          let candidateRowIdx = fileHeaderIndexes[0]
          for (let i = 0; i < fileHeaderIndexes.length; i += 1) {
            const rowIdx = fileHeaderIndexes[i]
            const start = cache[rowIdx]?.start ?? 0
            if (start <= stickyTop + 16) {
              candidateRowIdx = rowIdx
            } else {
              break
            }
          }
          nextActiveFileIndex = activeFileIndexAt(fileHeaderIndexes, candidateRowIdx)
        }
      }
    }

    let nextPinnedFileIndex: number | null = null
    let pinnedTransformY = 0
    if (fileHeaderIndexes.length > 0) {
      let candidateFile = -1
      for (let i = 0; i < fileHeaderIndexes.length; i += 1) {
        const start = cache[fileHeaderIndexes[i]]?.start ?? 0
        if (start <= stickyTop) {
          candidateFile = i
        } else {
          break
        }
      }
      if (candidateFile >= 0) {
        const file = files[candidateFile]
        const start = cache[fileHeaderIndexes[candidateFile]]?.start ?? 0
        const endIdx = fileEndIndexes[candidateFile] ?? fileHeaderIndexes[candidateFile]
        const endBottom = cache[endIdx]?.end ?? start + FILE_HEADER_HEIGHT
        if (
          file &&
          isChangeFileExpanded(file, files.length, expandedOverrides) &&
          stickyTop < endBottom
        ) {
          nextPinnedFileIndex = candidateFile
          const delta = endBottom - FILE_HEADER_HEIGHT - stickyTop
          pinnedTransformY = delta < 0 ? Math.max(-FILE_HEADER_HEIGHT, delta) : 0
        }
      }
    }

    if (pinnedHeaderRef.current) {
      pinnedHeaderRef.current.style.transform = `translateY(${pinnedTransformY}px)`
    }

    setOverlay((prev) =>
      prev.activeFileIndex === nextActiveFileIndex &&
      prev.pinnedFileIndex === nextPinnedFileIndex
        ? prev
        : {
            activeFileIndex: nextActiveFileIndex,
            pinnedFileIndex: nextPinnedFileIndex,
          },
    )
  }, [
    expandedOverrides,
    fileEndIndexes,
    fileHeaderIndexes,
    fileIndexByKey,
    files,
    headerHeight,
    virtualizer,
  ])

  syncOverlayRef.current = syncOverlayFromScroll

  const lastReportedActiveKeyRef = useRef<string | null>(null)
  useEffect(() => {
    const activeFile = overlay.activeFileIndex >= 0 ? files[overlay.activeFileIndex] : undefined
    const nextKey = activeFile ? changeFileKey(activeFile) : null
    if (lastReportedActiveKeyRef.current !== nextKey) {
      lastReportedActiveKeyRef.current = nextKey
      onActiveFileChange?.(nextKey)
    }
  }, [files, onActiveFileChange, overlay.activeFileIndex])

  useLayoutEffect(() => {
    const scroller = scrollRef.current
    virtualizer.getTotalSize()
    const cache = virtualizer.measurementsCache

    const pendingKey = pendingJumpFileKeyRef.current
    if (pendingKey !== null) {
      const targetIndex = fileIndexByKey.get(pendingKey)
      const rowIndex = targetIndex !== undefined ? fileHeaderIndexes[targetIndex] : undefined
      const start = rowIndex !== undefined ? cache[rowIndex]?.start : undefined
      if (start !== undefined) {
        pendingJumpFileKeyRef.current = null
        suppressAnchorRef.current = false
        virtualizer.scrollToOffset(Math.max(0, start))
        lockedActiveRef.current = {
          fileKey: pendingKey,
          scrollTop: scroller?.scrollTop ?? Math.max(0, start),
        }
        syncOverlayFromScroll()
        recordAnchor()
        return
      }
      pendingJumpFileKeyRef.current = null
    }

    const anchor = anchorRef.current
    if (
      !suppressAnchorRef.current &&
      scroller &&
      scroller.scrollTop > 0 &&
      anchor &&
      anchor.scopeKey === scopeKey &&
      anchor.diffMode === diffMode
    ) {
      const anchorIndex = fileIndexByKey.get(anchor.fileKey)
      const rowIndex = anchorIndex !== undefined ? fileHeaderIndexes[anchorIndex] : undefined
      const nextStart = rowIndex !== undefined ? cache[rowIndex]?.start : undefined
      if (nextStart !== undefined && Math.abs(nextStart - anchor.fileStart) >= 1) {
        const delta = nextStart - anchor.fileStart
        virtualizer.scrollToOffset(Math.max(0, scroller.scrollTop + delta))
        if (lockedActiveRef.current) {
          lockedActiveRef.current.scrollTop = scroller.scrollTop
        }
      }
    }

    suppressAnchorRef.current = false
    syncOverlayFromScroll()
    recordAnchor()
  }, [
    diffMode,
    fileHeaderIndexes,
    fileIndexByKey,
    headerHeight,
    lineHeight,
    overlay.pinnedFileIndex,
    recordAnchor,
    rows,
    scopeKey,
    syncOverlayFromScroll,
    virtualizer,
  ])

  const handleScroll = useCallback(() => {
    const scroller = scrollRef.current
    if (
      lockedActiveRef.current &&
      scroller &&
      Math.abs(scroller.scrollTop - lockedActiveRef.current.scrollTop) > 2
    ) {
      lockedActiveRef.current = null
    }
    syncOverlayFromScroll()
    recordAnchor()
  }, [recordAnchor, syncOverlayFromScroll])

  const focusFileHeaderToggle = useCallback((fileIndex: number) => {
    if (focusHeaderRafRef.current !== null) {
      window.cancelAnimationFrame(focusHeaderRafRef.current)
    }
    focusHeaderRafRef.current = window.requestAnimationFrame(() => {
      focusHeaderRafRef.current = null
      const target = paneRootRef.current?.querySelector<HTMLElement>(
        `[data-review-file-toggle="${fileIndex}"]`,
      )
      target?.focus({ preventScroll: true })
    })
  }, [])

  const blurFileHeaderToggleIfFocused = useCallback(() => {
    const active = document.activeElement
    if (
      active instanceof HTMLElement &&
      paneRootRef.current?.contains(active) &&
      active.matches('[data-review-file-toggle]')
    ) {
      active.blur()
    }
  }, [])

  const scrollToFileStart = useCallback(
    (fileIndex: number) => {
      const file = files[fileIndex]
      const rowIndex = fileHeaderIndexes[fileIndex]
      if (!file || rowIndex === undefined) return
      virtualizer.getTotalSize()
      const start = virtualizer.measurementsCache[rowIndex]?.start
      if (start !== undefined) {
        virtualizer.scrollToOffset(Math.max(0, start))
      } else {
        virtualizer.scrollToIndex(rowIndex, { align: 'start' })
      }
      lockedActiveRef.current = {
        fileKey: changeFileKey(file),
        scrollTop: scrollRef.current?.scrollTop ?? Math.max(0, start ?? 0),
      }
      syncOverlayFromScroll()
      recordAnchor()
    },
    [fileHeaderIndexes, files, recordAnchor, syncOverlayFromScroll, virtualizer],
  )

  const handleJumpToTop = useCallback(() => {
    pendingJumpFileKeyRef.current = null
    lockedActiveRef.current = null
    suppressAnchorRef.current = true
    virtualizer.scrollToOffset(0)
    syncOverlayFromScroll()
  }, [syncOverlayFromScroll, virtualizer])

  const handleJumpToFile = useCallback(
    (fileIndex: number) => {
      const file = files[fileIndex]
      if (!file) return
      const key = changeFileKey(file)
      suppressAnchorRef.current = true
      if (!isChangeFileExpanded(file, files.length, expandedOverrides)) {
        pendingJumpFileKeyRef.current = key
        const next = new Map(expandedOverrides)
        next.set(key, true)
        setExpandedState({ scopeKey, overrides: next })
        return
      }
      pendingJumpFileKeyRef.current = null
      scrollToFileStart(fileIndex)
    },
    [expandedOverrides, files, scopeKey, scrollToFileStart],
  )

  useEffect(() => {
    if (!jumpFileRequest || handledJumpSeqRef.current === jumpFileRequest.seq) {
      return
    }
    handledJumpSeqRef.current = jumpFileRequest.seq
    const targetIndex = fileIndexByKey.get(jumpFileRequest.fileKey)
    if (targetIndex !== undefined) {
      handleJumpToFile(targetIndex)
    }
  }, [fileIndexByKey, handleJumpToFile, jumpFileRequest])

  const toggleFile = useCallback(
    (fileIndex: number) => {
      const file = files[fileIndex]
      if (!file) return
      const key = changeFileKey(file)
      suppressAnchorRef.current = true
      const isExpanded = isChangeFileExpanded(file, files.length, expandedOverrides)
      const next = new Map(expandedOverrides)
      next.set(key, !isExpanded)
      setExpandedState({ scopeKey, overrides: next })

      if (isExpanded && scrollRef.current) {
        virtualizer.getTotalSize()
        const rowIndex = fileHeaderIndexes[fileIndex]
        const start =
          rowIndex !== undefined ? (virtualizer.measurementsCache[rowIndex]?.start ?? 0) : 0
        if (start < scrollRef.current.scrollTop) {
          virtualizer.scrollToOffset(Math.max(0, start))
        }
      }
    },
    [expandedOverrides, fileHeaderIndexes, files, scopeKey, virtualizer],
  )

  const toggleExpandAll = useCallback(() => {
    suppressAnchorRef.current = true
    const next = new Map<string, boolean>()
    const targetExpanded = !allExpanded
    for (const file of files) {
      next.set(changeFileKey(file), targetExpanded)
    }
    setExpandedState({ scopeKey, overrides: next })
  }, [allExpanded, files, scopeKey])

  const toggleSvgSource = useCallback(
    (fileKey: string, showSource: boolean) => {
      setSvgSourceState((prev) => {
        const base = prev.scopeKey === scopeKey ? prev.keys : new Set<string>()
        const next = new Set(base)
        if (showSource) {
          next.add(fileKey)
        } else {
          next.delete(fileKey)
        }
        return { scopeKey, keys: next }
      })
    },
    [scopeKey],
  )

  // ⌥↑ / ⌥↓（或自定义文件跳转快捷键）跳转上/下一个文件
  useEffect(() => {
    if (!isVisible) return

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return
      if (hasOpenDialog() || isEditableTarget(event.target)) return
      const delta = shortcuts.matches('reviewNextFile', event)
        ? 1
        : shortcuts.matches('reviewPrevFile', event)
          ? -1
          : 0
      if (delta === 0) return
      if (fileHeaderIndexes.length === 0) return

      const scroller = scrollRef.current
      if (!scroller) return
      virtualizer.getTotalSize()
      const cache = virtualizer.measurementsCache
      const fileStarts = fileHeaderIndexes.map((rowIdx) => cache[rowIdx]?.start ?? 0)
      const lockedIndex =
        lockedActiveRef.current !== null
          ? (fileIndexByKey.get(lockedActiveRef.current.fileKey) ?? null)
          : null
      const target = resolveReviewFileStep({
        fileStarts,
        scrollTop: scroller.scrollTop,
        lockedFileIndex: lockedIndex,
        delta,
      })

      if (!target) return
      event.preventDefault()
      if (target.kind === 'top') {
        handleJumpToTop()
        blurFileHeaderToggleIfFocused()
        return
      }
      scrollToFileStart(target.fileIndex)
      focusFileHeaderToggle(target.fileIndex)
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [
    blurFileHeaderToggleIfFocused,
    fileHeaderIndexes,
    fileIndexByKey,
    focusFileHeaderToggle,
    handleJumpToTop,
    isVisible,
    scrollToFileStart,
    shortcuts,
    virtualizer,
  ])

  const formatCollapseLabel = (reason: CollapseReason): string | null => {
    switch (reason) {
      case 'generated':
        return t('review.collapsed.generated')
      case 'many-files':
        return t('review.collapsed.manyFiles')
      default:
        return null
    }
  }

  const outlineFiles = useMemo<ReviewOutlineFile[]>(
    () =>
      files.map((file) => {
        const key = changeFileKey(file)
        const state = diffs.get(key)
        const stats = resolveChangeFileStats(file, state)
        return {
          key,
          path: file.path,
          origPath: file.origPath,
          status: file.status,
          additions: stats ? stats.additions : null,
          deletions: stats ? stats.deletions : null,
          isBinary: state?.status === 'ready' ? state.diff.isBinary : false,
        }
      }),
    [diffs, files],
  )

  const renderFileHeader = (
    fileIndex: number,
    isExpanded: boolean,
    collapseReason: CollapseReason,
    isLastInFile: boolean,
    pinned = false,
  ) => {
    const file = files[fileIndex]
    if (!file) return null
    const fileKey = changeFileKey(file)
    const { fileName, dirPath, fullPath } = formatCommitFileDisplay(file)
    const statusColor = STATUS_BADGE_CLASSES[file.status] ?? 'text-[var(--text-tertiary)]'
    const absolutePath = `${repoPath}/${file.path}`
    const isImage = isImagePath(file.path) && file.status !== 'U'
    const isSvg = isVectorImage(file.path)
    const svgShowSource = isSvg && svgSourceKeys.has(fileKey)
    const showImageControls = isExpanded && isImage
    const isConflicted = !file.staged && file.status === 'U'
    const fileDiffState = diffs.get(fileKey)
    const readyFileDiff = getReadyChangeDiff(diffs, file)
    const fileStats = resolveChangeFileStats(file, fileDiffState)
    const collapseLabel = !isExpanded ? formatCollapseLabel(collapseReason) : null

    return (
      <div
        className={cn(
          'flex h-full items-center justify-between gap-2 border-x border-[var(--border)] bg-[var(--surface)] px-3',
          pinned
            ? 'rounded-none border-t-0 border-b border-b-[var(--border-subtle)]'
            : isLastInFile
              ? 'rounded-[var(--radius-subpanel)] border-t border-b'
              : 'rounded-t-[var(--radius-subpanel)] border-t border-b border-b-[var(--border-subtle)]',
        )}
      >
        <button
          type="button"
          data-review-file-toggle={fileIndex}
          onClick={() => toggleFile(fileIndex)}
          aria-expanded={isExpanded}
          title={fullPath}
          className="focus-ring flex min-w-0 flex-1 items-center gap-2 rounded-[var(--radius-xs)] py-1 pr-2 text-left cursor-pointer"
        >
          {isExpanded ? (
            <ChevronDown
              aria-hidden="true"
              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
              strokeWidth={1.7}
            />
          ) : (
            <ChevronRight
              aria-hidden="true"
              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
              strokeWidth={1.7}
            />
          )}

          <span className={cn('type-badge w-3.5 shrink-0 text-center font-mono', statusColor)}>
            {file.status}
          </span>

          <span className="type-compact flex min-w-0 items-baseline overflow-hidden font-mono">
            {file.origPath && file.origPath !== file.path ? (
              <span className="truncate text-[var(--text-primary)]">{fullPath}</span>
            ) : (
              <>
                {dirPath && (
                  <span className="min-w-0 shrink truncate text-[var(--text-tertiary)]">
                    {dirPath}/
                  </span>
                )}
                <span className="min-w-0 shrink-[0.15] truncate font-semibold text-[var(--text-primary)]">
                  {fileName}
                </span>
              </>
            )}
          </span>

          {scope === 'all' && file.staged && (
            <CapsuleBadge variant="success" className="shrink-0">
              {t('workspace.diff.stagedBadge')}
            </CapsuleBadge>
          )}
          {!file.staged && file.status === '?' && (
            <CapsuleBadge variant="subtle" className="shrink-0">
              {t('workspace.diff.untrackedBadge')}
            </CapsuleBadge>
          )}
          {isConflicted && (
            <CapsuleBadge variant="danger" className="shrink-0">
              {t('workspace.diff.conflictBadge')}
            </CapsuleBadge>
          )}

          {fileStats ? (
            <>
              <span className="type-meta-mono flex shrink-0 items-center gap-1.5 tabular-nums">
                <span className="text-[var(--success)]">+{fileStats.additions}</span>
                <span className="text-[var(--danger)]">−{fileStats.deletions}</span>
              </span>
              <ChangeRatioBar
                additions={fileStats.additions}
                deletions={fileStats.deletions}
                widthClass="w-10 hidden lg:flex"
              />
            </>
          ) : (
            isImage && (
              <span className="type-badge shrink-0 font-mono text-[var(--text-tertiary)]">
                {imageFormatLabel(file.path)}
              </span>
            )
          )}
          <DiffFileMetaBadges diff={readyFileDiff} />

          {collapseLabel && (
            <CapsuleBadge variant="muted" className="shrink-0">
              {collapseLabel}
            </CapsuleBadge>
          )}
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          {showImageControls && isSvg && (
            <SegmentedControl
              size="sm"
              ariaLabel={t('workspace.image.svgAria')}
              value={svgShowSource ? 'source' : 'preview'}
              onChange={(next) => toggleSvgSource(fileKey, next === 'source')}
              options={[
                { value: 'preview', label: t('workspace.image.preview') },
                { value: 'source', label: t('workspace.image.source') },
              ]}
            />
          )}

          {!isConflicted && (
            <div className="flex items-center gap-1">
              {file.staged ? (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={mutating}
                  className="h-7 px-2 type-meta"
                  onClick={() => onUnstagePaths([file.path])}
                >
                  {t('workspace.diff.unstage')}
                </Button>
              ) : (
                <>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={mutating}
                    className="h-7 px-2 type-meta hover:bg-[var(--danger-soft)] hover:text-[var(--danger)]"
                    onClick={() => onRequestDiscardFile(file)}
                  >
                    {t('workspace.diff.discard')}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={mutating}
                    className="h-7 px-2 type-meta"
                    onClick={() => onStagePaths([file.path])}
                  >
                    {t('workspace.diff.stage')}
                  </Button>
                </>
              )}
            </div>
          )}

          <Tooltip content={t('topbar.copyPath')} side="bottom">
            <Button
              variant="ghost"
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
              variant="ghost"
              size="icon-sm"
              className="h-7 w-7"
              aria-label={t('topbar.revealInFinder')}
              onClick={() => onRevealPath(absolutePath)}
            >
              <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.65} />
            </Button>
          </Tooltip>

          {onFocusSingleFile && (
            <Button
              variant="secondary"
              size="sm"
              className="h-7 px-2.5 type-meta"
              onClick={() => onFocusSingleFile(file)}
            >
              {t('review.focusSingleFile')}
            </Button>
          )}
        </div>
      </div>
    )
  }

  const renderSummaryHeader = () => (
    <div className="w-full px-4 pb-4 pt-5 sm:px-6">
      <article className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)] p-4">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5">
          <span className="type-meta-mono inline-flex max-w-[260px] items-center gap-1.5 rounded-[var(--radius-xs)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] px-2 py-0.5 text-[var(--text-primary)]">
            <GitBranch
              aria-hidden="true"
              className="h-3 w-3 shrink-0 text-[var(--text-tertiary)]"
              strokeWidth={1.65}
            />
            <span className="truncate">{branchLabel}</span>
          </span>

          <span className="type-compact tabular-nums text-[var(--text-secondary)]">
            {t('changesReview.summaryCounts', {
              staged: stagedCount,
              unstaged: unstagedCount,
            })}
          </span>

          {(scopedStats.additions > 0 || scopedStats.deletions > 0) && (
            <>
              <span className="type-meta-mono flex shrink-0 items-center gap-1.5 tabular-nums">
                <span className="text-[var(--success)]">+{scopedStats.additions}</span>
                <span className="text-[var(--danger)]">−{scopedStats.deletions}</span>
              </span>
              <ChangeRatioBar
                additions={scopedStats.additions}
                deletions={scopedStats.deletions}
                widthClass="w-12 hidden sm:flex"
              />
            </>
          )}

          {(inProgressKind || isMerging) && (
            <CapsuleBadge variant="warning" dot>
              {inProgressKind === 'rebase'
                ? t('workspace.rebase.badge')
                : inProgressKind === 'cherry-pick'
                  ? t('workspace.cherryPick.badge')
                  : inProgressKind === 'revert'
                    ? t('workspace.revert.badge')
                    : t('workspace.merge.mergingBadge')}
            </CapsuleBadge>
          )}

          {unresolvedCount > 0 && (
            <CapsuleBadge variant="danger">
              {t('workspace.diff.conflictBadge')} · {unresolvedCount}
            </CapsuleBadge>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {scope !== 'staged' && nonConflictUnstagedPaths.length > 0 && (
            <Button
              variant="secondary"
              size="sm"
              disabled={mutating}
              className="h-7 px-2.5 type-meta"
              onClick={() => onStagePaths(nonConflictUnstagedPaths)}
            >
              {t('workspace.changes.stageAll')}
            </Button>
          )}

          {scope !== 'unstaged' && stagedCount > 0 && (
            <Button
              variant="secondary"
              size="sm"
              disabled={mutating}
              className="h-7 px-2.5 type-meta"
              onClick={() => onUnstagePaths([])}
            >
              {t('workspace.changes.unstageAll')}
            </Button>
          )}

          {files.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 type-meta"
              onClick={toggleExpandAll}
            >
              {allExpanded ? t('review.collapseAll') : t('review.expandAll')}
            </Button>
          )}
        </div>
      </article>
    </div>
  )

  const renderNotice = (
    notice: 'loading' | 'binary' | 'too-large' | 'empty' | 'error',
    file: StatusFile,
    byteSize?: number,
    errorMessage?: string,
  ) => {
    if (notice === 'error') {
      return (
        <div className="flex h-full items-center justify-between gap-3 px-4">
          <span className="type-compact truncate text-[var(--danger)]">
            {t('review.loadFailed')}
            {errorMessage ? ` · ${errorMessage}` : ''}
          </span>
          <Button
            variant="ghost"
            size="sm"
            className="type-meta h-7 px-2.5"
            onClick={() => retryFile(file)}
          >
            {t('review.retry')}
          </Button>
        </div>
      )
    }

    const message =
      notice === 'loading'
        ? t('review.loading')
        : notice === 'binary'
          ? t('review.binary')
          : notice === 'too-large'
            ? t('review.tooLarge', { size: formatByteSize(byteSize ?? 0) })
            : t('review.empty')

    return (
      <div className="flex h-full items-center px-4">
        <span className="type-compact text-[var(--text-tertiary)]">{message}</span>
      </div>
    )
  }

  const pinnedFile =
    overlay.pinnedFileIndex !== null ? files[overlay.pinnedFileIndex] : null
  const pinnedCollapseReason = pinnedFile
    ? autoCollapseChangeReason(pinnedFile, files.length)
    : null

  return (
    <div ref={paneRootRef} className="flex min-h-0 min-w-0 flex-1 bg-[var(--bg)]">
      {/* 主审阅滚动区 + 吸顶文件头覆盖层 */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {ignoreWhitespace && (
          <IgnoreWhitespaceLockBanner
            onDisable={
              onIgnoreWhitespaceChange
                ? () => onIgnoreWhitespaceChange(false)
                : undefined
            }
          />
        )}
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {allFind.open && rows.length > 0 && (
            <div className="absolute right-4 top-3 z-30">
            <DiffFindBar
              query={allFind.query}
              caseSensitive={allFind.caseSensitive}
              activeIndex={allFind.activeIndex}
              totalMatches={allFind.totalMatches}
              focusToken={allFind.focusToken}
              onQueryChange={allFind.setQuery}
              onCaseSensitiveChange={allFind.setCaseSensitive}
              onNext={allFind.goNext}
              onPrev={allFind.goPrev}
              onClose={allFind.closeFind}
            />
          </div>
        )}
        <div
          style={{ right: `${scrollbarWidth}px` }}
          className="pointer-events-none absolute left-0 top-0 z-20"
        >
          {overlay.pinnedFileIndex !== null && pinnedFile && (
            <div className="h-11 overflow-hidden">
              <div
                ref={pinnedHeaderRef}
                className="pointer-events-auto h-11 w-full px-4 sm:px-6"
              >
                {renderFileHeader(
                  overlay.pinnedFileIndex,
                  true,
                  pinnedCollapseReason,
                  false,
                  true,
                )}
              </div>
            </div>
          )}
        </div>

        {/* 单一滚动容器：普通流摘要卡 + scrollMargin 虚拟文件流 */}
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain"
        >
          <div ref={headerRef} className="w-full">
            {renderSummaryHeader()}
          </div>

          {files.length > 0 ? (
            <div className="relative w-full" style={{ height: `${totalListSize}px` }}>
              {virtualItems.map((vItem) => {
                const row = rows[vItem.index]
                if (!row) return null
                const translateY = vItem.start - headerHeight

                if (row.type === 'file-gap') {
                  return (
                    <div
                      key={row.key}
                      aria-hidden="true"
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        height: `${vItem.size}px`,
                        transform: `translateY(${translateY}px)`,
                      }}
                    />
                  )
                }

                if (row.type === 'end') {
                  return (
                    <div
                      key={row.key}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        height: `${vItem.size}px`,
                        transform: `translateY(${translateY}px)`,
                      }}
                      className="flex items-center justify-center px-4 text-center sm:px-6"
                    >
                      <span className="type-meta text-[var(--text-quaternary)]">
                        — {t('changesReview.end')} —
                      </span>
                    </div>
                  )
                }

                const file = files[row.fileIndex]
                if (!file) return null
                const fileKey = changeFileKey(file)
                const cardWrapClass = 'h-full w-full px-4 sm:px-6'

                if (row.type === 'file-header') {
                  const isPinnedRow = overlay.pinnedFileIndex === row.fileIndex
                  return (
                    <div
                      key={row.key}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        height: `${vItem.size}px`,
                        transform: `translateY(${translateY}px)`,
                      }}
                    >
                      <div className={cardWrapClass}>
                        {isPinnedRow ? (
                          <div
                            aria-hidden="true"
                            className="h-full rounded-t-[var(--radius-subpanel)] border-x border-t border-[var(--border)] bg-[var(--surface)]"
                          />
                        ) : (
                          renderFileHeader(
                            row.fileIndex,
                            row.expanded,
                            row.collapseReason,
                            row.isLastInFile,
                          )
                        )}
                      </div>
                    </div>
                  )
                }

                const bodyCardClass = cn(
                  wordWrap ? 'min-h-full' : 'h-full',
                  'overflow-hidden border-x border-[var(--border)] bg-[var(--surface-raised)]',
                  row.isLastInFile && 'rounded-b-[var(--radius-subpanel)] border-b',
                )

                if (row.type === 'conflict-banner') {
                  return (
                    <div
                      key={row.key}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        height: `${vItem.size}px`,
                        transform: `translateY(${translateY}px)`,
                      }}
                    >
                      <div className={cardWrapClass}>
                        <div className="flex h-full items-center justify-between gap-3 border-x border-b border-[var(--border)] border-b-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5">
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <Eyebrow className="text-[var(--warning)]">CONFLICT</Eyebrow>
                            <p
                              title={t('workspace.diff.conflictBanner')}
                              className="type-compact truncate text-[var(--text-primary)]"
                            >
                              {t('workspace.diff.conflictBanner')}
                            </p>
                          </div>
                          {onResolveConflict && (
                            <div className="flex shrink-0 items-center gap-1.5">
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={mutating}
                                className="h-7 px-2 type-meta"
                                onClick={() => onResolveConflict(file.path, 'ours')}
                              >
                                {t('workspace.diff.resolveOurs')}
                              </Button>
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={mutating}
                                className="h-7 px-2 type-meta"
                                onClick={() => onResolveConflict(file.path, 'theirs')}
                              >
                                {t('workspace.diff.resolveTheirs')}
                              </Button>
                              <Button
                                variant="primary"
                                size="sm"
                                disabled={mutating}
                                className="h-7 px-2 type-meta"
                                leftIcon={<Check className="h-3.5 w-3.5" strokeWidth={1.85} />}
                                onClick={() => onResolveConflict(file.path, 'mark-resolved')}
                              >
                                {t('workspace.diff.markResolved')}
                              </Button>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  )
                }

                if (row.type === 'image-preview') {
                  const sources = resolveWorkingImageSources(file)
                  const canCompare = Boolean(sources?.before && sources?.after)
                  return (
                    <div
                      key={row.key}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        height: `${vItem.size}px`,
                        transform: `translateY(${translateY}px)`,
                      }}
                    >
                      <div className={cardWrapClass}>
                        <div className={cn(bodyCardClass, 'flex flex-col')}>
                          {canCompare && (
                            <div className="flex h-9 shrink-0 items-center justify-end border-b border-[var(--border-subtle)] bg-[var(--surface)] px-3">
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
                            </div>
                          )}
                          {sources ? (
                            <ImageCompareCanvas
                              repoPath={repoPath}
                              filePath={file.path}
                              sources={sources}
                              mode={compareMode}
                            />
                          ) : (
                            renderNotice('binary', file)
                          )}
                        </div>
                      </div>
                    </div>
                  )
                }

                if (row.type === 'notice') {
                  return (
                    <div
                      key={row.key}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        height: `${vItem.size}px`,
                        transform: `translateY(${translateY}px)`,
                      }}
                    >
                      <div className={cardWrapClass}>
                        <div className={bodyCardClass}>
                          {renderNotice(row.notice, file, row.byteSize, row.errorMessage)}
                        </div>
                      </div>
                    </div>
                  )
                }

                if (row.type === 'context-expand') {
                  const readyDiff = getReadyChangeDiff(diffs, file)
                  const contextSource = readyDiff
                    ? resolveWorkingContextSource(file, readyDiff)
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
                        transform: `translateY(${translateY}px)`,
                      }}
                    >
                      <div className={cardWrapClass}>
                        <div className={bodyCardClass}>
                          <ContextExpandRow
                            gap={row.gap}
                            onExpand={(gap, direction) =>
                              void expandGap({
                                fileKey: workingContextKey(fileKey, file),
                                source: contextSource,
                                gap,
                                direction,
                              })
                            }
                          />
                        </div>
                      </div>
                    </div>
                  )
                }

                if (row.type === 'hunk-header') {
                  const isFirstContentRow = rows[vItem.index - 1]?.type === 'file-header'
                  const readyDiff = getReadyChangeDiff(diffs, file)
                  const patchLocked = Boolean(
                    ignoreWhitespace && readyDiff && !readyDiff.isUntracked && file.status !== 'U',
                  )
                  const selectionKey = makeHunkSelectionKey(fileKey, row.hunk.id)
                  const canSelect = selectableHunksByKey.has(selectionKey)
                  const selectedIndices = canSelect
                    ? getValidHunkSelection(lineSelections, selectionKey, row.hunk)
                    : null
                  const selectionStats =
                    canSelect && selectedIndices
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
                        transform: `translateY(${translateY}px)`,
                      }}
                    >
                      <div className={cardWrapClass}>
                        <div
                          className={cn(
                            'h-full overflow-hidden border-x border-[var(--border)] bg-[var(--surface)]',
                            row.isLastInFile && 'rounded-b-[var(--radius-subpanel)] border-b',
                          )}
                        >
                          <WorkingHunkHeaderRow
                            diff={readyDiff}
                            hunk={row.hunk}
                            file={file}
                            patchLocked={patchLocked}
                            mutating={mutating}
                            borderTop={!isFirstContentRow}
                            borderBottom={!row.isLastInFile}
                            lineSelection={
                              selectionStats && selectionStats.total > 0
                                ? {
                                    stats: selectionStats,
                                    onSelectAll: () =>
                                      setLineSelections((prev) =>
                                        selectAllLinesInHunk(prev, selectionKey, row.hunk),
                                      ),
                                    onClear: () =>
                                      setLineSelections((prev) =>
                                        clearHunkLineSelection(prev, selectionKey),
                                      ),
                                    onStageSelected: () =>
                                      handleApplySelectedLines(fileKey, row.hunk.id, 'stage'),
                                    onUnstageSelected: () =>
                                      handleApplySelectedLines(fileKey, row.hunk.id, 'unstage'),
                                    onRequestDiscardSelected: () =>
                                      handleApplySelectedLines(fileKey, row.hunk.id, 'discard'),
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
                      </div>
                    </div>
                  )
                }

                const language = fileLanguages[row.fileIndex] ?? null
                const scrollKey = `${scopeKey}:${fileKey}:${row.type}`
                const isSplit = row.type === 'split-line'
                const initialScrollLeft = isSplit
                  ? getInitialScrollLeft(`${scrollKey}:L`)
                  : getInitialScrollLeft(scrollKey)
                const initialScrollLeftRight = isSplit
                  ? getInitialScrollLeft(`${scrollKey}:R`)
                  : 0
                const rowHunkId = row.row.hunkId
                const rowSelectionKey = makeHunkSelectionKey(fileKey, rowHunkId)
                const rowHunkEntry = selectableHunksByKey.get(rowSelectionKey)
                const rowSelected = rowHunkEntry
                  ? getValidHunkSelection(lineSelections, rowSelectionKey, rowHunkEntry.hunk)
                  : null

                return (
                  <div
                    key={row.key}
                    ref={wordWrap ? virtualizer.measureElement : undefined}
                    data-index={wordWrap ? vItem.index : undefined}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      height: wordWrap ? undefined : `${vItem.size}px`,
                      minHeight: wordWrap ? `${lineHeight}px` : undefined,
                      transform: `translateY(${translateY}px)`,
                    }}
                  >
                    <div className={cardWrapClass}>
                      <div
                        className={bodyCardClass}
                        onWheel={
                          wordWrap ? undefined : (event) => handleCodeWheel(scrollKey, isSplit, event)
                        }
                      >
                        {row.type === 'line' ? (
                          <UnifiedLineRow
                            row={row.row}
                            language={language}
                            wordWrap={wordWrap}
                            findHighlight={allFind.getUnifiedHighlight(vItem.index)}
                            lineSelection={
                              rowSelected
                                ? {
                                    enabled: true,
                                    selected: rowSelected.has(row.row.lineIndex),
                                    hunkHasSelection: rowSelected.size > 0,
                                    disabled: mutating,
                                    onToggle: (shiftKey) =>
                                      handleToggleLine(
                                        fileKey,
                                        row.row.hunkId,
                                        row.row.lineIndex,
                                        shiftKey,
                                      ),
                                  }
                                : undefined
                            }
                            scrollInsideCell={!wordWrap}
                            codeScrollKey={scrollKey}
                            initialScrollLeft={initialScrollLeft}
                            onCodeScroll={handleCodeScroll}
                          />
                        ) : (
                          <SplitLineRow
                            row={row.row}
                            language={language}
                            wordWrap={wordWrap}
                            leftFindHighlight={allFind.getSplitHighlight(vItem.index, 'left')}
                            rightFindHighlight={allFind.getSplitHighlight(vItem.index, 'right')}
                            leftSelection={
                              rowSelected
                                ? {
                                    enabled: true,
                                    selected: Boolean(
                                      row.row.left && rowSelected.has(row.row.left.lineIndex),
                                    ),
                                    hunkHasSelection: rowSelected.size > 0,
                                    disabled: mutating,
                                    onToggle: row.row.left
                                      ? (shiftKey) =>
                                          handleToggleLine(
                                            fileKey,
                                            row.row.left!.hunkId,
                                            row.row.left!.lineIndex,
                                            shiftKey,
                                          )
                                      : undefined,
                                  }
                                : undefined
                            }
                            rightSelection={
                              rowSelected
                                ? {
                                    enabled: true,
                                    selected: Boolean(
                                      row.row.right && rowSelected.has(row.row.right.lineIndex),
                                    ),
                                    hunkHasSelection: rowSelected.size > 0,
                                    disabled: mutating,
                                    onToggle: row.row.right
                                      ? (shiftKey) =>
                                          handleToggleLine(
                                            fileKey,
                                            row.row.right!.hunkId,
                                            row.row.right!.lineIndex,
                                            shiftKey,
                                          )
                                      : undefined,
                                  }
                                : undefined
                            }
                            scrollInsideCell={!wordWrap}
                            codeScrollKey={scrollKey}
                            initialScrollLeft={initialScrollLeft}
                            initialScrollLeftRight={initialScrollLeftRight}
                            onCodeScroll={handleCodeScroll}
                          />
                        )}
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          ) : (
            <div className="w-full px-4 py-12 sm:px-6">
              {emptyState ?? (
                <div className="text-center">
                  <span className="type-compact text-[var(--text-tertiary)]">
                    {loadingStatus
                      ? t('workspace.changes.loading')
                      : t('workspace.changes.cleanListHint')}
                  </span>
                </div>
              )}
            </div>
          )}
          </div>
        </div>
      </div>

      {/* 右侧 28px 大纲细条 */}
      {!hideOutline && (
        <ReviewOutline
          files={outlineFiles}
          activeFileIndex={overlay.activeFileIndex}
          topLabel={t('changesReview.outlineTop')}
          showCommitShortcut={false}
          onJumpToTop={handleJumpToTop}
          onJumpToFile={handleJumpToFile}
        />
      )}
    </div>
  )
}
