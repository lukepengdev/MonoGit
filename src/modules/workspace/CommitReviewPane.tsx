import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type WheelEvent,
} from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  FolderOpen,
  GitBranch,
  GitMerge,
  MoreHorizontal,
} from 'lucide-react'
import { Button, CapsuleBadge, Tooltip, hasOpenDialog } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import type { BranchInfo, CommitFileChange, CommitRef, CommitSummary } from '@/lib/tauri'
import { codeRowHeight, useTheme } from '@/lib/theme'
import { cn } from '@/lib/utils'
import type { CreateBranchDialogRequest, MergeRequestTarget } from './BranchDialogs'
import { formatCommitDate, formatRelativeTime, refPillClasses } from './commit-graph'
import {
  activeFileIndexAt,
  autoCollapseReason,
  buildReviewRows,
  computeDefaultExpandedPaths,
  formatCommitFileDisplay,
  isBinaryCommitFile,
  parseCommitBodyBlocks,
  sumCommitStats,
  type CollapseReason,
} from './commit-review-helpers'
import {
  HunkHeaderText,
  SplitLineRow,
  STATUS_BADGE_CLASSES,
  UnifiedLineRow,
} from './diff-rows'
import type { DiffViewMode } from './DiffViewerPane'
import {
  imageFormatLabel,
  isImagePath,
  isVectorImage,
  resolveCommitImageSources,
} from './image-helpers'
import { ImageCompareCanvas, useImageCompareMode } from './ImageCompareCanvas'
import { SegmentedControl } from './ImagePreviewParts'
import { ReviewOutline } from './ReviewOutline'
import { detectLanguage } from './syntax'
import { useCommitFileDiffs } from './useCommitFileDiffs'

const MINI_BAR_HEIGHT = 44
const FILE_HEADER_HEIGHT = 44
const HUNK_HEADER_HEIGHT = 32
const NOTICE_HEIGHT = 44
const IMAGE_PREVIEW_HEIGHT = 360
const FILE_GAP_HEIGHT = 20
const END_ROW_HEIGHT = 64
const EMPTY_STRING_SET: ReadonlySet<string> = new Set()

export interface CommitReviewPaneProps {
  repoPath: string
  commit: CommitSummary
  commitFiles: readonly CommitFileChange[]
  loadingCommitFiles: boolean
  branches: readonly BranchInfo[]
  currentBranch: string
  isDetached: boolean
  selectedIsAncestor: boolean
  mutating: boolean
  diffMode: DiffViewMode
  onDiffModeChange: (mode: DiffViewMode) => void
  onRequestMergeCommit: (target: MergeRequestTarget) => void
  onRequestCreateBranchFromCommit: (req: CreateBranchDialogRequest) => void
  onOpenCommitMenu: (
    commit: CommitSummary,
    clientX: number,
    clientY: number,
    triggerEl: HTMLElement | null,
  ) => void
  onOpenBranchMenu: (
    branch: BranchInfo,
    clientX: number,
    clientY: number,
    triggerEl: HTMLElement | null,
  ) => void
  onCopyHash: (hash: string) => void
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

/**
 * 历史视图右栏「文档流审阅」画布：
 * - 普通文档流提交头部 + `scrollMargin` 虚拟滚动文件 Diff 卡片，全宽自适应且无头部重叠
 * - 滚过头部后淡入迷你提交条，当前文件头吸顶对齐卡片边框并在文件末尾平滑顶推
 * - 右侧 28px 迷你大纲细条随滚动高亮当前文件，悬停或聚焦展开跳转浮层
 * - 按视口内可见且已展开文件懒加载 Diff，保持锚点稳定不跳动
 */
export function CommitReviewPane({
  repoPath,
  commit,
  commitFiles,
  loadingCommitFiles,
  branches,
  currentBranch,
  isDetached,
  selectedIsAncestor,
  mutating,
  diffMode,
  onDiffModeChange,
  onRequestMergeCommit,
  onRequestCreateBranchFromCommit,
  onOpenCommitMenu,
  onOpenBranchMenu,
  onCopyHash,
  onCopyPath,
  onRevealPath,
}: CommitReviewPaneProps) {
  const { locale, t } = useI18n()
  const { uiFontSize, codeFontSize } = useTheme()
  const lineHeight = codeRowHeight(codeFontSize)

  const scrollRef = useRef<HTMLDivElement>(null)
  const headerRef = useRef<HTMLDivElement>(null)
  const pinnedHeaderRef = useRef<HTMLDivElement>(null)
  const fileScrollLeftRef = useRef<Map<string, number>>(new Map())
  const expectedScrollLeftRef = useRef<WeakMap<HTMLElement, number>>(new WeakMap())
  const pendingJumpFileIndexRef = useRef<number | null>(null)
  const suppressAnchorRef = useRef(false)
  const anchorRef = useRef<{
    commitHash: string
    diffMode: DiffViewMode
    fileIndex: number
    fileStart: number
  } | null>(null)
  const syncOverlayRef = useRef<() => void>(() => {})

  const [headerHeight, setHeaderHeight] = useState(0)
  const [scrollbarWidth, setScrollbarWidth] = useState(0)

  const { diffs, ensureLoaded, retryFile } = useCommitFileDiffs(repoPath, commit.hash)
  const [compareMode, setCompareMode] = useImageCompareMode()

  const [expandedOverride, setExpandedOverride] = useState<{
    hash: string
    files: readonly CommitFileChange[]
    paths: Set<string>
  } | null>(null)
  const [svgSourceState, setSvgSourceState] = useState<{
    hash: string
    paths: Set<string>
  }>(() => ({ hash: commit.hash, paths: new Set() }))

  const [overlay, setOverlay] = useState<{
    showMiniBar: boolean
    activeFileIndex: number
    pinnedFileIndex: number | null
  }>({
    showMiniBar: false,
    activeFileIndex: -1,
    pinnedFileIndex: null,
  })

  const defaultExpanded = useMemo(
    () => computeDefaultExpandedPaths(commitFiles),
    [commitFiles],
  )
  const expanded =
    expandedOverride &&
    expandedOverride.hash === commit.hash &&
    expandedOverride.files === commitFiles
      ? expandedOverride.paths
      : defaultExpanded

  const svgSourcePaths =
    svgSourceState.hash === commit.hash ? svgSourceState.paths : EMPTY_STRING_SET

  const bodyBlocks = useMemo(() => parseCommitBodyBlocks(commit.body), [commit.body])

  const { rows, fileHeaderIndexes, fileEndIndexes } = useMemo(
    () =>
      buildReviewRows({
        commitHash: commit.hash,
        files: commitFiles,
        expanded,
        svgSourcePaths,
        diffs,
        mode: diffMode,
      }),
    [commit.hash, commitFiles, expanded, svgSourcePaths, diffs, diffMode],
  )

  const totalStats = useMemo(() => sumCommitStats(commitFiles), [commitFiles])
  const allExpanded =
    commitFiles.length > 0 && commitFiles.every((file) => expanded.has(file.path))
  const targetBranchLabel = isDetached ? 'HEAD' : currentBranch || 'HEAD'

  const fileLanguages = useMemo(
    () => commitFiles.map((file) => detectLanguage(file.path)),
    [commitFiles],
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
        case 'hunk-header':
          return HUNK_HEADER_HEIGHT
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

  const virtualItems = virtualizer.getVirtualItems()
  const totalListSize = virtualizer.getTotalSize()

  // 仅当行高或分栏模式变更时重算虚拟行缓存，容器缩放不触发 measure()
  useLayoutEffect(() => {
    virtualizer.measure()
    virtualizer.getTotalSize()
  }, [virtualizer, codeFontSize, diffMode])

  // 切换提交时在首帧前清空横向滚动记忆与位置状态
  useLayoutEffect(() => {
    fileScrollLeftRef.current.clear()
    pendingJumpFileIndexRef.current = null
    suppressAnchorRef.current = false
    anchorRef.current = null
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0
    }
    setOverlay({ showMiniBar: false, activeFileIndex: -1, pinnedFileIndex: null })
  }, [commit.hash])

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
  }, [measureHeaderAndScrollbar, commit, commitFiles.length, uiFontSize, diffMode, rows.length])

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
    if (loadingCommitFiles && commitFiles.length === 0) return
    const needed: string[] = []
    const seen = new Set<string>()
    for (const vItem of virtualItems) {
      const row = rows[vItem.index]
      if (!row || row.type === 'file-gap' || row.type === 'end') {
        continue
      }
      const file = commitFiles[row.fileIndex]
      if (!file || seen.has(file.path) || !expanded.has(file.path)) continue
      if (isBinaryCommitFile(file)) continue
      const showImage =
        isImagePath(file.path) && !(isVectorImage(file.path) && svgSourcePaths.has(file.path))
      if (showImage) continue
      if (!diffs.has(file.path)) {
        seen.add(file.path)
        needed.push(file.path)
      }
    }
    if (needed.length > 0) {
      ensureLoaded(needed)
    }
  }, [
    commitFiles,
    diffs,
    ensureLoaded,
    expanded,
    loadingCommitFiles,
    rows,
    svgSourcePaths,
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
    const stickyTop = scroller.scrollTop + MINI_BAR_HEIGHT
    let anchorFile = 0
    for (let i = 0; i < fileHeaderIndexes.length; i += 1) {
      const start = cache[fileHeaderIndexes[i]]?.start ?? 0
      if (start <= stickyTop) {
        anchorFile = i
      } else {
        break
      }
    }
    const rowIndex = fileHeaderIndexes[anchorFile]
    const fileStart = rowIndex !== undefined ? (cache[rowIndex]?.start ?? 0) : 0
    anchorRef.current = {
      commitHash: commit.hash,
      diffMode,
      fileIndex: anchorFile,
      fileStart,
    }
  }, [commit.hash, diffMode, fileHeaderIndexes, virtualizer])

  const syncOverlayFromScroll = useCallback(() => {
    const scroller = scrollRef.current
    if (!scroller) return
    virtualizer.getTotalSize()
    const cache = virtualizer.measurementsCache
    const scrollTop = scroller.scrollTop
    const commitHeaderEnd = headerHeight || (cache[0]?.start ?? 160)
    const miniBarThreshold = Math.min(
      Math.max(0, commitHeaderEnd - MINI_BAR_HEIGHT),
      Math.max(48, commitHeaderEnd - MINI_BAR_HEIGHT - 12),
    )

    const stickyTop = scrollTop + MINI_BAR_HEIGHT
    let nextActiveFileIndex = -1
    if (fileHeaderIndexes.length > 0) {
      const atBottom =
        scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 8
      if (atBottom) {
        nextActiveFileIndex = fileHeaderIndexes.length - 1
      } else {
        const firstFileStart = cache[fileHeaderIndexes[0]]?.start ?? commitHeaderEnd
        if (stickyTop + 48 >= firstFileStart) {
          let candidateRowIdx = fileHeaderIndexes[0]
          for (let i = 0; i < fileHeaderIndexes.length; i += 1) {
            const rowIdx = fileHeaderIndexes[i]
            const start = cache[rowIdx]?.start ?? 0
            if (start <= stickyTop + 64) {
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
        const file = commitFiles[candidateFile]
        const start = cache[fileHeaderIndexes[candidateFile]]?.start ?? 0
        const endIdx = fileEndIndexes[candidateFile] ?? fileHeaderIndexes[candidateFile]
        const endBottom = cache[endIdx]?.end ?? start + FILE_HEADER_HEIGHT
        if (file && expanded.has(file.path) && stickyTop < endBottom) {
          nextPinnedFileIndex = candidateFile
          const delta = endBottom - FILE_HEADER_HEIGHT - stickyTop
          pinnedTransformY = delta < 0 ? Math.max(-FILE_HEADER_HEIGHT, delta) : 0
        }
      }
    }

    const nextShowMiniBar =
      commitFiles.length > 0 &&
      scrollTop > 0 &&
      (scrollTop >= miniBarThreshold || nextPinnedFileIndex !== null)

    if (pinnedHeaderRef.current) {
      pinnedHeaderRef.current.style.transform = `translateY(${pinnedTransformY}px)`
    }

    setOverlay((prev) =>
      prev.showMiniBar === nextShowMiniBar &&
      prev.activeFileIndex === nextActiveFileIndex &&
      prev.pinnedFileIndex === nextPinnedFileIndex
        ? prev
        : {
            showMiniBar: nextShowMiniBar,
            activeFileIndex: nextActiveFileIndex,
            pinnedFileIndex: nextPinnedFileIndex,
          },
    )
  }, [commitFiles, expanded, fileEndIndexes, fileHeaderIndexes, headerHeight, virtualizer])

  syncOverlayRef.current = syncOverlayFromScroll

  // 处理大纲跳转待定目标、懒加载完成后的滚动锚点补偿，以及覆盖层状态同步
  useLayoutEffect(() => {
    const scroller = scrollRef.current
    virtualizer.getTotalSize()
    const cache = virtualizer.measurementsCache

    const pendingIdx = pendingJumpFileIndexRef.current
    if (pendingIdx !== null) {
      const rowIndex = fileHeaderIndexes[pendingIdx]
      const start = rowIndex !== undefined ? cache[rowIndex]?.start : undefined
      if (start !== undefined) {
        pendingJumpFileIndexRef.current = null
        suppressAnchorRef.current = false
        virtualizer.scrollToOffset(Math.max(0, start - MINI_BAR_HEIGHT))
        syncOverlayFromScroll()
        recordAnchor()
        return
      }
    }

    const anchor = anchorRef.current
    if (
      !suppressAnchorRef.current &&
      scroller &&
      scroller.scrollTop > 0 &&
      anchor &&
      anchor.commitHash === commit.hash &&
      anchor.diffMode === diffMode
    ) {
      const rowIndex = fileHeaderIndexes[anchor.fileIndex]
      const nextStart = rowIndex !== undefined ? cache[rowIndex]?.start : undefined
      if (nextStart !== undefined && Math.abs(nextStart - anchor.fileStart) >= 1) {
        const delta = nextStart - anchor.fileStart
        virtualizer.scrollToOffset(Math.max(0, scroller.scrollTop + delta))
      }
    }

    suppressAnchorRef.current = false
    syncOverlayFromScroll()
    recordAnchor()
  }, [
    commit.hash,
    diffMode,
    fileHeaderIndexes,
    headerHeight,
    lineHeight,
    overlay.pinnedFileIndex,
    recordAnchor,
    rows,
    syncOverlayFromScroll,
    virtualizer,
  ])

  const handleScroll = useCallback(() => {
    syncOverlayFromScroll()
    recordAnchor()
  }, [recordAnchor, syncOverlayFromScroll])

  const handleCodeScroll = useCallback((key: string, sourceEl: HTMLDivElement) => {
    const expected = expectedScrollLeftRef.current.get(sourceEl)
    if (expected !== undefined) {
      expectedScrollLeftRef.current.delete(sourceEl)
      if (Math.abs(sourceEl.scrollLeft - expected) <= 1) return
    }
    const nextLeft = sourceEl.scrollLeft
    fileScrollLeftRef.current.set(key, nextLeft)
    const container = scrollRef.current
    if (!container) return
    const peers = container.querySelectorAll<HTMLDivElement>('[data-review-code-scroll]')
    for (const peer of peers) {
      if (peer === sourceEl || peer.dataset.reviewCodeScroll !== key) continue
      const clamped = Math.min(nextLeft, Math.max(0, peer.scrollWidth - peer.clientWidth))
      if (Math.abs(peer.scrollLeft - clamped) >= 1) {
        expectedScrollLeftRef.current.set(peer, clamped)
        peer.scrollLeft = clamped
      }
    }
  }, [])

  // 在短行或行号栏上横向触控板滑动时，同步驱动同文件（或同侧）的超长代码列
  const handleCodeWheel = useCallback(
    (baseScrollKey: string, isSplit: boolean, event: WheelEvent<HTMLDivElement>) => {
      if (Math.abs(event.deltaX) <= Math.abs(event.deltaY) || event.deltaX === 0) return
      const target = event.target instanceof HTMLElement ? event.target : null
      const codeBox = target?.closest<HTMLDivElement>('[data-review-code-scroll]') ?? null
      if (codeBox && codeBox.scrollWidth > codeBox.clientWidth + 1) return

      let targetKey = codeBox?.dataset.reviewCodeScroll
      if (!targetKey) {
        if (isSplit) {
          const rect = event.currentTarget.getBoundingClientRect()
          const side = event.clientX < rect.left + rect.width / 2 ? 'L' : 'R'
          targetKey = `${baseScrollKey}:${side}`
        } else {
          targetKey = baseScrollKey
        }
      }

      const container = scrollRef.current
      if (!container) return
      const peers = container.querySelectorAll<HTMLDivElement>('[data-review-code-scroll]')
      let maxScroll = 0
      for (const peer of peers) {
        if (peer.dataset.reviewCodeScroll !== targetKey) continue
        maxScroll = Math.max(maxScroll, peer.scrollWidth - peer.clientWidth)
      }
      if (maxScroll <= 1) return

      const currentLeft = fileScrollLeftRef.current.get(targetKey) ?? 0
      const nextLeft = Math.max(0, Math.min(maxScroll, currentLeft + event.deltaX))
      if (Math.abs(nextLeft - currentLeft) < 0.5) return

      fileScrollLeftRef.current.set(targetKey, nextLeft)
      for (const peer of peers) {
        if (peer.dataset.reviewCodeScroll !== targetKey) continue
        const clamped = Math.min(nextLeft, Math.max(0, peer.scrollWidth - peer.clientWidth))
        if (Math.abs(peer.scrollLeft - clamped) >= 1) {
          expectedScrollLeftRef.current.set(peer, clamped)
          peer.scrollLeft = clamped
        }
      }
    },
    [],
  )

  const scrollToFileStart = useCallback(
    (fileIndex: number) => {
      const rowIndex = fileHeaderIndexes[fileIndex]
      if (rowIndex === undefined) return
      virtualizer.getTotalSize()
      const start = virtualizer.measurementsCache[rowIndex]?.start
      if (start !== undefined) {
        virtualizer.scrollToOffset(Math.max(0, start - MINI_BAR_HEIGHT))
      } else {
        virtualizer.scrollToIndex(rowIndex, { align: 'start' })
      }
    },
    [fileHeaderIndexes, virtualizer],
  )

  const handleJumpToTop = useCallback(() => {
    pendingJumpFileIndexRef.current = null
    suppressAnchorRef.current = true
    virtualizer.scrollToOffset(0)
  }, [virtualizer])

  const handleJumpToFile = useCallback(
    (fileIndex: number) => {
      const file = commitFiles[fileIndex]
      if (!file) return
      suppressAnchorRef.current = true
      if (!expanded.has(file.path)) {
        pendingJumpFileIndexRef.current = fileIndex
        const next = new Set(expanded)
        next.add(file.path)
        setExpandedOverride({ hash: commit.hash, files: commitFiles, paths: next })
        return
      }
      pendingJumpFileIndexRef.current = null
      scrollToFileStart(fileIndex)
    },
    [commit.hash, commitFiles, expanded, scrollToFileStart],
  )

  const toggleFile = useCallback(
    (fileIndex: number) => {
      const file = commitFiles[fileIndex]
      if (!file) return
      suppressAnchorRef.current = true
      const isExpanded = expanded.has(file.path)
      const next = new Set(expanded)
      if (isExpanded) {
        next.delete(file.path)
      } else {
        next.add(file.path)
      }
      setExpandedOverride({ hash: commit.hash, files: commitFiles, paths: next })

      // 若在吸顶状态折叠已滚过头部的文件，将滚动位置拉回该文件头，避免直接跳入下一文件
      if (isExpanded && scrollRef.current) {
        virtualizer.getTotalSize()
        const rowIndex = fileHeaderIndexes[fileIndex]
        const start =
          rowIndex !== undefined ? (virtualizer.measurementsCache[rowIndex]?.start ?? 0) : 0
        if (start < scrollRef.current.scrollTop + MINI_BAR_HEIGHT) {
          virtualizer.scrollToOffset(Math.max(0, start - MINI_BAR_HEIGHT))
        }
      }
    },
    [commit.hash, commitFiles, expanded, fileHeaderIndexes, virtualizer],
  )

  const toggleExpandAll = useCallback(() => {
    suppressAnchorRef.current = true
    const next = allExpanded
      ? new Set<string>()
      : new Set(commitFiles.map((file) => file.path))
    setExpandedOverride({ hash: commit.hash, files: commitFiles, paths: next })
  }, [allExpanded, commit.hash, commitFiles])

  const toggleSvgSource = useCallback(
    (filePath: string, showSource: boolean) => {
      setSvgSourceState((prev) => {
        const base = prev.hash === commit.hash ? prev.paths : new Set<string>()
        const next = new Set(base)
        if (showSource) {
          next.add(filePath)
        } else {
          next.delete(filePath)
        }
        return { hash: commit.hash, paths: next }
      })
    },
    [commit.hash],
  )

  // ⌥↑ / ⌥↓ 跳转上/下一个文件
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
      if (hasOpenDialog() || isEditableTarget(event.target)) return
      if (fileHeaderIndexes.length === 0) return

      const scroller = scrollRef.current
      if (!scroller) return
      virtualizer.getTotalSize()
      const stickyTop = scroller.scrollTop + MINI_BAR_HEIGHT
      const cache = virtualizer.measurementsCache

      if (event.key === 'ArrowDown') {
        for (let i = 0; i < fileHeaderIndexes.length; i += 1) {
          const start = cache[fileHeaderIndexes[i]]?.start ?? 0
          if (start > stickyTop + 4) {
            event.preventDefault()
            scrollToFileStart(i)
            return
          }
        }
      } else {
        for (let i = fileHeaderIndexes.length - 1; i >= 0; i -= 1) {
          const start = cache[fileHeaderIndexes[i]]?.start ?? 0
          if (start < stickyTop - 4) {
            event.preventDefault()
            scrollToFileStart(i)
            return
          }
        }
        if (scroller.scrollTop > 0) {
          event.preventDefault()
          handleJumpToTop()
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [fileHeaderIndexes, handleJumpToTop, scrollToFileStart, virtualizer])

  const findBranchForRef = (refItem: CommitRef): BranchInfo | null => {
    if (refItem.kind === 'tag') return null
    if (refItem.kind === 'head' && refItem.name === 'HEAD') return null
    if (refItem.kind === 'remote') {
      return branches.find((b) => b.isRemote && b.name === refItem.name) ?? null
    }
    return branches.find((b) => !b.isRemote && b.name === refItem.name) ?? null
  }

  const formatCollapseLabel = (file: CommitFileChange, reason: CollapseReason): string | null => {
    switch (reason) {
      case 'generated':
        return t('review.collapsed.generated')
      case 'large': {
        const count = (file.additions ?? 0) + (file.deletions ?? 0)
        return t('review.collapsed.large', { count })
      }
      case 'binary':
        return t('review.collapsed.binary')
      case 'many-files':
        return t('review.collapsed.manyFiles')
      default:
        return null
    }
  }

  const renderFileHeader = (
    fileIndex: number,
    isExpanded: boolean,
    collapseReason: CollapseReason,
    isLastInFile: boolean,
    pinned = false,
  ) => {
    const file = commitFiles[fileIndex]
    if (!file) return null
    const { fileName, dirPath, fullPath } = formatCommitFileDisplay(file)
    const statusColor = STATUS_BADGE_CLASSES[file.status] ?? 'text-[var(--text-tertiary)]'
    const absolutePath = `${repoPath}/${file.path}`
    const isImage = isImagePath(file.path)
    const isSvg = isVectorImage(file.path)
    const svgShowSource = isSvg && svgSourcePaths.has(file.path)
    const showImageControls = isExpanded && isImage
    const canCompareImages =
      showImageControls && !svgShowSource && file.status !== 'A' && file.status !== 'D'
    const hasStats = file.additions !== null || file.deletions !== null
    const collapseLabel = !isExpanded ? formatCollapseLabel(file, collapseReason) : null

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

          {hasStats ? (
            <span className="type-meta-mono flex shrink-0 items-center gap-1.5 tabular-nums">
              <span className="text-[var(--success)]">+{file.additions ?? 0}</span>
              <span className="text-[var(--danger)]">-{file.deletions ?? 0}</span>
            </span>
          ) : (
            isImage && (
              <span className="type-badge shrink-0 font-mono text-[var(--text-tertiary)]">
                {imageFormatLabel(file.path)}
              </span>
            )
          )}

          {hasStats && (
            <ChangeRatioBar
              additions={file.additions ?? 0}
              deletions={file.deletions ?? 0}
              widthClass="w-10 hidden sm:flex"
            />
          )}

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
              onChange={(next) => toggleSvgSource(file.path, next === 'source')}
              options={[
                { value: 'preview', label: t('workspace.image.preview') },
                { value: 'source', label: t('workspace.image.source') },
              ]}
            />
          )}
          {canCompareImages && (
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
        </div>
      </div>
    )
  }

  const renderCommitHeader = () => {
    const authorInitial = (commit.authorName.trim()[0] || '?').toUpperCase()
    const hasStats = totalStats.additions > 0 || totalStats.deletions > 0
    const hasLiteralHeadRef = commit.refs.some((r) => r.name === 'HEAD')

    return (
      <article className="w-full px-6 pb-6 pt-7 lg:px-8">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          {commit.refs.map((refItem) => {
            const matchedBranch = findBranchForRef(refItem)
            const showHeadCompanion =
              refItem.kind === 'head' && refItem.name !== 'HEAD' && !hasLiteralHeadRef
            return (
              <Fragment key={`header-${refItem.kind}:${refItem.name}`}>
                <span
                  onContextMenu={
                    matchedBranch
                      ? (event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          onOpenBranchMenu(
                            matchedBranch,
                            event.clientX,
                            event.clientY,
                            event.currentTarget,
                          )
                        }
                      : undefined
                  }
                  className={cn(
                    'type-badge rounded-[var(--radius-xs)] border px-1.5 py-0 font-mono',
                    matchedBranch && 'cursor-context-menu hover:border-[var(--border-hover)]',
                    refPillClasses(refItem.kind),
                  )}
                >
                  {refItem.name}
                </span>
                {showHeadCompanion && (
                  <span className="type-badge rounded-[var(--radius-xs)] border border-[var(--border-hover)] bg-[var(--surface)] px-1.5 py-0 font-mono text-[var(--text-primary)]">
                    HEAD
                  </span>
                )}
              </Fragment>
            )
          })}

          {commit.parents.length > 1 && (
            <CapsuleBadge variant="subtle">{t('workspace.history.mergeCommit')}</CapsuleBadge>
          )}

          <Tooltip content={t('workspace.history.copyHash')} side="bottom">
            <button
              type="button"
              onClick={() => onCopyHash(commit.hash)}
              aria-label={t('workspace.history.copyHash')}
              className="focus-ring type-meta-mono inline-flex h-6 items-center gap-1 rounded-[var(--radius-xs)] px-1.5 text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <span>{commit.shortHash}</span>
              <Copy className="h-3 w-3" strokeWidth={1.65} />
            </button>
          </Tooltip>
        </div>

        <h1 className="type-page-title break-words text-[var(--text-primary)]">{commit.subject}</h1>

        <div className="type-meta mt-3 flex flex-wrap items-center gap-2 text-[var(--text-tertiary)]">
          <span
            aria-hidden="true"
            className="type-badge inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full bg-[var(--accent)] font-semibold text-[var(--on-accent)]"
          >
            {authorInitial}
          </span>
          <span className="font-medium text-[var(--text-secondary)]">{commit.authorName}</span>
          {commit.authorEmail && (
            <span className="font-mono text-[var(--text-quaternary)]">
              &lt;{commit.authorEmail}&gt;
            </span>
          )}
          <span aria-hidden="true">·</span>
          <span className="tabular-nums">{formatCommitDate(commit.authoredAt, locale)}</span>
          <span aria-hidden="true">·</span>
          <span className="text-[var(--text-quaternary)]">
            {formatRelativeTime(commit.authoredAt, locale)}
          </span>
        </div>

        {bodyBlocks.length > 0 && (
          <div className="mt-4 max-w-[90ch] space-y-2.5">
            {bodyBlocks.map((block, index) =>
              block.type === 'list' ? (
                <ul
                  key={index}
                  className="type-body list-disc space-y-1 pl-5 text-[var(--text-secondary)]"
                >
                  {block.items.map((item, itemIdx) => (
                    <li key={itemIdx}>{item}</li>
                  ))}
                </ul>
              ) : (
                <p
                  key={index}
                  className="type-body whitespace-pre-wrap text-[var(--text-secondary)]"
                >
                  {block.text}
                </p>
              ),
            )}
          </div>
        )}

        <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              disabled={mutating}
              leftIcon={<GitBranch className="h-3.5 w-3.5" strokeWidth={1.65} />}
              onClick={() =>
                onRequestCreateBranchFromCommit({
                  startPoint: commit.hash,
                  startPointLabel: t('branch.create.startCommitOption', {
                    hash: commit.shortHash,
                    subject: commit.subject,
                  }),
                })
              }
            >
              {t('workspace.history.createBranchAction')}
            </Button>

            <Tooltip
              content={
                selectedIsAncestor
                  ? t('workspace.history.alreadyAncestorTooltip')
                  : t('history.menu.mergeCommitInto', { target: targetBranchLabel })
              }
              side="bottom"
            >
              <Button
                variant="secondary"
                size="sm"
                disabled={mutating || selectedIsAncestor || isDetached}
                leftIcon={<GitMerge className="h-3.5 w-3.5" strokeWidth={1.65} />}
                onClick={() =>
                  onRequestMergeCommit({
                    kind: 'commit',
                    ref: commit.hash,
                    displayName: commit.shortHash,
                    shortHash: commit.shortHash,
                  })
                }
              >
                {t('workspace.history.mergeAction', { target: targetBranchLabel })}
              </Button>
            </Tooltip>

            <Tooltip
              content={t('history.menu.ariaLabel', { hash: commit.shortHash })}
              side="bottom"
            >
              <Button
                variant="secondary"
                size="icon-sm"
                aria-haspopup="menu"
                aria-label={t('history.menu.ariaLabel', { hash: commit.shortHash })}
                onClick={(event) => {
                  const rect = event.currentTarget.getBoundingClientRect()
                  onOpenCommitMenu(commit, rect.left, rect.bottom + 4, event.currentTarget)
                }}
              >
                <MoreHorizontal className="h-3.5 w-3.5" strokeWidth={1.75} />
              </Button>
            </Tooltip>
          </div>

          {commitFiles.length > 0 && (
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="type-meta flex items-center gap-2 text-[var(--text-tertiary)]">
                <span>{t('review.filesSummary', { count: commitFiles.length })}</span>
                {hasStats && (
                  <span className="type-meta-mono flex items-center gap-1.5 tabular-nums">
                    <span className="text-[var(--success)]">+{totalStats.additions}</span>
                    <span className="text-[var(--danger)]">-{totalStats.deletions}</span>
                  </span>
                )}
              </span>

              {hasStats && (
                <ChangeRatioBar
                  additions={totalStats.additions}
                  deletions={totalStats.deletions}
                  widthClass="w-20 sm:w-24 hidden sm:flex"
                />
              )}

              <Button
                variant="ghost"
                size="sm"
                className="type-meta px-2.5"
                onClick={toggleExpandAll}
              >
                {allExpanded ? t('review.collapseAll') : t('review.expandAll')}
              </Button>

              <SegmentedControl
                size="md"
                ariaLabel={t('workspace.diff.viewModeAria')}
                value={diffMode}
                onChange={onDiffModeChange}
                options={[
                  { value: 'unified', label: t('workspace.diff.unified') },
                  { value: 'split', label: t('workspace.diff.split') },
                ]}
              />
            </div>
          )}
        </div>
      </article>
    )
  }

  const renderNotice = (
    notice: 'loading' | 'binary' | 'too-large' | 'empty' | 'error',
    file: CommitFileChange,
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
            onClick={() => retryFile(file.path)}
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
    overlay.pinnedFileIndex !== null ? commitFiles[overlay.pinnedFileIndex] : null
  const pinnedCollapseReason = pinnedFile
    ? autoCollapseReason(pinnedFile, commitFiles.length)
    : null

  return (
    <div className="flex min-h-0 min-w-0 flex-1 bg-[var(--bg)]">
      {/* 主审阅滚动区 + 顶部迷你条与吸顶文件头覆盖层 */}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <div
          style={{ right: `${scrollbarWidth}px` }}
          className="pointer-events-none absolute left-0 top-0 z-20"
        >
          {/* 迷你提交条 */}
          <div
            aria-hidden={!overlay.showMiniBar}
            className={cn(
              'flex h-11 items-center gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg)]/90 px-6 backdrop-blur-md transition-opacity duration-150 lg:px-8',
              overlay.showMiniBar ? 'pointer-events-auto opacity-100' : 'opacity-0',
            )}
          >
            <div className="flex w-full items-center gap-3">
              <span className="type-meta-mono shrink-0 text-[var(--text-tertiary)]">
                {commit.shortHash}
              </span>
              <span className="type-compact-medium min-w-0 flex-1 truncate text-[var(--text-primary)]">
                {commit.subject}
              </span>
              {(totalStats.additions > 0 || totalStats.deletions > 0) && (
                <span className="type-meta-mono flex shrink-0 items-center gap-1.5 tabular-nums">
                  <span className="text-[var(--success)]">+{totalStats.additions}</span>
                  <span className="text-[var(--danger)]">-{totalStats.deletions}</span>
                </span>
              )}
              <Tooltip content={t('review.backToTop')} side="bottom">
                <Button
                  variant="secondary"
                  size="icon-sm"
                  className="h-7 w-7 shrink-0"
                  aria-label={t('review.backToTop')}
                  tabIndex={overlay.showMiniBar ? undefined : -1}
                  onClick={handleJumpToTop}
                >
                  <ChevronUp className="h-3.5 w-3.5" strokeWidth={1.7} />
                </Button>
              </Tooltip>
            </div>
          </div>

          {/* 吸顶文件头（对齐卡片宽度，随滚动位置无缝顶推） */}
          {overlay.pinnedFileIndex !== null && pinnedFile && (
            <div className="h-11 overflow-hidden">
              <div
                ref={pinnedHeaderRef}
                className="pointer-events-auto h-11 w-full px-6 lg:px-8"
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

        {/* 单一滚动容器：普通流提交头 + scrollMargin 虚拟文件流 */}
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain"
        >
          <div ref={headerRef} className="w-full">
            {renderCommitHeader()}
          </div>

          {commitFiles.length > 0 ? (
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
                      className="flex items-center justify-center px-6 text-center lg:px-8"
                    >
                      <span className="type-meta text-[var(--text-quaternary)]">
                        — {t('review.end')} —
                      </span>
                    </div>
                  )
                }

                const file = commitFiles[row.fileIndex]
                if (!file) return null
                const cardWrapClass = 'h-full w-full px-6 lg:px-8'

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
                  'h-full overflow-hidden border-x border-[var(--border)] bg-[var(--surface-raised)]',
                  row.isLastInFile && 'rounded-b-[var(--radius-subpanel)] border-b',
                )

                if (row.type === 'image-preview') {
                  const sources = resolveCommitImageSources(file, commit.hash)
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

                if (row.type === 'hunk-header') {
                  const isFirstContentRow = rows[vItem.index - 1]?.type === 'file-header'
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
                          <HunkHeaderText
                            header={row.header}
                            borderTop={!isFirstContentRow}
                            borderBottom={!row.isLastInFile}
                          />
                        </div>
                      </div>
                    </div>
                  )
                }

                const language = fileLanguages[row.fileIndex] ?? null
                const scrollKey = `${commit.hash}:${file.path}:${row.type}`
                const isSplit = row.type === 'split-line'
                const initialScrollLeft = isSplit
                  ? (fileScrollLeftRef.current.get(`${scrollKey}:L`) ?? 0)
                  : (fileScrollLeftRef.current.get(scrollKey) ?? 0)
                const initialScrollLeftRight = isSplit
                  ? (fileScrollLeftRef.current.get(`${scrollKey}:R`) ?? 0)
                  : 0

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
                        className={bodyCardClass}
                        onWheel={(event) => handleCodeWheel(scrollKey, isSplit, event)}
                      >
                        {row.type === 'line' ? (
                          <UnifiedLineRow
                            row={row.row}
                            language={language}
                            scrollInsideCell
                            codeScrollKey={scrollKey}
                            initialScrollLeft={initialScrollLeft}
                            onCodeScroll={handleCodeScroll}
                          />
                        ) : (
                          <SplitLineRow
                            row={row.row}
                            language={language}
                            scrollInsideCell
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
            <div className="w-full px-6 py-8 text-center lg:px-8">
              <span className="type-compact text-[var(--text-tertiary)]">
                {loadingCommitFiles
                  ? t('workspace.changes.loading')
                  : t('workspace.history.noFiles')}
              </span>
            </div>
          )}
        </div>
      </div>

      {/* 右侧 28px 大纲细条 */}
      <ReviewOutline
        files={commitFiles}
        activeFileIndex={overlay.activeFileIndex}
        onJumpToTop={handleJumpToTop}
        onJumpToFile={handleJumpToFile}
      />
    </div>
  )
}
