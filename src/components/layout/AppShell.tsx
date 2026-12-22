import { useEffect, useState, type ReactNode } from 'react'
import type { BranchInfo, RepoGroupRecord, RepoRecord } from '@/lib/tauri'
import { Sidebar, type SidebarReorderCommit, type WorkspaceViewId } from './Sidebar'
import { TopBar } from './TopBar'

export interface AppShellProps {
  groups: readonly RepoGroupRecord[]
  repos: readonly RepoRecord[]
  activeRepoId: string | null
  activeView: WorkspaceViewId
  worktreeCount?: number
  branches?: readonly BranchInfo[]
  isDetached?: boolean
  activeWorktreePath?: string | null
  pageTitle: string
  branchLabel?: string | null
  branchSlot?: ReactNode
  ahead?: number
  behind?: number
  headerActions?: ReactNode
  onSelectRepo: (id: string) => void
  onAddRepo: (groupId?: string | null) => void
  onRemoveRepo: (repo: RepoRecord) => void
  onTogglePinRepo: (repo: RepoRecord) => void
  onCopyRepoPath: (path: string) => void
  onRevealRepoPath: (path: string) => void
  onCreateGroup: (name: string) => Promise<RepoGroupRecord | null>
  onRenameGroup: (id: string, name: string) => Promise<boolean>
  onToggleGroupCollapse: (id: string, collapsed: boolean) => void
  onRequestDeleteGroup: (group: RepoGroupRecord) => void
  onReorderCommit: (commit: SidebarReorderCommit) => void
  onSelectView: (view: WorkspaceViewId) => void
  onSwitchBranch?: (branchName: string) => void
  onSwitchWorktree?: (worktreePath: string) => void
  onRequestCreateBranch?: () => void
  onRequestCheckoutRemote?: (branch: BranchInfo) => void
  onOpenBranchMenu?: (
    branch: BranchInfo,
    clientX: number,
    clientY: number,
    triggerEl: HTMLElement | null,
  ) => void
  onCloseExternalMenus?: () => void
  settingsOpen: boolean
  onOpenSettings: () => void
  children: ReactNode
}

/**
 * MonoGit 三栏桌面主壳层：
 * 左侧 232px 仓库与视图栏 + 右侧 56px 顶栏 + 视口锁定双栏工作区画布。
 */
export function AppShell({
  groups,
  repos,
  activeRepoId,
  activeView,
  worktreeCount,
  branches,
  isDetached,
  activeWorktreePath,
  pageTitle,
  branchLabel,
  branchSlot,
  ahead,
  behind,
  headerActions,
  onSelectRepo,
  onAddRepo,
  onRemoveRepo,
  onTogglePinRepo,
  onCopyRepoPath,
  onRevealRepoPath,
  onCreateGroup,
  onRenameGroup,
  onToggleGroupCollapse,
  onRequestDeleteGroup,
  onReorderCommit,
  onSelectView,
  onSwitchBranch,
  onSwitchWorktree,
  onRequestCreateBranch,
  onRequestCheckoutRemote,
  onOpenBranchMenu,
  onCloseExternalMenus,
  settingsOpen,
  onOpenSettings,
  children,
}: AppShellProps) {
  const [mobileOpen, setMobileOpen] = useState(false)

  useEffect(() => {
    if (!mobileOpen) return
    const media = window.matchMedia('(min-width: 768px)')
    if (media.matches) {
      setMobileOpen(false)
      return
    }
    const handleMediaChange = (event: MediaQueryListEvent) => {
      if (event.matches) setMobileOpen(false)
    }
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMobileOpen(false)
    }
    media.addEventListener('change', handleMediaChange)
    window.addEventListener('keydown', handleKey)
    return () => {
      media.removeEventListener('change', handleMediaChange)
      window.removeEventListener('keydown', handleKey)
    }
  }, [mobileOpen])

  return (
    <div className="flex h-dvh w-full overflow-hidden bg-[var(--bg)] text-[var(--text-primary)]">
      <Sidebar
        groups={groups}
        repos={repos}
        activeRepoId={activeRepoId}
        activeView={activeView}
        worktreeCount={worktreeCount}
        branches={branches}
        isDetached={isDetached}
        activeWorktreePath={activeWorktreePath}
        onSelectRepo={onSelectRepo}
        onAddRepo={onAddRepo}
        onRemoveRepo={onRemoveRepo}
        onTogglePinRepo={onTogglePinRepo}
        onCopyRepoPath={onCopyRepoPath}
        onRevealRepoPath={onRevealRepoPath}
        onCreateGroup={onCreateGroup}
        onRenameGroup={onRenameGroup}
        onToggleGroupCollapse={onToggleGroupCollapse}
        onRequestDeleteGroup={onRequestDeleteGroup}
        onReorderCommit={onReorderCommit}
        onSelectView={onSelectView}
        onSwitchBranch={onSwitchBranch}
        onSwitchWorktree={onSwitchWorktree}
        onRequestCreateBranch={onRequestCreateBranch}
        onRequestCheckoutRemote={onRequestCheckoutRemote}
        onOpenBranchMenu={onOpenBranchMenu}
        onCloseExternalMenus={onCloseExternalMenus}
        settingsOpen={settingsOpen}
        onOpenSettings={onOpenSettings}
        mobileOpen={mobileOpen}
        onMobileClose={() => setMobileOpen(false)}
      />

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg)]">
        <TopBar
          title={pageTitle}
          branchLabel={branchLabel}
          branchSlot={branchSlot}
          ahead={ahead}
          behind={behind}
          actions={headerActions}
          onOpenMobileSidebar={() => setMobileOpen(true)}
        />

        <main className="flex min-h-0 flex-1 flex-col overflow-hidden">{children}</main>
      </div>
    </div>
  )
}
