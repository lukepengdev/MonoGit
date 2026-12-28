import { useEffect, useMemo, useRef, useState } from 'react'
import { motion, useReducedMotion } from 'framer-motion'
import {
  ArrowDownToLine,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Copy,
  FolderOpen,
  GitBranchPlus,
  Play,
  RotateCcw,
  Trash2,
} from 'lucide-react'
import { Button, CapsuleBadge, EmptyState, Kbd, Tooltip, hasOpenDialog } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import { appendShortcutHint, useShortcuts } from '@/lib/shortcuts'
import type { StashEntry, StashFileChange } from '@/lib/tauri'
import { cn, isEditableTarget } from '@/lib/utils'
import { formatRelativeTime } from './commit-graph'
import { formatCommitFileDisplay, isBinaryCommitFile, sumCommitStats } from './commit-review-helpers'
import { resolveStashContextSource } from './diff-context-expand'
import { DiffFileMetaBadges } from './DiffDisplayOptions'
import { STATUS_BADGE_CLASSES } from './diff-rows'
import { DiffToolbarActions, useReviewShortcutHints } from './DiffToolbarActions'
import type { DiffViewMode } from './DiffViewerPane'
import { formatFileByteSize } from './file-history-helpers'
import {
  imageFormatLabel,
  isImagePath,
  isVectorImage,
  resolveStashImageSources,
} from './image-helpers'
import { ImageCompareCanvas, useImageCompareMode } from './ImageCompareCanvas'
import { SegmentedControl } from './ImagePreviewParts'
import { ReviewFileDrawer } from './ReviewFileDrawer'
import { SingleFileDiffCanvas } from './SingleFileDiffCanvas'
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
  const reducedMotion = useReducedMotion()

  const stashKey = entry.hash || entry.reference
  const [drawerOpen, setDrawerOpen] = useState(true)
  const [findOpen, setFindOpen] = useState(false)
  const [findRequest, setFindRequest] = useState<{ seq: number } | null>(null)
  const findReqSeqRef = useRef(0)
  const findCloseRef = useRef<(() => boolean) | null>(null)
  const [compareMode, setCompareMode] = useImageCompareMode()
  const [svgSourceState, setSvgSourceState] = useState<{
    key: string
    paths: Set<string>
  }>(() => ({ key: stashKey, paths: new Set() }))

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
  const splitScrollKey = `stash-dedicated:${stashKey}:${activeFileKey}:${diffMode}`
  const canSearchDiff = Boolean(
    activeFile &&
      activeDiff &&
      !activeDiff.isBinary &&
      !activeDiff.tooLarge &&
      !showImage &&
      activeDiff.hunks.length > 0,
  )

  useEffect(() => {
    if (!isVisible) return

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || hasOpenDialog()) return

      if (event.key === 'Escape') {
        event.preventDefault()
        if (findCloseRef.current?.()) {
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

  const { prevFileTooltip, nextFileTooltip } = useReviewShortcutHints()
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
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface-raised)]">
            <SingleFileDiffCanvas
              repoPath={repoPath}
              diff={activeDiff}
              diffMode={diffMode}
              wordWrap={wordWrap}
              language={language}
              contextResetKey={expandResetKey}
              contextFileKey={activeFileKey}
              contextSource={contextSource}
              scrollResetKey={`${stashKey}\0${activeFileKey}`}
              syncScrollResetKey={splitScrollKey}
              codeScrollKey={splitScrollKey}
              shortcutsEnabled={isVisible}
              findResetKey={`${expandResetKey}\0${activeFileKey}`}
              findRequest={findRequest}
              onFindOpenChange={setFindOpen}
              closeFindRef={findCloseRef}
              overrideContent={
                showImage && imageSources ? (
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
                        size: formatFileByteSize(diffState.diff.byteSize),
                      })}
                      description={t('workspace.diff.tooLargeDesc')}
                      className="max-w-[460px]"
                    />
                  </div>
                ) : undefined
              }
              emptyDiffContent={
                <div className="flex flex-1 items-center justify-center p-6">
                  <EmptyState
                    variant="embedded"
                    eyebrow="NO DIFF"
                    title={t('workspace.diff.emptyTitle')}
                    description={t('stash.review.emptyDiff')}
                    className="max-w-[440px]"
                  />
                </div>
              }
            />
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
          <SegmentedControl
            size="sm"
            variant="rect"
            ariaLabel={t('workspace.diff.viewModeAria')}
            value={diffMode}
            onChange={onDiffModeChange}
            options={[
              { value: 'unified', label: t('workspace.diff.unified') },
              { value: 'split', label: t('workspace.diff.split') },
            ]}
          />

          <DiffToolbarActions
            ignoreWhitespace={ignoreWhitespace}
            onToggleIgnoreWhitespace={() => handleIgnoreWhitespaceChange(!ignoreWhitespace)}
            wordWrap={wordWrap}
            onToggleWordWrap={() => handleWordWrapChange(!wordWrap)}
            showFind={canSearchDiff}
            findActive={findOpen}
            findPressed={findOpen}
            onOpenFind={() => {
              findReqSeqRef.current += 1
              setFindRequest({ seq: findReqSeqRef.current })
            }}
            drawerOpen={drawerOpen}
            onToggleDrawer={() => setDrawerOpen((prev) => !prev)}
          />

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
          <ReviewFileDrawer
            resetKey={stashKey}
            files={stashFiles}
            loading={loadingStashFiles}
            activeIndex={safeIndex}
            headerTitle={t('stash.review.filesCount', { count: stashFiles.length })}
            totalStats={totalStats}
            emptyText={t('stash.review.noFiles')}
            ariaLabel={t('stash.review.fileListAria')}
            getFileKey={(item) => stashFileDiffKey(item)}
            onSelectFile={(index) => onFileIndexChange(index)}
          />
        )}

        {renderCanvas()}
      </div>
    </motion.section>
  )
}
