import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import {
  ArrowDown,
  ArrowUp,
  BarChart3,
  ChevronDown,
  ChevronRight,
  Code2,
  Download,
  FolderGit2,
  FolderInput,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  Folders,
  GitBranch,
  Grid3X3,
  HardDrive,
  LayoutGrid,
  List,
  ListPlus,
  MoreHorizontal,
  PanelTop,
  Pin,
  Plus,
  Search,
  Terminal,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import { Button, EmptyState, Kbd, PlatformIcon, Tooltip, useFloatingPopover } from '@/components/ui'
import { handleMenuRovingKeyDown } from '@/components/ui/use-menu-keyboard-nav'
import {
  resolvePreferredEditor,
  resolvePreferredTerminal,
  useExternalTools,
} from '@/lib/external-tools'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import { PLATFORM_LABEL_KEYS, resolveEffectivePlatform } from '@/lib/repo-platform'
import { useShortcuts } from '@/lib/shortcuts'
import {
  applyGroupDrop,
  applyRepoDrop,
  buildSidebarRepoTree,
  stepMoveGroup,
  stepMoveRepo,
  type RepoDropTarget,
  type SidebarReorderCommit,
} from '@/components/layout/repo-sidebar-core'
import { useSidebarRepoDnd } from '@/components/layout/useSidebarRepoDnd'
import { clampContextMenuPosition } from '@/lib/desktop-behavior'
import type {
  OverviewGlobalInsights,
  RepoGroupRecord,
  RepoRecord,
  RepoStatusSummary,
} from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { formatRelativeTime } from '@/modules/workspace/commit-graph'
import { OverviewContextMenu, type OverviewContextMenuState } from './OverviewContextMenu'
import { OverviewInsightsView } from './OverviewInsightsView'
import { OverviewStorageView } from '@/modules/storage/OverviewStorageView'
import { countBatchPushRepos, type BatchPushScope } from './batch-push-helpers'
import {
  DEFAULT_AUTHOR_EMAIL_FILTER_PREF,
  type AuthorEmailFilterPref,
  type OverviewInsightsTimeRange,
  type OverviewSubview,
} from './overview-insights-helpers'
import {
  OVERVIEW_FILTERS,
  OVERVIEW_VIEW_MODES,
  countOverviewFilters,
  getRepoUnavailableLabelKey,
  getRepoUnavailableReason,
  matchOverviewQuery,
  matchesOverviewFilter,
  type OverviewFilter,
  type OverviewViewMode,
} from './overview-helpers'

const MENU_ESTIMATED_WIDTH = 224
const REPO_MENU_BASE_HEIGHT = 356
const GROUP_MENU_ESTIMATED_HEIGHT = 252

export interface OverviewViewProps {
  groups: readonly RepoGroupRecord[]
  repos: readonly RepoRecord[]
  summaries: Readonly<Record<string, RepoStatusSummary>>
  openRepoIds: readonly string[]
  showPlatformIcons?: boolean
  /** 每次递增时聚焦搜索框（⌘T / 标签栏 + 按钮） */
  focusSearchToken: number
  fetchingAll: boolean
  /** 仓库列表与标签是否已完成水合；未完成前不渲染 EmptyState，避免冷启动首帧闪烁 */
  hydrated?: boolean
  dropHoverGroupId?: string | null
  viewMode?: OverviewViewMode
  onViewModeChange?: (mode: OverviewViewMode) => void
  subview?: OverviewSubview
  onSubviewChange?: (subview: OverviewSubview) => void
  globalInsights?: {
    data: OverviewGlobalInsights | null
    loading: boolean
    error: string | null
    timeRange: OverviewInsightsTimeRange
    onTimeRangeChange: (next: OverviewInsightsTimeRange) => void
    authorFilter: AuthorEmailFilterPref
    onAuthorFilterChange: (next: AuthorEmailFilterPref) => void
    onRefresh: () => void
    onOpenRepoInsights?: (repoId: string) => void
  }
  onOpenRepo: (id: string) => void
  onAddRepo: (groupId?: string | null) => void
  onCloneRepo: (groupId?: string | null) => void
  onInitRepo: (groupId?: string | null) => void
  onImportRepos?: () => void
  onConfigureRemotes: (repo: RepoRecord) => void
  onOpenRepoGitConfig?: (repo: RepoRecord) => void
  onOpenRepoCache?: (repo: RepoRecord) => void
  onCacheCleaned?: (affectedRepoPaths: string[]) => void
  onRelocateRepo?: (repo: RepoRecord) => void
  onRecheckRepo?: (repo: RepoRecord) => void
  onRemoveRepo: (repo: RepoRecord) => void
  onTogglePinRepo: (repo: RepoRecord) => void
  onCopyRepoPath: (path: string) => void
  onRevealRepoPath: (path: string) => void
  onOpenRepoInEditor?: (path: string) => void
  onOpenRepoInTerminal?: (path: string) => void
  onConfigurePlatform?: (repo: RepoRecord) => void
  onCreateGroup: (name: string) => Promise<RepoGroupRecord | null>
  onRenameGroup: (id: string, name: string) => Promise<boolean>
  onToggleGroupCollapse: (id: string, collapsed: boolean) => void
  onRequestDeleteGroup: (group: RepoGroupRecord) => void
  onReorderCommit: (commit: SidebarReorderCommit) => void
  onFetchAll: () => void
  onOpenGroupTabs?: (group: RepoGroupRecord) => void
  onOpenBatchPush?: (scope: BatchPushScope) => void
}

const FILTER_LABEL_KEYS = {
  all: 'overview.filter.all',
  dirty: 'overview.filter.dirty',
  ahead: 'overview.filter.ahead',
  behind: 'overview.filter.behind',
} as const

const VIEW_MODE_META: Record<
  OverviewViewMode,
  { labelKey: 'overview.viewMode.large' | 'overview.viewMode.compact' | 'overview.viewMode.list'; icon: typeof LayoutGrid }
> = {
  large: { labelKey: 'overview.viewMode.large', icon: LayoutGrid },
  compact: { labelKey: 'overview.viewMode.compact', icon: Grid3X3 },
  list: { labelKey: 'overview.viewMode.list', icon: List },
}

function HighlightedName({ name, indices }: { name: string; indices: readonly number[] }) {
  if (indices.length === 0) return <>{name}</>
  const hit = new Set(indices)
  return (
    <>
      {Array.from(name).map((ch, idx) =>
        hit.has(idx) ? (
          <mark
            key={idx}
            className="bg-transparent text-[var(--text-primary)] underline decoration-[var(--text-tertiary)] underline-offset-[3px]"
          >
            {ch}
          </mark>
        ) : (
          <span key={idx}>{ch}</span>
        ),
      )}
    </>
  )
}

function DropLineVertical({ position }: { position: 'before' | 'after' }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'mono-drop-line-vertical absolute inset-y-3',
        position === 'before' ? '-left-[7px]' : '-right-[7px]',
      )}
    />
  )
}

function DropLineHorizontal({ className }: { className?: string }) {
  return <div aria-hidden="true" className={cn('mono-drop-line', className)} />
}

/**
 * 仓库总览台：按「置顶 / 未分组 / 分组」展示完整名称卡片，
 * 承载搜索、状态筛选、全部获取，以及原侧栏的分组管理、右键菜单与拖拽排序。
 */
export function OverviewView({
  groups,
  repos,
  summaries,
  openRepoIds,
  showPlatformIcons = true,
  focusSearchToken,
  fetchingAll,
  hydrated = true,
  dropHoverGroupId = null,
  viewMode: controlledViewMode,
  onViewModeChange,
  subview: controlledSubview,
  onSubviewChange,
  globalInsights,
  onOpenRepo,
  onAddRepo,
  onCloneRepo,
  onInitRepo,
  onImportRepos,
  onConfigureRemotes,
  onOpenRepoGitConfig,
  onOpenRepoCache,
  onCacheCleaned,
  onRelocateRepo,
  onRecheckRepo,
  onRemoveRepo,
  onTogglePinRepo,
  onCopyRepoPath,
  onRevealRepoPath,
  onOpenRepoInEditor,
  onOpenRepoInTerminal,
  onConfigurePlatform,
  onCreateGroup,
  onRenameGroup,
  onToggleGroupCollapse,
  onRequestDeleteGroup,
  onReorderCommit,
  onFetchAll,
  onOpenGroupTabs,
  onOpenBatchPush,
}: OverviewViewProps) {
  const { t, locale } = useI18n()
  const shortcuts = useShortcuts()
  const openRepoHint = shortcuts.format('openRepo')
  const cloneRepoHint = shortcuts.format('cloneRepo')
  const reducedMotion = useReducedMotion()

  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<OverviewFilter>('all')
  const [localViewMode, setLocalViewMode] = useState<OverviewViewMode>('large')
  const [localSubview, setLocalSubview] = useState<OverviewSubview>('repos')
  const activeViewMode = controlledViewMode ?? localViewMode
  const activeSubview = controlledSubview ?? localSubview
  const handleViewModeChange = (next: OverviewViewMode) => {
    if (onViewModeChange) {
      onViewModeChange(next)
    } else {
      setLocalViewMode(next)
    }
  }
  const handleSubviewChange = (next: OverviewSubview) => {
    if (next !== 'repos') {
      setContextMenu(null)
      setAddMenuOpen(false)
    }
    if (onSubviewChange) {
      onSubviewChange(next)
    } else {
      setLocalSubview(next)
    }
  }
  const { detected, editorPref, terminalPref } = useExternalTools()
  const preferredEditor = useMemo(
    () =>
      resolvePreferredEditor(
        detected.editors,
        editorPref,
        t('settings.externalTools.customOption'),
        t('settings.externalTools.systemDefault'),
      ),
    [detected.editors, editorPref, t],
  )
  const preferredTerminal = useMemo(
    () => resolvePreferredTerminal(detected.terminals, terminalPref),
    [detected.terminals, terminalPref],
  )
  const [contextMenu, setContextMenu] = useState<OverviewContextMenuState | null>(null)
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const [creatingGroup, setCreatingGroup] = useState(false)
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null)
  const [liveAnnouncement, setLiveAnnouncement] = useState('')

  const searchRef = useRef<HTMLInputElement>(null)
  const treeRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const addMenuTriggerRef = useRef<HTMLButtonElement>(null)
  const addMenuPanelRef = useRef<HTMLDivElement>(null)
  const createInputRef = useRef<HTMLInputElement>(null)
  const renameInputRef = useRef<HTMLInputElement>(null)
  const createSettledRef = useRef(false)
  const renameSettledRef = useRef(false)

  const closeAddMenu = useCallback((restoreFocus: boolean) => {
    setAddMenuOpen(false)
    if (restoreFocus) {
      addMenuTriggerRef.current?.focus()
    }
  }, [])

  const addMenuPosition = useFloatingPopover({
    open: addMenuOpen,
    onClose: closeAddMenu,
    triggerRef: addMenuTriggerRef,
    panelRef: addMenuPanelRef,
    align: 'end',
    preferredSide: 'bottom',
    sideOffset: 6,
    preferredWidth: 236,
    estimatedHeight: 168,
  })

  useEffect(() => {
    if (!addMenuOpen) return
    const timer = window.setTimeout(() => {
      const first = addMenuPanelRef.current?.querySelector<HTMLButtonElement>(
        '[role="menuitem"]',
      )
      first?.focus()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [addMenuOpen])

  const tree = useMemo(() => buildSidebarRepoTree(groups, repos), [groups, repos])
  const openSet = useMemo(() => new Set(openRepoIds), [openRepoIds])
  const counts = useMemo(() => countOverviewFilters(repos, summaries), [repos, summaries])
  const pushCounts = useMemo(() => countBatchPushRepos(repos, summaries), [repos, summaries])
  const filtering = query.trim() !== '' || filter !== 'all'
  const matches = useMemo(() => {
    const map = new Map<string, number[]>()
    for (const repo of repos) {
      const hit = matchOverviewQuery(repo, query)
      if (hit && matchesOverviewFilter(summaries[repo.path], filter)) {
        map.set(repo.id, hit)
      }
    }
    return map
  }, [filter, query, repos, summaries])

  useEffect(() => {
    if (focusSearchToken <= 0 || activeSubview !== 'repos') return
    const input = searchRef.current
    input?.focus()
    input?.select()
  }, [activeSubview, focusSearchToken])

  // 仓库或分组数据刷新后同步右键菜单目标，目标被删除时关闭菜单
  useEffect(() => {
    if (!contextMenu) return
    if (contextMenu.kind === 'repo') {
      const updated = repos.find((item) => item.id === contextMenu.repo.id)
      if (!updated) setContextMenu(null)
      else if (updated !== contextMenu.repo) {
        setContextMenu((prev) => (prev && prev.kind === 'repo' ? { ...prev, repo: updated } : prev))
      }
    } else {
      const updated = groups.find((item) => item.id === contextMenu.group.id)
      if (!updated) setContextMenu(null)
      else if (updated !== contextMenu.group) {
        setContextMenu((prev) =>
          prev && prev.kind === 'group' ? { ...prev, group: updated } : prev,
        )
      }
    }
  }, [repos, groups, contextMenu])

  useEffect(() => {
    if (!creatingGroup) return
    createSettledRef.current = false
    const timer = window.setTimeout(() => createInputRef.current?.focus(), 0)
    return () => window.clearTimeout(timer)
  }, [creatingGroup])

  useEffect(() => {
    if (!editingGroupId) return
    renameSettledRef.current = false
    const timer = window.setTimeout(() => {
      renameInputRef.current?.focus()
      renameInputRef.current?.select()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [editingGroupId])

  const formatDropToast = useCallback(
    (draggedRepo: RepoRecord, destination: ReturnType<typeof applyRepoDrop>['destination']) => {
      if (!destination) return undefined
      const wasPinned = draggedRepo.pinnedAt !== null
      const stayedSameBucket =
        (wasPinned && destination.kind === 'pinned') ||
        (!wasPinned && draggedRepo.groupId === null && destination.kind === 'ungrouped') ||
        (!wasPinned && destination.kind === 'group' && draggedRepo.groupId === destination.groupId)

      if (stayedSameBucket) return t('shell.sidebar.orderUpdatedToast', { name: draggedRepo.name })
      if (destination.kind === 'pinned') {
        return t('shell.sidebar.repoPinnedToast', { name: draggedRepo.name })
      }
      if (destination.kind === 'ungrouped') {
        return t('shell.sidebar.repoMovedToUngroupedToast', { name: draggedRepo.name })
      }
      const targetGroup = groups.find((g) => g.id === destination.groupId)
      return targetGroup
        ? t('shell.sidebar.repoMovedToGroupToast', { name: draggedRepo.name, group: targetGroup.name })
        : t('shell.sidebar.orderUpdatedToast', { name: draggedRepo.name })
    },
    [groups, t],
  )

  const handleCommitRepoDrop = useCallback(
    (draggedRepoId: string, target: RepoDropTarget) => {
      const draggedRepo = repos.find((r) => r.id === draggedRepoId)
      const res = applyRepoDrop(groups, repos, draggedRepoId, target)
      if (!res.changed || !draggedRepo) return

      if (target.type === 'group-header' || target.type === 'group-empty') {
        const targetGroup = groups.find((g) => g.id === target.groupId)
        if (targetGroup?.collapsed) onToggleGroupCollapse(targetGroup.id, false)
      }

      const message = formatDropToast(draggedRepo, res.destination)
      setLiveAnnouncement(message ?? '')
      onReorderCommit({ repoOrders: res.orderItems, nextRepos: res.repos, toastMessage: message })
    },
    [formatDropToast, groups, onReorderCommit, onToggleGroupCollapse, repos],
  )

  const handleCommitGroupDrop = useCallback(
    (draggedGroupId: string, targetGroupId: string, position: 'before' | 'after') => {
      const draggedGroup = groups.find((g) => g.id === draggedGroupId)
      const res = applyGroupDrop(groups, draggedGroupId, targetGroupId, position)
      if (!res.changed || !draggedGroup) return
      const message = t('shell.sidebar.orderUpdatedToast', { name: draggedGroup.name })
      setLiveAnnouncement(message)
      onReorderCommit({ groupIds: res.orderedGroupIds, nextGroups: res.groups, toastMessage: message })
    },
    [groups, onReorderCommit, t],
  )

  const { activeDrag, ghostRef, startPointerTracking, consumeSuppressedClick } = useSidebarRepoDnd({
    groups,
    treeRef,
    scrollViewportRef: scrollRef,
    repoDropAxis: activeViewMode === 'list' ? 'vertical' : 'horizontal',
    disabled: filtering || creatingGroup || editingGroupId !== null,
    onBeforeDragStart: () => setContextMenu(null),
    onAutoExpandGroup: (groupId) => onToggleGroupCollapse(groupId, false),
    onCommitRepoDrop: handleCommitRepoDrop,
    onCommitGroupDrop: handleCommitGroupDrop,
  })

  const openRepoMenu = useCallback(
    (repo: RepoRecord, clientX: number, clientY: number, triggerEl: HTMLElement | null) => {
      const pos = clampContextMenuPosition(
        clientX,
        clientY,
        MENU_ESTIMATED_WIDTH,
        REPO_MENU_BASE_HEIGHT + groups.length * 30,
        window.innerWidth,
        window.innerHeight,
      )
      setContextMenu({ kind: 'repo', repo, left: pos.left, top: pos.top, triggerEl })
    },
    [groups.length],
  )

  const openGroupMenu = useCallback(
    (group: RepoGroupRecord, clientX: number, clientY: number, triggerEl: HTMLElement | null) => {
      const pos = clampContextMenuPosition(
        clientX,
        clientY,
        MENU_ESTIMATED_WIDTH,
        GROUP_MENU_ESTIMATED_HEIGHT,
        window.innerWidth,
        window.innerHeight,
      )
      setContextMenu({ kind: 'group', group, left: pos.left, top: pos.top, triggerEl })
    },
    [],
  )

  const contextMenuRef = useRef(contextMenu)
  contextMenuRef.current = contextMenu
  const closeContextMenu = useCallback((restoreFocus: boolean) => {
    const trigger = contextMenuRef.current?.triggerEl
    setContextMenu(null)
    if (restoreFocus) trigger?.focus()
  }, [])

  const commitInlineCreate = useCallback(
    async (submit: boolean) => {
      if (createSettledRef.current) return
      createSettledRef.current = true
      const rawName = createInputRef.current?.value.trim() ?? ''
      setCreatingGroup(false)
      if (!submit || !rawName) return
      await onCreateGroup(rawName)
    },
    [onCreateGroup],
  )

  const commitInlineRename = useCallback(
    async (group: RepoGroupRecord, submit: boolean) => {
      if (renameSettledRef.current) return
      renameSettledRef.current = true
      const rawName = renameInputRef.current?.value.trim() ?? ''
      setEditingGroupId(null)
      if (!submit || !rawName || rawName === group.name) return
      await onRenameGroup(group.id, rawName)
    },
    [onRenameGroup],
  )

  const focusNodeLater = useCallback((selector: string) => {
    window.requestAnimationFrame(() => {
      treeRef.current?.querySelector<HTMLElement>(selector)?.focus()
    })
  }, [])

  const handleRepoKeyDown = useCallback(
    (repo: RepoRecord, event: ReactKeyboardEvent<HTMLButtonElement>) => {
      if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
        event.preventDefault()
        event.stopPropagation()
        if (filtering) return
        const res = stepMoveRepo(groups, repos, repo.id, event.key === 'ArrowUp' ? -1 : 1)
        if (!res.changed) return
        const message = t('shell.sidebar.orderUpdatedToast', { name: repo.name })
        setLiveAnnouncement(message)
        onReorderCommit({ repoOrders: res.orderItems, nextRepos: res.repos, toastMessage: message })
        focusNodeLater(`[data-dnd-repo-id="${CSS.escape(repo.id)}"]`)
      } else if (event.shiftKey && event.key === 'F10') {
        event.preventDefault()
        const rect = event.currentTarget.getBoundingClientRect()
        openRepoMenu(repo, rect.left + 24, rect.bottom + 4, event.currentTarget)
      }
    },
    [filtering, focusNodeLater, groups, onReorderCommit, openRepoMenu, repos, t],
  )

  const handleGroupKeyDown = useCallback(
    (group: RepoGroupRecord, event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.target !== event.currentTarget) return
      if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
        event.preventDefault()
        event.stopPropagation()
        const res = stepMoveGroup(groups, group.id, event.key === 'ArrowUp' ? -1 : 1)
        if (!res.changed) return
        const message = t('shell.sidebar.orderUpdatedToast', { name: group.name })
        setLiveAnnouncement(message)
        onReorderCommit({ groupIds: res.orderedGroupIds, nextGroups: res.groups, toastMessage: message })
        focusNodeLater(`[data-dnd-group-id="${CSS.escape(group.id)}"]`)
        return
      }
      if (event.key === 'ArrowLeft' && !group.collapsed) {
        event.preventDefault()
        onToggleGroupCollapse(group.id, true)
      } else if (event.key === 'ArrowRight' && group.collapsed) {
        event.preventDefault()
        onToggleGroupCollapse(group.id, false)
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        onToggleGroupCollapse(group.id, !group.collapsed)
      } else if (event.key === 'F2') {
        event.preventDefault()
        setEditingGroupId(group.id)
      } else if (event.shiftKey && event.key === 'F10') {
        event.preventDefault()
        const rect = event.currentTarget.getBoundingClientRect()
        openGroupMenu(group, rect.left + 24, rect.bottom + 4, event.currentTarget)
      }
    },
    [focusNodeLater, groups, onReorderCommit, onToggleGroupCollapse, openGroupMenu, t],
  )

  const activeDropTarget = activeDrag?.dropTarget ?? null
  const draggingRepo =
    activeDrag?.kind === 'repo' ? repos.find((r) => r.id === activeDrag.id) ?? null : null
  const draggingGroup =
    activeDrag?.kind === 'group' ? groups.find((g) => g.id === activeDrag.id) ?? null : null

  const renderStatusMeta = (summary: RepoStatusSummary | undefined, showClean = true) => {
    if (!summary) return null
    if (summary.error) {
      return (
        <span
          title={summary.error}
          className="inline-flex items-center gap-1.5 text-[var(--danger)]"
        >
          <span
            aria-hidden="true"
            className="h-1.5 w-1.5 shrink-0 rounded-[var(--radius-pill)] bg-[var(--danger)]"
          />
          <span>{t(getRepoUnavailableLabelKey(summary))}</span>
        </span>
      )
    }
    return (
      <>
        {summary.changeCount > 0 ? (
          <span
            title={t('tabs.changeCount', { count: summary.changeCount })}
            aria-label={t('tabs.changeCount', { count: summary.changeCount })}
            className="type-meta-mono inline-flex items-center gap-1.5 text-[var(--text-secondary)]"
          >
            <span
              aria-hidden="true"
              className="h-1.5 w-1.5 rounded-[var(--radius-pill)] bg-[var(--warning)]"
            />
            {summary.changeCount}
          </span>
        ) : showClean ? (
          <span className="text-[var(--text-quaternary)]">{t('overview.clean')}</span>
        ) : null}
        {summary.ahead > 0 && (
          <span
            title={t('topbar.ahead', { count: summary.ahead })}
            className="type-meta-mono inline-flex items-center gap-0.5 text-[var(--info)]"
          >
            <ArrowUp aria-hidden="true" className="h-3 w-3" strokeWidth={1.65} />
            {summary.ahead}
          </span>
        )}
        {summary.behind > 0 && (
          <span
            title={t('topbar.behind', { count: summary.behind })}
            className="type-meta-mono inline-flex items-center gap-0.5 text-[var(--warning)]"
          >
            <ArrowDown aria-hidden="true" className="h-3 w-3" strokeWidth={1.65} />
            {summary.behind}
          </span>
        )}
      </>
    )
  }

  const buildRepoTriggerProps = (repo: RepoRecord) => ({
    type: 'button' as const,
    'data-dnd-repo-id': repo.id,
    'aria-haspopup': 'menu' as const,
    'aria-current': openSet.has(repo.id) ? ('true' as const) : undefined,
    title: repo.path,
    onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) =>
      startPointerTracking('repo', repo.id, event),
    onClick: () => {
      if (consumeSuppressedClick()) return
      setContextMenu(null)
      onOpenRepo(repo.id)
    },
    onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) =>
      handleRepoKeyDown(repo, event),
    onContextMenu: (event: ReactMouseEvent<HTMLButtonElement>) => {
      event.preventDefault()
      event.stopPropagation()
      openRepoMenu(repo, event.clientX, event.clientY, event.currentTarget)
    },
  })

  const formatPlatformTooltip = (repo: RepoRecord) => {
    const effective = resolveEffectivePlatform(repo)
    const primaryLabel = t(PLATFORM_LABEL_KEYS[effective.primary])
    const sourceLabel = t(effective.isManual ? 'platform.manualSource' : 'platform.autoSource')
    const labelPart =
      !effective.isManual && effective.framework
        ? `${primaryLabel} · ${effective.framework}`
        : primaryLabel
    const base =
      locale === 'zh-CN'
        ? `${labelPart}（${sourceLabel}）`
        : `${labelPart} (${sourceLabel})`
    if (!effective.isManual && effective.subPlatforms.length > 0) {
      const subList = effective.subPlatforms
        .map((sub) => t(PLATFORM_LABEL_KEYS[sub]))
        .join(' / ')
      return `${base} · ${t('platform.subPlatforms', { list: subList })}`
    }
    return base
  }

  const renderCard = (repo: RepoRecord, compact: boolean) => {
    const summary = summaries[repo.path]
    const isOpen = openSet.has(repo.id)
    const effectivePlatform = showPlatformIcons ? resolveEffectivePlatform(repo) : null
    const isDraggingThis = activeDrag?.kind === 'repo' && activeDrag.id === repo.id
    const dropPos =
      activeDropTarget?.type === 'repo' && activeDropTarget.repoId === repo.id
        ? activeDropTarget.position
        : null
    const branch = summary?.branch ?? repo.headLabel
    const relative = summary?.lastCommitAt ? formatRelativeTime(summary.lastCommitAt, locale) : ''

    return (
      <li key={repo.id} className="relative min-w-0">
        {dropPos && <DropLineVertical position={dropPos} />}
        <button
          {...buildRepoTriggerProps(repo)}
          className={cn(
            'focus-ring flex h-full w-full cursor-pointer flex-col border bg-[var(--surface)] text-left',
            'transition-[background-color,border-color,opacity] duration-150',
            compact
              ? 'min-h-[68px] justify-between rounded-[var(--radius-control)] px-3.5 py-2.5'
              : 'min-h-[112px] rounded-[var(--radius-card)] p-4',
            isDraggingThis
              ? 'border-dashed border-[var(--border-hover)] opacity-35'
              : 'border-[var(--border)] hover:border-[var(--border-hover)] hover:bg-[var(--surface-hover)]',
          )}
        >
          {compact ? (
            <>
              <span className="flex w-full items-center justify-between gap-2">
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  {effectivePlatform && (
                    <Tooltip content={formatPlatformTooltip(repo)} side="top">
                      <span className="inline-flex shrink-0 items-center">
                        <PlatformIcon
                          kind={effectivePlatform.primary}
                          size={14}
                          className="text-[var(--text-tertiary)]"
                        />
                      </span>
                    </Tooltip>
                  )}
                  <span className="type-compact-medium min-w-0 truncate text-[var(--text-primary)]">
                    <HighlightedName name={repo.name} indices={matches.get(repo.id) ?? []} />
                  </span>
                  {isOpen && (
                    <span
                      title={t('overview.openedInTab')}
                      className="h-1.5 w-1.5 shrink-0 rounded-[var(--radius-pill)] bg-[var(--accent)]"
                    >
                      <span className="sr-only">{t('overview.openedInTab')}</span>
                    </span>
                  )}
                </span>
                {relative && (
                  <span className="type-badge shrink-0 tabular-nums text-[var(--text-quaternary)]">
                    {relative}
                  </span>
                )}
              </span>

              <span className="type-meta mt-1.5 flex w-full items-center justify-between gap-2">
                <span className="type-meta-mono flex min-w-0 items-center gap-1 text-[var(--text-tertiary)]">
                  {branch && (
                    <>
                      <GitBranch aria-hidden="true" className="h-3 w-3 shrink-0" strokeWidth={1.65} />
                      <span className="truncate">{branch}</span>
                    </>
                  )}
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  {renderStatusMeta(summary, true)}
                </span>
              </span>
            </>
          ) : (
            <>
              <span className="flex w-full items-start gap-2">
                {effectivePlatform && (
                  <Tooltip content={formatPlatformTooltip(repo)} side="top">
                    <span className="mt-[3px] inline-flex shrink-0 items-center">
                      <PlatformIcon
                        kind={effectivePlatform.primary}
                        size={15}
                        className="text-[var(--text-tertiary)]"
                      />
                    </span>
                  </Tooltip>
                )}
                <span className="type-body-medium min-w-0 flex-1 text-[var(--text-primary)] [overflow-wrap:anywhere]">
                  <HighlightedName name={repo.name} indices={matches.get(repo.id) ?? []} />
                </span>
                {isOpen && (
                  <span
                    title={t('overview.openedInTab')}
                    className="mt-2 h-1.5 w-1.5 shrink-0 rounded-[var(--radius-pill)] bg-[var(--accent)]"
                  >
                    <span className="sr-only">{t('overview.openedInTab')}</span>
                  </span>
                )}
              </span>

              {branch && (
                <span className="type-meta-mono mt-1 flex min-w-0 items-start gap-1.5 text-[var(--text-tertiary)]">
                  <GitBranch aria-hidden="true" className="mt-[3px] h-3 w-3 shrink-0" strokeWidth={1.65} />
                  <span className="min-w-0 [overflow-wrap:anywhere]">{branch}</span>
                </span>
              )}

              <span className="type-meta mt-auto flex w-full items-center gap-3 pt-4">
                {renderStatusMeta(summary, true)}
                {relative && (
                  <span className="ml-auto shrink-0 text-[var(--text-quaternary)]">{relative}</span>
                )}
              </span>
            </>
          )}
        </button>
      </li>
    )
  }

  const renderListRow = (repo: RepoRecord) => {
    const summary = summaries[repo.path]
    const isOpen = openSet.has(repo.id)
    const effectivePlatform = showPlatformIcons ? resolveEffectivePlatform(repo) : null
    const isDraggingThis = activeDrag?.kind === 'repo' && activeDrag.id === repo.id
    const dropPos =
      activeDropTarget?.type === 'repo' && activeDropTarget.repoId === repo.id
        ? activeDropTarget.position
        : null
    const branch = summary?.branch ?? repo.headLabel
    const relative = summary?.lastCommitAt ? formatRelativeTime(summary.lastCommitAt, locale) : ''
    const rowActionBtn =
      'focus-ring inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--selected)] hover:text-[var(--text-primary)] cursor-pointer'

    return (
      <li
        key={repo.id}
        className={cn(
          'group relative flex min-h-[40px] items-center gap-2 px-4 transition-[background-color,opacity] duration-150 hover:bg-[var(--surface-hover)]',
          isDraggingThis && 'opacity-35',
        )}
      >
        {dropPos === 'before' && (
          <DropLineHorizontal className="!absolute -top-px left-3 right-3 z-10" />
        )}
        <button
          {...buildRepoTriggerProps(repo)}
          className="focus-ring flex min-h-[40px] min-w-0 flex-1 cursor-pointer items-center gap-4 text-left"
        >
          <span className="flex w-[180px] shrink-0 items-center gap-2 sm:w-[216px]">
            {effectivePlatform && (
              <Tooltip content={formatPlatformTooltip(repo)} side="top">
                <span className="inline-flex shrink-0 items-center">
                  <PlatformIcon
                    kind={effectivePlatform.primary}
                    size={14}
                    className="text-[var(--text-tertiary)]"
                  />
                </span>
              </Tooltip>
            )}
            <span className="type-compact-medium truncate text-[var(--text-primary)]">
              <HighlightedName name={repo.name} indices={matches.get(repo.id) ?? []} />
            </span>
            {isOpen && (
              <span
                title={t('overview.openedInTab')}
                className="h-1.5 w-1.5 shrink-0 rounded-[var(--radius-pill)] bg-[var(--accent)]"
              >
                <span className="sr-only">{t('overview.openedInTab')}</span>
              </span>
            )}
          </span>

          <span className="type-meta-mono flex min-w-0 flex-1 items-center gap-1.5 text-[var(--text-tertiary)]">
            {branch && (
              <>
                <GitBranch aria-hidden="true" className="h-3 w-3 shrink-0" strokeWidth={1.65} />
                <span className="truncate">{branch}</span>
              </>
            )}
          </span>

          <span className="type-meta flex w-[92px] shrink-0 items-center justify-end">
            {summary?.error ? (
              <span
                title={summary.error}
                className="inline-flex items-center gap-1.5 truncate text-[var(--danger)]"
              >
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 shrink-0 rounded-[var(--radius-pill)] bg-[var(--danger)]"
                />
                <span className="truncate">{t(getRepoUnavailableLabelKey(summary))}</span>
              </span>
            ) : summary ? (
              summary.changeCount > 0 ? (
                <span
                  title={t('tabs.changeCount', { count: summary.changeCount })}
                  className="type-meta-mono inline-flex items-center gap-1.5 text-[var(--text-secondary)]"
                >
                  <span
                    aria-hidden="true"
                    className="h-1.5 w-1.5 rounded-[var(--radius-pill)] bg-[var(--warning)]"
                  />
                  {summary.changeCount}
                </span>
              ) : (
                <span className="text-[var(--text-quaternary)]">{t('overview.clean')}</span>
              )
            ) : null}
          </span>

          <span className="type-meta-mono hidden w-[64px] shrink-0 items-center justify-end gap-1.5 sm:flex">
            {summary && !summary.error && (summary.ahead > 0 || summary.behind > 0) ? (
              <>
                {summary.ahead > 0 && (
                  <span
                    title={t('topbar.ahead', { count: summary.ahead })}
                    className="inline-flex items-center gap-0.5 text-[var(--info)]"
                  >
                    <ArrowUp aria-hidden="true" className="h-3 w-3" strokeWidth={1.65} />
                    {summary.ahead}
                  </span>
                )}
                {summary.behind > 0 && (
                  <span
                    title={t('topbar.behind', { count: summary.behind })}
                    className="inline-flex items-center gap-0.5 text-[var(--warning)]"
                  >
                    <ArrowDown aria-hidden="true" className="h-3 w-3" strokeWidth={1.65} />
                    {summary.behind}
                  </span>
                )}
              </>
            ) : (
              <span className="text-[var(--text-quaternary)]">—</span>
            )}
          </span>

          <span className="type-meta hidden w-[74px] shrink-0 text-right tabular-nums text-[var(--text-quaternary)] md:inline-block">
            {relative || '—'}
          </span>
        </button>

        <div
          data-no-drag-item="true"
          className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100"
        >
          {getRepoUnavailableReason(summary) !== null ? (
            <>
              {onRelocateRepo && (
                <Tooltip content={t('shell.sidebar.relocateRepo')} side="top">
                  <button
                    type="button"
                    aria-label={t('shell.sidebar.relocateRepo')}
                    onClick={(event) => {
                      event.stopPropagation()
                      onRelocateRepo(repo)
                    }}
                    className={rowActionBtn}
                  >
                    <FolderSearch className="h-3.5 w-3.5" strokeWidth={1.65} />
                  </button>
                </Tooltip>
              )}
              <Tooltip content={t('repoMissing.removeAction')} side="top">
                <button
                  type="button"
                  aria-label={t('repoMissing.removeAction')}
                  onClick={(event) => {
                    event.stopPropagation()
                    onRemoveRepo(repo)
                  }}
                  className="focus-ring inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--danger-soft)] hover:text-[var(--danger)]"
                >
                  <Trash2 className="h-3.5 w-3.5" strokeWidth={1.65} />
                </button>
              </Tooltip>
            </>
          ) : (
            <>
              {onOpenRepoInEditor && (
                <Tooltip
                  content={t('externalTools.openInEditor', { editor: preferredEditor.name })}
                  side="top"
                >
                  <button
                    type="button"
                    aria-label={t('externalTools.openInEditor', { editor: preferredEditor.name })}
                    onClick={(event) => {
                      event.stopPropagation()
                      onOpenRepoInEditor(repo.path)
                    }}
                    className={rowActionBtn}
                  >
                    <Code2 className="h-3.5 w-3.5" strokeWidth={1.65} />
                  </button>
                </Tooltip>
              )}
              {onOpenRepoInTerminal && (
                <Tooltip
                  content={t('externalTools.openInTerminal', { terminal: preferredTerminal.name })}
                  side="top"
                >
                  <button
                    type="button"
                    aria-label={t('externalTools.openInTerminal', { terminal: preferredTerminal.name })}
                    onClick={(event) => {
                      event.stopPropagation()
                      onOpenRepoInTerminal(repo.path)
                    }}
                    className={rowActionBtn}
                  >
                    <Terminal className="h-3.5 w-3.5" strokeWidth={1.65} />
                  </button>
                </Tooltip>
              )}
              <Tooltip content={t('topbar.revealInFinder')} side="top">
                <button
                  type="button"
                  aria-label={t('topbar.revealInFinder')}
                  onClick={(event) => {
                    event.stopPropagation()
                    onRevealRepoPath(repo.path)
                  }}
                  className={rowActionBtn}
                >
                  <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.65} />
                </button>
              </Tooltip>
            </>
          )}
          <Tooltip content={t('shell.sidebar.repoMenuAria', { name: repo.name })} side="top">
            <button
              type="button"
              aria-haspopup="menu"
              aria-label={t('shell.sidebar.repoMenuAria', { name: repo.name })}
              onClick={(event) => {
                event.stopPropagation()
                const rect = event.currentTarget.getBoundingClientRect()
                openRepoMenu(repo, rect.right, rect.bottom + 4, event.currentTarget)
              }}
              className={rowActionBtn}
            >
              <MoreHorizontal className="h-3.5 w-3.5" strokeWidth={1.65} />
            </button>
          </Tooltip>
        </div>

        {dropPos === 'after' && (
          <DropLineHorizontal className="!absolute -bottom-px left-3 right-3 z-10" />
        )}
      </li>
    )
  }

  const renderRepos = (list: readonly RepoRecord[]) => {
    if (activeViewMode === 'list') {
      return (
        <div className="overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)]">
          <ul role="list" className="divide-y divide-[var(--border-subtle)]">
            {list.map(renderListRow)}
          </ul>
        </div>
      )
    }
    if (activeViewMode === 'compact') {
      return (
        <ul
          role="list"
          className="grid gap-2.5 [grid-template-columns:repeat(auto-fill,minmax(196px,1fr))]"
        >
          {list.map((repo) => renderCard(repo, true))}
        </ul>
      )
    }
    return (
      <ul
        role="list"
        className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(240px,1fr))]"
      >
        {list.map((repo) => renderCard(repo, false))}
      </ul>
    )
  }

  const visible = (list: readonly RepoRecord[]) =>
    filtering ? list.filter((repo) => matches.has(repo.id)) : list

  const sectionTitleClass = 'type-meta flex items-center gap-1.5 font-medium text-[var(--text-tertiary)]'
  const countClass = 'type-meta-mono text-[var(--text-quaternary)]'

  const pinned = visible(tree.pinned)
  const ungrouped = visible(tree.ungrouped)
  const canShowUngroupedDropTarget =
    tree.ungrouped.length === 0 &&
    draggingRepo !== null &&
    (draggingRepo.groupId !== null || draggingRepo.pinnedAt !== null)

  const groupSections = tree.groups
    .map((section) => ({ ...section, shown: visible(section.repos) }))
    .filter((section) => !filtering || section.shown.length > 0)

  const nothingMatches =
    filtering && pinned.length === 0 && ungrouped.length === 0 && groupSections.length === 0
  const isEmpty = repos.length === 0 && !tree.hasGroups && !creatingGroup

  const toolbarIconButton =
    'no-drag focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color,opacity] duration-150 hover:bg-[var(--surface)] hover:text-[var(--text-primary)] cursor-pointer'

  if (!hydrated) {
    return <div className="flex min-h-0 flex-1 flex-col bg-[var(--bg)]" />
  }

  const subviewSwitcher = (
    <div
      role="group"
      aria-label={t('overview.subviewAria')}
      className="inline-flex h-9 items-center gap-0.5 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-[3px]"
    >
      {(
        [
          {
            key: 'repos' as const,
            label: t('overview.subview.repos'),
            icon: Folders,
          },
          {
            key: 'insights' as const,
            label: t('overview.subview.insights'),
            icon: BarChart3,
          },
          {
            key: 'storage' as const,
            label: t('overview.subview.storage'),
            icon: HardDrive,
          },
        ] as const
      ).map(({ key, label, icon: Icon }) => {
        const active = activeSubview === key
        return (
          <button
            key={key}
            type="button"
            data-overview-subview={key}
            aria-pressed={active}
            onClick={() => handleSubviewChange(key)}
            className={cn(
              'focus-ring inline-flex h-7 items-center gap-1.5 rounded-[var(--radius-sm)] border px-2.5 cursor-pointer',
              'transition-[color,background-color,border-color] duration-150',
              active
                ? 'type-compact-medium border-[var(--border)] bg-[var(--surface)] text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                : 'type-compact border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
            )}
          >
            <Icon className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
            <span>{label}</span>
          </button>
        )
      })}
    </div>
  )

  if (activeSubview === 'insights') {
    return (
      <OverviewInsightsView
        repos={repos}
        data={globalInsights?.data ?? null}
        loading={globalInsights?.loading ?? false}
        error={globalInsights?.error ?? null}
        timeRange={globalInsights?.timeRange ?? '52w'}
        onTimeRangeChange={globalInsights?.onTimeRangeChange ?? (() => {})}
        authorFilter={globalInsights?.authorFilter ?? DEFAULT_AUTHOR_EMAIL_FILTER_PREF}
        onAuthorFilterChange={globalInsights?.onAuthorFilterChange ?? (() => {})}
        onRefresh={globalInsights?.onRefresh ?? (() => {})}
        onOpenRepoInsights={globalInsights?.onOpenRepoInsights}
        leadingToolbarSlot={subviewSwitcher}
      />
    )
  }

  if (activeSubview === 'storage') {
    return (
      <OverviewStorageView
        repos={repos}
        leadingToolbarSlot={subviewSwitcher}
        onOpenRepo={onOpenRepo}
        onRevealPath={onRevealRepoPath}
        onCacheCleaned={onCacheCleaned}
      />
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-[var(--bg)]">
      {/* 工具栏：子视图切换 + 搜索 + 状态筛选 + 视图切换 + 批量操作 */}
      <div className="flex shrink-0 flex-wrap items-center gap-2.5 px-6 pb-4 pt-5">
        {subviewSwitcher}
        <label className="flex h-9 w-full items-center gap-2 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] px-3 text-[var(--text-tertiary)] transition-[border-color] duration-150 focus-within:border-[var(--border-hover)] sm:w-[220px] lg:w-[260px]">
          <Search aria-hidden="true" className="h-4 w-4 shrink-0" strokeWidth={1.65} />
          <input
            ref={searchRef}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && query) {
                event.preventDefault()
                event.stopPropagation()
                setQuery('')
              } else if (event.key === 'Enter') {
                const first = [...pinned, ...ungrouped, ...groupSections.flatMap((s) => s.shown)][0]
                if (first && filtering) {
                  event.preventDefault()
                  onOpenRepo(first.id)
                }
              }
            }}
            aria-label={t('overview.searchPlaceholder')}
            placeholder={t('overview.searchPlaceholder')}
            spellCheck={false}
            autoComplete="off"
            className="type-compact min-w-0 flex-1 bg-transparent text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)] outline-none [&::-webkit-search-cancel-button]:hidden"
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery('')
                searchRef.current?.focus()
              }}
              aria-label={t('overview.clearSearch')}
              className="focus-ring inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[var(--radius-pill)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <X className="h-3 w-3" strokeWidth={1.75} />
            </button>
          )}
        </label>

        <div
          role="group"
          aria-label={t('overview.filterAria')}
          className="inline-flex h-9 items-center gap-0.5 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-[3px]"
        >
          {OVERVIEW_FILTERS.map((key) => {
            const active = filter === key
            return (
              <button
                key={key}
                type="button"
                aria-pressed={active}
                onClick={() => setFilter(key)}
                className={cn(
                  'focus-ring inline-flex h-7 items-center gap-1.5 rounded-[var(--radius-sm)] border px-2.5 cursor-pointer',
                  'transition-[color,background-color,border-color] duration-150',
                  active
                    ? 'type-compact-medium border-[var(--border)] bg-[var(--surface)] text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                    : 'type-compact border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                )}
              >
                <span>{t(FILTER_LABEL_KEYS[key])}</span>
                <span className="type-badge font-mono tabular-nums text-[var(--text-quaternary)]">
                  {counts[key]}
                </span>
              </button>
            )
          })}
        </div>

        <div className="ml-auto flex items-center gap-2">
          <div
            role="group"
            aria-label={t('overview.viewModeAria')}
            className="inline-flex h-9 items-center gap-0.5 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-[3px]"
          >
            {OVERVIEW_VIEW_MODES.map((modeKey) => {
              const active = activeViewMode === modeKey
              const { labelKey, icon: ModeIcon } = VIEW_MODE_META[modeKey]
              const label = t(labelKey)
              return (
                <Tooltip key={modeKey} content={label} side="bottom">
                  <button
                    type="button"
                    aria-pressed={active}
                    aria-label={label}
                    onClick={() => handleViewModeChange(modeKey)}
                    className={cn(
                      'focus-ring inline-flex h-7 w-7 items-center justify-center rounded-[var(--radius-sm)] border cursor-pointer',
                      'transition-[color,background-color,border-color] duration-150',
                      active
                        ? 'border-[var(--border)] bg-[var(--surface)] text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                        : 'border-transparent text-[var(--text-tertiary)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    <ModeIcon className="h-3.5 w-3.5" strokeWidth={1.65} />
                  </button>
                </Tooltip>
              )
            })}
          </div>

          <Tooltip content={t('overview.fetchAllTooltip')} side="bottom">
            <Button
              variant="secondary"
              size="sm"
              isLoading={fetchingAll}
              disabled={fetchingAll || repos.length === 0}
              leftIcon={<Download className="h-3.5 w-3.5" strokeWidth={1.65} />}
              onClick={onFetchAll}
              className="h-9 rounded-[var(--radius-control)] px-3"
            >
              {t('overview.fetchAll')}
            </Button>
          </Tooltip>
          {onOpenBatchPush && (
            <Tooltip content={t('overview.batchPushTooltip')} side="bottom">
              <Button
                variant="secondary"
                size="sm"
                disabled={repos.length === 0 || fetchingAll}
                leftIcon={<Upload className="h-3.5 w-3.5" strokeWidth={1.65} />}
                onClick={() => onOpenBatchPush({ kind: 'all' })}
                className="h-9 rounded-[var(--radius-control)] px-3"
              >
                <span className="inline-flex items-center gap-1.5">
                  <span>{t('overview.batchPush')}</span>
                  {pushCounts.ready > 0 && (
                    <span className="type-badge rounded-[var(--radius-pill)] bg-[var(--info-soft)] px-1.5 py-0.5 font-mono tabular-nums text-[var(--info)]">
                      {pushCounts.ready}
                    </span>
                  )}
                </span>
              </Button>
            </Tooltip>
          )}
          <Tooltip content={t('shell.sidebar.newGroupTooltip')} side="bottom">
            <Button
              variant="secondary"
              size="icon"
              aria-label={t('shell.sidebar.newGroupTooltip')}
              onClick={() => {
                setContextMenu(null)
                setCreatingGroup(true)
              }}
            >
              <ListPlus className="h-3.5 w-3.5" strokeWidth={1.65} />
            </Button>
          </Tooltip>
          <Tooltip content={t('shell.sidebar.openRepoTooltip')} side="bottom">
            <Button
              ref={addMenuTriggerRef}
              variant="secondary"
              size="sm"
              aria-haspopup="menu"
              aria-expanded={addMenuOpen}
              leftIcon={<Plus className="h-3.5 w-3.5" strokeWidth={1.75} />}
              onClick={() => setAddMenuOpen((prev) => !prev)}
              className="h-9 rounded-[var(--radius-control)] px-3"
            >
              <span className="inline-flex items-center gap-1.5">
                <span>{t('shell.sidebar.openRepo')}</span>
                <ChevronDown
                  aria-hidden="true"
                  className={cn(
                    'h-3.5 w-3.5 text-[var(--text-tertiary)] transition-transform duration-150',
                    addMenuOpen && 'rotate-180',
                  )}
                  strokeWidth={1.75}
                />
              </span>
            </Button>
          </Tooltip>
        </div>
      </div>

      {/* 分区卡片画布 */}
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-6 pb-8 pt-1">
        {isEmpty ? (
          <div className="mx-auto flex h-full max-w-[540px] items-center">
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
                    onClick={() => onAddRepo(null)}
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
                  <Button
                    variant="secondary"
                    size="md"
                    leftIcon={<Download className="h-4 w-4" strokeWidth={1.65} />}
                    onClick={() => onCloneRepo(null)}
                  >
                    <span className="inline-flex items-center gap-2">
                      <span>{t('workspace.empty.cloneAction')}</span>
                      {cloneRepoHint && <Kbd>{cloneRepoHint}</Kbd>}
                    </span>
                  </Button>
                  {onImportRepos && (
                    <Button
                      variant="secondary"
                      size="md"
                      leftIcon={<FolderInput className="h-4 w-4" strokeWidth={1.65} />}
                      onClick={onImportRepos}
                    >
                      {t('workspace.empty.importAction')}
                    </Button>
                  )}
                </div>
              }
            />
          </div>
        ) : nothingMatches ? (
          <div className="type-compact py-20 text-center text-[var(--text-tertiary)]">
            {t('overview.noMatches')}
          </div>
        ) : (
          <div ref={treeRef} className="space-y-7">
            {pinned.length > 0 && (
              <section
                data-dnd-pinned-zone="true"
                className={cn(
                  '-mx-2 -mt-2 mb-5 space-y-2.5 rounded-[var(--radius-card)] border border-transparent p-2 transition-[background-color,border-color] duration-150',
                  activeDropTarget?.type === 'pinned-zone' &&
                    'border-[var(--border-hover)] bg-[var(--accent-soft)]',
                )}
              >
                <h2 className={sectionTitleClass}>
                  <Pin aria-hidden="true" className="h-3 w-3" strokeWidth={1.65} />
                  <span>{t('shell.sidebar.pinnedTitle')}</span>
                  <span className={countClass}>{pinned.length}</span>
                </h2>
                {renderRepos(pinned)}
              </section>
            )}

            {(ungrouped.length > 0 || canShowUngroupedDropTarget) && (
              <section
                data-dnd-ungrouped-zone="true"
                className={cn(
                  '-mx-2 -mt-2 mb-5 space-y-2.5 rounded-[var(--radius-card)] border border-transparent p-2 transition-[background-color,border-color] duration-150',
                  activeDropTarget?.type === 'ungrouped-zone' &&
                    'border-[var(--border-hover)] bg-[var(--accent-soft)]',
                )}
              >
                <h2 className={sectionTitleClass}>
                  <span>
                    {tree.hasGroups ? t('shell.sidebar.ungroupedTitle') : t('shell.sidebar.reposTitle')}
                  </span>
                  <span className={countClass}>{ungrouped.length}</span>
                </h2>
                {ungrouped.length > 0 ? (
                  renderRepos(ungrouped)
                ) : (
                  <div className="type-meta flex h-16 items-center justify-center rounded-[var(--radius-card)] border border-dashed border-[var(--border-hover)] text-[var(--text-tertiary)]">
                    {t('shell.sidebar.dropToUngroup')}
                  </div>
                )}
              </section>
            )}

            {groupSections.map(({ group, repos: groupRepos, shown }) => {
              const collapsed = group.collapsed && !filtering
              const isDraggingThisGroup = activeDrag?.kind === 'group' && activeDrag.id === group.id
              const groupDropPos =
                activeDropTarget?.type === 'group-reorder' && activeDropTarget.groupId === group.id
                  ? activeDropTarget.position
                  : null
              const headerDropActive =
                activeDropTarget?.type === 'group-header' && activeDropTarget.groupId === group.id
              const emptySlotActive =
                activeDropTarget?.type === 'group-empty' && activeDropTarget.groupId === group.id
              const isAutoExpanding = activeDrag?.autoExpandGroupId === group.id && group.collapsed
              const menuOpenForGroup =
                contextMenu?.kind === 'group' && contextMenu.group.id === group.id
              const groupPushCounts = countBatchPushRepos(groupRepos, summaries)

              return (
                <section
                  key={group.id}
                  data-overview-group-id={group.id}
                  className={cn(
                    'relative rounded-[var(--radius-card)] transition-[background-color,border-color] duration-150',
                    dropHoverGroupId === group.id &&
                      '-mx-2 border border-dashed border-[var(--border-hover)] bg-[var(--accent-soft)] p-2',
                  )}
                >
                  {groupDropPos === 'before' && <DropLineHorizontal className="mb-2" />}
                  <div
                    className={cn(
                      'space-y-2.5 transition-[opacity] duration-150',
                      isDraggingThisGroup && 'opacity-35',
                    )}
                  >
                    {editingGroupId === group.id ? (
                      <div className="flex h-8 max-w-[320px] items-center rounded-[var(--radius-sm)] border border-[var(--border-hover)] bg-[var(--surface)] px-2">
                        <input
                          ref={renameInputRef}
                          type="text"
                          defaultValue={group.name}
                          aria-label={t('shell.sidebar.groupNameAria')}
                          placeholder={t('shell.sidebar.groupNamePlaceholder')}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') {
                              event.preventDefault()
                              void commitInlineRename(group, true)
                            } else if (event.key === 'Escape') {
                              event.preventDefault()
                              void commitInlineRename(group, false)
                            }
                          }}
                          onBlur={() => void commitInlineRename(group, true)}
                          className="type-compact w-full bg-transparent font-medium text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)] outline-none"
                        />
                      </div>
                    ) : (
                      <div
                        role="button"
                        tabIndex={0}
                        data-dnd-group-id={group.id}
                        aria-expanded={!collapsed}
                        aria-haspopup="menu"
                        onPointerDown={(event) => startPointerTracking('group', group.id, event)}
                        onClick={() => {
                          if (consumeSuppressedClick()) return
                          setContextMenu(null)
                          if (!filtering) onToggleGroupCollapse(group.id, !group.collapsed)
                        }}
                        onDoubleClick={(event) => {
                          event.stopPropagation()
                          setEditingGroupId(group.id)
                        }}
                        onKeyDown={(event) => handleGroupKeyDown(group, event)}
                        onContextMenu={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          openGroupMenu(group, event.clientX, event.clientY, event.currentTarget)
                        }}
                        className={cn(
                          'group focus-ring relative -mx-2 flex h-8 items-center justify-between gap-2 rounded-[var(--radius-sm)] border px-2 cursor-pointer',
                          'transition-[color,background-color,border-color] duration-150',
                          headerDropActive
                            ? 'border-[var(--border-hover)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                            : 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                        )}
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          {collapsed ? (
                            <ChevronRight aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" strokeWidth={1.65} />
                          ) : (
                            <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" strokeWidth={1.65} />
                          )}
                          <span className="type-compact-medium min-w-0 [overflow-wrap:anywhere]">{group.name}</span>
                          <span className={countClass}>{filtering ? shown.length : groupRepos.length}</span>
                        </span>

                        <span className="flex shrink-0 items-center gap-1">
                          {headerDropActive && (
                            <span className="type-badge rounded-[var(--radius-pill)] border border-[var(--border)] bg-[var(--surface)] px-1.5 py-0.5 text-[var(--text-primary)]">
                              {group.collapsed ? t('shell.sidebar.autoExpandHint') : t('shell.sidebar.dropIntoGroup')}
                            </span>
                          )}
                          {onOpenGroupTabs && repos.some((r) => r.groupId === group.id) && (
                            <Tooltip
                              content={t('overview.openGroupTabsTooltip', { name: group.name })}
                              side="bottom"
                            >
                              <button
                                type="button"
                                data-no-drag-item="true"
                                aria-label={t('overview.openGroupTabsTooltip', { name: group.name })}
                                onClick={(event) => {
                                  event.stopPropagation()
                                  onOpenGroupTabs(group)
                                }}
                                className={cn(
                                  toolbarIconButton,
                                  'opacity-0 group-hover:opacity-100 focus-visible:opacity-100',
                                )}
                              >
                                <PanelTop className="h-3.5 w-3.5" strokeWidth={1.75} />
                              </button>
                            </Tooltip>
                          )}
                          {groupPushCounts.ready > 0 && onOpenBatchPush && (
                            <Tooltip
                              content={t('overview.pushGroupTooltip', {
                                name: group.name,
                                count: groupPushCounts.ready,
                              })}
                              side="bottom"
                            >
                              <button
                                type="button"
                                data-no-drag-item="true"
                                aria-label={t('overview.pushGroupTooltip', {
                                  name: group.name,
                                  count: groupPushCounts.ready,
                                })}
                                onClick={(event) => {
                                  event.stopPropagation()
                                  onOpenBatchPush({
                                    kind: 'group',
                                    groupId: group.id,
                                    groupName: group.name,
                                  })
                                }}
                                className={cn(
                                  toolbarIconButton,
                                  'opacity-0 group-hover:opacity-100 focus-visible:opacity-100',
                                )}
                              >
                                <Upload className="h-3.5 w-3.5" strokeWidth={1.75} />
                              </button>
                            </Tooltip>
                          )}
                          <Tooltip content={t('shell.sidebar.addRepoToGroup')} side="bottom">
                            <button
                              type="button"
                              data-no-drag-item="true"
                              aria-label={t('shell.sidebar.addRepoToGroup')}
                              onClick={(event) => {
                                event.stopPropagation()
                                onAddRepo(group.id)
                              }}
                              className={cn(
                                toolbarIconButton,
                                'opacity-0 group-hover:opacity-100 focus-visible:opacity-100',
                              )}
                            >
                              <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
                            </button>
                          </Tooltip>
                          <Tooltip content={t('shell.sidebar.groupActionsAria', { name: group.name })} side="bottom">
                            <button
                              type="button"
                              data-no-drag-item="true"
                              aria-haspopup="menu"
                              aria-expanded={menuOpenForGroup || undefined}
                              aria-label={t('shell.sidebar.groupActionsAria', { name: group.name })}
                              onClick={(event) => {
                                event.stopPropagation()
                                const rect = event.currentTarget.getBoundingClientRect()
                                openGroupMenu(group, rect.right, rect.bottom + 4, event.currentTarget)
                              }}
                              className={cn(
                                toolbarIconButton,
                                menuOpenForGroup
                                  ? 'opacity-100'
                                  : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100',
                              )}
                            >
                              <MoreHorizontal className="h-3.5 w-3.5" strokeWidth={1.75} />
                            </button>
                          </Tooltip>
                        </span>

                        {isAutoExpanding && (
                          <span
                            aria-hidden="true"
                            className="mono-expand-bar pointer-events-none absolute bottom-0 left-2 right-2 h-[2px] rounded-[var(--radius-pill)] bg-[var(--accent)]"
                          />
                        )}
                      </div>
                    )}

                    {!collapsed &&
                      (shown.length === 0 ? (
                        <button
                          type="button"
                          data-dnd-empty-group-id={group.id}
                          onClick={() => onAddRepo(group.id)}
                          className={cn(
                            'type-meta focus-ring flex h-16 w-full items-center justify-center rounded-[var(--radius-card)] border border-dashed px-2 text-center transition-[border-color,background-color,color] duration-150 cursor-pointer',
                            emptySlotActive
                              ? 'border-solid border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                              : 'border-[var(--border)] text-[var(--text-quaternary)] hover:border-[var(--border-hover)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                          )}
                        >
                          {t('shell.sidebar.emptyGroupSlot')}
                        </button>
                      ) : (
                        renderRepos(shown)
                      ))}
                  </div>
                  {groupDropPos === 'after' && <DropLineHorizontal className="mt-2" />}
                </section>
              )
            })}

            {creatingGroup && (
              <div className="flex h-8 max-w-[320px] items-center rounded-[var(--radius-sm)] border border-[var(--border-hover)] bg-[var(--surface)] px-2">
                <input
                  ref={createInputRef}
                  type="text"
                  aria-label={t('shell.sidebar.groupNameAria')}
                  placeholder={t('shell.sidebar.groupNamePlaceholder')}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      void commitInlineCreate(true)
                    } else if (event.key === 'Escape') {
                      event.preventDefault()
                      void commitInlineCreate(false)
                    }
                  }}
                  onBlur={() => void commitInlineCreate(Boolean(createInputRef.current?.value.trim()))}
                  className="type-compact w-full bg-transparent font-medium text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)] outline-none"
                />
              </div>
            )}
          </div>
        )}
      </div>

      <div className="sr-only" aria-live="polite">
        {liveAnnouncement}
      </div>

      <OverviewContextMenu
        menu={contextMenu}
        groups={groups}
        repos={repos}
        summaries={summaries}
        onClose={closeContextMenu}
        onAddRepo={onAddRepo}
        onCloneRepo={onCloneRepo}
        onConfigureRemotes={onConfigureRemotes}
        onOpenRepoGitConfig={onOpenRepoGitConfig}
        onOpenRepoCache={onOpenRepoCache}
        onRelocateRepo={onRelocateRepo}
        onRecheckRepo={onRecheckRepo}
        onRemoveRepo={onRemoveRepo}
        onTogglePinRepo={onTogglePinRepo}
        onCopyRepoPath={onCopyRepoPath}
        onRevealRepoPath={onRevealRepoPath}
        onOpenRepoInEditor={onOpenRepoInEditor}
        onOpenRepoInTerminal={onOpenRepoInTerminal}
        onConfigurePlatform={onConfigurePlatform}
        onCreateGroup={onCreateGroup}
        onToggleGroupCollapse={onToggleGroupCollapse}
        onRequestDeleteGroup={onRequestDeleteGroup}
        onReorderCommit={onReorderCommit}
        onStartRenameGroup={setEditingGroupId}
        onOpenGroupTabs={onOpenGroupTabs}
        onPushGroup={
          onOpenBatchPush
            ? (group) =>
                onOpenBatchPush({ kind: 'group', groupId: group.id, groupName: group.name })
            : undefined
        }
      />

      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {addMenuOpen && (
              <motion.div
                ref={addMenuPanelRef}
                role="menu"
                aria-label={t('shell.sidebar.openRepo')}
                initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: -4 }}
                animate={reducedMotion ? { opacity: 1 } : { opacity: 1, scale: 1, y: 0 }}
                exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: -4 }}
                transition={reducedMotion ? motionTransitions.reduced : motionTransitions.springSnappy}
                style={{
                  top: `${addMenuPosition?.top ?? 0}px`,
                  left: `${addMenuPosition?.left ?? 0}px`,
                  minWidth: '232px',
                  transformOrigin: addMenuPosition?.transformOrigin ?? '100% 0%',
                  visibility: addMenuPosition ? 'visible' : 'hidden',
                }}
                onKeyDown={(event) => {
                  handleMenuRovingKeyDown(event, addMenuPanelRef.current)
                }}
                className="fixed z-[70] rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] p-1 shadow-[var(--shadow-elevated)] outline-none select-none"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    closeAddMenu(false)
                    onAddRepo(null)
                  }}
                  className="type-compact focus-ring flex h-8 w-full cursor-pointer items-center justify-between gap-3 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--text-primary)] transition-[background-color] duration-150 hover:bg-[var(--surface-hover)]"
                >
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <FolderPlus
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                      strokeWidth={1.65}
                    />
                    <span className="truncate">{t('shell.sidebar.addLocalRepo')}</span>
                  </span>
                  {openRepoHint && <Kbd>{openRepoHint}</Kbd>}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    closeAddMenu(false)
                    onCloneRepo(null)
                  }}
                  className="type-compact focus-ring flex h-8 w-full cursor-pointer items-center justify-between gap-3 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--text-primary)] transition-[background-color] duration-150 hover:bg-[var(--surface-hover)]"
                >
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <Download
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                      strokeWidth={1.65}
                    />
                    <span className="truncate">{t('shell.sidebar.cloneRemoteRepo')}</span>
                  </span>
                  {cloneRepoHint && <Kbd>{cloneRepoHint}</Kbd>}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    closeAddMenu(false)
                    onInitRepo(null)
                  }}
                  className="type-compact focus-ring flex h-8 w-full cursor-pointer items-center justify-between gap-3 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--text-primary)] transition-[background-color] duration-150 hover:bg-[var(--surface-hover)]"
                >
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <Plus
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                      strokeWidth={1.65}
                    />
                    <span className="truncate">{t('shell.sidebar.initNewRepo')}</span>
                  </span>
                </button>
                {onImportRepos && (
                  <>
                    <div className="my-1 border-t border-[var(--border-subtle)]" />
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        closeAddMenu(false)
                        onImportRepos()
                      }}
                      className="type-compact focus-ring flex h-8 w-full cursor-pointer items-center justify-between gap-3 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--text-primary)] transition-[background-color] duration-150 hover:bg-[var(--surface-hover)]"
                    >
                      <span className="inline-flex min-w-0 items-center gap-2">
                        <FolderInput
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">{t('shell.sidebar.importRepos')}</span>
                      </span>
                    </button>
                  </>
                )}
              </motion.div>
            )}
          </AnimatePresence>,
          document.body,
        )}

      {activeDrag &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={ghostRef}
            aria-hidden="true"
            style={{
              left: `${activeDrag.initialX + 12}px`,
              top: `${activeDrag.initialY - 14}px`,
              transform: reducedMotion ? undefined : 'scale(1.02)',
            }}
            className="pointer-events-none fixed z-[90] flex h-8 max-w-[260px] items-center gap-2 rounded-[var(--radius-sm)] border border-[var(--border-hover)] bg-[var(--surface)] px-2.5 text-[var(--text-primary)] shadow-[var(--shadow-elevated)] select-none"
          >
            {draggingRepo ? (
              <>
                {draggingRepo.pinnedAt !== null ? (
                  <Pin className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
                ) : (
                  <FolderGit2 className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
                )}
                <span className="type-compact-medium truncate">{draggingRepo.name}</span>
              </>
            ) : draggingGroup ? (
              <>
                <Folders className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
                <span className="type-meta truncate font-medium">{draggingGroup.name}</span>
              </>
            ) : null}
          </div>,
          document.body,
        )}
    </div>
  )
}
