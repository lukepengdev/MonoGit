import { afterEach, describe, expect, it } from 'vitest'
import type { RepoRecord, RepoStatus, RepoStatusSummary, StatusFile } from '@/lib/tauri'
import {
  OVERVIEW_SUMMARIES_STORAGE_KEY,
  areRepoSummariesEqual,
  countChangedPaths,
  countOverviewFilters,
  matchOverviewQuery,
  matchesOverviewFilter,
  mergeLiveStatus,
  parseOverviewViewMode,
  parseRepoSummariesCache,
  readInitialRepoSummaries,
  writeLocalRepoSummaries,
} from '../overview-helpers'

function repo(id: string, name: string, path = `/work/${name}`): RepoRecord {
  return {
    id,
    path,
    name,
    headLabel: 'main',
    groupId: null,
    sortOrder: 0,
    pinnedAt: null,
    lastOpenedAt: 0,
    createdAt: 0,
  }
}

function summary(path: string, patch: Partial<RepoStatusSummary> = {}): RepoStatusSummary {
  return {
    path,
    branch: 'main',
    isDetached: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    changeCount: 0,
    lastCommitAt: null,
    hasRemote: false,
    error: null,
    ...patch,
  }
}

function file(path: string, staged: boolean): StatusFile {
  return {
    path,
    origPath: null,
    status: 'M',
    staged,
    headOid: null,
    indexOid: null,
    worktreeStamp: null,
  }
}

describe('overview-helpers', () => {
  it('counts each changed path once', () => {
    expect(
      countChangedPaths({
        staged: [file('a.ts', true)],
        unstaged: [file('a.ts', false), file('b.ts', false)],
      }),
    ).toBe(2)
  })

  it('overrides the summary with live status, upstream, timestamp, and remote flag', () => {
    const status = {
      branch: 'feat',
      isDetached: false,
      upstream: 'origin/feat',
      ahead: 2,
      behind: 1,
      headCommit: {
        hash: '1111111111111111111111111111111111111111',
        shortHash: '1111111',
        subject: 'feat: work',
        body: '',
        parentCount: 1,
        isMerge: false,
        isPushed: false,
        timestamp: 1766448000,
      },
      staged: [file('a.ts', true)],
      unstaged: [],
    } as unknown as RepoStatus
    expect(mergeLiveStatus(summary('/r', { lastCommitAt: 42 }), '/r', status)).toEqual(
      summary('/r', {
        branch: 'feat',
        upstream: 'origin/feat',
        ahead: 2,
        behind: 1,
        changeCount: 1,
        lastCommitAt: 1766448000,
        hasRemote: true,
      }),
    )
    expect(mergeLiveStatus(summary('/r', { hasRemote: true }), '/r', {
      branch: 'local-only',
      isDetached: false,
      upstream: null,
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
    } as unknown as RepoStatus)?.hasRemote).toBe(true)
    expect(mergeLiveStatus(summary('/r', { hasRemote: true }), '/r', status, false)?.hasRemote).toBe(
      false,
    )
    const unborn = { ...status, isInitialCommit: true, headCommit: null, upstream: null }
    expect(mergeLiveStatus(summary('/r', { lastCommitAt: 42 }), '/r', unborn)?.lastCommitAt).toBeNull()
    const cached = summary('/r')
    expect(mergeLiveStatus(cached, '/r', null)).toBe(cached)
  })

  it('filters by dirty / ahead / behind and ignores failed summaries', () => {
    expect(matchesOverviewFilter(undefined, 'all')).toBe(true)
    expect(matchesOverviewFilter(undefined, 'dirty')).toBe(false)
    expect(matchesOverviewFilter(summary('/a', { changeCount: 1 }), 'dirty')).toBe(true)
    expect(matchesOverviewFilter(summary('/a', { ahead: 1 }), 'ahead')).toBe(true)
    expect(matchesOverviewFilter(summary('/a', { behind: 1 }), 'behind')).toBe(true)
    expect(matchesOverviewFilter(summary('/a', { changeCount: 3, error: 'x' }), 'dirty')).toBe(false)

    const repos = [repo('1', 'A'), repo('2', 'B'), repo('3', 'C')]
    const map = {
      '/work/A': summary('/work/A', { changeCount: 2, ahead: 1 }),
      '/work/B': summary('/work/B', { behind: 3 }),
    }
    expect(countOverviewFilters(repos, map)).toEqual({ all: 3, dirty: 1, ahead: 1, behind: 1 })
  })

  it('matches names by subsequence and falls back to path or platform keywords', () => {
    expect(matchOverviewQuery(repo('1', 'iThingsAndroid'), 'iand')).toEqual([0, 7, 8, 9])
    expect(matchOverviewQuery(repo('1', 'MonoGit', '/Users/me/Documents/MonoGit'), 'documents')).toEqual([])
    expect(matchOverviewQuery(repo('1', 'MonoGit'), 'xyz')).toBeNull()
    expect(matchOverviewQuery(repo('1', 'MonoGit'), '  ')).toEqual([])

    const flutterRepo: RepoRecord = {
      ...repo('2', 'FitBuddy'),
      platformAuto: {
        primary: 'cross-platform',
        subPlatforms: ['ios', 'android', 'harmony'],
        framework: 'Flutter',
      },
    }
    expect(matchOverviewQuery(flutterRepo, 'flutter')).toEqual([])
    expect(matchOverviewQuery(flutterRepo, '鸿蒙')).toEqual([])
    expect(
      matchOverviewQuery({ ...flutterRepo, platformOverride: 'backend' }, '后端'),
    ).toEqual([])
    expect(
      matchOverviewQuery({ ...flutterRepo, platformOverride: 'backend' }, 'flutter'),
    ).toBeNull()
  })

  it('defaults overview view mode to large and accepts compact/list', () => {
    expect(parseOverviewViewMode(undefined)).toBe('large')
    expect(parseOverviewViewMode(null)).toBe('large')
    expect(parseOverviewViewMode('invalid')).toBe('large')
    expect(parseOverviewViewMode('large')).toBe('large')
    expect(parseOverviewViewMode('compact')).toBe('compact')
    expect(parseOverviewViewMode('list')).toBe('list')
  })

  it('validates and sanitizes persisted summary snapshots', () => {
    const valid = summary('/work/MonoGit', {
      upstream: 'origin/main',
      ahead: 2,
      changeCount: 3,
      lastCommitAt: 1766448000,
      hasRemote: true,
    })
    const errored = summary('/work/Broken', { error: 'missing dir' })
    const malformed = { path: '/work/Bad', branch: 123 }

    const parsed = parseRepoSummariesCache(
      JSON.stringify({
        '/work/MonoGit': valid,
        '/work/Broken': errored,
        '/work/Bad': malformed,
        '/work/Mismatch': summary('/work/Other'),
      }),
    )
    expect(parsed).toEqual({ '/work/MonoGit': valid })
    expect(parseRepoSummariesCache('not json')).toEqual({})
    expect(parseRepoSummariesCache('[]')).toEqual({})
  })

  it('compares summaries by all fields', () => {
    const a = summary('/work/A', { upstream: 'origin/main', ahead: 1, hasRemote: true })
    const b = summary('/work/A', { upstream: 'origin/main', ahead: 1, hasRemote: true })
    const c = summary('/work/A', { upstream: 'origin/dev', ahead: 1, hasRemote: true })
    expect(areRepoSummariesEqual(a, b)).toBe(true)
    expect(areRepoSummariesEqual(a, c)).toBe(false)
    expect(areRepoSummariesEqual(a, undefined)).toBe(false)
  })
})

describe('overview summary localStorage helpers', () => {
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

  it('writes pruned non-error snapshots and reads them back', () => {
    const store = new Map<string, string>()
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      },
    })

    const keep = summary('/work/Keep', { ahead: 1, hasRemote: true, upstream: 'origin/main' })
    const stale = summary('/work/Stale', { changeCount: 2 })
    const errored = summary('/work/Err', { error: 'boom' })

    writeLocalRepoSummaries(
      { '/work/Keep': keep, '/work/Stale': stale, '/work/Err': errored },
      ['/work/Keep', '/work/Err'],
    )
    expect(store.has(OVERVIEW_SUMMARIES_STORAGE_KEY)).toBe(true)
    expect(readInitialRepoSummaries()).toEqual({ '/work/Keep': keep })
  })
})
