import { describe, expect, it } from 'vitest'
import type { RepoGroupRecord, RepoRecord } from '@/lib/tauri'
import {
  buildRepoSwitcherItems,
  fuzzyScoreRepo,
  recordRecentRepo,
} from '../repo-switcher-core'

function repo(
  id: string,
  name: string,
  opts: Partial<RepoRecord> = {},
): RepoRecord {
  return {
    id,
    path: opts.path ?? `/work/${name}`,
    name,
    headLabel: opts.headLabel ?? 'main',
    groupId: opts.groupId ?? null,
    sortOrder: opts.sortOrder ?? 0,
    pinnedAt: opts.pinnedAt ?? null,
    lastOpenedAt: opts.lastOpenedAt ?? 0,
    createdAt: opts.createdAt ?? 0,
    platformAuto: opts.platformAuto ?? null,
    platformOverride: opts.platformOverride ?? null,
  }
}

function group(id: string, name: string, sortOrder = 0): RepoGroupRecord {
  return {
    id,
    name,
    sortOrder,
    collapsed: false,
    createdAt: 0,
    updatedAt: 0,
  }
}

const LABELS = { recent: '最近', pinned: '置顶', ungrouped: '未分组' }

describe('repo-switcher-core', () => {
  it('records recent repo IDs without duplicates and respects maxItems', () => {
    expect(recordRecentRepo(['b', 'c', 'a'], 'a')).toEqual(['a', 'b', 'c'])
    expect(recordRecentRepo(['a', 'b', 'c'], 'd', 3)).toEqual(['d', 'a', 'b'])
    expect(recordRecentRepo(['a'], '')).toEqual([])
  })

  it('scores consecutive and camel-boundary matches above scattered or path-only matches', () => {
    const android = repo('1', 'iThingsAndroid')
    const scattered = repo('2', 'i_a_n_d_something')
    const pathOnly = repo('3', 'Backend', { path: '/Users/dev/iand/Backend' })
    const none = repo('4', 'MonoGit')

    const m1 = fuzzyScoreRepo('iand', android)
    const m2 = fuzzyScoreRepo('iand', scattered)
    const m3 = fuzzyScoreRepo('iand', pathOnly)

    expect(m1).not.toBeNull()
    expect(m1!.indices).toEqual([0, 7, 8, 9])
    expect(m2).not.toBeNull()
    expect(m1!.score).toBeGreaterThan(m2!.score)
    expect(m3).toEqual({ score: expect.any(Number), indices: [] })
    expect(m2!.score).toBeGreaterThan(m3!.score)
    expect(fuzzyScoreRepo('iand', none)).toBeNull()
  })

  it('builds sectioned items with previous repo first when query is empty', () => {
    const groups = [group('g1', 'iThingsGroup')]
    const repos = [
      repo('monogit', 'MonoGit', { pinnedAt: 100, lastOpenedAt: 500 }),
      repo('expense', 'ExpenseTracke', { pinnedAt: 50, lastOpenedAt: 400 }),
      repo('ithings', 'iThings', { groupId: 'g1', lastOpenedAt: 300 }),
      repo('web', 'iThingsWeb', { groupId: 'g1', lastOpenedAt: 200 }),
      repo('docs', 'SharedDocs', { lastOpenedAt: 100 }),
    ]

    const items = buildRepoSwitcherItems({
      repos,
      groups,
      recentRepoIds: ['monogit', 'web', 'expense'],
      activeRepoId: 'monogit',
      query: '',
      labels: LABELS,
    })

    const recentSlice = items.filter((item) => item.section === '最近')
    expect(recentSlice.map((item) => item.repo.id)).toEqual(['web', 'expense', 'ithings', 'docs'])
    expect(items[0].repo.id).toBe('web')
    expect(items.filter((item) => item.section === '置顶').map((i) => i.repo.id)).toEqual([
      'monogit',
      'expense',
    ])
    expect(items.filter((item) => item.section === 'iThingsGroup').map((i) => i.repo.id)).toEqual([
      'ithings',
      'web',
    ])
    expect(items.filter((item) => item.section === '未分组').map((i) => i.repo.id)).toEqual([
      'docs',
    ])
  })

  it('builds flat scored results with group label when query is non-empty', () => {
    const groups = [group('g1', 'iThingsGroup')]
    const repos = [
      repo('ithings', 'iThings', { groupId: 'g1' }),
      repo('android', 'iThingsAndroid', { groupId: 'g1' }),
      repo('monogit', 'MonoGit'),
    ]

    const items = buildRepoSwitcherItems({
      repos,
      groups,
      recentRepoIds: ['monogit'],
      activeRepoId: 'monogit',
      query: 'iand',
      labels: LABELS,
    })

    expect(items).toHaveLength(1)
    expect(items[0].repo.id).toBe('android')
    expect(items[0].section).toBeNull()
    expect(items[0].groupLabel).toBe('iThingsGroup')
    expect(items[0].matchIndices).toEqual([0, 7, 8, 9])
  })

  it('matches repos by platform keywords in quick switcher', () => {
    const harmony = repo('h', 'iThings', {
      platformAuto: { primary: 'harmony', subPlatforms: [], framework: 'ArkTS · DevEco' },
    })
    const ios = repo('i', 'Perio', {
      platformAuto: { primary: 'ios', subPlatforms: [], framework: 'Xcode · iOS' },
    })

    const hit = fuzzyScoreRepo('鸿蒙', harmony)
    expect(hit).toEqual({ score: expect.any(Number), indices: [] })
    expect(fuzzyScoreRepo('鸿蒙', ios)).toBeNull()
  })
})
