/**
 * 顶部仓库标签栏纯函数内核：
 * - activeId 为 null 表示当前停留在「总览」标签；
 * - activeGroupId 为 null 表示显示全部已打开仓库，否则仅聚焦展示所属分组标签；
 * - 所有操作返回新状态，便于持久化到 app_kv 与单元测试。
 */
export interface RepoTabsState {
  openIds: string[]
  activeId: string | null
  activeGroupId: string | null
}

export interface RepoGroupMemberLike {
  id: string
  groupId: string | null
  pinnedAt: number | null
  sortOrder: number
  lastOpenedAt: number
  createdAt: number
}

export interface ReconcileRepoTabsOptions {
  validGroupIds?: readonly string[]
  repoGroupById?: ReadonlyMap<string, string | null>
}

export interface SwitchRepoTabGroupScopeOptions {
  recentRepoIds?: readonly string[]
  openAll?: boolean
}

export const REPO_TABS_KV_KEY = 'workspace.openTabs'
export const REPO_TABS_STORAGE_KEY = 'monogit.openTabs'

export const EMPTY_REPO_TABS: RepoTabsState = { openIds: [], activeId: null, activeGroupId: null }

function dedupe(ids: readonly string[]): string[] {
  return Array.from(new Set(ids))
}

export function readInitialRepoTabs(): RepoTabsState | null {
  try {
    if (typeof localStorage === 'undefined') return null
    return parseRepoTabsState(localStorage.getItem(REPO_TABS_STORAGE_KEY))
  } catch {
    return null
  }
}

export function writeLocalRepoTabs(state: RepoTabsState): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(REPO_TABS_STORAGE_KEY, serializeRepoTabsState(state))
    }
  } catch {
    // 忽略无存储环境或配额错误
  }
}

export function parseRepoTabsState(raw: string | null | undefined): RepoTabsState | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<RepoTabsState>
    if (!Array.isArray(parsed.openIds)) return null
    const openIds = dedupe(parsed.openIds.filter((id): id is string => typeof id === 'string'))
    const activeId = typeof parsed.activeId === 'string' ? parsed.activeId : null
    const activeGroupId =
      typeof parsed.activeGroupId === 'string' && parsed.activeGroupId.trim() !== ''
        ? parsed.activeGroupId
        : null
    return { openIds, activeId, activeGroupId }
  } catch {
    return null
  }
}

export function serializeRepoTabsState(state: RepoTabsState): string {
  return JSON.stringify({
    openIds: state.openIds,
    activeId: state.activeId,
    activeGroupId: state.activeGroupId,
  })
}

/** 获取指定分组下的全部成员仓库 ID（含已置顶但仍归属该组的成员），保持总览台顺序。 */
export function getGroupMemberRepoIds(
  repos: readonly RepoGroupMemberLike[],
  groupId: string,
): string[] {
  return repos
    .filter((repo) => repo.groupId === groupId)
    .sort((a, b) => {
      const aPinned = a.pinnedAt !== null
      const bPinned = b.pinnedAt !== null
      if (aPinned !== bPinned) return aPinned ? -1 : 1
      if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder
      if (a.pinnedAt !== null && b.pinnedAt !== null && a.pinnedAt !== b.pinnedAt) {
        return b.pinnedAt - a.pinnedAt
      }
      if (a.lastOpenedAt !== b.lastOpenedAt) return b.lastOpenedAt - a.lastOpenedAt
      if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt
      return a.id.localeCompare(b.id)
    })
    .map((repo) => repo.id)
}

/** 按当前标签分组作用域过滤顶部展示的已打开仓库 ID 列表。 */
export function resolveScopedOpenIds(
  openIds: readonly string[],
  repos: readonly Pick<RepoGroupMemberLike, 'id' | 'groupId'>[],
  activeGroupId: string | null,
): string[] {
  if (activeGroupId === null) return openIds as string[]
  const groupById = new Map(repos.map((repo) => [repo.id, repo.groupId]))
  return openIds.filter((id) => groupById.get(id) === activeGroupId)
}

/** 用当前仓库与分组列表校正标签：剔除已移除仓库与失效分组；首次启动（无存档）时打开 fallbackId。 */
export function reconcileRepoTabs(
  state: RepoTabsState | null,
  repoIds: readonly string[],
  fallbackId: string | null,
  options?: ReconcileRepoTabsOptions,
): RepoTabsState {
  if (!state) {
    return fallbackId && repoIds.includes(fallbackId)
      ? { openIds: [fallbackId], activeId: fallbackId, activeGroupId: null }
      : EMPTY_REPO_TABS
  }
  const known = new Set(repoIds)
  const openIds = dedupe(state.openIds.filter((id) => known.has(id)))
  let activeGroupId = state.activeGroupId
  if (activeGroupId !== null && options?.validGroupIds) {
    const validGroups = new Set(options.validGroupIds)
    if (!validGroups.has(activeGroupId)) {
      activeGroupId = null
    }
  }

  let activeId =
    state.activeId !== null && openIds.includes(state.activeId) ? state.activeId : null

  if (activeGroupId !== null && activeId !== null && options?.repoGroupById) {
    if (options.repoGroupById.get(activeId) !== activeGroupId) {
      activeId =
        openIds.find((id) => options.repoGroupById!.get(id) === activeGroupId) ?? null
    }
  }

  if (
    openIds.length === state.openIds.length &&
    activeId === state.activeId &&
    activeGroupId === state.activeGroupId &&
    openIds.every((id, idx) => id === state.openIds[idx])
  ) {
    return state
  }
  return { openIds, activeId, activeGroupId }
}

export function openRepoTab(
  state: RepoTabsState,
  id: string,
  repoGroupId?: string | null,
): RepoTabsState {
  const nextActiveGroupId =
    state.activeGroupId !== null &&
    repoGroupId !== undefined &&
    repoGroupId !== state.activeGroupId
      ? null
      : state.activeGroupId
  if (state.openIds.includes(id)) {
    if (state.activeId === id && state.activeGroupId === nextActiveGroupId) return state
    return { ...state, activeId: id, activeGroupId: nextActiveGroupId }
  }
  return { openIds: [...state.openIds, id], activeId: id, activeGroupId: nextActiveGroupId }
}

export function activateOverviewTab(state: RepoTabsState): RepoTabsState {
  return state.activeId === null ? state : { ...state, activeId: null }
}

function pickTargetActiveId(
  currentActiveId: string | null,
  candidateIds: readonly string[],
  recentRepoIds?: readonly string[],
): string | null {
  if (candidateIds.length === 0) return null
  const candidateSet = new Set(candidateIds)
  if (currentActiveId !== null && candidateSet.has(currentActiveId)) {
    return currentActiveId
  }
  if (recentRepoIds) {
    for (const id of recentRepoIds) {
      if (candidateSet.has(id)) return id
    }
  }
  return candidateIds[0]
}

/**
 * 切换标签栏分组作用域：
 * - targetGroupId 为 null 时恢复显示全部已打开标签；
 * - 切往具体分组时：若 openAll 为 true 则补开该组全部成员；否则复用组内已有已开标签（零打开时自动打开整组）。
 */
export function switchRepoTabGroupScope(
  state: RepoTabsState,
  targetGroupId: string | null,
  groupRepoIds: readonly string[],
  options?: SwitchRepoTabGroupScopeOptions,
): RepoTabsState {
  if (targetGroupId === null) {
    return state.activeGroupId === null ? state : { ...state, activeGroupId: null }
  }

  if (options?.openAll) {
    const nextOpenIds = dedupe([...state.openIds, ...groupRepoIds])
    const nextActiveId = pickTargetActiveId(state.activeId, groupRepoIds, options.recentRepoIds)
    if (
      state.activeGroupId === targetGroupId &&
      state.activeId === nextActiveId &&
      nextOpenIds.length === state.openIds.length &&
      nextOpenIds.every((id, idx) => id === state.openIds[idx])
    ) {
      return state
    }
    return { openIds: nextOpenIds, activeId: nextActiveId, activeGroupId: targetGroupId }
  }

  const groupSet = new Set(groupRepoIds)
  const existingOpen = state.openIds.filter((id) => groupSet.has(id))
  if (existingOpen.length > 0) {
    const nextActiveId = pickTargetActiveId(state.activeId, existingOpen, options?.recentRepoIds)
    if (state.activeGroupId === targetGroupId && state.activeId === nextActiveId) {
      return state
    }
    return { ...state, activeId: nextActiveId, activeGroupId: targetGroupId }
  }

  if (groupRepoIds.length > 0) {
    const nextOpenIds = dedupe([...state.openIds, ...groupRepoIds])
    const nextActiveId = pickTargetActiveId(state.activeId, groupRepoIds, options?.recentRepoIds)
    return { openIds: nextOpenIds, activeId: nextActiveId, activeGroupId: targetGroupId }
  }

  if (state.activeGroupId === targetGroupId && state.activeId === null) {
    return state
  }
  return { ...state, activeId: null, activeGroupId: targetGroupId }
}

/** 关闭标签：关闭当前标签时优先激活同作用域右侧相邻标签，其次左侧，均无则回到总览。 */
export function closeRepoTab(
  state: RepoTabsState,
  id: string,
  visibleIds?: readonly string[],
): RepoTabsState {
  if (!state.openIds.includes(id)) return state
  const openIds = state.openIds.filter((item) => item !== id)
  if (state.activeId !== id) {
    return { ...state, openIds }
  }
  const scope = visibleIds ?? state.openIds
  const scopeIdx = scope.indexOf(id)
  let nextActiveId: string | null = null
  if (scopeIdx !== -1) {
    const remainingScope = scope.filter((item) => item !== id)
    nextActiveId = remainingScope[scopeIdx] ?? remainingScope[scopeIdx - 1] ?? null
  } else {
    const openIdx = state.openIds.indexOf(id)
    nextActiveId = openIds[openIdx] ?? openIds[openIdx - 1] ?? null
  }
  return { ...state, openIds, activeId: nextActiveId }
}

/** 关闭其他标签：传入 visibleIds 时仅关闭同作用域内的其他标签，不误伤后台分组。 */
export function closeOtherRepoTabs(
  state: RepoTabsState,
  id: string,
  visibleIds?: readonly string[],
): RepoTabsState {
  if (!state.openIds.includes(id)) return state
  if (!visibleIds) {
    return { ...state, openIds: [id], activeId: id }
  }
  const visibleSet = new Set(visibleIds)
  const openIds = state.openIds.filter((item) => item === id || !visibleSet.has(item))
  return { ...state, openIds, activeId: id }
}

/** 关闭指定分组的所有已打开标签并切回「全部」作用域。 */
export function closeRepoGroupTabs(
  state: RepoTabsState,
  groupRepoIds: readonly string[],
): RepoTabsState {
  const groupSet = new Set(groupRepoIds)
  const openIds = state.openIds.filter((id) => !groupSet.has(id))
  const activeId = state.activeId !== null && groupSet.has(state.activeId) ? null : state.activeId
  if (
    openIds.length === state.openIds.length &&
    activeId === state.activeId &&
    state.activeGroupId === null
  ) {
    return state
  }
  return { openIds, activeId, activeGroupId: null }
}

export function moveRepoTab(state: RepoTabsState, id: string, targetIndex: number): RepoTabsState {
  const from = state.openIds.indexOf(id)
  if (from === -1) return state
  const to = Math.max(0, Math.min(targetIndex, state.openIds.length - 1))
  if (from === to) return state
  const openIds = [...state.openIds]
  openIds.splice(from, 1)
  openIds.splice(to, 0, id)
  return { ...state, openIds }
}

/** 在当前作用域可见顺序内拖拽调整顺序，同时保持其他分组标签的相对顺序不被打乱。 */
export function moveRepoTabWithinScope(
  state: RepoTabsState,
  id: string,
  targetVisibleIndex: number,
  visibleIds?: readonly string[],
): RepoTabsState {
  if (!visibleIds || visibleIds.length === state.openIds.length) {
    return moveRepoTab(state, id, targetVisibleIndex)
  }
  const fromVisible = visibleIds.indexOf(id)
  if (fromVisible === -1 || visibleIds.length <= 1) return state
  const clampedVisible = Math.max(0, Math.min(targetVisibleIndex, visibleIds.length - 1))
  if (fromVisible === clampedVisible) return state
  const anchorId = visibleIds[clampedVisible]
  const targetOpenIdx = state.openIds.indexOf(anchorId)
  if (targetOpenIdx === -1) return state
  return moveRepoTab(state, id, targetOpenIdx)
}

/** 按「总览 → 当前作用域标签 1 → … → 标签 N」循环切换。 */
export function cycleRepoTab(
  state: RepoTabsState,
  delta: 1 | -1,
  visibleIds?: readonly string[],
): RepoTabsState {
  const sequence: (string | null)[] = [null, ...(visibleIds ?? state.openIds)]
  if (sequence.length <= 1) return state
  const current = Math.max(0, sequence.indexOf(state.activeId))
  const next = sequence[(current + delta + sequence.length) % sequence.length]
  return next === state.activeId ? state : { ...state, activeId: next }
}

export const TAB_SCROLL_EDGE_EPSILON = 1
export const TAB_SCROLL_EDGE_PADDING = 28

export interface TabScrollState {
  isOverflowing: boolean
  canScrollLeft: boolean
  canScrollRight: boolean
}

export const EMPTY_TAB_SCROLL_STATE: TabScrollState = {
  isOverflowing: false,
  canScrollLeft: false,
  canScrollRight: false,
}

/**
 * 计算标签滚动容器的溢出及左右可滚状态。
 */
export function computeTabScrollState(
  scrollLeft: number,
  clientWidth: number,
  scrollWidth: number,
  epsilon = TAB_SCROLL_EDGE_EPSILON,
): TabScrollState {
  const safeClient = Number.isFinite(clientWidth) ? Math.max(0, clientWidth) : 0
  const safeScrollWidth = Number.isFinite(scrollWidth) ? Math.max(0, scrollWidth) : 0
  const maxScroll = Math.max(0, safeScrollWidth - safeClient)
  const safeEps = Number.isFinite(epsilon) ? Math.max(0, epsilon) : TAB_SCROLL_EDGE_EPSILON
  const isOverflowing = maxScroll > safeEps
  if (!isOverflowing) return EMPTY_TAB_SCROLL_STATE

  const safeLeft = Number.isFinite(scrollLeft)
    ? Math.max(0, Math.min(scrollLeft, maxScroll))
    : 0
  return {
    isOverflowing: true,
    canScrollLeft: safeLeft > safeEps,
    canScrollRight: safeLeft < maxScroll - safeEps,
  }
}

export interface TabWheelInput {
  deltaX: number
  deltaY: number
  deltaMode?: number
  ctrlKey?: boolean
}

/**
 * 将鼠标纵滚转换为水平滚动增量；触控板原生横向滑动与捏合缩放返回 null 不拦截。
 */
export function resolveTabWheelDelta(input: TabWheelInput, clientWidth: number): number | null {
  if (input.ctrlKey) return null
  const dy = Number.isFinite(input.deltaY) ? input.deltaY : 0
  const dx = Number.isFinite(input.deltaX) ? input.deltaX : 0
  if (dy === 0 || Math.abs(dx) >= Math.abs(dy)) return null

  const mode = input.deltaMode ?? 0
  if (mode === 1) return dy * 28
  if (mode === 2) {
    const safeWidth = Number.isFinite(clientWidth) ? Math.max(0, clientWidth) : 0
    return dy * Math.max(120, safeWidth * 0.8)
  }
  return dy
}

/**
 * 计算让目标标签完整落入安全可见区（避开边缘渐隐区）所需的 scrollLeft；已在可见区时返回 null。
 */
export function computeScrollTargetForTab(
  tabLeft: number,
  tabWidth: number,
  scrollLeft: number,
  clientWidth: number,
  scrollWidth: number,
  edgePadding = TAB_SCROLL_EDGE_PADDING,
): number | null {
  const safeClient = Number.isFinite(clientWidth) ? Math.max(0, clientWidth) : 0
  const safeScrollWidth = Number.isFinite(scrollWidth) ? Math.max(0, scrollWidth) : 0
  const maxScroll = Math.max(0, safeScrollWidth - safeClient)
  if (maxScroll <= TAB_SCROLL_EDGE_EPSILON) return null

  const safeScrollLeft = Number.isFinite(scrollLeft)
    ? Math.max(0, Math.min(scrollLeft, maxScroll))
    : 0
  const safeTabLeft = Number.isFinite(tabLeft) ? tabLeft : 0
  const safeTabWidth = Number.isFinite(tabWidth) ? Math.max(0, tabWidth) : 0

  let target: number | null = null

  if (safeTabWidth >= safeClient) {
    target = Math.max(0, Math.min(safeTabLeft, maxScroll))
  } else {
    const rawPad = Number.isFinite(edgePadding) ? Math.max(0, edgePadding) : TAB_SCROLL_EDGE_PADDING
    const pad = Math.min(rawPad, Math.max(0, (safeClient - safeTabWidth) / 2))
    const leftLimit = safeScrollLeft > TAB_SCROLL_EDGE_EPSILON ? safeScrollLeft + pad : safeScrollLeft
    const rightLimit =
      safeScrollLeft < maxScroll - TAB_SCROLL_EDGE_EPSILON
        ? safeScrollLeft + safeClient - pad
        : safeScrollLeft + safeClient

    if (safeTabLeft < leftLimit) {
      target = Math.max(0, safeTabLeft - pad)
      if (target <= TAB_SCROLL_EDGE_EPSILON) target = 0
    } else if (safeTabLeft + safeTabWidth > rightLimit) {
      target = Math.min(maxScroll, safeTabLeft + safeTabWidth - safeClient + pad)
      if (maxScroll - target <= TAB_SCROLL_EDGE_EPSILON) target = maxScroll
    }
  }

  if (target === null || Math.abs(target - safeScrollLeft) <= TAB_SCROLL_EDGE_EPSILON) {
    return null
  }
  return target
}
