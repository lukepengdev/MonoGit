import type { RepoRecord, RepoStatus, RepoStatusSummary } from '@/lib/tauri'

export type OverviewFilter = 'all' | 'dirty' | 'ahead' | 'behind'

export const OVERVIEW_FILTERS: readonly OverviewFilter[] = ['all', 'dirty', 'ahead', 'behind']

export type OverviewViewMode = 'large' | 'compact' | 'list'

export const OVERVIEW_VIEW_MODES: readonly OverviewViewMode[] = ['large', 'compact', 'list']

export const OVERVIEW_VIEW_MODE_KV_KEY = 'overview.viewMode'
export const OVERVIEW_VIEW_MODE_STORAGE_KEY = 'monogit.overviewViewMode'

export function parseOverviewViewMode(raw: string | null | undefined): OverviewViewMode {
  if (raw === 'compact' || raw === 'list') return raw
  return 'large'
}

export function readInitialOverviewViewMode(): OverviewViewMode {
  try {
    if (typeof localStorage === 'undefined') return 'large'
    return parseOverviewViewMode(localStorage.getItem(OVERVIEW_VIEW_MODE_STORAGE_KEY))
  } catch {
    return 'large'
  }
}

export function writeLocalOverviewViewMode(mode: OverviewViewMode): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(OVERVIEW_VIEW_MODE_STORAGE_KEY, mode)
    }
  } catch {
    // 忽略无存储环境或配额错误
  }
}

/** 统计变更文件数：同一路径同时有暂存与未暂存改动时只计一次（与后端摘要口径一致）。 */
export function countChangedPaths(status: Pick<RepoStatus, 'staged' | 'unstaged'>): number {
  const unique = new Set<string>()
  for (const file of status.staged) unique.add(file.path)
  for (const file of status.unstaged) unique.add(file.path)
  return unique.size
}

/** 当前仓库使用实时状态覆盖批量摘要，避免标签角标与工作区列表不一致。 */
export function mergeLiveStatus(
  summary: RepoStatusSummary | undefined,
  path: string,
  status: RepoStatus | null,
  hasRemote?: boolean,
): RepoStatusSummary | undefined {
  if (!status) return summary
  return {
    path,
    branch: status.branch || null,
    isDetached: status.isDetached,
    ahead: status.ahead,
    behind: status.behind,
    changeCount: countChangedPaths(status),
    lastCommitAt: summary?.lastCommitAt ?? null,
    hasRemote: hasRemote ?? summary?.hasRemote ?? Boolean(status.upstream),
    error: null,
  }
}

export function matchesOverviewFilter(
  summary: RepoStatusSummary | undefined,
  filter: OverviewFilter,
): boolean {
  if (filter === 'all') return true
  if (!summary || summary.error) return false
  if (filter === 'dirty') return summary.changeCount > 0
  if (filter === 'ahead') return summary.ahead > 0
  return summary.behind > 0
}

/**
 * 名称按子序列模糊匹配（大小写不敏感），返回命中的字符下标用于高亮；
 * 名称未命中时退回路径子串匹配，返回空数组表示命中但无需高亮。
 */
export function matchOverviewQuery(repo: RepoRecord, query: string): number[] | null {
  const q = query.trim().toLowerCase()
  if (!q) return []
  const name = repo.name.toLowerCase()
  const indices: number[] = []
  let cursor = 0
  for (let i = 0; i < name.length && cursor < q.length; i += 1) {
    if (name[i] === q[cursor]) {
      indices.push(i)
      cursor += 1
    }
  }
  if (cursor === q.length) return indices
  return repo.path.toLowerCase().includes(q) ? [] : null
}

export function countOverviewFilters(
  repos: readonly RepoRecord[],
  summaries: Readonly<Record<string, RepoStatusSummary>>,
): Record<OverviewFilter, number> {
  const counts: Record<OverviewFilter, number> = { all: repos.length, dirty: 0, ahead: 0, behind: 0 }
  for (const repo of repos) {
    const summary = summaries[repo.path]
    if (matchesOverviewFilter(summary, 'dirty')) counts.dirty += 1
    if (matchesOverviewFilter(summary, 'ahead')) counts.ahead += 1
    if (matchesOverviewFilter(summary, 'behind')) counts.behind += 1
  }
  return counts
}
