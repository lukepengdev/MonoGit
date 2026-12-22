import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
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
import { isImagePath, isVectorImage, resolveCommitImageSources } from './image-helpers'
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
const END_ROW_HEIGHT = 56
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
 * - 单一虚拟滚动容器展示提交大标题、完整说明与全部文件连续 Diff
 * - 滚过头部后渐显迷你提交条，当前文件头吸顶并在接近文件末尾时平滑顶推
 * - 右侧 28px 迷你大纲细条随滚动高亮当前文件，悬停展开跳转浮层
 * - 按视口内可见且已展开文件懒加载 Diff，大文件/生成文件/多文件提交默认折叠守住内存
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
  onOpenBranchMenu,
  onCopyHash,
  onCopyPath,
  onRevealPath,
}: CommitReviewPaneProps) {
  const { locale, t } = useI18n()
  const { uiFontSize, codeFontSize } = useTheme()
  const lineHeight = codeRowHeight(codeFontSize)

  const scrollRef = useRef<HTMLDivElement>(null)
  const pinnedHeaderRef = useRef<HTMLDivElement>(null)
  const fileScrollLeftRef = useRef<Map<string, number>>(new Map())
  const expectedScrollLeftRef = useRef<WeakMap<HTMLElement, number>>(new WeakMap())
  const syncOverlayRef = useRef<() => void>(() => {})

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
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => rows[index]?.key ?? index,
    estimateSize: (index) => {
      const row = rows[index]
      if (!row) return lineHeight
      switch (row.type) {
        case 'commit-header':
          return commit.body ? 240 : 148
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

  useLayoutEffect(() => {
    virtualizer.measure()
  }, [virtualizer, commit.hash, uiFontSize, codeFontSize, diffMode])

  useEffect(() => {
    fileScrollLeftRef.current.clear()
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0
    }
    setOverlay({ showMiniBar: false, activeFileIndex: -1, pinnedFileIndex: null })
  }, [commit.hash])

  // 视口内可见且已展开的文本文件按需懒加载
  useEffect(() => {
    if (loadingCommitFiles && commitFiles.length === 0) return
    const needed: string[] = []
    const seen = new Set<string>()
    for (const vItem of virtualItems) {
      const row = rows[vItem.index]
      if (!row || row.type === 'commit-header' || row.type === 'file-gap' || row.type === 'end') {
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

  const syncOverlayFromScroll = useCallback(() => {
    const scroller = scrollRef.current
    if (!scroller) return
    const scrollTop = scroller.scrollTop
    const cache = virtualizer.measurementsCache
    const commitHeaderEnd = cache[0]?.end ?? 160
    const nextShowMiniBar =
      rows.length > 1 && scrollTop >= Math.max(48, commitHeaderEnd - MINI_BAR_HEIGHT - 12)

    const stickyTop = scrollTop + MINI_BAR_HEIGHT
    let nextActiveFileIndex = -1
    if (fileHeaderIndexes.length > 0) {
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
  }, [commitFiles, expanded, fileEndIndexes, fileHeaderIndexes, rows.length, virtualizer])

  syncOverlayRef.current = syncOverlayFromScroll

  useLayoutEffect(() => {
    syncOverlayFromScroll()
  }, [syncOverlayFromScroll, rows, lineHeight, overlay.pinnedFileIndex])

  useEffect(() => {
    const el = scrollRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    let rafId = 0
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(rafId)
      rafId = requestAnimationFrame(() => {
        virtualizer.measure()
        syncOverlayRef.current()
      })
    })
    observer.observe(el)
    return () => {
      cancelAnimationFrame(rafId)
      observer.disconnect()
    }
  }, [virtualizer])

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

  const scrollToFileStart = useCallback(
    (fileIndex: number) => {
      const rowIndex = fileHeaderIndexes[fileIndex]
      if (rowIndex === undefined) return
      const info = virtualizer.getOffsetForIndex(rowIndex, 'start')
      const offset = info ? info[0] : (virtualizer.measurementsCache[rowIndex]?.start ?? 0)
      virtualizer.scrollToOffset(Math.max(0, offset - MINI_BAR_HEIGHT))
    },
    [fileHeaderIndexes, virtualizer],
  )

  const handleJumpToTop = useCallback(() => {
    virtualizer.scrollToOffset(0)
  }, [virtualizer])

  const handleJumpToFile = useCallback(
    (fileIndex: number) => {
      const file = commitFiles[fileIndex]
      if (!file) return
      if (!expanded.has(file.path)) {
        const next = new Set(expanded)
        next.add(file.path)
        setExpandedOverride({ hash: commit.hash, files: commitFiles, paths: next })
      }
      scrollToFileStart(fileIndex)
    },
    [commit.hash, commitFiles, expanded, scrollToFileStart],
  )

  const toggleFile = useCallback(
    (fileIndex: number) => {
      const file = commitFiles[fileIndex]
      if (!file) return
      const isExpanded = expanded.has(file.path)
      const next = new Set(expanded)
      if (isExpanded) {
        next.delete(file.path)
      } else {
        next.add(file.path)
      }
      setExpandedOverride({ hash: commit.hash, files: commitFiles, paths: next })

      // 若用户是在吸顶状态折叠已滚过头部的文件，把滚动位置拉回该文件头，避免直接跳进下一文件
      if (isExpanded && scrollRef.current) {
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
    const canCompareImages = showImageControls && !svgShowSource && file.status === 'M'
    const hasStats = file.additions !== null || file.deletions !== null
    const collapseLabel = !isExpanded ? formatCollapseLabel(file, collapseReason) : null

    return (
      <div
        className={cn(
          'flex h-full items-center justify-between gap-2 border-x border-t border-[var(--border)] bg-[var(--surface)] px-3',
          !pinned && isLastInFile
            ? 'rounded-[var(--radius-subpanel)] border-b'
            : 'rounded-t-[var(--radius-subpanel)] border-b border-b-[var(--border-subtle)]',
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

          <span className="type-meta-mono flex min-w-0 items-baseline truncate">
            {file.origPath && file.origPath !== file.path ? (
              <span className="truncate text-[var(--text-primary)]">{fullPath}</span>
            ) : (
              <>
                {dirPath && (
                  <span className="truncate text-[var(--text-tertiary)]">{dirPath}/</span>
                )}
                <span className="shrink-0 font-semibold text-[var(--text-primary)]">
                  {fileName}
                </span>
              </>
            )}
          </span>

          {hasStats && (
            <span className="type-meta-mono flex shrink-0 items-center gap-1.5 tabular-nums">
              <span className="text-[var(--success)]">+{file.additions ?? 0}</span>
              <span className="text-[var(--danger)]">-{file.deletions ?? 0}</span>
            </span>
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
              ariaLabel={t('workspace.image.svgAria')}
              value={svgShowSource ? 'source' : 'preview'}
              onChange={(next) => toggleSvgSource(file.path, next === 'source')}
              options={[
                { value: 'preview', label: t('workspace.image.preview') },
                { value: 'source', label: t('workspace.image.source') },
              ]}
            />
          )}
          {canCompareImages && !svgShowSource && (
            <SegmentedControl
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

    return (
      <article className="w-full px-4 pb-5 pt-5 sm:px-5">
        <div className="mb-2.5 flex flex-wrap items-center gap-1.5">
          {commit.refs.map((refItem) => {
            const matchedBranch = findBranchForRef(refItem)
            return (
              <span
                key={`header-${refItem.kind}:${refItem.name}`}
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
              className="focus-ring type-meta-mono inline-flex h-5 items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--border)] bg-[var(--surface-raised)] px-2 text-[var(--text-tertiary)] transition-[color,background-color,border-color] duration-150 hover:border-[var(--border-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <span>{commit.shortHash}</span>
              <Copy className="h-3 w-3" strokeWidth={1.65} />
            </button>
          </Tooltip>
        </div>

        <h2 className="type-dialog-title text-[var(--text-primary)]">{commit.subject}</h2>

        <div className="type-meta mt-2.5 flex flex-wrap items-center gap-2 text-[var(--text-tertiary)]">
          <span
            aria-hidden="true"
            className="type-badge inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] font-semibold text-[var(--on-accent)]"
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

        {commit.body && (
          <p className="type-body mt-4 max-w-[96ch] whitespace-pre-wrap text-[var(--text-secondary)]">
            {commit.body}
          </p>
        )}

        <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-4">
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
                  widthClass="w-16 hidden sm:flex"
                />
              )}

              <Button
                variant="ghost"
                size="sm"
                className="type-meta h-7 px-2"
                onClick={toggleExpandAll}
              >
                {allExpanded ? t('review.collapseAll') : t('review.expandAll')}
              </Button>

              <SegmentedControl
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
            className="h-7 px-2.5 type-meta"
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
        <div className="pointer-events-none absolute inset-x-0 top-0 z-20">
          {/* 迷你提交条 */}
          <div
            aria-hidden={!overlay.showMiniBar}
            className={cn(
              'flex h-11 items-center gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg)]/90 px-4 backdrop-blur-md transition-opacity duration-150 sm:px-5',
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
                  variant="ghost"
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

          {/* 吸顶文件头（随滚动位置无缝顶推） */}
          {overlay.pinnedFileIndex !== null && pinnedFile && (
            <div className="h-11 overflow-hidden">
              <div
                ref={pinnedHeaderRef}
                className="pointer-events-auto h-11 w-full bg-[var(--bg)] px-4 sm:px-5"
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

        {/* 单一虚拟滚动容器 */}
        <div
          ref={scrollRef}
          onScroll={syncOverlayFromScroll}
          className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain"
        >
          <div className="relative w-full" style={{ height: `${virtualizer.getTotalSize()}px` }}>
            {virtualItems.map((vItem) => {
              const row = rows[vItem.index]
              if (!row) return null

              if (row.type === 'commit-header') {
                return (
                  <div
                    key={row.key}
                    ref={virtualizer.measureElement}
                    data-index={vItem.index}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      transform: `translateY(${vItem.start}px)`,
                    }}
                  >
                    {renderCommitHeader()}
                  </div>
                )
              }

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
                      transform: `translateY(${vItem.start}px)`,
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
                      transform: `translateY(${vItem.start}px)`,
                    }}
                    className="flex items-center justify-center px-5 text-center sm:px-7"
                  >
                    <span className="type-meta text-[var(--text-quaternary)]">
                      — {t('review.end')} —
                    </span>
                  </div>
                )
              }

              const file = commitFiles[row.fileIndex]
              if (!file) return null
              const cardWrapClass = 'h-full w-full px-4 sm:px-5'

              if (row.type === 'file-header') {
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
                    <div className={cardWrapClass}>
                      {renderFileHeader(
                        row.fileIndex,
                        row.expanded,
                        row.collapseReason,
                        row.isLastInFile,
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
                      transform: `translateY(${vItem.start}px)`,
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
                      transform: `translateY(${vItem.start}px)`,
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
                      transform: `translateY(${vItem.start}px)`,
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
              const initialScrollLeft = fileScrollLeftRef.current.get(scrollKey) ?? 0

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
                  <div className={cardWrapClass}>
                    <div className={bodyCardClass}>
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
                          onCodeScroll={handleCodeScroll}
                        />
                      )}
                    </div>
                  </div>
                </div>
              )
            })}
          </div>

          {commitFiles.length === 0 && (
            <div className="w-full px-4 py-8 text-center sm:px-5">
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
