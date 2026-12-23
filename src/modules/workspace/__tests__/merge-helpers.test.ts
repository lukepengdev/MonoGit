import { describe, expect, it } from 'vitest'
import type { BranchInfo, CommitSummary, StatusFile, TagInfo } from '@/lib/tauri'
import {
  canUseNoCommit,
  filterMergeBranches,
  filterMergeCandidates,
  filterMergeTags,
  isLikelyCommitHashQuery,
  sortChangesWithConflictsFirst,
  sortMergeableBranches,
} from '../merge-helpers'

function makeBranch(overrides: Partial<BranchInfo> = {}): BranchInfo {
  return {
    name: 'main',
    isCurrent: false,
    isRemote: false,
    remoteName: null,
    isMerged: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    commitHash: '1111111',
    commitSubject: 'init',
    worktreePath: null,
    worktreeAgent: null,
    ...overrides,
  }
}

function makeCommit(overrides: Partial<CommitSummary> = {}): CommitSummary {
  return {
    hash: 'abcdef1234567890abcdef1234567890abcdef12',
    shortHash: 'abcdef1',
    parents: ['0000000'],
    authorName: 'DeveloperDawn',
    authorEmail: 'dawn@monogit.dev',
    authoredAt: 1760000000,
    subject: 'feat: implement merge dialog',
    body: '',
    refs: [],
    ...overrides,
  }
}

function makeTag(overrides: Partial<TagInfo> = {}): TagInfo {
  return {
    name: 'v1.0.0',
    commitHash: 'abcdef1234567890',
    shortHash: 'abcdef1',
    isAnnotated: true,
    message: 'Release 1.0',
    taggerName: 'DeveloperDawn',
    createdAt: 1760000000,
    ...overrides,
  }
}

function makeStatusFile(overrides: Partial<StatusFile> = {}): StatusFile {
  return {
    path: 'src/a.ts',
    origPath: null,
    status: 'M',
    staged: false,
    headOid: null,
    indexOid: null,
    worktreeStamp: null,
    ...overrides,
  }
}

describe('merge-helpers', () => {
  it('sorts mergeable branches with unmerged local first, excludes current when attached', () => {
    const branches: BranchInfo[] = [
      makeBranch({ name: 'main', isCurrent: true, isMerged: true }),
      makeBranch({ name: 'feat/done', isMerged: true }),
      makeBranch({ name: 'origin/main', isRemote: true, remoteName: 'origin', isMerged: true }),
      makeBranch({ name: 'origin/feat/api', isRemote: true, remoteName: 'origin', isMerged: false }),
      makeBranch({ name: 'feat/new', isMerged: false }),
    ]

    expect(sortMergeableBranches(branches, false).map((b) => b.name)).toEqual([
      'feat/new',
      'origin/feat/api',
      'feat/done',
      'origin/main',
    ])

    expect(sortMergeableBranches(branches, true).map((b) => b.name)).toContain('main')
  })

  it('filters candidate commits by subject, hash, author, email, and refs', () => {
    const commits: CommitSummary[] = [
      makeCommit({
        hash: '1111aaaa2222bbbb',
        shortHash: '1111aaa',
        subject: 'feat: login flow',
        authorName: 'Alice',
        authorEmail: 'alice@example.com',
        refs: [{ name: 'feat/auth', kind: 'local' }],
      }),
      makeCommit({
        hash: '9999cccc8888dddd',
        shortHash: '9999ccc',
        subject: 'fix: table layout',
        authorName: 'Bob',
        authorEmail: 'bob@example.com',
        refs: [{ name: 'origin/fix/ui', kind: 'remote' }],
      }),
    ]

    expect(filterMergeCandidates(commits, '').length).toBe(2)
    expect(filterMergeCandidates(commits, 'LOGIN').map((c) => c.shortHash)).toEqual(['1111aaa'])
    expect(filterMergeCandidates(commits, '9999ccc').map((c) => c.shortHash)).toEqual(['9999ccc'])
    expect(filterMergeCandidates(commits, 'bob@example').map((c) => c.shortHash)).toEqual(['9999ccc'])
    expect(filterMergeCandidates(commits, 'feat/auth').map((c) => c.shortHash)).toEqual(['1111aaa'])
  })

  it('filters mergeable branches and tags', () => {
    const branches = [
      makeBranch({ name: 'feat/payments', commitHash: 'a1b2c3d', commitSubject: 'add stripe' }),
      makeBranch({ name: 'fix/typo', commitHash: 'e4f5a6b', commitSubject: 'docs update' }),
    ]
    expect(filterMergeBranches(branches, 'stripe').map((b) => b.name)).toEqual(['feat/payments'])
    expect(filterMergeBranches(branches, 'e4f5').map((b) => b.name)).toEqual(['fix/typo'])

    const tags = [
      makeTag({ name: 'v1.0.0', shortHash: '1234abc', message: 'Initial release' }),
      makeTag({ name: 'v2.0.0-beta', shortHash: 'def5678', message: 'Beta build' }),
    ]
    expect(filterMergeTags(tags, 'beta').map((t) => t.name)).toEqual(['v2.0.0-beta'])
    expect(filterMergeTags(tags, '1234a').map((t) => t.name)).toEqual(['v1.0.0'])
  })

  it('detects likely commit hash queries and no-commit strategy compatibility', () => {
    expect(isLikelyCommitHashQuery('abcd')).toBe(true)
    expect(isLikelyCommitHashQuery(' a92c41e89 ')).toBe(true)
    expect(isLikelyCommitHashQuery('abc')).toBe(false)
    expect(isLikelyCommitHashQuery('feat/ui')).toBe(false)

    expect(canUseNoCommit('default')).toBe(true)
    expect(canUseNoCommit('no-ff')).toBe(true)
    expect(canUseNoCommit('ff-only')).toBe(false)
    expect(canUseNoCommit('squash')).toBe(false)
  })

  it('sorts conflicted files before other unstaged changes stably', () => {
    const files: StatusFile[] = [
      makeStatusFile({ path: 'b.ts', status: 'M' }),
      makeStatusFile({ path: 'z-conflict.ts', status: 'U' }),
      makeStatusFile({ path: 'a.ts', status: '?' }),
      makeStatusFile({ path: 'a-conflict.ts', status: 'U' }),
    ]

    expect(sortChangesWithConflictsFirst(files).map((f) => f.path)).toEqual([
      'z-conflict.ts',
      'a-conflict.ts',
      'b.ts',
      'a.ts',
    ])
  })
})
