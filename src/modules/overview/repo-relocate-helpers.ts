import {
  pruneCommitDraftMap,
  type CommitDraftMap,
} from '@/modules/workspace/commit-drafts'

/**
 * 仓库重定位时迁移按路径索引的映射（推送远端、拉取策略、运行配置等）：
 * - 路径相同或旧路径无记录时原样返回且 changed = false；
 * - 若新路径已有配置则保留新路径配置并移除旧键。
 */
export function migratePathRecord<T>(
  map: Readonly<Record<string, T>>,
  oldPath: string,
  newPath: string,
): { next: Record<string, T>; changed: boolean } {
  const from = oldPath.trim()
  const to = newPath.trim()
  if (!from || !to || from === to || !(from in map)) {
    return { next: map as Record<string, T>, changed: false }
  }
  const next: Record<string, T> = { ...map }
  const value = next[from]
  delete next[from]
  if (!(to in next)) {
    next[to] = value
  }
  return { next, changed: true }
}

/** 移除仓库书签时清理按路径索引的映射条目。 */
export function removePathRecord<T>(
  map: Readonly<Record<string, T>>,
  targetPath: string,
): { next: Record<string, T>; changed: boolean } {
  const key = targetPath.trim()
  if (!key || !(key in map)) {
    return { next: map as Record<string, T>, changed: false }
  }
  const next: Record<string, T> = { ...map }
  delete next[key]
  return { next, changed: true }
}

/** 仓库重定位时迁移对应提交草稿（新旧路径均有草稿时保留较新的一份）。 */
export function migrateCommitDraftsPath(
  map: CommitDraftMap,
  oldPath: string,
  newPath: string,
): { next: CommitDraftMap; changed: boolean } {
  const from = oldPath.trim()
  const to = newPath.trim()
  if (!from || !to || from === to || !(from in map)) {
    return { next: map, changed: false }
  }
  const next: CommitDraftMap = { ...map }
  const oldEntry = next[from]
  delete next[from]
  const existing = next[to]
  if (!existing || oldEntry.updatedAt >= existing.updatedAt) {
    next[to] = oldEntry
  }
  return { next: pruneCommitDraftMap(next), changed: true }
}
