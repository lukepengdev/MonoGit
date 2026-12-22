import { useEffect, useState, type ReactNode } from 'react'
import type { RepoRecord } from '@/lib/tauri'
import { Sidebar, type WorkspaceViewId } from './Sidebar'
import { TopBar } from './TopBar'

export interface AppShellProps {
  repos: readonly RepoRecord[]
  activeRepoId: string | null
  activeView: WorkspaceViewId
  worktreeCount?: number
  pageTitle: string
  branchLabel?: string | null
  branchSlot?: ReactNode
  ahead?: number
  behind?: number
  headerActions?: ReactNode
  onSelectRepo: (id: string) => void
  onAddRepo: () => void
  onRemoveRepo: (repo: RepoRecord) => void
  onSelectView: (view: WorkspaceViewId) => void
  settingsOpen: boolean
  onOpenSettings: () => void
  children: ReactNode
}

/**
 * MonoGit 三栏桌面主壳层：
 * 左侧 232px 仓库与视图栏 + 右侧 56px 顶栏 + 视口锁定双栏工作区画布。
 */
export function AppShell({
  repos,
  activeRepoId,
  activeView,
  worktreeCount,
  pageTitle,
  branchLabel,
  branchSlot,
  ahead,
  behind,
  headerActions,
  onSelectRepo,
  onAddRepo,
  onRemoveRepo,
  onSelectView,
  settingsOpen,
  onOpenSettings,
  children,
}: AppShellProps) {
  const [mobileOpen, setMobileOpen] = useState(false)

  useEffect(() => {
    if (!mobileOpen) return
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMobileOpen(false)
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [mobileOpen])

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[var(--bg)] text-[var(--text-primary)]">
      <Sidebar
        repos={repos}
        activeRepoId={activeRepoId}
        activeView={activeView}
        worktreeCount={worktreeCount}
        onSelectRepo={onSelectRepo}
        onAddRepo={onAddRepo}
        onRemoveRepo={onRemoveRepo}
        onSelectView={onSelectView}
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
