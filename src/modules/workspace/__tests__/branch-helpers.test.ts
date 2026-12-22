import { describe, expect, it } from 'vitest'
import type { BranchInfo, CommitSummary, RepoStatus } from '@/lib/tauri'
import {
  buildDefaultMergeCommitMessage,
  canDeleteLocalBranch,
  computeCommitAncestors,
  deriveLocalNameFromRemote,
  partitionBranches,
  resolveHeadCommitHash,
  validateBranchNameClient,
} from '../branch-helpers'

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

function makeCommit(
  hash: string,
  parents: string[],
  refs: CommitSummary['refs'] = [],
): CommitSummary {
  return {
    hash,
    shortHash: hash.slice(0, 7),
    parents,
    authorName: 'DeveloperDawn',
    authorEmail: 'dawn@monogit.dev',
    authoredAt: 1760000000,
    subject: `commit ${hash.slice(0, 4)}`,
    body: '',
    refs,
  }
}

describe('branch-helpers', () => {
  it('validates git branch names identically to Rust backend rules', () => {
    expect(validateBranchNameClient('main')).toEqual({ valid: true, reason: null })
    expect(validateBranchNameClient('feat/branch-crud')).toEqual({ valid: true, reason: null })
    expect(validateBranchNameClient('fix/v1.0.2')).toEqual({ valid: true, reason: null })

    expect(validateBranchNameClient('   ')).toEqual({ valid: false, reason: 'empty' })
    expect(validateBranchNameClient('--bad')).toEqual({ valid: false, reason: 'syntax' })
    expect(validateBranchNameClient('/leading')).toEqual({ valid: false, reason: 'syntax' })
    expect(validateBranchNameClient('trailing/')).toEqual({ valid: false, reason: 'syntax' })
    expect(validateBranchNameClient('feat..main')).toEqual({ valid: false, reason: 'syntax' })
    expect(validateBranchNameClient('feat.lock')).toEqual({ valid: false, reason: 'syntax' })
    expect(validateBranchNameClient('@')).toEqual({ valid: false, reason: 'syntax' })
    expect(validateBranchNameClient('feat@{0}')).toEqual({ valid: false, reason: 'syntax' })
    expect(validateBranchNameClient('bad name')).toEqual({ valid: false, reason: 'chars' })
    expect(validateBranchNameClient('bad~1')).toEqual({ valid: false, reason: 'chars' })
  })

  it('derives local branch names from remote refs including slashed remotes', () => {
    expect(deriveLocalNameFromRemote('origin/feat/ui', 'origin')).toBe('feat/ui')
    expect(deriveLocalNameFromRemote('upstream-fork/release/0.2', 'upstream-fork')).toBe('release/0.2')
    expect(deriveLocalNameFromRemote('origin/main')).toBe('main')
  })

  it('partitions local, remote, and current branches', () => {
    const branches = [
      makeBranch({ name: 'main', isCurrent: true }),
      makeBranch({ name: 'feat/ui' }),
      makeBranch({ name: 'origin/main', isRemote: true, remoteName: 'origin' }),
    ]
    const partitioned = partitionBranches(branches)
    expect(partitioned.current?.name).toBe('main')
    expect(partitioned.local.map((b) => b.name)).toEqual(['main', 'feat/ui'])
    expect(partitioned.remote.map((b) => b.name)).toEqual(['origin/main'])
  })

  it('resolves HEAD and computes reachable commit ancestors', () => {
    const commits: CommitSummary[] = [
      makeCommit('aaaa1111', ['bbbb2222'], [{ name: 'main', kind: 'head' }]),
      makeCommit('cccc3333', ['dddd4444'], [{ name: 'feat/other', kind: 'local' }]),
      makeCommit('bbbb2222', ['dddd4444']),
      makeCommit('dddd4444', []),
    ]
    const head = resolveHeadCommitHash(commits, 'main', false)
    expect(head).toBe('aaaa1111')

    const ancestors = computeCommitAncestors(commits, head)
    expect(ancestors.has('aaaa1111')).toBe(true)
    expect(ancestors.has('bbbb2222')).toBe(true)
    expect(ancestors.has('dddd4444')).toBe(true)
    expect(ancestors.has('cccc3333')).toBe(false)
  })

  it('enforces local branch deletion protection for current and worktree branches', () => {
    expect(canDeleteLocalBranch(makeBranch({ isCurrent: true }), '/repo')).toEqual({
      allowed: false,
      reason: 'current',
    })
    expect(
      canDeleteLocalBranch(makeBranch({ worktreePath: '/repo/.codex/wt1' }), '/repo'),
    ).toEqual({
      allowed: false,
      reason: 'worktree',
    })
    expect(canDeleteLocalBranch(makeBranch({ name: 'fix/old' }), '/repo')).toEqual({
      allowed: true,
      reason: null,
    })
  })

  it('builds merge commit message from MERGE_MSG or falls back to MERGE_HEAD', () => {
    const statusWithMsg: RepoStatus = {
      branch: 'main',
      isDetached: false,
      isInitialCommit: false,
      isMerging: true,
      mergeHead: '1234567890abcdef',
      mergeMessage: "Merge branch 'feat/ui'",
      upstream: null,
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
    }
    expect(buildDefaultMergeCommitMessage(statusWithMsg)).toBe("Merge branch 'feat/ui'")
    expect(
      buildDefaultMergeCommitMessage({
        ...statusWithMsg,
        mergeMessage: null,
      }),
    ).toBe('Merge 1234567 into main')
  })
})
