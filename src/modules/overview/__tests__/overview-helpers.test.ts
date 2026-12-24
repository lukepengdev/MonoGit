import { describe, expect, it } from 'vitest'
import type { RepoRecord, RepoStatus, RepoStatusSummary, StatusFile } from '@/lib/tauri'
import {
  countChangedPaths,
  countOverviewFilters,
  matchOverviewQuery,
  matchesOverviewFilter,
  mergeLiveStatus,
  parseOverviewViewMode,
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

  it('overrides the summary with live status but keeps commit time', () => {
    const status = {
      branch: 'feat',
      isDetached: false,
      ahead: 2,
      behind: 1,
      staged: [file('a.ts', true)],
      unstaged: [],
    } as unknown as RepoStatus
    expect(mergeLiveStatus(summary('/r', { lastCommitAt: 42 }), '/r', status)).toEqual(
      summary('/r', {
        branch: 'feat',
        ahead: 2,
        behind: 1,
        changeCount: 1,
        lastCommitAt: 42,
        hasRemote: false,
      }),
    )
    expect(mergeLiveStatus(summary('/r', { hasRemote: false }), '/r', status, true)?.hasRemote).toBe(
      true,
    )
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

  it('matches names by subsequence and falls back to path substring', () => {
    expect(matchOverviewQuery(repo('1', 'iThingsAndroid'), 'iand')).toEqual([0, 7, 8, 9])
    expect(matchOverviewQuery(repo('1', 'MonoGit', '/Users/me/Documents/MonoGit'), 'documents')).toEqual([])
    expect(matchOverviewQuery(repo('1', 'MonoGit'), 'xyz')).toBeNull()
    expect(matchOverviewQuery(repo('1', 'MonoGit'), '  ')).toEqual([])
  })

  it('defaults overview view mode to large and accepts compact/list', () => {
    expect(parseOverviewViewMode(undefined)).toBe('large')
    expect(parseOverviewViewMode(null)).toBe('large')
    expect(parseOverviewViewMode('invalid')).toBe('large')
    expect(parseOverviewViewMode('large')).toBe('large')
    expect(parseOverviewViewMode('compact')).toBe('compact')
    expect(parseOverviewViewMode('list')).toBe('list')
  })
})
