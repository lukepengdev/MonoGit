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
import {
  AnimatePresence,
  animate,
  motion,
  motionValue,
  useReducedMotion,
  type AnimationPlaybackControlsWithThen,
  type MotionValue,
} from 'framer-motion'
import {
  ArrowUp,
  Check,
  ChevronDown,
  Copy,
  FolderGit2,
  FolderInput,
  FolderOpen,
  FolderSearch,
  Layers,
  Plus,
  Settings,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react'
import { MonoGitAppIcon, PlatformIcon, Tooltip, useFloatingPopover } from '@/components/ui'
import { handleMenuRovingKeyDown } from '@/components/ui/use-menu-keyboard-nav'
import { clampContextMenuPosition } from '@/lib/desktop-behavior'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import { PLATFORM_LABEL_KEYS, resolveEffectivePlatform } from '@/lib/repo-platform'
import { appendShortcutHint, useShortcuts } from '@/lib/shortcuts'
import {
  isTauriRuntime,
  type RepoGroupRecord,
  type RepoRecord,
  type RepoStatusSummary,
} from '@/lib/tauri'
import { cn } from '@/lib/utils'
import {
  getRepoUnavailableLabelKey,
  getRepoUnavailableReason,
} from '@/modules/overview/overview-helpers'
import { sortRepoGroups } from './repo-sidebar-core'
import {
  applyTabDragBounds,
  computeDragAutoScrollVelocity,
  computeDragBounds,
  computeDragSlotLefts,
  computeNeighborShiftX,
  resolveCommitOpenIndex,
  resolveDragTargetIndex,
  samplePointerVelocity,
  type PointerSample,
  type TabDragSlot,
} from './repo-tab-drag-core'
import {
  EMPTY_TAB_SCROLL_STATE,
  TAB_SCROLL_EDGE_EPSILON,
  computeScrollTargetForTab,
  computeTabScrollState,
  resolveTabWheelDelta,
  type TabScrollState,
} from './repo-tabs-core'

const TAB_GAP = 2
const DRAG_THRESHOLD_PX = 5
const SETTLE_FALLBACK_TIMEOUT_MS = 600
const POINTER_HISTORY_LIMIT = 12
const TAB_MENU_WIDTH = 208
const TAB_MENU_HEIGHT = 236

export interface RepoTabStripProps {
  repos: readonly RepoRecord[]
  groups?: readonly RepoGroupRecord[]
  openRepoIds: readonly string[]
  allOpenRepoIds?: readonly string[]
  /** null 表示当前停留在「总览」标签 */
  activeRepoTabId: string | null
  activeGroupId?: string | null
  summaries: Readonly<Record<string, RepoStatusSummary>>
  settingsOpen: boolean
  showPlatformIcons?: boolean
  onSelectOverview: () => void
  onSelectRepo: (id: string) => void
  onCloseRepo: (id: string) => void
  onCloseOtherRepos: (id: string) => void
  onMoveRepo: (id: string, targetIndex: number) => void
  onNewTab: () => void
  onOpenSettings: () => void
  onSelectGroupScope?: (groupId: string | null) => void
  onOpenGroupRemaining?: (groupId: string) => void
  onCloseGroupTabs?: (groupId: string) => void
  onMoveRepoToGroup?: (repo: RepoRecord, groupId: string | null) => void
  onCreateGroupAndMoveRepo?: (repo: RepoRecord, groupName: string) => Promise<boolean>
  updateBadge?: {
    version: string
    onClick: () => void
  } | null
  onConfigurePlatform?: (repo: RepoRecord) => void
  onOpenRepoGitConfig?: (repo: RepoRecord) => void
  onRelocateRepo?: (repo: RepoRecord) => void
  onRemoveRepo?: (repo: RepoRecord) => void
  onRevealRepoPath: (path: string) => void
  onCopyRepoPath: (path: string) => void
}

interface TabMenuState {
  repo: RepoRecord
  left: number
  top: number
  triggerEl: HTMLElement | null
}

interface TabDragUiState {
  id: string
  phase: 'dragging' | 'settling'
}

interface DragSession {
  id: string
  pointerId: number
  captureEl: HTMLElement | null
  pressX: number
  grabOriginX: number
  startScrollLeft: number
  lastPointerX: number
  phase: 'pending' | 'dragging' | 'settling'
  slots: TabDragSlot[]
  visibleIds: string[]
  slotLefts: number[]
  fromIdx: number
  currentIdx: number
  minDelta: number
  maxDelta: number
  dragStepWidth: number
  neighborTargets: Map<string, number>
  samples: PointerSample[]
  prevUserSelect: string
  prevBodyCursor: string
  stylesApplied: boolean
  settleTimer: number | null
  settleToken: number
  pendingCommitOpenIdx: number | null
  autoScrollRaf: number | null
  lastAutoScrollTs: number | null
}

const MENU_ITEM_CLASS =
  'type-compact focus-ring flex h-8 w-full cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--text-primary)] transition-[background-color] duration-150 hover:bg-[var(--surface-hover)]'

function sameScrollState(a: TabScrollState, b: TabScrollState): boolean {
  return (
    a.isOverflowing === b.isOverflowing &&
    a.canScrollLeft === b.canScrollLeft &&
    a.canScrollRight === b.canScrollRight
  )
}

/**
 * 顶部仓库标签栏（占据 macOS 标题栏区域，登记于 tokens.css 例外 #1 / #7）：
 * 总览标签常驻最左；仓库标签宽度随完整名称自适应，超出宽度时支持横向滚轮滚动、边缘渐隐与全部标签下拉；
 * 支持 1:1 跟手拖拽（含边缘自动滚屏）、弹簧让位与弹性落位、中键关闭、右键菜单与方向键切换焦点。
 */
export function RepoTabStrip({
  repos,
  groups = [],
  openRepoIds,
  allOpenRepoIds,
  activeRepoTabId,
  activeGroupId = null,
  summaries,
  settingsOpen,
  showPlatformIcons = true,
  onSelectOverview,
  onSelectRepo,
  onCloseRepo,
  onCloseOtherRepos,
  onMoveRepo,
  onNewTab,
  onOpenSettings,
  onSelectGroupScope,
  onOpenGroupRemaining,
  onCloseGroupTabs,
  onMoveRepoToGroup,
  onCreateGroupAndMoveRepo,
  updateBadge = null,
  onConfigurePlatform,
  onOpenRepoGitConfig,
  onRelocateRepo,
  onRemoveRepo,
  onRevealRepoPath,
  onCopyRepoPath,
}: RepoTabStripProps) {
  const { locale, t } = useI18n()
  const shortcuts = useShortcuts()
  const reducedMotion = useReducedMotion()
  const desktopRuntime = isTauriRuntime()

  const stripRef = useRef<HTMLDivElement>(null)
  const listAreaRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const trackRef = useRef<HTMLDivElement>(null)
  const groupScopeTriggerRef = useRef<HTMLButtonElement>(null)
  const groupScopePanelRef = useRef<HTMLDivElement>(null)
  const allTabsTriggerRef = useRef<HTMLButtonElement>(null)
  const allTabsPanelRef = useRef<HTMLDivElement>(null)
  const tabMenuRef = useRef<HTMLDivElement>(null)
  const newTabGroupInputRef = useRef<HTMLInputElement>(null)
  const creatingTabGroupPendingRef = useRef(false)

  const [scrollState, setScrollState] = useState<TabScrollState>(EMPTY_TAB_SCROLL_STATE)
  const [groupScopeOpen, setGroupScopeOpen] = useState(false)
  const [allTabsOpen, setAllTabsOpen] = useState(false)
  const [tabMenu, setTabMenu] = useState<TabMenuState | null>(null)
  const [tabMenuAdjusted, setTabMenuAdjusted] = useState<{
    menu: TabMenuState
    left: number
    top: number
  } | null>(null)
  const [tabMenuGroupOpen, setTabMenuGroupOpen] = useState(false)
  const [creatingTabGroup, setCreatingTabGroup] = useState(false)
  const creatingTabGroupRef = useRef(creatingTabGroup)
  creatingTabGroupRef.current = creatingTabGroup
  const [newTabGroupName, setNewTabGroupName] = useState('')
  const [dragUi, setDragUi] = useState<TabDragUiState | null>(null)

  const tabs = useMemo(() => {
    const byId = new Map(repos.map((repo) => [repo.id, repo]))
    return openRepoIds
      .map((id) => byId.get(id))
      .filter((repo): repo is RepoRecord => repo !== undefined)
  }, [openRepoIds, repos])

  const sortedGroups = useMemo(() => sortRepoGroups(groups), [groups])
  const showGroupSwitcher = sortedGroups.length > 0 && Boolean(onSelectGroupScope)
  const activeGroup = useMemo(
    () =>
      activeGroupId ? (sortedGroups.find((group) => group.id === activeGroupId) ?? null) : null,
    [activeGroupId, sortedGroups],
  )
  const groupNameById = useMemo(
    () => new Map(sortedGroups.map((group) => [group.id, group.name])),
    [sortedGroups],
  )
  const allOpenSet = useMemo(
    () => new Set(allOpenRepoIds ?? openRepoIds),
    [allOpenRepoIds, openRepoIds],
  )
  const totalOpenCount = allOpenRepoIds?.length ?? openRepoIds.length

  const groupMetrics = useMemo(() => {
    const map = new Map<
      string,
      { memberCount: number; openCount: number; changeCount: number }
    >()
    for (const group of sortedGroups) {
      map.set(group.id, { memberCount: 0, openCount: 0, changeCount: 0 })
    }
    for (const repo of repos) {
      if (!repo.groupId) continue
      const entry = map.get(repo.groupId)
      if (!entry) continue
      entry.memberCount += 1
      if (allOpenSet.has(repo.id)) entry.openCount += 1
      entry.changeCount += summaries[repo.path]?.changeCount ?? 0
    }
    return map
  }, [allOpenSet, repos, sortedGroups, summaries])

  const activeGroupStats = activeGroup
    ? (groupMetrics.get(activeGroup.id) ?? { memberCount: 0, openCount: 0, changeCount: 0 })
    : null
  const closedCountInActiveGroup = activeGroupStats
    ? Math.max(0, activeGroupStats.memberCount - activeGroupStats.openCount)
    : 0

  // ---- 物理拖拽重排（MotionValue 1:1 跟手 + 边缘自动滚屏 + 弹簧让位 + 边界橡胶阻尼 + 速度继承落位） ----
  const tabXMapRef = useRef<Map<string, MotionValue<number>>>(new Map())
  const tabAnimMapRef = useRef<Map<string, AnimationPlaybackControlsWithThen>>(new Map())
  const tabElMapRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const dragSessionRef = useRef<DragSession | null>(null)
  const pendingDomResetRef = useRef(false)
  const suppressClickRef = useRef(false)
  const suppressTimerRef = useRef<number | null>(null)
  const prevRenderedActiveRef = useRef<string | null>(null)
  const prevGroupIdRef = useRef<string | null>(activeGroupId)
  const hasInitializedActiveScrollRef = useRef(false)

  const latestRef = useRef({
    openRepoIds,
    onMoveRepo,
    reducedMotion: Boolean(reducedMotion),
    tabs,
  })
  latestRef.current = {
    openRepoIds,
    onMoveRepo,
    reducedMotion: Boolean(reducedMotion),
    tabs,
  }

  const getTrackContentWidth = useCallback((el: HTMLDivElement): number => {
    const phase = dragSessionRef.current?.phase
    if (phase === 'dragging' || phase === 'settling') {
      return trackRef.current?.offsetWidth ?? el.scrollWidth
    }
    return el.scrollWidth
  }, [])

  const syncScrollMetrics = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const next = computeTabScrollState(el.scrollLeft, el.clientWidth, getTrackContentWidth(el))
    setScrollState((prev) => (sameScrollState(prev, next) ? prev : next))
  }, [getTrackContentWidth])

  const scrollMeasureKey = [
    showPlatformIcons ? '1' : '0',
    ...tabs.map(
      (repo) =>
        `${repo.id}:${repo.name}:${resolveEffectivePlatform(repo).primary}:${summaries[repo.path]?.changeCount ?? 0}:${Boolean(summaries[repo.path]?.error)}`,
    ),
  ].join('|')

  useLayoutEffect(() => {
    syncScrollMetrics()
  }, [syncScrollMetrics, scrollMeasureKey])

  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => syncScrollMetrics())
    if (listAreaRef.current) observer.observe(listAreaRef.current)
    if (scrollRef.current) observer.observe(scrollRef.current)
    if (trackRef.current) observer.observe(trackRef.current)
    return () => observer.disconnect()
  }, [syncScrollMetrics])

  const ensureTabVisible = useCallback(
    (repoId: string, options?: { instant?: boolean }) => {
      const scrollEl = scrollRef.current
      const tabEl = tabElMapRef.current.get(repoId)
      if (!scrollEl || !tabEl) return

      const viewportRect = scrollEl.getBoundingClientRect()
      const tabRect = tabEl.getBoundingClientRect()
      const tabLeft = tabRect.left - viewportRect.left + scrollEl.scrollLeft

      const target = computeScrollTargetForTab(
        tabLeft,
        tabRect.width,
        scrollEl.scrollLeft,
        scrollEl.clientWidth,
        getTrackContentWidth(scrollEl),
      )
      if (target === null) return

      const behavior: ScrollBehavior = options?.instant || reducedMotion ? 'auto' : 'smooth'
      if (typeof scrollEl.scrollTo === 'function') {
        scrollEl.scrollTo({ left: target, behavior })
      } else {
        scrollEl.scrollLeft = target
      }
    },
    [getTrackContentWidth, reducedMotion],
  )

  useLayoutEffect(() => {
    if (tabs.length === 0) {
      prevGroupIdRef.current = activeGroupId
      return
    }

    if (!hasInitializedActiveScrollRef.current) {
      hasInitializedActiveScrollRef.current = true
      prevRenderedActiveRef.current = activeRepoTabId
      prevGroupIdRef.current = activeGroupId
      if (activeRepoTabId && tabs.some((repo) => repo.id === activeRepoTabId)) {
        ensureTabVisible(activeRepoTabId, { instant: true })
      }
      return
    }

    const groupChanged = activeGroupId !== prevGroupIdRef.current
    const activeChanged = activeRepoTabId !== prevRenderedActiveRef.current
    if (activeChanged || groupChanged) {
      prevRenderedActiveRef.current = activeRepoTabId
      prevGroupIdRef.current = activeGroupId
      if (
        activeRepoTabId &&
        dragUi === null &&
        tabs.some((repo) => repo.id === activeRepoTabId)
      ) {
        ensureTabVisible(activeRepoTabId, { instant: groupChanged })
      }
    }
  }, [activeGroupId, activeRepoTabId, dragUi, ensureTabVisible, tabs])

  useEffect(() => {
    if (!showGroupSwitcher && groupScopeOpen) setGroupScopeOpen(false)
  }, [groupScopeOpen, showGroupSwitcher])

  const closeGroupScope = useCallback((restoreFocus: boolean) => {
    setGroupScopeOpen(false)
    if (restoreFocus) groupScopeTriggerRef.current?.focus()
  }, [])

  const groupScopePosition = useFloatingPopover({
    open: groupScopeOpen,
    onClose: closeGroupScope,
    triggerRef: groupScopeTriggerRef,
    panelRef: groupScopePanelRef,
    align: 'start',
    preferredSide: 'bottom',
    sideOffset: 6,
    preferredWidth: 260,
    estimatedHeight: Math.min(360, (sortedGroups.length + 3) * 34 + 16),
  })

  useEffect(() => {
    if (!groupScopeOpen) return
    const timer = window.setTimeout(() => {
      const panel = groupScopePanelRef.current
      if (!panel) return
      const targetItem =
        panel.querySelector<HTMLButtonElement>('[role="menuitem"][data-active="true"]') ??
        panel.querySelector<HTMLButtonElement>('[role="menuitem"]')
      targetItem?.focus()
      targetItem?.scrollIntoView({ block: 'nearest' })
    }, 10)
    return () => window.clearTimeout(timer)
  }, [groupScopeOpen])

  useEffect(() => {
    if (!scrollState.isOverflowing && allTabsOpen) setAllTabsOpen(false)
  }, [allTabsOpen, scrollState.isOverflowing])

  const closeAllTabs = useCallback((restoreFocus: boolean) => {
    setAllTabsOpen(false)
    if (restoreFocus) allTabsTriggerRef.current?.focus()
  }, [])

  const allTabsPosition = useFloatingPopover({
    open: allTabsOpen,
    onClose: closeAllTabs,
    triggerRef: allTabsTriggerRef,
    panelRef: allTabsPanelRef,
    align: 'end',
    preferredSide: 'bottom',
    sideOffset: 6,
    preferredWidth: 280,
    estimatedHeight: Math.min(360, tabs.length * 34 + 12),
  })

  useEffect(() => {
    if (!allTabsOpen) return
    const timer = window.setTimeout(() => {
      const panel = allTabsPanelRef.current
      if (!panel) return
      const targetItem =
        panel.querySelector<HTMLButtonElement>('[role="menuitem"][data-active="true"]') ??
        panel.querySelector<HTMLButtonElement>('[role="menuitem"]')
      targetItem?.focus()
      targetItem?.scrollIntoView({ block: 'nearest' })
    }, 10)
    return () => window.clearTimeout(timer)
  }, [allTabsOpen])

  const getTabMotionX = useCallback((id: string): MotionValue<number> => {
    let mv = tabXMapRef.current.get(id)
    if (!mv) {
      mv = motionValue(0)
      tabXMapRef.current.set(id, mv)
    }
    return mv
  }, [])

  const stopAllTabAnimations = useCallback(() => {
    for (const ctrl of tabAnimMapRef.current.values()) {
      ctrl.stop()
    }
    tabAnimMapRef.current.clear()
  }, [])

  const restoreBodyDragStyles = useCallback((session: DragSession) => {
    if (session.stylesApplied) {
      document.body.style.userSelect = session.prevUserSelect
      document.body.style.cursor = session.prevBodyCursor
      session.stylesApplied = false
    }
    if (session.captureEl) {
      try {
        if (session.captureEl.hasPointerCapture(session.pointerId)) {
          session.captureEl.releasePointerCapture(session.pointerId)
        }
      } catch {
        // 忽略释放捕获异常（元素已卸载或非活动指针）
      }
      session.captureEl = null
    }
  }, [])

  const resetAllMotionX = useCallback(() => {
    stopAllTabAnimations()
    for (const mv of tabXMapRef.current.values()) {
      mv.jump(0)
    }
    for (const el of tabElMapRef.current.values()) {
      el.style.transform = ''
    }
  }, [stopAllTabAnimations])

  const clearTrailingClickSuppression = useCallback(() => {
    suppressClickRef.current = false
    if (suppressTimerRef.current !== null) {
      window.clearTimeout(suppressTimerRef.current)
      suppressTimerRef.current = null
    }
  }, [])

  const markTrailingClickSuppressed = useCallback(() => {
    suppressClickRef.current = true
    if (suppressTimerRef.current !== null) {
      window.clearTimeout(suppressTimerRef.current)
    }
    suppressTimerRef.current = window.setTimeout(() => {
      suppressClickRef.current = false
      suppressTimerRef.current = null
    }, 60)
  }, [])

  const stopAutoScroll = useCallback((session: DragSession) => {
    if (session.autoScrollRaf !== null) {
      window.cancelAnimationFrame(session.autoScrollRaf)
      session.autoScrollRaf = null
    }
    session.lastAutoScrollTs = null
  }, [])

  const applyDragFrame = useCallback(
    (session: DragSession, pointerX: number) => {
      if (session.phase !== 'dragging') return
      const scrollEl = scrollRef.current
      const currentScrollLeft = scrollEl ? scrollEl.scrollLeft : session.startScrollLeft
      const isReduced = latestRef.current.reducedMotion
      const rawDeltaX =
        pointerX - session.grabOriginX + (currentScrollLeft - session.startScrollLeft)
      const visualDeltaX = applyTabDragBounds(rawDeltaX, session.minDelta, session.maxDelta, {
        reducedMotion: isReduced,
      })

      getTabMotionX(session.id).set(visualDeltaX)

      const dragLeft = session.slots[session.fromIdx].left + visualDeltaX
      const nextIdx = resolveDragTargetIndex(dragLeft, session.currentIdx, session.slotLefts)

      if (nextIdx !== session.currentIdx) {
        session.currentIdx = nextIdx
        for (let i = 0; i < session.slots.length; i += 1) {
          if (i === session.fromIdx) continue
          const slot = session.slots[i]
          const shiftX = computeNeighborShiftX(i, session.fromIdx, nextIdx, session.dragStepWidth)
          if (session.neighborTargets.get(slot.id) === shiftX) continue
          session.neighborTargets.set(slot.id, shiftX)
          if (isReduced) {
            getTabMotionX(slot.id).jump(shiftX)
          } else {
            const ctrl = animate(getTabMotionX(slot.id), shiftX, motionTransitions.springReorder)
            tabAnimMapRef.current.set(slot.id, ctrl)
          }
        }
      }
    },
    [getTabMotionX],
  )

  const syncAutoScrollLoop = useCallback(
    (session: DragSession) => {
      const readAutoScroll = (
        el: HTMLDivElement,
      ): { velocity: number; maxScroll: number } | null => {
        const innerWidth = trackRef.current?.offsetWidth ?? el.scrollWidth
        const maxScroll = Math.max(0, innerWidth - el.clientWidth)
        if (maxScroll <= TAB_SCROLL_EDGE_EPSILON) return null
        const rect = el.getBoundingClientRect()
        const velocity = computeDragAutoScrollVelocity(
          session.lastPointerX,
          rect.left,
          rect.right,
        )
        if (
          velocity === 0 ||
          (velocity < 0 && el.scrollLeft <= 0) ||
          (velocity > 0 && el.scrollLeft >= maxScroll)
        ) {
          return null
        }
        return { velocity, maxScroll }
      }

      const scrollEl = scrollRef.current
      if (!scrollEl || session.phase !== 'dragging' || !readAutoScroll(scrollEl)) {
        stopAutoScroll(session)
        return
      }

      if (session.autoScrollRaf !== null) return

      const step = (now: number) => {
        if (dragSessionRef.current !== session || session.phase !== 'dragging') {
          stopAutoScroll(session)
          return
        }
        const el = scrollRef.current
        const autoScroll = el ? readAutoScroll(el) : null
        if (!el || !autoScroll) {
          stopAutoScroll(session)
          return
        }

        const dtSec =
          session.lastAutoScrollTs !== null
            ? Math.min(0.05, Math.max(0, (now - session.lastAutoScrollTs) / 1000))
            : 0
        session.lastAutoScrollTs = now

        if (dtSec > 0) {
          const nextLeft = Math.max(
            0,
            Math.min(autoScroll.maxScroll, el.scrollLeft + autoScroll.velocity * dtSec),
          )
          if (nextLeft !== el.scrollLeft) {
            el.scrollLeft = nextLeft
            syncScrollMetrics()
            applyDragFrame(session, session.lastPointerX)
          }
        }

        session.autoScrollRaf = window.requestAnimationFrame(step)
      }

      session.lastAutoScrollTs = performance.now()
      session.autoScrollRaf = window.requestAnimationFrame(step)
    },
    [applyDragFrame, stopAutoScroll, syncScrollMetrics],
  )

  const handleTrackScroll = useCallback(() => {
    syncScrollMetrics()
    const session = dragSessionRef.current
    if (session?.phase === 'dragging') {
      applyDragFrame(session, session.lastPointerX)
    }
  }, [applyDragFrame, syncScrollMetrics])

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return

    const handleWheel = (event: WheelEvent) => {
      const maxScroll = getTrackContentWidth(el) - el.clientWidth
      if (maxScroll <= TAB_SCROLL_EDGE_EPSILON) return

      const delta = resolveTabWheelDelta(event, el.clientWidth)
      if (delta === null) return

      event.preventDefault()
      const nextLeft = Math.max(0, Math.min(maxScroll, el.scrollLeft + delta))
      if (nextLeft !== el.scrollLeft) {
        el.scrollLeft = nextLeft
        syncScrollMetrics()
        const session = dragSessionRef.current
        if (session?.phase === 'dragging') {
          applyDragFrame(session, session.lastPointerX)
        }
      }
    }

    el.addEventListener('wheel', handleWheel, { passive: false })
    return () => el.removeEventListener('wheel', handleWheel)
  }, [applyDragFrame, getTrackContentWidth, syncScrollMetrics])

  const finishSessionAndCommit = useCallback(
    (session: DragSession, commitOpenIdx: number | null) => {
      stopAutoScroll(session)
      if (session.settleTimer !== null) {
        window.clearTimeout(session.settleTimer)
        session.settleTimer = null
      }
      session.settleToken += 1
      if (dragSessionRef.current === session) {
        dragSessionRef.current = null
      }
      restoreBodyDragStyles(session)

      if (commitOpenIdx !== null) {
        stopAllTabAnimations()
        pendingDomResetRef.current = true
        latestRef.current.onMoveRepo(session.id, commitOpenIdx)
      } else {
        resetAllMotionX()
      }
      setDragUi(null)
    },
    [resetAllMotionX, restoreBodyDragStyles, stopAllTabAnimations, stopAutoScroll],
  )

  const abortDragSession = useCallback(() => {
    const session = dragSessionRef.current
    if (!session) return
    finishSessionAndCommit(session, null)
  }, [finishSessionAndCommit])

  const flushSettlingNow = useCallback(() => {
    const session = dragSessionRef.current
    if (!session || session.phase !== 'settling') return
    finishSessionAndCommit(session, session.pendingCommitOpenIdx)
  }, [finishSessionAndCommit])

  const startSettle = useCallback(
    (session: DragSession, cancelled: boolean) => {
      if (session.phase === 'settling') return
      stopAutoScroll(session)
      restoreBodyDragStyles(session)
      markTrailingClickSuppressed()

      const isReduced = latestRef.current.reducedMotion
      let targetDeltaX = 0
      let velocity = 0
      let commitOpenIdx: number | null = null

      if (cancelled) {
        for (const [id, shift] of session.neighborTargets.entries()) {
          if (shift === 0) continue
          session.neighborTargets.set(id, 0)
          if (isReduced) {
            getTabMotionX(id).jump(0)
          } else {
            const ctrl = animate(getTabMotionX(id), 0, motionTransitions.springReorder)
            tabAnimMapRef.current.set(id, ctrl)
          }
        }
      } else {
        const finalIdx = session.currentIdx
        targetDeltaX = session.slotLefts[finalIdx] - session.slots[session.fromIdx].left
        velocity = samplePointerVelocity(session.samples, performance.now())
        commitOpenIdx = resolveCommitOpenIndex(
          session.visibleIds,
          latestRef.current.openRepoIds,
          session.fromIdx,
          finalIdx,
        )
      }

      if (isReduced) {
        finishSessionAndCommit(session, commitOpenIdx)
        return
      }

      session.phase = 'settling'
      session.pendingCommitOpenIdx = commitOpenIdx
      const token = ++session.settleToken

      setDragUi((prev) => (prev ? { ...prev, phase: 'settling' } : null))

      const dragCtrl = animate(getTabMotionX(session.id), targetDeltaX, {
        ...motionTransitions.springDragSettle,
        velocity,
      })
      tabAnimMapRef.current.set(session.id, dragCtrl)

      const pendingPromises = Array.from(tabAnimMapRef.current.values()).map((ctrl) =>
        ctrl.then(
          () => undefined,
          () => undefined,
        ),
      )

      const completeIfCurrent = () => {
        if (dragSessionRef.current !== session || session.settleToken !== token) return
        finishSessionAndCommit(session, commitOpenIdx)
      }

      session.settleTimer = window.setTimeout(completeIfCurrent, SETTLE_FALLBACK_TIMEOUT_MS)
      void Promise.all(pendingPromises).then(completeIfCurrent)
    },
    [
      finishSessionAndCommit,
      getTabMotionX,
      markTrailingClickSuppressed,
      restoreBodyDragStyles,
      stopAutoScroll,
    ],
  )

  // 提交重排后在浏览器绘制前同帧归零所有 MotionValue 与 DOM transform，消除帧闪烁
  useLayoutEffect(() => {
    if (dragUi !== null || !pendingDomResetRef.current) return
    pendingDomResetRef.current = false
    resetAllMotionX()
  }, [dragUi, openRepoIds, resetAllMotionX])

  // 外部增删标签时安全中止当前拖拽，避免基于过期布局快照提交错误下标
  const openRepoIdsSetKey = useMemo(() => [...openRepoIds].sort().join('\u0000'), [openRepoIds])
  const prevOpenRepoIdsSetKeyRef = useRef(openRepoIdsSetKey)

  useEffect(() => {
    if (prevOpenRepoIdsSetKeyRef.current === openRepoIdsSetKey) return
    prevOpenRepoIdsSetKeyRef.current = openRepoIdsSetKey
    abortDragSession()
  }, [abortDragSession, openRepoIdsSetKey])

  // 清理已关闭标签的 MotionValue
  useEffect(() => {
    if (dragUi !== null) return
    const activeSet = new Set(openRepoIds)
    for (const [id, mv] of tabXMapRef.current.entries()) {
      if (!activeSet.has(id)) {
        tabAnimMapRef.current.get(id)?.stop()
        tabAnimMapRef.current.delete(id)
        mv.destroy()
        tabXMapRef.current.delete(id)
      }
    }
  }, [dragUi, openRepoIds])

  useEffect(() => {
    const handleMove = (event: PointerEvent) => {
      const session = dragSessionRef.current
      if (!session || session.pointerId !== event.pointerId) return

      if (session.phase === 'pending') {
        if (Math.abs(event.clientX - session.pressX) <= DRAG_THRESHOLD_PX) return

        const { tabs: currentTabs } = latestRef.current
        const scrollEl = scrollRef.current
        if (currentTabs.length <= 1 || !scrollEl) {
          dragSessionRef.current = null
          return
        }

        const viewportRect = scrollEl.getBoundingClientRect()
        const startScrollLeft = scrollEl.scrollLeft
        const slots: TabDragSlot[] = []
        const visibleIds: string[] = []
        for (const repo of currentTabs) {
          const el = tabElMapRef.current.get(repo.id)
          if (!el) {
            dragSessionRef.current = null
            return
          }
          const rect = el.getBoundingClientRect()
          slots.push({
            id: repo.id,
            left: rect.left - viewportRect.left + startScrollLeft,
            width: rect.width,
          })
          visibleIds.push(repo.id)
        }

        const fromIdx = visibleIds.indexOf(session.id)
        if (fromIdx === -1 || slots.length <= 1) {
          dragSessionRef.current = null
          return
        }

        const bounds = computeDragBounds(slots, fromIdx, TAB_GAP)
        const slotLefts = computeDragSlotLefts(slots, fromIdx, TAB_GAP)
        const now = performance.now()

        session.phase = 'dragging'
        session.slots = slots
        session.visibleIds = visibleIds
        session.slotLefts = slotLefts
        session.fromIdx = fromIdx
        session.currentIdx = fromIdx
        session.minDelta = bounds.minDelta
        session.maxDelta = bounds.maxDelta
        session.dragStepWidth = bounds.dragWidth + TAB_GAP
        session.grabOriginX = event.clientX
        session.startScrollLeft = startScrollLeft
        session.lastPointerX = event.clientX
        session.samples = [{ x: event.clientX, t: now }]
        session.neighborTargets = new Map(visibleIds.map((id) => [id, 0]))

        setTabMenu(null)
        setGroupScopeOpen(false)
        setAllTabsOpen(false)

        if (session.captureEl) {
          try {
            session.captureEl.setPointerCapture(session.pointerId)
          } catch {
            // 忽略不支持指针捕获的运行环境
          }
        }
        session.prevUserSelect = document.body.style.userSelect
        session.prevBodyCursor = document.body.style.cursor
        document.body.style.userSelect = 'none'
        document.body.style.cursor = 'grabbing'
        session.stylesApplied = true

        setDragUi({
          id: session.id,
          phase: 'dragging',
        })
        syncAutoScrollLoop(session)
        return
      }

      if (session.phase !== 'dragging') return

      const now = performance.now()
      session.lastPointerX = event.clientX
      session.samples.push({ x: event.clientX, t: now })
      if (session.samples.length > POINTER_HISTORY_LIMIT) {
        session.samples.splice(0, session.samples.length - POINTER_HISTORY_LIMIT)
      }

      applyDragFrame(session, event.clientX)
      syncAutoScrollLoop(session)
    }

    const handleUp = (event: PointerEvent) => {
      const session = dragSessionRef.current
      if (!session || session.pointerId !== event.pointerId) return
      if (session.phase === 'pending') {
        dragSessionRef.current = null
        return
      }
      if (session.phase === 'dragging') {
        startSettle(session, false)
      }
    }

    const handleCancel = (event: PointerEvent) => {
      const session = dragSessionRef.current
      if (!session || session.pointerId !== event.pointerId) return
      if (session.phase === 'pending') {
        dragSessionRef.current = null
        return
      }
      if (session.phase === 'dragging') {
        startSettle(session, true)
      }
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      const session = dragSessionRef.current
      if (!session || session.phase !== 'dragging') return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        startSettle(session, true)
      }
    }

    const handleBlur = () => {
      const session = dragSessionRef.current
      if (!session) return
      if (session.phase === 'pending') {
        dragSessionRef.current = null
        return
      }
      if (session.phase === 'dragging') {
        startSettle(session, true)
      }
    }

    const handleResize = () => {
      const session = dragSessionRef.current
      if (!session) return
      if (session.phase === 'pending') {
        dragSessionRef.current = null
        return
      }
      if (session.phase === 'dragging') {
        abortDragSession()
        return
      }
      if (session.phase === 'settling') {
        flushSettlingNow()
      }
    }

    window.addEventListener('pointermove', handleMove)
    window.addEventListener('pointerup', handleUp)
    window.addEventListener('pointercancel', handleCancel)
    window.addEventListener('keydown', handleKeyDown, true)
    window.addEventListener('blur', handleBlur)
    window.addEventListener('resize', handleResize, { passive: true })

    return () => {
      window.removeEventListener('pointermove', handleMove)
      window.removeEventListener('pointerup', handleUp)
      window.removeEventListener('pointercancel', handleCancel)
      window.removeEventListener('keydown', handleKeyDown, true)
      window.removeEventListener('blur', handleBlur)
      window.removeEventListener('resize', handleResize)
    }
  }, [abortDragSession, applyDragFrame, flushSettlingNow, startSettle, syncAutoScrollLoop])

  useEffect(() => {
    const motionValues = tabXMapRef.current
    const animControls = tabAnimMapRef.current
    return () => {
      const session = dragSessionRef.current
      if (session) {
        stopAutoScroll(session)
        if (session.settleTimer !== null) {
          window.clearTimeout(session.settleTimer)
        }
        restoreBodyDragStyles(session)
        dragSessionRef.current = null
      }
      for (const ctrl of animControls.values()) {
        ctrl.stop()
      }
      animControls.clear()
      for (const mv of motionValues.values()) {
        mv.destroy()
      }
      motionValues.clear()
      if (suppressTimerRef.current !== null) {
        window.clearTimeout(suppressTimerRef.current)
        suppressTimerRef.current = null
      }
    }
  }, [restoreBodyDragStyles, stopAutoScroll])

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
      setTabMenuGroupOpen(false)
      setCreatingTabGroup(false)
      setNewTabGroupName('')
      setTabMenu({ repo, left: pos.left, top: pos.top, triggerEl })
    },
    [],
  )

  useLayoutEffect(() => {
    if (!tabMenu) {
      setTabMenuAdjusted(null)
      return
    }
    const el = tabMenuRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const clamped = clampContextMenuPosition(
      tabMenu.left,
      tabMenu.top,
      el.offsetWidth || rect.width,
      Math.min(el.offsetHeight || rect.height, window.innerHeight - 16),
      window.innerWidth,
      window.innerHeight,
    )
    setTabMenuAdjusted((prev) =>
      prev?.menu === tabMenu && prev.left === clamped.left && prev.top === clamped.top
        ? prev
        : { menu: tabMenu, left: clamped.left, top: clamped.top },
    )
  }, [tabMenu, tabMenuGroupOpen, creatingTabGroup, sortedGroups.length])

  useEffect(() => {
    if (!creatingTabGroup) return
    const timer = window.setTimeout(() => {
      newTabGroupInputRef.current?.focus()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [creatingTabGroup])

  const submitCreateGroupAndMove = useCallback(async () => {
    if (!tabMenu || !onCreateGroupAndMoveRepo || creatingTabGroupPendingRef.current) return
    const trimmed = newTabGroupName.trim()
    if (!trimmed) return
    creatingTabGroupPendingRef.current = true
    try {
      const ok = await onCreateGroupAndMoveRepo(tabMenu.repo, trimmed)
      if (ok) {
        setTabMenu(null)
      } else {
        newTabGroupInputRef.current?.focus()
      }
    } finally {
      creatingTabGroupPendingRef.current = false
    }
  }, [newTabGroupName, onCreateGroupAndMoveRepo, tabMenu])

  useEffect(() => {
    if (!tabMenu) return
    const close = (restoreFocus: boolean) => {
      setTabMenu(null)
      setTabMenuGroupOpen(false)
      setCreatingTabGroup(false)
      setNewTabGroupName('')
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
        if (creatingTabGroupRef.current) {
          setCreatingTabGroup(false)
          setNewTabGroupName('')
          return
        }
        close(true)
        return
      }
      if (document.activeElement instanceof HTMLInputElement) return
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

  const renderTabBody = (repo: RepoRecord, active: boolean) => {
    const summary = summaries[repo.path]
    const hasError = Boolean(summary?.error)
    const count = summary?.changeCount ?? 0
    const platform = resolveEffectivePlatform(repo).primary
    return (
      <>
        {showPlatformIcons && (
          <PlatformIcon
            kind={platform}
            size={13}
            className={active ? 'text-[var(--text-primary)]' : 'text-[var(--text-tertiary)]'}
          />
        )}
        <span data-label={repo.name} className="mono-tab-label whitespace-nowrap">
          {repo.name}
        </span>
        {hasError ? (
          <span
            aria-label={t(getRepoUnavailableLabelKey(summary))}
            title={summary?.error ?? t(getRepoUnavailableLabelKey(summary))}
            className="h-[5px] w-[5px] shrink-0 rounded-[var(--radius-pill)] bg-[var(--danger)]"
          />
        ) : (
          count > 0 && (
            <span className="type-meta-mono inline-flex items-center gap-1 font-normal text-[var(--text-tertiary)]">
              <span
                aria-hidden="true"
                className="h-[5px] w-[5px] rounded-[var(--radius-pill)] bg-[var(--warning)]"
              />
              {count}
            </span>
          )
        )}
      </>
    )
  }

  const tabToneClass = (active: boolean) =>
    active
      ? 'bg-[var(--surface)] text-[var(--text-primary)]'
      : 'bg-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'

  const tabShellClass = (active: boolean) =>
    cn(
      'group relative flex h-[30px] shrink-0 items-center rounded-[var(--radius-sm)]',
      'transition-[color,background-color,box-shadow,opacity] duration-150',
      tabToneClass(active),
    )

  const tabButtonClass = (active: boolean, grabbing = false) =>
    cn(
      'no-drag focus-ring flex h-full items-center gap-1.5 rounded-[var(--radius-sm)] pl-2.5 pr-7',
      grabbing ? 'cursor-grabbing' : 'cursor-pointer',
      active ? 'type-compact-medium' : 'type-compact',
    )

  const overviewActive = activeRepoTabId === null
  const isDraggingAny = dragUi?.phase === 'dragging'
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
          style={{
            top: `${tabMenuAdjusted?.menu === tabMenu ? tabMenuAdjusted.top : tabMenu.top}px`,
            left: `${tabMenuAdjusted?.menu === tabMenu ? tabMenuAdjusted.left : tabMenu.left}px`,
          }}
          className="fixed z-[70] max-h-[calc(100vh-16px)] min-w-[216px] max-w-[min(268px,calc(100vw-16px))] overflow-y-auto overscroll-contain rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] p-1 shadow-[var(--shadow-elevated)] outline-none select-none"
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
          {(() => {
            const tabUnavailable =
              getRepoUnavailableReason(summaries[tabMenu.repo.path]) !== null
            return (
              <>
                {tabUnavailable && onRelocateRepo && (
                  <button
                    type="button"
                    role="menuitem"
                    className={MENU_ITEM_CLASS}
                    onClick={() => {
                      const target = tabMenu.repo
                      setTabMenu(null)
                      onRelocateRepo(target)
                    }}
                  >
                    <FolderSearch aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" strokeWidth={1.65} />
                    <span className="truncate">{t('shell.sidebar.relocateRepo')}</span>
                  </button>
                )}
                {onConfigurePlatform && (() => {
                  const effective = resolveEffectivePlatform(tabMenu.repo)
                  return (
                    <button
                      type="button"
                      role="menuitem"
                      className={`${MENU_ITEM_CLASS} justify-between`}
                      onClick={() => {
                        const target = tabMenu.repo
                        setTabMenu(null)
                        onConfigurePlatform(target)
                      }}
                    >
                      <span className="inline-flex min-w-0 items-center gap-2">
                        <PlatformIcon
                          kind={effective.primary}
                          size={14}
                          className="text-[var(--text-tertiary)]"
                        />
                        <span className="truncate">{t('platform.menuAction')}</span>
                      </span>
                      <span className="type-meta shrink-0 text-[var(--text-tertiary)]">
                        {t(PLATFORM_LABEL_KEYS[effective.primary])}
                      </span>
                    </button>
                  )
                })()}
                {onMoveRepoToGroup && (sortedGroups.length > 0 || onCreateGroupAndMoveRepo) && (() => {
                  const currentGroupName = tabMenu.repo.groupId
                    ? groupNameById.get(tabMenu.repo.groupId)
                    : undefined
                  const groupLabel = currentGroupName ?? t('tabs.groupScopeUngrouped')
                  return (
                    <>
                      <button
                        type="button"
                        role="menuitem"
                        aria-expanded={tabMenuGroupOpen}
                        className={`${MENU_ITEM_CLASS} justify-between`}
                        onClick={() => setTabMenuGroupOpen((prev) => !prev)}
                      >
                        <span className="inline-flex min-w-0 items-center gap-2">
                          <FolderInput
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">{t('tabs.moveToGroup')}</span>
                        </span>
                        <span className="inline-flex shrink-0 items-center gap-1 pl-2 text-[var(--text-tertiary)]">
                          <span className="type-meta max-w-[84px] truncate">{groupLabel}</span>
                          <ChevronDown
                            aria-hidden="true"
                            className={cn(
                              'h-3 w-3 transition-transform duration-150',
                              tabMenuGroupOpen && 'rotate-180',
                            )}
                            strokeWidth={1.75}
                          />
                        </span>
                      </button>
                      {tabMenuGroupOpen && (
                        <div className="my-0.5 space-y-0.5 pl-3 pr-0.5">
                          {sortedGroups.map((grp) => {
                            const isMember = tabMenu.repo.groupId === grp.id
                            return (
                              <button
                                key={grp.id}
                                type="button"
                                role="menuitem"
                                className="type-meta focus-ring flex h-7 w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-xs)] px-2 text-left text-[var(--text-primary)] transition-[background-color] duration-150 hover:bg-[var(--surface-hover)]"
                                onClick={() => {
                                  const target = tabMenu.repo
                                  setTabMenu(null)
                                  onMoveRepoToGroup(target, grp.id)
                                }}
                              >
                                <span className="truncate">{grp.name}</span>
                                {isMember && (
                                  <Check
                                    aria-hidden="true"
                                    className="h-3.5 w-3.5 shrink-0 text-[var(--text-primary)]"
                                    strokeWidth={1.8}
                                  />
                                )}
                              </button>
                            )
                          })}
                          {tabMenu.repo.groupId !== null && (
                            <button
                              type="button"
                              role="menuitem"
                              className="type-meta focus-ring flex h-7 w-full cursor-pointer items-center gap-2 rounded-[var(--radius-xs)] px-2 text-left text-[var(--text-secondary)] transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                              onClick={() => {
                                const target = tabMenu.repo
                                setTabMenu(null)
                                onMoveRepoToGroup(target, null)
                              }}
                            >
                              <span className="truncate">{t('shell.sidebar.removeFromGroup')}</span>
                            </button>
                          )}
                          {onCreateGroupAndMoveRepo && (
                            creatingTabGroup ? (
                              <div className="px-1 py-0.5">
                                <input
                                  ref={newTabGroupInputRef}
                                  type="text"
                                  value={newTabGroupName}
                                  onChange={(event) => setNewTabGroupName(event.target.value)}
                                  placeholder={t('tabs.newGroupPlaceholder')}
                                  aria-label={t('shell.sidebar.groupNameAria')}
                                  onKeyDown={(event) => {
                                    if (event.key === 'Enter') {
                                      event.preventDefault()
                                      event.stopPropagation()
                                      void submitCreateGroupAndMove()
                                    } else if (event.key === 'Escape') {
                                      event.preventDefault()
                                      event.stopPropagation()
                                      setCreatingTabGroup(false)
                                      setNewTabGroupName('')
                                    }
                                  }}
                                  className="type-meta focus-ring h-7 w-full rounded-[var(--radius-xs)] border border-[var(--border-hover)] bg-[var(--bg)] px-2 text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)] outline-none"
                                />
                              </div>
                            ) : (
                              <button
                                type="button"
                                role="menuitem"
                                className="type-meta focus-ring flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-[var(--radius-xs)] px-2 text-left text-[var(--text-secondary)] transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                                onClick={() => {
                                  setNewTabGroupName('')
                                  setCreatingTabGroup(true)
                                }}
                              >
                                <Plus aria-hidden="true" className="h-3 w-3 shrink-0" strokeWidth={1.75} />
                                <span className="truncate">{t('shell.sidebar.createGroupAndMove')}</span>
                              </button>
                            )
                          )}
                        </div>
                      )}
                    </>
                  )
                })()}
                {onOpenRepoGitConfig && (
                  <button
                    type="button"
                    role="menuitem"
                    disabled={tabUnavailable}
                    className={cn(MENU_ITEM_CLASS, 'disabled:cursor-not-allowed disabled:opacity-40')}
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
                  disabled={tabUnavailable}
                  className={cn(MENU_ITEM_CLASS, 'disabled:cursor-not-allowed disabled:opacity-40')}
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
                {tabUnavailable && onRemoveRepo && (
                  <>
                    <div className="my-1 border-t border-[var(--border-subtle)]" />
                    <button
                      type="button"
                      role="menuitem"
                      className="type-compact focus-ring flex h-8 w-full cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--danger)] transition-[background-color,color] duration-150 hover:bg-[var(--danger-soft)]"
                      onClick={() => {
                        const target = tabMenu.repo
                        setTabMenu(null)
                        onRemoveRepo(target)
                      }}
                    >
                      <Trash2 aria-hidden="true" className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
                      <span className="truncate">{t('repoMissing.removeAction')}</span>
                    </button>
                  </>
                )}
              </>
            )
          })()}
        </motion.div>
      )}
    </AnimatePresence>
  )

  const groupScopeTree = (
    <AnimatePresence>
      {groupScopeOpen && showGroupSwitcher && (
        <motion.div
          ref={groupScopePanelRef}
          role="menu"
          aria-label={t('tabs.groupScopeAria')}
          initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.98 }}
          animate={reducedMotion ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
          exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.98 }}
          transition={reducedMotion ? motionTransitions.reduced : motionTransitions.springSnappy}
          style={{
            top: groupScopePosition?.top ?? 0,
            left: groupScopePosition?.left ?? 0,
            maxHeight: groupScopePosition?.maxHeight,
            transformOrigin: groupScopePosition?.transformOrigin ?? '0% 0%',
            visibility: groupScopePosition ? 'visible' : 'hidden',
          }}
          onKeyDown={(event) => {
            handleMenuRovingKeyDown(event, groupScopePanelRef.current)
          }}
          className="fixed z-[65] w-[260px] overflow-y-auto overscroll-contain rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)] p-1.5 shadow-[var(--shadow-elevated)]"
        >
          <button
            type="button"
            role="menuitem"
            data-active={activeGroup === null ? 'true' : undefined}
            onClick={() => {
              setGroupScopeOpen(false)
              onSelectGroupScope?.(null)
            }}
            className={cn(
              'focus-ring flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-[var(--text-primary)] transition-[background-color] duration-150',
              activeGroup === null
                ? 'bg-[var(--selected)] type-compact-medium'
                : 'hover:bg-[var(--surface-hover)] type-compact',
            )}
          >
            <span className="inline-flex w-3.5 shrink-0 items-center justify-center" aria-hidden="true">
              {activeGroup === null && (
                <Check className="h-3.5 w-3.5 text-[var(--text-primary)]" strokeWidth={1.8} />
              )}
            </span>
            <span className="min-w-0 flex-1 truncate">{t('tabs.groupScopeAll')}</span>
            <span className="type-meta-mono shrink-0 text-[var(--text-tertiary)]">
              {totalOpenCount}
            </span>
          </button>

          <div className="my-1 border-t border-[var(--border-subtle)]" />

          {sortedGroups.map((group) => {
            const isSelected = activeGroup?.id === group.id
            const stats = groupMetrics.get(group.id) ?? {
              memberCount: 0,
              openCount: 0,
              changeCount: 0,
            }
            return (
              <button
                key={group.id}
                type="button"
                role="menuitem"
                data-active={isSelected ? 'true' : undefined}
                onClick={() => {
                  setGroupScopeOpen(false)
                  onSelectGroupScope?.(group.id)
                }}
                className={cn(
                  'focus-ring flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-[var(--text-primary)] transition-[background-color] duration-150',
                  isSelected
                    ? 'bg-[var(--selected)] type-compact-medium'
                    : 'hover:bg-[var(--surface-hover)] type-compact',
                )}
              >
                <span className="inline-flex w-3.5 shrink-0 items-center justify-center" aria-hidden="true">
                  {isSelected && (
                    <Check className="h-3.5 w-3.5 text-[var(--text-primary)]" strokeWidth={1.8} />
                  )}
                </span>
                <span className="min-w-0 flex-1 truncate">{group.name}</span>
                <span className="ml-auto flex shrink-0 items-center gap-2 pl-2">
                  {stats.changeCount > 0 && (
                    <span className="type-meta-mono inline-flex items-center gap-1 text-[var(--text-secondary)]">
                      <span
                        aria-hidden="true"
                        className="h-[5px] w-[5px] rounded-[var(--radius-pill)] bg-[var(--warning)]"
                      />
                      {stats.changeCount}
                    </span>
                  )}
                  <span className="type-meta-mono text-[var(--text-tertiary)]">
                    {stats.memberCount}
                  </span>
                </span>
              </button>
            )
          })}

          {activeGroup &&
            activeGroupStats &&
            ((closedCountInActiveGroup > 0 && onOpenGroupRemaining) ||
              (activeGroupStats.openCount > 0 && onCloseGroupTabs)) && (
              <>
                <div className="my-1 border-t border-[var(--border-subtle)]" />
                {closedCountInActiveGroup > 0 && onOpenGroupRemaining && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setGroupScopeOpen(false)
                      onOpenGroupRemaining(activeGroup.id)
                    }}
                    className={MENU_ITEM_CLASS}
                  >
                    <Plus
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                      strokeWidth={1.75}
                    />
                    <span className="truncate">
                      {activeGroupStats.openCount === 0
                        ? t('tabs.groupScopeOpenAll', { count: activeGroupStats.memberCount })
                        : t('tabs.groupScopeOpenRemaining', { count: closedCountInActiveGroup })}
                    </span>
                  </button>
                )}
                {activeGroupStats.openCount > 0 && onCloseGroupTabs && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setGroupScopeOpen(false)
                      onCloseGroupTabs(activeGroup.id)
                    }}
                    className={MENU_ITEM_CLASS}
                  >
                    <X
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                      strokeWidth={1.75}
                    />
                    <span className="truncate">{t('tabs.groupScopeCloseGroup')}</span>
                  </button>
                )}
              </>
            )}
        </motion.div>
      )}
    </AnimatePresence>
  )

  const allTabsTree = (
    <AnimatePresence>
      {allTabsOpen && (
        <motion.div
          ref={allTabsPanelRef}
          role="menu"
          aria-label={t('tabs.allOpen', { count: tabs.length })}
          initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.98 }}
          animate={reducedMotion ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
          exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.98 }}
          transition={reducedMotion ? motionTransitions.reduced : motionTransitions.springSnappy}
          style={{
            top: allTabsPosition?.top ?? 0,
            left: allTabsPosition?.left ?? 0,
            maxHeight: allTabsPosition?.maxHeight,
            transformOrigin: allTabsPosition?.transformOrigin ?? '100% 0%',
            visibility: allTabsPosition ? 'visible' : 'hidden',
          }}
          onKeyDown={(event) => {
            handleMenuRovingKeyDown(event, allTabsPanelRef.current)
          }}
          className="fixed z-[65] w-[280px] overflow-y-auto overscroll-contain rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)] p-1.5 shadow-[var(--shadow-elevated)]"
        >
          {tabs.map((repo) => {
            const isActive = repo.id === activeRepoTabId
            const summary = summaries[repo.path]
            const changeCount = summary?.changeCount ?? 0
            const ahead = summary?.ahead ?? 0
            const behind = summary?.behind ?? 0
            return (
              <div
                key={repo.id}
                className={cn(
                  'group relative flex items-center rounded-[var(--radius-sm)] transition-[background-color] duration-150',
                  isActive ? 'bg-[var(--selected)]' : 'hover:bg-[var(--surface-hover)]',
                )}
              >
                <button
                  type="button"
                  role="menuitem"
                  data-active={isActive ? 'true' : undefined}
                  title={repo.path}
                  onClick={() => {
                    setAllTabsOpen(false)
                    onSelectRepo(repo.id)
                    ensureTabVisible(repo.id)
                  }}
                  className={cn(
                    'focus-ring flex min-h-8 min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-[var(--radius-sm)] pl-2.5 pr-8 py-1.5 text-left text-[var(--text-primary)]',
                    isActive ? 'type-compact-medium' : 'type-compact',
                  )}
                >
                  {showPlatformIcons ? (
                    <PlatformIcon
                      kind={resolveEffectivePlatform(repo).primary}
                      size={14}
                      className={isActive ? 'text-[var(--text-primary)]' : 'text-[var(--text-tertiary)]'}
                    />
                  ) : (
                    <FolderGit2
                      aria-hidden="true"
                      className={cn(
                        'h-3.5 w-3.5 shrink-0',
                        isActive ? 'text-[var(--text-primary)]' : 'text-[var(--text-tertiary)]',
                      )}
                      strokeWidth={1.65}
                    />
                  )}
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{repo.name}</span>
                  {summary?.error ? (
                    <span className="type-meta ml-auto inline-flex shrink-0 items-center gap-1.5 pl-2 text-[var(--danger)]">
                      <span
                        aria-hidden="true"
                        className="h-1.5 w-1.5 rounded-[var(--radius-pill)] bg-[var(--danger)]"
                      />
                      {t(getRepoUnavailableLabelKey(summary))}
                    </span>
                  ) : (
                    (changeCount > 0 || ahead > 0 || behind > 0) && (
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
                    )
                  )}
                </button>
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label={t('tabs.close', { name: repo.name })}
                  onClick={(event) => {
                    event.stopPropagation()
                    onCloseRepo(repo.id)
                  }}
                  className="focus-ring absolute right-1.5 inline-flex h-[18px] w-[18px] items-center justify-center rounded-[var(--radius-2xs)] text-[var(--text-tertiary)] opacity-0 transition-[opacity,color,background-color] duration-150 hover:bg-[var(--selected-strong)] hover:text-[var(--text-primary)] group-hover:opacity-100 group-focus-within:opacity-100 cursor-pointer"
                >
                  <X className="h-3 w-3" strokeWidth={1.75} />
                </button>
              </div>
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
      className={cn(
        'relative flex h-[var(--tabbar-height)] shrink-0 items-center gap-0.5 border-b border-[var(--border)] bg-[var(--surface-raised)] pr-4',
        dragUi !== null && 'z-30',
      )}
      style={{ paddingLeft: desktopRuntime ? 'var(--traffic-light-safe-width)' : '12px' }}
    >
      <Tooltip
        content={appendShortcutHint(t('tabs.overviewTooltip'), shortcuts.format('openOverview'), locale)}
        side="bottom"
        disabled={isDraggingAny}
        className={cn('no-drag shrink-0', isDraggingAny && 'pointer-events-none')}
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
          <MonoGitAppIcon size={14} />
          <span data-label={t('tabs.overview')} className="mono-tab-label whitespace-nowrap">
            {t('tabs.overview')}
          </span>
        </button>
      </Tooltip>

      <span aria-hidden="true" className="mx-1.5 h-4 w-px shrink-0 bg-[var(--border)]" />

      {showGroupSwitcher && (
        <Tooltip
          content={
            activeGroup
              ? t('tabs.groupScopeActiveTooltip', { name: activeGroup.name })
              : t('tabs.groupScopeTooltip')
          }
          side="bottom"
          disabled={isDraggingAny || groupScopeOpen}
          className={cn('no-drag mr-1 shrink-0', isDraggingAny && 'pointer-events-none')}
        >
          <button
            ref={groupScopeTriggerRef}
            type="button"
            aria-haspopup="menu"
            aria-expanded={groupScopeOpen}
            aria-label={t('tabs.groupScopeAria')}
            onClick={() => setGroupScopeOpen((prev) => !prev)}
            className={cn(
              'no-drag focus-ring inline-flex h-[30px] shrink-0 cursor-pointer items-center gap-1.5 rounded-[var(--radius-sm)] px-2 transition-[color,background-color] duration-150',
              groupScopeOpen
                ? 'bg-[var(--surface)] text-[var(--text-primary)]'
                : activeGroup
                  ? 'type-compact-medium bg-[var(--selected)] text-[var(--text-primary)] hover:bg-[var(--selected-strong)]'
                  : 'type-compact bg-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
            )}
          >
            <Layers
              aria-hidden="true"
              className={cn(
                'h-[13px] w-[13px] shrink-0',
                activeGroup || groupScopeOpen
                  ? 'text-[var(--text-primary)]'
                  : 'text-[var(--text-tertiary)]',
              )}
              strokeWidth={1.7}
            />
            <span className="max-w-[132px] truncate whitespace-nowrap">
              {activeGroup ? activeGroup.name : t('tabs.groupScopeAll')}
            </span>
            <ChevronDown
              aria-hidden="true"
              className={cn(
                'h-3 w-3 shrink-0 text-[var(--text-tertiary)] transition-transform duration-150',
                groupScopeOpen && 'rotate-180',
              )}
              strokeWidth={1.75}
            />
          </button>
        </Tooltip>
      )}

      <div
        ref={listAreaRef}
        data-tauri-drag-region
        className="flex h-full min-w-0 flex-1 items-center gap-0.5"
      >
        <div
          ref={scrollRef}
          role="tablist"
          aria-label={t('tabs.ariaLabel')}
          data-fade-left={scrollState.canScrollLeft ? 'true' : undefined}
          data-fade-right={scrollState.canScrollRight ? 'true' : undefined}
          onScroll={handleTrackScroll}
          className={cn(
            'mono-tab-scroll flex h-full min-w-0 items-center',
            dragUi !== null && !scrollState.isOverflowing
              ? 'overflow-visible'
              : 'overflow-x-auto overflow-y-hidden',
          )}
        >
          <div ref={trackRef} className="flex h-full w-max shrink-0 items-center gap-0.5">
            {tabs.map((repo) => {
              const active = repo.id === activeRepoTabId
              const isDragged = dragUi?.id === repo.id
              const isLifted = isDragged && dragUi?.phase === 'dragging'

              const shellToneClass = isLifted
                ? 'z-20 bg-[var(--surface)] text-[var(--text-primary)] shadow-[var(--shadow-elevated)]'
                : isDragged
                  ? cn(
                      'z-20',
                      active
                        ? 'bg-[var(--surface)] text-[var(--text-primary)]'
                        : 'bg-transparent text-[var(--text-secondary)]',
                    )
                  : isDraggingAny
                    ? cn(
                        'pointer-events-none',
                        active
                          ? 'bg-[var(--surface)] text-[var(--text-primary)]'
                          : 'bg-transparent text-[var(--text-secondary)]',
                      )
                    : tabToneClass(active)

              return (
                <motion.div
                  key={repo.id}
                  ref={(node) => {
                    if (node) tabElMapRef.current.set(repo.id, node)
                    else tabElMapRef.current.delete(repo.id)
                  }}
                  data-tab-id={repo.id}
                  style={{ x: getTabMotionX(repo.id) }}
                  animate={
                    reducedMotion ? undefined : { y: isLifted ? -1 : 0, scale: isLifted ? 1.02 : 1 }
                  }
                  transition={
                    reducedMotion ? motionTransitions.reduced : motionTransitions.springSnappy
                  }
                  className={cn(
                    'group no-drag relative flex h-[30px] shrink-0 items-center rounded-[var(--radius-sm)] transition-[color,background-color,box-shadow,opacity] duration-150',
                    dragUi !== null && 'will-change-transform',
                    shellToneClass,
                  )}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={active}
                    tabIndex={active ? 0 : -1}
                    title={dragUi ? undefined : repo.path}
                    onPointerDown={(event: ReactPointerEvent<HTMLButtonElement>) => {
                      if (event.button !== 0) return
                      clearTrailingClickSuppression()
                      if (dragSessionRef.current?.phase === 'settling') {
                        flushSettlingNow()
                      }
                      if (latestRef.current.tabs.length <= 1) return
                      dragSessionRef.current = {
                        id: repo.id,
                        pointerId: event.pointerId,
                        captureEl: event.currentTarget,
                        pressX: event.clientX,
                        grabOriginX: event.clientX,
                        startScrollLeft: scrollRef.current?.scrollLeft ?? 0,
                        lastPointerX: event.clientX,
                        phase: 'pending',
                        slots: [],
                        visibleIds: [],
                        slotLefts: [],
                        fromIdx: -1,
                        currentIdx: -1,
                        minDelta: 0,
                        maxDelta: 0,
                        dragStepWidth: 0,
                        neighborTargets: new Map(),
                        samples: [],
                        prevUserSelect: '',
                        prevBodyCursor: '',
                        stylesApplied: false,
                        settleTimer: null,
                        settleToken: 0,
                        pendingCommitOpenIdx: null,
                        autoScrollRaf: null,
                        lastAutoScrollTs: null,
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
                      ensureTabVisible(repo.id)
                    }}
                    onFocus={(event) => {
                      if (dragSessionRef.current !== null) return
                      try {
                        if (!event.currentTarget.matches(':focus-visible')) return
                      } catch {
                        // 忽略不支持 :focus-visible 的环境
                      }
                      ensureTabVisible(repo.id)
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
                    className={tabButtonClass(active, isLifted)}
                  >
                    {renderTabBody(repo, active)}
                  </button>
                  <button
                    type="button"
                    tabIndex={-1}
                    aria-label={t('tabs.close', { name: repo.name })}
                    onClick={() => onCloseRepo(repo.id)}
                    className={cn(
                      'no-drag focus-ring absolute right-1.5 inline-flex h-[18px] w-[18px] items-center justify-center rounded-[var(--radius-2xs)] text-[var(--text-tertiary)] transition-[opacity,color,background-color] duration-150 hover:bg-[var(--selected-strong)] hover:text-[var(--text-primary)] cursor-pointer',
                      isDragged
                        ? 'pointer-events-none opacity-0'
                        : active
                          ? 'opacity-100'
                          : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100',
                    )}
                  >
                    <X className="h-3 w-3" strokeWidth={1.75} />
                  </button>
                </motion.div>
              )
            })}
          </div>
        </div>

        {scrollState.isOverflowing && (
          <Tooltip
            content={t('tabs.allOpen', { count: tabs.length })}
            side="bottom"
            disabled={isDraggingAny}
            className={cn('no-drag shrink-0', isDraggingAny && 'pointer-events-none')}
          >
            <button
              ref={allTabsTriggerRef}
              type="button"
              aria-haspopup="menu"
              aria-expanded={allTabsOpen}
              aria-label={t('tabs.allOpen', { count: tabs.length })}
              onClick={() => setAllTabsOpen((prev) => !prev)}
              className={cn(
                'no-drag focus-ring inline-flex h-[30px] shrink-0 items-center gap-1 rounded-[var(--radius-sm)] px-2 transition-[color,background-color] duration-150 cursor-pointer',
                allTabsOpen
                  ? 'bg-[var(--surface)] text-[var(--text-primary)]'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
              )}
            >
              <ChevronDown className="h-3.5 w-3.5" strokeWidth={1.65} />
              <span className="type-meta-mono">{tabs.length}</span>
            </button>
          </Tooltip>
        )}

        <Tooltip
          content={appendShortcutHint(t('tabs.newTab'), shortcuts.format('openOverview'), locale)}
          side="bottom"
          disabled={isDraggingAny}
          className={cn('no-drag shrink-0', isDraggingAny && 'pointer-events-none')}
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

      {updateBadge && (
        <Tooltip
          content={t('tabs.updatePillTooltip', {
            version: `v${updateBadge.version.replace(/^[vV]+/, '')}`,
          })}
          side="bottom"
          disabled={isDraggingAny}
          className={cn('no-drag shrink-0', isDraggingAny && 'pointer-events-none')}
        >
          <button
            type="button"
            onClick={updateBadge.onClick}
            className="no-drag focus-ring inline-flex h-[26px] shrink-0 cursor-pointer items-center gap-1 rounded-[var(--radius-pill)] border border-[var(--info-border)] bg-[var(--info-soft)] px-2.5 type-badge font-mono text-[var(--info)] transition-[background-color,opacity] duration-150 hover:opacity-90"
          >
            <ArrowUp aria-hidden="true" className="h-3 w-3 shrink-0" strokeWidth={2} />
            <span>v{updateBadge.version.replace(/^[vV]+/, '')}</span>
          </button>
        </Tooltip>
      )}

      <Tooltip
        content={appendShortcutHint(t('shell.settings.ariaLabel'), shortcuts.format('openSettings'), locale)}
        side="bottom"
        disabled={isDraggingAny}
        className={cn('no-drag shrink-0', isDraggingAny && 'pointer-events-none')}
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

      {typeof document !== 'undefined' && createPortal(tabMenuTree, document.body)}
      {typeof document !== 'undefined' && createPortal(groupScopeTree, document.body)}
      {typeof document !== 'undefined' && createPortal(allTabsTree, document.body)}
    </div>
  )
}
