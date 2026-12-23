import type { MessageKey, TranslationParams } from '@/lib/i18n'
import type { BranchInfo, PullStrategy, RemoteInfo } from '@/lib/tauri'
import { isProtectedBranchName, isProtectedPushBranch } from './rebase-helpers'

export type SyncAction = 'fetch' | 'pull' | 'push'

export interface SyncConfirmOptions {
  pullStrategy?: PullStrategy
  pullAutostash?: boolean
  rememberPullStrategy?: boolean
  forceWithLease?: boolean
}

export interface SyncContext {
  repoName: string
  worktreeLabel?: string | null
  branch: string
  isDetached: boolean
  upstream: string | null
  ahead: number
  behind: number
  dirtyCount: number
  remoteNames?: readonly string[]
}

export function isNoRemoteBlockedSync(
  action: SyncAction | null,
  remotes: readonly Pick<RemoteInfo, 'name'>[] | undefined,
): boolean {
  return action !== null && remotes !== undefined && remotes.length === 0
}

export interface SyncSummaryRow {
  label: string
  value: string
  mono?: boolean
}

export interface SyncConfirmContent {
  title: string
  confirmLabel: string
  rows: SyncSummaryRow[]
  warning: string | null
}

export type SyncTranslateFn = (key: MessageKey, params?: TranslationParams) => string

export interface PushSelectionSummary {
  primaryText: string
  secondaryText: string | null
  warning: string | null
}

export const PUSH_REMOTES_KV_KEY = 'workspace.pushRemotesByRepo'
export const PULL_STRATEGY_KV_KEY = 'workspace.pullStrategyByRepo'

function isPullStrategy(value: unknown): value is PullStrategy {
  return value === 'merge' || value === 'rebase' || value === 'ff-only'
}

export function parsePullStrategyMap(
  raw: string | null | undefined,
): Record<string, PullStrategy> {
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {}
    }
    const result: Record<string, PullStrategy> = {}
    for (const [repoKey, value] of Object.entries(
      parsed as Readonly<Record<string, unknown>>,
    )) {
      const cleanKey = repoKey.trim()
      if (cleanKey && isPullStrategy(value)) {
        result[cleanKey] = value
      }
    }
    return result
  } catch {
    return {}
  }
}

export function serializePullStrategyMap(
  map: Readonly<Record<string, PullStrategy>>,
): string {
  const normalized: Record<string, PullStrategy> = {}
  for (const [repoKey, value] of Object.entries(map)) {
    const cleanKey = repoKey.trim()
    if (cleanKey && isPullStrategy(value)) {
      normalized[cleanKey] = value
    }
  }
  return JSON.stringify(normalized)
}

export function buildPullCommandPreview(
  strategy: PullStrategy,
  autostash: boolean,
): string {
  const base =
    strategy === 'rebase'
      ? 'git pull --rebase'
      : strategy === 'ff-only'
        ? 'git pull --ff-only'
        : 'git pull'
  return autostash ? `${base} --autostash` : base
}

/** 判断本地分支与上游是否已分叉（同时存在领先与落后提交）。 */
export function isBranchDiverged(
  branch: Pick<BranchInfo, 'ahead' | 'behind'>,
): boolean {
  return branch.ahead > 0 && branch.behind > 0
}

export interface ForcePushGuardState {
  divergedBranches: BranchInfo[]
  protectedBranches: BranchInfo[]
  hasDiverged: boolean
  showForceOption: boolean
  effectiveForceWithLease: boolean
  blockedByProtected: boolean
}

/** 计算多分支推送场景下的安全强推（--force-with-lease）展示与受保护主分支阻断状态。 */
export function getForcePushGuardState(params: {
  selectedBranches: readonly BranchInfo[]
  forceWithLease: boolean
}): ForcePushGuardState {
  const divergedBranches = params.selectedBranches.filter(isBranchDiverged)
  const hasDiverged = divergedBranches.length > 0
  const showForceOption = hasDiverged
  const effectiveForceWithLease = showForceOption && params.forceWithLease
  const protectedBranches = params.selectedBranches.filter(isProtectedPushBranch)
  const blockedByProtected = effectiveForceWithLease && protectedBranches.length > 0
  return {
    divergedBranches,
    protectedBranches,
    hasDiverged,
    showForceOption,
    effectiveForceWithLease,
    blockedByProtected,
  }
}

/** 计算单分支回退推送模式下的安全强推状态（当本地分支列表不可用时使用）。 */
export function getSinglePushForceGuardState(params: {
  context: Pick<SyncContext, 'branch' | 'upstream' | 'ahead' | 'behind' | 'isDetached'> | null
  forceWithLease: boolean
}): {
  showForceOption: boolean
  effectiveForceWithLease: boolean
  blockedByProtected: boolean
  protectedName: string | null
} {
  const ctx = params.context
  if (!ctx) {
    return {
      showForceOption: false,
      effectiveForceWithLease: false,
      blockedByProtected: false,
      protectedName: null,
    }
  }
  const showForceOption = ctx.ahead > 0 && ctx.behind > 0
  const effectiveForceWithLease = showForceOption && params.forceWithLease
  const upstreamRemoteBranch =
    ctx.upstream && ctx.upstream.includes('/')
      ? ctx.upstream.slice(ctx.upstream.indexOf('/') + 1)
      : null
  const protectedName =
    !ctx.isDetached && isProtectedBranchName(ctx.branch)
      ? ctx.branch.trim()
      : isProtectedBranchName(upstreamRemoteBranch)
        ? (upstreamRemoteBranch ?? '').trim()
        : null
  return {
    showForceOption,
    effectiveForceWithLease,
    blockedByProtected: effectiveForceWithLease && protectedName !== null,
    protectedName,
  }
}

function normalizePushRemotesMap(
  input: Readonly<Record<string, unknown>>,
): Record<string, string[]> {
  const result: Record<string, string[]> = {}
  for (const [repoKey, value] of Object.entries(input)) {
    const cleanKey = repoKey.trim()
    if (!cleanKey || !Array.isArray(value)) continue
    const seen = new Set<string>()
    const list: string[] = []
    for (const item of value) {
      if (typeof item !== 'string') continue
      const trimmed = item.trim()
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed)
        list.push(trimmed)
      }
    }
    if (list.length > 0) {
      result[cleanKey] = list
    }
  }
  return result
}

export function parsePushRemotesMap(
  raw: string | null | undefined,
): Record<string, string[]> {
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {}
    }
    return normalizePushRemotesMap(parsed as Readonly<Record<string, unknown>>)
  } catch {
    return {}
  }
}

export function serializePushRemotesMap(
  map: Readonly<Record<string, readonly string[]>>,
): string {
  return JSON.stringify(normalizePushRemotesMap(map))
}

/** 按当前远端列表解析默认勾选的目标远端（优先恢复记忆集合，缺失时回退至默认主远端）。 */
export function resolveDefaultSelectedPushRemotes(
  remotes: readonly Pick<RemoteInfo, 'name' | 'isDefault'>[],
  savedNames?: readonly string[],
): string[] {
  if (remotes.length === 0) return []
  if (savedNames && savedNames.length > 0) {
    const savedSet = new Set(savedNames.map((name) => name.trim()).filter(Boolean))
    const matched = remotes
      .map((remote) => remote.name)
      .filter((name) => savedSet.has(name))
    if (matched.length > 0) {
      return matched
    }
  }
  const primary = remotes.find((remote) => remote.isDefault) ?? remotes[0]
  return primary ? [primary.name] : []
}

/** 切换目标远端勾选态并始终按配置列表顺序规范化输出。 */
export function togglePushRemoteSelection(
  remotes: readonly Pick<RemoteInfo, 'name'>[],
  current: readonly string[],
  targetName: string,
): string[] {
  const next = new Set(current)
  if (next.has(targetName)) {
    next.delete(targetName)
  } else {
    next.add(targetName)
  }
  return remotes.map((remote) => remote.name).filter((name) => next.has(name))
}

export function formatRepoDisplay(ctx: SyncContext): string {
  return ctx.worktreeLabel ? `${ctx.repoName} · ${ctx.worktreeLabel}` : ctx.repoName
}

function formatBranchDisplay(ctx: SyncContext): string {
  const trimmed = ctx.branch.trim()
  return trimmed || 'HEAD'
}

/** 生成顶栏 获取 / 拉取 / 推送 按钮的上下文 Tooltip 文案。 */
export function buildSyncTooltip(
  action: SyncAction,
  ctx: SyncContext,
  t: SyncTranslateFn,
): string {
  if (action === 'fetch') {
    return t('topbar.fetchTooltip')
  }

  if (action === 'pull') {
    if (ctx.upstream && ctx.behind > 0) {
      return t('topbar.pullTooltipBehind', {
        upstream: ctx.upstream,
        count: ctx.behind,
      })
    }
    if (ctx.upstream) {
      return t('topbar.pullTooltipFrom', { upstream: ctx.upstream })
    }
    return t('topbar.pullTooltipNoUpstream')
  }

  if (ctx.isDetached && !ctx.upstream) {
    return t('topbar.pushTooltipDetached')
  }
  if (ctx.upstream && ctx.ahead > 0) {
    return t('topbar.pushTooltipAhead', {
      upstream: ctx.upstream,
      count: ctx.ahead,
    })
  }
  if (ctx.upstream) {
    return t('topbar.pushTooltipUpToDate', { upstream: ctx.upstream })
  }
  return t('topbar.pushTooltipPublish', { branch: formatBranchDisplay(ctx) })
}

/** 生成顶栏 获取 / 拉取 / 推送 二次确认弹窗的标题、摘要行与风险提示。 */
export function buildSyncConfirmContent(
  action: SyncAction,
  ctx: SyncContext,
  t: SyncTranslateFn,
): SyncConfirmContent {
  const repoDisplay = formatRepoDisplay(ctx)
  const branchDisplay = formatBranchDisplay(ctx)

  if (action === 'fetch') {
    const rows: SyncSummaryRow[] = [
      { label: t('sync.confirm.repoLabel'), value: repoDisplay, mono: true },
    ]
    if (ctx.upstream) {
      rows.push({
        label: t('sync.confirm.targetLabel'),
        value: ctx.upstream,
        mono: true,
      })
    }
    rows.push({
      label: t('sync.confirm.scopeLabel'),
      value:
        ctx.remoteNames && ctx.remoteNames.length > 0
          ? t('sync.confirm.fetchScopeRemotes', {
              remotes: ctx.remoteNames.join(' · '),
            })
          : t('sync.confirm.fetchScope'),
    })

    return {
      title: t('sync.confirm.fetchTitle'),
      confirmLabel: t('topbar.fetch'),
      rows,
      warning: null,
    }
  }

  if (action === 'pull') {
    const targetValue = ctx.upstream
      ? t('sync.confirm.pullTargetUpstream', {
          upstream: ctx.upstream,
          branch: branchDisplay,
        })
      : t('sync.confirm.pullTargetNoUpstream', { branch: branchDisplay })

    const commitsValue = !ctx.upstream
      ? t('sync.confirm.pullCommitsNoUpstream')
      : ctx.behind > 0
        ? t('sync.confirm.pullCommitsBehind', { count: ctx.behind })
        : t('sync.confirm.pullCommitsSynced')

    return {
      title: ctx.isDetached
        ? t('sync.confirm.pullTitleDetached')
        : t('sync.confirm.pullTitle', { branch: branchDisplay }),
      confirmLabel: t('topbar.pull'),
      rows: [
        { label: t('sync.confirm.repoLabel'), value: repoDisplay, mono: true },
        { label: t('sync.confirm.targetLabel'), value: targetValue, mono: true },
        { label: t('sync.confirm.commitsLabel'), value: commitsValue },
      ],
      warning:
        ctx.dirtyCount > 0
          ? t('sync.confirm.pullDirtyWarning', { count: ctx.dirtyCount })
          : null,
    }
  }

  const targetValue = ctx.upstream
    ? t('sync.confirm.pushTargetUpstream', {
        branch: branchDisplay,
        upstream: ctx.upstream,
      })
    : t('sync.confirm.pushTargetPublish', { branch: branchDisplay })

  const commitsValue = !ctx.upstream
    ? t('sync.confirm.pushCommitsPublish')
    : ctx.ahead > 0
      ? t('sync.confirm.pushCommitsAhead', { count: ctx.ahead })
      : t('sync.confirm.pushCommitsUpToDate')

  return {
    title: ctx.isDetached
      ? t('sync.confirm.pushTitleDetached')
      : t('sync.confirm.pushTitle', { branch: branchDisplay }),
    confirmLabel: t('topbar.push'),
    rows: [
      { label: t('sync.confirm.repoLabel'), value: repoDisplay, mono: true },
      { label: t('sync.confirm.targetLabel'), value: targetValue, mono: true },
      { label: t('sync.confirm.commitsLabel'), value: commitsValue },
    ],
    warning:
      ctx.upstream && ctx.behind > 0
        ? t('sync.confirm.pushBehindWarning', { count: ctx.behind })
        : null,
  }
}

/** 按「当前分支 → 待推送/未发布分支 → 已同步分支」稳定排序可推送的本地分支。 */
export function sortPushableBranches(
  branches: readonly BranchInfo[],
  isDetached: boolean,
): BranchInfo[] {
  const current: BranchInfo[] = []
  const needsPush: BranchInfo[] = []
  const synced: BranchInfo[] = []

  for (const branch of branches) {
    if (branch.isRemote) continue
    if (!isDetached && branch.isCurrent) {
      current.push(branch)
    } else if (branch.ahead > 0 || !branch.upstream) {
      needsPush.push(branch)
    } else {
      synced.push(branch)
    }
  }

  return [...current, ...needsPush, ...synced]
}

/** 按分支名或上游分支名不区分大小写筛选本地分支。 */
export function filterPushableBranches(
  branches: readonly BranchInfo[],
  query: string,
): BranchInfo[] {
  const trimmed = query.trim().toLowerCase()
  if (!trimmed) return [...branches]
  return branches.filter(
    (branch) =>
      branch.name.toLowerCase().includes(trimmed) ||
      (branch.upstream ?? '').toLowerCase().includes(trimmed),
  )
}

/** 计算弹窗打开时的默认选中分支（常规状态默认仅选当前分支，分离头指针默认空选）。 */
export function getDefaultSelectedPushBranches(
  localBranches: readonly BranchInfo[],
  isDetached: boolean,
): string[] {
  if (isDetached) return []
  const current = localBranches.find((branch) => !branch.isRemote && branch.isCurrent)
  return current ? [current.name] : []
}

/** 计算当前可见列表的全选三态（none / partial / all）。 */
export function computeSelectAllState(
  visibleBranches: readonly BranchInfo[],
  selected: ReadonlySet<string>,
): 'none' | 'partial' | 'all' {
  if (visibleBranches.length === 0) return 'none'
  let count = 0
  for (const branch of visibleBranches) {
    if (selected.has(branch.name)) {
      count += 1
    }
  }
  if (count === 0) return 'none'
  if (count === visibleBranches.length) return 'all'
  return 'partial'
}

/** 切换当前可见分支列表的全选状态，保留列表外既有选择。 */
export function toggleSelectAllVisible(
  visibleBranches: readonly BranchInfo[],
  selected: ReadonlySet<string>,
): Set<string> {
  const next = new Set(selected)
  if (visibleBranches.length === 0) return next

  const allVisibleSelected = visibleBranches.every((branch) => selected.has(branch.name))
  for (const branch of visibleBranches) {
    if (allVisibleSelected) {
      next.delete(branch.name)
    } else {
      next.add(branch.name)
    }
  }
  return next
}

/** 单击切换或 Shift+单击按区间批量切换可见分支选中态。 */
export function toggleRangeBranchSelection(
  visibleBranches: readonly BranchInfo[],
  selected: ReadonlySet<string>,
  anchorIndex: number | null,
  targetIndex: number,
): Set<string> {
  const next = new Set(selected)
  if (targetIndex < 0 || targetIndex >= visibleBranches.length) {
    return next
  }

  const target = visibleBranches[targetIndex]
  const shouldSelect = !selected.has(target.name)

  if (anchorIndex === null || anchorIndex < 0 || anchorIndex >= visibleBranches.length) {
    if (shouldSelect) {
      next.add(target.name)
    } else {
      next.delete(target.name)
    }
    return next
  }

  const start = Math.min(anchorIndex, targetIndex)
  const end = Math.max(anchorIndex, targetIndex)
  for (let i = start; i <= end; i += 1) {
    const branch = visibleBranches[i]
    if (shouldSelect) {
      next.add(branch.name)
    } else {
      next.delete(branch.name)
    }
  }
  return next
}

/** 检测仓库中是否存在多个远程名称，用于决定是否常驻展示上游映射。 */
export function detectMultipleRemotes(branches: readonly BranchInfo[]): boolean {
  const remotes = new Set<string>()
  for (const branch of branches) {
    if (branch.isRemote && branch.remoteName) {
      remotes.add(branch.remoteName)
    } else if (!branch.isRemote && branch.upstream) {
      const slashIdx = branch.upstream.indexOf('/')
      if (slashIdx > 0) {
        remotes.add(branch.upstream.slice(0, slashIdx))
      }
    }
    if (remotes.size > 1) return true
  }
  return false
}

/** 仅在存在多远端或远程分支名与本地分支名不一致时展示上游目标标签。 */
export function hasNonDefaultUpstreamDisplay(
  branch: BranchInfo,
  hasMultipleRemotes: boolean,
): boolean {
  if (!branch.upstream) return false
  if (hasMultipleRemotes) return true
  const slashIdx = branch.upstream.indexOf('/')
  if (slashIdx === -1) return true
  const remoteBranchSuffix = branch.upstream.slice(slashIdx + 1)
  return remoteBranchSuffix !== branch.name
}

/** 生成推送弹窗底部的已选分支摘要文案与落后预警。 */
export function buildPushSelectionSummary(
  selectedBranches: readonly BranchInfo[],
  t: SyncTranslateFn,
  selectedRemotes?: readonly string[],
): PushSelectionSummary {
  if (selectedBranches.length === 0) {
    return {
      primaryText: t('sync.push.emptySelectionHint'),
      secondaryText: null,
      warning: null,
    }
  }

  const normalizedRemotes = (selectedRemotes ?? [])
    .map((remote) => remote.trim())
    .filter(Boolean)

  if (selectedBranches.length === 1) {
    const branch = selectedBranches[0]
    const useExplicitRemotes =
      normalizedRemotes.length > 1 ||
      (normalizedRemotes.length === 1 &&
        (!branch.upstream || !branch.upstream.startsWith(`${normalizedRemotes[0]}/`)))

    const primaryText = useExplicitRemotes
      ? t('sync.push.singleBranchToRemotes', {
          branch: branch.name,
          remotes: normalizedRemotes.join(' · '),
        })
      : branch.upstream
        ? t('sync.confirm.pushTargetUpstream', {
            branch: branch.name,
            upstream: branch.upstream,
          })
        : t('sync.confirm.pushTargetPublish', { branch: branch.name })

    const secondaryText = !branch.upstream
      ? t('sync.confirm.pushCommitsPublish')
      : branch.ahead > 0
        ? t('sync.confirm.pushCommitsAhead', { count: branch.ahead })
        : t('sync.confirm.pushCommitsUpToDate')

    const warning =
      branch.upstream && branch.behind > 0
        ? t('sync.confirm.pushBranchBehindWarning', {
            branch: branch.name,
            count: branch.behind,
          })
        : null

    return { primaryText, secondaryText, warning }
  }

  let totalAhead = 0
  let publishCount = 0
  const behindBranches: BranchInfo[] = []

  for (const branch of selectedBranches) {
    if (!branch.upstream) {
      publishCount += 1
    } else {
      totalAhead += branch.ahead
      if (branch.behind > 0) {
        behindBranches.push(branch)
      }
    }
  }

  const secondaryParts: string[] = []
  if (totalAhead > 0) {
    secondaryParts.push(t('sync.push.multiAheadPart', { count: totalAhead }))
  }
  if (publishCount > 0) {
    secondaryParts.push(t('sync.push.multiPublishPart', { count: publishCount }))
  }
  if (secondaryParts.length === 0) {
    secondaryParts.push(t('sync.confirm.pushCommitsUpToDate'))
  }

  let warning: string | null = null
  if (behindBranches.length === 1) {
    warning = t('sync.confirm.pushBranchBehindWarning', {
      branch: behindBranches[0].name,
      count: behindBranches[0].behind,
    })
  } else if (behindBranches.length > 1) {
    const previewNames = behindBranches
      .slice(0, 3)
      .map((branch) => branch.name)
      .join(', ')
    const branchesDisplay =
      behindBranches.length > 3
        ? t('sync.push.andMoreBranches', { names: previewNames })
        : previewNames
    warning = t('sync.confirm.pushMultiBehindWarning', {
      count: behindBranches.length,
      branches: branchesDisplay,
    })
  }

  const remotesDisplay = normalizedRemotes.join(' · ')
  return {
    primaryText: remotesDisplay
      ? t('sync.push.multiSummaryToRemotes', {
          count: selectedBranches.length,
          remotes: remotesDisplay,
        })
      : t('sync.push.multiSummary', { count: selectedBranches.length }),
    secondaryText: secondaryParts.join(' · '),
    warning,
  }
}
