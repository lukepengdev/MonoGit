import { useEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { motion, useReducedMotion } from 'framer-motion'
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Copy,
  FolderOpen,
  GitMerge,
  PanelLeft,
  Search,
  WrapText,
} from 'lucide-react'
import { Button, EmptyState, Kbd, Tooltip, hasOpenDialog } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import { appendShortcutHint, useShortcuts } from '@/lib/shortcuts'
import {
  repoCommitDetail,
  type CommitFileChange,
  type CommitRef,
  type CommitSummary,
} from '@/lib/tauri'
import { codeRowHeight, useTheme } from '@/lib/theme'
import { cn } from '@/lib/utils'
import type { MergeRequestTarget } from './BranchDialogs'
import {
  formatCommitFileDisplay,
  isBinaryCommitFile,
  sumCommitStats,
} from './commit-review-helpers'
import { CommitRefPill } from './CommitRefPill'
import { CommitSignatureBadge } from './CommitSignatureBadge'
import { CommitReviewPane } from './CommitReviewPane'
import { resolveCommitContextSource } from './diff-context-expand'
import { DiffFileMetaBadges } from './DiffDisplayOptions'
import { DiffFindBar } from './DiffFindBar'
import { buildSplitRows, buildUnifiedRows } from './diff-helpers'
import {
  ContextExpandRow,
  HunkHeaderText,
  SplitLineRow,
  STATUS_BADGE_CLASSES,
  UnifiedLineRow,
  useSyncedCodeScroll,
} from './diff-rows'
import type { DiffViewMode } from './DiffViewerPane'
import { useDiffContextExpand, useDiffFindController } from './useDiffEnhancements'
import {
  imageFormatLabel,
  isImagePath,
  isVectorImage,
  resolveCommitImageSources,
} from './image-helpers'
import { ImageCompareCanvas, useImageCompareMode } from './ImageCompareCanvas'
import { SegmentedControl } from './ImagePreviewParts'
import { detectLanguage } from './syntax'
import { useCommitFileDiffs } from './useCommitFileDiffs'

export type CommitReviewDisplayMode = 'single' | 'all'

export interface CommitDedicatedReviewViewProps {
  repoPath: string
  commit: CommitSummary
  commits: readonly CommitSummary[]
  commitFiles: readonly CommitFileChange[]
  loadingCommitFiles: boolean
  diffMode: DiffViewMode
  ignoreWhitespace?: boolean
  wordWrap?: boolean
  mode: CommitReviewDisplayMode
  fileIndex: number
  isVisible: boolean
  onModeChange: (mode: CommitReviewDisplayMode) => void
  onFileIndexChange: (index: number) => void
  onDiffModeChange: (mode: DiffViewMode) => void
  onIgnoreWhitespaceChange?: (next: boolean) => void
  onWordWrapChange?: (next: boolean) => void
  onSelectCommit: (commit: CommitSummary) => void
  onClose: () => void
  onCopyPath: (path: string) => void
  onRevealPath: (path: string) => void
  onCopyEmail?: (email: string) => void
  currentBranchLabel?: string
  isDetached?: boolean
  isAlreadyAncestor?: boolean
  mutating?: boolean
  onRequestMergeCommit?: (target: MergeRequestTarget) => void
}

const REF_PRIORITY: Record<CommitRef['kind'], number> = {
  head: 0,
  local: 1,
  tag: 2,
  remote: 3,
}

const EMPTY_SVG_PATHS: ReadonlySet<string> = new Set()
const MAX_DETAIL_CACHE_ENTRIES = 200

function pickPrimaryRef(refs: readonly CommitRef[]): CommitRef | null {
  if (refs.length === 0) return null
  let best = refs[0]
  for (let i = 1; i < refs.length; i += 1) {
    if ((REF_PRIORITY[refs[i].kind] ?? 9) < (REF_PRIORITY[best.kind] ?? 9)) {
      best = refs[i]
    }
  }
  return best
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
 * 历史提交「专职 Diff 审阅模式」：
 * - 覆盖左侧栏与主内容顶栏，仅保留顶部 44px 仓库标签栏，释放全画幅宽度（尤其适合 Split 分栏）
 * - 支持「单文件 / 全部文件」「统一 / 分栏」、⌘B 显隐 256px 文件清单、⌥↑↓ 跳文件、J/K 切提交与 Esc 秒回时间轴
 */
export function CommitDedicatedReviewView({
  repoPath,
  commit,
  commits,
  commitFiles,
  loadingCommitFiles,
  diffMode,
  ignoreWhitespace: controlledIgnoreWhitespace,
  wordWrap: controlledWordWrap,
  mode,
  fileIndex,
  isVisible,
  onModeChange,
  onFileIndexChange,
  onDiffModeChange,
  onIgnoreWhitespaceChange,
  onWordWrapChange,
  onSelectCommit,
  onClose,
  onCopyPath,
  onRevealPath,
  onCopyEmail,
  currentBranchLabel = 'HEAD',
  isDetached = false,
  isAlreadyAncestor = false,
  mutating = false,
  onRequestMergeCommit,
}: CommitDedicatedReviewViewProps) {
  const { locale, t } = useI18n()
  const shortcuts = useShortcuts()
  const { codeFontSize } = useTheme()
  const reducedMotion = useReducedMotion()
  const lineHeight = codeRowHeight(codeFontSize)

  const detailCacheRef = useRef<Map<string, CommitSummary>>(new Map())
  const detailSeqRef = useRef(0)
  const [loadedDetail, setLoadedDetail] = useState<{
    key: string
    detail: CommitSummary
  } | null>(null)

  useEffect(() => {
    const cacheKey = `${repoPath}:${commit.hash}`
    if (commit.signatureStatus !== undefined) {
      return
    }
    const cached = detailCacheRef.current.get(cacheKey)
    if (cached) {
      detailCacheRef.current.delete(cacheKey)
      detailCacheRef.current.set(cacheKey, cached)
      setLoadedDetail({ key: cacheKey, detail: cached })
      return
    }
    const seq = ++detailSeqRef.current
    void repoCommitDetail(repoPath, commit.hash)
      .then((detail) => {
        if (!detail) return
        const cache = detailCacheRef.current
        cache.delete(cacheKey)
        cache.set(cacheKey, detail)
        while (cache.size > MAX_DETAIL_CACHE_ENTRIES) {
          const oldestKey = cache.keys().next().value
          if (oldestKey === undefined) break
          cache.delete(oldestKey)
        }
        if (detailSeqRef.current === seq) {
          setLoadedDetail({ key: cacheKey, detail })
        }
      })
      .catch(() => {
        // 签名查询失败不影响审阅正文渲染
      })
  }, [commit.hash, commit.signatureStatus, repoPath])

  const effectiveCommit = useMemo(() => {
    const cacheKey = `${repoPath}:${commit.hash}`
    if (loadedDetail?.key === cacheKey) {
      return { ...commit, ...loadedDetail.detail }
    }
    return commit
  }, [commit, loadedDetail, repoPath])

  const [drawerOpen, setDrawerOpen] = useState(true)
  const [localIgnoreWhitespace, setLocalIgnoreWhitespace] = useState(false)
  const [localWordWrap, setLocalWordWrap] = useState(false)
  const ignoreWhitespace = controlledIgnoreWhitespace ?? localIgnoreWhitespace
  const wordWrap = controlledWordWrap ?? localWordWrap
  const handleIgnoreWhitespaceChange = onIgnoreWhitespaceChange ?? setLocalIgnoreWhitespace
  const handleWordWrapChange = onWordWrapChange ?? setLocalWordWrap
  const [allFindRequest, setAllFindRequest] = useState<{ seq: number } | null>(null)
  const findReqSeqRef = useRef(0)
  const [compareMode, setCompareMode] = useImageCompareMode()
  const [svgSourceState, setSvgSourceState] = useState<{
    hash: string
    paths: Set<string>
  }>(() => ({ hash: commit.hash, paths: new Set() }))
  const [allModeActiveFileIndex, setAllModeActiveFileIndex] = useState(-1)
  const [jumpFileRequest, setJumpFileRequest] = useState<{
    fileIndex: number
    seq: number
  } | null>(null)
  const jumpSeqRef = useRef(0)

  const drawerScrollRef = useRef<HTMLDivElement>(null)
  const singleScrollRef = useRef<HTMLDivElement>(null)

  const safeSingleIndex =
    commitFiles.length > 0 ? Math.max(0, Math.min(commitFiles.length - 1, fileIndex)) : 0
  const railActiveIndex =
    mode === 'all'
      ? allModeActiveFileIndex >= 0
        ? Math.min(commitFiles.length - 1, allModeActiveFileIndex)
        : -1
      : safeSingleIndex

  const activeFile = commitFiles[safeSingleIndex] ?? null
  const primaryRef = useMemo(() => pickPrimaryRef(commit.refs), [commit.refs])
  const firstTagRef = useMemo(
    () => commit.refs.find((ref) => ref.kind === 'tag') ?? null,
    [commit.refs],
  )
  const totalStats = useMemo(() => sumCommitStats(commitFiles), [commitFiles])
  const commitPos = useMemo(
    () => commits.findIndex((item) => item.hash === commit.hash),
    [commit.hash, commits],
  )

  const svgSourcePaths =
    svgSourceState.hash === commit.hash ? svgSourceState.paths : EMPTY_SVG_PATHS
  const isImage = activeFile ? isImagePath(activeFile.path) : false
  const isSvg = activeFile ? isVectorImage(activeFile.path) : false
  const svgShowSource = Boolean(activeFile && isSvg && svgSourcePaths.has(activeFile.path))
  const showImage = Boolean(activeFile && isImage && !svgShowSource)
  const isBinary = Boolean(activeFile && isBinaryCommitFile(activeFile))
  const imageSources =
    showImage && activeFile ? resolveCommitImageSources(activeFile, commit.hash) : null
  const canCompareImages = Boolean(imageSources?.before && imageSources?.after)

  const { diffs, ensureLoaded, retryFile } = useCommitFileDiffs(
    repoPath,
    commit.hash,
    ignoreWhitespace,
  )

  useEffect(() => {
    setAllModeActiveFileIndex(-1)
    setJumpFileRequest(null)
    if (drawerScrollRef.current) {
      drawerScrollRef.current.scrollTop = 0
    }
  }, [commit.hash])

  useEffect(() => {
    if (mode !== 'single' || !activeFile) return
    if (isBinary || showImage) return
    if (!diffs.has(activeFile.path)) {
      ensureLoaded([activeFile.path])
    }
  }, [activeFile, diffs, ensureLoaded, isBinary, mode, showImage])

  const diffState = activeFile ? diffs.get(activeFile.path) : undefined
  const activeDiff =
    diffState?.status === 'ready' && !diffState.diff.isBinary && !diffState.diff.tooLarge
      ? diffState.diff
      : null

  const language = useMemo(
    () => (activeFile ? detectLanguage(activeFile.path) : null),
    [activeFile],
  )

  const singleContextSource = useMemo(
    () =>
      activeFile && activeDiff
        ? resolveCommitContextSource(commit.hash, commit.parents.length, activeFile, activeDiff)
        : null,
    [activeDiff, activeFile, commit.hash, commit.parents.length],
  )
  const expandResetKey = `${repoPath}\0${commit.hash}\0${ignoreWhitespace ? '1' : '0'}`
  const { entries: singleExpandedEntries, expandGap: expandSingleGap } = useDiffContextExpand(
    expandResetKey,
    repoPath,
  )
  const singleExpandedContext = activeFile
    ? (singleExpandedEntries.get(activeFile.path) ?? null)
    : null

  const unifiedRows = useMemo(
    () =>
      activeDiff && diffMode === 'unified'
        ? buildUnifiedRows(activeDiff, {
            supportsContextExpand: Boolean(singleContextSource),
            expandedContext: singleExpandedContext,
          })
        : [],
    [activeDiff, diffMode, singleContextSource, singleExpandedContext],
  )
  const splitRows = useMemo(
    () =>
      activeDiff && diffMode === 'split'
        ? buildSplitRows(activeDiff, {
            supportsContextExpand: Boolean(singleContextSource),
            expandedContext: singleExpandedContext,
          })
        : [],
    [activeDiff, diffMode, singleContextSource, singleExpandedContext],
  )
  const rowCount = diffMode === 'unified' ? unifiedRows.length : splitRows.length

  const singleVirtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => singleScrollRef.current,
    estimateSize: (index) => {
      const row = diffMode === 'unified' ? unifiedRows[index] : splitRows[index]
      if (!row) return lineHeight
      if (row.type === 'hunk-header') return 32
      if (row.type === 'context-expand') return 28
      return lineHeight
    },
    overscan: 20,
  })

  useEffect(() => {
    singleVirtualizer.measure()
  }, [singleVirtualizer, lineHeight, wordWrap, diffMode, activeFile?.path, rowCount])

  const canSearchSingleDiff = Boolean(
    mode === 'single' &&
      activeFile &&
      activeDiff &&
      !activeDiff.isBinary &&
      !activeDiff.tooLarge &&
      !showImage &&
      rowCount > 0,
  )
  const singleFind = useDiffFindController({
    diffMode,
    unifiedRows,
    splitRows,
    resetKey: `${expandResetKey}\0${activeFile?.path ?? ''}`,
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
  }, [activeFile?.path, commit.hash, diffMode, mode])

  const splitScrollKey = `dedicated:${commit.hash}:${activeFile?.path ?? ''}:${diffMode}`
  const { getInitialScrollLeft, handleCodeScroll, handleCodeWheel } = useSyncedCodeScroll(
    singleScrollRef,
    splitScrollKey,
  )

  const drawerVirtualizer = useVirtualizer({
    count: commitFiles.length,
    getScrollElement: () => drawerScrollRef.current,
    estimateSize: (idx) => {
      const item = commitFiles[idx]
      if (!item) return 34
      return formatCommitFileDisplay(item).dirPath ? 48 : 34
    },
    overscan: 12,
  })

  useEffect(() => {
    if (drawerOpen && commitFiles.length > 0 && railActiveIndex >= 0) {
      drawerVirtualizer.scrollToIndex(railActiveIndex, { align: 'auto' })
    }
  }, [commitFiles.length, drawerOpen, drawerVirtualizer, railActiveIndex])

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
          if (commitFiles.length === 0) return
          event.preventDefault()
          const nextIdx = Math.max(0, Math.min(commitFiles.length - 1, safeSingleIndex + fileDelta))
          if (nextIdx !== safeSingleIndex) {
            onFileIndexChange(nextIdx)
          }
          return
        }
      }

      if (commits.length > 0) {
        const commitDelta = shortcuts.matches('historyNextCommit', event)
          ? 1
          : shortcuts.matches('historyPrevCommit', event)
            ? -1
            : 0
        if (commitDelta !== 0) {
          event.preventDefault()
          const currentPos = commitPos < 0 ? 0 : commitPos
          const nextPos = Math.max(0, Math.min(commits.length - 1, currentPos + commitDelta))
          const nextCommit = commits[nextPos]
          if (nextCommit && nextCommit.hash !== commit.hash) {
            onFileIndexChange(0)
            onSelectCommit(nextCommit)
          }
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [
    commit.hash,
    commitFiles.length,
    commitPos,
    commits,
    isVisible,
    mode,
    onClose,
    onFileIndexChange,
    onSelectCommit,
    safeSingleIndex,
    shortcuts,
    singleFind,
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
  const prevCommitTooltip = appendShortcutHint(
    t('review.prevCommitTooltip'),
    shortcuts.format('historyPrevCommit'),
    locale,
  )
  const nextCommitTooltip = appendShortcutHint(
    t('review.nextCommitTooltip'),
    shortcuts.format('historyNextCommit'),
    locale,
  )
  const toggleDrawerTooltip = appendShortcutHint(
    t('review.toggleDrawerTooltip'),
    shortcuts.format('reviewToggleDrawer'),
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

  const toggleSvgSource = (filePath: string, showSource: boolean) => {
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
  }

  const stepCommit = (delta: -1 | 1) => {
    if (commits.length === 0) return
    const currentPos = commitPos < 0 ? 0 : commitPos
    const nextPos = Math.max(0, Math.min(commits.length - 1, currentPos + delta))
    const nextCommit = commits[nextPos]
    if (nextCommit && nextCommit.hash !== commit.hash) {
      onFileIndexChange(0)
      onSelectCommit(nextCommit)
    }
  }

  const renderSingleCanvas = () => {
    if (!activeFile) {
      return (
        <div className="flex flex-1 items-center justify-center p-6">
          <span className="type-compact text-[var(--text-tertiary)]">
            {loadingCommitFiles
              ? t('workspace.changes.loading')
              : t('workspace.history.noFiles')}
          </span>
        </div>
      )
    }

    const { fullPath } = formatCommitFileDisplay(activeFile)
    const statusColor = STATUS_BADGE_CLASSES[activeFile.status] ?? 'text-[var(--text-tertiary)]'
    const hasStats = activeFile.additions !== null || activeFile.deletions !== null
    const absolutePath = `${repoPath}/${activeFile.path}`

    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--bg)]">
        {/* 44px 单文件次级工具条 */}
        <div className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <span className={cn('type-badge w-3.5 shrink-0 text-center font-mono', statusColor)}>
              {activeFile.status}
            </span>
            <span className="type-compact min-w-0 truncate font-mono text-[var(--text-primary)]">
              {fullPath}
            </span>
            {isImage ? (
              <span className="type-badge shrink-0 font-mono text-[var(--text-tertiary)]">
                {imageFormatLabel(activeFile.path)}
              </span>
            ) : (
              hasStats && (
                <span className="type-meta-mono flex shrink-0 items-center gap-1.5 tabular-nums">
                  <span className="text-[var(--success)]">+{activeFile.additions ?? 0}</span>
                  <span className="text-[var(--danger)]">−{activeFile.deletions ?? 0}</span>
                </span>
              )
            )}
            <DiffFileMetaBadges diff={activeDiff} />
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {isSvg && (
              <SegmentedControl
                size="sm"
                ariaLabel={t('workspace.image.svgAria')}
                value={svgShowSource ? 'source' : 'preview'}
                onChange={(next) => toggleSvgSource(activeFile.path, next === 'source')}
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
              {safeSingleIndex + 1} / {commitFiles.length}
            </span>

            <Tooltip content={prevFileTooltip} side="bottom">
              <Button
                variant="secondary"
                size="icon-sm"
                className="h-7 w-7"
                disabled={safeSingleIndex <= 0}
                aria-label={prevFileTooltip}
                onClick={() => onFileIndexChange(Math.max(0, safeSingleIndex - 1))}
              >
                <ChevronLeft className="h-3.5 w-3.5" strokeWidth={1.65} />
              </Button>
            </Tooltip>

            <Tooltip content={nextFileTooltip} side="bottom">
              <Button
                variant="secondary"
                size="icon-sm"
                className="h-7 w-7"
                disabled={safeSingleIndex >= commitFiles.length - 1}
                aria-label={nextFileTooltip}
                onClick={() =>
                  onFileIndexChange(Math.min(commitFiles.length - 1, safeSingleIndex + 1))
                }
              >
                <ChevronRight className="h-3.5 w-3.5" strokeWidth={1.65} />
              </Button>
            </Tooltip>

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
          <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface-raised)]">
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
            {showImage && imageSources ? (
              <ImageCompareCanvas
                repoPath={repoPath}
                filePath={activeFile.path}
                sources={imageSources}
                mode={compareMode}
              />
            ) : isBinary || (diffState?.status === 'ready' && diffState.diff.isBinary) ? (
              <div className="flex flex-1 items-center justify-center p-6">
                <EmptyState
                  variant="embedded"
                  eyebrow="BINARY"
                  title={t('workspace.diff.binaryTitle')}
                  description={t('workspace.diff.binaryDesc')}
                  className="max-w-[440px]"
                />
              </div>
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
                      onClick={() => retryFile(activeFile.path)}
                    >
                      {t('review.retry')}
                    </Button>
                  }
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
                  eyebrow="NO DIFF"
                  title={t('workspace.diff.emptyTitle')}
                  description={t('workspace.diff.emptyDesc')}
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
                                  fileKey: activeFile.path,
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
                            <HunkHeaderText
                              header={row.hunk.header}
                              borderTop={vItem.index > 0}
                            />
                          </div>
                        )
                      }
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
                                fileKey: activeFile.path,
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
                          <HunkHeaderText
                            header={row.hunk.header}
                            borderTop={vItem.index > 0}
                          />
                        </div>
                      )
                    }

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
    )
  }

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
            <span>{t('review.backToHistory')}</span>
            <Kbd className="h-[18px] min-w-[18px] px-1 py-0 leading-none">Esc</Kbd>
          </Button>

          <span aria-hidden="true" className="h-4 w-px shrink-0 bg-[var(--border)]" />

          <span className="type-meta-mono shrink-0 rounded-[var(--radius-xs)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] px-2 py-0.5 text-[var(--text-secondary)]">
            {commit.shortHash}
          </span>

          <span className="type-body-medium min-w-0 truncate text-[var(--text-primary)]">
            {commit.subject}
          </span>

          {primaryRef && (
            <CommitRefPill
              refItem={primaryRef}
              maxWidthClass="hidden md:inline-flex max-w-[140px]"
            />
          )}
          {firstTagRef && primaryRef?.kind !== 'tag' && (
            <CommitRefPill
              refItem={firstTagRef}
              maxWidthClass="hidden md:inline-flex max-w-[120px]"
            />
          )}
          <CommitSignatureBadge
            signatureStatus={effectiveCommit.signatureStatus}
            signatureSigner={effectiveCommit.signatureSigner}
            signatureKey={effectiveCommit.signatureKey}
          />
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Tooltip content={prevCommitTooltip} side="bottom">
            <Button
              variant="secondary"
              size="icon-sm"
              className="h-7 w-7"
              disabled={commitPos <= 0}
              aria-label={prevCommitTooltip}
              onClick={() => stepCommit(-1)}
            >
              <ChevronLeft className="h-3.5 w-3.5" strokeWidth={1.65} />
            </Button>
          </Tooltip>

          <Tooltip content={nextCommitTooltip} side="bottom">
            <Button
              variant="secondary"
              size="icon-sm"
              className="h-7 w-7"
              disabled={commitPos < 0 || commitPos >= commits.length - 1}
              aria-label={nextCommitTooltip}
              onClick={() => stepCommit(1)}
            >
              <ChevronRight className="h-3.5 w-3.5" strokeWidth={1.65} />
            </Button>
          </Tooltip>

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

          {onRequestMergeCommit && (
            <Tooltip
              content={
                isAlreadyAncestor
                  ? t('workspace.history.alreadyAncestorTooltip')
                  : t('history.menu.mergeCommitInto', { target: currentBranchLabel })
              }
              side="bottom"
            >
              <Button
                variant="secondary"
                size="sm"
                className="h-7 px-2.5 type-meta"
                disabled={mutating || isAlreadyAncestor || isDetached}
                leftIcon={<GitMerge className="h-3 w-3" strokeWidth={1.65} />}
                onClick={() =>
                  onRequestMergeCommit({
                    kind: 'commit',
                    ref: commit.hash,
                    displayName: commit.shortHash,
                    shortHash: commit.shortHash,
                    subject: commit.subject,
                  })
                }
              >
                {t('review.mergeAction')}
              </Button>
            </Tooltip>
          )}
        </div>
      </header>

      {/* 主审阅区：可折叠 256px 文件清单 + 单文件 / 全部文件画布 */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {drawerOpen && (
          <aside className="flex w-[240px] shrink-0 flex-col border-r border-[var(--border)] bg-[var(--bg)] max-sm:absolute max-sm:inset-y-0 max-sm:left-0 max-sm:z-30 max-sm:shadow-[var(--shadow-elevated)] lg:w-[256px]">
            <div className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-3.5">
              <span className="type-compact-medium text-[var(--text-primary)]">
                {t('review.filesSummary', { count: commitFiles.length })}
              </span>
              {(totalStats.additions > 0 || totalStats.deletions > 0) && (
                <span className="type-meta-mono flex items-center gap-1.5 tabular-nums">
                  <span className="text-[var(--success)]">+{totalStats.additions}</span>
                  <span className="text-[var(--danger)]">−{totalStats.deletions}</span>
                </span>
              )}
            </div>

            <div
              ref={drawerScrollRef}
              className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5"
            >
              {loadingCommitFiles && commitFiles.length === 0 ? (
                <div className="py-8 text-center">
                  <span className="type-meta text-[var(--text-tertiary)]">
                    {t('workspace.changes.loading')}
                  </span>
                </div>
              ) : commitFiles.length === 0 ? (
                <div className="py-8 text-center">
                  <span className="type-meta text-[var(--text-tertiary)]">
                    {t('workspace.history.noFiles')}
                  </span>
                </div>
              ) : (
                <div
                  className="relative w-full"
                  style={{ height: `${drawerVirtualizer.getTotalSize()}px` }}
                >
                  {drawerVirtualizer.getVirtualItems().map((vItem) => {
                    const item = commitFiles[vItem.index]
                    if (!item) return null
                    const { fileName, dirPath, fullPath } = formatCommitFileDisplay(item)
                    const active = vItem.index === railActiveIndex
                    const statusColor =
                      STATUS_BADGE_CLASSES[item.status] ?? 'text-[var(--text-tertiary)]'
                    const fileIsImage = isImagePath(item.path)
                    const fileIsBinary = isBinaryCommitFile(item)
                    const hasFileStats = item.additions !== null || item.deletions !== null

                    return (
                      <div
                        key={`${item.status}:${item.path}`}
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
                          title={fullPath}
                          onClick={() => {
                            onFileIndexChange(vItem.index)
                            if (mode === 'all') {
                              jumpSeqRef.current += 1
                              setJumpFileRequest({
                                fileIndex: vItem.index,
                                seq: jumpSeqRef.current,
                              })
                            }
                          }}
                          className={cn(
                            'focus-ring relative flex min-h-8 w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1 text-left cursor-pointer transition-[color,background-color] duration-150',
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
                            {item.status}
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
                            {dirPath && (
                              <span className="type-meta block truncate text-[var(--text-quaternary)]">
                                {dirPath}
                              </span>
                            )}
                          </span>

                          {fileIsImage ? (
                            <span className="type-badge shrink-0 font-mono text-[var(--text-tertiary)]">
                              {imageFormatLabel(item.path)}
                            </span>
                          ) : fileIsBinary ? (
                            <span className="type-badge shrink-0 font-mono text-[var(--text-tertiary)]">
                              BIN
                            </span>
                          ) : (
                            hasFileStats && (
                              <span className="type-meta-mono flex shrink-0 items-center gap-1 tabular-nums">
                                <span className="text-[var(--success)]">
                                  +{item.additions ?? 0}
                                </span>
                                <span className="text-[var(--danger)]">
                                  −{item.deletions ?? 0}
                                </span>
                              </span>
                            )
                          )}
                        </button>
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
          <CommitReviewPane
            repoPath={repoPath}
            commit={effectiveCommit}
            commitFiles={commitFiles}
            loadingCommitFiles={loadingCommitFiles}
            diffMode={diffMode}
            ignoreWhitespace={ignoreWhitespace}
            wordWrap={wordWrap}
            findRequest={allFindRequest}
            isVisible={isVisible}
            onCopyPath={onCopyPath}
            onRevealPath={onRevealPath}
            onCopyEmail={onCopyEmail}
            hideOutline={drawerOpen}
            jumpFileRequest={jumpFileRequest}
            onActiveFileChange={setAllModeActiveFileIndex}
            onFocusSingleFile={(idx) => {
              onFileIndexChange(idx)
              onModeChange('single')
            }}
          />
        )}
      </div>
    </motion.section>
  )
}
