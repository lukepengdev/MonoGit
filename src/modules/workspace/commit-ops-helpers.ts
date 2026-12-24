import type {
  HeadCommitInfo,
  InProgressOperation,
  RepoStatus,
  ResetMode,
  ResetPreview,
} from '@/lib/tauri'
import { buildDefaultMergeCommitMessage } from './branch-helpers'

export type HeadRewriteBlockReason = 'no-head' | 'detached' | 'in-progress' | 'pushed'

/**
 * 解析当前工作区正在进行的 Git 操作（优先读取后端统一字段，向下兼容旧 `isMerging` 结构）。
 */
export function resolveInProgressOp(
  status: RepoStatus | null | undefined,
): InProgressOperation | null {
  if (!status) return null
  if (status.inProgressOp) return status.inProgressOp
  if (status.isMerging) {
    return {
      kind: 'merge',
      head: status.mergeHead ?? '',
      message: status.mergeMessage ?? null,
    }
  }
  return null
}

/** 拼接最近提交的标题与正文为可回填输入框的完整提交说明。 */
export function composeHeadCommitMessage(head: Pick<HeadCommitInfo, 'subject' | 'body'>): string {
  const subject = head.subject.trim()
  const body = head.body.trim()
  if (subject && body) return `${subject}\n\n${body}`
  return subject || body
}

/** 判断当前进行中的操作是否为变基（`rebase`）。 */
export function isRebaseInProgress(
  op: InProgressOperation | null | undefined,
): boolean {
  return op?.kind === 'rebase'
}

/** 生成进行中操作（Merge / Cherry-pick / Revert）的默认提交说明；Rebase 使用继续变基流程不填提交框。 */
export function buildDefaultInProgressCommitMessage(status: RepoStatus): string {
  const op = resolveInProgressOp(status)
  if (!op || op.kind === 'rebase') return ''
  if (op.kind === 'merge') {
    return buildDefaultMergeCommitMessage(status)
  }
  const msg = op.message?.trim()
  if (msg) return msg
  const shortHead = op.head ? op.head.slice(0, 7) : 'HEAD'
  return op.kind === 'cherry-pick'
    ? `Cherry-pick ${shortHead}`
    : `Revert ${shortHead}`
}

/** 检查当前仓库是否允许修改上次提交（Amend）或撤回上次提交（Undo）。 */
export function checkHeadRewriteAllowed(status: RepoStatus | null | undefined): {
  allowed: boolean
  reason: HeadRewriteBlockReason | null
} {
  if (!status || status.isInitialCommit || !status.headCommit) {
    return { allowed: false, reason: 'no-head' }
  }
  if (resolveInProgressOp(status)) {
    return { allowed: false, reason: 'in-progress' }
  }
  if (status.isDetached) {
    return { allowed: false, reason: 'detached' }
  }
  if (status.headCommit.isPushed) {
    return { allowed: false, reason: 'pushed' }
  }
  return { allowed: true, reason: null }
}

/** 校验重置弹窗是否满足提交条件（强防呆：已推送分支或目标等于 HEAD 时永久锁定）。 */
export function canResetSubmit(
  preview: ResetPreview | null,
  mode: ResetMode,
  hardConfirmed: boolean,
  isDetached: boolean,
  hasInProgressOp: boolean,
): boolean {
  if (!preview || isDetached || hasInProgressOp) return false
  if (preview.isSameAsHead) return false
  if (preview.pushedCommitsCount > 0) return false
  if (mode === 'hard' && !hardConfirmed) return false
  return true
}

/** 校验安全还原（Revert）或拣选提交（Cherry-pick）弹窗是否满足执行条件。 */
export function canRunCommitTransferOp(params: {
  dirtyCount: number
  isDetached: boolean
  hasInProgressOp: boolean
  isMergeCommit: boolean
  mainline: number | null
}): boolean {
  if (params.isDetached || params.hasInProgressOp || params.dirtyCount > 0) {
    return false
  }
  if (params.isMergeCommit && (!params.mainline || params.mainline < 1)) {
    return false
  }
  return true
}
