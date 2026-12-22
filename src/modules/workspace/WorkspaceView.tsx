import { FolderPlus } from 'lucide-react'
import type { WorkspaceViewId } from '@/components/layout/Sidebar'
import { Button, CapsuleBadge, ConfirmDialog, EmptyState, Kbd } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import type {
  DiffHunk,
  FileDiff,
  GitEnvironment,
  RepoRecord,
  RepoStatus,
  StatusFile,
} from '@/lib/tauri'
import { ChangesListPane } from './ChangesListPane'
import { DiffViewerPane, type DiffViewMode } from './DiffViewerPane'

export type PendingDiscard =
  | { type: 'file'; file: StatusFile }
  | { type: 'hunk'; diff: FileDiff; hunk: DiffHunk }

export interface WorkspaceViewProps {
  activeRepo: RepoRecord | null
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
  onOpenRepo: () => void
  onRefreshStatus: () => void
  onSelectFile: (file: StatusFile) => void
  onDiffModeChange: (mode: DiffViewMode) => void
  onStagePaths: (paths: string[]) => void
  onUnstagePaths: (paths: string[]) => void
  onRequestDiscardFile: (file: StatusFile) => void
  onStageHunk: (diff: FileDiff, hunk: DiffHunk) => void
  onUnstageHunk: (diff: FileDiff, hunk: DiffHunk) => void
  onRequestDiscardHunk: (diff: FileDiff, hunk: DiffHunk) => void
  onConfirmDiscard: () => Promise<void>
  onCancelDiscard: () => void
  onCommit: (message: string) => Promise<boolean>
  onCopyPath: (path: string) => void
  onRevealPath: (path: string) => void
}

/**
 * MonoGit 三栏工作区视图：
 * - 未打开仓库时居中展示 Mono 2.0 EmptyState；
 * - 已打开仓库时承载中栏变更列表 / 历史槽位 + 右栏 Diff 审阅器 + 破坏性丢弃确认弹窗。
 */
export function WorkspaceView({
  activeRepo,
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
  onOpenRepo,
  onRefreshStatus,
  onSelectFile,
  onDiffModeChange,
  onStagePaths,
  onUnstagePaths,
  onRequestDiscardFile,
  onStageHunk,
  onUnstageHunk,
  onRequestDiscardHunk,
  onConfirmDiscard,
  onCancelDiscard,
  onCommit,
  onCopyPath,
  onRevealPath,
}: WorkspaceViewProps) {
  const { t, term } = useI18n()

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

  if (!activeRepo) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <div className="w-full max-w-[540px] space-y-4">
          <EmptyState
            eyebrow="MONOGIT"
            title={t('workspace.empty.title')}
            description={t('workspace.empty.description')}
            action={
              <Button
                variant="primary"
                size="md"
                leftIcon={<FolderPlus className="h-4 w-4" strokeWidth={1.65} />}
                onClick={onOpenRepo}
              >
                <span className="inline-flex items-center gap-2">
                  <span>{t('workspace.empty.openAction')}</span>
                  <Kbd className="border-transparent bg-[var(--on-accent)]/15 text-[var(--on-accent)]">
                    ⌘O
                  </Kbd>
                </span>
              </Button>
            }
          />
          <div className="flex justify-center">{gitStatusBadge}</div>
        </div>
      </div>
    )
  }

  if (activeView === 'history') {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <EmptyState
          eyebrow="M2 · HISTORY"
          title={t('workspace.history.emptyTitle')}
          description={t('workspace.history.emptyDesc')}
          className="max-w-[460px]"
        />
      </div>
    )
  }

  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <ChangesListPane
          status={status}
          loading={loadingStatus}
          mutating={mutating}
          committing={committing}
          selectedFile={selectedFile}
          onSelectFile={onSelectFile}
          onRefresh={onRefreshStatus}
          onStagePaths={onStagePaths}
          onUnstagePaths={onUnstagePaths}
          onRequestDiscardFile={onRequestDiscardFile}
          onCommit={onCommit}
        />

        <DiffViewerPane
          repoPath={activeRepo.path}
          selectedFile={selectedFile}
          diff={activeDiff}
          loading={loadingDiff}
          mutating={mutating}
          diffMode={diffMode}
          onDiffModeChange={onDiffModeChange}
          onStageFile={(path) => onStagePaths([path])}
          onUnstageFile={(path) => onUnstagePaths([path])}
          onRequestDiscardFile={onRequestDiscardFile}
          onStageHunk={onStageHunk}
          onUnstageHunk={onUnstageHunk}
          onRequestDiscardHunk={onRequestDiscardHunk}
          onCopyPath={onCopyPath}
          onRevealPath={onRevealPath}
        />
      </div>

      <ConfirmDialog
        open={pendingDiscard !== null}
        onOpenChange={(open) => {
          if (!open && !mutating) onCancelDiscard()
        }}
        title={
          pendingDiscard?.type === 'hunk'
            ? t('workspace.discard.hunkTitle', { term: term('discard') })
            : t('workspace.discard.fileTitle', { term: term('discard') })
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
        confirmText={term('discard')}
        destructive
        isLoading={mutating}
        onConfirm={onConfirmDiscard}
      />
    </>
  )
}
