import type { RepoGroupRecord, RepoOrderItem, RepoRecord } from '@/lib/tauri'

export interface SidebarGroupSection {
  group: RepoGroupRecord
  repos: RepoRecord[]
}

export interface SidebarRepoTree {
  hasGroups: boolean
  groups: SidebarGroupSection[]
  pinned: RepoRecord[]
  ungrouped: RepoRecord[]
}

export type RepoDropTarget =
  | { type: 'repo'; repoId: string; position: 'before' | 'after' }
  | { type: 'pinned-zone' }
  | { type: 'ungrouped-zone' }
  | { type: 'group-header'; groupId: string }
  | { type: 'group-empty'; groupId: string }

export interface RepoReorderResult {
  repos: RepoRecord[]
  changed: boolean
  orderItems: RepoOrderItem[]
  destination:
    | { kind: 'pinned' }
    | { kind: 'ungrouped' }
    | { kind: 'group'; groupId: string }
    | null
}

export interface GroupReorderResult {
  groups: RepoGroupRecord[]
  changed: boolean
  orderedGroupIds: string[]
}

/** 仓库与分组排序变更的一次性提交载荷（乐观更新 + 持久化 + 可选提示） */
export interface SidebarReorderCommit {
  groupIds?: string[]
  repoOrders?: RepoOrderItem[]
  nextGroups?: RepoGroupRecord[]
  nextRepos?: RepoRecord[]
  toastMessage?: string
}

function compareReposInBucket(a: RepoRecord, b: RepoRecord): number {
  if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder
  if (a.pinnedAt !== null && b.pinnedAt !== null && a.pinnedAt !== b.pinnedAt) {
    return b.pinnedAt - a.pinnedAt
  }
  if (a.lastOpenedAt !== b.lastOpenedAt) return b.lastOpenedAt - a.lastOpenedAt
  if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt
  return a.id.localeCompare(b.id)
}

export function sortRepoGroups(groups: readonly RepoGroupRecord[]): RepoGroupRecord[] {
  return [...groups].sort((a, b) => {
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
    return a.id.localeCompare(b.id)
  })
}

/**
 * 将平铺的分组列表与仓库记录组装为侧边栏渲染树：
 * - 置顶仓库独立置于顶部展示（保留其所属 groupId，取消置顶可归还原组）；
 * - 未分组仓库（含无效 groupId 兜底）置于置顶区与具名分组之间；
 * - 零分组时不渲染任何分组外壳，与基础扁平列表完全兼容。
 */
export function buildSidebarRepoTree(
  groups: readonly RepoGroupRecord[],
  repos: readonly RepoRecord[],
): SidebarRepoTree {
  const sortedGroups = sortRepoGroups(groups)
  const validGroupIds = new Set(sortedGroups.map((g) => g.id))

  const pinned: RepoRecord[] = []
  const ungrouped: RepoRecord[] = []
  const byGroup = new Map<string, RepoRecord[]>()
  for (const g of sortedGroups) {
    byGroup.set(g.id, [])
  }

  for (const repo of repos) {
    if (repo.pinnedAt !== null) {
      pinned.push(repo)
    } else if (repo.groupId !== null && validGroupIds.has(repo.groupId)) {
      byGroup.get(repo.groupId)!.push(repo)
    } else {
      ungrouped.push(repo)
    }
  }

  pinned.sort(compareReposInBucket)
  ungrouped.sort(compareReposInBucket)

  const groupSections: SidebarGroupSection[] = sortedGroups.map((group) => {
    const bucket = byGroup.get(group.id) ?? []
    bucket.sort(compareReposInBucket)
    return { group, repos: bucket }
  })

  return {
    hasGroups: sortedGroups.length > 0,
    groups: groupSections,
    pinned,
    ungrouped,
  }
}

function buildBucketSignature(
  sortedGroups: readonly RepoGroupRecord[],
  pinned: readonly RepoRecord[],
  ungrouped: readonly RepoRecord[],
  byGroup: Map<string, RepoRecord[]>,
): Map<string, string> {
  const sig = new Map<string, string>()
  pinned.forEach((r, idx) => sig.set(r.id, `pinned:${r.groupId ?? ''}:${idx}`))
  ungrouped.forEach((r, idx) => sig.set(r.id, `ungrouped:${idx}`))
  for (const g of sortedGroups) {
    const items = byGroup.get(g.id) ?? []
    items.forEach((r, idx) => sig.set(r.id, `group:${g.id}:${idx}`))
  }
  return sig
}

function finalizeRepoBuckets(
  sortedGroups: readonly RepoGroupRecord[],
  prevSig: Map<string, string>,
  pinned: RepoRecord[],
  ungrouped: RepoRecord[],
  byGroup: Map<string, RepoRecord[]>,
  destination: RepoReorderResult['destination'],
): RepoReorderResult {
  const nextSig = buildBucketSignature(sortedGroups, pinned, ungrouped, byGroup)
  let changed = prevSig.size !== nextSig.size
  if (!changed) {
    for (const [id, val] of nextSig.entries()) {
      if (prevSig.get(id) !== val) {
        changed = true
        break
      }
    }
  }

  const normalizedRepos: RepoRecord[] = []
  pinned.forEach((repo, idx) => {
    normalizedRepos.push({ ...repo, sortOrder: idx })
  })
  ungrouped.forEach((repo, idx) => {
    normalizedRepos.push({ ...repo, groupId: null, pinnedAt: null, sortOrder: idx })
  })
  for (const g of sortedGroups) {
    const items = byGroup.get(g.id) ?? []
    items.forEach((repo, idx) => {
      normalizedRepos.push({ ...repo, groupId: g.id, pinnedAt: null, sortOrder: idx })
    })
  }

  const orderItems: RepoOrderItem[] = normalizedRepos.map((repo) => ({
    id: repo.id,
    groupId: repo.groupId,
    sortOrder: repo.sortOrder,
    pinnedAt: repo.pinnedAt,
  }))

  return {
    repos: normalizedRepos,
    changed,
    orderItems,
    destination: changed ? destination : null,
  }
}

function insertRelative(
  list: RepoRecord[],
  item: RepoRecord,
  anchorId: string,
  position: 'before' | 'after',
): void {
  const anchorIdx = list.findIndex((r) => r.id === anchorId)
  if (anchorIdx === -1) {
    list.push(item)
    return
  }
  list.splice(position === 'before' ? anchorIdx : anchorIdx + 1, 0, item)
}

function createMutableBuckets(
  groups: readonly RepoGroupRecord[],
  repos: readonly RepoRecord[],
) {
  const tree = buildSidebarRepoTree(groups, repos)
  const sortedGroups = tree.groups.map((s) => s.group)
  const pinned = [...tree.pinned]
  const ungrouped = [...tree.ungrouped]
  const byGroup = new Map<string, RepoRecord[]>()
  for (const section of tree.groups) {
    byGroup.set(section.group.id, [...section.repos])
  }
  const prevSig = buildBucketSignature(sortedGroups, pinned, ungrouped, byGroup)
  return { sortedGroups, pinned, ungrouped, byGroup, prevSig }
}

/** 计算并应用仓库拖拽落位，保持组内与组间 sortOrder 连续且不修改无关分组。 */
export function applyRepoDrop(
  groups: readonly RepoGroupRecord[],
  repos: readonly RepoRecord[],
  draggedRepoId: string,
  target: RepoDropTarget,
  nowMs = Date.now(),
): RepoReorderResult {
  const noOp = (): RepoReorderResult => ({
    repos: [...repos],
    changed: false,
    orderItems: [],
    destination: null,
  })

  if (target.type === 'repo' && target.repoId === draggedRepoId) {
    return noOp()
  }

  const { sortedGroups, pinned, ungrouped, byGroup, prevSig } = createMutableBuckets(groups, repos)
  const validGroupIds = new Set(sortedGroups.map((g) => g.id))

  let dragged: RepoRecord | null = null
  const removeFrom = (list: RepoRecord[]) => {
    const idx = list.findIndex((r) => r.id === draggedRepoId)
    if (idx !== -1) {
      dragged = list.splice(idx, 1)[0]
      return true
    }
    return false
  }

  if (!removeFrom(pinned) && !removeFrom(ungrouped)) {
    for (const items of byGroup.values()) {
      if (removeFrom(items)) break
    }
  }

  if (!dragged) return noOp()
  const sourceRepo: RepoRecord = dragged

  let destination: RepoReorderResult['destination'] = null

  if (target.type === 'pinned-zone') {
    const updated: RepoRecord = {
      ...sourceRepo,
      pinnedAt: sourceRepo.pinnedAt ?? nowMs,
    }
    pinned.push(updated)
    destination = { kind: 'pinned' }
  } else if (target.type === 'ungrouped-zone') {
    const updated: RepoRecord = {
      ...sourceRepo,
      pinnedAt: null,
      groupId: null,
    }
    ungrouped.push(updated)
    destination = { kind: 'ungrouped' }
  } else if (target.type === 'group-header' || target.type === 'group-empty') {
    if (!validGroupIds.has(target.groupId)) return noOp()
    const updated: RepoRecord = {
      ...sourceRepo,
      pinnedAt: null,
      groupId: target.groupId,
    }
    byGroup.get(target.groupId)!.push(updated)
    destination = { kind: 'group', groupId: target.groupId }
  } else {
    const targetRepo = repos.find((r) => r.id === target.repoId)
    if (!targetRepo) return noOp()

    if (targetRepo.pinnedAt !== null) {
      const updated: RepoRecord = {
        ...sourceRepo,
        pinnedAt: sourceRepo.pinnedAt ?? nowMs,
      }
      insertRelative(pinned, updated, targetRepo.id, target.position)
      destination = { kind: 'pinned' }
    } else {
      const targetGroupId =
        targetRepo.groupId !== null && validGroupIds.has(targetRepo.groupId)
          ? targetRepo.groupId
          : null
      const updated: RepoRecord = {
        ...sourceRepo,
        pinnedAt: null,
        groupId: targetGroupId,
      }
      const targetList = targetGroupId ? byGroup.get(targetGroupId)! : ungrouped
      insertRelative(targetList, updated, targetRepo.id, target.position)
      destination = targetGroupId
        ? { kind: 'group', groupId: targetGroupId }
        : { kind: 'ungrouped' }
    }
  }

  return finalizeRepoBuckets(sortedGroups, prevSig, pinned, ungrouped, byGroup, destination)
}

/** 将仓库直接移至指定分组（或传 null 移入未分组），自动解除置顶状态。 */
export function moveRepoToGroup(
  groups: readonly RepoGroupRecord[],
  repos: readonly RepoRecord[],
  repoId: string,
  targetGroupId: string | null,
): RepoReorderResult {
  return applyRepoDrop(
    groups,
    repos,
    repoId,
    targetGroupId ? { type: 'group-header', groupId: targetGroupId } : { type: 'ungrouped-zone' },
  )
}

/** 检查仓库在当前所属分区内是否可上下移动一位。 */
export function canStepMoveRepo(
  groups: readonly RepoGroupRecord[],
  repos: readonly RepoRecord[],
  repoId: string,
): { canMoveUp: boolean; canMoveDown: boolean } {
  const tree = buildSidebarRepoTree(groups, repos)
  const buckets: RepoRecord[][] = [
    tree.pinned,
    tree.ungrouped,
    ...tree.groups.map((s) => s.repos),
  ]
  for (const bucket of buckets) {
    const idx = bucket.findIndex((r) => r.id === repoId)
    if (idx !== -1) {
      return {
        canMoveUp: idx > 0,
        canMoveDown: idx < bucket.length - 1,
      }
    }
  }
  return { canMoveUp: false, canMoveDown: false }
}

/** 键盘（⌥↑ / ⌥↓）或菜单在所属分区内上/下移动仓库一位。 */
export function stepMoveRepo(
  groups: readonly RepoGroupRecord[],
  repos: readonly RepoRecord[],
  repoId: string,
  delta: -1 | 1,
): RepoReorderResult {
  const { sortedGroups, pinned, ungrouped, byGroup, prevSig } = createMutableBuckets(groups, repos)
  const allBuckets: { list: RepoRecord[]; destination: RepoReorderResult['destination'] }[] = [
    { list: pinned, destination: { kind: 'pinned' } },
    { list: ungrouped, destination: { kind: 'ungrouped' } },
    ...sortedGroups.map((g) => ({
      list: byGroup.get(g.id)!,
      destination: { kind: 'group', groupId: g.id } as const,
    })),
  ]

  for (const { list, destination } of allBuckets) {
    const idx = list.findIndex((r) => r.id === repoId)
    if (idx === -1) continue
    const targetIdx = idx + delta
    if (targetIdx < 0 || targetIdx >= list.length) {
      return { repos: [...repos], changed: false, orderItems: [], destination: null }
    }
    const tmp = list[idx]
    list[idx] = list[targetIdx]
    list[targetIdx] = tmp
    return finalizeRepoBuckets(sortedGroups, prevSig, pinned, ungrouped, byGroup, destination)
  }

  return { repos: [...repos], changed: false, orderItems: [], destination: null }
}

/** 顶级分组之间拖拽重排（严格单层结构，不允许组套组）。 */
export function applyGroupDrop(
  groups: readonly RepoGroupRecord[],
  draggedGroupId: string,
  targetGroupId: string,
  position: 'before' | 'after',
): GroupReorderResult {
  const sorted = sortRepoGroups(groups)
  if (draggedGroupId === targetGroupId) {
    return {
      groups: sorted,
      changed: false,
      orderedGroupIds: sorted.map((g) => g.id),
    }
  }

  const fromIdx = sorted.findIndex((g) => g.id === draggedGroupId)
  if (fromIdx === -1) {
    return {
      groups: sorted,
      changed: false,
      orderedGroupIds: sorted.map((g) => g.id),
    }
  }

  const prevIds = sorted.map((g) => g.id)
  const next = [...sorted]
  const [moved] = next.splice(fromIdx, 1)
  const targetIdx = next.findIndex((g) => g.id === targetGroupId)
  if (targetIdx === -1) {
    return {
      groups: sorted,
      changed: false,
      orderedGroupIds: prevIds,
    }
  }
  next.splice(position === 'before' ? targetIdx : targetIdx + 1, 0, moved)

  const changed = next.some((g, idx) => g.id !== prevIds[idx])
  const normalized = next.map((g, idx) => ({ ...g, sortOrder: idx }))
  return {
    groups: changed ? normalized : sorted,
    changed,
    orderedGroupIds: (changed ? normalized : sorted).map((g) => g.id),
  }
}

export function canStepMoveGroup(
  groups: readonly RepoGroupRecord[],
  groupId: string,
): { canMoveUp: boolean; canMoveDown: boolean } {
  const sorted = sortRepoGroups(groups)
  const idx = sorted.findIndex((g) => g.id === groupId)
  if (idx === -1) return { canMoveUp: false, canMoveDown: false }
  return {
    canMoveUp: idx > 0,
    canMoveDown: idx < sorted.length - 1,
  }
}

export function stepMoveGroup(
  groups: readonly RepoGroupRecord[],
  groupId: string,
  delta: -1 | 1,
): GroupReorderResult {
  const sorted = sortRepoGroups(groups)
  const idx = sorted.findIndex((g) => g.id === groupId)
  const targetIdx = idx + delta
  if (idx === -1 || targetIdx < 0 || targetIdx >= sorted.length) {
    return {
      groups: sorted,
      changed: false,
      orderedGroupIds: sorted.map((g) => g.id),
    }
  }
  const next = [...sorted]
  const tmp = next[idx]
  next[idx] = next[targetIdx]
  next[targetIdx] = tmp
  const normalized = next.map((g, i) => ({ ...g, sortOrder: i }))
  return {
    groups: normalized,
    changed: true,
    orderedGroupIds: normalized.map((g) => g.id),
  }
}
