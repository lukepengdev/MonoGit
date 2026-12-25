import type {
  BranchInfo,
  CommitFileChange,
  CommitSummary,
  FileDiff,
  RemoteInfo,
  RepoGitConfig,
  RepoStatus,
  StashEntry,
  StatusFile,
  TagInfo,
  WorktreeInfo,
} from '@/lib/tauri'

export const MAX_CACHED_WORKSPACES = 16
export const MAX_CACHED_COMMITS_PER_WORKSPACE = 200
export const MAX_CACHED_DIFF_BYTES = 256 * 1024

export interface WorkspaceSnapshot {
  status: RepoStatus | null
  statusLoaded: boolean
  selectedFile: StatusFile | null
  activeDiff: FileDiff | null
  activeDiffIgnoreWhitespace: boolean
  branches: BranchInfo[]
  branchesLoaded: boolean
  tags: TagInfo[]
  tagsLoaded: boolean
  remotes: RemoteInfo[]
  remotesLoaded: boolean
  stashes: StashEntry[]
  stashesLoaded: boolean
  worktrees: WorktreeInfo[]
  worktreesLoaded: boolean
  gitConfig: RepoGitConfig | null
  gitConfigLoaded: boolean
  commits: CommitSummary[]
  historyHasMore: boolean
  historyNextSkip: number
  historyCurrentOnly: boolean
  historyLoaded: boolean
  selectedCommit: CommitSummary | null
  commitFiles: CommitFileChange[]
  lastAccessedAt: number
}

export type WorkspaceSnapshotMap = Record<string, WorkspaceSnapshot>

const EMPTY_BRANCHES: BranchInfo[] = []
const EMPTY_TAGS: TagInfo[] = []
const EMPTY_REMOTES: RemoteInfo[] = []
const EMPTY_STASHES: StashEntry[] = []
const EMPTY_WORKTREES: WorktreeInfo[] = []
const EMPTY_COMMITS: CommitSummary[] = []
const EMPTY_COMMIT_FILES: CommitFileChange[] = []

export const EMPTY_WORKSPACE_SNAPSHOT: WorkspaceSnapshot = {
  status: null,
  statusLoaded: false,
  selectedFile: null,
  activeDiff: null,
  activeDiffIgnoreWhitespace: false,
  branches: EMPTY_BRANCHES,
  branchesLoaded: false,
  tags: EMPTY_TAGS,
  tagsLoaded: false,
  remotes: EMPTY_REMOTES,
  remotesLoaded: false,
  stashes: EMPTY_STASHES,
  stashesLoaded: false,
  worktrees: EMPTY_WORKTREES,
  worktreesLoaded: false,
  gitConfig: null,
  gitConfigLoaded: false,
  commits: EMPTY_COMMITS,
  historyHasMore: false,
  historyNextSkip: 0,
  historyCurrentOnly: false,
  historyLoaded: false,
  selectedCommit: null,
  commitFiles: EMPTY_COMMIT_FILES,
  lastAccessedAt: 0,
}

/** 递归比较纯数据快照字段，避免静默刷新返回相同数据时触发多余重渲染。 */
export function isStructurallyEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
    return false
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!isStructurallyEqual(a[i], b[i])) return false
    }
    return true
  }
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) {
    return false
  }
  const objA = a as Record<string, unknown>
  const objB = b as Record<string, unknown>
  const keysA = Object.keys(objA)
  const keysB = Object.keys(objB)
  for (const key of keysA) {
    const valA = objA[key]
    if (valA === undefined) continue
    if (!Object.prototype.hasOwnProperty.call(objB, key) || !isStructurallyEqual(valA, objB[key])) {
      return false
    }
  }
  for (const key of keysB) {
    const valB = objB[key]
    if (valB === undefined) continue
    if (!Object.prototype.hasOwnProperty.call(objA, key) || objA[key] === undefined) {
      return false
    }
  }
  return true
}

/** 按路径读取工作区快照；未命中时返回共享只读空快照以保持引用稳定。 */
export function getWorkspaceSnapshot(
  cache: WorkspaceSnapshotMap,
  repoPath: string | null,
): WorkspaceSnapshot {
  if (!repoPath) return EMPTY_WORKSPACE_SNAPSHOT
  return cache[repoPath] ?? EMPTY_WORKSPACE_SNAPSHOT
}

/** 局部更新指定路径的工作区快照；内容完全一致时原样返回以跳过渲染，超限时按 LRU 淘汰。 */
export function patchWorkspaceSnapshot(
  cache: WorkspaceSnapshotMap,
  repoPath: string,
  patch: Partial<WorkspaceSnapshot>,
  now = Date.now(),
): WorkspaceSnapshotMap {
  if (!repoPath) return cache
  const existing = cache[repoPath]
  const base = existing ?? EMPTY_WORKSPACE_SNAPSHOT

  let changed = !existing
  const merged: WorkspaceSnapshot = { ...base }

  for (const key of Object.keys(patch) as (keyof WorkspaceSnapshot)[]) {
    const nextVal = patch[key]
    if (nextVal === undefined) continue
    if (!isStructurallyEqual(base[key], nextVal)) {
      changed = true
    }
    ;(merged as unknown as Record<string, unknown>)[key] = nextVal
  }

  if (!changed) {
    return cache
  }

  merged.lastAccessedAt = patch.lastAccessedAt ?? now
  const next: WorkspaceSnapshotMap = { ...cache, [repoPath]: merged }

  const keys = Object.keys(next)
  if (keys.length > MAX_CACHED_WORKSPACES) {
    const evictable = keys
      .filter((key) => key !== repoPath)
      .sort((a, b) => next[a].lastAccessedAt - next[b].lastAccessedAt)
    let excess = keys.length - MAX_CACHED_WORKSPACES
    for (const key of evictable) {
      if (excess <= 0) break
      delete next[key]
      excess -= 1
    }
  }

  return next
}

/** 切离仓库时裁剪超限 Diff 与过深提交页，控制后台工作区内存占用。 */
export function trimBackgroundSnapshot(
  cache: WorkspaceSnapshotMap,
  repoPath: string | null,
): WorkspaceSnapshotMap {
  if (!repoPath) return cache
  const entry = cache[repoPath]
  if (!entry) return cache

  const diffTooLarge = Boolean(
    entry.activeDiff &&
      (entry.activeDiff.tooLarge || entry.activeDiff.byteSize > MAX_CACHED_DIFF_BYTES),
  )
  const commitsTooLong = entry.commits.length > MAX_CACHED_COMMITS_PER_WORKSPACE
  if (!diffTooLarge && !commitsTooLong) return cache

  const trimmedCommits = commitsTooLong
    ? entry.commits.slice(0, MAX_CACHED_COMMITS_PER_WORKSPACE)
    : entry.commits
  const keepSelectedCommit =
    !commitsTooLong ||
    !entry.selectedCommit ||
    trimmedCommits.some((commit) => commit.hash === entry.selectedCommit!.hash)

  return {
    ...cache,
    [repoPath]: {
      ...entry,
      activeDiff: diffTooLarge ? null : entry.activeDiff,
      commits: trimmedCommits,
      historyHasMore: commitsTooLong ? true : entry.historyHasMore,
      historyNextSkip: commitsTooLong ? MAX_CACHED_COMMITS_PER_WORKSPACE : entry.historyNextSkip,
      selectedCommit: keepSelectedCommit ? entry.selectedCommit : null,
      commitFiles: keepSelectedCommit ? entry.commitFiles : EMPTY_COMMIT_FILES,
    },
  }
}

/** 窗口退居后台时释放非当前仓库的重型 Diff 与文件列表缓存，保留轻量侧栏与状态元数据。 */
export function purgeIdleWorkspaceSnapshots(
  cache: WorkspaceSnapshotMap,
  keepActivePath: string | null,
): WorkspaceSnapshotMap {
  let next: WorkspaceSnapshotMap | null = null

  for (const [path, entry] of Object.entries(cache)) {
    if (path === keepActivePath) continue
    const hasDiff = entry.activeDiff !== null
    const hasCommitFiles = entry.commitFiles.length > 0
    const commitsTooLong = entry.commits.length > MAX_CACHED_COMMITS_PER_WORKSPACE
    if (!hasDiff && !hasCommitFiles && !commitsTooLong) continue

    const trimmedCommits = commitsTooLong
      ? entry.commits.slice(0, MAX_CACHED_COMMITS_PER_WORKSPACE)
      : entry.commits
    const keepSelectedCommit =
      !commitsTooLong ||
      !entry.selectedCommit ||
      trimmedCommits.some((commit) => commit.hash === entry.selectedCommit!.hash)

    if (!next) next = { ...cache }
    next[path] = {
      ...entry,
      activeDiff: null,
      commitFiles: EMPTY_COMMIT_FILES,
      commits: trimmedCommits,
      historyHasMore: commitsTooLong ? true : entry.historyHasMore,
      historyNextSkip: commitsTooLong ? MAX_CACHED_COMMITS_PER_WORKSPACE : entry.historyNextSkip,
      selectedCommit: keepSelectedCommit ? entry.selectedCommit : null,
    }
  }

  return next ?? cache
}

/** 剔除已关闭且不再被引用的仓库路径快照。 */
export function pruneWorkspaceSnapshots(
  cache: WorkspaceSnapshotMap,
  keepPaths: ReadonlySet<string>,
): WorkspaceSnapshotMap {
  let next: WorkspaceSnapshotMap | null = null
  for (const path of Object.keys(cache)) {
    if (keepPaths.has(path)) continue
    if (!next) next = { ...cache }
    delete next[path]
  }
  return next ?? cache
}

/** 移除或失效仓库时立即清除其对应快照。 */
export function invalidateWorkspaceSnapshot(
  cache: WorkspaceSnapshotMap,
  repoPath: string | null,
): WorkspaceSnapshotMap {
  if (!repoPath || !(repoPath in cache)) return cache
  const next = { ...cache }
  delete next[repoPath]
  return next
}
