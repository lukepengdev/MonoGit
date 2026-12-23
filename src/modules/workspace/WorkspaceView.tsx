import { useEffect, useMemo, useState } from 'react'
import { Download, FolderPlus } from 'lucide-react'
import type { WorkspaceViewId } from '@/components/layout/Sidebar'
import { Button, CapsuleBadge, ConfirmDialog, EmptyState, Kbd } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { useShortcuts } from '@/lib/shortcuts'
import type {
  BranchInfo,
  CommitFileChange,
  CommitSummary,
  ConflictResolution,
  DiffHunk,
  FileDiff,
  GitEnvironment,
  RepoRecord,
  RepoStatus,
  StashEntry,
  StatusFile,
  TagInfo,
  WorktreeAddMode,
  WorktreeInfo,
} from '@/lib/tauri'
import type { CreateBranchDialogRequest, MergeRequestTarget } from './BranchDialogs'
import type { CreateTagDialogRequest } from './TagDialogs'
import { ChangesListPane } from './ChangesListPane'
import type { ChangesReviewDisplayMode } from './changes-review-helpers'
import type { CommitReviewDisplayMode } from './CommitDedicatedReviewView'
import { DiffViewerPane, type DiffViewMode } from './DiffViewerPane'
import { HistoryView, type HistoryScrollRequest } from './HistoryView'
import { isImagePath, resolveWorkingImageSources, stepIndex } from './image-helpers'
import type { ImageNav } from './ImageCompareCanvas'
import { ImageGalleryPane } from './ImageGalleryPane'
import { StashPopover } from './StashPopover'
import { WorktreesView } from './WorktreesView'

export type PendingDiscard =
  | { type: 'file'; file: StatusFile }
  | { type: 'hunk'; diff: FileDiff; hunk: DiffHunk }

export interface WorkspaceViewProps {
  activeRepo: RepoRecord | null
  effectiveRepoPath: string | null
  mainRepoPath: string | null
  activeView: WorkspaceViewId
  gitEnv: GitEnvironment | null
  checkingGit: boolean
  status: RepoStatus | null
  loadingStatus: boolean
  mutating: boolean
  committing: boolean
  selectedFile: StatusFile | null
  activeDiff: FileDiff | null
  loadingDiff: boolean
  diffMode: DiffViewMode
  pendingDiscard: PendingDiscard | null
  stashes: readonly StashEntry[]
  loadingStashes: boolean
  pendingDropStash: StashEntry | null
  worktrees: readonly WorktreeInfo[]
  loadingWorktrees: boolean
  pendingRemoveWorktree: WorktreeInfo | null
  branches: readonly BranchInfo[]
  tags?: readonly TagInfo[]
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
  historyShortcutsEnabled?: boolean
  historyVisible?: boolean
  onOpenRepo: () => void
  onCloneRepo?: () => void
  onOpenHistory?: () => void
  onRefreshStatus: () => void
  onSelectFile: (file: StatusFile) => void
  onDiffModeChange: (mode: DiffViewMode) => void
  onOpenChangesReview?: (mode: ChangesReviewDisplayMode, file?: StatusFile | null) => void
  onOpenHistoryReview: (mode: CommitReviewDisplayMode, fileIndex: number) => void
  onStagePaths: (paths: string[]) => void
  onUnstagePaths: (paths: string[]) => void
  onRequestDiscardFile: (file: StatusFile) => void
  onStageHunk: (diff: FileDiff, hunk: DiffHunk) => void
  onUnstageHunk: (diff: FileDiff, hunk: DiffHunk) => void
  onRequestDiscardHunk: (diff: FileDiff, hunk: DiffHunk) => void
  onResolveConflict?: (path: string, resolution: ConflictResolution) => void
  onConfirmDiscard: () => Promise<void>
  onCancelDiscard: () => void
  onCommit: (message: string) => Promise<boolean>
  onOpenStashPopover: () => void
  onStashPush: (message: string, includeUntracked: boolean) => Promise<boolean>
  onStashApply: (reference: string) => Promise<boolean>
  onStashPop: (reference: string) => Promise<boolean>
  onRequestDropStash: (entry: StashEntry) => void
  onConfirmDropStash: () => Promise<void>
  onCancelDropStash: () => void
  onRequestAbortMerge: () => void
  onRefreshWorktrees: () => void
  onSelectWorktree: (worktreePath: string) => void
  onCreateWorktree: (params: {
    targetPath: string
    mode: WorktreeAddMode
    branchName?: string
  }) => Promise<boolean>
  onRequestRemoveWorktree: (wt: WorktreeInfo) => void
  onConfirmRemoveWorktree: () => Promise<void>
  onCancelRemoveWorktree: () => void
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
  onCopyPath: (path: string) => void
  onRevealPath: (path: string) => void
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
  activeView,
  gitEnv,
  checkingGit,
  status,
  loadingStatus,
  mutating,
  committing,
  selectedFile,
  activeDiff,
  loadingDiff,
  diffMode,
  pendingDiscard,
  stashes,
  loadingStashes,
  pendingDropStash,
  worktrees,
  loadingWorktrees,
  pendingRemoveWorktree,
  branches,
  tags = [],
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
  historyShortcutsEnabled = true,
  historyVisible = true,
  onOpenRepo,
  onCloneRepo,
  onOpenHistory,
  onRefreshStatus,
  onSelectFile,
  onDiffModeChange,
  onOpenChangesReview,
  onOpenHistoryReview,
  onStagePaths,
  onUnstagePaths,
  onRequestDiscardFile,
  onStageHunk,
  onUnstageHunk,
  onRequestDiscardHunk,
  onResolveConflict,
  onConfirmDiscard,
  onCancelDiscard,
  onCommit,
  onOpenStashPopover,
  onStashPush,
  onStashApply,
  onStashPop,
  onRequestDropStash,
  onConfirmDropStash,
  onCancelDropStash,
  onRequestAbortMerge,
  onRefreshWorktrees,
  onSelectWorktree,
  onCreateWorktree,
  onRequestRemoveWorktree,
  onConfirmRemoveWorktree,
  onCancelRemoveWorktree,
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
  onCopyPath,
  onRevealPath,
}: WorkspaceViewProps) {
  const { t } = useI18n()
  const shortcuts = useShortcuts()
  const openRepoHint = shortcuts.format('openRepo')
  const cloneRepoHint = shortcuts.format('cloneRepo')
  const [stashOpen, setStashOpen] = useState(false)
  const [galleryOpen, setGalleryOpen] = useState(false)
  const [returnToGallery, setReturnToGallery] = useState(false)

  useEffect(() => {
    setStashOpen(false)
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

  const hasLocalChanges =
    (status?.staged.length ?? 0) + (status?.unstaged.length ?? 0) > 0
  const isCleanWorkspace = status !== null && !hasLocalChanges
  const currentBranchLabel = status?.branch ?? activeRepo.headLabel ?? 'HEAD'

  return (
    <>
      {activeView === 'history' ? (
        <HistoryView
          branches={branches}
          tags={tags}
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
          onPruneWorktrees={onPruneWorktrees}
          onCopyPath={onCopyPath}
          onRevealPath={onRevealPath}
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
              <StashPopover
                stashes={stashes}
                hasLocalChanges={hasLocalChanges}
                loading={loadingStashes}
                mutating={mutating}
                open={stashOpen}
                onOpenChange={setStashOpen}
                onOpenPopover={onOpenStashPopover}
                onStashPush={onStashPush}
                onStashApply={onStashApply}
                onStashPop={onStashPop}
                onRequestDropStash={onRequestDropStash}
              />
            }
            onSelectFile={(file) => {
              setGalleryOpen(false)
              setReturnToGallery(false)
              onSelectFile(file)
            }}
            onRefresh={onRefreshStatus}
            onStagePaths={onStagePaths}
            onUnstagePaths={onUnstagePaths}
            onRequestDiscardFile={onRequestDiscardFile}
            onRequestAbortMerge={onRequestAbortMerge}
            onCommit={onCommit}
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
              selectedFile={selectedFile}
              diff={activeDiff}
              loading={loadingDiff}
              mutating={mutating}
              diffMode={diffMode}
              isCleanWorkspace={isCleanWorkspace}
              cleanBranchLabel={currentBranchLabel}
              cleanHeadShortHash={commits[0]?.shortHash ?? null}
              cleanStashCount={stashes.length}
              onDiffModeChange={onDiffModeChange}
              onOpenHistory={onOpenHistory}
              onOpenStashes={() => {
                setStashOpen(true)
                onOpenStashPopover()
              }}
              onStageFile={(path) => onStagePaths([path])}
              onUnstageFile={(path) => onUnstagePaths([path])}
              onRequestDiscardFile={onRequestDiscardFile}
              onStageHunk={onStageHunk}
              onUnstageHunk={onUnstageHunk}
              onRequestDiscardHunk={onRequestDiscardHunk}
              onResolveConflict={onResolveConflict}
              onCopyPath={onCopyPath}
              onRevealPath={onRevealPath}
              onOpenDedicatedReview={
                onOpenChangesReview && selectedFile
                  ? () => onOpenChangesReview('single', selectedFile)
                  : undefined
              }
              imageSources={selectedImageSources}
              imageNav={imageNav}
              onBackToGallery={returnToGallery ? () => setGalleryOpen(true) : undefined}
            />
          )}
        </div>
      )}

      {/* 丢弃文件/Hunk 确认弹窗 */}
      <ConfirmDialog
        open={pendingDiscard !== null}
        onOpenChange={(open) => {
          if (!open && !mutating) onCancelDiscard()
        }}
        title={
          pendingDiscard?.type === 'hunk'
            ? t('workspace.discard.hunkTitle')
            : t('workspace.discard.fileTitle')
        }
        description={
          pendingDiscard?.type === 'hunk'
            ? t('workspace.discard.hunkDesc', {
                path: pendingDiscard.diff.path,
                header: pendingDiscard.hunk.header,
              })
            : pendingDiscard?.type === 'file'
              ? t('workspace.discard.fileDesc', { path: pendingDiscard.file.path })
              : ''
        }
        confirmText={t('workspace.discard.confirmAction')}
        destructive
        isLoading={mutating}
        onConfirm={onConfirmDiscard}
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

      {/* 移除 Worktree 确认弹窗（脏工作树强制提示） */}
      <ConfirmDialog
        open={pendingRemoveWorktree !== null}
        onOpenChange={(open) => {
          if (!open && !mutating) onCancelRemoveWorktree()
        }}
        title={t('worktree.remove.title')}
        description={
          pendingRemoveWorktree
            ? pendingRemoveWorktree.isPrunable || !pendingRemoveWorktree.exists
              ? t('worktree.remove.descPrunable', { path: pendingRemoveWorktree.path })
              : pendingRemoveWorktree.isDirty
                ? t('worktree.remove.descDirty', {
                    path: pendingRemoveWorktree.path,
                    count: pendingRemoveWorktree.changeCount,
                  })
                : t('worktree.remove.descClean', { path: pendingRemoveWorktree.path })
            : ''
        }
        confirmText={
          pendingRemoveWorktree?.isPrunable || (pendingRemoveWorktree && !pendingRemoveWorktree.exists)
            ? t('worktree.remove.confirmPrune')
            : pendingRemoveWorktree?.isDirty
              ? t('worktree.remove.confirmForce')
              : t('worktree.remove.confirmClean')
        }
        destructive
        isLoading={mutating}
        onConfirm={onConfirmRemoveWorktree}
      />
    </>
  )
}
