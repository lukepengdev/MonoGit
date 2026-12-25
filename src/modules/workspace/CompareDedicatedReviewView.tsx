import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { motion, useReducedMotion } from 'framer-motion'
import {
  ArrowLeft,
  ArrowRightLeft,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Code2,
  Copy,
  Folder,
  FolderOpen,
  FolderTree,
  GitCommitHorizontal,
  GitMerge,
  List,
  PanelLeft,
  Search,
  WrapText,
  X,
} from 'lucide-react'
import {
  Button,
  CapsuleBadge,
  EmptyState,
  Kbd,
  Select,
  Tooltip,
  hasOpenDialog,
} from '@/components/ui'
import { resolvePreferredEditor, useExternalTools } from '@/lib/external-tools'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import { appendShortcutHint, useShortcuts } from '@/lib/shortcuts'
import {
  formatInvokeError,
  repoCompareSummary,
  type BranchInfo,
  type CompareMode,
  type CompareSummary,
} from '@/lib/tauri'
import { codeRowHeight, useTheme } from '@/lib/theme'
import { cn } from '@/lib/utils'
import type { MergeRequestTarget } from './BranchDialogs'
import { createBranchRefResolver } from './branch-helpers'
import type { ChangesViewMode } from './changes-tree-helpers'
import { formatRelativeTime } from './commit-graph'
import { formatCommitFileDisplay, isBinaryCommitFile } from './commit-review-helpers'
import {
  buildCompareDrawerRows,
  buildCompareRefOptions,
  buildCompareSessionKey,
  filterCompareFiles,
  summarizeCompareFiles,
} from './compare-helpers'
import { CompareReviewPane } from './CompareReviewPane'
import { resolveCompareContextSource } from './diff-context-expand'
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
import {
  imageFormatLabel,
  isImagePath,
  isVectorImage,
  resolveCompareImageSources,
} from './image-helpers'
import { ImageCompareCanvas, useImageCompareMode } from './ImageCompareCanvas'
import { SegmentedControl } from './ImagePreviewParts'
import type { RebaseRequestTarget } from './rebase-helpers'
import { detectLanguage } from './syntax'
import { useCompareFileDiffs } from './useCompareFileDiffs'
import { useDiffContextExpand, useDiffFindController } from './useDiffEnhancements'

export interface CompareDedicatedReviewViewProps {
  repoPath: string
  baseRef: string
  headRef: string
  mode: CompareMode
  displayMode: 'single' | 'all'
  branches: readonly BranchInfo[]
  currentBranchLabel: string
  isDetached: boolean
  hasInProgressOp?: boolean
  mutating: boolean
  diffMode: DiffViewMode
  ignoreWhitespace: boolean
  wordWrap: boolean
  viewMode?: ChangesViewMode
  isVisible: boolean
  refreshToken?: number
  onRefsChange: (nextBase: string, nextHead: string, nextMode: CompareMode) => void
  onDisplayModeChange: (next: 'single' | 'all') => void
  onDiffModeChange: (next: DiffViewMode) => void
  onIgnoreWhitespaceChange: (next: boolean) => void
  onWordWrapChange: (next: boolean) => void
  onViewModeChange?: (next: ChangesViewMode) => void
  onClose: () => void
  onInspectCommit: (hash: string) => void
  onRequestMerge?: (target: MergeRequestTarget) => void
  onRequestRebase?: (target: RebaseRequestTarget) => void
  onOpenInEditor?: (filePath: string) => void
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

function formatRefBadge(refName: string): string {
  return /^[0-9a-f]{12,64}$/i.test(refName) ? refName.slice(0, 7) : refName
}

/**
 * 区间对比专职全幅审阅视图（AppShell.dedicatedView 第 5 分支）：
 * - 48px 顶栏：返回 + Base / (… vs ..) / Head 选择器与交换 + 区间摘要 + 单/全与分栏切换 + -w/软换行/⌘F + Merge/Rebase 直达
 * - 268px 抽屉：[文件 | 提交] 双标签，支持文件搜索、单子目录压缩树、跳文件与点击提交溯源
 */
export function CompareDedicatedReviewView({
  repoPath,
  baseRef,
  headRef,
  mode,
  displayMode,
  branches,
  currentBranchLabel,
  isDetached,
  hasInProgressOp = false,
  mutating,
  diffMode,
  ignoreWhitespace,
  wordWrap,
  viewMode = 'flat',
  isVisible,
  refreshToken = 0,
  onRefsChange,
  onDisplayModeChange,
  onDiffModeChange,
  onIgnoreWhitespaceChange,
  onWordWrapChange,
  onViewModeChange,
  onClose,
  onInspectCommit,
  onRequestMerge,
  onRequestRebase,
  onOpenInEditor,
  onCopyPath,
  onRevealPath,
}: CompareDedicatedReviewViewProps) {
  const { locale, t } = useI18n()
  const reducedMotion = useReducedMotion()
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
  const lineHeight = codeRowHeight(codeFontSize)

  const [drawerOpen, setDrawerOpen] = useState(true)
  const [drawerTab, setDrawerTab] = useState<'files' | 'commits'>('files')
  const [fileQuery, setFileQuery] = useState('')
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(() => new Set())
  const [fileIndex, setFileIndex] = useState(0)

  const requestKey = buildCompareSessionKey(repoPath, baseRef, headRef, mode)
  const [summary, setSummary] = useState<(CompareSummary & { requestKey: string }) | null>(null)
  const [loadingSummary, setLoadingSummary] = useState(false)
  const [summaryError, setSummaryError] = useState<string | null>(null)
  const summarySeqRef = useRef(0)

  const [allJumpRequest, setAllJumpRequest] = useState<{ fileIndex: number; seq: number } | null>(
    null,
  )
  const allJumpSeqRef = useRef(0)
  const [allFindRequest, setAllFindRequest] = useState<{ seq: number } | null>(null)
  const findReqSeqRef = useRef(0)

  const [imageMode, setImageMode] = useImageCompareMode()
  const [svgViewMode, setSvgViewMode] = useState<'preview' | 'source'>('preview')
  const [copiedPath, setCopiedPath] = useState(false)
  const copiedTimerRef = useRef<number | null>(null)

  const singleScrollRef = useRef<HTMLDivElement>(null)
  const drawerScrollRef = useRef<HTMLDivElement>(null)
  const commitsScrollRef = useRef<HTMLDivElement>(null)

  const fetchSummary = useCallback((silent = false) => {
    const seq = ++summarySeqRef.current
    if (!repoPath || !baseRef || !headRef) {
      setSummary(null)
      setLoadingSummary(false)
      setSummaryError(null)
      return
    }
    if (!silent) {
      setLoadingSummary(true)
      setSummaryError(null)
    }
    void repoCompareSummary(repoPath, baseRef, headRef, mode)
      .then((res) => {
        if (summarySeqRef.current !== seq) return
        // 三点比较可能回退为两点，需保留发起请求时的模式以识别对应摘要。
        setSummary({ ...res, requestKey })
        setLoadingSummary(false)
      })
      .catch((err) => {
        if (summarySeqRef.current !== seq) return
        if (!silent) {
          setSummary(null)
          setSummaryError(formatInvokeError(err))
        }
        setLoadingSummary(false)
      })
  }, [baseRef, headRef, mode, repoPath, requestKey])

  useEffect(() => {
    setFileIndex(0)
    setFileQuery('')
    setCollapsedDirs(new Set())
    fetchSummary(false)
  }, [fetchSummary])

  const prevRefreshTokenRef = useRef(refreshToken)
  useEffect(() => {
    if (refreshToken === prevRefreshTokenRef.current) return
    prevRefreshTokenRef.current = refreshToken
    fetchSummary(true)
  }, [fetchSummary, refreshToken])

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current)
      }
    }
  }, [])

  const files = useMemo(() => summary?.files ?? [], [summary])
  const commits = useMemo(() => summary?.commits ?? [], [summary])
  const stats = useMemo(() => summarizeCompareFiles(files), [files])
  const totalDelta = stats.additions + stats.deletions
  const safeFileIndex =
    files.length === 0 ? 0 : Math.min(Math.max(0, fileIndex), files.length - 1)
  const activeFile = files[safeFileIndex] ?? null

  const filteredEntries = useMemo(
    () => filterCompareFiles(files, fileQuery),
    [fileQuery, files],
  )
  const drawerRows = useMemo(
    () => buildCompareDrawerRows(filteredEntries, viewMode, collapsedDirs),
    [collapsedDirs, filteredEntries, viewMode],
  )

  const refOptions = useMemo(
    () => buildCompareRefOptions(branches, [baseRef, headRef]),
    [baseRef, branches, headRef],
  )

  const origPathByPath = useMemo(() => {
    const map = new Map<string, string | null>()
    for (const file of files) {
      map.set(file.path, file.origPath)
    }
    return map
  }, [files])

  const revisionKey =
    summary?.requestKey === requestKey
      ? `${summary.baseShortHash}:${summary.headShortHash}:${summary.mergeBaseHash ?? ''}`
      : ''

  const { diffs, ensureLoaded, retryFile } = useCompareFileDiffs(
    repoPath,
    baseRef,
    headRef,
    mode,
    ignoreWhitespace,
    origPathByPath,
    revisionKey,
  )

  useEffect(() => {
    if (displayMode !== 'single' || !activeFile || summary?.requestKey !== requestKey) return
    if (
      isImagePath(activeFile.path) &&
      !(isVectorImage(activeFile.path) && svgViewMode === 'source')
    ) {
      return
    }
    ensureLoaded([activeFile.path])
  }, [activeFile, displayMode, ensureLoaded, requestKey, summary?.requestKey, svgViewMode])

  useEffect(() => {
    setSvgViewMode('preview')
  }, [activeFile?.path, baseRef, headRef, mode])

  const activeFileState = activeFile ? diffs.get(activeFile.path) : undefined
  const activeDiff = activeFileState?.status === 'ready' ? activeFileState.diff : null

  const baseObjectRef = summary?.mergeBaseHash ?? baseRef
  const headObjectRef = summary?.headRef ?? headRef

  const isActiveImage = activeFile ? isImagePath(activeFile.path) : false
  const isActiveSvg = activeFile ? isVectorImage(activeFile.path) : false
  const showImage = Boolean(isActiveImage && (!isActiveSvg || svgViewMode === 'preview'))
  const imageSources = useMemo(
    () =>
      activeFile && isActiveImage
        ? resolveCompareImageSources(activeFile, baseObjectRef, headObjectRef)
        : null,
    [activeFile, baseObjectRef, headObjectRef, isActiveImage],
  )

  const expandResetKey = buildCompareSessionKey(repoPath, baseRef, headRef, mode, ignoreWhitespace)
  const { entries: expandedEntries, expandGap } = useDiffContextExpand(
    expandResetKey,
    repoPath,
  )
  const expandedContext = activeFile ? (expandedEntries.get(activeFile.path) ?? null) : null
  const contextSource = useMemo(
    () =>
      activeFile && activeDiff
        ? resolveCompareContextSource(baseObjectRef, activeFile, activeDiff)
        : null,
    [activeDiff, activeFile, baseObjectRef],
  )

  const unifiedRows = useMemo(
    () =>
      activeDiff && diffMode === 'unified'
        ? buildUnifiedRows(activeDiff, {
            supportsContextExpand: Boolean(contextSource),
            expandedContext,
          })
        : [],
    [activeDiff, contextSource, diffMode, expandedContext],
  )
  const splitRows = useMemo(
    () =>
      activeDiff && diffMode === 'split'
        ? buildSplitRows(activeDiff, {
            supportsContextExpand: Boolean(contextSource),
            expandedContext,
          })
        : [],
    [activeDiff, contextSource, diffMode, expandedContext],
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
  }, [singleVirtualizer, lineHeight, wordWrap, diffMode, rowCount])

  const canSearchSingleDiff = Boolean(
    displayMode === 'single' &&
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

  useEffect(() => {
    if (singleScrollRef.current) {
      singleScrollRef.current.scrollTop = 0
    }
  }, [activeFile?.path, baseRef, diffMode, displayMode, headRef, mode])

  const splitScrollKey = `compare-single:${repoPath}:${baseRef}:${headRef}:${mode}:${activeFile?.path ?? ''}:${diffMode}`
  const { getInitialScrollLeft, handleCodeScroll, handleCodeWheel } = useSyncedCodeScroll(
    singleScrollRef,
    splitScrollKey,
  )

  const drawerVirtualizer = useVirtualizer({
    count: drawerRows.length,
    getScrollElement: () => drawerScrollRef.current,
    estimateSize: (idx) => {
      const row = drawerRows[idx]
      if (!row) return 34
      if (row.type === 'dir') return 28
      if (!row.insideTree && formatCommitFileDisplay(row.entry.file).dirPath) {
        return 46
      }
      return 34
    },
    overscan: 12,
  })

  useEffect(() => {
    drawerVirtualizer.measure()
  }, [collapsedDirs, drawerRows.length, drawerVirtualizer, viewMode])

  const commitsVirtualizer = useVirtualizer({
    count: commits.length,
    getScrollElement: () => commitsScrollRef.current,
    estimateSize: () => 72,
    overscan: 10,
  })

  useEffect(() => {
    if (!drawerOpen || drawerTab !== 'files' || !activeFile) return
    const idx = drawerRows.findIndex(
      (r) => r.type === 'file' && r.entry.originalIndex === safeFileIndex,
    )
    if (idx >= 0) {
      drawerVirtualizer.scrollToIndex(idx, { align: 'auto' })
    }
  }, [activeFile, drawerOpen, drawerRows, drawerTab, drawerVirtualizer, safeFileIndex])

  useEffect(() => {
    if (!isVisible) return

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || hasOpenDialog()) return

      if (event.key === 'Escape') {
        event.preventDefault()
        if (displayMode === 'single' && singleFind.open) {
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

      if (displayMode === 'single' && files.length > 0) {
        const fileDelta = shortcuts.matches('reviewNextFile', event)
          ? 1
          : shortcuts.matches('reviewPrevFile', event)
            ? -1
            : 0
        if (fileDelta !== 0) {
          event.preventDefault()
          const nextIdx = Math.max(0, Math.min(files.length - 1, safeFileIndex + fileDelta))
          if (nextIdx !== safeFileIndex) {
            setFileIndex(nextIdx)
          }
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [
    displayMode,
    files.length,
    isVisible,
    onClose,
    safeFileIndex,
    shortcuts,
    singleFind,
  ])

  const findTooltip = appendShortcutHint(
    t('diff.find.openTooltip'),
    shortcuts.format('diffFind'),
    locale,
  )
  const toggleDrawerTooltip = appendShortcutHint(
    t('review.toggleDrawerTooltip'),
    shortcuts.format('reviewToggleDrawer'),
    locale,
  )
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

  const handleCopyActivePath = useCallback(
    (path: string) => {
      onCopyPath(path)
      setCopiedPath(true)
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current)
      }
      copiedTimerRef.current = window.setTimeout(() => {
        copiedTimerRef.current = null
        setCopiedPath(false)
      }, 1500)
    },
    [onCopyPath],
  )

  const canMutateCurrentBranch =
    !isDetached &&
    !hasInProgressOp &&
    Boolean(baseRef) &&
    Boolean(headRef) &&
    baseRef !== headRef

  const mergeTargetRef = useMemo(() => {
    if (!canMutateCurrentBranch) return null
    if (headRef !== 'HEAD' && headRef !== currentBranchLabel) return headRef
    if (baseRef !== 'HEAD' && baseRef !== currentBranchLabel) return baseRef
    return null
  }, [baseRef, canMutateCurrentBranch, currentBranchLabel, headRef])

  const rebaseTargetRef = useMemo(() => {
    if (!canMutateCurrentBranch) return null
    if (
      headRef === currentBranchLabel &&
      baseRef !== 'HEAD' &&
      baseRef !== currentBranchLabel
    ) {
      return baseRef
    }
    if (headRef !== 'HEAD' && headRef !== currentBranchLabel) return headRef
    if (baseRef !== 'HEAD' && baseRef !== currentBranchLabel) return baseRef
    return null
  }, [baseRef, canMutateCurrentBranch, currentBranchLabel, headRef])

  const resolveTransferTarget = useCallback(
    (
      refName: string,
    ): {
      kind: 'branch' | 'commit'
      ref: string
      displayName: string
      shortHash?: string
    } => {
      const branchRef = createBranchRefResolver(branches)
      const matched = branches.find((b) => branchRef(b) === refName)
      if (matched) {
        return {
          kind: 'branch',
          ref: refName,
          displayName: matched.name,
          shortHash: matched.commitHash || undefined,
        }
      }
      const shortHash =
        refName === headRef
          ? summary?.headShortHash || formatRefBadge(refName)
          : refName === baseRef
            ? summary?.baseShortHash || formatRefBadge(refName)
            : formatRefBadge(refName)
      return {
        kind: 'commit',
        ref: refName,
        displayName: formatRefBadge(refName),
        shortHash,
      }
    },
    [baseRef, branches, headRef, summary?.baseShortHash, summary?.headShortHash],
  )

  const renderSingleContent = () => {
    if (baseRef === headRef) {
      return (
        <div className="flex flex-1 items-center justify-center p-6">
          <EmptyState
            variant="embedded"
            eyebrow="COMPARE"
            title={t('compare.emptyDiffTitle')}
            description={t('compare.sameRefNotice')}
            className="max-w-[440px]"
          />
        </div>
      )
    }

    if (loadingSummary && !summary) {
      return (
        <div className="flex flex-1 items-center justify-center p-6">
          <span className="type-compact text-[var(--text-tertiary)]">
            {t('compare.loading')}
          </span>
        </div>
      )
    }

    if (summaryError) {
      return (
        <div className="flex flex-1 items-center justify-center p-6">
          <EmptyState
            variant="embedded"
            eyebrow="COMPARE ERROR"
            title={t('review.loadFailed')}
            description={summaryError}
            action={
              <Button variant="secondary" size="sm" onClick={() => fetchSummary(false)}>
                {t('review.retry')}
              </Button>
            }
            className="max-w-[460px]"
          />
        </div>
      )
    }

    if (files.length === 0) {
      return (
        <div className="flex flex-1 items-center justify-center p-6">
          <EmptyState
            variant="embedded"
            eyebrow="COMPARE"
            title={t('compare.emptyDiffTitle')}
            description={t('compare.emptyDiffDesc')}
            className="max-w-[460px]"
          />
        </div>
      )
    }

    if (displayMode === 'all' && summary) {
      return (
        <CompareReviewPane
          repoPath={repoPath}
          summary={summary}
          diffMode={diffMode}
          ignoreWhitespace={ignoreWhitespace}
          wordWrap={wordWrap}
          findRequest={allFindRequest}
          isVisible={isVisible}
          jumpFileRequest={allJumpRequest}
          onActiveFileChange={(idx) => setFileIndex(idx)}
          onFocusSingleFile={(idx) => {
            setFileIndex(idx)
            onDisplayModeChange('single')
          }}
          onCopyPath={onCopyPath}
          onRevealPath={onRevealPath}
        />
      )
    }

    if (!activeFile) return null
    const absolutePath = `${repoPath}/${activeFile.path}`
    const display = formatCommitFileDisplay(activeFile)
    const badgeClass =
      STATUS_BADGE_CLASSES[activeFile.status] ??
      'border-[var(--border)] bg-[var(--surface)] text-[var(--text-secondary)]'
    const language = detectLanguage(activeFile.path)

    return (
      <div className="flex min-h-0 flex-1 flex-col p-3.5">
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[var(--radius-card)] border border-[var(--border)] bg-[var(--surface-raised)]">
          {/* 文件头部 */}
          <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface-raised)] px-3.5">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <span
                className={cn(
                  'type-badge inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[var(--radius-xs)] border font-mono',
                  badgeClass,
                )}
              >
                {activeFile.status}
              </span>
              <span className="type-compact-medium truncate text-[var(--text-primary)]">
                {display.fileName}
              </span>
              {display.dirPath && (
                <span className="type-meta-mono hidden truncate text-[var(--text-tertiary)] md:inline">
                  {display.dirPath}
                </span>
              )}
              {activeFile.origPath && (
                <span className="type-meta-mono hidden truncate text-[var(--text-quaternary)] xl:inline">
                  ← {activeFile.origPath}
                </span>
              )}
              <DiffFileMetaBadges diff={activeDiff} />
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {isActiveSvg && (
                <SegmentedControl
                  value={svgViewMode}
                  ariaLabel={t('workspace.image.svgAria')}
                  options={[
                    { value: 'preview', label: t('workspace.image.preview') },
                    { value: 'source', label: t('workspace.image.source') },
                  ]}
                  onChange={setSvgViewMode}
                />
              )}

              {isActiveImage ? (
                <CapsuleBadge variant="subtle" mono>
                  {imageFormatLabel(activeFile.path)}
                </CapsuleBadge>
              ) : isBinaryCommitFile(activeFile) ? (
                <CapsuleBadge variant="subtle" mono>
                  BIN
                </CapsuleBadge>
              ) : (
                <span className="type-meta-mono flex shrink-0 items-center gap-1.5 tabular-nums">
                  <span className="text-[var(--success)]">+{activeFile.additions ?? 0}</span>
                  <span className="text-[var(--danger)]">−{activeFile.deletions ?? 0}</span>
                </span>
              )}

              {summary && (
                <span className="type-meta-mono hidden text-[var(--text-quaternary)] lg:inline">
                  {summary.mergeBaseShortHash
                    ? t('compare.mergeBaseTag', { hash: summary.mergeBaseShortHash })
                    : t('compare.directDiffTag')}
                </span>
              )}

              <span className="type-meta-mono tabular-nums text-[var(--text-quaternary)]">
                {safeFileIndex + 1} / {files.length}
              </span>

              <Tooltip content={prevFileTooltip} side="bottom">
                <Button
                  variant="secondary"
                  size="icon-sm"
                  className="h-7 w-7"
                  disabled={safeFileIndex <= 0}
                  aria-label={prevFileTooltip}
                  onClick={() => setFileIndex((prev) => Math.max(0, prev - 1))}
                >
                  <ChevronLeft className="h-3.5 w-3.5" strokeWidth={1.65} />
                </Button>
              </Tooltip>

              <Tooltip content={nextFileTooltip} side="bottom">
                <Button
                  variant="secondary"
                  size="icon-sm"
                  className="h-7 w-7"
                  disabled={safeFileIndex >= files.length - 1}
                  aria-label={nextFileTooltip}
                  onClick={() => setFileIndex((prev) => Math.min(files.length - 1, prev + 1))}
                >
                  <ChevronRight className="h-3.5 w-3.5" strokeWidth={1.65} />
                </Button>
              </Tooltip>

              {activeFile.status !== 'D' && onOpenInEditor && (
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
                <button
                  type="button"
                  aria-label={t('topbar.copyPath')}
                  onClick={() => handleCopyActivePath(absolutePath)}
                  className="focus-ring inline-flex h-7 w-7 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  {copiedPath ? (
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
                  onClick={() => onRevealPath(absolutePath)}
                  className="focus-ring inline-flex h-7 w-7 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.65} />
                </button>
              </Tooltip>
            </div>
          </div>

          {/* 主体画布 */}
          {showImage && imageSources ? (
            <div className="flex min-h-0 flex-1 flex-col p-3">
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
                  filePath={activeFile.path}
                  sources={imageSources}
                  mode={imageMode}
                  nav={
                    files.length > 1
                      ? {
                          index: safeFileIndex,
                          total: files.length,
                          onStep: (delta) =>
                            setFileIndex(
                              (safeFileIndex + delta + files.length) % files.length,
                            ),
                        }
                      : null
                  }
                />
              </div>
            </div>
          ) : !activeFileState || activeFileState.status === 'loading' ? (
            <div className="flex flex-1 items-center justify-center p-6">
              <span className="type-compact text-[var(--text-tertiary)]">
                {t('review.loading')}
              </span>
            </div>
          ) : activeFileState.status === 'error' ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6">
              <span className="type-compact text-[var(--text-tertiary)]">
                {activeFileState.message || t('review.loadFailed')}
              </span>
              <Button variant="secondary" size="sm" onClick={() => retryFile(activeFile.path)}>
                {t('review.retry')}
              </Button>
            </div>
          ) : !activeDiff || activeDiff.isBinary ? (
            <div className="flex flex-1 items-center justify-center p-6">
              <span className="type-compact text-[var(--text-tertiary)]">
                {t('review.binary')}
              </span>
            </div>
          ) : activeDiff.tooLarge ? (
            <div className="flex flex-1 items-center justify-center p-6">
              <span className="type-compact text-[var(--text-tertiary)]">
                {t('review.tooLarge', { size: formatByteSize(activeDiff.byteSize) })}
              </span>
            </div>
          ) : rowCount === 0 ? (
            <div className="flex flex-1 items-center justify-center p-6">
              <span className="type-compact text-[var(--text-tertiary)]">
                {t('review.empty')}
              </span>
            </div>
          ) : (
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

              <div
                ref={singleScrollRef}
                className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain"
              >
                <div
                  style={{
                    height: `${singleVirtualizer.getTotalSize()}px`,
                    position: 'relative',
                    width: '100%',
                  }}
                >
                  {singleVirtualizer.getVirtualItems().map((vItem) => {
                    if (diffMode === 'unified') {
                      const row = unifiedRows[vItem.index]
                      if (!row) return null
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
                            <HunkHeaderText header={row.hunk.header} borderTop={vItem.index > 0} />
                          </div>
                        )
                      }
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
                              onExpand={(gap, dir) => {
                                if (!contextSource) return
                                void expandGap({
                                  fileKey: activeFile.path,
                                  source: contextSource,
                                  gap,
                                  direction: dir,
                                })
                              }}
                            />
                          </div>
                        )
                      }
                      return (
                        <div
                          key={row.key}
                          data-index={vItem.index}
                          ref={wordWrap ? singleVirtualizer.measureElement : undefined}
                          onWheel={(event) => {
                            if (!wordWrap) {
                              handleCodeWheel(splitScrollKey, false, event)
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
                        >
                          <UnifiedLineRow
                            row={row}
                            language={language}
                            wordWrap={wordWrap}
                            findHighlight={singleFind.getUnifiedHighlight(vItem.index)}
                            scrollInsideCell={!wordWrap}
                            codeScrollKey={splitScrollKey}
                            initialScrollLeft={getInitialScrollLeft(splitScrollKey)}
                            onCodeScroll={handleCodeScroll}
                          />
                        </div>
                      )
                    }

                    const row = splitRows[vItem.index]
                    if (!row) return null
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
                          <HunkHeaderText header={row.hunk.header} borderTop={vItem.index > 0} />
                        </div>
                      )
                    }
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
                            onExpand={(gap, dir) => {
                              if (!contextSource) return
                              void expandGap({
                                fileKey: activeFile.path,
                                source: contextSource,
                                gap,
                                direction: dir,
                              })
                            }}
                          />
                        </div>
                      )
                    }
                    return (
                      <div
                        key={row.key}
                        data-index={vItem.index}
                        ref={wordWrap ? singleVirtualizer.measureElement : undefined}
                        onWheel={(event) => {
                          if (!wordWrap) {
                            handleCodeWheel(splitScrollKey, true, event)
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
            </div>
          )}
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
      {/* 48px 专职顶栏 */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-2.5 border-b border-[var(--border)] bg-[var(--bg)] px-4">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={onClose}
            leftIcon={<ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.65} />}
            className="h-7 shrink-0 px-2.5 type-meta font-medium"
          >
            <span>{t('compare.back')}</span>
            <Kbd className="h-[18px] min-w-[18px] px-1 py-0 leading-none">Esc</Kbd>
          </Button>

          <span aria-hidden="true" className="h-4 w-px shrink-0 bg-[var(--border)]" />

          {/* Base / Mode / Head 选择与方向反转 */}
          <div className="flex min-w-0 items-center gap-1.5">
            <div className="w-[148px] shrink-0">
              <Select
                options={refOptions}
                value={baseRef}
                ariaLabel={t('compare.baseAria')}
                triggerClassName="h-7 rounded-[var(--radius-sm)] px-2 type-meta-mono"
                onChange={(nextBase) => onRefsChange(nextBase, headRef, mode)}
              />
            </div>

            <Tooltip
              content={
                mode === 'three-dot'
                  ? t('compare.modeThreeDotTooltip')
                  : t('compare.modeTwoDotTooltip')
              }
              side="bottom"
            >
              <Button
                variant="secondary"
                size="sm"
                aria-label={
                  mode === 'three-dot'
                    ? t('compare.modeThreeDot')
                    : t('compare.modeTwoDot')
                }
                onClick={() =>
                  onRefsChange(
                    baseRef,
                    headRef,
                    mode === 'three-dot' ? 'two-dot' : 'three-dot',
                  )
                }
                className="type-meta-mono h-7 shrink-0 px-2"
              >
                {mode === 'three-dot' ? '…' : '..'}
              </Button>
            </Tooltip>

            <div className="w-[148px] shrink-0">
              <Select
                options={refOptions}
                value={headRef}
                ariaLabel={t('compare.headAria')}
                triggerClassName="h-7 rounded-[var(--radius-sm)] px-2 type-meta-mono"
                onChange={(nextHead) => onRefsChange(baseRef, nextHead, mode)}
              />
            </div>

            <Tooltip content={t('compare.swapRefs')} side="bottom">
              <Button
                variant="ghost"
                size="icon-sm"
                className="h-7 w-7 shrink-0"
                aria-label={t('compare.swapRefs')}
                onClick={() => onRefsChange(headRef, baseRef, mode)}
              >
                <ArrowRightLeft className="h-3.5 w-3.5" strokeWidth={1.65} />
              </Button>
            </Tooltip>
          </div>

          {summary && (
            <div className="hidden items-center gap-2 xl:flex">
              <span aria-hidden="true" className="h-4 w-px shrink-0 bg-[var(--border)]" />
              <span className="type-meta-mono whitespace-nowrap text-[var(--text-secondary)]">
                {summary.commitsTruncated
                  ? t('compare.summaryStatsTruncated', {
                      commits: commits.length,
                      files: files.length,
                    })
                  : t('compare.summaryStats', {
                      commits: commits.length,
                      files: files.length,
                    })}
              </span>
              {totalDelta > 0 && (
                <span className="type-meta-mono flex items-center gap-1 tabular-nums">
                  <span className="text-[var(--success)]">+{stats.additions}</span>
                  <span className="text-[var(--danger)]">−{stats.deletions}</span>
                </span>
              )}
              {summary.mergeBaseShortHash ? (
                <CapsuleBadge variant="subtle" mono>
                  {t('compare.mergeBaseTag', { hash: summary.mergeBaseShortHash })}
                </CapsuleBadge>
              ) : mode === 'three-dot' && baseRef !== headRef ? (
                <CapsuleBadge variant="subtle">
                  {t('compare.orphanFallbackTag')}
                </CapsuleBadge>
              ) : null}
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {rebaseTargetRef && onRequestRebase && (
            <Tooltip
              content={t('compare.rebaseTooltip', {
                current: currentBranchLabel,
                target: formatRefBadge(rebaseTargetRef),
              })}
              side="bottom"
            >
              <Button
                variant="secondary"
                size="sm"
                disabled={mutating}
                leftIcon={<GitCommitHorizontal className="h-3.5 w-3.5" strokeWidth={1.65} />}
                onClick={() => onRequestRebase(resolveTransferTarget(rebaseTargetRef))}
                className="hidden h-7 px-2.5 type-meta lg:inline-flex"
              >
                {t('compare.rebaseAction')}
              </Button>
            </Tooltip>
          )}

          {mergeTargetRef && onRequestMerge && (
            <Tooltip
              content={t('compare.mergeTooltip', {
                current: currentBranchLabel,
                target: formatRefBadge(mergeTargetRef),
              })}
              side="bottom"
            >
              <Button
                variant="secondary"
                size="sm"
                disabled={mutating}
                leftIcon={<GitMerge className="h-3.5 w-3.5" strokeWidth={1.65} />}
                onClick={() => onRequestMerge(resolveTransferTarget(mergeTargetRef))}
                className="hidden h-7 px-2.5 type-meta lg:inline-flex"
              >
                {t('compare.mergeAction', { head: formatRefBadge(mergeTargetRef) })}
              </Button>
            </Tooltip>
          )}

          {/* 单文件 / 全部文件 */}
          <div
            role="group"
            aria-label={t('review.modeAria')}
            className="inline-flex h-7 items-center gap-0.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-0.5"
          >
            {(['single', 'all'] as const).map((option) => {
              const active = displayMode === option
              return (
                <button
                  key={option}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onDisplayModeChange(option)}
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

          {/* 统一 / 分栏 */}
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
              onClick={() => onIgnoreWhitespaceChange(!ignoreWhitespace)}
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
              onClick={() => onWordWrapChange(!wordWrap)}
              className="h-7 w-7"
            >
              <WrapText className="h-3.5 w-3.5" strokeWidth={1.65} />
            </Button>
          </Tooltip>

          <Tooltip content={findTooltip} side="bottom">
            <Button
              variant={displayMode === 'single' && singleFind.open ? 'secondary' : 'ghost'}
              size="icon-sm"
              aria-label={findTooltip}
              disabled={files.length === 0 || baseRef === headRef}
              onClick={() => {
                if (displayMode === 'single') {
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
        </div>
      </header>

      {/* 主区域：左 268px 文件/提交双Tab抽屉 + 右侧 Diff 画布 */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {drawerOpen && (
          <aside className="flex w-[268px] shrink-0 flex-col border-r border-[var(--border)] bg-[var(--bg)]">
            {/* 抽屉 Tab 栏 */}
            <div className="flex h-10 shrink-0 items-center gap-1 border-b border-[var(--border)] px-2.5">
              <div
                role="tablist"
                className="inline-flex h-7 flex-1 items-center gap-0.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-0.5"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={drawerTab === 'files'}
                  onClick={() => setDrawerTab('files')}
                  className={cn(
                    'type-meta focus-ring inline-flex h-[22px] flex-1 items-center justify-center gap-1.5 rounded-[var(--radius-xs)] border px-2 cursor-pointer transition-[color,background-color,border-color] duration-150',
                    drawerTab === 'files'
                      ? 'border-[var(--border)] bg-[var(--surface)] font-medium text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                      : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                  )}
                >
                  <span>{t('compare.tabs.files')}</span>
                  <span className="font-mono text-[var(--text-quaternary)]">{files.length}</span>
                </button>

                <button
                  type="button"
                  role="tab"
                  aria-selected={drawerTab === 'commits'}
                  onClick={() => setDrawerTab('commits')}
                  className={cn(
                    'type-meta focus-ring inline-flex h-[22px] flex-1 items-center justify-center gap-1.5 rounded-[var(--radius-xs)] border px-2 cursor-pointer transition-[color,background-color,border-color] duration-150',
                    drawerTab === 'commits'
                      ? 'border-[var(--border)] bg-[var(--surface)] font-medium text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                      : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                  )}
                >
                  <span>{t('compare.tabs.commits')}</span>
                  <span className="font-mono text-[var(--text-quaternary)]">
                    {commits.length}
                    {summary?.commitsTruncated ? '+' : ''}
                  </span>
                </button>
              </div>
            </div>

            {drawerTab === 'files' ? (
              <>
                {/* 搜索框与平铺/目录树切换 */}
                <div className="flex shrink-0 items-center gap-1.5 border-b border-[var(--border-subtle)] px-2.5 py-2">
                  <div className="relative flex min-w-0 flex-1 items-center">
                    <Search
                      aria-hidden="true"
                      className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[var(--text-quaternary)]"
                      strokeWidth={1.65}
                    />
                    <input
                      type="text"
                      value={fileQuery}
                      onChange={(e) => setFileQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape' && fileQuery.length > 0) {
                          e.preventDefault()
                          e.stopPropagation()
                          setFileQuery('')
                        }
                      }}
                      placeholder={t('compare.searchPlaceholder')}
                      aria-label={t('compare.searchPlaceholder')}
                      className="focus-ring h-7 w-full rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-raised)] pl-7 pr-7 type-meta text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)]"
                    />
                    {fileQuery && (
                      <Tooltip content={t('compare.searchClear')} side="bottom">
                        <button
                          type="button"
                          aria-label={t('compare.searchClear')}
                          onClick={() => setFileQuery('')}
                          className="focus-ring absolute right-1.5 inline-flex h-5 w-5 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] hover:text-[var(--text-primary)] cursor-pointer"
                        >
                          <X className="h-3 w-3" strokeWidth={1.7} />
                        </button>
                      </Tooltip>
                    )}
                  </div>

                  {onViewModeChange && (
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
                        className="h-7 w-7 shrink-0"
                        aria-label={
                          viewMode === 'tree'
                            ? t('workspace.changes.viewModeFlatTooltip')
                            : t('workspace.changes.viewModeTreeTooltip')
                        }
                        onClick={() =>
                          onViewModeChange(viewMode === 'tree' ? 'flat' : 'tree')
                        }
                      >
                        {viewMode === 'tree' ? (
                          <List className="h-3.5 w-3.5" strokeWidth={1.65} />
                        ) : (
                          <FolderTree className="h-3.5 w-3.5" strokeWidth={1.65} />
                        )}
                      </Button>
                    </Tooltip>
                  )}
                </div>

                {/* 虚拟滚动文件列表 */}
                <div
                  ref={drawerScrollRef}
                  className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5"
                >
                  {drawerRows.length === 0 ? (
                    <div className="type-compact px-3 py-8 text-center text-[var(--text-tertiary)]">
                      {fileQuery.trim()
                        ? t('compare.searchNoMatches', { query: fileQuery.trim() })
                        : t('compare.emptyDiffTitle')}
                    </div>
                  ) : (
                    <div
                      style={{
                        height: `${drawerVirtualizer.getTotalSize()}px`,
                        position: 'relative',
                        width: '100%',
                      }}
                    >
                      {drawerVirtualizer.getVirtualItems().map((vItem) => {
                        const row = drawerRows[vItem.index]
                        if (!row) return null

                        if (row.type === 'dir') {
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
                              <button
                                type="button"
                                onClick={() =>
                                  setCollapsedDirs((prev) => {
                                    const next = new Set(prev)
                                    if (next.has(row.dirPath)) {
                                      next.delete(row.dirPath)
                                    } else {
                                      next.add(row.dirPath)
                                    }
                                    return next
                                  })
                                }
                                style={{ paddingLeft: `${8 + row.depth * 12}px` }}
                                className="focus-ring flex h-full w-full items-center gap-1.5 rounded-[var(--radius-sm)] pr-2 text-left text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                              >
                                {row.collapsed ? (
                                  <ChevronRight className="h-3 w-3 shrink-0 text-[var(--text-quaternary)]" />
                                ) : (
                                  <ChevronDown className="h-3 w-3 shrink-0 text-[var(--text-quaternary)]" />
                                )}
                                <Folder
                                  aria-hidden="true"
                                  className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                                  strokeWidth={1.65}
                                />
                                <span className="type-meta-mono min-w-0 flex-1 truncate">
                                  {row.displayName}
                                </span>
                                <span className="type-badge shrink-0 font-mono text-[var(--text-quaternary)]">
                                  {row.fileCount}
                                </span>
                              </button>
                            </div>
                          )
                        }

                        const { entry } = row
                        const display = formatCommitFileDisplay(entry.file)
                        const isActive = entry.originalIndex === safeFileIndex
                        const badgeClass =
                          STATUS_BADGE_CLASSES[entry.file.status] ??
                          'border-[var(--border)] bg-[var(--surface)] text-[var(--text-secondary)]'
                        const showFlatDir = !row.insideTree && Boolean(display.dirPath)
                        const isImage = isImagePath(entry.file.path)
                        const isBinary = !isImage && isBinaryCommitFile(entry.file)
                        const hasLineStats =
                          !isImage &&
                          !isBinary &&
                          (entry.file.additions !== null || entry.file.deletions !== null) &&
                          ((entry.file.additions ?? 0) > 0 || (entry.file.deletions ?? 0) > 0)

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
                            <button
                              type="button"
                              title={display.fullPath}
                              onClick={() => {
                                setFileIndex(entry.originalIndex)
                                if (displayMode === 'all') {
                                  allJumpSeqRef.current += 1
                                  setAllJumpRequest({
                                    fileIndex: entry.originalIndex,
                                    seq: allJumpSeqRef.current,
                                  })
                                }
                              }}
                              style={{
                                paddingLeft: row.insideTree ? `${8 + row.depth * 12}px` : '8px',
                              }}
                              className={cn(
                                'focus-ring relative flex h-full w-full items-center gap-2 rounded-[var(--radius-sm)] pr-2 text-left cursor-pointer transition-[color,background-color] duration-150',
                                showFlatDir && 'py-1',
                                isActive
                                  ? 'bg-[var(--selected-strong)] text-[var(--text-primary)] before:absolute before:left-0 before:top-[7px] before:bottom-[7px] before:w-0.5 before:rounded-full before:bg-[var(--accent)]'
                                  : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                              )}
                            >
                              <span
                                className={cn(
                                  'type-badge inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[var(--radius-xs)] border font-mono',
                                  badgeClass,
                                )}
                              >
                                {entry.file.status}
                              </span>
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center justify-between gap-1.5">
                                  <span
                                    className={cn(
                                      'min-w-0 truncate type-compact',
                                      isActive && 'font-medium text-[var(--text-primary)]',
                                    )}
                                  >
                                    {display.fileName}
                                  </span>
                                  {isImage ? (
                                    <span className="type-badge shrink-0 font-mono text-[var(--text-quaternary)]">
                                      {imageFormatLabel(entry.file.path)}
                                    </span>
                                  ) : isBinary ? (
                                    <span className="type-badge shrink-0 font-mono text-[var(--text-quaternary)]">
                                      BIN
                                    </span>
                                  ) : hasLineStats ? (
                                    <span className="type-meta-mono flex shrink-0 items-center gap-1 tabular-nums">
                                      {(entry.file.additions ?? 0) > 0 && (
                                        <span className="text-[var(--success)]">
                                          +{entry.file.additions}
                                        </span>
                                      )}
                                      {(entry.file.deletions ?? 0) > 0 && (
                                        <span className="text-[var(--danger)]">
                                          −{entry.file.deletions}
                                        </span>
                                      )}
                                    </span>
                                  ) : null}
                                </div>
                                {showFlatDir && (
                                  <div className="type-meta-mono truncate text-[var(--text-quaternary)]">
                                    {display.dirPath}
                                  </div>
                                )}
                              </div>
                            </button>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              </>
            ) : (
              /* 区间提交清单 Tab */
              <div className="flex min-h-0 flex-1 flex-col">
                <div
                  ref={commitsScrollRef}
                  className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5"
                >
                  {commits.length === 0 ? (
                    <div className="type-compact px-3 py-8 text-center text-[var(--text-tertiary)]">
                      {t('compare.emptyCommits')}
                    </div>
                  ) : (
                    <div
                      style={{
                        height: `${commitsVirtualizer.getTotalSize()}px`,
                        position: 'relative',
                        width: '100%',
                      }}
                    >
                      {commitsVirtualizer.getVirtualItems().map((vItem) => {
                        const commit = commits[vItem.index]
                        if (!commit) return null
                        return (
                          <div
                            key={commit.hash}
                            style={{
                              position: 'absolute',
                              top: 0,
                              left: 0,
                              width: '100%',
                              height: `${vItem.size}px`,
                              transform: `translateY(${vItem.start}px)`,
                            }}
                            className="py-0.5"
                          >
                            <Tooltip content={t('compare.inspectCommitTooltip')} side="right">
                              <button
                                type="button"
                                onClick={() => onInspectCommit(commit.hash)}
                                className="focus-ring flex h-full w-full flex-col justify-center gap-0.5 rounded-[var(--radius-sm)] px-2.5 text-left hover:bg-[var(--surface-hover)] cursor-pointer"
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span className="type-meta-mono text-[var(--text-tertiary)]">
                                    {commit.shortHash}
                                  </span>
                                  <span className="type-meta truncate text-[var(--text-quaternary)]">
                                    {formatRelativeTime(commit.authoredAt, locale)}
                                  </span>
                                </div>
                                <div className="type-compact truncate text-[var(--text-primary)]">
                                  {commit.subject}
                                </div>
                                {commit.authorName && (
                                  <div className="type-meta truncate text-[var(--text-tertiary)]">
                                    {commit.authorName}
                                  </div>
                                )}
                              </button>
                            </Tooltip>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>

                {summary?.commitsTruncated && (
                  <div className="type-meta border-t border-[var(--border-subtle)] bg-[var(--surface-raised)] px-3 py-2 text-[var(--text-tertiary)]">
                    {t('compare.commitsTruncatedHint', { max: commits.length })}
                  </div>
                )}
              </div>
            )}
          </aside>
        )}

        <main className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--bg)]">
          {renderSingleContent()}
        </main>
      </div>
    </motion.section>
  )
}
