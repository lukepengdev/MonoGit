import { useEffect, useMemo, useState } from 'react'
import { Archive, Copy, Download, FolderPlus, FolderSearch, RefreshCw, Trash2 } from 'lucide-react'
import type { WorkspaceViewId } from '@/components/layout/Sidebar'
import { Button, CapsuleBadge, ConfirmDialog, EmptyState, Eyebrow, Kbd, Tooltip } from '@/components/ui'
import type { RepoUnavailableReason } from '@/modules/overview/overview-helpers'
import { useI18n } from '@/lib/i18n'
import { appendShortcutHint, useShortcuts } from '@/lib/shortcuts'
import { cn } from '@/lib/utils'
import type {
  BranchInfo,
  CommitFileChange,
  CommitSummary,
  ConflictResolution,
  DiffHunk,
  FileDiff,
  GitEnvironment,
  InProgressOpKind,
  MergeStrategy,
  NativeIdeInfo,
  RemoteInfo,
  RepoActivityHeatmap,
  RepoBloatRadar,
  RepoCodeStats,
  RepoRecord,
  RepoStatus,
  RunSessionSnapshot,
  StashEntry,
  StashPushMode,
  StatusFile,
  TagInfo,
  WorktreeAddMode,
  WorktreeInfo,
} from '@/lib/tauri'
import type { CreateBranchDialogRequest, MergeRequestTarget } from './BranchDialogs'
import type { CreateTagDialogRequest } from './TagDialogs'
import { ChangesListPane, type ChangeDirContextTarget } from './ChangesListPane'
import type { ChangesReviewDisplayMode } from './changes-review-helpers'
import { collectStashablePaths, type ChangesViewMode } from './changes-tree-helpers'
import type { CommitReviewDisplayMode } from './CommitDedicatedReviewView'
import { resolveInProgressOp } from './commit-ops-helpers'
import type { LinePatchPayload } from './diff-line-patch'
import { DiffViewerPane, type DiffFileDescriptor, type DiffViewMode } from './DiffViewerPane'
import {
  DiscardConfirmDialog,
  type DiscardConfirmOptions,
  type DiscardFilesScope,
  type PendingDiscard,
} from './DiscardConfirmDialog'
import type { FileHistoryDisplayMode, HistorySearchFilters } from './file-history-helpers'
import type { InteractiveRebaseRequest } from './rebase-helpers'
import { HistoryView, type HistoryScrollRequest } from './HistoryView'
import { isImagePath, resolveWorkingImageSources, stepIndex } from './image-helpers'
import type { ImageNav } from './ImageCompareCanvas'
import { ImageGalleryPane } from './ImageGalleryPane'
import {
  LockWorktreeDialog,
  MergeAndCleanupWorktreeDialog,
  RemoveWorktreeDialog,
} from './WorktreeActionDialogs'
import { InsightsView } from './InsightsView'
import { WorktreesView } from './WorktreesView'

export type { DiscardConfirmOptions, PendingDiscard }

export interface WorkspaceViewProps {
  activeRepo: RepoRecord | null
  effectiveRepoPath: string | null
  mainRepoPath: string | null
  activeRepoUnavailable?: {
    reason: RepoUnavailableReason
    errorMessage?: string | null
  } | null
  relocatingRepo?: boolean
  retryingRepo?: boolean
  removingRepo?: boolean
  onRelocateActiveRepo?: () => void
  onRetryActiveRepo?: () => void
  onRemoveActiveRepo?: () => void
  activeView: WorkspaceViewId
  gitEnv: GitEnvironment | null
  checkingGit: boolean
  status: RepoStatus | null
  loadingStatus: boolean
  summaryChangeCount?: number | null
  mutating: boolean
  committing: boolean
  selectedFile: StatusFile | null
  activeDiff: FileDiff | null
  loadingDiff: boolean
  diffMode: DiffViewMode
  diffIgnoreWhitespace?: boolean
  diffWordWrap?: boolean
  pendingDiscard: PendingDiscard | null
  stashes: readonly StashEntry[]
  pendingDropStash: StashEntry | null
  worktrees: readonly WorktreeInfo[]
  loadingWorktrees: boolean
  pendingRemoveWorktree: WorktreeInfo | null
  pendingMergeWorktree?: WorktreeInfo | null
  pendingLockWorktree?: WorktreeInfo | null
  branches: readonly BranchInfo[]
  tags?: readonly TagInfo[]
  remotes?: readonly RemoteInfo[]
  commits: readonly CommitSummary[]
  historyHasMore: boolean
  loadingHistory: boolean
  loadingMoreHistory: boolean
  historyCurrentOnly: boolean
  selectedCommit: CommitSummary | null
  historyScrollRequest?: HistoryScrollRequest | null
  onHistoryScrollRequestHandled?: (seq: number) => void
  commitFiles: readonly CommitFileChange[]
  loadingCommitFiles: boolean
  changesShortcutsEnabled?: boolean
  historyShortcutsEnabled?: boolean
  historyVisible?: boolean
  onOpenRepo: () => void
  onCloneRepo?: () => void
  onOpenHistory?: () => void
  onRefreshStatus: () => void
  onSelectFile: (file: StatusFile) => void
  onDiffModeChange: (mode: DiffViewMode) => void
  onDiffIgnoreWhitespaceChange?: (next: boolean) => void
  onDiffWordWrapChange?: (next: boolean) => void
  onOpenChangesReview?: (mode: ChangesReviewDisplayMode, file?: StatusFile | null) => void
  onOpenHistoryReview: (mode: CommitReviewDisplayMode, fileIndex: number) => void
  onStagePaths: (paths: string[]) => void
  onUnstagePaths: (paths: string[]) => void
  onRequestDiscardFile: (file: StatusFile) => void
  onRequestDiscardFiles?: (
    files: StatusFile[],
    label?: string,
    scope?: DiscardFilesScope,
  ) => void
  onRequestStashPaths?: (paths: string[]) => void
  changesViewMode?: ChangesViewMode
  onChangesViewModeChange?: (mode: ChangesViewMode) => void
  initialCommitDraft?: string
  onCommitDraftChange?: (repoPath: string, text: string) => void
  onStageHunk: (diff: FileDiff, hunk: DiffHunk) => void
  onUnstageHunk: (diff: FileDiff, hunk: DiffHunk) => void
  onRequestDiscardHunk: (diff: FileDiff, hunk: DiffHunk) => void
  onStageLines?: (patch: LinePatchPayload) => void
  onUnstageLines?: (patch: LinePatchPayload) => void
  onRequestDiscardLines?: (patch: LinePatchPayload) => void
  onResolveConflict?: (path: string, resolution: ConflictResolution) => void
  onSaveResolvedConflict?: (path: string, content: string) => Promise<void>
  onOpenInEditor?: (filePath: string, line?: number, toolId?: string) => void
  onOpenInTerminal?: (dirPath: string) => void
  onConfirmDiscard: (options?: DiscardConfirmOptions) => Promise<void>
  onCancelDiscard: () => void
  onCommit: (message: string, options?: { noVerify?: boolean }) => Promise<boolean>
  onAmendCommit?: (message: string, options?: { noVerify?: boolean }) => Promise<boolean>
  onRequestUndoLastCommit?: () => void
  onRequestRevertHead?: () => void
  onOpenRepoConfig?: () => void
  onCopyAllDiff?: () => void
  onExportWorkspacePatch?: () => void
  onOpenApplyPatch?: () => void
  onCopyFileDiff?: (file: DiffFileDescriptor) => void
  commitDraftSeed?: { text: string; seq: number } | null
  onRequestCreateStash: (defaultMode?: StashPushMode) => void
  onInspectLatestStash: () => void
  onOpenChangeFileMenu?: (
    file: StatusFile,
    clientX: number,
    clientY: number,
    triggerEl: HTMLElement | null,
    selectedFiles?: StatusFile[],
  ) => void
  onOpenChangeDirMenu?: (
    dir: ChangeDirContextTarget,
    clientX: number,
    clientY: number,
    triggerEl: HTMLElement | null,
  ) => void
  onConfirmDropStash: () => Promise<void>
  onCancelDropStash: () => void
  onRequestAbortOperation: (kind: InProgressOpKind) => void
  onContinueRebase?: () => void
  onRequestSkipRebase?: () => void
  onRefreshWorktrees: () => void
  onSelectWorktree: (worktreePath: string) => void
  onCreateWorktree: (params: {
    targetPath: string
    mode: WorktreeAddMode
    branchName?: string
  }) => Promise<boolean>
  onRequestRemoveWorktree: (wt: WorktreeInfo) => void
  onConfirmRemoveWorktree: (options: {
    force: boolean
    unlockIfLocked: boolean
    deleteBranch: boolean
    forceDeleteBranch: boolean
  }) => Promise<void>
  onCancelRemoveWorktree: () => void
  onRequestMergeWorktree?: (wt: WorktreeInfo) => void
  onConfirmMergeWorktree?: (params: {
    worktreePath: string
    strategy: MergeStrategy
    squashCommitMessage: string | null
    removeWorktree: boolean
    deleteBranch: boolean
  }) => Promise<boolean>
  onCancelMergeWorktree?: () => void
  onRequestLockWorktree?: (wt: WorktreeInfo) => void
  onConfirmLockWorktree?: (reason: string | null) => Promise<void>
  onCancelLockWorktree?: () => void
  onUnlockWorktree?: (wt: WorktreeInfo) => void
  onPruneWorktrees: () => Promise<void>
  onHistoryScopeChange: (currentOnly: boolean) => void
  onRefreshHistory: () => void
  onLoadMoreHistory: () => void
  onSelectCommit: (commit: CommitSummary) => void
  onRequestMergeCommit: (target: MergeRequestTarget) => void
  onRequestCreateBranchFromCommit: (req: CreateBranchDialogRequest) => void
  onRequestCreateTagFromCommit?: (req: CreateTagDialogRequest) => void
  onOpenCommitMenu: (
    commit: CommitSummary,
    clientX: number,
    clientY: number,
    triggerEl: HTMLElement | null,
  ) => void
  onOpenBranchMenu: (
    branch: BranchInfo,
    clientX: number,
    clientY: number,
    triggerEl: HTMLElement | null,
  ) => void
  onOpenTagMenu?: (
    tag: TagInfo,
    clientX: number,
    clientY: number,
    triggerEl: HTMLElement | null,
  ) => void
  onCopyHash: (hash: string) => void
  onCopyEmail?: (email: string) => void
  onOpenReflog?: () => void
  onOpenCommitInBrowser?: (url: string) => void
  onCopyPath: (path: string) => void
  onRevealPath: (path: string) => void
  historySearchFilters?: HistorySearchFilters
  onHistorySearchFiltersChange?: (filters: HistorySearchFilters) => void
  onOpenFileHistory?: (
    filePath: string,
    mode: FileHistoryDisplayMode,
    rev?: string | null,
  ) => void
  onOpenCommitFileMenu?: (
    commit: CommitSummary,
    file: CommitFileChange,
    fileIndex: number,
    clientX: number,
    clientY: number,
    triggerEl: HTMLElement | null,
  ) => void
  onCompareCommits?: (baseCommit: CommitSummary, headCommit: CommitSummary) => void
  hasInProgressOp?: boolean
  onRequestInteractiveRebase?: (request: InteractiveRebaseRequest) => void
  onCompareWorktree?: (wt: WorktreeInfo) => void
  onReviewWorktreeChanges?: (wt: WorktreeInfo) => void
  nativeIde?: NativeIdeInfo | null
  runSessionsByWorktree?: Record<string, RunSessionSnapshot | undefined>
  hasActiveRun?: boolean
  onRunWorktree?: (wt: WorktreeInfo) => void
  onStopWorktreeRun?: (runId: string) => void
  onOpenWorktreeRunLogs?: (runId: string) => void
  onOpenRunLogsDrawer?: () => void
  onOpenInNativeIde?: (path: string) => void
  insightsCodeStats?: RepoCodeStats | null
  insightsHeatmap?: RepoActivityHeatmap | null
  insightsRadar?: RepoBloatRadar | null
  loadingInsights?: boolean
  insightsCodeStatsError?: string | null
  insightsHeatmapError?: string | null
  insightsRadarError?: string | null
  onRefreshInsights?: () => void
  onJumpToHistoryByDate?: (dateYmd: string) => void
  onOpenRepoCacheModal?: () => void
  onCacheCleaned?: (affectedRepoPaths: string[]) => void
  diskCacheRefreshKey?: number
}

/**
 * MonoGit 三栏工作区视图：
 * - 未打开仓库时居中展示 Mono 2.0 EmptyState；
 * - 已打开仓库时承载「变更」「历史」「工作树」三视图以及各类确认弹窗。
 */
export function WorkspaceView({
  activeRepo,
  effectiveRepoPath,
  mainRepoPath,
  activeRepoUnavailable = null,
  relocatingRepo = false,
  retryingRepo = false,
  removingRepo = false,
  onRelocateActiveRepo,
  onRetryActiveRepo,
  onRemoveActiveRepo,
  activeView,
  gitEnv,
  checkingGit,
  status,
  loadingStatus,
  summaryChangeCount = null,
  mutating,
  committing,
  selectedFile,
  activeDiff,
  loadingDiff,
  diffMode,
  diffIgnoreWhitespace,
  diffWordWrap,
  pendingDiscard,
  stashes,
  pendingDropStash,
  worktrees,
  loadingWorktrees,
  pendingRemoveWorktree,
  pendingMergeWorktree = null,
  pendingLockWorktree = null,
  branches,
  tags = [],
  remotes = [],
  commits,
  historyHasMore,
  loadingHistory,
  loadingMoreHistory,
  historyCurrentOnly,
  selectedCommit,
  historyScrollRequest,
  onHistoryScrollRequestHandled,
  commitFiles,
  loadingCommitFiles,
  changesShortcutsEnabled = true,
  historyShortcutsEnabled = true,
  historyVisible = true,
  onOpenRepo,
  onCloneRepo,
  onOpenHistory,
  onRefreshStatus,
  onSelectFile,
  onDiffModeChange,
  onDiffIgnoreWhitespaceChange,
  onDiffWordWrapChange,
  onOpenChangesReview,
  onOpenHistoryReview,
  onStagePaths,
  onUnstagePaths,
  onRequestDiscardFile,
  onRequestDiscardFiles,
  onRequestStashPaths,
  changesViewMode,
  onChangesViewModeChange,
  initialCommitDraft,
  onCommitDraftChange,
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
  onConfirmDiscard,
  onCancelDiscard,
  onCommit,
  onAmendCommit,
  onRequestUndoLastCommit,
  onRequestRevertHead,
  onOpenRepoConfig,
  onCopyAllDiff,
  onExportWorkspacePatch,
  onOpenApplyPatch,
  onCopyFileDiff,
  commitDraftSeed = null,
  onRequestCreateStash,
  onInspectLatestStash,
  onOpenChangeFileMenu,
  onOpenChangeDirMenu,
  onConfirmDropStash,
  onCancelDropStash,
  onRequestAbortOperation,
  onContinueRebase,
  onRequestSkipRebase,
  onRefreshWorktrees,
  onSelectWorktree,
  onCreateWorktree,
  onRequestRemoveWorktree,
  onConfirmRemoveWorktree,
  onCancelRemoveWorktree,
  onRequestMergeWorktree,
  onConfirmMergeWorktree,
  onCancelMergeWorktree,
  onRequestLockWorktree,
  onConfirmLockWorktree,
  onCancelLockWorktree,
  onUnlockWorktree,
  onPruneWorktrees,
  onHistoryScopeChange,
  onRefreshHistory,
  onLoadMoreHistory,
  onSelectCommit,
  onRequestMergeCommit,
  onRequestCreateBranchFromCommit,
  onRequestCreateTagFromCommit,
  onOpenCommitMenu,
  onOpenBranchMenu,
  onOpenTagMenu,
  onCopyHash,
  onCopyEmail,
  onOpenReflog,
  onOpenCommitInBrowser,
  onCopyPath,
  onRevealPath,
  historySearchFilters,
  onHistorySearchFiltersChange,
  onOpenFileHistory,
  onOpenCommitFileMenu,
  onCompareCommits,
  hasInProgressOp = false,
  onRequestInteractiveRebase,
  onCompareWorktree,
  onReviewWorktreeChanges,
  nativeIde,
  runSessionsByWorktree,
  hasActiveRun,
  onRunWorktree,
  onStopWorktreeRun,
  onOpenWorktreeRunLogs,
  onOpenRunLogsDrawer,
  onOpenInNativeIde,
  insightsCodeStats = null,
  insightsHeatmap = null,
  insightsRadar = null,
  loadingInsights = false,
  insightsCodeStatsError = null,
  insightsHeatmapError = null,
  insightsRadarError = null,
  onRefreshInsights,
  onJumpToHistoryByDate,
  onOpenRepoCacheModal,
  onCacheCleaned,
  diskCacheRefreshKey = 0,
}: WorkspaceViewProps) {
  const { locale, t } = useI18n()
  const shortcuts = useShortcuts()
  const openRepoHint = shortcuts.format('openRepo')
  const cloneRepoHint = shortcuts.format('cloneRepo')
  const [galleryOpen, setGalleryOpen] = useState(false)
  const [returnToGallery, setReturnToGallery] = useState(false)

  useEffect(() => {
    setGalleryOpen(false)
    setReturnToGallery(false)
  }, [effectiveRepoPath, activeView])

  const imageFiles = useMemo(
    () =>
      [...(status?.staged ?? []), ...(status?.unstaged ?? [])].filter(
        (file) => isImagePath(file.path) && file.status !== 'U',
      ),
    [status],
  )

  useEffect(() => {
    if (imageFiles.length === 0) {
      setGalleryOpen(false)
      setReturnToGallery(false)
    }
  }, [imageFiles.length])

  const selectedImageSources = useMemo(
    () => (selectedFile ? resolveWorkingImageSources(selectedFile) : null),
    [selectedFile],
  )
  const selectedImageIndex = selectedFile
    ? imageFiles.findIndex(
        (file) => file.path === selectedFile.path && file.staged === selectedFile.staged,
      )
    : -1
  const imageNav: ImageNav | null =
    selectedImageSources && selectedImageIndex >= 0
      ? {
          index: selectedImageIndex,
          total: imageFiles.length,
          onStep: (delta) => {
            const next = imageFiles[stepIndex(selectedImageIndex, delta, imageFiles.length)]
            if (next) onSelectFile(next)
          },
        }
      : null

  const gitStatusBadge = (() => {
    if (checkingGit && !gitEnv) {
      return (
        <CapsuleBadge variant="subtle" dot>
          {t('workspace.empty.gitChecking')}
        </CapsuleBadge>
      )
    }
    if (gitEnv?.available && gitEnv.version) {
      return (
        <CapsuleBadge variant="success" dot mono>
          {t('workspace.empty.gitReady', { version: gitEnv.version })}
        </CapsuleBadge>
      )
    }
    return (
      <CapsuleBadge variant="warning" dot>
        {t('workspace.empty.gitUnavailable')}
      </CapsuleBadge>
    )
  })()

  if (!activeRepo || !effectiveRepoPath) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <div className="w-full max-w-[540px] space-y-4">
          <EmptyState
            eyebrow="MONOGIT"
            title={t('workspace.empty.title')}
            description={t('workspace.empty.description')}
            action={
              <div className="flex flex-wrap items-center justify-center gap-2.5">
                <Button
                  variant="primary"
                  size="md"
                  leftIcon={<FolderPlus className="h-4 w-4" strokeWidth={1.65} />}
                  onClick={onOpenRepo}
                >
                  <span className="inline-flex items-center gap-2">
                    <span>{t('workspace.empty.openAction')}</span>
                    {openRepoHint && (
                      <Kbd className="border-transparent bg-[var(--on-accent)]/15 text-[var(--on-accent)]">
                        {openRepoHint}
                      </Kbd>
                    )}
                  </span>
                </Button>
                {onCloneRepo && (
                  <Button
                    variant="secondary"
                    size="md"
                    leftIcon={<Download className="h-4 w-4" strokeWidth={1.65} />}
                    onClick={onCloneRepo}
                  >
                    <span className="inline-flex items-center gap-2">
                      <span>{t('workspace.empty.cloneAction')}</span>
                      {cloneRepoHint && <Kbd>{cloneRepoHint}</Kbd>}
                    </span>
                  </Button>
                )}
              </div>
            }
          />
          <div className="flex justify-center">{gitStatusBadge}</div>
        </div>
      </div>
    )
  }

  if (activeRepoUnavailable) {
    const isNotGit = activeRepoUnavailable.reason === 'not-git'
    const busy = relocatingRepo || retryingRepo || removingRepo
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <div className="w-full max-w-[540px]">
          <EmptyState
            eyebrow={isNotGit ? 'NOT A GIT REPOSITORY' : 'REPOSITORY NOT FOUND'}
            title={t(
              isNotGit ? 'repoMissing.titleNotGit' : 'repoMissing.titleMissing',
              { name: activeRepo.name },
            )}
            description={
              <span className="flex flex-col items-center gap-3">
                <span>
                  {t(isNotGit ? 'repoMissing.descNotGit' : 'repoMissing.descMissing')}
                </span>
                <span className="flex w-full items-center gap-2 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 py-2 text-left">
                  <span className="type-code min-w-0 flex-1 [overflow-wrap:anywhere] text-[var(--text-secondary)]">
                    {activeRepo.path}
                  </span>
                  <Tooltip content={t('topbar.copyPath')} side="top">
                    <button
                      type="button"
                      aria-label={t('topbar.copyPath')}
                      onClick={() => onCopyPath(activeRepo.path)}
                      className="focus-ring inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                    >
                      <Copy className="h-3.5 w-3.5" strokeWidth={1.65} />
                    </button>
                  </Tooltip>
                </span>
                {activeRepoUnavailable.errorMessage && (
                  <span
                    role="alert"
                    className="block w-full space-y-1 rounded-[var(--radius-control)] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3.5 py-2.5 text-left"
                  >
                    <Eyebrow className="text-[var(--danger)]">ERROR</Eyebrow>
                    <span className="type-compact block [overflow-wrap:anywhere] text-[var(--text-primary)]">
                      {activeRepoUnavailable.errorMessage}
                    </span>
                  </span>
                )}
              </span>
            }
            action={
              <>
                {onRelocateActiveRepo && (
                  <Button
                    variant="primary"
                    size="md"
                    isLoading={relocatingRepo}
                    disabled={busy && !relocatingRepo}
                    leftIcon={<FolderSearch className="h-4 w-4" strokeWidth={1.65} />}
                    onClick={onRelocateActiveRepo}
                  >
                    {t('repoMissing.relocateAction')}
                  </Button>
                )}
                {onRetryActiveRepo && (
                  <Button
                    variant="secondary"
                    size="md"
                    isLoading={retryingRepo}
                    disabled={busy && !retryingRepo}
                    leftIcon={<RefreshCw className="h-4 w-4" strokeWidth={1.65} />}
                    onClick={onRetryActiveRepo}
                  >
                    {t('repoMissing.retryAction')}
                  </Button>
                )}
                {onRemoveActiveRepo && (
                  <Button
                    variant="destructive"
                    size="md"
                    isLoading={removingRepo}
                    disabled={busy && !removingRepo}
                    leftIcon={<Trash2 className="h-4 w-4" strokeWidth={1.65} />}
                    onClick={onRemoveActiveRepo}
                  >
                    {t('repoMissing.removeAction')}
                  </Button>
                )}
              </>
            }
          />
        </div>
      </div>
    )
  }

  const hasLocalChanges =
    (status?.staged.length ?? 0) + (status?.unstaged.length ?? 0) > 0
  const isCleanWorkspace =
    status !== null
      ? !hasLocalChanges
      : Boolean(loadingStatus && summaryChangeCount === 0)
  const isStatusPending = status === null && loadingStatus && !isCleanWorkspace
  const currentBranchLabel = status?.branch ?? activeRepo.headLabel ?? 'HEAD'
  const unresolvedCount = (status?.unstaged ?? []).filter(
    (file) => file.status === 'U',
  ).length
  const canStashInstead =
    !resolveInProgressOp(status) &&
    unresolvedCount === 0 &&
    !pendingDiscard?.repoPath

  const handleStashInstead = canStashInstead
    ? (pending: PendingDiscard) => {
        if (pending.type === 'files') {
          if (pending.scope === 'all-workspace') {
            onCancelDiscard()
            onRequestCreateStash('all')
            return
          }
          if (pending.scope === 'all-unstaged' && !pending.label) {
            onCancelDiscard()
            onRequestCreateStash((status?.staged.length ?? 0) > 0 ? 'keep-index' : 'all')
            return
          }
          const paths = collectStashablePaths(pending.files)
          if (paths.length > 0 && onRequestStashPaths) {
            onCancelDiscard()
            onRequestStashPaths(paths)
          }
          return
        }
        if (pending.type === 'file') {
          const paths = collectStashablePaths([pending.file])
          if (paths.length > 0 && onRequestStashPaths) {
            onCancelDiscard()
            onRequestStashPaths(paths)
          }
        }
      }
    : undefined
  const stashShortcut = shortcuts.format('stashChanges')
  const stashButtonTooltip = hasLocalChanges
    ? appendShortcutHint(t('workspace.changes.stashActionTooltipPlain'), stashShortcut, locale)
    : stashes.length > 0
      ? t('workspace.changes.stashInspectTooltip', { count: stashes.length })
      : t('shell.sidebar.newStashDisabledTooltip')
  const canClickStashButton = hasLocalChanges || stashes.length > 0

  return (
    <>
      {activeView === 'history' ? (
        <HistoryView
          repoPath={effectiveRepoPath}
          branches={branches}
          tags={tags}
          remotes={remotes}
          currentBranch={currentBranchLabel}
          isDetached={Boolean(status?.isDetached)}
          commits={commits}
          hasMore={historyHasMore}
          loading={loadingHistory}
          loadingMore={loadingMoreHistory}
          mutating={mutating}
          historyCurrentOnly={historyCurrentOnly}
          selectedCommit={selectedCommit}
          scrollRequest={historyScrollRequest}
          onScrollRequestHandled={onHistoryScrollRequestHandled}
          commitFiles={commitFiles}
          loadingCommitFiles={loadingCommitFiles}
          shortcutsEnabled={historyShortcutsEnabled}
          isVisible={historyVisible}
          onHistoryScopeChange={onHistoryScopeChange}
          onRefresh={onRefreshHistory}
          onLoadMore={onLoadMoreHistory}
          onSelectCommit={onSelectCommit}
          onOpenReview={onOpenHistoryReview}
          onRequestMergeCommit={onRequestMergeCommit}
          onRequestCreateBranchFromCommit={onRequestCreateBranchFromCommit}
          onRequestCreateTagFromCommit={onRequestCreateTagFromCommit}
          onOpenCommitMenu={onOpenCommitMenu}
          onOpenBranchMenu={onOpenBranchMenu}
          onOpenTagMenu={onOpenTagMenu}
          onCopyHash={onCopyHash}
          onCopyEmail={onCopyEmail}
          onOpenReflog={onOpenReflog}
          onOpenCommitInBrowser={onOpenCommitInBrowser}
          searchFilters={historySearchFilters}
          onSearchFiltersChange={onHistorySearchFiltersChange}
          onOpenFileHistory={onOpenFileHistory}
          onOpenCommitFileMenu={onOpenCommitFileMenu}
          onCompareCommits={onCompareCommits}
          hasInProgressOp={hasInProgressOp}
          onRequestInteractiveRebase={onRequestInteractiveRebase}
        />
      ) : activeView === 'worktrees' ? (
        <WorktreesView
          mainRepoPath={mainRepoPath ?? effectiveRepoPath}
          activeWorktreePath={effectiveRepoPath}
          worktrees={worktrees}
          branches={branches}
          loading={loadingWorktrees}
          mutating={mutating}
          onRefresh={onRefreshWorktrees}
          onSelectWorktree={onSelectWorktree}
          onCreateWorktree={onCreateWorktree}
          onRequestRemoveWorktree={onRequestRemoveWorktree}
          onRequestMergeWorktree={onRequestMergeWorktree}
          onRequestLockWorktree={onRequestLockWorktree}
          onUnlockWorktree={onUnlockWorktree}
          onPruneWorktrees={onPruneWorktrees}
          onCopyPath={onCopyPath}
          onRevealPath={onRevealPath}
          onOpenInEditor={onOpenInEditor ? (path) => onOpenInEditor(path) : undefined}
          onOpenInTerminal={onOpenInTerminal}
          onCompareWorktree={onCompareWorktree}
          onReviewWorktreeChanges={onReviewWorktreeChanges}
          nativeIde={nativeIde}
          runSessionsByWorktree={runSessionsByWorktree}
          hasActiveRun={hasActiveRun}
          onRunWorktree={onRunWorktree}
          onStopWorktreeRun={onStopWorktreeRun}
          onOpenWorktreeRunLogs={onOpenWorktreeRunLogs}
          onOpenRunLogsDrawer={onOpenRunLogsDrawer}
          onOpenInNativeIde={onOpenInNativeIde}
        />
      ) : activeView === 'insights' ? (
        <InsightsView
          repoPath={effectiveRepoPath}
          repoName={activeRepo.name}
          branchLabel={currentBranchLabel}
          codeStats={insightsCodeStats}
          heatmap={insightsHeatmap}
          radar={insightsRadar}
          loading={loadingInsights}
          codeStatsError={insightsCodeStatsError}
          heatmapError={insightsHeatmapError}
          radarError={insightsRadarError}
          onRefresh={() => onRefreshInsights?.()}
          onJumpToHistoryByDate={onJumpToHistoryByDate}
          onOpenFileHistory={onOpenFileHistory}
          onOpenInEditor={onOpenInEditor ? (absPath) => onOpenInEditor(absPath) : undefined}
          onRevealPath={onRevealPath}
          onOpenRepoCacheModal={onOpenRepoCacheModal}
          onCacheCleaned={
            onCacheCleaned
              ? () =>
                  onCacheCleaned(
                    effectiveRepoPath === activeRepo.path
                      ? [effectiveRepoPath]
                      : [effectiveRepoPath, activeRepo.path],
                  )
              : undefined
          }
          diskCacheRefreshKey={diskCacheRefreshKey}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          <ChangesListPane
            repoPath={effectiveRepoPath}
            branchLabel={currentBranchLabel}
            status={status}
            loading={loadingStatus}
            mutating={mutating}
            committing={committing}
            selectedFile={galleryOpen ? null : selectedFile}
            imageCount={imageFiles.length}
            galleryOpen={galleryOpen}
            onToggleGallery={() => {
              setGalleryOpen((prev) => !prev)
              setReturnToGallery(false)
            }}
            onOpenReview={
              onOpenChangesReview
                ? (mode) => onOpenChangesReview(mode, selectedFile)
                : undefined
            }
            headerSlot={
              <Tooltip content={stashButtonTooltip} side="bottom">
                <Button
                  variant={hasLocalChanges || stashes.length === 0 ? 'ghost' : 'secondary'}
                  size={stashes.length > 0 ? 'sm' : 'icon-sm'}
                  disabled={!canClickStashButton || mutating}
                  aria-label={stashButtonTooltip}
                  leftIcon={
                    stashes.length > 0 ? (
                      <Archive
                        aria-hidden="true"
                        className="h-3.5 w-3.5 text-[var(--text-secondary)]"
                        strokeWidth={1.65}
                      />
                    ) : undefined
                  }
                  onClick={() => {
                    if (hasLocalChanges) {
                      onRequestCreateStash()
                    } else if (stashes.length > 0) {
                      onInspectLatestStash()
                    }
                  }}
                  className={cn('h-7', stashes.length > 0 ? 'gap-1.5 px-2' : 'w-7')}
                >
                  {stashes.length > 0 ? (
                    <span className="type-meta-mono tabular-nums text-[var(--text-primary)]">
                      {stashes.length}
                    </span>
                  ) : (
                    <Archive aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={1.65} />
                  )}
                </Button>
              </Tooltip>
            }
            onSelectFile={(file) => {
              setGalleryOpen(false)
              setReturnToGallery(false)
              onSelectFile(file)
            }}
            onRefresh={onRefreshStatus}
            onStagePaths={onStagePaths}
            onUnstagePaths={onUnstagePaths}
            onRequestDiscardFiles={onRequestDiscardFiles}
            onRequestStashPaths={onRequestStashPaths}
            onRequestCreateStash={onRequestCreateStash}
            viewMode={changesViewMode}
            onViewModeChange={onChangesViewModeChange}
            initialDraft={initialCommitDraft}
            onCommitDraftChange={onCommitDraftChange}
            onRequestAbortOperation={onRequestAbortOperation}
            onContinueRebase={onContinueRebase}
            onRequestSkipRebase={onRequestSkipRebase}
            onOpenFileMenu={onOpenChangeFileMenu}
            onOpenDirMenu={onOpenChangeDirMenu}
            onCommit={onCommit}
            onAmendCommit={onAmendCommit}
            onRequestUndoLastCommit={onRequestUndoLastCommit}
            onRequestRevertHead={onRequestRevertHead}
            onOpenRepoConfig={onOpenRepoConfig}
            onCopyAllDiff={onCopyAllDiff}
            onExportWorkspacePatch={onExportWorkspacePatch}
            onOpenApplyPatch={onOpenApplyPatch}
            commitDraftSeed={commitDraftSeed}
          />

          {galleryOpen ? (
            <ImageGalleryPane
              repoPath={effectiveRepoPath}
              files={imageFiles}
              activeFile={selectedFile}
              mutating={mutating}
              onOpenFile={(file) => {
                setGalleryOpen(false)
                setReturnToGallery(true)
                onSelectFile(file)
              }}
              onStagePaths={onStagePaths}
              onUnstagePaths={onUnstagePaths}
              onRequestDiscardFile={onRequestDiscardFile}
            />
          ) : (
            <DiffViewerPane
              repoPath={effectiveRepoPath}
              shortcutsEnabled={changesShortcutsEnabled}
              selectedFile={selectedFile}
              diff={activeDiff}
              loading={loadingDiff}
              mutating={mutating}
              diffMode={diffMode}
              ignoreWhitespace={diffIgnoreWhitespace}
              wordWrap={diffWordWrap}
              statusLoading={isStatusPending}
              isCleanWorkspace={isCleanWorkspace}
              cleanBranchLabel={currentBranchLabel}
              cleanHeadShortHash={commits[0]?.shortHash ?? null}
              cleanStashCount={stashes.length}
              onDiffModeChange={onDiffModeChange}
              onIgnoreWhitespaceChange={onDiffIgnoreWhitespaceChange}
              onWordWrapChange={onDiffWordWrapChange}
              onOpenHistory={onOpenHistory}
              onOpenStashes={onInspectLatestStash}
              onStageFile={(path) => onStagePaths([path])}
              onUnstageFile={(path) => onUnstagePaths([path])}
              onRequestDiscardFile={onRequestDiscardFile}
              onStageHunk={onStageHunk}
              onUnstageHunk={onUnstageHunk}
              onRequestDiscardHunk={onRequestDiscardHunk}
              onStageLines={onStageLines}
              onUnstageLines={onUnstageLines}
              onRequestDiscardLines={onRequestDiscardLines}
              onResolveConflict={onResolveConflict}
              onSaveResolvedConflict={onSaveResolvedConflict}
              onOpenInEditor={onOpenInEditor}
              onOpenInTerminal={onOpenInTerminal}
              onCopyPath={onCopyPath}
              onRevealPath={onRevealPath}
              onOpenDedicatedReview={
                onOpenChangesReview && selectedFile
                  ? () => onOpenChangesReview('single', selectedFile)
                  : undefined
              }
              onOpenFileHistory={
                onOpenFileHistory
                  ? (filePath, mode) => onOpenFileHistory(filePath, mode)
                  : undefined
              }
              onCopyFileDiff={onCopyFileDiff}
              imageSources={selectedImageSources}
              imageNav={imageNav}
              onBackToGallery={returnToGallery ? () => setGalleryOpen(true) : undefined}
            />
          )}
        </div>
      )}

      {/* 丢弃文件/批量/Hunk/选中行确认弹窗 */}
      <DiscardConfirmDialog
        pendingDiscard={pendingDiscard}
        stagedCount={status?.staged.length ?? 0}
        mutating={mutating}
        onCancel={onCancelDiscard}
        onConfirm={onConfirmDiscard}
        onStashInstead={handleStashInstead}
      />

      {/* 删除储藏确认弹窗 */}
      <ConfirmDialog
        open={pendingDropStash !== null}
        onOpenChange={(open) => {
          if (!open && !mutating) onCancelDropStash()
        }}
        title={t('stash.dropConfirmTitle')}
        description={
          pendingDropStash
            ? t('stash.dropConfirmDesc', {
                reference: pendingDropStash.reference,
                message: pendingDropStash.message,
              })
            : ''
        }
        confirmText={t('stash.drop')}
        destructive
        isLoading={mutating}
        onConfirm={onConfirmDropStash}
      />

      {/* 移除 Worktree 确认弹窗（合并状态 / 解锁确认 / 本地分支连带清理） */}
      <RemoveWorktreeDialog
        open={pendingRemoveWorktree !== null}
        target={pendingRemoveWorktree}
        mutating={mutating}
        onClose={onCancelRemoveWorktree}
        onConfirm={onConfirmRemoveWorktree}
      />

      {/* Worktree 合入主分支并清理弹窗 */}
      <MergeAndCleanupWorktreeDialog
        open={pendingMergeWorktree !== null}
        target={pendingMergeWorktree}
        mainWorktree={worktrees.find((wt) => wt.isMain) ?? null}
        mutating={mutating}
        onClose={() => onCancelMergeWorktree?.()}
        onGoReviewWorktree={onSelectWorktree}
        onSubmit={async (params) =>
          onConfirmMergeWorktree ? onConfirmMergeWorktree(params) : false
        }
      />

      {/* Worktree 锁定原因弹窗 */}
      <LockWorktreeDialog
        open={pendingLockWorktree !== null}
        target={pendingLockWorktree}
        mutating={mutating}
        onClose={() => onCancelLockWorktree?.()}
        onConfirm={async (reason) => {
          if (onConfirmLockWorktree) {
            await onConfirmLockWorktree(reason)
          }
        }}
      />
    </>
  )
}
