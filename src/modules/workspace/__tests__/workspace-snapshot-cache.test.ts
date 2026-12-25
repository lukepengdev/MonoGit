import { describe, expect, it } from 'vitest'
import type {
  BranchInfo,
  CommitFileChange,
  CommitSummary,
  FileDiff,
  RepoStatus,
  WorktreeInfo,
} from '@/lib/tauri'
import {
  EMPTY_WORKSPACE_SNAPSHOT,
  MAX_CACHED_COMMITS_PER_WORKSPACE,
  MAX_CACHED_DIFF_BYTES,
  MAX_CACHED_WORKSPACES,
  getWorkspaceSnapshot,
  invalidateWorkspaceSnapshot,
  isStructurallyEqual,
  patchWorkspaceSnapshot,
  pruneWorkspaceSnapshots,
  purgeIdleWorkspaceSnapshots,
  trimBackgroundSnapshot,
  type WorkspaceSnapshotMap,
} from '../workspace-snapshot-cache'

function makeStatus(branch: string, ahead = 0): RepoStatus {
  return {
    branch,
    isDetached: false,
    isInitialCommit: false,
    isMerging: false,
    mergeHead: null,
    mergeMessage: null,
    upstream: ahead > 0 ? `origin/${branch}` : null,
    ahead,
    behind: 0,
    staged: [],
    unstaged: [],
  }
}

function makeBranch(name: string, isCurrent = false): BranchInfo {
  return {
    name,
    isCurrent,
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
  }
}

function makeCommit(idx: number): CommitSummary {
  const hash = idx.toString(16).padStart(40, 'a')
  return {
    hash,
    shortHash: hash.slice(-7),
    parents: [],
    authorName: 'DeveloperDawn',
    authorEmail: 'dawn@monogit.dev',
    authoredAt: 1760000000 + idx,
    subject: `commit ${idx}`,
    body: '',
    refs: [],
  }
}

function makeDiff(path: string, byteSize = 512, tooLarge = false): FileDiff {
  return {
    path,
    origPath: null,
    staged: false,
    isUntracked: false,
    isBinary: false,
    tooLarge,
    byteSize,
    additions: 1,
    deletions: 0,
    fileHeader: '',
    hunks: [],
  }
}

function makeWorktree(path: string): WorktreeInfo {
  return {
    path,
    rawPath: path,
    name: path.split('/').pop() || 'wt',
    agent: 'main',
    head: '1111111',
    shortHead: '1111111',
    branch: 'main',
    isMain: true,
    isDetached: false,
    isBare: false,
    isLocked: false,
    lockReason: null,
    isPrunable: false,
    pruneReason: null,
    exists: true,
    changeCount: 0,
    isDirty: false,
  }
}

describe('workspace-snapshot-cache', () => {
  it('compares primitives, arrays, and nested objects structurally (ignoring undefined optional keys)', () => {
    expect(isStructurallyEqual(NaN, NaN)).toBe(true)
    expect(isStructurallyEqual([1, { a: 'x', b: undefined }], [1, { a: 'x' }])).toBe(true)
    expect(isStructurallyEqual({ a: 1 }, { a: 1, b: undefined })).toBe(true)
    expect(isStructurallyEqual({ a: 1 }, { a: 2 })).toBe(false)
    expect(isStructurallyEqual([1, 2], [1, 2, 3])).toBe(false)
    expect(isStructurallyEqual(null, {})).toBe(false)
  })

  it('returns shared empty snapshot when path is null or missing', () => {
    const cache: WorkspaceSnapshotMap = {}
    expect(getWorkspaceSnapshot(cache, null)).toBe(EMPTY_WORKSPACE_SNAPSHOT)
    expect(getWorkspaceSnapshot(cache, '/repos/unknown')).toBe(EMPTY_WORKSPACE_SNAPSHOT)
  })

  it('preserves map reference identity when patched data is structurally identical', () => {
    const first = patchWorkspaceSnapshot(
      {},
      '/repos/a',
      {
        status: makeStatus('main', 3),
        statusLoaded: true,
        branches: [makeBranch('main', true)],
        branchesLoaded: true,
      },
      100,
    )

    const second = patchWorkspaceSnapshot(
      first,
      '/repos/a',
      {
        status: makeStatus('main', 3),
        statusLoaded: true,
        branches: [makeBranch('main', true)],
        branchesLoaded: true,
      },
      999,
    )

    expect(second).toBe(first)
    expect(second['/repos/a'].lastAccessedAt).toBe(100)

    const third = patchWorkspaceSnapshot(
      first,
      '/repos/a',
      {
        status: makeStatus('main', 4),
        statusLoaded: true,
      },
      250,
    )
    expect(third).not.toBe(first)
    expect(third['/repos/a'].status?.ahead).toBe(4)
    expect(third['/repos/a'].lastAccessedAt).toBe(250)
  })

  it('evicts oldest entries beyond MAX_CACHED_WORKSPACES without evicting the patched path', () => {
    let cache: WorkspaceSnapshotMap = {}
    for (let i = 0; i < MAX_CACHED_WORKSPACES; i += 1) {
      cache = patchWorkspaceSnapshot(cache, `/repos/r-${i}`, { statusLoaded: true }, i + 1)
    }
    expect(Object.keys(cache)).toHaveLength(MAX_CACHED_WORKSPACES)

    cache = patchWorkspaceSnapshot(
      cache,
      '/repos/r-newest',
      { statusLoaded: true },
      MAX_CACHED_WORKSPACES + 10,
    )
    expect(Object.keys(cache)).toHaveLength(MAX_CACHED_WORKSPACES)
    expect(cache['/repos/r-0']).toBeUndefined()
    expect(cache['/repos/r-1']).toBeDefined()
    expect(cache['/repos/r-newest']).toBeDefined()
  })

  it('trims oversized diffs and deep commit history on background switch while keeping small snapshots intact', () => {
    const commits = Array.from({ length: MAX_CACHED_COMMITS_PER_WORKSPACE + 25 }, (_, i) =>
      makeCommit(i + 1),
    )
    const droppedSelected = commits[MAX_CACHED_COMMITS_PER_WORKSPACE + 5]
    const files: CommitFileChange[] = [
      { path: 'a.ts', origPath: null, status: 'M', additions: 1, deletions: 0 },
    ]

    const cache = patchWorkspaceSnapshot(
      {},
      '/repos/heavy',
      {
        activeDiff: makeDiff('big.txt', MAX_CACHED_DIFF_BYTES + 1, false),
        commits,
        historyHasMore: false,
        historyNextSkip: commits.length,
        selectedCommit: droppedSelected,
        commitFiles: files,
      },
      100,
    )

    const trimmed = trimBackgroundSnapshot(cache, '/repos/heavy')
    expect(trimmed['/repos/heavy'].activeDiff).toBeNull()
    expect(trimmed['/repos/heavy'].commits).toHaveLength(MAX_CACHED_COMMITS_PER_WORKSPACE)
    expect(trimmed['/repos/heavy'].historyHasMore).toBe(true)
    expect(trimmed['/repos/heavy'].historyNextSkip).toBe(MAX_CACHED_COMMITS_PER_WORKSPACE)
    expect(trimmed['/repos/heavy'].selectedCommit).toBeNull()
    expect(trimmed['/repos/heavy'].commitFiles).toEqual([])

    const smallCache = patchWorkspaceSnapshot(
      {},
      '/repos/small',
      {
        activeDiff: makeDiff('small.txt', 1024, false),
        commits: commits.slice(0, 10),
        selectedCommit: commits[0],
        commitFiles: files,
      },
      200,
    )
    expect(trimBackgroundSnapshot(smallCache, '/repos/small')).toBe(smallCache)
  })

  it('purges heavy inactive payloads while keeping lightweight metadata and active repo intact', () => {
    const commits = Array.from({ length: MAX_CACHED_COMMITS_PER_WORKSPACE + 10 }, (_, i) =>
      makeCommit(i + 1),
    )
    const files: CommitFileChange[] = [
      { path: 'a.ts', origPath: null, status: 'M', additions: 1, deletions: 0 },
    ]

    let cache = patchWorkspaceSnapshot(
      {},
      '/repos/active',
      {
        status: makeStatus('main', 2),
        statusLoaded: true,
        activeDiff: makeDiff('a.ts', 2048),
        commitFiles: files,
      },
      100,
    )
    cache = patchWorkspaceSnapshot(
      cache,
      '/repos/idle',
      {
        status: makeStatus('feat', 1),
        statusLoaded: true,
        branches: [makeBranch('feat', true)],
        branchesLoaded: true,
        worktrees: [makeWorktree('/repos/idle')],
        worktreesLoaded: true,
        activeDiff: makeDiff('b.ts', 2048),
        commits,
        selectedCommit: commits[0],
        commitFiles: files,
      },
      200,
    )

    const purged = purgeIdleWorkspaceSnapshots(cache, '/repos/active')
    expect(purged['/repos/active']).toBe(cache['/repos/active'])
    expect(purged['/repos/idle'].activeDiff).toBeNull()
    expect(purged['/repos/idle'].commitFiles).toEqual([])
    expect(purged['/repos/idle'].commits).toHaveLength(MAX_CACHED_COMMITS_PER_WORKSPACE)
    expect(purged['/repos/idle'].selectedCommit).toEqual(commits[0])
    expect(purged['/repos/idle'].status?.ahead).toBe(1)
    expect(purged['/repos/idle'].branches).toHaveLength(1)
    expect(purged['/repos/idle'].worktrees).toHaveLength(1)

    expect(purgeIdleWorkspaceSnapshots(purged, '/repos/active')).toBe(purged)
  })

  it('prunes closed paths and invalidates missing or removed repositories cleanly', () => {
    let cache = patchWorkspaceSnapshot({}, '/repos/a', { statusLoaded: true }, 1)
    cache = patchWorkspaceSnapshot(cache, '/repos/b', { statusLoaded: true }, 2)
    cache = patchWorkspaceSnapshot(cache, '/repos/c', { statusLoaded: true }, 3)

    const pruned = pruneWorkspaceSnapshots(cache, new Set(['/repos/a', '/repos/c']))
    expect(Object.keys(pruned).sort()).toEqual(['/repos/a', '/repos/c'])
    expect(pruneWorkspaceSnapshots(pruned, new Set(['/repos/a', '/repos/c']))).toBe(pruned)

    const invalidated = invalidateWorkspaceSnapshot(pruned, '/repos/c')
    expect(Object.keys(invalidated)).toEqual(['/repos/a'])
    expect(invalidateWorkspaceSnapshot(invalidated, '/repos/missing')).toBe(invalidated)
  })
})
