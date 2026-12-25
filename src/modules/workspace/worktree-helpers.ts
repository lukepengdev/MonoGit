import type { WorktreeInfo } from '@/lib/tauri'

/** 将分支名或工作树名称清洗为适合目录名的短标识。 */
export function sanitizeWorktreeSlug(input: string): string {
  const cleaned = input
    .trim()
    .replace(/[/\\:\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned || 'wt'
}

/** 基于主仓库目录推荐同级 `*-worktrees/<slug>` 默认路径。 */
export function suggestWorktreePath(mainRepoPath: string, nameOrBranch: string): string {
  const normalized = mainRepoPath.replace(/[/\\]+$/, '')
  const sep = normalized.includes('\\') && !normalized.includes('/') ? '\\' : '/'
  const parts = normalized.split(/[/\\]/).filter(Boolean)
  const repoName = parts[parts.length - 1] ?? 'repo'
  const parentParts = parts.slice(0, -1)
  const hasLeadingSlash = normalized.startsWith('/')
  const parentPath =
    (hasLeadingSlash ? '/' : '') + parentParts.join(sep)
  const slug = sanitizeWorktreeSlug(nameOrBranch)
  const baseDir = parentPath
    ? `${parentPath}${sep}${repoName}-worktrees`
    : `${repoName}-worktrees`
  return `${baseDir}${sep}${slug}`
}

/** 生成顶栏 Worktree 胶囊展示的紧凑标题。 */
export function formatWorktreeShortLabel(wt: Pick<WorktreeInfo, 'agent' | 'name' | 'branch' | 'shortHead' | 'isMain' | 'isDetached'>): string {
  if (wt.isMain) {
    return wt.name
  }
  if (wt.agent === 'codex') {
    return `Codex · ${wt.name}`
  }
  if (wt.branch) {
    return wt.name
  }
  return `${wt.name} · ${wt.shortHead}`
}

export type WorktreeFilter = 'all' | 'agent' | 'dirty'

export const WORKTREE_FILTERS: readonly WorktreeFilter[] = ['all', 'agent', 'dirty']

/** 将工作树完整路径拆分为次级父路径前缀与高亮末级目录名。 */
export function splitWorktreePath(fullPath: string): { parent: string; name: string } {
  const trimmed = fullPath.trim()
  if (!trimmed) return { parent: '', name: '' }
  const normalized = trimmed.replace(/[/\\]+$/, '') || trimmed
  const slashIdx = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'))
  if (slashIdx < 0) {
    return { parent: '', name: normalized }
  }
  const parent = normalized.slice(0, slashIdx + 1)
  const name = normalized.slice(slashIdx + 1)
  if (!name) {
    return { parent: '', name: normalized }
  }
  return { parent, name }
}

/** 统计工作树筛选分段数量。 */
export function countWorktreeFilters(
  worktrees: readonly WorktreeInfo[],
): Record<WorktreeFilter, number> {
  let agent = 0
  let dirty = 0
  for (const wt of worktrees) {
    if (!wt.isMain) agent += 1
    if (wt.isDirty || wt.changeCount > 0) dirty += 1
  }
  return {
    all: worktrees.length,
    agent,
    dirty,
  }
}

/** 按选定条件筛选工作树列表。 */
export function filterWorktrees(
  worktrees: readonly WorktreeInfo[],
  filter: WorktreeFilter,
): WorktreeInfo[] {
  if (filter === 'agent') {
    return worktrees.filter((wt) => !wt.isMain)
  }
  if (filter === 'dirty') {
    return worktrees.filter((wt) => wt.isDirty || wt.changeCount > 0)
  }
  return [...worktrees]
}

/** 判断工作树是否支持打开全幅未提交变更审阅。 */
export function canReviewWorktreeChanges(
  wt: Pick<WorktreeInfo, 'exists' | 'isBare' | 'isPrunable'>,
): boolean {
  return wt.exists && !wt.isPrunable && !wt.isBare
}

/**
 * 解析工作树变更审阅顶栏展示的分支标签：
 * Rust `repo_status` 在分离头指针时返回空串，需优先用 `status.branch` 非空值，否则回落到工作树标识。
 */
export function resolveWorktreeReviewBranchLabel(
  statusBranch: string | null | undefined,
  fallbackBranchLabel: string,
): string {
  const trimmedStatus = statusBranch?.trim()
  if (trimmedStatus) return trimmedStatus
  const trimmedFallback = fallbackBranchLabel.trim()
  return trimmedFallback || 'HEAD'
}

/** 判断工作树是否允许执行锁定 / 解锁操作。 */
export function canLockOrUnlockWorktree(
  wt: Pick<WorktreeInfo, 'isMain' | 'isBare' | 'isLocked' | 'exists' | 'isPrunable'>,
): boolean {
  if (wt.isMain || wt.isBare) return false
  return wt.isLocked || (wt.exists && !wt.isPrunable)
}

/** 判断工作树是否支持一键合入主工作树。 */
export function canMergeWorktreeToMain(
  wt: Pick<WorktreeInfo, 'isMain' | 'isBare' | 'isPrunable' | 'exists' | 'isDetached' | 'branch'>,
  mainWt?: Pick<WorktreeInfo, 'branch' | 'isDetached'> | null,
): boolean {
  if (wt.isMain || wt.isBare || wt.isPrunable || !wt.exists || wt.isDetached || !wt.branch) {
    return false
  }
  if (mainWt?.isDetached) return false
  if (mainWt?.branch && mainWt.branch === wt.branch) return false
  return true
}

export type WorktreeMergeBlockReason =
  | 'detached'
  | 'main-detached'
  | 'locked'
  | 'source-dirty'
  | 'main-dirty'

/** 校验工作树合入主分支前的阻断状态。 */
export function getWorktreeMergeBlockReason(params: {
  target: Pick<WorktreeInfo, 'isDetached' | 'branch' | 'isLocked' | 'isDirty' | 'changeCount'>
  mainWorktree?: Pick<WorktreeInfo, 'isDetached' | 'branch' | 'isDirty' | 'changeCount'> | null
  removeWorktree: boolean
}): WorktreeMergeBlockReason | null {
  const { target, mainWorktree, removeWorktree } = params
  if (target.isDetached || !target.branch) return 'detached'
  if (mainWorktree && (mainWorktree.isDetached || !mainWorktree.branch)) return 'main-detached'
  if (removeWorktree && target.isLocked) return 'locked'
  if (target.isDirty || target.changeCount > 0) return 'source-dirty'
  if (mainWorktree && (mainWorktree.isDirty || mainWorktree.changeCount > 0)) return 'main-dirty'
  return null
}

/** 为 Worktree 压缩合入生成默认提交说明。 */
export function formatDefaultSquashMessage(branchName: string | null | undefined): string {
  const trimmed = branchName?.trim()
  return trimmed ? `chore: squash merge ${trimmed}` : ''
}
