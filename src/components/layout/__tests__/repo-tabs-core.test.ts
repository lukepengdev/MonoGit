import { afterEach, describe, expect, it } from 'vitest'
import {
  EMPTY_REPO_TABS,
  EMPTY_TAB_SCROLL_STATE,
  REPO_TABS_STORAGE_KEY,
  TAB_SCROLL_EDGE_PADDING,
  activateOverviewTab,
  closeOtherRepoTabs,
  closeRepoGroupTabs,
  closeRepoTab,
  computeScrollTargetForTab,
  computeTabScrollState,
  cycleRepoTab,
  getGroupMemberRepoIds,
  moveRepoTab,
  moveRepoTabWithinScope,
  openRepoTab,
  parseRepoTabsState,
  readInitialRepoTabs,
  reconcileRepoTabs,
  resolveScopedOpenIds,
  resolveTabWheelDelta,
  serializeRepoTabsState,
  switchRepoTabGroupScope,
  writeLocalRepoTabs,
  type RepoGroupMemberLike,
  type RepoTabsState,
} from '../repo-tabs-core'

const tabs = (
  openIds: string[],
  activeId: string | null,
  activeGroupId: string | null = null,
): RepoTabsState => ({ openIds, activeId, activeGroupId })

const makeMember = (
  id: string,
  groupId: string | null,
  overrides: Partial<RepoGroupMemberLike> = {},
): RepoGroupMemberLike => ({
  id,
  groupId,
  pinnedAt: null,
  sortOrder: 0,
  lastOpenedAt: 0,
  createdAt: 0,
  ...overrides,
})

describe('repo-tabs-core persistence', () => {
  it('round-trips, stays backward-compatible without activeGroupId, and rejects malformed payloads', () => {
    const state = tabs(['a', 'b'], 'b', 'group-1')
    expect(parseRepoTabsState(serializeRepoTabsState(state))).toEqual(state)
    expect(parseRepoTabsState('{"openIds":["a","b"],"activeId":"b"}')).toEqual(
      tabs(['a', 'b'], 'b', null),
    )
    expect(parseRepoTabsState('{"openIds":["a","a",3],"activeId":7,"activeGroupId":"   "}')).toEqual(
      tabs(['a'], null, null),
    )
    expect(parseRepoTabsState('not json')).toBeNull()
    expect(parseRepoTabsState('{"openIds":"a"}')).toBeNull()
    expect(parseRepoTabsState(null)).toBeNull()
  })

  it('reconciles against current repos and groups and resets dangling scoped activeId', () => {
    expect(reconcileRepoTabs(null, ['a', 'b'], 'b')).toEqual(tabs(['b'], 'b'))
    expect(reconcileRepoTabs(null, ['a'], null)).toEqual(EMPTY_REPO_TABS)
    expect(reconcileRepoTabs(tabs(['a', 'x', 'b'], 'x'), ['a', 'b'], 'a')).toEqual(tabs(['a', 'b'], null))
    const unchanged = tabs(['a'], null)
    expect(reconcileRepoTabs(unchanged, ['a'], 'a')).toBe(unchanged)

    const repoGroupById = new Map<string, string | null>([
      ['a', 'g1'],
      ['b', 'g2'],
      ['c', 'g1'],
    ])
    // 删除当前激活分组时回落到「全部」
    expect(
      reconcileRepoTabs(tabs(['a', 'b'], 'a', 'deleted-group'), ['a', 'b'], null, {
        validGroupIds: ['g1', 'g2'],
        repoGroupById,
      }),
    ).toEqual(tabs(['a', 'b'], 'a', null))
    // 激活仓库移出当前组时切到组内第一个已打开标签
    expect(
      reconcileRepoTabs(tabs(['b', 'c'], 'b', 'g1'), ['a', 'b', 'c'], null, {
        validGroupIds: ['g1', 'g2'],
        repoGroupById,
      }),
    ).toEqual(tabs(['b', 'c'], 'c', 'g1'))
    // 组内无任何已打开标签时 activeId 回落到 null
    expect(
      reconcileRepoTabs(tabs(['b'], 'b', 'g1'), ['a', 'b'], null, {
        validGroupIds: ['g1', 'g2'],
        repoGroupById,
      }),
    ).toEqual(tabs(['b'], null, 'g1'))
  })
})

describe('repo-tabs-core localStorage helpers', () => {
  const prevStorage = Reflect.get(globalThis, 'localStorage')

  afterEach(() => {
    if (prevStorage === undefined) {
      Reflect.deleteProperty(globalThis, 'localStorage')
    } else {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: prevStorage,
      })
    }
  })

  it('reads and writes local tab snapshot safely', () => {
    const store = new Map<string, string>()
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
      },
    })

    expect(readInitialRepoTabs()).toBeNull()
    const state = tabs(['repo-1', 'repo-2'], 'repo-2')
    writeLocalRepoTabs(state)
    expect(store.get(REPO_TABS_STORAGE_KEY)).toBe(serializeRepoTabsState(state))
    expect(readInitialRepoTabs()).toEqual(state)
  })
})

describe('repo-tabs-core operations', () => {
  it('opens, activates and closes tabs with neighbour fallback', () => {
    let state = openRepoTab(EMPTY_REPO_TABS, 'a')
    state = openRepoTab(state, 'b')
    state = openRepoTab(state, 'c')
    expect(state).toEqual(tabs(['a', 'b', 'c'], 'c'))
    expect(openRepoTab(state, 'a')).toEqual(tabs(['a', 'b', 'c'], 'a'))

    expect(closeRepoTab(tabs(['a', 'b', 'c'], 'b'), 'b')).toEqual(tabs(['a', 'c'], 'c'))
    expect(closeRepoTab(tabs(['a', 'b', 'c'], 'c'), 'c')).toEqual(tabs(['a', 'b'], 'b'))
    expect(closeRepoTab(tabs(['a', 'b'], 'a'), 'b')).toEqual(tabs(['a'], 'a'))
    expect(closeRepoTab(tabs(['a'], 'a'), 'a')).toEqual(tabs([], null))
    expect(closeOtherRepoTabs(tabs(['a', 'b', 'c'], 'a'), 'b')).toEqual(tabs(['b'], 'b'))
    expect(activateOverviewTab(tabs(['a'], 'a'))).toEqual(tabs(['a'], null))
  })

  it('moves tabs and cycles through overview first', () => {
    expect(moveRepoTab(tabs(['a', 'b', 'c'], 'a'), 'a', 2).openIds).toEqual(['b', 'c', 'a'])
    expect(moveRepoTab(tabs(['a', 'b', 'c'], 'a'), 'c', -5).openIds).toEqual(['c', 'a', 'b'])

    const state = tabs(['a', 'b'], null)
    expect(cycleRepoTab(state, 1).activeId).toBe('a')
    expect(cycleRepoTab(tabs(['a', 'b'], 'b'), 1).activeId).toBeNull()
    expect(cycleRepoTab(state, -1).activeId).toBe('b')
    expect(cycleRepoTab(EMPTY_REPO_TABS, 1)).toBe(EMPTY_REPO_TABS)
  })
})

describe('repo-tabs-core group scoping', () => {
  const repos: RepoGroupMemberLike[] = [
    makeMember('a1', 'gA', { sortOrder: 1 }),
    makeMember('a2', 'gA', { sortOrder: 0, pinnedAt: 100 }),
    makeMember('a3', 'gA', { sortOrder: 2 }),
    makeMember('b1', 'gB', { sortOrder: 0 }),
    makeMember('b2', 'gB', { sortOrder: 1 }),
    makeMember('u1', null, { sortOrder: 0 }),
  ]

  it('collects group members including pinned items and resolves scoped open ids', () => {
    expect(getGroupMemberRepoIds(repos, 'gA')).toEqual(['a2', 'a1', 'a3'])
    expect(getGroupMemberRepoIds(repos, 'missing')).toEqual([])

    const open = ['a1', 'b1', 'a3', 'u1', 'b2']
    expect(resolveScopedOpenIds(open, repos, null)).toEqual(open)
    expect(resolveScopedOpenIds(open, repos, 'gA')).toEqual(['a1', 'a3'])
    expect(resolveScopedOpenIds(open, repos, 'gB')).toEqual(['b1', 'b2'])
  })

  it('preserves scope for in-group openRepoTab and resets to All for cross-group opens', () => {
    const scoped = tabs(['a1', 'b1'], 'a1', 'gA')
    expect(openRepoTab(scoped, 'a2', 'gA')).toEqual(tabs(['a1', 'b1', 'a2'], 'a2', 'gA'))
    expect(openRepoTab(scoped, 'b1', 'gB')).toEqual(tabs(['a1', 'b1'], 'b1', null))
    expect(openRepoTab(scoped, 'u1', null)).toEqual(tabs(['a1', 'b1', 'u1'], 'u1', null))
  })

  it('switches group scopes cleanly across existing, closed, openAll, empty, and All states', () => {
    // 组内已有已打开标签时：不强行重开用户已关闭的 a2，优先恢复最近访问项
    const withExisting = tabs(['a1', 'b1', 'a3'], 'b1', null)
    expect(
      switchRepoTabGroupScope(withExisting, 'gA', ['a2', 'a1', 'a3'], {
        recentRepoIds: ['a3', 'a1'],
      }),
    ).toEqual(tabs(['a1', 'b1', 'a3'], 'a3', 'gA'))

    // 组内尚无已打开标签时：自动打开整组并优先激活最近项或首项
    expect(
      switchRepoTabGroupScope(tabs(['b1'], 'b1', 'gB'), 'gA', ['a2', 'a1', 'a3'], {
        recentRepoIds: ['a1'],
      }),
    ).toEqual(tabs(['b1', 'a2', 'a1', 'a3'], 'a1', 'gA'))

    // openAll 为 true 时：补开组内剩余仓库，且尽量保留已在组内的当前标签
    expect(
      switchRepoTabGroupScope(tabs(['a1', 'b1'], 'a1', 'gA'), 'gA', ['a2', 'a1', 'a3'], {
        openAll: true,
      }),
    ).toEqual(tabs(['a1', 'b1', 'a2', 'a3'], 'a1', 'gA'))

    // 空分组：切入空作用域并回到总览，保留已有 openIds
    expect(switchRepoTabGroupScope(tabs(['b1'], 'b1', null), 'empty', [])).toEqual(
      tabs(['b1'], null, 'empty'),
    )

    // 切回「全部」：保留 openIds 与 activeId
    expect(switchRepoTabGroupScope(tabs(['a1', 'b1'], 'a1', 'gA'), null, [])).toEqual(
      tabs(['a1', 'b1'], 'a1', null),
    )
  })

  it('keeps close, closeOthers, closeGroup, move, and cycle isolated to visible scope', () => {
    const interleaved = tabs(['a1', 'b1', 'a3', 'b2', 'a2'], 'a1', 'gA')
    const visibleA = ['a1', 'a3', 'a2']

    // 同作用域关闭：右侧相邻激活 a3 而非后台 b1
    expect(closeRepoTab(interleaved, 'a1', visibleA)).toEqual(
      tabs(['b1', 'a3', 'b2', 'a2'], 'a3', 'gA'),
    )
    expect(closeRepoTab(tabs(['a1', 'b1'], 'a1', 'gA'), 'a1', ['a1'])).toEqual(
      tabs(['b1'], null, 'gA'),
    )

    // 仅关闭同组其他标签，不误伤后台 gB
    expect(closeOtherRepoTabs(interleaved, 'a3', visibleA)).toEqual(
      tabs(['b1', 'a3', 'b2'], 'a3', 'gA'),
    )

    // 关闭整组标签并回到「全部」
    expect(closeRepoGroupTabs(interleaved, ['a2', 'a1', 'a3'])).toEqual(
      tabs(['b1', 'b2'], null, null),
    )
    expect(closeRepoGroupTabs(tabs(['a1', 'b1'], 'b1', 'gA'), ['a1'])).toEqual(
      tabs(['b1'], 'b1', null),
    )

    // 组内拖拽排序：保持 b1 -> b2 相对位置不变
    const moved = moveRepoTabWithinScope(interleaved, 'a1', 2, visibleA)
    expect(resolveScopedOpenIds(moved.openIds, repos, 'gA')).toEqual(['a3', 'a2', 'a1'])
    expect(resolveScopedOpenIds(moved.openIds, repos, 'gB')).toEqual(['b1', 'b2'])

    // 快捷键循环仅在总览与当前分组之间切换
    expect(cycleRepoTab(tabs(['a1', 'b1', 'a3'], 'a1', 'gA'), 1, ['a1', 'a3']).activeId).toBe(
      'a3',
    )
    expect(cycleRepoTab(tabs(['a1', 'b1', 'a3'], 'a3', 'gA'), 1, ['a1', 'a3']).activeId).toBeNull()
    expect(cycleRepoTab(tabs(['a1', 'b1', 'a3'], null, 'gA'), -1, ['a1', 'a3']).activeId).toBe(
      'a3',
    )
  })
})

describe('computeTabScrollState', () => {
  it('returns non-overflowing state when content fits within epsilon', () => {
    expect(computeTabScrollState(0, 400, 400)).toEqual(EMPTY_TAB_SCROLL_STATE)
    expect(computeTabScrollState(0, 400, 401)).toEqual(EMPTY_TAB_SCROLL_STATE)
    expect(computeTabScrollState(10, 400, 320)).toEqual(EMPTY_TAB_SCROLL_STATE)
    expect(computeTabScrollState(Number.NaN, 400, Number.NaN)).toEqual(EMPTY_TAB_SCROLL_STATE)
    expect(computeTabScrollState(Number.NaN, 0, 400)).toEqual({
      isOverflowing: true,
      canScrollLeft: false,
      canScrollRight: true,
    })
  })

  it('tracks left and right scroll edges accurately across positions', () => {
    expect(computeTabScrollState(0, 300, 600)).toEqual({
      isOverflowing: true,
      canScrollLeft: false,
      canScrollRight: true,
    })
    expect(computeTabScrollState(1, 300, 600)).toEqual({
      isOverflowing: true,
      canScrollLeft: false,
      canScrollRight: true,
    })
    expect(computeTabScrollState(120, 300, 600)).toEqual({
      isOverflowing: true,
      canScrollLeft: true,
      canScrollRight: true,
    })
    expect(computeTabScrollState(299, 300, 600)).toEqual({
      isOverflowing: true,
      canScrollLeft: true,
      canScrollRight: false,
    })
    expect(computeTabScrollState(350, 300, 600)).toEqual({
      isOverflowing: true,
      canScrollLeft: true,
      canScrollRight: false,
    })
  })
})

describe('resolveTabWheelDelta', () => {
  it('passes through pinch zoom, zero deltaY, and horizontal-dominant trackpad swipes', () => {
    expect(resolveTabWheelDelta({ deltaX: 0, deltaY: 40, ctrlKey: true }, 400)).toBeNull()
    expect(resolveTabWheelDelta({ deltaX: 0, deltaY: 0 }, 400)).toBeNull()
    expect(resolveTabWheelDelta({ deltaX: 24, deltaY: 24 }, 400)).toBeNull()
    expect(resolveTabWheelDelta({ deltaX: -50, deltaY: 12 }, 400)).toBeNull()
  })

  it('converts vertical wheel delta across pixel, line, and page modes', () => {
    expect(resolveTabWheelDelta({ deltaX: 0, deltaY: 48, deltaMode: 0 }, 400)).toBe(48)
    expect(resolveTabWheelDelta({ deltaX: 5, deltaY: -32 }, 400)).toBe(-32)
    expect(resolveTabWheelDelta({ deltaX: 0, deltaY: 2, deltaMode: 1 }, 400)).toBe(56)
    expect(resolveTabWheelDelta({ deltaX: 0, deltaY: 1, deltaMode: 2 }, 400)).toBe(320)
    expect(resolveTabWheelDelta({ deltaX: 0, deltaY: -1, deltaMode: 2 }, 100)).toBe(-120)
  })
})

describe('computeScrollTargetForTab', () => {
  it('returns null when there is no overflow or tab is already inside the safe area', () => {
    expect(computeScrollTargetForTab(10, 100, 0, 300, 300)).toBeNull()
    expect(computeScrollTargetForTab(0, 100, 0, 300, 600)).toBeNull()
    expect(computeScrollTargetForTab(150, 100, 0, 300, 600)).toBeNull()
    expect(computeScrollTargetForTab(500, 100, 300, 300, 600)).toBeNull()
  })

  it('scrolls partially occluded tabs clear of the edge fade zone and snaps near ends', () => {
    // 右侧进入 28px 渐隐区时向右补齐边距
    expect(computeScrollTargetForTab(200, 100, 0, 300, 600)).toBe(TAB_SCROLL_EDGE_PADDING)
    // 左侧进入 28px 渐隐区时向左补齐边距
    expect(computeScrollTargetForTab(100, 100, 200, 300, 600)).toBe(100 - TAB_SCROLL_EDGE_PADDING)
    // 接近起点时吸附到 0
    expect(computeScrollTargetForTab(28.5, 100, 200, 300, 600)).toBe(0)
    // 接近终点时吸附到 maxScroll
    expect(computeScrollTargetForTab(471.5, 100, 0, 300, 600)).toBe(300)
  })

  it('aligns oversized tabs to the viewport start without redundant micro-scrolls', () => {
    expect(computeScrollTargetForTab(120, 360, 0, 300, 600)).toBe(120)
    expect(computeScrollTargetForTab(120, 360, 120.5, 300, 600)).toBeNull()
    expect(computeScrollTargetForTab(420, 360, 0, 300, 600)).toBe(300)
  })
})
