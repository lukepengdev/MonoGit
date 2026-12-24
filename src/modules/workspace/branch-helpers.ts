import type { BranchInfo, CommitSummary, RepoStatus } from '@/lib/tauri'

export type BranchValidationReason = 'empty' | 'syntax' | 'chars' | null

export interface BranchValidationResult {
  valid: boolean
  reason: BranchValidationReason
}

/** 校验本地分支名是否符合 Git ref-format 安全规则（与 Rust 后端 `validate_branch_name` 对齐）。 */
export function validateBranchNameClient(name: string): BranchValidationResult {
  const trimmed = name.trim()
  if (!trimmed) {
    return { valid: false, reason: 'empty' }
  }
  if (
    trimmed === '@' ||
    trimmed.startsWith('-') ||
    trimmed.startsWith('/') ||
    trimmed.endsWith('/') ||
    trimmed.endsWith('.') ||
    trimmed.endsWith('.lock') ||
    trimmed.includes('..') ||
    trimmed.includes('@{') ||
    trimmed.includes('//')
  ) {
    return { valid: false, reason: 'syntax' }
  }

  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i)
    const ch = trimmed[i]
    if (
      code <= 0x1f ||
      code === 0x7f ||
      /\s/.test(ch) ||
      ch === '~' ||
      ch === '^' ||
      ch === ':' ||
      ch === '?' ||
      ch === '*' ||
      ch === '[' ||
      ch === '\\'
    ) {
      return { valid: false, reason: 'chars' }
    }
  }

  return { valid: true, reason: null }
}

/** 从远程分支短名（如 `origin/feat/ui`）提取默认本地分支名（`feat/ui`）。 */
export function deriveLocalNameFromRemote(
  remoteBranchName: string,
  remoteName?: string | null,
): string {
  const trimmed = remoteBranchName.trim()
  if (!trimmed) return ''
  if (remoteName && trimmed.startsWith(`${remoteName}/`)) {
    return trimmed.slice(remoteName.length + 1)
  }
  const slashIdx = trimmed.indexOf('/')
  return slashIdx === -1 ? trimmed : trimmed.slice(slashIdx + 1)
}

/** 展开与完整引用或本地分支同名的分支，保留普通分支的短名。 */
export function createBranchRefResolver(branches: readonly BranchInfo[]) {
  const local = new Set(branches.filter((b) => !b.isRemote).map((b) => b.name))
  return (branch: BranchInfo) => {
    if (branch.name.startsWith('refs/') || (branch.isRemote && local.has(branch.name))) {
      return branch.isRemote ? `refs/remotes/${branch.name}` : `refs/heads/${branch.name}`
    }
    return branch.name
  }
}

/** 将分支列表拆分为本地分支、远程分支与当前所在分支。 */
export function partitionBranches(branches: readonly BranchInfo[]): {
  local: BranchInfo[]
  remote: BranchInfo[]
  current: BranchInfo | null
} {
  const local: BranchInfo[] = []
  const remote: BranchInfo[] = []
  let current: BranchInfo | null = null

  for (const branch of branches) {
    if (branch.isRemote) {
      remote.push(branch)
    } else {
      local.push(branch)
      if (branch.isCurrent) {
        current = branch
      }
    }
  }

  return { local, remote, current }
}

/** 在已加载的提交历史中定位当前 HEAD 对应的完整提交哈希。 */
export function resolveHeadCommitHash(
  commits: readonly CommitSummary[],
  currentBranch: string | null,
  isDetached: boolean,
): string | null {
  for (const commit of commits) {
    for (const ref of commit.refs) {
      if (ref.kind === 'head') {
        if (isDetached || !currentBranch || ref.name === currentBranch || ref.name === 'HEAD') {
          return commit.hash
        }
      }
    }
  }

  if (!isDetached && currentBranch) {
    for (const commit of commits) {
      if (commit.refs.some((r) => r.kind === 'local' && r.name === currentBranch)) {
        return commit.hash
      }
    }
  }

  return null
}

/** 基于已加载提交的父子关系图，计算指定 HEAD 哈希的可达祖先集合（含 HEAD 自身）。 */
export function computeCommitAncestors(
  commits: readonly CommitSummary[],
  headHash: string | null,
): Set<string> {
  const ancestors = new Set<string>()
  if (!headHash) return ancestors

  const byHash = new Map<string, CommitSummary>()
  for (const commit of commits) {
    byHash.set(commit.hash, commit)
  }

  const queue: string[] = [headHash]
  while (queue.length > 0) {
    const hash = queue.shift()
    if (!hash || ancestors.has(hash)) continue
    ancestors.add(hash)
    const node = byHash.get(hash)
    if (!node) continue
    for (const parentHash of node.parents) {
      if (!ancestors.has(parentHash)) {
        queue.push(parentHash)
      }
    }
  }

  return ancestors
}

/** 判断本地分支是否允许删除（当前检出分支或任意已有 Worktree 占用均拦截）。 */
export function canDeleteLocalBranch(
  branch: BranchInfo,
  activeWorktreePath: string | null,
): { allowed: boolean; reason: 'current' | 'worktree' | null } {
  if (branch.isCurrent) {
    return { allowed: false, reason: 'current' }
  }
  if (branch.worktreePath) {
    if (activeWorktreePath && branch.worktreePath === activeWorktreePath) {
      return { allowed: false, reason: 'current' }
    }
    return { allowed: false, reason: 'worktree' }
  }
  return { allowed: true, reason: null }
}

/** 当工作区处于 `MERGE_HEAD` 状态时提取或生成默认的合并提交说明。 */
export function buildDefaultMergeCommitMessage(status: RepoStatus): string {
  const raw = status.mergeMessage?.trim()
  if (raw) return raw
  const shortHead = status.mergeHead ? status.mergeHead.slice(0, 7) : 'HEAD'
  const branch = status.branch?.trim() || 'HEAD'
  return `Merge ${shortHead} into ${branch}`
}

/** 切换或定位分支时自动向后分页检索目标提交的最大页数上限（10 页 / 1000 条提交，守住 < 200 MB 内存红线）。 */
export const MAX_BRANCH_LOCATE_PAGES = 10

export interface BranchCommitTarget {
  branchName?: string | null
  tagName?: string | null
  isRemote?: boolean
  commitHash?: string | null
  isDetached?: boolean
}

/** 按「标签引用 / 分支引用 -> 提交哈希（含短哈希前缀）-> 默认 HEAD」优先级在已加载提交列表中定位目标提交。 */
export function resolveBranchTargetCommit(
  commits: readonly CommitSummary[],
  target: BranchCommitTarget,
): CommitSummary | null {
  if (commits.length === 0) return null

  const tagName = target.tagName?.trim() ?? ''
  const branchName = target.branchName?.trim() ?? ''
  const rawCommitHash = target.commitHash?.trim() ?? ''

  if (tagName) {
    const tagMatch = commits.find((commit) =>
      commit.refs.some((ref) => ref.kind === 'tag' && ref.name === tagName),
    )
    if (tagMatch) return tagMatch
  }

  if (branchName) {
    if (target.isRemote) {
      const remoteMatch = commits.find((commit) =>
        commit.refs.some((ref) => ref.kind === 'remote' && ref.name === branchName),
      )
      if (remoteMatch) return remoteMatch
    } else {
      const headMatch = commits.find((commit) =>
        commit.refs.some((ref) => ref.kind === 'head' && ref.name === branchName),
      )
      if (headMatch) return headMatch

      const localMatch = commits.find((commit) =>
        commit.refs.some((ref) => ref.kind === 'local' && ref.name === branchName),
      )
      if (localMatch) return localMatch
    }
  }

  if (rawCommitHash.length >= 4) {
    const normalizedHash = rawCommitHash.toLowerCase()
    const hashMatch = commits.find((commit) => {
      const fullHash = commit.hash.toLowerCase()
      const shortHash = commit.shortHash.toLowerCase()
      return (
        fullHash === normalizedHash ||
        shortHash === normalizedHash ||
        fullHash.startsWith(normalizedHash)
      )
    })
    if (hashMatch) return hashMatch
  }

  if (tagName || branchName || rawCommitHash) {
    return null
  }

  const headHash = resolveHeadCommitHash(commits, null, Boolean(target.isDetached))
  if (!headHash) return null
  return commits.find((commit) => commit.hash === headHash) ?? null
}
