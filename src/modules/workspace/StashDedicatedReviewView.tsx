import { useEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { motion, useReducedMotion } from 'framer-motion'
import {
  ArrowDownToLine,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Copy,
  FolderOpen,
  GitBranchPlus,
  PanelLeft,
  Play,
  RotateCcw,
  Search,
  Trash2,
  WrapText,
} from 'lucide-react'
import { Button, CapsuleBadge, EmptyState, Kbd, Tooltip, hasOpenDialog } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import { appendShortcutHint, useShortcuts } from '@/lib/shortcuts'
import type { StashEntry, StashFileChange } from '@/lib/tauri'
import { codeRowHeight, useTheme } from '@/lib/theme'
import { cn } from '@/lib/utils'
import { formatRelativeTime } from './commit-graph'
import { formatCommitFileDisplay, isBinaryCommitFile, sumCommitStats } from './commit-review-helpers'
import { resolveStashContextSource } from './diff-context-expand'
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
  resolveStashImageSources,
} from './image-helpers'
import { ImageCompareCanvas, useImageCompareMode } from './ImageCompareCanvas'
import { SegmentedControl } from './ImagePreviewParts'
import { detectLanguage } from './syntax'
import { stashFileDiffKey, useStashFileDiffs } from './useStashFileDiffs'

export interface StashDedicatedReviewViewProps {
  repoPath: string
  entry: StashEntry
  stashes: readonly StashEntry[]
  stashFiles: readonly StashFileChange[]
  loadingStashFiles: boolean
  diffMode: DiffViewMode
  ignoreWhitespace?: boolean
  wordWrap?: boolean
  fileIndex: number
  isVisible: boolean
  mutating: boolean
  onFileIndexChange: (index: number) => void
  onDiffModeChange: (mode: DiffViewMode) => void
  onIgnoreWhitespaceChange?: (next: boolean) => void
  onWordWrapChange?: (next: boolean) => void
  onSelectStash: (entry: StashEntry) => void
  onClose: () => void
  onApply: (reference: string, restoreIndex?: boolean) => Promise<boolean>
  onPop: (reference: string, restoreIndex?: boolean) => Promise<boolean>
  onRequestCreateBranch: (entry: StashEntry) => void
  onRequestDrop: (entry: StashEntry) => void
  onRequestRestoreFile: (entry: StashEntry, file: StashFileChange) => void
  onCopyPath: (path: string) => void
  onRevealPath: (path: string) => void
}

const EMPTY_SVG_KEYS: ReadonlySet<string> = new Set()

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
 * 储藏「专职 Diff 审阅模式」：
 * - 覆盖左侧栏与主内容顶栏，仅保留顶部 44px 仓库标签栏，提供全幅 Diff / 图片对比审阅
 * - 支持「统一 / 分栏」、⌘B 显隐 256px 文件清单、⌥↑↓ 跳文件、J/K 切换储藏与 Esc 秒回工作区
 * - 顶栏直接提供 Apply / Pop / 创建分支 / 删除，文件头支持单文件恢复到当前工作区
 */
export function StashDedicatedReviewView({
  repoPath,
  entry,
  stashes,
  stashFiles,
  loadingStashFiles,
  diffMode,
  ignoreWhitespace: controlledIgnoreWhitespace,
  wordWrap: controlledWordWrap,
  fileIndex,
  isVisible,
  mutating,
  onFileIndexChange,
  onDiffModeChange,
  onIgnoreWhitespaceChange,
  onWordWrapChange,
  onSelectStash,
  onClose,
  onApply,
  onPop,
  onRequestCreateBranch,
  onRequestDrop,
  onRequestRestoreFile,
  onCopyPath,
  onRevealPath,
}: StashDedicatedReviewViewProps) {
  const { locale, t } = useI18n()
  const shortcuts = useShortcuts()
  const { codeFontSize } = useTheme()
  const reducedMotion = useReducedMotion()
  const lineHeight = codeRowHeight(codeFontSize)

  const stashKey = entry.hash || entry.reference
  const [drawerOpen, setDrawerOpen] = useState(true)
  const [compareMode, setCompareMode] = useImageCompareMode()
  const [svgSourceState, setSvgSourceState] = useState<{
    key: string
    paths: Set<string>
  }>(() => ({ key: stashKey, paths: new Set() }))

  const drawerScrollRef = useRef<HTMLDivElement>(null)
  const singleScrollRef = useRef<HTMLDivElement>(null)

  const safeIndex =
    stashFiles.length > 0 ? Math.max(0, Math.min(stashFiles.length - 1, fileIndex)) : 0
  const activeFile = stashFiles[safeIndex] ?? null

  const totalStats = useMemo(() => sumCommitStats(stashFiles), [stashFiles])
  const stashPos = useMemo(
    () =>
      stashes.findIndex((item) =>
        entry.hash ? item.hash === entry.hash : item.reference === entry.reference,
      ),
    [entry.hash, entry.reference, stashes],
  )

  const activeFileKey = activeFile ? stashFileDiffKey(activeFile) : ''
  const svgSourceKeys = svgSourceState.key === stashKey ? svgSourceState.paths : EMPTY_SVG_KEYS
  const isImage = activeFile ? isImagePath(activeFile.path) : false
  const isSvg = activeFile ? isVectorImage(activeFile.path) : false
  const svgShowSource = Boolean(activeFile && isSvg && svgSourceKeys.has(activeFileKey))
  const showImage = Boolean(activeFile && isImage && !svgShowSource)
  const isBinary = Boolean(activeFile && isBinaryCommitFile(activeFile))
  const imageSources =
    showImage && activeFile
      ? resolveStashImageSources(activeFile, entry.reference, entry.hash)
      : null
  const canCompareImages = Boolean(imageSources?.before && imageSources?.after)

  const [localIgnoreWhitespace, setLocalIgnoreWhitespace] = useState(false)
  const [localWordWrap, setLocalWordWrap] = useState(false)
  const ignoreWhitespace = controlledIgnoreWhitespace ?? localIgnoreWhitespace
  const wordWrap = controlledWordWrap ?? localWordWrap
  const handleIgnoreWhitespaceChange = onIgnoreWhitespaceChange ?? setLocalIgnoreWhitespace
  const handleWordWrapChange = onWordWrapChange ?? setLocalWordWrap

  const { diffs, ensureLoaded, retryFile } = useStashFileDiffs(
    repoPath,
    stashKey,
    entry.reference,
    ignoreWhitespace,
  )

  useEffect(() => {
    if (drawerScrollRef.current) {
      drawerScrollRef.current.scrollTop = 0
    }
  }, [stashKey])

  useEffect(() => {
    if (!activeFile || isBinary || showImage) return
    if (!diffs.has(activeFileKey)) {
      ensureLoaded([activeFile])
    }
  }, [activeFile, activeFileKey, diffs, ensureLoaded, isBinary, showImage])

  const diffState = activeFile ? diffs.get(activeFileKey) : undefined
  const activeDiff =
    diffState?.status === 'ready' && !diffState.diff.isBinary && !diffState.diff.tooLarge
      ? diffState.diff
      : null

  const language = useMemo(
    () => (activeFile ? detectLanguage(activeFile.path) : null),
    [activeFile],
  )

  const contextSource = useMemo(
    () =>
      activeFile && activeDiff && !activeFile.isUntracked
        ? resolveStashContextSource(entry.reference, activeFile, activeDiff)
        : null,
    [activeDiff, activeFile, entry.reference],
  )
  const expandResetKey = `${repoPath}\0${stashKey}\0${entry.reference}\0${ignoreWhitespace ? '1' : '0'}`
  const { entries: expandedEntries, expandGap } = useDiffContextExpand(expandResetKey, repoPath)
  const expandedContext = activeFileKey ? (expandedEntries.get(activeFileKey) ?? null) : null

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

  const canSearchDiff = Boolean(
    activeFile &&
      activeDiff &&
      !activeDiff.isBinary &&
      !activeDiff.tooLarge &&
      !showImage &&
      rowCount > 0,
  )
  const find = useDiffFindController({
    diffMode,
    unifiedRows,
    splitRows,
    resetKey: `${expandResetKey}\0${activeFileKey}`,
    enabled: isVisible && canSearchDiff,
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
  }, [activeFileKey, stashKey, diffMode])

  const splitScrollKey = `stash-dedicated:${stashKey}:${activeFileKey}:${diffMode}`
  const { getInitialScrollLeft, handleCodeScroll, handleCodeWheel } = useSyncedCodeScroll(
    singleScrollRef,
    splitScrollKey,
  )

  const drawerVirtualizer = useVirtualizer({
    count: stashFiles.length,
    getScrollElement: () => drawerScrollRef.current,
    estimateSize: (idx) => {
      const item = stashFiles[idx]
      if (!item) return 34
      return formatCommitFileDisplay(item).dirPath ? 48 : 34
    },
    overscan: 12,
  })

  useEffect(() => {
    if (drawerOpen && stashFiles.length > 0 && safeIndex >= 0) {
      drawerVirtualizer.scrollToIndex(safeIndex, { align: 'auto' })
    }
  }, [drawerOpen, drawerVirtualizer, safeIndex, stashFiles.length])

  useEffect(() => {
    if (!isVisible) return

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || hasOpenDialog()) return

      if (event.key === 'Escape') {
        event.preventDefault()
        if (find.open) {
          find.closeFind()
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

      const fileDelta = shortcuts.matches('reviewNextFile', event)
        ? 1
        : shortcuts.matches('reviewPrevFile', event)
          ? -1
          : 0
      if (fileDelta !== 0) {
        if (stashFiles.length === 0) return
        event.preventDefault()
        const nextIdx = Math.max(0, Math.min(stashFiles.length - 1, safeIndex + fileDelta))
        if (nextIdx !== safeIndex) {
          onFileIndexChange(nextIdx)
        }
        return
      }

      if (stashes.length > 1) {
        const stashDelta = shortcuts.matches('historyNextCommit', event)
          ? 1
          : shortcuts.matches('historyPrevCommit', event)
            ? -1
            : 0
        if (stashDelta !== 0) {
          event.preventDefault()
          const currentPos = stashPos < 0 ? 0 : stashPos
          const nextPos = Math.max(0, Math.min(stashes.length - 1, currentPos + stashDelta))
          const nextStash = stashes[nextPos]
          if (nextStash && nextStash.reference !== entry.reference) {
            onFileIndexChange(0)
            onSelectStash(nextStash)
          }
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [
    entry.reference,
    find.closeFind,
    find.open,
    isVisible,
    onClose,
    onFileIndexChange,
    onSelectStash,
    safeIndex,
    shortcuts,
    stashFiles.length,
    stashPos,
    stashes,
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
  const prevStashTooltip = appendShortcutHint(
    t('stash.review.prevStashTooltip'),
    shortcuts.format('historyPrevCommit'),
    locale,
  )
  const nextStashTooltip = appendShortcutHint(
    t('stash.review.nextStashTooltip'),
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

  const toggleSvgSource = (fileKey: string, showSource: boolean) => {
    setSvgSourceState((prev) => {
      const base = prev.key === stashKey ? prev.paths : new Set<string>()
      const next = new Set(base)
      if (showSource) {
        next.add(fileKey)
      } else {
        next.delete(fileKey)
      }
      return { key: stashKey, paths: next }
    })
  }

  const stepStash = (delta: -1 | 1) => {
    if (stashes.length <= 1) return
    const currentPos = stashPos < 0 ? 0 : stashPos
    const nextPos = Math.max(0, Math.min(stashes.length - 1, currentPos + delta))
    const nextStash = stashes[nextPos]
    if (nextStash && nextStash.reference !== entry.reference) {
      onFileIndexChange(0)
      onSelectStash(nextStash)
    }
  }

  const renderCanvas = () => {
    if (!activeFile) {
      return (
        <div className="flex flex-1 items-center justify-center p-6">
          <span className="type-compact text-[var(--text-tertiary)]">
            {loadingStashFiles
              ? t('workspace.changes.loading')
              : t('stash.review.noFiles')}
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
            {activeFile.isUntracked && (
              <CapsuleBadge variant="subtle">{t('stash.review.untrackedBadge')}</CapsuleBadge>
            )}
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
                onChange={(next) => toggleSvgSource(activeFileKey, next === 'source')}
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

            <Button
              variant="secondary"
              size="sm"
              className="h-7 px-2.5 type-meta"
              disabled={mutating}
              leftIcon={<RotateCcw className="h-3 w-3" strokeWidth={1.65} />}
              onClick={() => onRequestRestoreFile(entry, activeFile)}
            >
              {t('stash.restoreFile.action')}
            </Button>

            <span className="type-meta-mono tabular-nums text-[var(--text-quaternary)]">
              {safeIndex + 1} / {stashFiles.length}
            </span>

            <Tooltip content={prevFileTooltip} side="bottom">
              <Button
                variant="secondary"
                size="icon-sm"
                className="h-7 w-7"
                disabled={safeIndex <= 0}
                aria-label={prevFileTooltip}
                onClick={() => onFileIndexChange(Math.max(0, safeIndex - 1))}
              >
                <ChevronLeft className="h-3.5 w-3.5" strokeWidth={1.65} />
              </Button>
            </Tooltip>

            <Tooltip content={nextFileTooltip} side="bottom">
              <Button
                variant="secondary"
                size="icon-sm"
                className="h-7 w-7"
                disabled={safeIndex >= stashFiles.length - 1}
                aria-label={nextFileTooltip}
                onClick={() => onFileIndexChange(Math.min(stashFiles.length - 1, safeIndex + 1))}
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
            {find.open && canSearchDiff && (
              <div className="absolute right-3 top-3 z-20">
                <DiffFindBar
                  query={find.query}
                  caseSensitive={find.caseSensitive}
                  activeIndex={find.activeIndex}
                  totalMatches={find.totalMatches}
                  focusToken={find.focusToken}
                  onQueryChange={find.setQuery}
                  onCaseSensitiveChange={find.setCaseSensitive}
                  onNext={find.goNext}
                  onPrev={find.goPrev}
                  onClose={find.closeFind}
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
                  {t('stash.review.loadingDiff')}
                </span>
              </div>
            ) : diffState.status === 'error' ? (
              <div className="flex flex-1 items-center justify-center p-6">
                <EmptyState
                  variant="embedded"
                  eyebrow="ERROR"
                  title={t('stash.review.loadFailed')}
                  description={diffState.message}
                  action={
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => retryFile(activeFile)}
                    >
                      {t('stash.review.retry')}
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
                  description={t('stash.review.emptyDiff')}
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
                                void expandGap({
                                  fileKey: activeFileKey,
                                  source: contextSource,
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
                            findHighlight={find.getUnifiedHighlight(vItem.index)}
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
                              void expandGap({
                                fileKey: activeFileKey,
                                source: contextSource,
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
                          leftFindHighlight={find.getSplitHighlight(vItem.index, 'left')}
                          rightFindHighlight={find.getSplitHighlight(vItem.index, 'right')}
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
      {/* 52px 专职储藏审阅顶栏 */}
      <header className="flex h-[52px] shrink-0 items-center justify-between gap-3 border-b border-[var(--border)] bg-[var(--bg)] px-4">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <Button
            variant="secondary"
            size="sm"
            onClick={onClose}
            leftIcon={<ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.65} />}
            className="h-7 shrink-0 px-2.5 type-meta font-medium"
          >
            <span>{t('stash.review.backToWorkspace')}</span>
            <Kbd className="h-[18px] min-w-[18px] px-1 py-0 leading-none">Esc</Kbd>
          </Button>

          <span aria-hidden="true" className="h-4 w-px shrink-0 bg-[var(--border)]" />

          <CapsuleBadge variant="subtle" mono className="shrink-0">
            {entry.reference}
          </CapsuleBadge>

          <span className="type-body-medium min-w-0 truncate text-[var(--text-primary)]">
            {entry.message}
          </span>

          {entry.branch && (
            <span className="type-meta-mono hidden shrink-0 truncate max-w-[140px] text-[var(--text-tertiary)] md:inline">
              {entry.branch}
            </span>
          )}

          {entry.createdAt > 0 && (
            <span className="type-meta-mono hidden shrink-0 text-[var(--text-quaternary)] lg:inline">
              {formatRelativeTime(entry.createdAt, locale)}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {stashes.length > 1 && (
            <>
              <Tooltip content={prevStashTooltip} side="bottom">
                <Button
                  variant="secondary"
                  size="icon-sm"
                  className="h-7 w-7"
                  disabled={stashPos <= 0}
                  aria-label={prevStashTooltip}
                  onClick={() => stepStash(-1)}
                >
                  <ChevronLeft className="h-3.5 w-3.5" strokeWidth={1.65} />
                </Button>
              </Tooltip>

              <Tooltip content={nextStashTooltip} side="bottom">
                <Button
                  variant="secondary"
                  size="icon-sm"
                  className="h-7 w-7"
                  disabled={stashPos < 0 || stashPos >= stashes.length - 1}
                  aria-label={nextStashTooltip}
                  onClick={() => stepStash(1)}
                >
                  <ChevronRight className="h-3.5 w-3.5" strokeWidth={1.65} />
                </Button>
              </Tooltip>
            </>
          )}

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

          {canSearchDiff && (
            <Tooltip content={findTooltip} side="bottom">
              <Button
                variant={find.open ? 'secondary' : 'ghost'}
                size="icon-sm"
                aria-pressed={find.open}
                aria-label={findTooltip}
                onClick={find.openFind}
                className="h-7 w-7"
              >
                <Search className="h-3.5 w-3.5" strokeWidth={1.65} />
              </Button>
            </Tooltip>
          )}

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

          <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-[var(--border)]" />

          <Button
            variant="secondary"
            size="sm"
            className="h-7 px-2.5 type-meta"
            disabled={mutating}
            leftIcon={<Play className="h-3 w-3" strokeWidth={1.65} />}
            onClick={() => void onApply(entry.reference)}
          >
            {t('stash.apply')}
          </Button>

          <Button
            variant="primary"
            size="sm"
            className="h-7 px-2.5 type-meta"
            disabled={mutating}
            leftIcon={<ArrowDownToLine className="h-3 w-3" strokeWidth={1.65} />}
            onClick={() => void onPop(entry.reference)}
          >
            {t('stash.pop')}
          </Button>

          <Tooltip content={t('stash.menu.createBranch')} side="bottom">
            <Button
              variant="secondary"
              size="sm"
              className="h-7 px-2.5 type-meta"
              disabled={mutating}
              leftIcon={<GitBranchPlus className="h-3 w-3" strokeWidth={1.65} />}
              onClick={() => onRequestCreateBranch(entry)}
            >
              {t('workspace.history.createBranchAction')}
            </Button>
          </Tooltip>

          <Tooltip content={t('stash.drop')} side="bottom">
            <Button
              variant="destructive"
              size="icon-sm"
              className="h-7 w-7"
              disabled={mutating}
              aria-label={t('stash.drop')}
              onClick={() => onRequestDrop(entry)}
            >
              <Trash2 className="h-3.5 w-3.5" strokeWidth={1.65} />
            </Button>
          </Tooltip>
        </div>
      </header>

      {/* 主审阅区：可折叠 256px 文件清单 + 单文件画布 */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {drawerOpen && (
          <aside
            aria-label={t('stash.review.fileListAria')}
            className="flex w-[240px] shrink-0 flex-col border-r border-[var(--border)] bg-[var(--bg)] max-sm:absolute max-sm:inset-y-0 max-sm:left-0 max-sm:z-30 max-sm:shadow-[var(--shadow-elevated)] lg:w-[256px]"
          >
            <div className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-3.5">
              <span className="type-compact-medium text-[var(--text-primary)]">
                {t('stash.review.filesCount', { count: stashFiles.length })}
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
              {loadingStashFiles && stashFiles.length === 0 ? (
                <div className="py-8 text-center">
                  <span className="type-meta text-[var(--text-tertiary)]">
                    {t('workspace.changes.loading')}
                  </span>
                </div>
              ) : stashFiles.length === 0 ? (
                <div className="py-8 text-center">
                  <span className="type-meta text-[var(--text-tertiary)]">
                    {t('stash.review.noFiles')}
                  </span>
                </div>
              ) : (
                <div
                  className="relative w-full"
                  style={{ height: `${drawerVirtualizer.getTotalSize()}px` }}
                >
                  {drawerVirtualizer.getVirtualItems().map((vItem) => {
                    const item = stashFiles[vItem.index]
                    if (!item) return null
                    const { fileName, dirPath, fullPath } = formatCommitFileDisplay(item)
                    const active = vItem.index === safeIndex
                    const statusColor =
                      STATUS_BADGE_CLASSES[item.status] ?? 'text-[var(--text-tertiary)]'
                    const fileIsImage = isImagePath(item.path)
                    const fileIsBinary = isBinaryCommitFile(item)
                    const hasFileStats = item.additions !== null || item.deletions !== null

                    return (
                      <div
                        key={stashFileDiffKey(item)}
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
                          onClick={() => onFileIndexChange(vItem.index)}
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

        {renderCanvas()}
      </div>
    </motion.section>
  )
}
