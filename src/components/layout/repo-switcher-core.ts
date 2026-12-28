import { getPlatformSearchText } from '@/lib/repo-platform'
import type { RepoGroupRecord, RepoRecord } from '@/lib/tauri'
import { buildSidebarRepoTree } from './repo-sidebar-core'

export interface RepoFuzzyMatch {
  score: number
  indices: number[]
}

export interface RepoSwitcherItem {
  repo: RepoRecord
  section: string | null
  groupLabel: string | null
  matchIndices: number[]
}

export interface RepoSwitcherLabels {
  recent: string
  pinned: string
  ungrouped: string
}

export interface BuildRepoSwitcherItemsOptions {
  repos: readonly RepoRecord[]
  groups: readonly RepoGroupRecord[]
  recentRepoIds: readonly string[]
  activeRepoId: string | null
  query: string
  labels: RepoSwitcherLabels
}

/** 记录最近访问仓库并去重前置，供 ⌘P / ⌘K 快速切换器首屏「最近」使用。 */
export function recordRecentRepo(
  recentIds: readonly string[],
  repoId: string,
  maxItems = 8,
): string[] {
  if (!repoId || maxItems <= 0) return []
  return [repoId, ...recentIds.filter((id) => id !== repoId)].slice(0, maxItems)
}

/**
 * 仓库模糊匹配评分：
 * 优先对仓库名做连续/首字/驼峰边界加权子序列匹配；名称未命中时退回路径与平台关键字子串匹配。
 */
export function fuzzyScoreRepo(
  query: string,
  repo: Pick<RepoRecord, 'name' | 'path' | 'platformAuto' | 'platformOverride'>,
): RepoFuzzyMatch | null {
  const q = query.trim()
  if (!q) return { score: 0, indices: [] }

  const ql = q.toLowerCase()
  const name = repo.name
  const nl = name.toLowerCase()
  const indices: number[] = []
  let score = 0
  let last = -2
  let cursor = 0

  for (let i = 0; i < nl.length && cursor < ql.length; i += 1) {
    if (nl[i] === ql[cursor]) {
      indices.push(i)
      score += (i === last + 1 ? 3 : 1) + (i === 0 ? 4 : 0) + (name[i] !== nl[i] ? 2 : 0)
      last = i
      cursor += 1
    }
  }

  if (cursor === ql.length) {
    return { score: score - name.length * 0.05, indices }
  }

  if (repo.path.toLowerCase().includes(ql)) {
    return { score: -100 - repo.path.length * 0.01, indices: [] }
  }

  if (getPlatformSearchText(repo).includes(ql)) {
    return { score: -120 - name.length * 0.01, indices: [] }
  }

  return null
}

/**
 * 组装 ⌘P / ⌘K 仓库快速切换器候选列表：
 * - 有输入时：全仓模糊匹配并按得分降序排列，附带所属分组名；
 * - 空输入时：依次呈现「最近（最多 4 个且排除当前，保证首项即上一个仓库）/ 置顶 / 各分组 / 未分组」。
 */
export function buildRepoSwitcherItems({
  repos,
  groups,
  recentRepoIds,
  activeRepoId,
  query,
  labels,
}: BuildRepoSwitcherItemsOptions): RepoSwitcherItem[] {
  const groupNameById = new Map(groups.map((g) => [g.id, g.name]))
  const q = query.trim()

  if (q) {
    return repos
      .map((repo) => ({ repo, match: fuzzyScoreRepo(q, repo) }))
      .filter((entry): entry is { repo: RepoRecord; match: RepoFuzzyMatch } => entry.match !== null)
      .sort((a, b) => {
        if (b.match.score !== a.match.score) return b.match.score - a.match.score
        if (b.repo.lastOpenedAt !== a.repo.lastOpenedAt) {
          return b.repo.lastOpenedAt - a.repo.lastOpenedAt
        }
        return a.repo.name.localeCompare(b.repo.name)
      })
      .map(({ repo, match }) => ({
        repo,
        section: null,
        groupLabel: repo.groupId ? (groupNameById.get(repo.groupId) ?? null) : null,
        matchIndices: match.indices,
      }))
  }

  const items: RepoSwitcherItem[] = []
  const repoById = new Map(repos.map((repo) => [repo.id, repo]))
  const seenRecent = new Set<string>()
  const recentRepos: RepoRecord[] = []

  for (const id of recentRepoIds) {
    if (id === activeRepoId || seenRecent.has(id)) continue
    const repo = repoById.get(id)
    if (!repo) continue
    seenRecent.add(id)
    recentRepos.push(repo)
    if (recentRepos.length >= 4) break
  }

  if (recentRepos.length < 4) {
    const fallbackRecent = [...repos]
      .filter((repo) => repo.id !== activeRepoId && !seenRecent.has(repo.id))
      .sort((a, b) => {
        if (b.lastOpenedAt !== a.lastOpenedAt) return b.lastOpenedAt - a.lastOpenedAt
        if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt
        return a.name.localeCompare(b.name)
      })
    for (const repo of fallbackRecent) {
      seenRecent.add(repo.id)
      recentRepos.push(repo)
      if (recentRepos.length >= 4) break
    }
  }

  for (const repo of recentRepos) {
    items.push({ repo, section: labels.recent, groupLabel: null, matchIndices: [] })
  }

  const tree = buildSidebarRepoTree(groups, repos)
  for (const repo of tree.pinned) {
    items.push({ repo, section: labels.pinned, groupLabel: null, matchIndices: [] })
  }
  for (const groupSection of tree.groups) {
    for (const repo of groupSection.repos) {
      items.push({
        repo,
        section: groupSection.group.name,
        groupLabel: null,
        matchIndices: [],
      })
    }
  }
  for (const repo of tree.ungrouped) {
    items.push({ repo, section: labels.ungrouped, groupLabel: null, matchIndices: [] })
  }

  return items
}
