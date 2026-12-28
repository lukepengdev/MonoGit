import { useEffect, useMemo, useRef, useState } from 'react'
import { motion, useReducedMotion } from 'framer-motion'
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Copy,
  FolderOpen,
  GitMerge,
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
import { cn, isEditableTarget } from '@/lib/utils'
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
import { STATUS_BADGE_CLASSES } from './diff-rows'
import { DiffToolbarActions, useReviewShortcutHints } from './DiffToolbarActions'
import type { DiffViewMode } from './DiffViewerPane'
import { formatFileByteSize } from './file-history-helpers'
import {
  imageFormatLabel,
  isImagePath,
  isVectorImage,
  resolveCommitImageSources,
} from './image-helpers'
import { ImageCompareCanvas, useImageCompareMode } from './ImageCompareCanvas'
import { SegmentedControl } from './ImagePreviewParts'
import { ReviewFileDrawer } from './ReviewFileDrawer'
import { SingleFileDiffCanvas } from './SingleFileDiffCanvas'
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
  const reducedMotion = useReducedMotion()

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
  const [singleFindOpen, setSingleFindOpen] = useState(false)
  const [singleFindRequest, setSingleFindRequest] = useState<{ seq: number } | null>(null)
  const [allFindRequest, setAllFindRequest] = useState<{ seq: number } | null>(null)
  const findReqSeqRef = useRef(0)
  const singleFindCloseRef = useRef<(() => boolean) | null>(null)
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
  const splitScrollKey = `dedicated:${commit.hash}:${activeFile?.path ?? ''}:${diffMode}`

  useEffect(() => {
    if (!isVisible) return

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || hasOpenDialog()) return

      if (event.key === 'Escape') {
        event.preventDefault()
        if (mode === 'single' && singleFindCloseRef.current?.()) {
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
  ])

  const { prevFileTooltip, nextFileTooltip } = useReviewShortcutHints()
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
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface-raised)]">
            <SingleFileDiffCanvas
              repoPath={repoPath}
              diff={activeDiff}
              diffMode={diffMode}
              wordWrap={wordWrap}
              language={language}
              contextResetKey={expandResetKey}
              contextFileKey={activeFile.path}
              contextSource={singleContextSource}
              scrollResetKey={`${commit.hash}\0${activeFile.path}\0${mode}`}
              syncScrollResetKey={splitScrollKey}
              codeScrollKey={splitScrollKey}
              shortcutsEnabled={isVisible && mode === 'single'}
              findResetKey={`${expandResetKey}\0${activeFile.path}`}
              findRequest={singleFindRequest}
              onFindOpenChange={setSingleFindOpen}
              closeFindRef={singleFindCloseRef}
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
                    description={t('workspace.diff.emptyDesc')}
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
          <SegmentedControl
            size="sm"
            variant="rect"
            ariaLabel={t('review.modeAria')}
            value={mode}
            onChange={onModeChange}
            options={[
              { value: 'single', label: t('review.modeSingle') },
              { value: 'all', label: t('review.modeAll') },
            ]}
          />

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
            findActive={mode === 'single' && singleFindOpen}
            onOpenFind={() => {
              findReqSeqRef.current += 1
              if (mode === 'single') {
                setSingleFindRequest({ seq: findReqSeqRef.current })
              } else {
                setAllFindRequest({ seq: findReqSeqRef.current })
              }
            }}
            drawerOpen={drawerOpen}
            onToggleDrawer={() => setDrawerOpen((prev) => !prev)}
          />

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
          <ReviewFileDrawer
            resetKey={commit.hash}
            files={commitFiles}
            loading={loadingCommitFiles}
            activeIndex={railActiveIndex}
            headerTitle={t('review.filesSummary', { count: commitFiles.length })}
            totalStats={totalStats}
            emptyText={t('workspace.history.noFiles')}
            onSelectFile={(index) => {
              onFileIndexChange(index)
              if (mode === 'all') {
                jumpSeqRef.current += 1
                setJumpFileRequest({
                  fileIndex: index,
                  seq: jumpSeqRef.current,
                })
              }
            }}
          />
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
