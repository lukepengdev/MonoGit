import type { MessageKey, TranslationParams } from '@/lib/i18n'

export type SyncAction = 'fetch' | 'pull' | 'push'

export interface SyncContext {
  repoName: string
  worktreeLabel?: string | null
  branch: string
  isDetached: boolean
  upstream: string | null
  ahead: number
  behind: number
  dirtyCount: number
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

function formatRepoDisplay(ctx: SyncContext): string {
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
      value: t('sync.confirm.fetchScope'),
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
