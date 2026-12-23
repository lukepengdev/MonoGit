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
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FolderOpen,
} from 'lucide-react'
import { Button, CapsuleBadge, Tooltip, hasOpenDialog } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { useShortcuts } from '@/lib/shortcuts'
import type { CompareSummary } from '@/lib/tauri'
import { codeRowHeight, useTheme } from '@/lib/theme'
import { cn } from '@/lib/utils'
import {
  activeFileIndexAt,
  autoCollapseReason,
  buildReviewRows,
  computeDefaultExpandedPaths,
  formatCommitFileDisplay,
  isBinaryCommitFile,
  resolveReviewFileStep,
  type CollapseReason,
} from './commit-review-helpers'
import { buildCompareSessionKey } from './compare-helpers'
import { resolveCompareContextSource } from './diff-context-expand'
import { DiffFileMetaBadges } from './DiffDisplayOptions'
import { DiffFindBar } from './DiffFindBar'
import {
  ContextExpandRow,
  HunkHeaderText,
  SplitLineRow,
  STATUS_BADGE_CLASSES,
  UnifiedLineRow,
  useSyncedCodeScroll,
} from './diff-rows'
import type { DiffViewMode } from './DiffViewerPane'
import {
  imageFormatLabel,
  isImagePath,
  isVectorImage,
  resolveCompareImageSources,
} from './image-helpers'
import { ImageCompareCanvas, useImageCompareMode } from './ImageCompareCanvas'
import { SegmentedControl } from './ImagePreviewParts'
import { ReviewOutline } from './ReviewOutline'
import { detectLanguage } from './syntax'
import { useCompareFileDiffs } from './useCompareFileDiffs'
import { useDiffContextExpand, useDiffFindController } from './useDiffEnhancements'

const FILE_HEADER_HEIGHT = 44
const HUNK_HEADER_HEIGHT = 32
const CONTEXT_EXPAND_HEIGHT = 28
const NOTICE_HEIGHT = 44
const IMAGE_PREVIEW_HEIGHT = 360
const FILE_GAP_HEIGHT = 20
const END_ROW_HEIGHT = 64
const EMPTY_STRING_SET: ReadonlySet<string> = new Set()

export interface CompareReviewPaneProps {
  repoPath: string
  summary: CompareSummary
  diffMode: DiffViewMode
  ignoreWhitespace?: boolean
  wordWrap?: boolean
  findRequest?: { seq: number } | null
  isVisible?: boolean
  hideOutline?: boolean
  jumpFileRequest?: { fileIndex: number; seq: number } | null
  onActiveFileChange?: (fileIndex: number) => void
  onFocusSingleFile?: (fileIndex: number) => void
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

/**
 * 区间对比「全部文件连续审阅」虚拟化文档流（参考 CommitReviewPane，独立隔离会话缓存）。
 */
export function CompareReviewPane({
  repoPath,
  summary,
  diffMode,
  ignoreWhitespace = false,
  wordWrap = false,
  findRequest = null,
  isVisible = true,
  hideOutline = false,
  jumpFileRequest = null,
  onActiveFileChange,
  onFocusSingleFile,
  onCopyPath,
  onRevealPath,
}: CompareReviewPaneProps) {
  const { t } = useI18n()
  const { codeFontSize } = useTheme()
  const shortcuts = useShortcuts()
  const lineHeight = codeRowHeight(codeFontSize)
  const scrollRef = useRef<HTMLDivElement>(null)
  const [imageMode, setImageMode] = useImageCompareMode()
  const [svgSourcePaths, setSvgSourcePaths] = useState<Set<string>>(() => new Set())
  const [copiedPath, setCopiedPath] = useState<string | null>(null)
  const copiedTimerRef = useRef<number | null>(null)

  const sessionKey = buildCompareSessionKey(
    repoPath,
    summary.baseRef,
    summary.headRef,
    summary.mode,
    ignoreWhitespace,
  )
  const baseObjectRef = summary.mergeBaseHash ?? summary.baseRef

  const origPathByPath = useMemo(() => {
    const map = new Map<string, string | null>()
    for (const file of summary.files) {
      map.set(file.path, file.origPath)
    }
    return map
  }, [summary.files])

  const [expanded, setExpanded] = useState<Set<string>>(() =>
    computeDefaultExpandedPaths(summary.files),
  )

  useEffect(() => {
    setExpanded(computeDefaultExpandedPaths(summary.files))
    setSvgSourcePaths(new Set())
  }, [sessionKey, summary.files])

  const activeSvgSourcePaths = svgSourcePaths.size > 0 ? svgSourcePaths : EMPTY_STRING_SET

  const { diffs, ensureLoaded, retryFile } = useCompareFileDiffs(
    repoPath,
    summary.baseRef,
    summary.headRef,
    summary.mode,
    ignoreWhitespace,
    origPathByPath,
  )

  const expandResetKey = sessionKey
  const { entries: expandedEntries, expandGap } = useDiffContextExpand(
    expandResetKey,
    repoPath,
  )

  const { rows, fileHeaderIndexes, fileEndIndexes } = useMemo(
    () =>
      buildReviewRows({
        commitHash: sessionKey,
        files: summary.files,
        expanded,
        svgSourcePaths: activeSvgSourcePaths,
        diffs,
        mode: diffMode,
        canExpandContext: Boolean(baseObjectRef),
        expandedByFile: expandedEntries,
      }),
    [
      activeSvgSourcePaths,
      baseObjectRef,
      diffMode,
      diffs,
      expanded,
      expandedEntries,
      sessionKey,
      summary.files,
    ],
  )

  const anchorRef = useRef<{ filePath: string; ratio: number } | null>(null)
  const suppressAnchorRef = useRef(false)
  const lockedActiveRef = useRef<{ fileIndex: number; scrollTop: number } | null>(null)

  const captureAnchor = useCallback(
    (fallbackIndex?: number) => {
      const scroller = scrollRef.current
      if (!scroller) return
      const offset = scroller.scrollTop
      const targetIdx =
        fallbackIndex !== undefined
          ? fallbackIndex
          : Math.max(
              0,
              activeFileIndexAt(fileHeaderIndexes, Math.floor((offset + 48) / lineHeight)),
            )
      const headerRowIdx = fileHeaderIndexes[targetIdx]
      const targetFile = summary.files[targetIdx]
      if (headerRowIdx === undefined || !targetFile) return
      const rowOffset = headerRowIdx * lineHeight
      anchorRef.current = {
        filePath: targetFile.path,
        ratio: Math.max(0, offset - rowOffset),
      }
    },
    [fileHeaderIndexes, lineHeight, summary.files],
  )

  const handleToggleFile = useCallback(
    (fileIndex: number) => {
      const file = summary.files[fileIndex]
      if (!file) return
      captureAnchor(fileIndex)
      setExpanded((prev) => {
        const next = new Set(prev)
        if (next.has(file.path)) {
          next.delete(file.path)
        } else {
          next.add(file.path)
        }
        return next
      })
    },
    [captureAnchor, summary.files],
  )

  const handleToggleSvgSource = useCallback((path: string) => {
    setSvgSourcePaths((prev) => {
      const next = new Set(prev)
      if (next.has(path)) {
        next.delete(path)
      } else {
        next.add(path)
      }
      return next
    })
  }, [])

  const { getInitialScrollLeft, handleCodeScroll, handleCodeWheel } = useSyncedCodeScroll(
    scrollRef,
    `compare-review:${sessionKey}:${diffMode}`,
  )

  const virtualizer = useVirtualizer({
    count: rows.length,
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

  useEffect(() => {
    if (!isVisible || !allFind.open) return
    const handleEscCapture = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      allFind.closeFind()
    }
    window.addEventListener('keydown', handleEscCapture, true)
    return () => window.removeEventListener('keydown', handleEscCapture, true)
  }, [allFind, isVisible])

  const virtualItems = virtualizer.getVirtualItems()
  const totalListSize = virtualizer.getTotalSize()

  useLayoutEffect(() => {
    virtualizer.measure()
    virtualizer.getTotalSize()
  }, [virtualizer, codeFontSize, diffMode, wordWrap, rows.length])

  useLayoutEffect(() => {
    lockedActiveRef.current = null
    suppressAnchorRef.current = false
    anchorRef.current = null
    const scroller = scrollRef.current
    if (scroller) {
      scroller.scrollTop = 0
    }
  }, [sessionKey])

  useLayoutEffect(() => {
    if (suppressAnchorRef.current) {
      suppressAnchorRef.current = false
      anchorRef.current = null
      return
    }
    const anchor = anchorRef.current
    const scroller = scrollRef.current
    if (!anchor || !scroller) return
    anchorRef.current = null
    const fileIndex = summary.files.findIndex((f) => f.path === anchor.filePath)
    const rowIdx = fileIndex >= 0 ? fileHeaderIndexes[fileIndex] : undefined
    if (rowIdx === undefined) return
    const targetTop = virtualizer.getOffsetForIndex(rowIdx, 'start')?.[0]
    if (targetTop !== undefined) {
      scroller.scrollTop = Math.max(0, targetTop + anchor.ratio)
    }
  }, [fileHeaderIndexes, rows.length, summary.files, virtualizer])

  // 当按需折叠触发重算时，预先载入视口附近的文本变更文件
  useEffect(() => {
    if (summary.files.length === 0) return
    const toEnsure = new Set<string>()
    for (const item of virtualItems) {
      const row = rows[item.index]
      if (!row || !('fileIndex' in row)) continue
      const file = summary.files[row.fileIndex]
      if (!file || !expanded.has(file.path) || isImagePath(file.path)) continue
      if (isVectorImage(file.path) && !activeSvgSourcePaths.has(file.path)) continue
      toEnsure.add(file.path)
    }
    if (toEnsure.size > 0) {
      ensureLoaded([...toEnsure])
    }
  }, [activeSvgSourcePaths, ensureLoaded, expanded, rows, summary.files, virtualItems])

  const rowOffset = useCallback(
    (rowIdx: number) => virtualizer.getOffsetForIndex(rowIdx, 'start')?.[0] ?? 0,
    [virtualizer],
  )

  const [scrollTop, setScrollTop] = useState(0)
  const [scrollbarWidth, setScrollbarWidth] = useState(0)

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const syncWidth = () => {
      const w = Math.max(0, el.offsetWidth - el.clientWidth)
      setScrollbarWidth((prev) => (prev === w ? prev : w))
    }
    syncWidth()
    const observer = new ResizeObserver(syncWidth)
    observer.observe(el)
    return () => observer.disconnect()
  }, [rows.length])

  const computeOverlay = useCallback(
    (top: number) => {
      if (fileHeaderIndexes.length === 0) {
        return { activeFileIndex: 0, sticky: false, pushOffset: 0 }
      }
      const locked = lockedActiveRef.current
      if (locked && Math.abs(top - locked.scrollTop) < 6) {
        const headerOffset = rowOffset(fileHeaderIndexes[locked.fileIndex] ?? 0)
        return {
          activeFileIndex: locked.fileIndex,
          sticky: top >= headerOffset + 1,
          pushOffset: 0,
        }
      }
      if (locked && Math.abs(top - locked.scrollTop) >= 6) {
        lockedActiveRef.current = null
      }
      let activeIdx = 0
      for (let i = 0; i < fileHeaderIndexes.length; i += 1) {
        if (rowOffset(fileHeaderIndexes[i]) <= top + 8) {
          activeIdx = i
        } else {
          break
        }
      }
      const currentHeaderTop = rowOffset(fileHeaderIndexes[activeIdx] ?? 0)
      const nextHeaderIdx = fileHeaderIndexes[activeIdx + 1]
      const nextHeaderTop =
        nextHeaderIdx !== undefined ? rowOffset(nextHeaderIdx) : Number.POSITIVE_INFINITY
      const sticky = top > currentHeaderTop
      const deltaToNext = nextHeaderTop - top
      const pushOffset =
        sticky && deltaToNext < FILE_HEADER_HEIGHT
          ? Math.max(-FILE_HEADER_HEIGHT, deltaToNext - FILE_HEADER_HEIGHT)
          : 0
      return { activeFileIndex: activeIdx, sticky, pushOffset }
    },
    [fileHeaderIndexes, rowOffset],
  )

  const overlay = computeOverlay(scrollTop)

  const lastNotifiedActiveRef = useRef(-1)
  useEffect(() => {
    if (overlay.activeFileIndex !== lastNotifiedActiveRef.current) {
      lastNotifiedActiveRef.current = overlay.activeFileIndex
      onActiveFileChange?.(overlay.activeFileIndex)
    }
  }, [onActiveFileChange, overlay.activeFileIndex])

  const handleJumpToFile = useCallback(
    (fileIndex: number) => {
      const targetRow = fileHeaderIndexes[fileIndex]
      const file = summary.files[fileIndex]
      if (targetRow === undefined || !file) return
      if (!expanded.has(file.path)) {
        suppressAnchorRef.current = true
        setExpanded((prev) => {
          const next = new Set(prev)
          next.add(file.path)
          return next
        })
      }
      virtualizer.scrollToIndex(targetRow, { align: 'start' })
      window.requestAnimationFrame(() => {
        const scroller = scrollRef.current
        if (!scroller) return
        const exactTop = virtualizer.getOffsetForIndex(targetRow, 'start')?.[0]
        if (exactTop !== undefined) {
          scroller.scrollTop = exactTop
          lockedActiveRef.current = { fileIndex, scrollTop: exactTop }
          setScrollTop(exactTop)
        }
      })
    },
    [expanded, fileHeaderIndexes, summary.files, virtualizer],
  )

  const handledJumpSeqRef = useRef(0)
  useEffect(() => {
    if (!jumpFileRequest || jumpFileRequest.seq === handledJumpSeqRef.current) return
    handledJumpSeqRef.current = jumpFileRequest.seq
    handleJumpToFile(jumpFileRequest.fileIndex)
  }, [handleJumpToFile, jumpFileRequest])

  const handleJumpToTop = useCallback(() => {
    lockedActiveRef.current = null
    if (scrollRef.current) {
      scrollRef.current.scrollTo({ top: 0, behavior: 'auto' })
    }
  }, [])

  useEffect(() => {
    if (!isVisible) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || hasOpenDialog()) return
      if (isEditableTarget(event.target)) return
      const stepDelta: -1 | 1 | 0 = shortcuts.matches('reviewNextFile', event)
        ? 1
        : shortcuts.matches('reviewPrevFile', event)
          ? -1
          : 0
      if (stepDelta === 0) return
      event.preventDefault()
      const fileStarts = fileHeaderIndexes.map((idx) => rowOffset(idx))
      const step = resolveReviewFileStep({
        fileStarts,
        scrollTop: scrollRef.current?.scrollTop ?? 0,
        lockedFileIndex: lockedActiveRef.current?.fileIndex ?? null,
        delta: stepDelta,
      })
      if (!step) return
      if (step.kind === 'top') {
        handleJumpToTop()
      } else {
        handleJumpToFile(step.fileIndex)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [
    fileHeaderIndexes,
    handleJumpToFile,
    handleJumpToTop,
    isVisible,
    rowOffset,
    shortcuts,
  ])

  const handleCopyFilePath = useCallback(
    (path: string) => {
      onCopyPath(path)
      setCopiedPath(path)
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current)
      }
      copiedTimerRef.current = window.setTimeout(() => {
        copiedTimerRef.current = null
        setCopiedPath(null)
      }, 1500)
    },
    [onCopyPath],
  )

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current)
      }
    }
  }, [])

  const renderFileHeader = (
    fileIndex: number,
    isExpanded: boolean,
    collapseReason: CollapseReason,
    options?: { sticky?: boolean; showEndRadius?: boolean },
  ) => {
    const file = summary.files[fileIndex]
    if (!file) return null
    const display = formatCommitFileDisplay(file)
    const state = diffs.get(file.path)
    const loadedDiff = state?.status === 'ready' ? state.diff : null
    const badgeClass =
      STATUS_BADGE_CLASSES[file.status] ??
      'border-[var(--border)] bg-[var(--surface)] text-[var(--text-secondary)]'
    const isImage = isImagePath(file.path)
    const isSvg = isVectorImage(file.path)
    const svgViewValue: 'preview' | 'source' = activeSvgSourcePaths.has(file.path)
      ? 'source'
      : 'preview'
    const collapseHint =
      collapseReason === 'generated'
        ? t('review.collapsed.generated')
        : collapseReason === 'large'
          ? t('review.collapsed.large', {
              count: (file.additions ?? 0) + (file.deletions ?? 0),
            })
          : collapseReason === 'binary'
            ? t('review.collapsed.binary')
            : collapseReason === 'many-files'
              ? t('review.collapsed.manyFiles')
              : null

    return (
      <div
        className={cn(
          'flex h-full items-center justify-between gap-2 border border-[var(--border)] bg-[var(--surface-raised)] px-3',
          options?.sticky ? 'rounded-t-[var(--radius-card)]' : 'rounded-t-[var(--radius-card)]',
          options?.showEndRadius && 'rounded-b-[var(--radius-card)]',
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <button
            type="button"
            onClick={() => handleToggleFile(fileIndex)}
            aria-expanded={isExpanded}
            className="focus-ring inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            {isExpanded ? (
              <ChevronDown className="h-3.5 w-3.5" strokeWidth={1.75} />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" strokeWidth={1.75} />
            )}
          </button>

          <span
            className={cn(
              'type-badge inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[var(--radius-xs)] border font-mono',
              badgeClass,
            )}
          >
            {file.status}
          </span>

          <button
            type="button"
            onClick={() => onFocusSingleFile?.(fileIndex)}
            className="focus-ring min-w-0 truncate rounded-[var(--radius-xs)] px-1 py-0.5 text-left hover:bg-[var(--surface-hover)] cursor-pointer"
          >
            <span className="type-compact-medium text-[var(--text-primary)]">
              {display.fileName}
            </span>
            {display.dirPath && (
              <span className="type-meta-mono ml-2 text-[var(--text-tertiary)]">
                {display.dirPath}
              </span>
            )}
          </button>

          {file.origPath && (
            <span className="type-meta-mono hidden truncate text-[var(--text-quaternary)] xl:inline">
              ← {file.origPath}
            </span>
          )}

          {collapseHint && !isExpanded && (
            <CapsuleBadge variant="subtle">{collapseHint}</CapsuleBadge>
          )}

          <DiffFileMetaBadges diff={loadedDiff} />
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {isSvg && isExpanded && (
            <SegmentedControl
              value={svgViewValue}
              ariaLabel={t('workspace.image.svgAria')}
              options={[
                { value: 'preview', label: t('workspace.image.preview') },
                { value: 'source', label: t('workspace.image.source') },
              ]}
              onChange={(next) => {
                if ((next === 'source') !== activeSvgSourcePaths.has(file.path)) {
                  handleToggleSvgSource(file.path)
                }
              }}
            />
          )}

          {isImage ? (
            <CapsuleBadge variant="subtle" mono>
              {imageFormatLabel(file.path)}
            </CapsuleBadge>
          ) : isBinaryCommitFile(file) ? (
            <CapsuleBadge variant="subtle" mono>
              BIN
            </CapsuleBadge>
          ) : (
            <span className="type-meta-mono flex shrink-0 items-center gap-1.5 tabular-nums">
              <span className="text-[var(--success)]">+{file.additions ?? 0}</span>
              <span className="text-[var(--danger)]">−{file.deletions ?? 0}</span>
            </span>
          )}

          <Tooltip content={t('topbar.copyPath')} side="bottom">
            <button
              type="button"
              aria-label={t('topbar.copyPath')}
              onClick={() => handleCopyFilePath(file.path)}
              className="focus-ring inline-flex h-7 w-7 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              {copiedPath === file.path ? (
                <Check className="h-3.5 w-3.5 text-[var(--success)]" strokeWidth={1.75} />
              ) : (
                <Copy className="h-3.5 w-3.5" strokeWidth={1.65} />
              )}
            </button>
          </Tooltip>

          <Tooltip content={t('topbar.revealInFinder')} side="bottom">
            <button
              type="button"
              aria-label={t('topbar.revealInFinder')}
              onClick={() => onRevealPath(file.path)}
              className="focus-ring inline-flex h-7 w-7 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.65} />
            </button>
          </Tooltip>
        </div>
      </div>
    )
  }

  const stickyFile = summary.files[overlay.activeFileIndex]
  const stickyExpanded = stickyFile ? expanded.has(stickyFile.path) : false
  const stickyShowEndRadius =
    overlay.sticky &&
    (!stickyExpanded ||
      (fileEndIndexes[overlay.activeFileIndex] !== undefined &&
        fileEndIndexes[overlay.activeFileIndex] === fileHeaderIndexes[overlay.activeFileIndex]))

  return (
    <div className="relative flex min-h-0 flex-1 overflow-hidden">
      <div className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
        {allFind.open && (
          <div className="pointer-events-none absolute right-5 top-3 z-30 flex justify-end">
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

        {overlay.sticky && stickyFile && (
          <div
            style={{ right: `${scrollbarWidth}px` }}
            className="pointer-events-none absolute left-0 top-0 z-20 px-4"
          >
            <div
              style={{
                height: `${FILE_HEADER_HEIGHT}px`,
                transform: `translateY(${overlay.pushOffset}px)`,
              }}
              className="pointer-events-auto"
            >
              {renderFileHeader(
                overlay.activeFileIndex,
                stickyExpanded,
                autoCollapseReason(stickyFile, summary.files.length),
                { sticky: true, showEndRadius: stickyShowEndRadius },
              )}
            </div>
          </div>
        )}

        <div
          ref={scrollRef}
          onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
          className="h-full overflow-y-auto overscroll-contain px-4 pb-6 pt-3"
        >
          <div
            style={{
              height: `${totalListSize}px`,
              position: 'relative',
              width: '100%',
            }}
          >
            {virtualItems.map((vItem) => {
              const row = rows[vItem.index]
              if (!row) return null

              if (row.type === 'file-gap') {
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
                    className="flex items-center justify-center"
                  >
                    <span className="type-meta font-mono text-[var(--text-quaternary)]">
                      — {t('review.end')} —
                    </span>
                  </div>
                )
              }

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
                    {renderFileHeader(row.fileIndex, row.expanded, row.collapseReason, {
                      showEndRadius: row.isLastInFile,
                    })}
                  </div>
                )
              }

              const file = summary.files[row.fileIndex]
              if (!file) return null

              if (row.type === 'image-preview') {
                const sources = resolveCompareImageSources(
                  file,
                  baseObjectRef,
                  summary.headRef,
                )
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
                    className="overflow-hidden rounded-b-[var(--radius-card)] border-x border-b border-[var(--border)] bg-[var(--surface-raised)]"
                  >
                    {sources ? (
                      <div className="flex h-full flex-col p-2.5">
                        <div className="mb-2 flex items-center justify-end">
                          <SegmentedControl
                            value={imageMode}
                            ariaLabel={t('workspace.image.compareAria')}
                            options={[
                              { value: 'side', label: t('workspace.image.modeSide') },
                              { value: 'swipe', label: t('workspace.image.modeSwipe') },
                              { value: 'onion', label: t('workspace.image.modeOnion') },
                            ]}
                            onChange={setImageMode}
                          />
                        </div>
                        <div className="flex min-h-0 flex-1 overflow-hidden">
                          <ImageCompareCanvas
                            repoPath={repoPath}
                            filePath={file.path}
                            sources={sources}
                            mode={imageMode}
                          />
                        </div>
                      </div>
                    ) : null}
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
                    className={cn(
                      'flex items-center justify-between gap-3 border-x border-b border-[var(--border)] bg-[var(--surface-raised)] px-4',
                      row.isLastInFile && 'rounded-b-[var(--radius-card)]',
                    )}
                  >
                    <span className="type-compact text-[var(--text-tertiary)]">
                      {row.notice === 'loading'
                        ? t('review.loading')
                        : row.notice === 'binary'
                          ? t('review.binary')
                          : row.notice === 'too-large'
                            ? t('review.tooLarge', {
                                size: formatByteSize(row.byteSize ?? 0),
                              })
                            : row.notice === 'error'
                              ? row.errorMessage || t('review.loadFailed')
                              : t('review.empty')}
                    </span>
                    {row.notice === 'error' && (
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => retryFile(file.path)}
                      >
                        {t('review.retry')}
                      </Button>
                    )}
                  </div>
                )
              }

              if (row.type === 'hunk-header') {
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
                    className={cn(
                      'overflow-hidden border-x border-[var(--border)] bg-[var(--surface-raised)]',
                      row.isLastInFile && 'rounded-b-[var(--radius-card)] border-b',
                    )}
                  >
                    <HunkHeaderText header={row.header} borderTop={false} />
                  </div>
                )
              }

              if (row.type === 'context-expand') {
                const fileState = diffs.get(file.path)
                const readyDiff = fileState?.status === 'ready' ? fileState.diff : null
                const source = readyDiff
                  ? resolveCompareContextSource(baseObjectRef, file, readyDiff)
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
                    className={cn(
                      'overflow-hidden border-x border-[var(--border)] bg-[var(--surface-raised)]',
                      row.isLastInFile && 'rounded-b-[var(--radius-card)] border-b',
                    )}
                  >
                    <ContextExpandRow
                      gap={row.gap}
                      onExpand={(gap, dir) => {
                        if (!source) return
                        void expandGap({
                          fileKey: file.path,
                          source,
                          gap,
                          direction: dir,
                        })
                      }}
                    />
                  </div>
                )
              }

              const language = detectLanguage(file.path)
              const scrollKey = `compare-review:${sessionKey}:${file.path}:${diffMode}`
              const initialScrollLeft =
                row.type === 'line'
                  ? getInitialScrollLeft(scrollKey)
                  : getInitialScrollLeft(`${scrollKey}:L`)
              const initialScrollLeftRight =
                row.type === 'split-line' ? getInitialScrollLeft(`${scrollKey}:R`) : 0

              return (
                <div
                  key={row.key}
                  data-index={vItem.index}
                  ref={wordWrap ? virtualizer.measureElement : undefined}
                  onWheel={(event) => {
                    if (!wordWrap) {
                      handleCodeWheel(scrollKey, row.type === 'split-line', event)
                    }
                  }}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    height: wordWrap ? undefined : `${vItem.size}px`,
                    minHeight: wordWrap ? `${lineHeight}px` : undefined,
                    transform: `translateY(${vItem.start}px)`,
                  }}
                  className={cn(
                    'overflow-hidden border-x border-[var(--border)] bg-[var(--surface-raised)]',
                    row.isLastInFile && 'rounded-b-[var(--radius-card)] border-b',
                  )}
                >
                  {row.type === 'line' ? (
                    <UnifiedLineRow
                      row={row.row}
                      language={language}
                      wordWrap={wordWrap}
                      findHighlight={allFind.getUnifiedHighlight(vItem.index)}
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
                      scrollInsideCell={!wordWrap}
                      codeScrollKey={scrollKey}
                      initialScrollLeft={initialScrollLeft}
                      initialScrollLeftRight={initialScrollLeftRight}
                      onCodeScroll={handleCodeScroll}
                    />
                  )}
                </div>
              )
            })}
          </div>
        </div>
      </div>

      {!hideOutline && summary.files.length > 0 && (
        <ReviewOutline
          files={summary.files}
          activeFileIndex={overlay.activeFileIndex}
          topLabel={t('compare.outlineTop')}
          showCommitShortcut={false}
          onJumpToTop={handleJumpToTop}
          onJumpToFile={handleJumpToFile}
        />
      )}
    </div>
  )
}
