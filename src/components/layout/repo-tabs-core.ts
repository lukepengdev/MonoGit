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

export interface TabOverflowResult {
  visible: number[]
  hidden: number[]
}

/**
 * 计算标签溢出：优先按顺序放入可见区，放不下的收进溢出菜单；
 * 当前标签被挤出时从可见区尾部让位，保证当前标签始终可见。
 */
export function computeTabOverflow(
  widths: readonly number[],
  available: number,
  activeIndex: number,
  overflowTriggerWidth: number,
): TabOverflowResult {
  const all = widths.map((_, idx) => idx)
  const total = widths.reduce((sum, w) => sum + w, 0)
  if (total <= available) {
    return { visible: all, hidden: [] }
  }

  const budget = Math.max(0, available - overflowTriggerWidth)
  const visible: number[] = []
  let used = 0
  for (const idx of all) {
    if (used + widths[idx] > budget) break
    visible.push(idx)
    used += widths[idx]
  }

  if (activeIndex >= 0 && activeIndex < widths.length && !visible.includes(activeIndex)) {
    while (visible.length > 0 && used + widths[activeIndex] > budget) {
      used -= widths[visible.pop()!]
    }
    visible.push(activeIndex)
  }

  const visibleSet = new Set(visible)
  return {
    visible,
    hidden: all.filter((idx) => !visibleSet.has(idx)),
  }
}
