import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useVirtualizer } from '@tanstack/react-virtual'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import {
  Archive,
  Check,
  ChevronLeft,
  ClipboardCopy,
  Code2,
  Columns2,
  Copy,
  FolderOpen,
  GitCommitHorizontal,
  History,
  Maximize2,
  MoreHorizontal,
  Rows2,
  Search,
  UserCheck,
  WrapText,
} from 'lucide-react'
import {
  Button,
  CapsuleBadge,
  EmptyState,
  Eyebrow,
  Tooltip,
  hasOpenDialog,
  useFloatingPopover,
} from '@/components/ui'
import { resolvePreferredEditor, useExternalTools } from '@/lib/external-tools'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import { appendShortcutHint, useShortcuts } from '@/lib/shortcuts'
import type { ConflictResolution, DiffHunk, FileDiff, StatusFile } from '@/lib/tauri'
import { codeRowHeight, useTheme } from '@/lib/theme'
import { cn } from '@/lib/utils'
import {
  ConflictResolverCanvas,
  useConflictFile,
} from './ConflictResolverCanvas'
import { resolveWorkingContextSource, workingContextKey } from './diff-context-expand'
import {
  DiffFileMetaBadges,
  IgnoreWhitespaceLockBanner,
} from './DiffDisplayOptions'
import { DiffFindBar } from './DiffFindBar'
import {
  buildSplitRows,
  buildUnifiedRows,
  fitSmartPathParts,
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
  'path' | 'origPath' | 'status' | 'staged' | 'worktreeStamp' | 'headOid' | 'indexOid'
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
  statusLoading?: boolean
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

const FILE_ACTION_MENU_ITEM_CLASS =
  'type-compact focus-ring flex h-8 w-full cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--text-primary)] transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-40'

const MENU_FOCUSABLE_SELECTOR =
  '[role="menuitem"]:not([disabled]), [role="menuitemcheckbox"]:not([disabled])'

let cachedMeasureContext: CanvasRenderingContext2D | null | undefined

function measurePathText(
  text: string,
  isFileName: boolean,
  fontFamily: string,
  fontSizePx: number,
): number {
  if (!text) return 0
  if (cachedMeasureContext === undefined && typeof document !== 'undefined') {
    try {
      const canvas = document.createElement('canvas')
      cachedMeasureContext =
        typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null
    } catch {
      cachedMeasureContext = null
    }
  }
  if (!cachedMeasureContext) {
    return text.length * fontSizePx * 0.6
  }
  cachedMeasureContext.font = `${isFileName ? 500 : 400} ${fontSizePx}px ${fontFamily}`
  return cachedMeasureContext.measureText(text).width
}

function MoreFileActionsPopover({
  showDisplayOptions,
  ignoreWhitespace,
  wordWrap,
  onIgnoreWhitespaceChange,
  onWordWrapChange,
  showOpenInEditor,
  editorName,
  onOpenInEditor,
  showHistoryAndBlame,
  showCopyDiff,
  onOpenHistory,
  onOpenBlame,
  onCopyFileDiff,
  onCopyPath,
  onRevealPath,
}: {
  showDisplayOptions: boolean
  ignoreWhitespace: boolean
  wordWrap: boolean
  onIgnoreWhitespaceChange?: (next: boolean) => void
  onWordWrapChange?: (next: boolean) => void
  showOpenInEditor: boolean
  editorName?: string
  onOpenInEditor?: () => void
  showHistoryAndBlame: boolean
  showCopyDiff: boolean
  onOpenHistory?: () => void
  onOpenBlame?: () => void
  onCopyFileDiff?: () => void
  onCopyPath: () => void
  onRevealPath: () => void
}) {
  const { t } = useI18n()
  const reducedMotion = useReducedMotion()
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  const handleClose = useCallback((restoreFocus: boolean) => {
    setOpen(false)
    if (restoreFocus) {
      triggerRef.current?.focus()
    }
  }, [])

  const position = useFloatingPopover({
    open,
    onClose: handleClose,
    triggerRef,
    panelRef,
    align: 'end',
    preferredSide: 'bottom',
    sideOffset: 6,
    preferredWidth: showDisplayOptions ? 268 : 212,
    estimatedHeight: showDisplayOptions ? 336 : 220,
  })

  useEffect(() => {
    if (!open) return
    const timer = window.setTimeout(() => {
      panelRef.current
        ?.querySelector<HTMLButtonElement>(MENU_FOCUSABLE_SELECTOR)
        ?.focus()
    }, 0)

    const onKeyDown = (event: KeyboardEvent) => {
      const panel = panelRef.current
      if (!panel) return
      const items = Array.from(
        panel.querySelectorAll<HTMLButtonElement>(MENU_FOCUSABLE_SELECTOR),
      )
      if (items.length === 0) return
      const idx = items.indexOf(document.activeElement as HTMLButtonElement)
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        items[(idx + 1) % items.length]?.focus()
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        items[(idx - 1 + items.length) % items.length]?.focus()
      } else if (event.key === 'Home') {
        event.preventDefault()
        items[0]?.focus()
      } else if (event.key === 'End') {
        event.preventDefault()
        items[items.length - 1]?.focus()
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const runAction = (fn: () => void) => {
    setOpen(false)
    fn()
  }

  const hasActiveDisplayOption = showDisplayOptions && (ignoreWhitespace || wordWrap)
  const hasOpenEditorItem = Boolean(showOpenInEditor && onOpenInEditor && editorName)
  const hasMiddleSection = Boolean(
    hasOpenEditorItem ||
      (showHistoryAndBlame && (onOpenHistory || onOpenBlame)) ||
      (showCopyDiff && onCopyFileDiff),
  )

  return (
    <>
      <Tooltip content={t('diff.moreFileActions')} side="bottom">
        <Button
          ref={triggerRef}
          variant={open || hasActiveDisplayOption ? 'secondary' : 'ghost'}
          size="icon-sm"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={t('diff.moreFileActions')}
          onClick={() => setOpen((prev) => !prev)}
          className="relative h-7 w-7"
        >
          <MoreHorizontal className="h-3.5 w-3.5" strokeWidth={1.65} />
          {hasActiveDisplayOption && (
            <span
              aria-hidden="true"
              className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-[var(--accent)]"
            />
          )}
        </Button>
      </Tooltip>

      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {open && (
              <motion.div
                ref={panelRef}
                role="menu"
                aria-label={t('diff.moreFileActions')}
                initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: -4 }}
                animate={reducedMotion ? { opacity: 1 } : { opacity: 1, scale: 1, y: 0 }}
                exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: -4 }}
                transition={
                  reducedMotion
                    ? motionTransitions.reduced
                    : motionTransitions.springSnappy
                }
                style={{
                  position: 'fixed',
                  top: `${position?.top ?? 0}px`,
                  left: `${position?.left ?? 0}px`,
                  width: `${position?.width ?? (showDisplayOptions ? 268 : 212)}px`,
                  maxWidth: position?.maxWidth,
                  maxHeight: position?.maxHeight,
                  transformOrigin: position?.transformOrigin ?? '100% 0%',
                  visibility: position ? 'visible' : 'hidden',
                }}
                className="z-[75] overflow-y-auto overscroll-contain rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] p-1 shadow-[var(--shadow-elevated)] outline-none select-none"
              >
                {showDisplayOptions && (
                  <>
                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={ignoreWhitespace}
                      onClick={() => onIgnoreWhitespaceChange?.(!ignoreWhitespace)}
                      className={cn(
                        'focus-ring flex w-full cursor-pointer items-start gap-2.5 rounded-[var(--radius-sm)] px-2.5 py-2 text-left transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)]',
                        ignoreWhitespace && 'bg-[var(--selected)]',
                      )}
                    >
                      <span
                        className={cn(
                          'mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[var(--radius-2xs)] border transition-[background-color,border-color] duration-150',
                          ignoreWhitespace
                            ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]'
                            : 'border-[var(--border-hover)] bg-[var(--surface)] text-transparent',
                        )}
                      >
                        <Check aria-hidden="true" className="h-3 w-3" strokeWidth={2.5} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="type-compact block font-medium text-[var(--text-primary)]">
                          {t('diff.displayOptions.ignoreWhitespace')}
                        </span>
                        <span className="type-meta mt-0.5 block text-[var(--text-tertiary)]">
                          {t('diff.displayOptions.ignoreWhitespaceDesc')}
                        </span>
                      </span>
                    </button>

                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={wordWrap}
                      onClick={() => onWordWrapChange?.(!wordWrap)}
                      className={cn(
                        'focus-ring mt-0.5 flex w-full cursor-pointer items-start gap-2.5 rounded-[var(--radius-sm)] px-2.5 py-2 text-left transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)]',
                        wordWrap && 'bg-[var(--selected)]',
                      )}
                    >
                      <span
                        className={cn(
                          'mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[var(--radius-2xs)] border transition-[background-color,border-color] duration-150',
                          wordWrap
                            ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]'
                            : 'border-[var(--border-hover)] bg-[var(--surface)] text-transparent',
                        )}
                      >
                        <Check aria-hidden="true" className="h-3 w-3" strokeWidth={2.5} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="type-compact flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                          <WrapText
                            aria-hidden="true"
                            className="h-3.5 w-3.5 text-[var(--text-tertiary)]"
                            strokeWidth={1.65}
                          />
                          <span>{t('diff.displayOptions.wordWrap')}</span>
                        </span>
                        <span className="type-meta mt-0.5 block text-[var(--text-tertiary)]">
                          {t('diff.displayOptions.wordWrapDesc')}
                        </span>
                      </span>
                    </button>

                    <div className="my-1 border-t border-[var(--border-subtle)]" />
                  </>
                )}

                {hasOpenEditorItem && onOpenInEditor && editorName && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => runAction(onOpenInEditor)}
                    className={FILE_ACTION_MENU_ITEM_CLASS}
                  >
                    <Code2 aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" strokeWidth={1.65} />
                    <span className="truncate">
                      {t('externalTools.openInEditor', { editor: editorName })}
                    </span>
                  </button>
                )}
                {showHistoryAndBlame && onOpenHistory && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => runAction(onOpenHistory)}
                    className={FILE_ACTION_MENU_ITEM_CLASS}
                  >
                    <History aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" strokeWidth={1.65} />
                    <span className="truncate">{t('workspace.diff.fileHistoryAction')}</span>
                  </button>
                )}
                {showHistoryAndBlame && onOpenBlame && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => runAction(onOpenBlame)}
                    className={FILE_ACTION_MENU_ITEM_CLASS}
                  >
                    <UserCheck aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" strokeWidth={1.65} />
                    <span className="truncate">{t('workspace.diff.fileBlameAction')}</span>
                  </button>
                )}
                {showCopyDiff && onCopyFileDiff && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => runAction(onCopyFileDiff)}
                    className={FILE_ACTION_MENU_ITEM_CLASS}
                  >
                    <ClipboardCopy aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" strokeWidth={1.65} />
                    <span className="truncate">{t('patch.copyFileDiff')}</span>
                  </button>
                )}
                {hasMiddleSection && (
                  <div className="my-1 border-t border-[var(--border-subtle)]" />
                )}
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => runAction(onCopyPath)}
                  className={FILE_ACTION_MENU_ITEM_CLASS}
                >
                  <Copy aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" strokeWidth={1.65} />
                  <span className="truncate">{t('topbar.copyPath')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => runAction(onRevealPath)}
                  className={FILE_ACTION_MENU_ITEM_CLASS}
                >
                  <FolderOpen aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" strokeWidth={1.65} />
                  <span className="truncate">{t('topbar.revealInFinder')}</span>
                </button>
              </motion.div>
            )}
          </AnimatePresence>,
          document.body,
        )}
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
  statusLoading = false,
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
  const headerLeftRef = useRef<HTMLDivElement>(null)
  const backSlotRef = useRef<HTMLDivElement>(null)
  const metaSlotRef = useRef<HTMLDivElement>(null)
  const pathButtonRef = useRef<HTMLButtonElement>(null)
  const copiedPathTimerRef = useRef<number | null>(null)
  const [pathAvailableWidth, setPathAvailableWidth] = useState(0)
  const [fontMeasureTick, setFontMeasureTick] = useState(0)
  const [copiedPath, setCopiedPath] = useState(false)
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
  const { entries: expandedEntries, expandGap } = useDiffContextExpand(
    workingContextKey(contextResetKey, selectedFile),
    repoPath,
  )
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

  const fullFilePath = selectedFile ? `${repoPath}/${selectedFile.path}` : repoPath

  useEffect(() => {
    setCopiedPath(false)
    if (copiedPathTimerRef.current !== null) {
      window.clearTimeout(copiedPathTimerRef.current)
      copiedPathTimerRef.current = null
    }
  }, [repoPath, selectedFile?.path])

  useEffect(() => {
    return () => {
      if (copiedPathTimerRef.current !== null) {
        window.clearTimeout(copiedPathTimerRef.current)
        copiedPathTimerRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    const fontSet = typeof document !== 'undefined' ? document.fonts : undefined
    if (!fontSet?.ready) return
    let active = true
    void fontSet.ready.then(() => {
      if (active) setFontMeasureTick((tick) => tick + 1)
    })
    return () => {
      active = false
    }
  }, [])

  const showStagedBadge = Boolean(!readOnly && selectedFile?.staged)
  const showUntrackedBadge = Boolean(!readOnly && selectedFile?.status === '?')
  const showConflictBadge = isConflicted
  const showDiffStats = Boolean(
    diff && !diff.isBinary && !diff.tooLarge && !showImage && !showConflictBlockResolver,
  )
  const hasMetaSlot = Boolean(
    showStagedBadge || showUntrackedBadge || showConflictBadge || showDiffStats,
  )

  useLayoutEffect(() => {
    const container = headerLeftRef.current
    if (!selectedFile || !container) {
      setPathAvailableWidth(0)
      return
    }

    const measure = () => {
      const leftW = container.clientWidth
      if (leftW <= 0) {
        setPathAvailableWidth(0)
        return
      }
      const backW = backSlotRef.current ? backSlotRef.current.offsetWidth + 8 : 0
      const metaW = metaSlotRef.current ? metaSlotRef.current.offsetWidth + 8 : 0
      const copiedIconReserve = copiedPath ? 18 : 0
      const nextWidth = Math.max(0, Math.floor(leftW - backW - metaW - copiedIconReserve - 12))
      setPathAvailableWidth((prev) => (Math.abs(prev - nextWidth) >= 1 ? nextWidth : prev))
    }

    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(container)
    if (metaSlotRef.current) observer.observe(metaSlotRef.current)
    if (backSlotRef.current) observer.observe(backSlotRef.current)
    return () => observer.disconnect()
  }, [
    selectedFile,
    copiedPath,
    hasMetaSlot,
    onBackToGallery,
    diff?.additions,
    diff?.deletions,
    diff?.oldMode,
    diff?.newMode,
    diff?.eolChange,
  ])

  const smartPath = useMemo(() => {
    if (!selectedFile) return null
    const el = pathButtonRef.current
    const computed =
      el && typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
        ? window.getComputedStyle(el)
        : null
    const fontFamily =
      computed?.fontFamily ||
      "'JetBrains Mono', ui-monospace, 'SF Mono', Menlo, Consolas, monospace"
    const parsedFontSize = computed ? Number.parseFloat(computed.fontSize) : NaN
    const fontSizePx =
      Number.isFinite(parsedFontSize) && parsedFontSize > 0 ? parsedFontSize : codeFontSize
    return fitSmartPathParts(
      selectedFile.path,
      diff?.origPath ?? selectedFile.origPath,
      pathAvailableWidth,
      (text, isFileName) => measurePathText(text, isFileName, fontFamily, fontSizePx),
    )
  }, [selectedFile, diff?.origPath, pathAvailableWidth, codeFontSize, fontMeasureTick])

  const handleCopyDisplayPath = useCallback(() => {
    if (!selectedFile) return
    onCopyPath(fullFilePath)
    setCopiedPath(true)
    if (copiedPathTimerRef.current !== null) {
      window.clearTimeout(copiedPathTimerRef.current)
    }
    copiedPathTimerRef.current = window.setTimeout(() => {
      copiedPathTimerRef.current = null
      setCopiedPath(false)
    }, 1400)
  }, [fullFilePath, onCopyPath, selectedFile])

  const showWorkingTreeActions = Boolean(!readOnly && !isConflicted && selectedFile)
  const nextDiffMode: DiffViewMode = diffMode === 'unified' ? 'split' : 'unified'
  const toggleViewModeTooltip = t('workspace.diff.toggleViewModeTooltip', {
    mode:
      nextDiffMode === 'unified'
        ? t('workspace.diff.unified')
        : t('workspace.diff.split'),
  })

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
    <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--bg)]">
      {/* 文件头工具栏（44px 单行定高与左侧变更头齐平，右缘严格对齐 16px 基准线） */}
      <div className="flex h-[44px] shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4">
        {selectedFile && smartPath ? (
          <div ref={headerLeftRef} className="flex min-w-0 flex-1 items-center gap-2">
            {onBackToGallery && (
              <div ref={backSlotRef} className="flex shrink-0 items-center gap-2">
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
              </div>
            )}

            <Tooltip
              content={t('workspace.diff.copyPathTooltip', { path: smartPath.fullDisplay })}
              side="bottom"
              className={cn('min-w-0 max-w-full', !onBackToGallery && '-ml-1')}
            >
              <button
                ref={pathButtonRef}
                type="button"
                onClick={handleCopyDisplayPath}
                aria-label={t('workspace.diff.copyPathAria', { path: smartPath.fullDisplay })}
                className="type-code focus-ring inline-flex min-w-0 max-w-full cursor-pointer items-center rounded-[var(--radius-xs)] px-1 py-0.5 text-left transition-[background-color] duration-150 hover:bg-[var(--surface-hover)]"
              >
                {smartPath.prefix && (
                  <span className="min-w-0 truncate text-[var(--text-tertiary)]">
                    {smartPath.prefix}
                  </span>
                )}
                <span
                  className={cn(
                    'font-medium text-[var(--text-primary)]',
                    smartPath.prefix ? 'shrink-0 whitespace-nowrap' : 'min-w-0 truncate',
                  )}
                >
                  {smartPath.fileName}
                </span>
                {copiedPath && (
                  <Check
                    aria-hidden="true"
                    className="ml-1.5 h-3 w-3 shrink-0 text-[var(--success)]"
                    strokeWidth={1.85}
                  />
                )}
              </button>
            </Tooltip>

            {hasMetaSlot && (
              <div ref={metaSlotRef} className="flex shrink-0 items-center gap-2">
                {showStagedBadge && (
                  <CapsuleBadge variant="success">{t('workspace.diff.stagedBadge')}</CapsuleBadge>
                )}
                {showUntrackedBadge && (
                  <CapsuleBadge variant="subtle">{t('workspace.diff.untrackedBadge')}</CapsuleBadge>
                )}
                {showConflictBadge && (
                  <CapsuleBadge variant={externalEditDetected ? 'success' : 'danger'}>
                    {externalEditDetected
                      ? t('workspace.conflict.externalEditBadge')
                      : t('workspace.diff.conflictBadge')}
                  </CapsuleBadge>
                )}
                {showDiffStats && diff && (
                  <>
                    <span className="type-meta-mono flex shrink-0 items-center gap-1.5 tabular-nums">
                      <span className="text-[var(--success)]">+{diff.additions}</span>
                      <span className="text-[var(--danger)]">−{diff.deletions}</span>
                    </span>
                    <DiffFileMetaBadges diff={diff} />
                  </>
                )}
              </div>
            )}
          </div>
        ) : (
          <span className="type-meta-mono truncate text-[var(--text-tertiary)]">
            {repoPath}
          </span>
        )}

        <div className="flex shrink-0 items-center gap-1.5">
          {showWorkingTreeActions && selectedFile && (
            <>
              <div className="flex items-center gap-1.5">
                {selectedFile.staged ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={mutating}
                    className="h-7 px-2.5 type-meta"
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
                      className="h-7 border-[var(--border)] px-2.5 type-meta"
                      onClick={() => onRequestDiscardFile?.(selectedFile)}
                    >
                      {t('workspace.diff.discard')}
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={mutating}
                      className="h-7 px-2.5 type-meta"
                      onClick={() => onStageFile?.(selectedFile.path)}
                    >
                      {t('workspace.diff.stage')}
                    </Button>
                  </>
                )}
              </div>
              <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-[var(--border)]" />
            </>
          )}

          {/* 图片：SVG 预览 / 源码切换与并排 / 滑动 / 叠加对比模式 */}
          {selectedFile && imageSources && isSvg && (
            <SegmentedControl
              size="sm"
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

          {/* 常规宽下为紧凑单键切换，超宽（2xl）下展开为 Unified / Split 胶囊分段开关 */}
          {selectedFile && !showImage && !showConflictBlockResolver && (
            <>
              <Tooltip content={toggleViewModeTooltip} side="bottom" className="2xl:hidden">
                <Button
                  variant="secondary"
                  size="sm"
                  aria-label={toggleViewModeTooltip}
                  leftIcon={
                    diffMode === 'unified' ? (
                      <Rows2 className="h-3.5 w-3.5" strokeWidth={1.65} />
                    ) : (
                      <Columns2 className="h-3.5 w-3.5" strokeWidth={1.65} />
                    )
                  }
                  onClick={() => onDiffModeChange(nextDiffMode)}
                  className="h-7 gap-1.5 px-2 type-meta 2xl:hidden"
                >
                  <span>
                    {diffMode === 'unified'
                      ? t('workspace.diff.unified')
                      : t('workspace.diff.split')}
                  </span>
                </Button>
              </Tooltip>

              <div
                role="group"
                aria-label={t('workspace.diff.viewModeAria')}
                className="hidden h-7 items-center gap-0.5 rounded-[var(--radius-pill)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-0.5 2xl:inline-flex"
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
                        'type-meta focus-ring inline-flex h-[22px] items-center justify-center rounded-[var(--radius-pill)] px-2.5 cursor-pointer',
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
                    className="h-7 w-7"
                  >
                    <Search className="h-3.5 w-3.5" strokeWidth={1.65} />
                  </Button>
                </Tooltip>
              )}
            </>
          )}

          <MoreFileActionsPopover
            showDisplayOptions={Boolean(selectedFile && !showImage && !showConflictBlockResolver)}
            ignoreWhitespace={ignoreWhitespace}
            wordWrap={wordWrap}
            onIgnoreWhitespaceChange={handleIgnoreWhitespaceChange}
            onWordWrapChange={handleWordWrapChange}
            showOpenInEditor={Boolean(
              selectedFile &&
                selectedFile.status !== 'D' &&
                onOpenInEditor &&
                !showConflictBlockResolver,
            )}
            editorName={preferredEditor.name}
            onOpenInEditor={
              selectedFile && onOpenInEditor ? () => onOpenInEditor(fullFilePath) : undefined
            }
            showHistoryAndBlame={Boolean(selectedFile && selectedFile.status !== '?' && onOpenFileHistory)}
            showCopyDiff={Boolean(selectedFile && !showImage && !diff?.isBinary && onCopyFileDiff)}
            onOpenHistory={
              selectedFile && onOpenFileHistory
                ? () => onOpenFileHistory(selectedFile.path, 'history')
                : undefined
            }
            onOpenBlame={
              selectedFile && onOpenFileHistory
                ? () => onOpenFileHistory(selectedFile.path, 'blame')
                : undefined
            }
            onCopyFileDiff={
              selectedFile && onCopyFileDiff
                ? () => onCopyFileDiff(selectedFile)
                : undefined
            }
            onCopyPath={() => onCopyPath(fullFilePath)}
            onRevealPath={() => onRevealPath(fullFilePath)}
          />

          {!readOnly && selectedFile && onOpenDedicatedReview && (
            <Tooltip content={t('workspace.diff.expandReviewTooltip')} side="bottom">
              <Button
                variant="secondary"
                size="sm"
                aria-label={t('workspace.diff.expandReviewAction')}
                leftIcon={<Maximize2 className="h-3.5 w-3.5" strokeWidth={1.65} />}
                onClick={onOpenDedicatedReview}
                className="h-7 w-7 gap-0 px-0 type-meta 2xl:w-auto 2xl:gap-1.5 2xl:px-2.5"
              >
                <span className="hidden 2xl:inline">{t('workspace.diff.expandReviewAction')}</span>
              </Button>
            </Tooltip>
          )}
        </div>
      </div>

      {/* Diff 审阅主容器（16px 内边距包围，右框与上方按钮统一对齐 16px 基准线） */}
      <div className="flex min-h-0 flex-1 flex-col p-4">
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
            {!readOnly && statusLoading ? (
              <span className="type-compact text-[var(--text-tertiary)]">
                {t('workspace.changes.loading')}
              </span>
            ) : !readOnly && isCleanWorkspace ? (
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
      </div>
    </section>
  )
}
