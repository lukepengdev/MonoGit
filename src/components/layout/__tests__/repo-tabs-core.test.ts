import { afterEach, describe, expect, it } from 'vitest'
import {
  EMPTY_REPO_TABS,
  EMPTY_TAB_SCROLL_STATE,
  REPO_TABS_STORAGE_KEY,
  TAB_SCROLL_EDGE_PADDING,
  activateOverviewTab,
  closeOtherRepoTabs,
  closeRepoTab,
  computeScrollTargetForTab,
  computeTabScrollState,
  cycleRepoTab,
  moveRepoTab,
  openRepoTab,
  parseRepoTabsState,
  readInitialRepoTabs,
  reconcileRepoTabs,
  resolveTabWheelDelta,
  serializeRepoTabsState,
  writeLocalRepoTabs,
  type RepoTabsState,
} from '../repo-tabs-core'

const tabs = (openIds: string[], activeId: string | null): RepoTabsState => ({ openIds, activeId })

describe('repo-tabs-core persistence', () => {
  it('round-trips and rejects malformed payloads', () => {
    const state = tabs(['a', 'b'], 'b')
    expect(parseRepoTabsState(serializeRepoTabsState(state))).toEqual(state)
    expect(parseRepoTabsState('{"openIds":["a","a",3],"activeId":7}')).toEqual(tabs(['a'], null))
    expect(parseRepoTabsState('not json')).toBeNull()
    expect(parseRepoTabsState('{"openIds":"a"}')).toBeNull()
    expect(parseRepoTabsState(null)).toBeNull()
  })

  it('reconciles against current repos and opens fallback on first launch', () => {
    expect(reconcileRepoTabs(null, ['a', 'b'], 'b')).toEqual(tabs(['b'], 'b'))
    expect(reconcileRepoTabs(null, ['a'], null)).toEqual(EMPTY_REPO_TABS)
    expect(reconcileRepoTabs(tabs(['a', 'x', 'b'], 'x'), ['a', 'b'], 'a')).toEqual(tabs(['a', 'b'], null))
    const unchanged = tabs(['a'], null)
    expect(reconcileRepoTabs(unchanged, ['a'], 'a')).toBe(unchanged)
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
