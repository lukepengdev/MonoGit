import { describe, expect, it } from 'vitest'
import { formatInvokeError, parseRepoInvokeError, type RepoStatusSummary } from '@/lib/tauri'
import {
  areRepoSummariesEqual,
  getRepoUnavailableLabelKey,
  getRepoUnavailableReason,
} from '../overview-helpers'
import {
  migrateCommitDraftsPath,
  migratePathRecord,
  removePathRecord,
} from '../repo-relocate-helpers'

function makeSummary(patch: Partial<RepoStatusSummary> = {}): RepoStatusSummary {
  return {
    path: '/repos/demo',
    branch: null,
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

describe('repo-relocate-helpers & repo error parsing', () => {
  it('parses tagged repo errors and strips tags in formatInvokeError', () => {
    expect(parseRepoInvokeError('[[MONOGIT_REPO_ERR:missing]]仓库目录不存在或不可访问')).toEqual({
      kind: 'missing',
      message: '仓库目录不存在或不可访问',
    })
    expect(parseRepoInvokeError(new Error('[[MONOGIT_REPO_ERR:not-git]]该目录已不再是有效的 Git 仓库'))).toEqual({
      kind: 'not-git',
      message: '该目录已不再是有效的 Git 仓库',
    })
    expect(formatInvokeError('[[MONOGIT_REPO_ERR:missing]]仓库目录不存在或不可访问')).toBe(
      '仓库目录不存在或不可访问',
    )
    expect(parseRepoInvokeError('plain error')).toEqual({
      kind: null,
      message: 'plain error',
    })
  })

  it('classifies repo summary unavailable reason and label key', () => {
    const missing = makeSummary({ error: 'missing', errorKind: 'missing' })
    const notGit = makeSummary({ error: 'not git', errorKind: 'not-git' })
    const other = makeSummary({ error: 'locked', errorKind: 'other' })
    const healthy = makeSummary({ branch: 'main', error: null })

    expect(getRepoUnavailableReason(missing)).toBe('missing')
    expect(getRepoUnavailableReason(notGit)).toBe('not-git')
    expect(getRepoUnavailableReason(other)).toBeNull()
    expect(getRepoUnavailableReason(healthy)).toBeNull()

    expect(getRepoUnavailableLabelKey(missing)).toBe('overview.missing')
    expect(getRepoUnavailableLabelKey(notGit)).toBe('overview.notGit')
    expect(getRepoUnavailableLabelKey(other)).toBe('overview.unavailable')

    expect(areRepoSummariesEqual(missing, notGit)).toBe(false)
    expect(areRepoSummariesEqual(missing, makeSummary({ error: 'missing', errorKind: 'missing' }))).toBe(true)
  })

  it('migrates and removes per-path records without overwriting existing target entries', () => {
    const map = { '/old/repo': ['origin'], '/other': ['upstream'] }
    const moved = migratePathRecord(map, '/old/repo', '/new/repo')
    expect(moved.changed).toBe(true)
    expect(moved.next).toEqual({ '/new/repo': ['origin'], '/other': ['upstream'] })

    const unchanged = migratePathRecord(map, '/absent', '/new/repo')
    expect(unchanged.changed).toBe(false)
    expect(unchanged.next).toBe(map)

    const collision = migratePathRecord(
      { '/old/repo': ['origin'], '/new/repo': ['fork'] },
      '/old/repo',
      '/new/repo',
    )
    expect(collision.changed).toBe(true)
    expect(collision.next).toEqual({ '/new/repo': ['fork'] })

    const removed = removePathRecord(moved.next, '/new/repo')
    expect(removed.changed).toBe(true)
    expect(removed.next).toEqual({ '/other': ['upstream'] })
  })

  it('migrates commit drafts while keeping the newer entry on collision', () => {
    const olderTarget = migrateCommitDraftsPath(
      {
        '/old/repo': { text: 'wip new', updatedAt: 200 },
        '/new/repo': { text: 'wip old', updatedAt: 100 },
      },
      '/old/repo',
      '/new/repo',
    )
    expect(olderTarget.changed).toBe(true)
    expect(olderTarget.next['/old/repo']).toBeUndefined()
    expect(olderTarget.next['/new/repo']?.text).toBe('wip new')

    const newerTarget = migrateCommitDraftsPath(
      {
        '/old/repo': { text: 'wip old', updatedAt: 100 },
        '/new/repo': { text: 'wip newer', updatedAt: 300 },
      },
      '/old/repo',
      '/new/repo',
    )
    expect(newerTarget.changed).toBe(true)
    expect(newerTarget.next['/new/repo']?.text).toBe('wip newer')
  })
})
