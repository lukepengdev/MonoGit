import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FolderOpen,
} from 'lucide-react'
import { Button, CapsuleBadge, Tooltip } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import type { CommitFileChange, CommitSummary } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { formatCommitDate } from './commit-graph'
import { CommitSignatureBadge } from './CommitSignatureBadge'
import {
  autoCollapseReason,
  buildReviewRows,
  computeDefaultExpandedPaths,
  formatCommitFileDisplay,
  isBinaryCommitFile,
  parseCommitBodyBlocks,
  type CollapseReason,
} from './commit-review-helpers'
import { resolveCommitContextSource } from './diff-context-expand'
import { DiffFileMetaBadges } from './DiffDisplayOptions'
import type { DiffSearchRow } from './diff-search'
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
import { formatFileByteSize } from './file-history-helpers'
import {
  imageFormatLabel,
  isImagePath,
  isVectorImage,
  resolveCommitImageSources,
} from './image-helpers'
import { ImageCompareCanvas, useImageCompareMode } from './ImageCompareCanvas'
import { ChangeRatioBar, SegmentedControl } from './ImagePreviewParts'
import { ReviewOutline } from './ReviewOutline'
import { detectLanguage } from './syntax'
import { useAllFilesReviewOverlay } from './useAllFilesReviewOverlay'
import { useCommitFileDiffs } from './useCommitFileDiffs'
import { useDiffContextExpand, useDiffFindController } from './useDiffEnhancements'

const FILE_HEADER_HEIGHT = 44
const HUNK_HEADER_HEIGHT = 32
const CONTEXT_EXPAND_HEIGHT = 28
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
  onCopyEmail?: (email: string) => void
}

/**
 * 专职审阅「全部文件」连续文档流画布：
 * - 紧凑提交摘要卡 + `scrollMargin` 虚拟滚动文件 Diff 卡片，全宽自适应
 * - 当前文件头吸顶对齐卡片边框并在文件末尾平滑顶推，支持聚焦单文件切换
 * - 右侧 28px 迷你大纲细条随滚动高亮当前文件，悬停或聚焦展开跳转浮层
 * - 按视口内可见且已展开文件懒加载 Diff，保持锚点稳定不跳动
 */
export function CommitReviewPane({
  repoPath,
  commit,
  commitFiles,
  loadingCommitFiles,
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
  onCopyEmail,
}: CommitReviewPaneProps) {
  const { locale, t } = useI18n()

  const handledJumpSeqRef = useRef<number>(0)
  const [copiedEmail, setCopiedEmail] = useState(false)
  const copiedEmailTimerRef = useRef<number | null>(null)

  useEffect(() => {
    setCopiedEmail(false)
    if (copiedEmailTimerRef.current !== null) {
      window.clearTimeout(copiedEmailTimerRef.current)
      copiedEmailTimerRef.current = null
    }
  }, [commit.hash])

  useEffect(
    () => () => {
      if (copiedEmailTimerRef.current !== null) {
        window.clearTimeout(copiedEmailTimerRef.current)
        copiedEmailTimerRef.current = null
      }
    },
    [],
  )

  const { diffs, ensureLoaded, retryFile } = useCommitFileDiffs(
    repoPath,
    commit.hash,
    ignoreWhitespace,
  )
  const expandResetKey = `${repoPath}\0${commit.hash}\0${ignoreWhitespace ? '1' : '0'}`
  const { entries: expandedByFile, expandGap } = useDiffContextExpand(expandResetKey, repoPath)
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
        canExpandContext: commit.parents.length > 0,
        expandedByFile,
      }),
    [
      commit.hash,
      commit.parents.length,
      commitFiles,
      expanded,
      svgSourcePaths,
      diffs,
      diffMode,
      expandedByFile,
    ],
  )

  const allExpanded =
    commitFiles.length > 0 && commitFiles.every((file) => expanded.has(file.path))

  const fileLanguages = useMemo(
    () => commitFiles.map((file) => detectLanguage(file.path)),
    [commitFiles],
  )

  const getCommitFileIdentity = useCallback(
    (_file: CommitFileChange, index: number) => index,
    [],
  )

  const {
    lineHeight,
    paneRootRef,
    scrollRef,
    headerRef,
    pinnedHeaderRef,
    headerHeight,
    scrollbarWidth,
    virtualizer,
    virtualItems,
    totalListSize,
    activeFileIndex,
    pinnedFileIndex,
    handleScroll,
    handleJumpToTop,
    handleJumpToFile,
    collapseScrollGuard,
    suppressNextAnchor,
    clearLockedActive,
  } = useAllFilesReviewOverlay<CommitFileChange, (typeof rows)[number], number>({
    sessionKey: commit.hash,
    diffMode,
    wordWrap,
    isVisible,
    files: commitFiles,
    getFileIdentity: getCommitFileIdentity,
    isFileExpanded: (file) => expanded.has(file.path),
    onExpandFile: (file) => {
      const next = new Set(expanded)
      next.add(file.path)
      setExpandedOverride({ hash: commit.hash, files: commitFiles, paths: next })
    },
    rows,
    fileHeaderIndexes,
    fileEndIndexes,
    estimateRowSize: (index, rowLineHeight) => {
      const row = rows[index]
      if (!row) return rowLineHeight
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
          return rowLineHeight
      }
    },
    headerMeasureKey: commit,
    fileHeaderHeight: FILE_HEADER_HEIGHT,
    defaultSummaryHeaderHeight: 160,
  })

  const { getInitialScrollLeft, handleCodeScroll, handleCodeWheel } = useSyncedCodeScroll(
    scrollRef,
    commit.hash,
  )

  const allFind = useDiffFindController({
    diffMode,
    unifiedRows: diffMode === 'unified' ? (rows as readonly DiffSearchRow[]) : [],
    splitRows: diffMode === 'split' ? (rows as readonly DiffSearchRow[]) : [],
    resetKey: expandResetKey,
    enabled: isVisible && rows.length > 0,
    scrollToRow: (rowIndex) => {
      clearLockedActive()
      virtualizer.scrollToIndex(rowIndex, { align: 'center' })
    },
  })

  const handledFindSeqRef = useRef(0)
  useEffect(() => {
    if (!findRequest || findRequest.seq === handledFindSeqRef.current) return
    handledFindSeqRef.current = findRequest.seq
    allFind.openFind()
  }, [allFind, findRequest])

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

  useEffect(() => {
    onActiveFileChange?.(activeFileIndex)
  }, [activeFileIndex, onActiveFileChange])

  useEffect(() => {
    if (!jumpFileRequest || handledJumpSeqRef.current === jumpFileRequest.seq) {
      return
    }
    handledJumpSeqRef.current = jumpFileRequest.seq
    handleJumpToFile(jumpFileRequest.fileIndex)
  }, [handleJumpToFile, jumpFileRequest])

  const toggleFile = useCallback(
    (fileIndex: number) => {
      const file = commitFiles[fileIndex]
      if (!file) return
      suppressNextAnchor()
      const isExpanded = expanded.has(file.path)
      const next = new Set(expanded)
      if (isExpanded) {
        next.delete(file.path)
      } else {
        next.add(file.path)
      }
      setExpandedOverride({ hash: commit.hash, files: commitFiles, paths: next })

      // 若在吸顶状态折叠已滚过头部的文件，将滚动位置拉回该文件头，避免直接跳入下一文件
      if (isExpanded) {
        collapseScrollGuard(fileIndex)
      }
    },
    [collapseScrollGuard, commit.hash, commitFiles, expanded, suppressNextAnchor],
  )

  const toggleExpandAll = useCallback(() => {
    suppressNextAnchor()
    const next = allExpanded
      ? new Set<string>()
      : new Set(commitFiles.map((file) => file.path))
    setExpandedOverride({ hash: commit.hash, files: commitFiles, paths: next })
  }, [allExpanded, commit.hash, commitFiles, suppressNextAnchor])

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
    const hasStats = file.additions !== null || file.deletions !== null
    const fileDiffState = diffs.get(file.path)
    const readyFileDiff =
      fileDiffState?.status === 'ready' &&
      !fileDiffState.diff.isBinary &&
      !fileDiffState.diff.tooLarge
        ? fileDiffState.diff
        : null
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

          {hasStats ? (
            <span className="type-meta-mono flex shrink-0 items-center gap-1.5 tabular-nums">
              <span className="text-[var(--success)]">+{file.additions ?? 0}</span>
              <span className="text-[var(--danger)]">−{file.deletions ?? 0}</span>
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
              widthClass="w-10 hidden lg:flex"
            />
          )}

          {collapseLabel && (
            <CapsuleBadge variant="muted" className="shrink-0">
              {collapseLabel}
            </CapsuleBadge>
          )}
          <DiffFileMetaBadges diff={readyFileDiff} />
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
              onClick={() => onFocusSingleFile(fileIndex)}
            >
              {t('review.focusSingleFile')}
            </Button>
          )}
        </div>
      </div>
    )
  }

  const renderCommitHeader = () => (
    <div className="w-full px-4 pb-4 pt-5 sm:px-6">
      <article className="flex flex-wrap items-start justify-between gap-4 rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)] p-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="type-panel-title break-words text-[var(--text-primary)]">
              {commit.subject}
            </h2>
            <CommitSignatureBadge
              signatureStatus={commit.signatureStatus}
              signatureSigner={commit.signatureSigner}
              signatureKey={commit.signatureKey}
            />
          </div>
          {bodyBlocks.length > 0 && (
            <div className="mt-1.5 space-y-1">
              {bodyBlocks.map((block, index) =>
                block.type === 'list' ? (
                  <ul
                    key={index}
                    className="type-compact list-disc space-y-0.5 pl-5 text-[var(--text-secondary)]"
                  >
                    {block.items.map((item, itemIdx) => (
                      <li key={itemIdx}>{item}</li>
                    ))}
                  </ul>
                ) : (
                  <p
                    key={index}
                    className="type-compact whitespace-pre-wrap text-[var(--text-secondary)]"
                  >
                    {block.text}
                  </p>
                ),
              )}
            </div>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <span className="type-meta flex flex-wrap items-center gap-1.5 tabular-nums text-[var(--text-tertiary)]">
            <span className="font-medium text-[var(--text-secondary)]">{commit.authorName}</span>
            {commit.authorEmail &&
              (onCopyEmail ? (
                <Tooltip content={t('workspace.history.copyEmail')} side="bottom">
                  <button
                    type="button"
                    aria-label={t('workspace.history.copyEmail')}
                    onClick={() => {
                      onCopyEmail(commit.authorEmail)
                      setCopiedEmail(true)
                      if (copiedEmailTimerRef.current !== null) {
                        window.clearTimeout(copiedEmailTimerRef.current)
                      }
                      copiedEmailTimerRef.current = window.setTimeout(() => {
                        copiedEmailTimerRef.current = null
                        setCopiedEmail(false)
                      }, 1400)
                    }}
                    className="focus-ring inline-flex items-center gap-1 rounded-[var(--radius-xs)] px-1 py-0.5 font-mono text-[var(--text-quaternary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <span>&lt;{commit.authorEmail}&gt;</span>
                    {copiedEmail && (
                      <Check
                        className="h-3 w-3 shrink-0 text-[var(--success)]"
                        strokeWidth={1.75}
                      />
                    )}
                  </button>
                </Tooltip>
              ) : (
                <span className="font-mono text-[var(--text-quaternary)]">
                  &lt;{commit.authorEmail}&gt;
                </span>
              ))}
            <span aria-hidden="true">·</span>
            <span>{formatCommitDate(commit.authoredAt, locale)}</span>
          </span>
          {commitFiles.length > 0 && (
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
            ? t('review.tooLarge', { size: formatFileByteSize(byteSize ?? 0) })
            : t('review.empty')

    return (
      <div className="flex h-full items-center px-4">
        <span className="type-compact text-[var(--text-tertiary)]">{message}</span>
      </div>
    )
  }

  const pinnedFile =
    pinnedFileIndex !== null ? commitFiles[pinnedFileIndex] : null
  const pinnedCollapseReason = pinnedFile
    ? autoCollapseReason(pinnedFile, commitFiles.length)
    : null

  return (
    <div ref={paneRootRef} className="flex min-h-0 min-w-0 flex-1 bg-[var(--bg)]">
      {/* 主审阅滚动区 + 吸顶文件头覆盖层 */}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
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
          {/* 吸顶文件头（对齐卡片宽度，随滚动位置无缝顶推） */}
          {pinnedFileIndex !== null && pinnedFile && (
            <div className="h-11 overflow-hidden">
              <div
                ref={pinnedHeaderRef}
                className="pointer-events-auto h-11 w-full px-4 sm:px-6"
              >
                {renderFileHeader(
                  pinnedFileIndex,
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
                      className="flex items-center justify-center px-4 text-center sm:px-6"
                    >
                      <span className="type-meta text-[var(--text-quaternary)]">
                        — {t('review.end')} —
                      </span>
                    </div>
                  )
                }

                const file = commitFiles[row.fileIndex]
                if (!file) return null
                const cardWrapClass = 'h-full w-full px-4 sm:px-6'

                if (row.type === 'file-header') {
                  const isPinnedRow = pinnedFileIndex === row.fileIndex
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

                if (row.type === 'image-preview') {
                  const sources = resolveCommitImageSources(file, commit.hash)
                  const canCompare = Boolean(
                    sources && file.status !== 'A' && file.status !== 'D',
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
                  const fileDiffState = diffs.get(file.path)
                  const readyFileDiff =
                    fileDiffState?.status === 'ready' ? fileDiffState.diff : null
                  const contextSource = readyFileDiff
                    ? resolveCommitContextSource(
                        commit.hash,
                        commit.parents.length,
                        file,
                        readyFileDiff,
                      )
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
                                fileKey: file.path,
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
                  ? getInitialScrollLeft(`${scrollKey}:L`)
                  : getInitialScrollLeft(scrollKey)
                const initialScrollLeftRight = isSplit
                  ? getInitialScrollLeft(`${scrollKey}:R`)
                  : 0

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
                    </div>
                  </div>
                )
              })}
            </div>
          ) : (
            <div className="w-full px-4 py-8 text-center sm:px-6">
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
      {!hideOutline && (
        <ReviewOutline
          files={commitFiles}
          activeFileIndex={activeFileIndex}
          onJumpToTop={handleJumpToTop}
          onJumpToFile={handleJumpToFile}
        />
      )}
    </div>
  )
}
