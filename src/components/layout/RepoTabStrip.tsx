import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import {
  ChevronDown,
  Copy,
  FolderGit2,
  FolderOpen,
  LayoutGrid,
  Plus,
  Settings,
  SlidersHorizontal,
  X,
} from 'lucide-react'
import { Tooltip, useFloatingPopover } from '@/components/ui'
import { clampContextMenuPosition } from '@/lib/desktop-behavior'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import { appendShortcutHint, useShortcuts } from '@/lib/shortcuts'
import { isTauriRuntime, type RepoRecord, type RepoStatusSummary } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { computeTabOverflow } from './repo-tabs-core'

const TAB_GAP = 2
const OVERFLOW_TRIGGER_WIDTH = 48
const NEW_TAB_WIDTH = 30
const DRAG_THRESHOLD_PX = 5
const TAB_MENU_WIDTH = 208
const TAB_MENU_HEIGHT = 204

export interface RepoTabStripProps {
  repos: readonly RepoRecord[]
  openRepoIds: readonly string[]
  /** null 表示当前停留在「总览」标签 */
  activeRepoTabId: string | null
  summaries: Readonly<Record<string, RepoStatusSummary>>
  settingsOpen: boolean
  onSelectOverview: () => void
  onSelectRepo: (id: string) => void
  onCloseRepo: (id: string) => void
  onCloseOtherRepos: (id: string) => void
  onMoveRepo: (id: string, targetIndex: number) => void
  onNewTab: () => void
  onOpenSettings: () => void
  onOpenRepoGitConfig?: (repo: RepoRecord) => void
  onRevealRepoPath: (path: string) => void
  onCopyRepoPath: (path: string) => void
}

interface TabMenuState {
  repo: RepoRecord
  left: number
  top: number
  triggerEl: HTMLElement | null
}

const MENU_ITEM_CLASS =
  'type-compact focus-ring flex h-8 w-full cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--text-primary)] transition-[background-color] duration-150 hover:bg-[var(--surface-hover)]'

function sameWidths(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((value, idx) => value === b[idx])
}

/**
 * 顶部仓库标签栏（占据 macOS 标题栏区域，登记于 tokens.css 例外 #1 / #7）：
 * 总览标签常驻最左；仓库标签宽度随完整名称自适应，放不下的收进溢出菜单；
 * 支持拖拽重排、中键关闭、右键菜单与方向键切换焦点。
 */
export function RepoTabStrip({
  repos,
  openRepoIds,
  activeRepoTabId,
  summaries,
  settingsOpen,
  onSelectOverview,
  onSelectRepo,
  onCloseRepo,
  onCloseOtherRepos,
  onMoveRepo,
  onNewTab,
  onOpenSettings,
  onOpenRepoGitConfig,
  onRevealRepoPath,
  onCopyRepoPath,
}: RepoTabStripProps) {
  const { locale, t } = useI18n()
  const shortcuts = useShortcuts()
  const reducedMotion = useReducedMotion()
  const desktopRuntime = isTauriRuntime()

  const stripRef = useRef<HTMLDivElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const measureRef = useRef<HTMLDivElement>(null)
  const overflowTriggerRef = useRef<HTMLButtonElement>(null)
  const overflowPanelRef = useRef<HTMLDivElement>(null)
  const tabMenuRef = useRef<HTMLDivElement>(null)

  const [available, setAvailable] = useState(0)
  const [widths, setWidths] = useState<number[]>([])
  const [overflowOpen, setOverflowOpen] = useState(false)
  const [tabMenu, setTabMenu] = useState<TabMenuState | null>(null)
  const [draggingId, setDraggingId] = useState<string | null>(null)

  const tabs = useMemo(() => {
    const byId = new Map(repos.map((repo) => [repo.id, repo]))
    return openRepoIds
      .map((id) => byId.get(id))
      .filter((repo): repo is RepoRecord => repo !== undefined)
  }, [openRepoIds, repos])

  const measure = useCallback(() => {
    const container = containerRef.current
    if (container) setAvailable(container.clientWidth - NEW_TAB_WIDTH - TAB_GAP)
    const measureEl = measureRef.current
    if (!measureEl) return
    const next = Array.from(measureEl.children).map(
      (child) => (child as HTMLElement).offsetWidth + TAB_GAP,
    )
    setWidths((prev) => (sameWidths(prev, next) ? prev : next))
  }, [])

  const measureKey = tabs
    .map(
      (repo) =>
        `${repo.id}:${repo.name}:${summaries[repo.path]?.changeCount ?? 0}:${repo.id === activeRepoTabId}`,
    )
    .join('|')

  useLayoutEffect(() => {
    measure()
  }, [measure, measureKey])

  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => measure())
    if (containerRef.current) observer.observe(containerRef.current)
    if (measureRef.current) observer.observe(measureRef.current)
    return () => observer.disconnect()
  }, [measure])

  const activeIndex = tabs.findIndex((repo) => repo.id === activeRepoTabId)
  const { visible, hidden } =
    widths.length === tabs.length && available > 0
      ? computeTabOverflow(widths, available, activeIndex, OVERFLOW_TRIGGER_WIDTH)
      : { visible: tabs.map((_, idx) => idx), hidden: [] as number[] }
  const hiddenTabs = hidden.map((idx) => tabs[idx])

  useEffect(() => {
    if (hiddenTabs.length === 0 && overflowOpen) setOverflowOpen(false)
  }, [hiddenTabs.length, overflowOpen])

  const closeOverflow = useCallback((restoreFocus: boolean) => {
    setOverflowOpen(false)
    if (restoreFocus) overflowTriggerRef.current?.focus()
  }, [])

  const overflowPosition = useFloatingPopover({
    open: overflowOpen,
    onClose: closeOverflow,
    triggerRef: overflowTriggerRef,
    panelRef: overflowPanelRef,
    align: 'start',
    preferredSide: 'bottom',
    sideOffset: 6,
    preferredWidth: 280,
    estimatedHeight: Math.min(360, hiddenTabs.length * 34 + 12),
  })

  useEffect(() => {
    if (!overflowOpen) return
    const timer = window.setTimeout(() => {
      overflowPanelRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus()
    }, 10)
    return () => window.clearTimeout(timer)
  }, [overflowOpen])

  // ---- 拖拽重排（5px 起拖阈值，拖过相邻标签中线即交换位置） ----
  const dragRef = useRef<{ id: string; pointerId: number; startX: number; active: boolean } | null>(
    null,
  )
  const suppressClickRef = useRef(false)
  const latestRef = useRef({ openRepoIds, onMoveRepo })
  latestRef.current = { openRepoIds, onMoveRepo }

  useEffect(() => {
    const handleMove = (event: PointerEvent) => {
      const session = dragRef.current
      if (!session || session.pointerId !== event.pointerId) return
      if (!session.active) {
        if (Math.abs(event.clientX - session.startX) <= DRAG_THRESHOLD_PX) return
        session.active = true
        setDraggingId(session.id)
      }
      const nodes = containerRef.current?.querySelectorAll<HTMLElement>('[data-tab-id]') ?? []
      const { openRepoIds: ids, onMoveRepo: move } = latestRef.current
      for (const node of nodes) {
        const targetId = node.dataset.tabId
        if (!targetId || targetId === session.id) continue
        const rect = node.getBoundingClientRect()
        if (event.clientX < rect.left || event.clientX > rect.right) continue
        const from = ids.indexOf(session.id)
        const to = ids.indexOf(targetId)
        const mid = rect.left + rect.width / 2
        if ((from < to && event.clientX > mid) || (from > to && event.clientX < mid)) {
          move(session.id, to)
        }
        break
      }
    }
    const handleUp = (event: PointerEvent) => {
      const session = dragRef.current
      if (!session || session.pointerId !== event.pointerId) return
      dragRef.current = null
      if (session.active) {
        suppressClickRef.current = true
        window.setTimeout(() => {
          suppressClickRef.current = false
        }, 0)
        setDraggingId(null)
      }
    }
    window.addEventListener('pointermove', handleMove)
    window.addEventListener('pointerup', handleUp)
    window.addEventListener('pointercancel', handleUp)
    return () => {
      window.removeEventListener('pointermove', handleMove)
      window.removeEventListener('pointerup', handleUp)
      window.removeEventListener('pointercancel', handleUp)
    }
  }, [])

  // ---- 标签右键菜单 ----
  const openTabMenu = useCallback(
    (repo: RepoRecord, clientX: number, clientY: number, triggerEl: HTMLElement | null) => {
      const pos = clampContextMenuPosition(
        clientX,
        clientY,
        TAB_MENU_WIDTH,
        TAB_MENU_HEIGHT,
        window.innerWidth,
        window.innerHeight,
      )
      setTabMenu({ repo, left: pos.left, top: pos.top, triggerEl })
    },
    [],
  )

  useEffect(() => {
    if (!tabMenu) return
    const close = (restoreFocus: boolean) => {
      setTabMenu(null)
      if (restoreFocus) tabMenu.triggerEl?.focus()
    }
    const focusTimer = window.setTimeout(() => {
      tabMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus()
    }, 0)
    const handlePointerDown = (event: PointerEvent) => {
      if (tabMenuRef.current && !tabMenuRef.current.contains(event.target as Node)) close(false)
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        close(true)
        return
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
      const items = Array.from(
        tabMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [],
      )
      if (items.length === 0) return
      event.preventDefault()
      const idx = items.indexOf(document.activeElement as HTMLButtonElement)
      const delta = event.key === 'ArrowDown' ? 1 : -1
      items[(idx + delta + items.length) % items.length]?.focus()
    }
    const handleDismiss = () => close(false)
    document.addEventListener('pointerdown', handlePointerDown, true)
    window.addEventListener('keydown', handleKeyDown, true)
    window.addEventListener('resize', handleDismiss, { passive: true })
    window.addEventListener('blur', handleDismiss)
    return () => {
      window.clearTimeout(focusTimer)
      document.removeEventListener('pointerdown', handlePointerDown, true)
      window.removeEventListener('keydown', handleKeyDown, true)
      window.removeEventListener('resize', handleDismiss)
      window.removeEventListener('blur', handleDismiss)
    }
  }, [tabMenu])

  // ---- 方向键在标签之间移动焦点 ----
  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End']
    if (!keys.includes(event.key)) return
    const items = Array.from(
      stripRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [],
    )
    const idx = items.indexOf(event.currentTarget as HTMLButtonElement)
    if (idx === -1) return
    event.preventDefault()
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : (idx + (event.key === 'ArrowRight' ? 1 : -1) + items.length) % items.length
    items[next]?.focus()
  }

  const renderTabBody = (repo: RepoRecord) => {
    const count = summaries[repo.path]?.changeCount ?? 0
    return (
      <>
        <span className="whitespace-nowrap">{repo.name}</span>
        {count > 0 && (
          <span className="type-meta-mono inline-flex items-center gap-1 font-normal text-[var(--text-tertiary)]">
            <span
              aria-hidden="true"
              className="h-[5px] w-[5px] rounded-[var(--radius-pill)] bg-[var(--warning)]"
            />
            {count}
          </span>
        )}
      </>
    )
  }

  const tabShellClass = (active: boolean) =>
    cn(
      'group relative flex h-[30px] shrink-0 items-center rounded-[var(--radius-sm)]',
      'transition-[color,background-color,opacity] duration-150',
      active
        ? 'bg-[var(--surface)] text-[var(--text-primary)]'
        : 'bg-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
    )

  const tabButtonClass = (active: boolean) =>
    cn(
      'no-drag focus-ring flex h-full items-center gap-1.5 rounded-[var(--radius-sm)] pl-2.5 pr-7 cursor-pointer',
      active ? 'type-compact-medium' : 'type-compact',
    )

  const overviewActive = activeRepoTabId === null
  const iconButtonClass =
    'no-drag focus-ring inline-flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[var(--radius-sm)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer'

  const tabMenuTree = (
    <AnimatePresence>
      {tabMenu && (
        <motion.div
          ref={tabMenuRef}
          role="menu"
          aria-label={t('tabs.menuAria', { name: tabMenu.repo.name })}
          initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
          animate={reducedMotion ? { opacity: 1 } : { opacity: 1, scale: 1 }}
          exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
          transition={reducedMotion ? motionTransitions.reduced : motionTransitions.springSnappy}
          style={{ top: tabMenu.top, left: tabMenu.left }}
          className="fixed z-[70] min-w-[208px] rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] p-1 shadow-[var(--shadow-elevated)] outline-none select-none"
        >
          <button
            type="button"
            role="menuitem"
            className={MENU_ITEM_CLASS}
            onClick={() => {
              setTabMenu(null)
              onCloseRepo(tabMenu.repo.id)
            }}
          >
            <X aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" strokeWidth={1.65} />
            <span className="truncate">{t('tabs.closeTab')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={tabs.length <= 1}
            className={cn(MENU_ITEM_CLASS, 'disabled:cursor-not-allowed disabled:opacity-40')}
            onClick={() => {
              setTabMenu(null)
              onCloseOtherRepos(tabMenu.repo.id)
            }}
          >
            <span className="w-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{t('tabs.closeOthers')}</span>
          </button>
          <div className="my-1 border-t border-[var(--border-subtle)]" />
          {onOpenRepoGitConfig && (
            <button
              type="button"
              role="menuitem"
              className={MENU_ITEM_CLASS}
              onClick={() => {
                const target = tabMenu.repo
                setTabMenu(null)
                onOpenRepoGitConfig(target)
              }}
            >
              <SlidersHorizontal aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" strokeWidth={1.65} />
              <span className="truncate">{t('repoConfig.openAction')}</span>
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className={MENU_ITEM_CLASS}
            onClick={() => {
              setTabMenu(null)
              onRevealRepoPath(tabMenu.repo.path)
            }}
          >
            <FolderOpen aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" strokeWidth={1.65} />
            <span className="truncate">{t('topbar.revealInFinder')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={MENU_ITEM_CLASS}
            onClick={() => {
              setTabMenu(null)
              onCopyRepoPath(tabMenu.repo.path)
            }}
          >
            <Copy aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" strokeWidth={1.65} />
            <span className="truncate">{t('topbar.copyPath')}</span>
          </button>
        </motion.div>
      )}
    </AnimatePresence>
  )

  const overflowTree = (
    <AnimatePresence>
      {overflowOpen && (
        <motion.div
          ref={overflowPanelRef}
          role="menu"
          aria-label={t('tabs.more', { count: hiddenTabs.length })}
          initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.98 }}
          animate={reducedMotion ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
          exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.98 }}
          transition={reducedMotion ? motionTransitions.reduced : motionTransitions.springSnappy}
          style={{
            top: overflowPosition?.top ?? 0,
            left: overflowPosition?.left ?? 0,
            maxHeight: overflowPosition?.maxHeight,
            transformOrigin: overflowPosition?.transformOrigin ?? '0% 0%',
            visibility: overflowPosition ? 'visible' : 'hidden',
          }}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
            const items = Array.from(
              overflowPanelRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [],
            )
            if (items.length === 0) return
            event.preventDefault()
            const idx = items.indexOf(document.activeElement as HTMLButtonElement)
            const delta = event.key === 'ArrowDown' ? 1 : -1
            items[(idx + delta + items.length) % items.length]?.focus()
          }}
          className="fixed z-[65] w-[280px] overflow-y-auto overscroll-contain rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)] p-1.5 shadow-[var(--shadow-elevated)]"
        >
          {hiddenTabs.map((repo) => {
            const summary = summaries[repo.path]
            const changeCount = summary?.changeCount ?? 0
            const ahead = summary?.ahead ?? 0
            const behind = summary?.behind ?? 0
            return (
              <button
                key={repo.id}
                type="button"
                role="menuitem"
                title={repo.path}
                onClick={() => {
                  setOverflowOpen(false)
                  onSelectRepo(repo.id)
                }}
                className="type-compact focus-ring flex min-h-8 w-full cursor-pointer items-center gap-2.5 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-[var(--text-primary)] transition-[background-color] duration-150 hover:bg-[var(--surface-hover)]"
              >
                <FolderGit2
                  aria-hidden="true"
                  className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                  strokeWidth={1.65}
                />
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{repo.name}</span>
                {(changeCount > 0 || ahead > 0 || behind > 0) && (
                  <span className="ml-auto flex shrink-0 items-center gap-2 pl-2">
                    {changeCount > 0 && (
                      <span className="type-meta-mono inline-flex items-center gap-1 text-[var(--text-secondary)]">
                        <span
                          aria-hidden="true"
                          className="h-1.5 w-1.5 rounded-[var(--radius-pill)] bg-[var(--warning)]"
                        />
                        {changeCount}
                      </span>
                    )}
                    {ahead > 0 && (
                      <span className="type-meta-mono text-[var(--text-tertiary)]">↑{ahead}</span>
                    )}
                    {behind > 0 && (
                      <span className="type-meta-mono text-[var(--text-tertiary)]">↓{behind}</span>
                    )}
                  </span>
                )}
              </button>
            )
          })}
        </motion.div>
      )}
    </AnimatePresence>
  )

  return (
    <div
      ref={stripRef}
      data-tauri-drag-region
      className="relative flex h-[var(--tabbar-height)] shrink-0 items-center gap-0.5 border-b border-[var(--border)] bg-[var(--surface-raised)] pr-2.5"
      style={{ paddingLeft: desktopRuntime ? 'var(--traffic-light-safe-width)' : '12px' }}
    >
      <Tooltip
        content={appendShortcutHint(t('tabs.overviewTooltip'), shortcuts.format('openOverview'), locale)}
        side="bottom"
        className="no-drag shrink-0"
      >
        <button
          type="button"
          role="tab"
          aria-selected={overviewActive}
          tabIndex={overviewActive ? 0 : -1}
          onClick={onSelectOverview}
          onKeyDown={handleTabKeyDown}
          className={cn(
            tabShellClass(overviewActive),
            'no-drag focus-ring gap-1.5 px-2.5 cursor-pointer',
            overviewActive ? 'type-compact-medium' : 'type-compact',
          )}
        >
          <LayoutGrid aria-hidden="true" className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
          <span>{t('tabs.overview')}</span>
        </button>
      </Tooltip>

      <span aria-hidden="true" className="mx-1.5 h-4 w-px shrink-0 bg-[var(--border)]" />

      <div
        ref={containerRef}
        data-tauri-drag-region
        role="tablist"
        aria-label={t('tabs.ariaLabel')}
        className="flex h-full min-w-0 flex-1 items-center gap-0.5 overflow-hidden"
      >
        {visible.map((idx) => {
          const repo = tabs[idx]
          const active = repo.id === activeRepoTabId
          return (
            <div
              key={repo.id}
              data-tab-id={repo.id}
              className={cn(tabShellClass(active), draggingId === repo.id && 'opacity-60')}
            >
              <button
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                title={repo.path}
                onPointerDown={(event: ReactPointerEvent<HTMLButtonElement>) => {
                  if (event.button !== 0) return
                  dragRef.current = {
                    id: repo.id,
                    pointerId: event.pointerId,
                    startX: event.clientX,
                    active: false,
                  }
                }}
                onMouseDown={(event) => {
                  if (event.button === 1) event.preventDefault()
                }}
                onAuxClick={(event) => {
                  if (event.button === 1) {
                    event.preventDefault()
                    onCloseRepo(repo.id)
                  }
                }}
                onClick={() => {
                  if (suppressClickRef.current) return
                  onSelectRepo(repo.id)
                }}
                onContextMenu={(event) => {
                  event.preventDefault()
                  openTabMenu(repo, event.clientX, event.clientY, event.currentTarget)
                }}
                onKeyDown={(event) => {
                  if (event.shiftKey && event.key === 'F10') {
                    event.preventDefault()
                    const rect = event.currentTarget.getBoundingClientRect()
                    openTabMenu(repo, rect.left + 12, rect.bottom + 4, event.currentTarget)
                    return
                  }
                  handleTabKeyDown(event)
                }}
                className={tabButtonClass(active)}
              >
                {renderTabBody(repo)}
              </button>
              <button
                type="button"
                tabIndex={-1}
                aria-label={t('tabs.close', { name: repo.name })}
                onClick={() => onCloseRepo(repo.id)}
                className={cn(
                  'no-drag focus-ring absolute right-1.5 inline-flex h-[18px] w-[18px] items-center justify-center rounded-[var(--radius-2xs)] text-[var(--text-tertiary)] transition-[opacity,color,background-color] duration-150 hover:bg-[var(--selected-strong)] hover:text-[var(--text-primary)] cursor-pointer',
                  active ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100',
                )}
              >
                <X className="h-3 w-3" strokeWidth={1.75} />
              </button>
            </div>
          )
        })}

        {hiddenTabs.length > 0 && (
          <Tooltip content={t('tabs.more', { count: hiddenTabs.length })} side="bottom" className="no-drag shrink-0">
            <button
              ref={overflowTriggerRef}
              type="button"
              aria-haspopup="menu"
              aria-expanded={overflowOpen}
              aria-label={t('tabs.more', { count: hiddenTabs.length })}
              onClick={() => setOverflowOpen((prev) => !prev)}
              className={cn(
                'no-drag focus-ring inline-flex h-[30px] shrink-0 items-center gap-1 rounded-[var(--radius-sm)] px-2 transition-[color,background-color] duration-150 cursor-pointer',
                overflowOpen
                  ? 'bg-[var(--surface)] text-[var(--text-primary)]'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
              )}
            >
              <ChevronDown className="h-3.5 w-3.5" strokeWidth={1.65} />
              <span className="type-meta-mono">{hiddenTabs.length}</span>
            </button>
          </Tooltip>
        )}

        <Tooltip
          content={appendShortcutHint(t('tabs.newTab'), shortcuts.format('openOverview'), locale)}
          side="bottom"
          className="no-drag shrink-0"
        >
          <button
            type="button"
            onClick={onNewTab}
            aria-label={appendShortcutHint(t('tabs.newTab'), shortcuts.format('openOverview'), locale)}
            className={iconButtonClass}
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
          </button>
        </Tooltip>
      </div>

      <Tooltip
        content={appendShortcutHint(t('shell.settings.ariaLabel'), shortcuts.format('openSettings'), locale)}
        side="bottom"
        className="no-drag shrink-0"
      >
        <button
          type="button"
          onClick={onOpenSettings}
          aria-haspopup="dialog"
          aria-expanded={settingsOpen}
          aria-label={appendShortcutHint(t('shell.settings.ariaLabel'), shortcuts.format('openSettings'), locale)}
          className={cn(
            iconButtonClass,
            settingsOpen && 'bg-[var(--surface-hover)] text-[var(--text-primary)]',
          )}
        >
          <Settings className="h-4 w-4" strokeWidth={1.65} />
        </button>
      </Tooltip>

      {/* 离屏测量层：按真实字体与字重测量每个标签的完整宽度 */}
      <div
        ref={measureRef}
        aria-hidden="true"
        className="pointer-events-none invisible absolute left-0 top-0 flex items-center"
      >
        {tabs.map((repo) => {
          const active = repo.id === activeRepoTabId
          return (
            <div key={repo.id} className={tabShellClass(active)}>
              <span className={tabButtonClass(active)}>{renderTabBody(repo)}</span>
            </div>
          )
        })}
      </div>

      {typeof document !== 'undefined' && createPortal(tabMenuTree, document.body)}
      {typeof document !== 'undefined' && createPortal(overflowTree, document.body)}
    </div>
  )
}
