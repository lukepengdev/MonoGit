import {
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import {
  FolderGit2,
  FolderPlus,
  FolderTree,
  GitCommitHorizontal,
  GitPullRequestDraft,
  Monitor,
  Moon,
  Settings,
  Sun,
  Trash2,
  X,
} from 'lucide-react'
import { Kbd, OverlayScrollArea, Tooltip } from '@/components/ui'
import { clampContextMenuPosition } from '@/lib/desktop-behavior'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import type { RepoRecord } from '@/lib/tauri'
import { useTheme, type ThemeMode } from '@/lib/theme'
import { cn } from '@/lib/utils'
import { BrandMark } from './BrandMark'

const REPO_MENU_ESTIMATED_WIDTH = 188
const REPO_MENU_ESTIMATED_HEIGHT = 44

interface RepoContextMenuState {
  repo: RepoRecord
  left: number
  top: number
  triggerEl: HTMLButtonElement | null
}

export type WorkspaceViewId = 'changes' | 'history' | 'worktrees'

export interface SidebarProps {
  repos: readonly RepoRecord[]
  activeRepoId: string | null
  activeView: WorkspaceViewId
  worktreeCount?: number
  onSelectRepo: (id: string) => void
  onAddRepo: () => void
  onRemoveRepo: (repo: RepoRecord) => void
  onSelectView: (view: WorkspaceViewId) => void
  settingsOpen: boolean
  onOpenSettings: () => void
  mobileOpen?: boolean
  onMobileClose?: () => void
}

function SidebarContent({
  repos,
  activeRepoId,
  activeView,
  worktreeCount = 0,
  onSelectRepo,
  onAddRepo,
  onRemoveRepo,
  onSelectView,
  settingsOpen,
  onOpenSettings,
  showCloseButton = false,
  onClose,
}: Omit<SidebarProps, 'mobileOpen' | 'onMobileClose'> & {
  showCloseButton?: boolean
  onClose?: () => void
}) {
  const { mode, setMode } = useTheme()
  const { locale, setPreference, t } = useI18n()
  const reducedMotion = useReducedMotion()
  const [contextMenu, setContextMenu] = useState<RepoContextMenuState | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuItemRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!contextMenu) return
    if (!repos.some((item) => item.id === contextMenu.repo.id)) {
      setContextMenu(null)
    }
  }, [repos, contextMenu])

  useEffect(() => {
    if (!contextMenu) return

    const focusTimer = window.setTimeout(() => {
      menuItemRef.current?.focus()
    }, 0)

    const closeMenu = (restoreFocus: boolean) => {
      const trigger = contextMenu.triggerEl
      setContextMenu(null)
      if (restoreFocus) {
        trigger?.focus()
      }
    }

    const handlePointerDown = (event: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        closeMenu(false)
      }
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closeMenu(true)
      }
    }

    const handleViewportDismiss = () => {
      closeMenu(false)
    }

    document.addEventListener('pointerdown', handlePointerDown, true)
    window.addEventListener('keydown', handleKeyDown, true)
    window.addEventListener('scroll', handleViewportDismiss, { capture: true, passive: true })
    window.addEventListener('resize', handleViewportDismiss, { passive: true })
    window.addEventListener('blur', handleViewportDismiss)

    return () => {
      window.clearTimeout(focusTimer)
      document.removeEventListener('pointerdown', handlePointerDown, true)
      window.removeEventListener('keydown', handleKeyDown, true)
      window.removeEventListener('scroll', handleViewportDismiss, true)
      window.removeEventListener('resize', handleViewportDismiss)
      window.removeEventListener('blur', handleViewportDismiss)
    }
  }, [contextMenu])

  const themeOptions: readonly { mode: ThemeMode; label: string; icon: typeof Sun }[] = [
    { mode: 'system', label: t('shell.theme.system'), icon: Monitor },
    { mode: 'light', label: t('shell.theme.light'), icon: Sun },
    { mode: 'dark', label: t('shell.theme.dark'), icon: Moon },
  ]

  const viewItems: readonly {
    id: WorkspaceViewId
    label: string
    shortcut: number
    icon: typeof GitPullRequestDraft
    count?: number
  }[] = [
    {
      id: 'changes',
      label: t('shell.nav.changes'),
      shortcut: 1,
      icon: GitPullRequestDraft,
    },
    {
      id: 'history',
      label: t('shell.nav.history'),
      shortcut: 2,
      icon: GitCommitHorizontal,
    },
    {
      id: 'worktrees',
      label: t('shell.nav.worktrees'),
      shortcut: 3,
      icon: FolderTree,
      count: worktreeCount > 1 ? worktreeCount : undefined,
    },
  ]

  return (
    <div className="flex h-full w-[var(--sidebar-width)] flex-col bg-[var(--bg)] select-none">
      {/* macOS 交通灯顶部拖拽安全区（tokens.css 例外 #1） */}
      <div
        data-tauri-drag-region
        className="h-[var(--traffic-light-safe-height)] shrink-0"
      />

      {/* 品牌头：几何 SVG Logo + MonoGit */}
      <div
        data-tauri-drag-region
        className="flex items-center justify-between gap-2 px-4 pb-3 pt-1"
      >
        <div data-tauri-drag-region className="flex min-w-0 items-center gap-2.5">
          <BrandMark />
          <span
            data-tauri-drag-region
            className="type-panel-title truncate text-[var(--text-primary)]"
          >
            MonoGit
          </span>
        </div>

        {showCloseButton && onClose && (
          <Tooltip content={t('shell.sidebar.close')} side="left" className="no-drag">
            <button
              type="button"
              onClick={onClose}
              aria-label={t('shell.sidebar.close')}
              className="no-drag focus-ring inline-flex h-8 w-8 items-center justify-center rounded-[var(--radius-sm)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <X className="h-4 w-4" strokeWidth={1.65} />
            </button>
          </Tooltip>
        )}
      </div>

      {/* 中部可滚动区：仓库书签 + 视图导航 */}
      <OverlayScrollArea
        as="nav"
        ariaLabel={t('shell.nav.ariaLabel')}
        viewportClassName="px-3 pb-4"
        thumbInset={4}
      >
        <div className="space-y-5">
          {/* 本地仓库列表 */}
          <div className="space-y-1">
            <div className="flex items-center justify-between px-2 pt-1">
              <span className="type-meta text-[var(--text-tertiary)]">
                {t('shell.sidebar.reposTitle')}
              </span>
              <Tooltip content={t('shell.sidebar.openRepoTooltip')} side="right">
                <button
                  type="button"
                  onClick={onAddRepo}
                  aria-label={t('shell.sidebar.openRepoTooltip')}
                  className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <FolderPlus className="h-3.5 w-3.5" strokeWidth={1.65} />
                </button>
              </Tooltip>
            </div>

            {repos.length === 0 ? (
              <button
                type="button"
                onClick={onAddRepo}
                className="focus-ring flex h-8 w-full items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-dashed border-[var(--border)] px-2.5 text-left text-[var(--text-tertiary)] transition-[border-color,color,background-color] duration-150 hover:border-[var(--border-hover)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <span className="type-compact truncate">{t('shell.sidebar.openRepo')}</span>
                <Kbd>⌘O</Kbd>
              </button>
            ) : (
              <ul className="space-y-0.5" role="list">
                {repos.map((repo) => {
                  const active = repo.id === activeRepoId
                  const menuOpenForRepo = contextMenu?.repo.id === repo.id
                  return (
                    <li key={repo.id}>
                      <button
                        type="button"
                        aria-haspopup="menu"
                        aria-expanded={menuOpenForRepo || undefined}
                        onClick={() => {
                          setContextMenu(null)
                          onSelectRepo(repo.id)
                          onClose?.()
                        }}
                        onContextMenu={(event: ReactMouseEvent<HTMLButtonElement>) => {
                          event.preventDefault()
                          event.stopPropagation()
                          const pos = clampContextMenuPosition(
                            event.clientX,
                            event.clientY,
                            REPO_MENU_ESTIMATED_WIDTH,
                            REPO_MENU_ESTIMATED_HEIGHT,
                            window.innerWidth,
                            window.innerHeight,
                          )
                          setContextMenu({
                            repo,
                            left: pos.left,
                            top: pos.top,
                            triggerEl: event.currentTarget,
                          })
                        }}
                        aria-current={active ? 'true' : undefined}
                        className={cn(
                          'focus-ring flex h-8 w-full items-center justify-between gap-2 rounded-[var(--radius-sm)] border px-2.5 text-left cursor-pointer',
                          'transition-[color,background-color,border-color] duration-150',
                          active
                            ? 'type-compact-medium border-[var(--border)] bg-[var(--surface)] text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                            : 'type-compact border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                        )}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <FolderGit2
                            aria-hidden="true"
                            strokeWidth={1.65}
                            className={cn(
                              'h-3.5 w-3.5 shrink-0',
                              active ? 'text-[var(--text-primary)]' : 'text-[var(--text-tertiary)]',
                            )}
                          />
                          <span className="truncate">{repo.name}</span>
                        </span>
                        {repo.headLabel && (
                          <span className="type-meta-mono max-w-[76px] shrink-0 truncate text-[var(--text-tertiary)]">
                            {repo.headLabel}
                          </span>
                        )}
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>

          {/* 主视图切换 */}
          <div className="space-y-1">
            <ul className="space-y-0.5" role="list">
              {viewItems.map((item) => {
                const Icon = item.icon
                const active = activeView === item.id
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      onClick={() => {
                        onSelectView(item.id)
                        onClose?.()
                      }}
                      aria-current={active ? 'page' : undefined}
                      aria-label={t('shell.nav.shortcutSuffix', {
                        label: item.label,
                        num: item.shortcut,
                      })}
                      className={cn(
                        'group focus-ring flex h-9 w-full items-center justify-between gap-2 rounded-[var(--radius-control)] border px-3 text-left cursor-pointer',
                        'transition-[color,background-color,border-color] duration-150',
                        active
                          ? 'type-body-medium border-[var(--border)] bg-[var(--surface)] text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                          : 'type-body border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-2.5">
                        <Icon
                          aria-hidden="true"
                          strokeWidth={1.65}
                          className={cn(
                            'h-4 w-4 shrink-0 transition-[color] duration-150',
                            active
                              ? 'text-[var(--text-primary)]'
                              : 'text-[var(--text-tertiary)] group-hover:text-[var(--text-primary)]',
                          )}
                        />
                        <span className="truncate">{item.label}</span>
                      </span>

                      <span className="flex shrink-0 items-center gap-1.5">
                        {item.count !== undefined && (
                          <span className="type-meta-mono text-[var(--text-tertiary)]">
                            {item.count}
                          </span>
                        )}
                        <Kbd className="opacity-0 transition-[opacity] duration-150 group-hover:opacity-100 group-focus-visible:opacity-100">
                          ⌘{item.shortcut}
                        </Kbd>
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          </div>
        </div>
      </OverlayScrollArea>

      {/* 底部固定区：设置入口 + 语言快捷切换 + 三态主题胶囊 */}
      <div className="mt-auto shrink-0 space-y-2 border-t border-[var(--border-subtle)] px-3 py-3">
        <button
          type="button"
          onClick={() => {
            onOpenSettings()
            onClose?.()
          }}
          aria-haspopup="dialog"
          aria-expanded={settingsOpen}
          aria-label={t('shell.settings.ariaLabel')}
          className={cn(
            'group focus-ring flex h-9 w-full items-center justify-between gap-2 rounded-[var(--radius-control)] border px-3 text-left cursor-pointer',
            'transition-[color,background-color,border-color] duration-150',
            settingsOpen
              ? 'type-body-medium border-[var(--border)] bg-[var(--surface)] text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
              : 'type-body border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
          )}
        >
          <span className="flex min-w-0 items-center gap-2.5">
            <Settings
              aria-hidden="true"
              strokeWidth={1.65}
              className={cn(
                'h-4 w-4 shrink-0 transition-[color] duration-150',
                settingsOpen
                  ? 'text-[var(--text-primary)]'
                  : 'text-[var(--text-tertiary)] group-hover:text-[var(--text-primary)]',
              )}
            />
            <span className="truncate">{t('shell.settings')}</span>
          </span>

          <Kbd className="opacity-0 transition-[opacity] duration-150 group-hover:opacity-100 group-focus-visible:opacity-100">
            ⌘,
          </Kbd>
        </button>

        <div className="flex items-center gap-1.5">
          {/* 快捷语言切换 */}
          <Tooltip content={t('shell.language.quickSwitch')} side="top">
            <button
              type="button"
              onClick={() => setPreference(locale === 'zh-CN' ? 'en' : 'zh-CN')}
              aria-label={t('shell.language.quickSwitch')}
              className="type-badge focus-ring inline-flex h-8 shrink-0 items-center justify-center rounded-[var(--radius-pill)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] px-2.5 font-mono text-[var(--text-secondary)] transition-[color,background-color,border-color] duration-150 hover:border-[var(--border-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              {locale === 'zh-CN' ? '中' : 'EN'}
            </button>
          </Tooltip>

          {/* 三态主题切换胶囊轨 */}
          <div
            role="group"
            aria-label={t('shell.theme.switcher')}
            className="grid flex-1 grid-cols-3 gap-0.5 rounded-[var(--radius-pill)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-0.5"
          >
            {themeOptions.map((opt) => {
              const Icon = opt.icon
              const selected = mode === opt.mode
              return (
                <Tooltip key={opt.mode} content={opt.label} side="top" className="w-full">
                  <button
                    type="button"
                    onClick={() => setMode(opt.mode)}
                    aria-label={opt.label}
                    aria-pressed={selected}
                    className={cn(
                      'focus-ring inline-flex h-7 w-full items-center justify-center rounded-[var(--radius-pill)] cursor-pointer',
                      'transition-[color,background-color,border-color] duration-150',
                      selected
                        ? 'border border-[var(--border-hover)] bg-[var(--surface)] text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                        : 'border border-transparent text-[var(--text-tertiary)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    <Icon aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={1.65} />
                  </button>
                </Tooltip>
              )
            })}
          </div>
        </div>
      </div>

      {(() => {
        const menuTree = (
          <AnimatePresence>
            {contextMenu && (
              <motion.div
                ref={menuRef}
                role="menu"
                aria-label={t('shell.sidebar.repoMenuAria', { name: contextMenu.repo.name })}
                initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
                animate={reducedMotion ? { opacity: 1 } : { opacity: 1, scale: 1 }}
                exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
                transition={
                  reducedMotion ? motionTransitions.reduced : motionTransitions.springSnappy
                }
                style={{ top: `${contextMenu.top}px`, left: `${contextMenu.left}px` }}
                className="fixed z-[70] min-w-[172px] rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] p-1 shadow-[var(--shadow-elevated)] outline-none select-none"
              >
                <button
                  ref={menuItemRef}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const targetRepo = contextMenu.repo
                    setContextMenu(null)
                    onRemoveRepo(targetRepo)
                    onClose?.()
                  }}
                  className="type-compact focus-ring flex h-8 w-full cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--danger)] transition-[background-color,color] duration-150 hover:bg-[var(--danger-soft)]"
                >
                  <Trash2 aria-hidden="true" className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
                  <span className="truncate">{t('shell.sidebar.removeRepo')}</span>
                </button>
              </motion.div>
            )}
          </AnimatePresence>
        )

        return typeof document !== 'undefined' ? createPortal(menuTree, document.body) : menuTree
      })()}
    </div>
  )
}

export function Sidebar({
  repos,
  activeRepoId,
  activeView,
  worktreeCount,
  onSelectRepo,
  onAddRepo,
  onRemoveRepo,
  onSelectView,
  settingsOpen,
  onOpenSettings,
  mobileOpen = false,
  onMobileClose,
}: SidebarProps) {
  return (
    <>
      {/* 桌面端固定 232px 左侧栏 */}
      <aside className="hidden h-full shrink-0 border-r border-[var(--border-subtle)] md:block">
        <SidebarContent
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
        />
      </aside>

      {/* 窄屏抽屉侧栏（MW-L1） */}
      {mobileOpen && (
        <div className="fixed inset-0 z-40 flex md:hidden">
          <div
            onClick={onMobileClose}
            aria-hidden="true"
            className="fixed inset-0 bg-[var(--overlay-backdrop)] backdrop-blur-[6px]"
          />
          <aside className="relative z-10 h-full border-r border-[var(--border)] bg-[var(--bg)] shadow-[var(--shadow-elevated)]">
            <SidebarContent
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
              showCloseButton
              onClose={onMobileClose}
            />
          </aside>
        </div>
      )}
    </>
  )
}
