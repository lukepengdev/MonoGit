import { afterEach, describe, expect, it } from 'vitest'
import {
  EMPTY_REPO_TABS,
  REPO_TABS_STORAGE_KEY,
  activateOverviewTab,
  closeOtherRepoTabs,
  closeRepoTab,
  computeTabOverflow,
  cycleRepoTab,
  moveRepoTab,
  openRepoTab,
  parseRepoTabsState,
  readInitialRepoTabs,
  reconcileRepoTabs,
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

describe('computeTabOverflow', () => {
  it('shows every tab when they fit', () => {
    expect(computeTabOverflow([100, 100], 200, 0, 40)).toEqual({ visible: [0, 1], hidden: [] })
  })

  it('reserves room for the overflow trigger and keeps the active tab visible', () => {
    expect(computeTabOverflow([100, 100, 100, 100], 300, 1, 40)).toEqual({
      visible: [0, 1],
      hidden: [2, 3],
    })
    expect(computeTabOverflow([100, 100, 100, 100], 300, 3, 40)).toEqual({
      visible: [0, 3],
      hidden: [1, 2],
    })
    expect(computeTabOverflow([100, 100, 100], 120, 2, 40)).toEqual({
      visible: [2],
      hidden: [0, 1],
    })
  })
})
