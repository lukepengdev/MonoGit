import { describe, expect, it } from 'vitest'
import {
  DEFAULT_AUTO_FETCH_INTERVAL_MINS,
  parseAutoFetchIntervalMinutes,
  resolveRepoRefreshPlan,
} from '../refresh-helpers'

describe('refresh-helpers', () => {
  it('parses allowed auto-fetch intervals and falls back to 3 minutes', () => {
    expect(parseAutoFetchIntervalMinutes(undefined)).toBe(DEFAULT_AUTO_FETCH_INTERVAL_MINS)
    expect(parseAutoFetchIntervalMinutes(null)).toBe(DEFAULT_AUTO_FETCH_INTERVAL_MINS)
    expect(parseAutoFetchIntervalMinutes('')).toBe(DEFAULT_AUTO_FETCH_INTERVAL_MINS)
    expect(parseAutoFetchIntervalMinutes('0')).toBe(0)
    expect(parseAutoFetchIntervalMinutes(' 1 ')).toBe(1)
    expect(parseAutoFetchIntervalMinutes('3')).toBe(3)
    expect(parseAutoFetchIntervalMinutes('5')).toBe(5)
    expect(parseAutoFetchIntervalMinutes('10')).toBe(10)
    expect(parseAutoFetchIntervalMinutes('99')).toBe(DEFAULT_AUTO_FETCH_INTERVAL_MINS)
  })

  it('falls back to a full refresh plan when scopes are omitted or kind is rescan', () => {
    const legacy = resolveRepoRefreshPlan({ path: '/repo', kind: 'modify' })
    expect(Object.values(legacy).every(Boolean)).toBe(true)

    const emptyScopes = resolveRepoRefreshPlan({
      path: '/repo',
      kind: 'fs',
      scopes: [],
    })
    expect(Object.values(emptyScopes).every(Boolean)).toBe(true)

    const rescan = resolveRepoRefreshPlan({
      path: '/repo',
      kind: 'rescan',
      scopes: ['worktree'],
    })
    expect(Object.values(rescan).every(Boolean)).toBe(true)
  })

  it('routes worktree-only changes without triggering branches, history, tags, or config', () => {
    expect(
      resolveRepoRefreshPlan({
        path: '/repo',
        kind: 'fs',
        scopes: ['worktree'],
      }),
    ).toEqual({
      status: true,
      branches: false,
      tags: false,
      remotes: false,
      stashes: false,
      worktrees: false,
      worktreesIfVisible: true,
      gitConfig: false,
      history: false,
      reflog: false,
      compare: false,
      fileHistory: false,
      fileBlame: true,
      conflict: true,
    })
  })

  it('routes index-only changes to status, visible worktrees, and conflict resolver only', () => {
    expect(
      resolveRepoRefreshPlan({
        path: '/repo',
        kind: 'fs',
        scopes: ['index'],
      }),
    ).toEqual({
      status: true,
      branches: false,
      tags: false,
      remotes: false,
      stashes: false,
      worktrees: false,
      worktreesIfVisible: true,
      gitConfig: false,
      history: false,
      reflog: false,
      compare: false,
      fileHistory: false,
      fileBlame: false,
      conflict: true,
    })
  })

  it('routes refs changes to history, branches, tags, remotes, stashes, and dedicated views', () => {
    expect(
      resolveRepoRefreshPlan({
        path: '/repo',
        kind: 'fs',
        scopes: ['refs'],
      }),
    ).toEqual({
      status: true,
      branches: true,
      tags: true,
      remotes: true,
      stashes: true,
      worktrees: true,
      worktreesIfVisible: false,
      gitConfig: false,
      history: true,
      reflog: true,
      compare: true,
      fileHistory: true,
      fileBlame: true,
      conflict: true,
    })
  })

  it('routes config-only changes to gitConfig, branches, and remotes without touching status or history', () => {
    expect(
      resolveRepoRefreshPlan({
        path: '/repo',
        kind: 'fs',
        scopes: ['config'],
      }),
    ).toEqual({
      status: false,
      branches: true,
      tags: false,
      remotes: true,
      stashes: false,
      worktrees: false,
      worktreesIfVisible: false,
      gitConfig: true,
      history: false,
      reflog: false,
      compare: false,
      fileHistory: false,
      fileBlame: false,
      conflict: false,
    })
  })
})
