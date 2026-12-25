import { describe, expect, it } from 'vitest'
import type { BranchInfo, CommitFileChange, CommitSummary, WorktreeInfo } from '@/lib/tauri'
import {
  buildCompareDrawerRows,
  buildCompareRefOptions,
  buildCompareSessionKey,
  filterCompareFiles,
  orderCommitsForCompare,
  resolveDefaultBaseBranch,
  summarizeCompareFiles,
} from '../compare-helpers'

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
    commitHash: 'abc1234',
    commitSubject: 'feat: demo',
    worktreePath: null,
    worktreeAgent: null,
    ...overrides,
  }
}

function makeWorktree(overrides: Partial<WorktreeInfo> = {}): WorktreeInfo {
  return {
    path: '/repos/MonoGit',
    rawPath: '/repos/MonoGit',
    name: 'MonoGit',
    head: 'abc1234',
    shortHead: 'abc1234',
    branch: 'main',
    isMain: true,
    isBare: false,
    isDetached: false,
    isLocked: false,
    lockReason: null,
    isPrunable: false,
    pruneReason: null,
    exists: true,
    isDirty: false,
    changeCount: 0,
    agent: 'main',
    ...overrides,
  }
}

function makeCommit(hash: string, authoredAt: number): CommitSummary {
  return {
    hash,
    shortHash: hash.slice(0, 7),
    parents: [],
    authorName: 'DeveloperDawn',
    authorEmail: 'dawn@monogit.local',
    authoredAt,
    subject: `commit ${hash.slice(0, 4)}`,
    body: '',
    refs: [],
  }
}

function makeFile(path: string, additions = 1, deletions = 0): CommitFileChange {
  return {
    path,
    origPath: null,
    status: 'M',
    additions,
    deletions,
  }
}

describe('compare-helpers', () => {
  it('resolves default base branch prioritizing main worktree branch and avoiding excluded ref', () => {
    const branches = [
      makeBranch({ name: 'feat/wt', isCurrent: true }),
      makeBranch({ name: 'master' }),
      makeBranch({ name: 'origin/main', isRemote: true, remoteName: 'origin' }),
    ]
    const worktrees = [makeWorktree({ branch: 'develop', isMain: true })]

    expect(resolveDefaultBaseBranch(branches, worktrees, 'feat/wt')).toBe('develop')
    expect(resolveDefaultBaseBranch(branches, [], 'feat/wt')).toBe('master')
    expect(
      resolveDefaultBaseBranch(
        [makeBranch({ name: 'origin/main', isRemote: true, remoteName: 'origin' })],
        [],
        'feat/wt',
      ),
    ).toBe('origin/main')
    expect(resolveDefaultBaseBranch([makeBranch({ name: 'feat/wt' })], [], 'feat/wt')).toBeNull()
  })

  it('builds compare ref options with locals first, remotes second, and deduped custom refs', () => {
    const opts = buildCompareRefOptions(
      [
        makeBranch({ name: 'origin/main', isRemote: true }),
        makeBranch({ name: 'main' }),
        makeBranch({ name: 'feat/ui' }),
      ],
      ['main', 'HEAD', '0123456789abcdef0123456789abcdef01234567'],
    )

    expect(opts.map((o) => o.value)).toEqual([
      'main',
      'feat/ui',
      'origin/main',
      'HEAD',
      '0123456789abcdef0123456789abcdef01234567',
    ])
    expect(opts[4]?.label).toBe('0123456')
  })

  it('keeps distinct local and remote refs with the same short name', () => {
    const name = 'origin/topic'
    const options = buildCompareRefOptions([
      makeBranch({ name }),
      makeBranch({ name, isRemote: true, remoteName: 'origin' }),
    ])
    expect(options.map((option) => option.value)).toEqual([name, 'refs/remotes/origin/topic'])
  })

  it('isolates compare session cache keys by refs, mode, and -w flag', () => {
    const k1 = buildCompareSessionKey('/repo', 'main', 'feat', 'three-dot', false)
    const k2 = buildCompareSessionKey('/repo', 'main', 'feat', 'two-dot', false)
    const k3 = buildCompareSessionKey('/repo', 'main', 'feat', 'three-dot', true)
    expect(new Set([k1, k2, k3]).size).toBe(3)
  })

  it('orders dual-selected commits chronologically regardless of click order', () => {
    const newest = makeCommit('aaaa111', 300)
    const middle = makeCommit('bbbb222', 200)
    const oldest = makeCommit('cccc333', 100)
    const timeline = [newest, middle, oldest]

    expect(orderCommitsForCompare(newest, oldest, timeline)).toEqual({
      base: oldest,
      head: newest,
    })
    expect(orderCommitsForCompare(oldest, newest, timeline)).toEqual({
      base: oldest,
      head: newest,
    })

    // Equal timestamps fall back cleanly to commit order
    const tieA = makeCommit('1111aaa', 500)
    const tieB = makeCommit('2222bbb', 500)
    expect(orderCommitsForCompare(tieA, tieB, [tieA, tieB])).toEqual({
      base: tieB,
      head: tieA,
    })
  })

  it('filters compare files, builds compressed dir tree preserving indices, and sums stats', () => {
    const files: CommitFileChange[] = [
      { ...makeFile('src/modules/workspace/Compare.tsx', 12, 3), origPath: 'src/old/OldCompare.tsx' },
      makeFile('src/modules/workspace/Helper.ts', 4, 1),
      makeFile('README.md', 2, 0),
    ]

    expect(filterCompareFiles(files, 'oldcompare').map((e) => e.originalIndex)).toEqual([0])
    const allEntries = filterCompareFiles(files, '')
    expect(buildCompareDrawerRows(allEntries, 'flat', new Set())).toHaveLength(3)

    const treeRows = buildCompareDrawerRows(allEntries, 'tree', new Set())
    expect(treeRows[0]).toMatchObject({
      type: 'dir',
      displayName: 'src/modules/workspace',
      fileCount: 2,
      additions: 16,
      deletions: 4,
    })
    expect(summarizeCompareFiles(files)).toEqual({ additions: 18, deletions: 4 })
  })
})
