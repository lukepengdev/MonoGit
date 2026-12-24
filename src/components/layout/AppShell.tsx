import { useEffect, useState, type ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { RepoTabStrip, type RepoTabStripProps } from './RepoTabStrip'
import { Sidebar, type SidebarProps } from './Sidebar'
import { TopBar } from './TopBar'

export interface AppShellProps {
  tabStrip: RepoTabStripProps
  /** 为 true 时显示总览台并隐藏当前仓库工作区（工作区保持挂载以保留界面状态） */
  showOverview: boolean
  overview: ReactNode
  /** 专职审阅全幅模式：覆盖左侧栏与主内容顶栏，仅保留顶部 44px 仓库标签栏 */
  dedicatedView?: ReactNode
  sidebar: Omit<SidebarProps, 'mobileOpen' | 'onMobileClose'>
  pageTitle: string
  branchLabel?: string | null
  branchSlot?: ReactNode
  ahead?: number
  behind?: number
  headerActions?: ReactNode
  children: ReactNode
}

/**
 * MonoGit 桌面主壳层：
 * 顶部 44px 仓库标签栏（占据标题栏区域）+ 总览台 / 当前仓库工作区（220px/60px 可折叠侧栏 + 48px 顶栏 + 视口锁定画布）。
 */
export function AppShell({
  tabStrip,
  showOverview,
  overview,
  dedicatedView,
  sidebar,
  pageTitle,
  branchLabel,
  branchSlot,
  ahead,
  behind,
  headerActions,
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

  useEffect(() => {
    if (showOverview || dedicatedView) setMobileOpen(false)
  }, [dedicatedView, showOverview])

  const hasDedicatedView = !showOverview && Boolean(dedicatedView)

  return (
    <div className="flex h-dvh w-full flex-col overflow-hidden bg-[var(--bg)] text-[var(--text-primary)]">
      <RepoTabStrip {...tabStrip} />

      <div className={cn('flex min-h-0 flex-1 flex-col overflow-hidden', !showOverview && 'hidden')}>
        {overview}
      </div>

      {hasDedicatedView && (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{dedicatedView}</div>
      )}

      <div
        className={cn(
          'flex min-h-0 flex-1 overflow-hidden',
          (showOverview || hasDedicatedView) && 'hidden',
        )}
      >
        <Sidebar {...sidebar} mobileOpen={mobileOpen} onMobileClose={() => setMobileOpen(false)} />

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
    </div>
  )
}
