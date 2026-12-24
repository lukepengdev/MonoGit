import { describe, expect, it } from 'vitest'
import type { RemoteInfo, RepoGroupRecord, RepoRecord, RepoStatusSummary } from '@/lib/tauri'
import {
  buildBatchPushCandidates,
  classifyBatchPushRepo,
  computeBatchSelectState,
  countBatchPushRepos,
  resolveBatchPushTargetRemotes,
  toggleBatchRangeSelection,
  toggleBatchSelectIds,
} from '../batch-push-helpers'

function makeRepo(
  id: string,
  name: string,
  overrides: Partial<RepoRecord> = {},
): RepoRecord {
  return {
    id,
    path: `/work/${name}`,
    name,
    headLabel: 'main',
    groupId: null,
    sortOrder: 0,
    pinnedAt: null,
    lastOpenedAt: 0,
    createdAt: 0,
    ...overrides,
  }
}

function makeGroup(
  id: string,
  name: string,
  overrides: Partial<RepoGroupRecord> = {},
): RepoGroupRecord {
  return {
    id,
    name,
    sortOrder: 0,
    collapsed: false,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

function makeSummary(
  path: string,
  overrides: Partial<RepoStatusSummary> = {},
): RepoStatusSummary {
  return {
    path,
    branch: 'main',
    isDetached: false,
    upstream: 'origin/main',
    ahead: 0,
    behind: 0,
    changeCount: 0,
    lastCommitAt: 1766448000,
    hasRemote: true,
    error: null,
    ...overrides,
  }
}

function makeRemote(name: string, isDefault = false): RemoteInfo {
  return {
    name,
    fetchUrl: `https://example.com/org/${name}.git`,
    pushUrl: null,
    protocol: 'https',
    host: 'example.com',
    webUrl: `https://example.com/org/${name}`,
    isDefault,
    trackedBranchCount: 1,
  }
}

describe('batch-push-helpers classification', () => {
  it('classifies ready, diverged, unpublished, and excluded repos accurately', () => {
    expect(classifyBatchPushRepo(undefined)).toBeNull()
    expect(classifyBatchPushRepo(makeSummary('/r', { ahead: 2, error: 'bad' }))).toBeNull()
    expect(classifyBatchPushRepo(makeSummary('/r', { ahead: 2, hasRemote: false }))).toBeNull()
    expect(classifyBatchPushRepo(makeSummary('/r', { ahead: 2, isDetached: true }))).toBeNull()
    expect(classifyBatchPushRepo(makeSummary('/r', { ahead: 0, behind: 0 }))).toBeNull()
    expect(classifyBatchPushRepo(makeSummary('/r', { ahead: 3, behind: 0 }))).toBe('ready')
    expect(classifyBatchPushRepo(makeSummary('/r', { ahead: 2, behind: 1 }))).toBe('diverged')
    expect(
      classifyBatchPushRepo(makeSummary('/r', { upstream: null, lastCommitAt: 1766448000 })),
    ).toBe('unpublished')
    expect(
      classifyBatchPushRepo(makeSummary('/r', { upstream: null, lastCommitAt: null })),
    ).toBeNull()
  })

  it('counts ready, unpublished, and diverged repositories', () => {
    const repos = [
      makeRepo('1', 'A'),
      makeRepo('2', 'B'),
      makeRepo('3', 'C'),
      makeRepo('4', 'D'),
    ]
    const summaries = {
      '/work/A': makeSummary('/work/A', { ahead: 2 }),
      '/work/B': makeSummary('/work/B', { upstream: null, lastCommitAt: 100 }),
      '/work/C': makeSummary('/work/C', { ahead: 1, behind: 2 }),
      '/work/D': makeSummary('/work/D', { ahead: 0 }),
    }
    expect(countBatchPushRepos(repos, summaries)).toEqual({
      ready: 1,
      unpublished: 1,
      diverged: 1,
    })
  })
})

describe('buildBatchPushCandidates', () => {
  const groups = [makeGroup('g1', 'Frontend', { sortOrder: 0 }), makeGroup('g2', 'Backend', { sortOrder: 1 })]
  const pinnedRepo = makeRepo('r1', 'PinnedApp', { pinnedAt: 100, groupId: 'g1', sortOrder: 0 })
  const ungroupedRepo = makeRepo('r2', 'CoreLib', { sortOrder: 0 })
  const g1Ready = makeRepo('r3', 'WebApp', { groupId: 'g1', sortOrder: 0 })
  const g1Diverged = makeRepo('r4', 'AdminApp', { groupId: 'g1', sortOrder: 1 })
  const g2Unpublished = makeRepo('r5', 'ApiService', { groupId: 'g2', sortOrder: 0 })
  const repos = [g2Unpublished, g1Diverged, g1Ready, ungroupedRepo, pinnedRepo]

  const summaries: Record<string, RepoStatusSummary> = {
    [pinnedRepo.path]: makeSummary(pinnedRepo.path, { ahead: 1, changeCount: 2 }),
    [ungroupedRepo.path]: makeSummary(ungroupedRepo.path, { ahead: 3 }),
    [g1Ready.path]: makeSummary(g1Ready.path, { ahead: 2 }),
    [g1Diverged.path]: makeSummary(g1Diverged.path, { ahead: 1, behind: 4 }),
    [g2Unpublished.path]: makeSummary(g2Unpublished.path, { upstream: null, lastCommitAt: 200 }),
  }

  const pushRemotesByRepo = {
    [g1Ready.path]: ['origin', 'gitee'],
  }

  const labels = { pinned: '已置顶', ungrouped: '未分组', reposTitle: '仓库' }

  it('orders buckets by pinned -> ungrouped -> groups in all scope', () => {
    const res = buildBatchPushCandidates({
      groups,
      repos,
      summaries,
      pushRemotesByRepo,
      scope: { kind: 'all' },
      labels,
    })
    expect(res.ready.map((c) => c.repo.id)).toEqual(['r1', 'r2', 'r3'])
    expect(res.ready[0].hasLocalChanges).toBe(true)
    expect(res.ready[2].configuredRemotes).toEqual(['origin', 'gitee'])
    expect(res.readyBuckets.map((b) => [b.label, b.items.map((i) => i.repo.name)])).toEqual([
      ['已置顶', ['PinnedApp']],
      ['未分组', ['CoreLib']],
      ['Frontend', ['WebApp']],
    ])
    expect(res.unpublished.map((c) => c.repo.id)).toEqual(['r5'])
    expect(res.diverged.map((c) => c.repo.id)).toEqual(['r4'])
    expect(res.scopePaths).toHaveLength(5)
  })

  it('filters to unpinned repos in target group when scope is group', () => {
    const res = buildBatchPushCandidates({
      groups,
      repos,
      summaries,
      pushRemotesByRepo,
      scope: { kind: 'group', groupId: 'g1', groupName: 'Frontend' },
      labels,
    })
    expect(res.ready.map((c) => c.repo.id)).toEqual(['r3'])
    expect(res.diverged.map((c) => c.repo.id)).toEqual(['r4'])
    expect(res.unpublished).toEqual([])
    expect(res.scopePaths).toEqual([g1Ready.path, g1Diverged.path])
  })
})

describe('resolveBatchPushTargetRemotes', () => {
  it('follows saved multi-remote selection and single override on multi-remote repos', () => {
    const actual = [makeRemote('origin', true), makeRemote('gitee', false)]
    expect(resolveBatchPushTargetRemotes(['gitee', 'origin'], actual)).toEqual({
      targetRemotes: ['origin', 'gitee'],
      primaryRemote: 'origin',
    })
    expect(resolveBatchPushTargetRemotes(['gitee'], actual)).toEqual({
      targetRemotes: ['gitee'],
      primaryRemote: 'origin',
    })
    expect(resolveBatchPushTargetRemotes(['missing'], actual)).toEqual({
      targetRemotes: [],
      primaryRemote: 'origin',
    })
    expect(resolveBatchPushTargetRemotes(['origin'], [makeRemote('origin', true)])).toEqual({
      targetRemotes: [],
      primaryRemote: 'origin',
    })
  })
})

describe('batch selection helpers', () => {
  it('computes tri-state, toggles group/all IDs, and supports Shift range selection', () => {
    const ids = ['a', 'b', 'c', 'd']
    expect(computeBatchSelectState(ids, new Set())).toBe('none')
    expect(computeBatchSelectState(ids, new Set(['a']))).toBe('partial')
    expect(computeBatchSelectState(ids, new Set(ids))).toBe('all')

    expect(Array.from(toggleBatchSelectIds(['b', 'c'], new Set(['a'])))).toEqual(['a', 'b', 'c'])
    expect(Array.from(toggleBatchSelectIds(['b', 'c'], new Set(['a', 'b', 'c'])))).toEqual(['a'])

    expect(Array.from(toggleBatchRangeSelection(ids, new Set(), 0, 2))).toEqual(['a', 'b', 'c'])
    expect(Array.from(toggleBatchRangeSelection(ids, new Set(['a']), 3, 1))).toEqual([
      'a',
      'b',
      'c',
      'd',
    ])
    expect(Array.from(toggleBatchRangeSelection(ids, new Set(['a', 'b', 'c']), 2, 1))).toEqual([
      'a',
    ])
  })
})
