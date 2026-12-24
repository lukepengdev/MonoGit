import type { BranchInfo, RebasePreview, RebaseProgress } from '@/lib/tauri'

export interface RebaseRequestTarget {
  kind: 'branch' | 'commit'
  ref: string
  displayName: string
  shortHash?: string
}

export type RebaseBlockReason =
  | 'in-progress'
  | 'detached'
  | 'same-head'
  | 'already-ancestor'
  | 'dirty'

/** 判断分支名是否为受保护的默认主分支（与后端 `is_protected_branch_name` 保持严格一致）。 */
export function isProtectedBranchName(name: string | null | undefined): boolean {
  if (!name) return false
  const trimmed = name.trim()
  const short = trimmed.startsWith('refs/heads/')
    ? trimmed.slice('refs/heads/'.length)
    : trimmed
  return short === 'main' || short === 'master'
}

/** 判断本地分支（或其跟踪的远端目标分支）是否属于受保护主分支。 */
export function isProtectedPushBranch(
  branch: Pick<BranchInfo, 'name' | 'upstream'>,
): boolean {
  if (isProtectedBranchName(branch.name)) return true
  if (!branch.upstream) return false
  const slashIdx = branch.upstream.indexOf('/')
  if (slashIdx <= 0) return false
  const remoteBranch = branch.upstream.slice(slashIdx + 1)
  return isProtectedBranchName(remoteBranch)
}

/** 计算变基弹窗当前的阻断原因（返回 null 表示满足放行条件）。 */
export function getRebaseBlockReason(params: {
  preview: RebasePreview | null
  autostash: boolean
  isDetached: boolean
  hasInProgressOp: boolean
}): RebaseBlockReason | null {
  if (params.hasInProgressOp) return 'in-progress'
  if (params.isDetached || params.preview?.isDetached) return 'detached'
  if (!params.preview) return null
  if (params.preview.isSameAsHead) return 'same-head'
  if (params.preview.isAlreadyAncestor) return 'already-ancestor'
  if (params.preview.dirtyCount > 0 && !params.autostash) return 'dirty'
  return null
}

/** 校验变基弹窗是否允许提交。 */
export function canSubmitRebase(params: {
  preview: RebasePreview | null
  autostash: boolean
  isDetached: boolean
  hasInProgressOp: boolean
}): boolean {
  if (!params.preview) return false
  return getRebaseBlockReason(params) === null
}

/** 格式化变基步骤进度徽标（例如 `2 / 3`）。 */
export function formatRebaseStepBadge(
  progress: RebaseProgress | null | undefined,
): string | null {
  if (!progress || progress.totalSteps <= 0) return null
  const current = Math.max(1, Math.min(progress.currentStep, progress.totalSteps))
  return `${current} / ${progress.totalSteps}`
}

/** 格式化变基进行中横幅展示的当前提交哈希与标题。 */
export function formatRebaseCommitLine(
  progress: RebaseProgress | null | undefined,
  fallbackHead?: string | null,
): string | null {
  const hash = (progress?.currentCommit ?? fallbackHead ?? '').trim()
  const shortHash = hash ? hash.slice(0, 7) : ''
  const subject = (progress?.currentSubject ?? '').trim()
  if (shortHash && subject) return `${shortHash} · ${subject}`
  if (shortHash) return shortHash
  if (subject) return subject
  return null
}

/** 校验「继续变基」按钮是否满足解锁条件（冲突清零且非变更中）。 */
export function canContinueRebase(unresolvedCount: number, mutating: boolean): boolean {
  return unresolvedCount === 0 && !mutating
}
