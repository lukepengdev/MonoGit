import type {
  BranchInfo,
  InteractiveRebaseAction,
  InteractiveRebaseCommitItem,
  InteractiveRebasePlanEntry,
  InteractiveRebasePreview,
  RebasePreview,
  RebaseProgress,
} from '@/lib/tauri'

export interface RebaseRequestTarget {
  kind: 'branch' | 'commit'
  ref: string
  displayName: string
  shortHash?: string
}

export interface InteractiveRebaseRequest {
  startCommitHash: string
  startShortHash?: string
  squashHeadHash?: string
}

export interface InteractivePlanRow {
  commit: InteractiveRebaseCommitItem
  origIndex: number
  action: InteractiveRebaseAction
  customTitle: string
  customBody: string
  messageEdited: boolean
}

export interface InteractiveRebaseStats {
  originalCount: number
  resultCount: number
  droppedCount: number
  squashedCount: number
  touchedPushedCount: number
  hasChanges: boolean
}

export type InteractiveRebaseBlockReason =
  | 'in-progress'
  | 'detached'
  | 'merge-commits'
  | 'dirty'
  | 'empty-plan'
  | 'no-changes'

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

export function composeCommitMessageText(title: string, body: string): string {
  const s = title.trim()
  const b = body.trim()
  if (s && b) return `${s}\n\n${b}`
  return s || b
}

/** 根据交互式变基预览构造「最新在前」的初始编排列表（支持双选区间的自动压缩预设）。 */
export function buildInitialInteractivePlan(
  preview: InteractiveRebasePreview,
  squashHeadHash?: string | null,
): InteractivePlanRow[] {
  const commits = preview.commits
  if (commits.length === 0) return []

  const oldestIdx = commits.length - 1
  let headIdx = -1
  if (squashHeadHash) {
    headIdx = commits.findIndex(
      (c) => c.hash === squashHeadHash || c.hash.startsWith(squashHeadHash),
    )
  }

  return commits.map((commit, idx) => {
    const inSquashRange = headIdx !== -1 && idx >= headIdx && idx < oldestIdx
    return {
      commit,
      origIndex: idx,
      action: inSquashRange ? 'squash' : 'pick',
      customTitle: commit.subject,
      customBody: commit.body,
      messageEdited: false,
    }
  })
}

/** 查找「最新在前」序列中最早一条非 drop 条目的索引（该提交不可设为 squash / fixup）。 */
export function findOldestKeptIndex(rows: readonly InteractivePlanRow[]): number {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rows[i]?.action !== 'drop') return i
  }
  return -1
}

/** 规范化交互式变基序列：确保最早保留的提交不会处于 squash / fixup 状态。 */
export function normalizeInteractivePlan(
  rows: readonly InteractivePlanRow[],
): InteractivePlanRow[] {
  const oldestKept = findOldestKeptIndex(rows)
  if (oldestKept === -1) return [...rows]
  const row = rows[oldestKept]
  if (row.action === 'squash' || row.action === 'fixup') {
    return rows.map((item, idx) =>
      idx === oldestKept ? { ...item, action: 'pick' } : item,
    )
  }
  return [...rows]
}

/** 上下移动交互式变基编排条目，并自动维护序列约束。 */
export function moveInteractivePlanItem(
  rows: readonly InteractivePlanRow[],
  fromIndex: number,
  toIndex: number,
): InteractivePlanRow[] {
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= rows.length ||
    toIndex >= rows.length ||
    fromIndex === toIndex
  ) {
    return [...rows]
  }
  const copy = [...rows]
  const [moved] = copy.splice(fromIndex, 1)
  copy.splice(toIndex, 0, moved)
  return normalizeInteractivePlan(copy)
}

/** 检查指定保留提交上方是否有通过 `squash`（含说明合并）并入的提交。 */
export function hasIncomingSquashes(
  rows: readonly InteractivePlanRow[],
  index: number,
): { hasSquash: boolean; hasFixup: boolean } {
  const self = rows[index]
  if (!self || self.action === 'drop' || self.action === 'squash' || self.action === 'fixup') {
    return { hasSquash: false, hasFixup: false }
  }
  let hasSquash = false
  let hasFixup = false
  for (let j = index - 1; j >= 0; j -= 1) {
    const act = rows[j]?.action
    if (act === 'drop') continue
    if (act === 'squash') {
      hasSquash = true
      continue
    }
    if (act === 'fixup') {
      hasFixup = true
      continue
    }
    break
  }
  return { hasSquash, hasFixup }
}

/** 构造某个目标提交与其上方所有 `squash` 提交合并后的默认标题与正文。 */
export function buildCombinedSquashMessage(
  rows: readonly InteractivePlanRow[],
  targetIndex: number,
): { title: string; body: string } {
  const target = rows[targetIndex]
  if (!target) return { title: '', body: '' }

  const subjects: string[] = []
  const bodies: string[] = []
  const pushCommitMsg = (title: string, body: string) => {
    const t = title.trim()
    const b = body.trim()
    if (t) subjects.push(t)
    if (b) bodies.push(b)
  }

  pushCommitMsg(target.commit.subject, target.commit.body)
  const squashedFollowers: InteractivePlanRow[] = []
  for (let j = targetIndex - 1; j >= 0; j -= 1) {
    const item = rows[j]
    if (!item || item.action === 'drop') continue
    if (item.action === 'squash') {
      squashedFollowers.push(item)
      continue
    }
    if (item.action === 'fixup') continue
    break
  }

  // Chronological order: older to newer
  for (const follower of squashedFollowers) {
    pushCommitMsg(follower.commit.subject, follower.commit.body)
  }

  if (subjects.length === 0) {
    return { title: '', body: bodies.join('\n\n') }
  }
  const [firstTitle, ...restTitles] = subjects
  const extraLines = [...restTitles, ...bodies]
  return {
    title: firstTitle,
    body: extraLines.join('\n\n'),
  }
}

/** 统计交互式变基结果数量、受影响的已推送提交数以及是否存在实质变动。 */
export function computeInteractiveRebaseStats(
  rows: readonly InteractivePlanRow[],
): InteractiveRebaseStats {
  let resultCount = 0
  let droppedCount = 0
  let squashedCount = 0
  let oldestModifiedIdx = -1

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    if (row.action === 'drop') {
      droppedCount += 1
      oldestModifiedIdx = i
      continue
    }
    if (row.action === 'squash' || row.action === 'fixup') {
      squashedCount += 1
      oldestModifiedIdx = i
      continue
    }
    resultCount += 1
    if (row.action !== 'pick' || row.origIndex !== i || row.messageEdited) {
      oldestModifiedIdx = i
    }
  }

  let touchedPushedCount = 0
  if (oldestModifiedIdx !== -1) {
    for (let i = 0; i <= oldestModifiedIdx; i += 1) {
      if (rows[i]?.commit.isPushed) {
        touchedPushedCount += 1
      }
    }
  }

  return {
    originalCount: rows.length,
    resultCount,
    droppedCount,
    squashedCount,
    touchedPushedCount,
    hasChanges: oldestModifiedIdx !== -1,
  }
}

/** 校验交互式变基阻断原因（null 表示允许开始）。 */
export function getInteractiveRebaseBlockReason(params: {
  preview: InteractiveRebasePreview | null
  stats: InteractiveRebaseStats
  autostash: boolean
  isDetached: boolean
  hasInProgressOp: boolean
}): InteractiveRebaseBlockReason | null {
  if (params.hasInProgressOp) return 'in-progress'
  if (params.isDetached || params.preview?.isDetached) return 'detached'
  if (!params.preview) return null
  if (params.preview.hasMergeCommits) return 'merge-commits'
  if (params.stats.resultCount <= 0) return 'empty-plan'
  if (!params.stats.hasChanges) return 'no-changes'
  if (params.preview.dirtyCount > 0 && !params.autostash) return 'dirty'
  return null
}

/** 将前端编排状态转换为后端 `repo_interactive_rebase` 请求条目列表。 */
export function buildInteractiveRebaseEntries(
  rows: readonly InteractivePlanRow[],
): InteractiveRebasePlanEntry[] {
  return rows.map((row, idx) => {
    const incoming = hasIncomingSquashes(rows, idx)
    const needsMessage = row.action === 'reword' || incoming.hasSquash
    let customMessage: string | null = null
    if (needsMessage) {
      if (row.messageEdited) {
        const composed = composeCommitMessageText(row.customTitle, row.customBody)
        if (composed) customMessage = composed
      } else if (row.action === 'reword') {
        const composed = composeCommitMessageText(row.customTitle, row.customBody)
        if (composed) customMessage = composed
      }
    }
    return {
      hash: row.commit.hash,
      action: row.action,
      customMessage,
    }
  })
}
