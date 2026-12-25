import { describe, expect, it } from 'vitest'
import type { BranchInfo, CommitSummary, RepoStatus } from '@/lib/tauri'
import {
  MAX_BRANCH_LOCATE_PAGES,
  buildDefaultMergeCommitMessage,
  canDeleteLocalBranch,
  computeCommitAncestors,
  createBranchRefResolver,
  deriveLocalNameFromRemote,
  partitionBranches,
  resolveBranchTargetCommit,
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

  it('keeps branch names beginning with refs/ distinct from explicit Git refs', () => {
    const local = makeBranch({ name: 'refs/tags/v1' })
    const remote = makeBranch({ name: 'refs/topic', isRemote: true, remoteName: 'refs' })
    const resolve = createBranchRefResolver([local, remote])
    expect(resolve(local)).toBe('refs/heads/refs/tags/v1')
    expect(resolve(remote)).toBe('refs/remotes/refs/topic')
    expect(resolve(makeBranch({ name: 'topic' }))).toBe('topic')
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

  describe('resolveBranchTargetCommit', () => {
    const HASH_MAIN = '1111111111111111111111111111111111111111'
    const HASH_FEAT = '2222222222222222222222222222222222222222'
    const HASH_REMOTE = '3333333333333333333333333333333333333333'
    const HASH_PLAIN = 'abcdef0123456789abcdef0123456789abcdef01'

    it('exports MAX_BRANCH_LOCATE_PAGES capped at 10 pages', () => {
      expect(MAX_BRANCH_LOCATE_PAGES).toBe(10)
    })

    it('matches local branches via head ref and local ref, including slashed names and multiple refs', () => {
      const commits: CommitSummary[] = [
        makeCommit(HASH_MAIN, [HASH_FEAT], [
          { name: 'v0.1.0', kind: 'tag' },
          { name: 'main', kind: 'head' },
          { name: 'origin/main', kind: 'remote' },
        ]),
        makeCommit(HASH_FEAT, [HASH_PLAIN], [
          { name: 'origin/feat/ui', kind: 'remote' },
          { name: 'feat/ui', kind: 'local' },
          { name: 'release/next', kind: 'local' },
        ]),
        makeCommit(HASH_PLAIN, []),
      ]

      expect(resolveBranchTargetCommit(commits, { branchName: 'main' })?.hash).toBe(HASH_MAIN)
      expect(resolveBranchTargetCommit(commits, { branchName: '  feat/ui  ' })?.hash).toBe(
        HASH_FEAT,
      )

      // Prefers `head` ref over `local` ref if both appear across commits
      const commitsWithBoth: CommitSummary[] = [
        makeCommit(HASH_FEAT, [], [{ name: 'feat/ui', kind: 'local' }]),
        makeCommit(HASH_MAIN, [], [{ name: 'feat/ui', kind: 'head' }]),
      ]
      expect(resolveBranchTargetCommit(commitsWithBoth, { branchName: 'feat/ui' })?.hash).toBe(
        HASH_MAIN,
      )
    })

    it('matches remote branches strictly via remote ref when isRemote is true', () => {
      const commits: CommitSummary[] = [
        makeCommit(HASH_MAIN, [HASH_REMOTE], [{ name: 'origin/feat/ui', kind: 'local' }]),
        makeCommit(HASH_REMOTE, [], [
          { name: 'v1.0.0', kind: 'tag' },
          { name: 'origin/feat/ui', kind: 'remote' },
        ]),
      ]

      expect(
        resolveBranchTargetCommit(commits, {
          branchName: 'origin/feat/ui',
          isRemote: true,
        })?.hash,
      ).toBe(HASH_REMOTE)

      // Local lookup does not match a remote-only ref
      const remoteOnlyCommits: CommitSummary[] = [
        makeCommit(HASH_REMOTE, [], [{ name: 'origin/only', kind: 'remote' }]),
      ]
      expect(
        resolveBranchTargetCommit(remoteOnlyCommits, {
          branchName: 'origin/only',
          isRemote: false,
        }),
      ).toBeNull()
    })

    it('matches by short commitHash (BranchInfo.commitHash), prefix, and full 40-char hash with ref priority first', () => {
      const commits: CommitSummary[] = [
        makeCommit(HASH_MAIN, [HASH_PLAIN], [{ name: 'main', kind: 'head' }]),
        makeCommit(HASH_PLAIN, []),
      ]

      // Short hash from `git for-each-ref %(objectname:short)` (7 chars) & case-insensitive hex
      expect(resolveBranchTargetCommit(commits, { commitHash: 'abcdef0' })?.hash).toBe(HASH_PLAIN)
      expect(resolveBranchTargetCommit(commits, { commitHash: '  ABCDEF0123  ' })?.hash).toBe(
        HASH_PLAIN,
      )
      // Full 40-char hash
      expect(resolveBranchTargetCommit(commits, { commitHash: HASH_PLAIN })?.hash).toBe(HASH_PLAIN)

      // Falls back from missing branch ref to commitHash when both are provided
      expect(
        resolveBranchTargetCommit(commits, {
          branchName: 'feat/unlabeled',
          commitHash: 'abcdef0',
        })?.hash,
      ).toBe(HASH_PLAIN)

      // Fresh branch ref on commits takes priority over a stale commitHash
      expect(
        resolveBranchTargetCommit(commits, {
          branchName: 'main',
          commitHash: 'abcdef0',
        })?.hash,
      ).toBe(HASH_MAIN)
    })

    it('returns null when branchName or commitHash is specified and not yet loaded on current page', () => {
      const pageOneCommits: CommitSummary[] = [
        makeCommit(HASH_MAIN, [HASH_FEAT], [{ name: 'main', kind: 'head' }]),
        makeCommit(HASH_FEAT, [], [{ name: 'feat/recent', kind: 'local' }]),
      ]

      expect(
        resolveBranchTargetCommit(pageOneCommits, { branchName: 'feat/deep-branch' }),
      ).toBeNull()
      expect(
        resolveBranchTargetCommit(pageOneCommits, {
          branchName: 'origin/feat/deep-branch',
          isRemote: true,
        }),
      ).toBeNull()
      expect(
        resolveBranchTargetCommit(pageOneCommits, {
          branchName: 'feat/deep-branch',
          commitHash: '9999999',
        }),
      ).toBeNull()
      expect(resolveBranchTargetCommit(pageOneCommits, { commitHash: '9999999' })).toBeNull()
    })

    it('falls back to HEAD (attached and detached) only when neither branchName nor commitHash is specified', () => {
      const attachedCommits: CommitSummary[] = [
        makeCommit(HASH_FEAT, [HASH_MAIN], [{ name: 'feat/ahead', kind: 'local' }]),
        makeCommit(HASH_MAIN, [], [{ name: 'main', kind: 'head' }]),
      ]
      expect(resolveBranchTargetCommit(attachedCommits, {})?.hash).toBe(HASH_MAIN)
      expect(
        resolveBranchTargetCommit(attachedCommits, { branchName: '   ', commitHash: null })?.hash,
      ).toBe(HASH_MAIN)

      const detachedCommits: CommitSummary[] = [
        makeCommit(HASH_FEAT, [HASH_PLAIN], [{ name: 'main', kind: 'local' }]),
        makeCommit(HASH_PLAIN, [], [{ name: 'HEAD', kind: 'head' }]),
      ]
      expect(resolveBranchTargetCommit(detachedCommits, { isDetached: true })?.hash).toBe(
        HASH_PLAIN,
      )

      expect(resolveBranchTargetCommit([], {})).toBeNull()
    })

    it('matches tags by tagName ref first and falls back to commitHash', () => {
      const commits: CommitSummary[] = [
        makeCommit(HASH_MAIN, [HASH_FEAT], [{ name: 'main', kind: 'head' }]),
        makeCommit(HASH_FEAT, [HASH_PLAIN], [{ name: 'v1.0.0', kind: 'tag' }]),
        makeCommit(HASH_PLAIN, []),
      ]

      expect(
        resolveBranchTargetCommit(commits, {
          tagName: 'v1.0.0',
          commitHash: HASH_PLAIN,
        })?.hash,
      ).toBe(HASH_FEAT)

      expect(
        resolveBranchTargetCommit(commits, {
          tagName: 'v0.9.0',
          commitHash: HASH_PLAIN,
        })?.hash,
      ).toBe(HASH_PLAIN)

      expect(
        resolveBranchTargetCommit(commits, {
          tagName: 'v0.9.0',
          commitHash: '9999999',
        }),
      ).toBeNull()
    })
  })
})
