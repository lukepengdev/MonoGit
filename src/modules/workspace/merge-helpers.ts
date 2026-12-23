import type { BranchInfo, CommitSummary, MergeStrategy, StatusFile, TagInfo } from '@/lib/tauri'

export interface MergeRequestTarget {
  kind: 'branch' | 'commit' | 'tag'
  ref: string
  displayName: string
  shortHash?: string
  subject?: string
}

export type MergePickerTab = 'commits' | 'branches' | 'tags'

/**
 * 将可用于合并的分支排序：
 * - 常规状态下排除当前检出分支（分离头指针时保留全部分支）
 * - 优先展示未合并的本地分支 -> 未合并的远程分支 -> 已合并分支
 */
export function sortMergeableBranches(
  branches: readonly BranchInfo[],
  isDetached: boolean,
): BranchInfo[] {
  const unmergedLocal: BranchInfo[] = []
  const unmergedRemote: BranchInfo[] = []
  const mergedLocal: BranchInfo[] = []
  const mergedRemote: BranchInfo[] = []

  for (const branch of branches) {
    if (!isDetached && !branch.isRemote && branch.isCurrent) continue
    if (branch.isRemote) {
      if (branch.isMerged) {
        mergedRemote.push(branch)
      } else {
        unmergedRemote.push(branch)
      }
    } else if (branch.isMerged) {
      mergedLocal.push(branch)
    } else {
      unmergedLocal.push(branch)
    }
  }

  return [...unmergedLocal, ...unmergedRemote, ...mergedLocal, ...mergedRemote]
}

/** 按提交说明、完整/短哈希、作者或分支引用过滤候选提交节点 */
export function filterMergeCandidates(
  commits: readonly CommitSummary[],
  query: string,
): CommitSummary[] {
  const trimmed = query.trim().toLowerCase()
  if (!trimmed) return [...commits]
  return commits.filter(
    (c) =>
      c.subject.toLowerCase().includes(trimmed) ||
      c.shortHash.toLowerCase().includes(trimmed) ||
      c.hash.toLowerCase().startsWith(trimmed) ||
      c.authorName.toLowerCase().includes(trimmed) ||
      c.authorEmail.toLowerCase().includes(trimmed) ||
      c.refs.some((r) => r.name.toLowerCase().includes(trimmed)),
  )
}

/** 按分支名、提交哈希或最近提交摘要过滤分支列表 */
export function filterMergeBranches(
  branches: readonly BranchInfo[],
  query: string,
): BranchInfo[] {
  const trimmed = query.trim().toLowerCase()
  if (!trimmed) return [...branches]
  return branches.filter(
    (b) =>
      b.name.toLowerCase().includes(trimmed) ||
      b.commitHash.toLowerCase().startsWith(trimmed) ||
      b.commitSubject.toLowerCase().includes(trimmed),
  )
}

/** 按标签名、目标提交哈希或标签附注过滤标签列表 */
export function filterMergeTags(tags: readonly TagInfo[], query: string): TagInfo[] {
  const trimmed = query.trim().toLowerCase()
  if (!trimmed) return [...tags]
  return tags.filter(
    (t) =>
      t.name.toLowerCase().includes(trimmed) ||
      t.shortHash.toLowerCase().startsWith(trimmed) ||
      t.commitHash.toLowerCase().startsWith(trimmed) ||
      t.message.toLowerCase().includes(trimmed),
  )
}

/** 判断检索词是否像 Git 提交哈希（用于按精确哈希兜底补全候选提交） */
export function isLikelyCommitHashQuery(query: string): boolean {
  const trimmed = query.trim()
  return trimmed.length >= 4 && trimmed.length <= 64 && /^[0-9a-fA-F]+$/.test(trimmed)
}

/** 仅 default 与 no-ff 合并策略允许启用「合并但不自动提交 (--no-commit)」 */
export function canUseNoCommit(strategy: MergeStrategy): boolean {
  return strategy === 'default' || strategy === 'no-ff'
}

/** 稳定将未解决冲突文件 (`status === 'U'`) 排在未暂存变更列表最前方 */
export function sortChangesWithConflictsFirst(files: readonly StatusFile[]): StatusFile[] {
  if (files.length <= 1) return [...files]
  const conflicts: StatusFile[] = []
  const others: StatusFile[] = []
  for (const file of files) {
    if (file.status === 'U') {
      conflicts.push(file)
    } else {
      others.push(file)
    }
  }
  return [...conflicts, ...others]
}
