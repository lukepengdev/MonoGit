import type { BranchInfo, RepoGroupRecord, RepoRecord } from '@/lib/tauri'
import { buildRepoSwitcherItems, fuzzyScoreRepo } from './repo-switcher-core'

export type CommandPaletteMode = 'repos' | 'all'
export type CommandPaletteCategory = 'all' | 'action' | 'branch' | 'repo'
export type CommandPaletteItemKind = 'action' | 'branch' | 'repo'

export interface CommandPaletteActionDescriptor {
  id: string
  title: string
  subtitle?: string
  keywords?: readonly string[]
  shortcut?: string
  badge?: string
  disabled?: boolean
}

export interface CommandPaletteItem {
  id: string
  kind: CommandPaletteItemKind
  title: string
  subtitle?: string
  shortcut?: string
  badge?: string
  section: string | null
  groupLabel?: string | null
  matchIndices: number[]
  disabled?: boolean
  repo?: RepoRecord
  branch?: BranchInfo
  actionId?: string
}

export interface CommandPaletteLabels {
  recent: string
  pinned: string
  ungrouped: string
  actions: string
  branches: string
  repos: string
}

export interface ParsedCommandPaletteInput {
  effectiveCategory: CommandPaletteCategory
  effectiveQuery: string
  prefixLocked: boolean
}

export function parseCommandPaletteInput(
  rawQuery: string,
  selectedCategory: CommandPaletteCategory,
  mode: CommandPaletteMode,
): ParsedCommandPaletteInput {
  if (mode === 'repos') {
    return {
      effectiveCategory: 'repo',
      effectiveQuery: rawQuery.trim(),
      prefixLocked: true,
    }
  }
  const leading = rawQuery.trimStart()
  if (leading.startsWith('>')) {
    return {
      effectiveCategory: 'action',
      effectiveQuery: leading.slice(1).trim(),
      prefixLocked: true,
    }
  }
  if (leading.startsWith('@')) {
    return {
      effectiveCategory: 'branch',
      effectiveQuery: leading.slice(1).trim(),
      prefixLocked: true,
    }
  }
  if (leading.startsWith('#')) {
    return {
      effectiveCategory: 'repo',
      effectiveQuery: leading.slice(1).trim(),
      prefixLocked: true,
    }
  }
  return {
    effectiveCategory: selectedCategory,
    effectiveQuery: rawQuery.trim(),
    prefixLocked: false,
  }
}

export function fuzzyScoreText(
  query: string,
  title: string,
  extraText = '',
): { score: number; indices: number[] } | null {
  const q = query.trim()
  if (!q) return { score: 0, indices: [] }

  const tokens = q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)

  if (tokens.length > 1) {
    const haystack = `${title} ${extraText}`.toLowerCase()
    if (tokens.every((tok) => haystack.includes(tok))) {
      const titleLower = title.toLowerCase()
      const titleHits = tokens.filter((tok) => titleLower.includes(tok)).length
      return {
        score: titleHits * 10 - title.length * 0.03,
        indices: [],
      }
    }
    return null
  }

  const ql = tokens[0]
  const tl = title.toLowerCase()
  const indices: number[] = []
  let score = 0
  let last = -2
  let cursor = 0

  for (let i = 0; i < tl.length && cursor < ql.length; i += 1) {
    if (tl[i] === ql[cursor]) {
      indices.push(i)
      const isBoundary =
        i === 0 ||
        title[i - 1] === ' ' ||
        title[i - 1] === '/' ||
        title[i - 1] === '-' ||
        title[i - 1] === '_' ||
        title[i] !== tl[i]
      score += (i === last + 1 ? 3 : 1) + (isBoundary ? 3 : 0)
      last = i
      cursor += 1
    }
  }

  if (cursor === ql.length) {
    return { score: score - title.length * 0.04, indices }
  }

  if (extraText && extraText.toLowerCase().includes(ql)) {
    return { score: -40 - title.length * 0.02, indices: [] }
  }

  return null
}

export interface BuildCommandPaletteItemsOptions {
  mode: CommandPaletteMode
  category: CommandPaletteCategory
  query: string
  repos: readonly RepoRecord[]
  groups: readonly RepoGroupRecord[]
  recentRepoIds: readonly string[]
  activeRepoId: string | null
  branches: readonly BranchInfo[]
  actions: readonly CommandPaletteActionDescriptor[]
  labels: CommandPaletteLabels
}

export function buildCommandPaletteItems({
  mode,
  category,
  query,
  repos,
  groups,
  recentRepoIds,
  activeRepoId,
  branches,
  actions,
  labels,
}: BuildCommandPaletteItemsOptions): CommandPaletteItem[] {
  const { effectiveCategory, effectiveQuery } = parseCommandPaletteInput(
    query,
    category,
    mode,
  )

  // ⌘P 纯仓库切换模式：完全沿用既有 RepoSwitcher 排序，确保 ⌘P ↵ 永远直达上一个仓库
  if (mode === 'repos') {
    return buildRepoSwitcherItems({
      repos,
      groups,
      recentRepoIds,
      activeRepoId,
      query: effectiveQuery,
      labels: {
        recent: labels.recent,
        pinned: labels.pinned,
        ungrouped: labels.ungrouped,
      },
    }).map((item) => ({
      id: `repo:${item.repo.id}:${item.section ?? 'q'}`,
      kind: 'repo',
      title: item.repo.name,
      subtitle: item.repo.path,
      section: item.section,
      groupLabel: item.groupLabel,
      matchIndices: item.matchIndices,
      repo: item.repo,
    }))
  }

  const actionableList = actions.filter((a) => !a.disabled)

  if (!effectiveQuery) {
    const items: CommandPaletteItem[] = []

    if (effectiveCategory === 'all' || effectiveCategory === 'action') {
      for (const action of actionableList) {
        items.push({
          id: `action:${action.id}`,
          kind: 'action',
          title: action.title,
          subtitle: action.subtitle,
          shortcut: action.shortcut,
          badge: action.badge,
          section: effectiveCategory === 'all' ? labels.actions : null,
          matchIndices: [],
          actionId: action.id,
        })
      }
    }

    if (effectiveCategory === 'all' || effectiveCategory === 'branch') {
      for (const branch of branches) {
        items.push({
          id: `branch:${branch.isRemote ? 'r' : 'l'}:${branch.name}`,
          kind: 'branch',
          title: branch.name,
          subtitle: branch.commitSubject
            ? `${branch.commitHash} · ${branch.commitSubject}`
            : branch.commitHash || undefined,
          section: effectiveCategory === 'all' ? labels.branches : null,
          matchIndices: [],
          branch,
        })
      }
    }

    if (effectiveCategory === 'all' || effectiveCategory === 'repo') {
      const repoItems = buildRepoSwitcherItems({
        repos,
        groups,
        recentRepoIds,
        activeRepoId,
        query: '',
        labels: {
          recent: labels.recent,
          pinned: labels.pinned,
          ungrouped: labels.ungrouped,
        },
      })
      for (const item of repoItems) {
        items.push({
          id: `repo:${item.repo.id}:${item.section ?? 'r'}`,
          kind: 'repo',
          title: item.repo.name,
          subtitle: item.repo.path,
          section:
            effectiveCategory === 'repo'
              ? item.section
              : item.section === labels.recent
                ? labels.recent
                : labels.repos,
          groupLabel: item.groupLabel,
          matchIndices: [],
          repo: item.repo,
        })
      }
    }

    return items
  }

  const scored: Array<{ score: number; item: CommandPaletteItem }> = []

  if (effectiveCategory === 'all' || effectiveCategory === 'action') {
    for (const action of actionableList) {
      const extra = [action.subtitle ?? '', ...(action.keywords ?? [])].join(' ')
      const match = fuzzyScoreText(effectiveQuery, action.title, extra)
      if (!match) continue
      scored.push({
        score: match.score + 6,
        item: {
          id: `action:${action.id}`,
          kind: 'action',
          title: action.title,
          subtitle: action.subtitle,
          shortcut: action.shortcut,
          badge: action.badge,
          section: null,
          matchIndices: match.indices,
          actionId: action.id,
        },
      })
    }
  }

  if (effectiveCategory === 'all' || effectiveCategory === 'branch') {
    for (const branch of branches) {
      const extra = `${branch.commitHash} ${branch.commitSubject} ${branch.upstream ?? ''}`
      const match = fuzzyScoreText(effectiveQuery, branch.name, extra)
      if (!match) continue
      scored.push({
        score: match.score + (branch.isCurrent ? 4 : 2),
        item: {
          id: `branch:${branch.isRemote ? 'r' : 'l'}:${branch.name}`,
          kind: 'branch',
          title: branch.name,
          subtitle: branch.commitSubject
            ? `${branch.commitHash} · ${branch.commitSubject}`
            : branch.commitHash || undefined,
          section: null,
          matchIndices: match.indices,
          branch,
        },
      })
    }
  }

  if (effectiveCategory === 'all' || effectiveCategory === 'repo') {
    const groupNameById = new Map(groups.map((g) => [g.id, g.name]))
    for (const repo of repos) {
      const match = fuzzyScoreRepo(effectiveQuery, repo)
      if (!match) continue
      scored.push({
        score: match.score,
        item: {
          id: `repo:${repo.id}:search`,
          kind: 'repo',
          title: repo.name,
          subtitle: repo.path,
          section: null,
          groupLabel: repo.groupId ? (groupNameById.get(repo.groupId) ?? null) : null,
          matchIndices: match.indices,
          repo,
        },
      })
    }
  }

  scored.sort((a, b) => b.score - a.score)
  return scored.map((entry) => entry.item)
}
