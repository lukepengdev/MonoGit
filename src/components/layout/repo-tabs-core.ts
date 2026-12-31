/**
 * 顶部仓库标签栏纯函数内核：
 * - activeId 为 null 表示当前停留在「总览」标签；
 * - 所有操作返回新状态，便于持久化到 app_kv 与单元测试。
 */
export interface RepoTabsState {
  openIds: string[]
  activeId: string | null
}

export const REPO_TABS_KV_KEY = 'workspace.openTabs'
export const REPO_TABS_STORAGE_KEY = 'monogit.openTabs'

export const EMPTY_REPO_TABS: RepoTabsState = { openIds: [], activeId: null }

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
    return { openIds, activeId }
  } catch {
    return null
  }
}

export function serializeRepoTabsState(state: RepoTabsState): string {
  return JSON.stringify({ openIds: state.openIds, activeId: state.activeId })
}

/** 用当前仓库列表校正标签：剔除已移除仓库；首次启动（无存档）时打开 fallbackId。 */
export function reconcileRepoTabs(
  state: RepoTabsState | null,
  repoIds: readonly string[],
  fallbackId: string | null,
): RepoTabsState {
  if (!state) {
    return fallbackId && repoIds.includes(fallbackId)
      ? { openIds: [fallbackId], activeId: fallbackId }
      : EMPTY_REPO_TABS
  }
  const known = new Set(repoIds)
  const openIds = dedupe(state.openIds.filter((id) => known.has(id)))
  const activeId =
    state.activeId !== null && openIds.includes(state.activeId) ? state.activeId : null
  if (
    openIds.length === state.openIds.length &&
    activeId === state.activeId &&
    openIds.every((id, idx) => id === state.openIds[idx])
  ) {
    return state
  }
  return { openIds, activeId }
}

export function openRepoTab(state: RepoTabsState, id: string): RepoTabsState {
  if (state.openIds.includes(id)) {
    return state.activeId === id ? state : { ...state, activeId: id }
  }
  return { openIds: [...state.openIds, id], activeId: id }
}

export function activateOverviewTab(state: RepoTabsState): RepoTabsState {
  return state.activeId === null ? state : { ...state, activeId: null }
}

/** 关闭标签：关闭当前标签时优先激活右侧相邻标签，其次左侧，均无则回到总览。 */
export function closeRepoTab(state: RepoTabsState, id: string): RepoTabsState {
  const idx = state.openIds.indexOf(id)
  if (idx === -1) return state
  const openIds = state.openIds.filter((item) => item !== id)
  if (state.activeId !== id) {
    return { openIds, activeId: state.activeId }
  }
  return { openIds, activeId: openIds[idx] ?? openIds[idx - 1] ?? null }
}

export function closeOtherRepoTabs(state: RepoTabsState, id: string): RepoTabsState {
  if (!state.openIds.includes(id)) return state
  return { openIds: [id], activeId: id }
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

/** 按「总览 → 标签 1 → … → 标签 N」循环切换。 */
export function cycleRepoTab(state: RepoTabsState, delta: 1 | -1): RepoTabsState {
  const sequence: (string | null)[] = [null, ...state.openIds]
  if (sequence.length <= 1) return state
  const current = Math.max(0, sequence.indexOf(state.activeId))
  const next = sequence[(current + delta + sequence.length) % sequence.length]
  return { ...state, activeId: next }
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
