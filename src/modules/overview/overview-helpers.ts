import { getPlatformSearchText } from '@/lib/repo-platform'
import type { RepoErrorKind, RepoRecord, RepoStatus, RepoStatusSummary } from '@/lib/tauri'

export type OverviewFilter = 'all' | 'dirty' | 'ahead' | 'behind'

export const OVERVIEW_FILTERS: readonly OverviewFilter[] = ['all', 'dirty', 'ahead', 'behind']

export type OverviewViewMode = 'large' | 'compact' | 'list'

export const OVERVIEW_VIEW_MODES: readonly OverviewViewMode[] = ['large', 'compact', 'list']

export const OVERVIEW_VIEW_MODE_KV_KEY = 'overview.viewMode'
const OVERVIEW_VIEW_MODE_STORAGE_KEY = 'monogit.overviewViewMode'
export const OVERVIEW_SUMMARIES_STORAGE_KEY = 'monogit.repoSummaries.v1'
const MAX_CACHED_SUMMARIES = 200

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

function isNonNegativeFiniteInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function normalizeCachedSummary(
  key: string,
  raw: unknown,
): RepoStatusSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const item = raw as Record<string, unknown>
  if (typeof item.path !== 'string' || item.path.trim() === '' || item.path !== key) {
    return null
  }
  if (item.error !== null && item.error !== undefined) return null
  if (item.branch !== null && typeof item.branch !== 'string') return null
  if (typeof item.isDetached !== 'boolean') return null
  if (item.upstream !== null && item.upstream !== undefined && typeof item.upstream !== 'string') {
    return null
  }
  if (
    !isNonNegativeFiniteInt(item.ahead) ||
    !isNonNegativeFiniteInt(item.behind) ||
    !isNonNegativeFiniteInt(item.changeCount)
  ) {
    return null
  }
  if (
    item.lastCommitAt !== null &&
    (typeof item.lastCommitAt !== 'number' || !Number.isFinite(item.lastCommitAt))
  ) {
    return null
  }
  if (typeof item.hasRemote !== 'boolean') return null
  return {
    path: item.path,
    branch: item.branch,
    isDetached: item.isDetached,
    upstream: item.upstream ?? null,
    ahead: item.ahead,
    behind: item.behind,
    changeCount: item.changeCount,
    lastCommitAt: item.lastCommitAt,
    hasRemote: item.hasRemote,
    error: null,
  }
}

export function parseRepoSummariesCache(
  raw: string | null | undefined,
): Record<string, RepoStatusSummary> {
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const result: Record<string, RepoStatusSummary> = {}
    let count = 0
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (count >= MAX_CACHED_SUMMARIES) break
      const normalized = normalizeCachedSummary(key, value)
      if (!normalized) continue
      result[key] = normalized
      count += 1
    }
    return result
  } catch {
    return {}
  }
}

export function readInitialRepoSummaries(): Record<string, RepoStatusSummary> {
  try {
    if (typeof localStorage === 'undefined') return {}
    return parseRepoSummariesCache(localStorage.getItem(OVERVIEW_SUMMARIES_STORAGE_KEY))
  } catch {
    return {}
  }
}

export function writeLocalRepoSummaries(
  summaries: Readonly<Record<string, RepoStatusSummary>>,
  validPaths?: readonly string[],
): void {
  try {
    if (typeof localStorage === 'undefined') return
    const validSet = validPaths ? new Set(validPaths.filter(Boolean)) : null
    const snapshot: Record<string, RepoStatusSummary> = {}
    let count = 0
    for (const [path, item] of Object.entries(summaries)) {
      if (count >= MAX_CACHED_SUMMARIES) break
      if (!path || item.error) continue
      if (validSet && !validSet.has(path)) continue
      snapshot[path] = item
      count += 1
    }
    localStorage.setItem(OVERVIEW_SUMMARIES_STORAGE_KEY, JSON.stringify(snapshot))
  } catch {
    // 忽略无存储环境或配额错误
  }
}

export function areRepoSummariesEqual(
  a: RepoStatusSummary | undefined,
  b: RepoStatusSummary | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.path === b.path &&
    a.branch === b.branch &&
    a.isDetached === b.isDetached &&
    a.upstream === b.upstream &&
    a.ahead === b.ahead &&
    a.behind === b.behind &&
    a.changeCount === b.changeCount &&
    a.lastCommitAt === b.lastCommitAt &&
    a.hasRemote === b.hasRemote &&
    a.error === b.error &&
    (a.errorKind ?? null) === (b.errorKind ?? null)
  )
}

export type RepoUnavailableReason = 'missing' | 'not-git'

export function getRepoUnavailableReason(
  summary: RepoStatusSummary | undefined,
): RepoUnavailableReason | null {
  if (!summary?.error) return null
  if (summary.errorKind === 'missing' || summary.errorKind === 'not-git') {
    return summary.errorKind
  }
  return null
}

export function getRepoUnavailableLabelKey(
  input: Pick<RepoStatusSummary, 'errorKind'> | RepoErrorKind | null | undefined,
): 'overview.missing' | 'overview.notGit' | 'overview.unavailable' {
  const kind = typeof input === 'string' ? input : input?.errorKind
  if (kind === 'missing') return 'overview.missing'
  if (kind === 'not-git') return 'overview.notGit'
  return 'overview.unavailable'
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
    upstream: status.upstream ?? null,
    ahead: status.ahead,
    behind: status.behind,
    changeCount: countChangedPaths(status),
    lastCommitAt: status.isInitialCommit
      ? null
      : (status.headCommit?.timestamp ?? summary?.lastCommitAt ?? null),
    hasRemote: hasRemote ?? (status.upstream ? true : (summary?.hasRemote ?? false)),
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
 * 名称未命中时退回路径与平台/框架关键字子串匹配，返回空数组表示命中但无需高亮。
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
  if (repo.path.toLowerCase().includes(q)) return []
  return getPlatformSearchText(repo).includes(q) ? [] : null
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
