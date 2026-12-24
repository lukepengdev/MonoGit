import { buildSidebarRepoTree } from '@/components/layout/repo-sidebar-core'
import type { RemoteInfo, RepoGroupRecord, RepoRecord, RepoStatusSummary } from '@/lib/tauri'

export type BatchPushScope =
  | { kind: 'all' }
  | { kind: 'group'; groupId: string; groupName: string }

export type BatchPushCandidateKind = 'ready' | 'unpublished' | 'diverged'

export interface BatchPushCandidate {
  repo: RepoRecord
  summary: RepoStatusSummary
  bucketKey: string
  bucketLabel: string
  kind: BatchPushCandidateKind
  configuredRemotes: string[]
  hasLocalChanges: boolean
}

export interface BatchPushBucket {
  key: string
  label: string
  items: BatchPushCandidate[]
}

export interface BatchPushRepoCounts {
  ready: number
  unpublished: number
  diverged: number
}

export interface BuildBatchPushCandidatesParams {
  groups: readonly RepoGroupRecord[]
  repos: readonly RepoRecord[]
  summaries: Readonly<Record<string, RepoStatusSummary>>
  pushRemotesByRepo: Readonly<Record<string, readonly string[]>>
  scope: BatchPushScope
  labels: {
    pinned: string
    ungrouped: string
    reposTitle: string
  }
}

export interface BuildBatchPushCandidatesResult {
  ready: BatchPushCandidate[]
  readyBuckets: BatchPushBucket[]
  unpublished: BatchPushCandidate[]
  diverged: BatchPushCandidate[]
  scopePaths: string[]
}

/**
 * 判定单个仓库在批量推送弹窗中的归类：
 * - `ready`：已配置远端、非分离头指针、有上游追踪分支且仅领先（ahead > 0 && behind === 0）
 * - `diverged`：已配置远端、有上游追踪分支但同时领先与落后（需先拉取合并，仅提示不勾选）
 * - `unpublished`：已配置远端、非分离头指针、有提交记录但当前分支尚未设置上游（默认不勾选，可按需发布）
 * - 其余情况（无远端、无提交空仓、分离头指针、摘要出错或已完全同步）返回 null
 */
export function classifyBatchPushRepo(
  summary: RepoStatusSummary | undefined,
): BatchPushCandidateKind | null {
  if (!summary || summary.error || !summary.hasRemote || summary.isDetached || !summary.branch) {
    return null
  }
  if (summary.upstream) {
    if (summary.ahead > 0 && summary.behind === 0) return 'ready'
    if (summary.ahead > 0 && summary.behind > 0) return 'diverged'
    return null
  }
  return summary.lastCommitAt !== null ? 'unpublished' : null
}

/** 统计全部或分组仓库中可批量推送、未发布与已分叉的数量。 */
export function countBatchPushRepos(
  repos: readonly RepoRecord[],
  summaries: Readonly<Record<string, RepoStatusSummary>>,
): BatchPushRepoCounts {
  const counts: BatchPushRepoCounts = { ready: 0, unpublished: 0, diverged: 0 }
  for (const repo of repos) {
    const kind = classifyBatchPushRepo(summaries[repo.path])
    if (kind === 'ready') counts.ready += 1
    else if (kind === 'unpublished') counts.unpublished += 1
    else if (kind === 'diverged') counts.diverged += 1
  }
  return counts
}

/** 按总览台分组顺序收集批量推送候选列表与分组分桶。 */
export function buildBatchPushCandidates({
  groups,
  repos,
  summaries,
  pushRemotesByRepo,
  scope,
  labels,
}: BuildBatchPushCandidatesParams): BuildBatchPushCandidatesResult {
  const tree = buildSidebarRepoTree(groups, repos)
  const sections: Array<{ key: string; label: string; repos: RepoRecord[] }> = []

  if (scope.kind === 'group') {
    const targetSection = tree.groups.find((item) => item.group.id === scope.groupId)
    if (targetSection) {
      sections.push({
        key: `group:${targetSection.group.id}`,
        label: targetSection.group.name,
        repos: targetSection.repos,
      })
    }
  } else {
    if (tree.pinned.length > 0) {
      sections.push({ key: 'pinned', label: labels.pinned, repos: tree.pinned })
    }
    if (tree.ungrouped.length > 0) {
      sections.push({
        key: 'ungrouped',
        label: tree.hasGroups ? labels.ungrouped : labels.reposTitle,
        repos: tree.ungrouped,
      })
    }
    for (const section of tree.groups) {
      if (section.repos.length > 0) {
        sections.push({
          key: `group:${section.group.id}`,
          label: section.group.name,
          repos: section.repos,
        })
      }
    }
  }

  const ready: BatchPushCandidate[] = []
  const readyBuckets: BatchPushBucket[] = []
  const unpublished: BatchPushCandidate[] = []
  const diverged: BatchPushCandidate[] = []
  const scopePaths: string[] = []

  for (const section of sections) {
    const bucketReady: BatchPushCandidate[] = []
    for (const repo of section.repos) {
      scopePaths.push(repo.path)
      const summary = summaries[repo.path]
      const kind = classifyBatchPushRepo(summary)
      if (!kind || !summary) continue

      const savedRemotes = pushRemotesByRepo[repo.path]
      const candidate: BatchPushCandidate = {
        repo,
        summary,
        bucketKey: section.key,
        bucketLabel: section.label,
        kind,
        configuredRemotes: savedRemotes ? [...savedRemotes] : [],
        hasLocalChanges: summary.changeCount > 0,
      }

      if (kind === 'ready') {
        ready.push(candidate)
        bucketReady.push(candidate)
      } else if (kind === 'unpublished') {
        unpublished.push(candidate)
      } else {
        diverged.push(candidate)
      }
    }
    if (bucketReady.length > 0) {
      readyBuckets.push({
        key: section.key,
        label: section.label,
        items: bucketReady,
      })
    }
  }

  return { ready, readyBuckets, unpublished, diverged, scopePaths }
}

/**
 * 结合单仓记忆的 `workspace.pushRemotesByRepo` 与实际远端列表解析批量推送的目标远端：
 * - 多远端仓库遵循已记忆的多远端配置（未记忆或单远端仓库返回空数组，走默认上游/主远端推送）；
 * - 仅主远端允许 `-u` 自动建立上游跟踪。
 */
export function resolveBatchPushTargetRemotes(
  savedRemotes: readonly string[] | undefined,
  actualRemotes: readonly Pick<RemoteInfo, 'name' | 'isDefault'>[],
): { targetRemotes: string[]; primaryRemote: string | null } {
  const primaryRemote =
    actualRemotes.find((r) => r.isDefault)?.name ??
    (actualRemotes.some((r) => r.name === 'origin') ? 'origin' : actualRemotes[0]?.name ?? null)

  if (!savedRemotes || savedRemotes.length === 0 || actualRemotes.length === 0) {
    return { targetRemotes: [], primaryRemote }
  }

  const savedSet = new Set(savedRemotes.map((name) => name.trim()).filter(Boolean))
  const matched = actualRemotes.map((r) => r.name).filter((name) => savedSet.has(name))

  if (matched.length >= 2 || (matched.length === 1 && actualRemotes.length >= 2)) {
    return { targetRemotes: matched, primaryRemote }
  }

  return { targetRemotes: [], primaryRemote }
}

export function computeBatchSelectState(
  ids: readonly string[],
  selected: ReadonlySet<string>,
): 'none' | 'partial' | 'all' {
  if (ids.length === 0) return 'none'
  let count = 0
  for (const id of ids) {
    if (selected.has(id)) count += 1
  }
  if (count === 0) return 'none'
  if (count === ids.length) return 'all'
  return 'partial'
}

export function toggleBatchSelectIds(
  ids: readonly string[],
  selected: ReadonlySet<string>,
): Set<string> {
  const next = new Set(selected)
  if (ids.length === 0) return next
  const allSelected = ids.every((id) => selected.has(id))
  for (const id of ids) {
    if (allSelected) next.delete(id)
    else next.add(id)
  }
  return next
}

export function toggleBatchRangeSelection(
  orderedIds: readonly string[],
  selected: ReadonlySet<string>,
  anchorIndex: number | null,
  targetIndex: number,
): Set<string> {
  const next = new Set(selected)
  if (targetIndex < 0 || targetIndex >= orderedIds.length) return next
  const targetId = orderedIds[targetIndex]
  const shouldSelect = !selected.has(targetId)

  if (anchorIndex === null || anchorIndex < 0 || anchorIndex >= orderedIds.length) {
    if (shouldSelect) next.add(targetId)
    else next.delete(targetId)
    return next
  }

  const start = Math.min(anchorIndex, targetIndex)
  const end = Math.max(anchorIndex, targetIndex)
  for (let i = start; i <= end; i += 1) {
    const id = orderedIds[i]
    if (shouldSelect) next.add(id)
    else next.delete(id)
  }
  return next
}
