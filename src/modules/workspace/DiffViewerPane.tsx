import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  Archive,
  Check,
  ChevronLeft,
  ClipboardCopy,
  Code2,
  Copy,
  FolderOpen,
  GitCommitHorizontal,
  History,
  Maximize2,
  Search,
  UserCheck,
} from 'lucide-react'
import {
  Button,
  CapsuleBadge,
  EmptyState,
  Eyebrow,
  Tooltip,
  hasOpenDialog,
} from '@/components/ui'
import { resolvePreferredEditor, useExternalTools } from '@/lib/external-tools'
import { useI18n } from '@/lib/i18n'
import { appendShortcutHint, useShortcuts } from '@/lib/shortcuts'
import type { ConflictResolution, DiffHunk, FileDiff, StatusFile } from '@/lib/tauri'
import { codeRowHeight, useTheme } from '@/lib/theme'
import { cn } from '@/lib/utils'
import {
  ConflictResolverCanvas,
  useConflictFile,
} from './ConflictResolverCanvas'
import { resolveWorkingContextSource } from './diff-context-expand'
import {
  DiffDisplayOptionsPopover,
  DiffFileMetaBadges,
  IgnoreWhitespaceLockBanner,
} from './DiffDisplayOptions'
import { DiffFindBar } from './DiffFindBar'
import {
  buildSplitRows,
  buildUnifiedRows,
} from './diff-helpers'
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
  UnifiedLineRow,
  WorkingHunkHeaderRow,
  useSyncedCodeScroll,
} from './diff-rows'
import { useDiffContextExpand, useDiffFindController } from './useDiffEnhancements'
import type { FileHistoryDisplayMode } from './file-history-helpers'
import { detectLanguage } from './syntax'
import { isVectorImage, type ImageSourcePair } from './image-helpers'
import { ImageCompareCanvas, useImageCompareMode, type ImageNav } from './ImageCompareCanvas'
import { SegmentedControl } from './ImagePreviewParts'

export type DiffViewMode = 'unified' | 'split'

export type DiffFileDescriptor = Pick<
  StatusFile,
  'path' | 'origPath' | 'status' | 'staged' | 'worktreeStamp'
>

export interface DiffViewerPaneProps {
  repoPath: string
  contextKey?: string
  readOnly?: boolean
  shortcutsEnabled?: boolean
  selectedFile: DiffFileDescriptor | null
  diff: FileDiff | null
  loading: boolean
  mutating: boolean
  diffMode: DiffViewMode
  ignoreWhitespace?: boolean
  wordWrap?: boolean
  isCleanWorkspace?: boolean
  cleanBranchLabel?: string
  cleanHeadShortHash?: string | null
  cleanStashCount?: number
  onDiffModeChange: (mode: DiffViewMode) => void
  onIgnoreWhitespaceChange?: (next: boolean) => void
  onWordWrapChange?: (next: boolean) => void
  onOpenHistory?: () => void
  onOpenStashes?: () => void
  onStageFile?: (path: string) => void
  onUnstageFile?: (path: string) => void
  onRequestDiscardFile?: (file: StatusFile) => void
  onStageHunk?: (diff: FileDiff, hunk: DiffHunk) => void
  onUnstageHunk?: (diff: FileDiff, hunk: DiffHunk) => void
  onRequestDiscardHunk?: (diff: FileDiff, hunk: DiffHunk) => void
  onStageLines?: (patch: LinePatchPayload) => void
  onUnstageLines?: (patch: LinePatchPayload) => void
  onRequestDiscardLines?: (patch: LinePatchPayload) => void
  onResolveConflict?: (path: string, resolution: ConflictResolution) => void
  onSaveResolvedConflict?: (path: string, content: string) => Promise<void>
  onOpenInEditor?: (filePath: string, line?: number, toolId?: string) => void
  onOpenInTerminal?: (dirPath: string) => void
  onCopyPath: (path: string) => void
  onRevealPath: (path: string) => void
  onOpenDedicatedReview?: () => void
  onOpenFileHistory?: (filePath: string, mode: FileHistoryDisplayMode) => void
  onCopyFileDiff?: (file: DiffFileDescriptor) => void
  /** 选中文件为图片时的前后版本来源，存在时以图片画布替代文本 Diff */
  imageSources?: ImageSourcePair | null
  imageNav?: ImageNav | null
  onBackToGallery?: () => void
}

function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

function renderMonoSegment(template: string, token: string, value: string): ReactNode {
  const idx = template.indexOf(token)
  if (idx === -1) return template
  return (
    <>
      {template.slice(0, idx)}
      <span className="font-mono text-[var(--text-secondary)]">{value}</span>
      {template.slice(idx + token.length)}
    </>
  )
}

/**
 * 右栏 Diff 审阅画布：
 * 默认统一视图（Unified），支持一键切换分栏视图（Split）与文件/Hunk 级操作，内置虚拟滚动与词级高亮。
 */
export function DiffViewerPane({
  repoPath,
  contextKey,
  readOnly = false,
  shortcutsEnabled = true,
  selectedFile,
  diff,
  loading,
  mutating,
  diffMode,
  ignoreWhitespace: controlledIgnoreWhitespace,
  wordWrap: controlledWordWrap,
  isCleanWorkspace = false,
  cleanBranchLabel,
  cleanHeadShortHash,
  cleanStashCount = 0,
  onDiffModeChange,
  onIgnoreWhitespaceChange,
  onWordWrapChange,
  onOpenHistory,
  onOpenStashes,
  onStageFile,
  onUnstageFile,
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
  onOpenDedicatedReview,
  onOpenFileHistory,
  onCopyFileDiff,
  imageSources = null,
  imageNav = null,
  onBackToGallery,
}: DiffViewerPaneProps) {
  const { locale, t } = useI18n()
  const shortcuts = useShortcuts()
  const { codeFontSize } = useTheme()
  const [localIgnoreWhitespace, setLocalIgnoreWhitespace] = useState(false)
  const [localWordWrap, setLocalWordWrap] = useState(false)
  const ignoreWhitespace = controlledIgnoreWhitespace ?? localIgnoreWhitespace
  const wordWrap = controlledWordWrap ?? localWordWrap
  const handleIgnoreWhitespaceChange = onIgnoreWhitespaceChange ?? setLocalIgnoreWhitespace
  const handleWordWrapChange = onWordWrapChange ?? setLocalWordWrap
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
  const scrollRef = useRef<HTMLDivElement>(null)
  const splitScrollResetKey = `${contextKey ?? ''}:${diff?.path ?? ''}:${diff?.staged ? 1 : 0}:${diffMode}`
  const { getInitialScrollLeft, handleCodeScroll, handleCodeWheel } = useSyncedCodeScroll(
    scrollRef,
    splitScrollResetKey,
  )
  const [compareMode, setCompareMode] = useImageCompareMode()
  const [svgShowSource, setSvgShowSource] = useState(false)
  const [lineSelections, setLineSelections] = useState<LineSelectionMap>(() => new Map())
  const isSvg = selectedFile ? isVectorImage(selectedFile.path) : false
  const isConflicted = !readOnly && selectedFile?.status === 'U'
  const {
    data: conflictData,
    loading: loadingConflict,
    canBlockResolve,
    externalEditDetected,
  } = useConflictFile(repoPath, selectedFile, !readOnly && Boolean(onSaveResolvedConflict))
  const showConflictBlockResolver = Boolean(
    isConflicted &&
      conflictData &&
      (canBlockResolve || externalEditDetected) &&
      onSaveResolvedConflict,
  )
  const showImage = Boolean(selectedFile && imageSources && !(isSvg && svgShowSource))
  const canCompareImages = Boolean(imageSources?.before && imageSources?.after)

  const lineSelectionEnabled = useMemo(
    () =>
      canSelectLinesInDiff(diff, {
        readOnly,
        fileStatus: selectedFile?.status,
        ignoreWhitespace,
      }),
    [diff, ignoreWhitespace, readOnly, selectedFile?.status],
  )
  const patchLockedByWhitespace = Boolean(
    !readOnly && ignoreWhitespace && diff && !diff.isUntracked && selectedFile?.status !== 'U',
  )
  const fileSelectionKey = useMemo(
    () =>
      diff
        ? `${contextKey ?? ''}:${diff.staged ? 'staged' : 'unstaged'}:${diff.path}`
        : '',
    [contextKey, diff],
  )
  const hunksById = useMemo(
    () => new Map((diff?.hunks ?? []).map((hunk) => [hunk.id, hunk])),
    [diff],
  )
  const validHunkSignatures = useMemo(() => {
    const map = new Map<string, string>()
    if (lineSelectionEnabled && diff) {
      for (const hunk of diff.hunks) {
        map.set(makeHunkSelectionKey(fileSelectionKey, hunk.id), hunk.rawPatch)
      }
    }
    return map
  }, [diff, fileSelectionKey, lineSelectionEnabled])

  useEffect(() => {
    setLineSelections((prev) => pruneStaleLineSelections(prev, validHunkSignatures))
  }, [validHunkSignatures])

  const hasActiveLineSelection = useMemo(
    () => hasAnyActiveLineSelection(lineSelections, validHunkSignatures),
    [lineSelections, validHunkSignatures],
  )

  useEffect(() => {
    if (!shortcutsEnabled || !hasActiveLineSelection) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || hasOpenDialog()) return
      if (event.key === 'Escape') {
        event.preventDefault()
        setLineSelections(new Map())
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [hasActiveLineSelection, shortcutsEnabled])

  const handleToggleLine = (hunkId: string, lineIndex: number, shiftKey: boolean) => {
    if (!lineSelectionEnabled) return
    const hunk = hunksById.get(hunkId)
    if (!hunk) return
    const selectionKey = makeHunkSelectionKey(fileSelectionKey, hunkId)
    setLineSelections((prev) =>
      toggleHunkLineSelection({
        selections: prev,
        selectionKey,
        hunk,
        lineIndex,
        shiftKey,
      }),
    )
  }

  const handleApplySelectedLines = (hunk: DiffHunk, action: 'stage' | 'unstage' | 'discard') => {
    if (!diff || !lineSelectionEnabled) return
    const selectionKey = makeHunkSelectionKey(fileSelectionKey, hunk.id)
    const selected = getValidHunkSelection(lineSelections, selectionKey, hunk)
    const patch = buildLinePatch(diff, hunk, selected, action)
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
    () => (diff ? detectLanguage(diff.path) : selectedFile ? detectLanguage(selectedFile.path) : null),
    [diff, selectedFile],
  )

  const contextSource = useMemo(
    () =>
      !readOnly && selectedFile && diff ? resolveWorkingContextSource(selectedFile, diff) : null,
    [diff, readOnly, selectedFile],
  )
  const contextResetKey = `${repoPath}\0${contextKey ?? ''}\0${fileSelectionKey}\0${ignoreWhitespace ? '1' : '0'}`
  const { entries: expandedEntries, expandGap } = useDiffContextExpand(contextResetKey, repoPath)
  const expandedContext = fileSelectionKey ? (expandedEntries.get(fileSelectionKey) ?? null) : null

  const unifiedRows = useMemo(
    () =>
      diff && diffMode === 'unified'
        ? buildUnifiedRows(diff, {
            supportsContextExpand: Boolean(contextSource),
            expandedContext,
          })
        : [],
    [contextSource, diff, diffMode, expandedContext],
  )

  const splitRows = useMemo(
    () =>
      diff && diffMode === 'split'
        ? buildSplitRows(diff, {
            supportsContextExpand: Boolean(contextSource),
            expandedContext,
          })
        : [],
    [contextSource, diff, diffMode, expandedContext],
  )

  const rowCount = diffMode === 'unified' ? unifiedRows.length : splitRows.length

  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollRef.current,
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
    virtualizer.measure()
  }, [virtualizer, lineHeight, wordWrap, diffMode, rowCount])

  const canSearchDiff = Boolean(
    selectedFile &&
      diff &&
      !diff.isBinary &&
      !diff.tooLarge &&
      !showImage &&
      !showConflictBlockResolver &&
      rowCount > 0,
  )
  const find = useDiffFindController({
    diffMode,
    unifiedRows,
    splitRows,
    resetKey: contextResetKey,
    enabled: shortcutsEnabled && canSearchDiff,
    scrollToRow: (rowIndex) => {
      virtualizer.scrollToIndex(rowIndex, { align: 'center' })
    },
  })

  const findTooltip = appendShortcutHint(
    t('diff.find.openTooltip'),
    shortcuts.format('diffFind'),
    locale,
  )

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0
    }
  }, [contextKey, diff?.path, diff?.staged, diffMode])

  const displayPath = useMemo(() => {
    if (!selectedFile) return ''
    const orig = diff?.origPath ?? selectedFile.origPath
    if (orig && orig !== selectedFile.path) {
      return `${orig} → ${selectedFile.path}`
    }
    return selectedFile.path
  }, [selectedFile, diff?.origPath])

  const fullFilePath = selectedFile ? `${repoPath}/${selectedFile.path}` : repoPath

  const cleanDescription = useMemo<ReactNode>(() => {
    if (readOnly || !isCleanWorkspace) return null
    const segments: ReactNode[] = []
    if (cleanBranchLabel) {
      segments.push(
        <span key="branch">
          {renderMonoSegment(t('workspace.changes.cleanOnBranch', { branch: '{branch}' }), '{branch}', cleanBranchLabel)}
        </span>,
      )
    }
    if (cleanHeadShortHash) {
      segments.push(
        <span key="commit">
          {renderMonoSegment(t('workspace.changes.cleanLatestCommit', { hash: '{hash}' }), '{hash}', cleanHeadShortHash)}
        </span>,
      )
    }
    if (cleanStashCount > 0) {
      segments.push(
        <span key="stash">
          {t('workspace.changes.cleanStashHint', { count: cleanStashCount })}
        </span>,
      )
    }
    if (segments.length === 0) {
      return t('workspace.changes.cleanDesc')
    }
    return segments.reduce<ReactNode[]>((acc, item, idx) => {
      if (idx > 0) {
        acc.push(
          <span key={`sep-${idx}`} aria-hidden="true" className="mx-1.5 text-[var(--text-quaternary)]">
            ·
          </span>,
        )
      }
      acc.push(item)
      return acc
    }, [])
  }, [readOnly, isCleanWorkspace, cleanBranchLabel, cleanHeadShortHash, cleanStashCount, t])

  const renderHunkRow = (hunk: DiffHunk, borderTop = true) => {
    if (!selectedFile) return null
    const selectionKey = makeHunkSelectionKey(fileSelectionKey, hunk.id)
    const selectedIndices = lineSelectionEnabled
      ? getValidHunkSelection(lineSelections, selectionKey, hunk)
      : new Set<number>()
    const stats = lineSelectionEnabled
      ? getHunkSelectionStats(hunk, selectedIndices)
      : null

    return (
      <WorkingHunkHeaderRow
        diff={diff}
        hunk={hunk}
        file={selectedFile}
        readOnly={readOnly}
        patchLocked={patchLockedByWhitespace}
        mutating={mutating}
        borderTop={borderTop}
        lineSelection={
          stats && stats.total > 0
            ? {
                stats,
                onSelectAll: () =>
                  setLineSelections((prev) => selectAllLinesInHunk(prev, selectionKey, hunk)),
                onClear: () =>
                  setLineSelections((prev) => clearHunkLineSelection(prev, selectionKey)),
                onStageSelected: () => handleApplySelectedLines(hunk, 'stage'),
                onUnstageSelected: () => handleApplySelectedLines(hunk, 'unstage'),
                onRequestDiscardSelected: () => handleApplySelectedLines(hunk, 'discard'),
              }
            : null
        }
        onStageFilePath={onStageFile}
        onStageHunk={onStageHunk}
        onUnstageHunk={onUnstageHunk}
        onRequestDiscardFile={onRequestDiscardFile}
        onRequestDiscardHunk={onRequestDiscardHunk}
      />
    )
  }

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--bg)] px-4 pb-4 sm:px-5 sm:pb-5">
      {/* 文件头工具栏 */}
      <div className="flex min-h-[52px] shrink-0 flex-wrap items-center justify-between gap-2 px-1 py-2">
        {selectedFile ? (
          <div className="flex min-w-[140px] flex-1 items-center gap-2">
            {onBackToGallery && (
              <>
                <Tooltip content={t('workspace.gallery.backTooltip')} side="bottom">
                  <button
                    type="button"
                    onClick={onBackToGallery}
                    className="type-meta focus-ring inline-flex h-7 shrink-0 items-center gap-0.5 rounded-[var(--radius-sm)] pl-1 pr-2 text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" strokeWidth={1.65} />
                    {t('workspace.gallery.back')}
                  </button>
                </Tooltip>
                <span aria-hidden="true" className="h-4 w-px shrink-0 bg-[var(--border)]" />
              </>
            )}
            <span className="type-code min-w-0 truncate text-[var(--text-primary)]">
              {displayPath}
            </span>

            {!readOnly && selectedFile.staged && (
              <CapsuleBadge variant="success">{t('workspace.diff.stagedBadge')}</CapsuleBadge>
            )}
            {!readOnly && selectedFile.status === '?' && (
              <CapsuleBadge variant="subtle">{t('workspace.diff.untrackedBadge')}</CapsuleBadge>
            )}
            {isConflicted && (
              <CapsuleBadge variant={externalEditDetected ? 'success' : 'danger'}>
                {externalEditDetected
                  ? t('workspace.conflict.externalEditBadge')
                  : t('workspace.diff.conflictBadge')}
              </CapsuleBadge>
            )}

            {diff && !diff.isBinary && !diff.tooLarge && !showImage && !showConflictBlockResolver && (
              <>
                <span className="type-meta-mono flex shrink-0 items-center gap-1.5 tabular-nums">
                  <span className="text-[var(--success)]">+{diff.additions}</span>
                  <span className="text-[var(--danger)]">-{diff.deletions}</span>
                </span>
                <DiffFileMetaBadges diff={diff} />
              </>
            )}
          </div>
        ) : (
          <span className="type-meta-mono truncate text-[var(--text-tertiary)]">
            {repoPath}
          </span>
        )}

        <div className="flex max-w-full flex-wrap items-center gap-2">
          {!readOnly && !isConflicted && selectedFile && (
            <div className="flex items-center gap-1.5">
              {selectedFile.staged ? (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={mutating}
                  onClick={() => onUnstageFile?.(selectedFile.path)}
                >
                  {t('workspace.diff.unstage')}
                </Button>
              ) : (
                <>
                  <Button
                    variant="destructive"
                    size="sm"
                    disabled={mutating}
                    className="border-[var(--border)]"
                    onClick={() => onRequestDiscardFile?.(selectedFile)}
                  >
                    {t('workspace.diff.discard')}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={mutating}
                    onClick={() => onStageFile?.(selectedFile.path)}
                  >
                    {t('workspace.diff.stage')}
                  </Button>
                </>
              )}
            </div>
          )}

          {/* 图片：SVG 预览 / 源码切换与并排 / 滑动 / 叠加对比模式 */}
          {selectedFile && imageSources && isSvg && (
            <SegmentedControl
              ariaLabel={t('workspace.image.svgAria')}
              value={svgShowSource ? 'source' : 'preview'}
              onChange={(next) => setSvgShowSource(next === 'source')}
              options={[
                { value: 'preview', label: t('workspace.image.preview') },
                { value: 'source', label: t('workspace.image.source') },
              ]}
            />
          )}
          {showImage && canCompareImages && (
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

          {/* Unified / Split 胶囊分段开关（仅选中非冲突块裁决的文本文件时展示） */}
          {selectedFile && !showImage && !showConflictBlockResolver && (
            <>
              <div
                role="group"
                aria-label={t('workspace.diff.viewModeAria')}
                className="inline-flex h-8 items-center gap-0.5 rounded-[var(--radius-pill)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-0.5"
              >
                {(['unified', 'split'] as const).map((modeOption) => {
                  const active = diffMode === modeOption
                  return (
                    <button
                      key={modeOption}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onDiffModeChange(modeOption)}
                      className={cn(
                        'type-meta focus-ring inline-flex h-6 items-center justify-center rounded-[var(--radius-pill)] px-2.5 cursor-pointer',
                        'transition-[color,background-color,border-color] duration-150',
                        active
                          ? 'border border-[var(--border-hover)] bg-[var(--surface)] font-medium text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                          : 'border border-transparent text-[var(--text-tertiary)] hover:text-[var(--text-primary)]',
                      )}
                    >
                      {modeOption === 'unified'
                        ? t('workspace.diff.unified')
                        : t('workspace.diff.split')}
                    </button>
                  )
                })}
              </div>

              {canSearchDiff && (
                <Tooltip content={findTooltip} side="bottom">
                  <Button
                    variant={find.open ? 'secondary' : 'ghost'}
                    size="icon-sm"
                    aria-pressed={find.open}
                    aria-label={findTooltip}
                    onClick={find.openFind}
                  >
                    <Search className="h-3.5 w-3.5" strokeWidth={1.65} />
                  </Button>
                </Tooltip>
              )}

              <DiffDisplayOptionsPopover
                ignoreWhitespace={ignoreWhitespace}
                wordWrap={wordWrap}
                onIgnoreWhitespaceChange={handleIgnoreWhitespaceChange}
                onWordWrapChange={handleWordWrapChange}
              />
            </>
          )}

          {selectedFile && selectedFile.status !== '?' && onOpenFileHistory && (
            <>
              <Tooltip content={t('workspace.diff.fileHistoryAction')} side="bottom">
                <Button
                  variant="secondary"
                  size="icon-sm"
                  aria-label={t('workspace.diff.fileHistoryAction')}
                  onClick={() => onOpenFileHistory(selectedFile.path, 'history')}
                >
                  <History className="h-3.5 w-3.5" strokeWidth={1.65} />
                </Button>
              </Tooltip>
              <Tooltip content={t('workspace.diff.fileBlameAction')} side="bottom">
                <Button
                  variant="secondary"
                  size="icon-sm"
                  aria-label={t('workspace.diff.fileBlameAction')}
                  onClick={() => onOpenFileHistory(selectedFile.path, 'blame')}
                >
                  <UserCheck className="h-3.5 w-3.5" strokeWidth={1.65} />
                </Button>
              </Tooltip>
            </>
          )}

          {selectedFile && !showImage && !diff?.isBinary && onCopyFileDiff && (
            <Tooltip content={t('patch.copyFileDiff')} side="bottom">
              <Button
                variant="secondary"
                size="icon-sm"
                aria-label={t('patch.copyFileDiff')}
                onClick={() => onCopyFileDiff(selectedFile)}
              >
                <ClipboardCopy className="h-3.5 w-3.5" strokeWidth={1.65} />
              </Button>
            </Tooltip>
          )}

          {selectedFile && selectedFile.status !== 'D' && onOpenInEditor && !showConflictBlockResolver && (
            <Tooltip
              content={t('externalTools.openInEditor', { editor: preferredEditor.name })}
              side="bottom"
            >
              <Button
                variant="secondary"
                size="icon-sm"
                aria-label={t('externalTools.openInEditor', { editor: preferredEditor.name })}
                onClick={() => onOpenInEditor(fullFilePath)}
              >
                <Code2 className="h-3.5 w-3.5" strokeWidth={1.65} />
              </Button>
            </Tooltip>
          )}

          <Tooltip content={t('topbar.copyPath')} side="bottom">
            <Button
              variant="secondary"
              size="icon-sm"
              aria-label={t('topbar.copyPath')}
              onClick={() => onCopyPath(fullFilePath)}
            >
              <Copy className="h-3.5 w-3.5" strokeWidth={1.65} />
            </Button>
          </Tooltip>
          <Tooltip content={t('topbar.revealInFinder')} side="bottom">
            <Button
              variant="secondary"
              size="icon-sm"
              aria-label={t('topbar.revealInFinder')}
              onClick={() => onRevealPath(fullFilePath)}
            >
              <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.65} />
            </Button>
          </Tooltip>
          {!readOnly && selectedFile && onOpenDedicatedReview && (
            <Tooltip content={t('workspace.diff.expandReviewTooltip')} side="bottom">
              <Button
                variant="secondary"
                size="sm"
                aria-label={t('workspace.diff.expandReviewAction')}
                leftIcon={<Maximize2 className="h-3.5 w-3.5" strokeWidth={1.65} />}
                onClick={onOpenDedicatedReview}
                className="w-8 gap-0 px-0 xl:w-auto xl:gap-1.5 xl:px-2.5"
              >
                <span className="hidden xl:inline">{t('workspace.diff.expandReviewAction')}</span>
              </Button>
            </Tooltip>
          )}
        </div>
      </div>

      {/* Diff 审阅主容器（16px 圆角 + surface-raised + 1px border） */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface-raised)]">
        {patchLockedByWhitespace && !showConflictBlockResolver && !showImage && (
          <IgnoreWhitespaceLockBanner
            onDisable={() => handleIgnoreWhitespaceChange(false)}
          />
        )}
        <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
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
        {isConflicted &&
          !showConflictBlockResolver &&
          !(loadingConflict && !conflictData) &&
          selectedFile &&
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
                  onClick={() => onResolveConflict(selectedFile.path, 'ours')}
                >
                  {t('workspace.diff.resolveOurs')}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={mutating}
                  onClick={() => onResolveConflict(selectedFile.path, 'theirs')}
                >
                  {t('workspace.diff.resolveTheirs')}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={mutating}
                  leftIcon={<Check className="h-3.5 w-3.5" strokeWidth={1.85} />}
                  onClick={() => onResolveConflict(selectedFile.path, 'mark-resolved')}
                >
                  {t('workspace.diff.markResolved')}
                </Button>
              </div>
            </div>
          )}

        {!selectedFile ? (
          <div className="flex flex-1 items-center justify-center p-6">
            {!readOnly && isCleanWorkspace ? (
              <EmptyState
                variant="embedded"
                eyebrow="CLEAN"
                title={t('workspace.changes.cleanTitle')}
                description={cleanDescription}
                action={
                  (onOpenHistory || (cleanStashCount > 0 && onOpenStashes)) && (
                    <>
                      {onOpenHistory && (
                        <Button
                          variant="secondary"
                          size="sm"
                          leftIcon={
                            <GitCommitHorizontal className="h-3.5 w-3.5" strokeWidth={1.65} />
                          }
                          onClick={onOpenHistory}
                        >
                          {t('workspace.changes.viewHistoryAction')}
                        </Button>
                      )}
                      {cleanStashCount > 0 && onOpenStashes && (
                        <Button
                          variant="secondary"
                          size="sm"
                          leftIcon={<Archive className="h-3.5 w-3.5" strokeWidth={1.65} />}
                          onClick={onOpenStashes}
                        >
                          {t('workspace.changes.openStashesAction', { count: cleanStashCount })}
                        </Button>
                      )}
                    </>
                  )
                }
                className="max-w-[460px]"
              />
            ) : (
              <EmptyState
                variant="embedded"
                eyebrow="DIFF INSPECTOR"
                title={t('workspace.diff.selectTitle')}
                description={t('workspace.diff.selectDesc')}
                className="max-w-[440px]"
              />
            )}
          </div>
        ) : showConflictBlockResolver && conflictData && onSaveResolvedConflict ? (
          <ConflictResolverCanvas
            repoPath={repoPath}
            filePath={selectedFile.path}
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
            filePath={selectedFile.path}
            sources={imageSources}
            mode={compareMode}
            nav={imageNav}
            onExit={onBackToGallery}
          />
        ) : loading && (!diff || diff.path !== selectedFile.path || diff.staged !== selectedFile.staged) ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <span className="type-compact text-[var(--text-tertiary)]">
              {t('workspace.diff.loading')}
            </span>
          </div>
        ) : diff?.isBinary ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <EmptyState
              variant="embedded"
              eyebrow="BINARY"
              title={t('workspace.diff.binaryTitle')}
              description={t('workspace.diff.binaryDesc')}
              className="max-w-[440px]"
            />
          </div>
        ) : diff?.tooLarge ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <EmptyState
              variant="embedded"
              eyebrow="LARGE DIFF"
              title={t('workspace.diff.tooLargeTitle', { size: formatByteSize(diff.byteSize) })}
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
            ref={scrollRef}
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
              style={{ height: `${virtualizer.getTotalSize()}px` }}
            >
              {virtualizer.getVirtualItems().map((vItem) => {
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
                              fileKey: fileSelectionKey,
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
                        {renderHunkRow(row.hunk, vItem.index > 0)}
                      </div>
                    )
                  }

                  const hunk = hunksById.get(row.hunkId)
                  const selectionKey = makeHunkSelectionKey(fileSelectionKey, row.hunkId)
                  const selectedIndices =
                    lineSelectionEnabled && hunk
                      ? getValidHunkSelection(lineSelections, selectionKey, hunk)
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
                        lineSelection={
                          lineSelectionEnabled && selectedIndices
                            ? {
                                enabled: true,
                                selected: selectedIndices.has(row.lineIndex),
                                hunkHasSelection: selectedIndices.size > 0,
                                disabled: mutating,
                                onToggle: (shiftKey) =>
                                  handleToggleLine(row.hunkId, row.lineIndex, shiftKey),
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
                          void expandGap({
                            fileKey: fileSelectionKey,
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
                      {renderHunkRow(row.hunk)}
                    </div>
                  )
                }

                const splitHunk = hunksById.get(row.hunkId)
                const splitSelectionKey = makeHunkSelectionKey(fileSelectionKey, row.hunkId)
                const splitSelected =
                  lineSelectionEnabled && splitHunk
                    ? getValidHunkSelection(lineSelections, splitSelectionKey, splitHunk)
                    : null

                return (
                  <div
                    key={row.key}
                    ref={wordWrap ? virtualizer.measureElement : undefined}
                    data-index={wordWrap ? vItem.index : undefined}
                    onWheel={
                      wordWrap ? undefined : (event) => handleCodeWheel('diff-split', true, event)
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
                      leftSelection={
                        lineSelectionEnabled && splitSelected
                          ? {
                              enabled: true,
                              selected: Boolean(
                                row.left && splitSelected.has(row.left.lineIndex),
                              ),
                              hunkHasSelection: splitSelected.size > 0,
                              disabled: mutating,
                              onToggle: row.left
                                ? (shiftKey) =>
                                    handleToggleLine(
                                      row.left!.hunkId,
                                      row.left!.lineIndex,
                                      shiftKey,
                                    )
                                : undefined,
                            }
                          : undefined
                      }
                      rightSelection={
                        lineSelectionEnabled && splitSelected
                          ? {
                              enabled: true,
                              selected: Boolean(
                                row.right && splitSelected.has(row.right.lineIndex),
                              ),
                              hunkHasSelection: splitSelected.size > 0,
                              disabled: mutating,
                              onToggle: row.right
                                ? (shiftKey) =>
                                    handleToggleLine(
                                      row.right!.hunkId,
                                      row.right!.lineIndex,
                                      shiftKey,
                                    )
                                : undefined,
                            }
                          : undefined
                      }
                      scrollInsideCell={!wordWrap}
                      codeScrollKey="diff-split"
                      initialScrollLeft={getInitialScrollLeft('diff-split:L')}
                      initialScrollLeftRight={getInitialScrollLeft('diff-split:R')}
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
    </section>
  )
}
