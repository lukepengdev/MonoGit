import type { BatchImportItem, DiscoveredRepo } from '@/lib/tauri'
import { parseRemoteUrl } from '@/modules/remote/remote-helpers'
import {
  computeBatchSelectState,
  toggleBatchRangeSelection,
  toggleBatchSelectIds,
} from './batch-push-helpers'

export { computeBatchSelectState, toggleBatchRangeSelection, toggleBatchSelectIds }

export type ImportSourceTab = 'sourcetree' | 'folder'
export type ImportFilterMode = 'all' | 'with-remote'

export interface ImportBucket {
  key: string
  label: string
  items: DiscoveredRepo[]
}

export interface PartitionedImportItems {
  regular: DiscoveredRepo[]
  unavailable: DiscoveredRepo[]
}

export type ImportGroupTarget =
  | { kind: 'ungrouped' }
  | { kind: 'existing'; groupId: string }
  | { kind: 'new'; groupName: string }

/** 默认勾选可导入且已配置远程地址的仓库；纯本地仓与已添加仓默认不勾选 */
export function computeDefaultImportSelection(items: readonly DiscoveredRepo[]): Set<string> {
  const selected = new Set<string>()
  for (const item of items) {
    if (item.status === 'available' && item.hasRemote) {
      selected.add(item.path)
    }
  }
  return selected
}

/** 按关键字和「是否已配置远端」过滤候选仓库 */
export function filterImportItems(
  items: readonly DiscoveredRepo[],
  query: string,
  filterMode: ImportFilterMode,
): DiscoveredRepo[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)

  return items.filter((item) => {
    if (filterMode === 'with-remote' && !item.hasRemote) {
      return false
    }
    if (tokens.length === 0) {
      return true
    }
    const haystack = [
      item.name,
      item.path,
      item.primaryRemoteUrl ?? '',
      item.branch ?? '',
      item.sourceGroup ?? '',
    ]
      .join(' ')
      .toLowerCase()
    return tokens.every((token) => haystack.includes(token))
  })
}

/** 分离常规可展示仓库（可导入 / 已添加）与不可用书签（目录缺失 / 非 Git） */
export function partitionImportItems(items: readonly DiscoveredRepo[]): PartitionedImportItems {
  const regular: DiscoveredRepo[] = []
  const unavailable: DiscoveredRepo[] = []
  for (const item of items) {
    if (item.status === 'missing' || item.status === 'not-git') {
      unavailable.push(item)
    } else {
      regular.push(item)
    }
  }
  return { regular, unavailable }
}

/** 按是否保留来源分组生成展示分桶 */
export function buildImportBuckets(
  items: readonly DiscoveredRepo[],
  preserveGroups: boolean,
  ungroupedLabel: string,
): ImportBucket[] {
  if (items.length === 0) return []
  if (!preserveGroups) {
    return [{ key: 'all', label: ungroupedLabel, items: [...items] }]
  }

  const buckets = new Map<string, ImportBucket>()
  for (const item of items) {
    const groupName = item.sourceGroup?.trim()
    const key = groupName ? `group:${groupName}` : 'ungrouped'
    const label = groupName || ungroupedLabel
    const existing = buckets.get(key)
    if (existing) {
      existing.items.push(item)
    } else {
      buckets.set(key, { key, label, items: [item] })
    }
  }
  return Array.from(buckets.values())
}

/** 格式化紧凑展示路径：目录扫描展示相对根目录路径，否则压缩用户主目录前缀 */
export function formatCompactRepoPath(fullPath: string, rootPath?: string | null): string {
  const cleanRoot = rootPath?.trim().replace(/[/\\]+$/, '')
  if (cleanRoot) {
    if (fullPath === cleanRoot) return '.'
    if (fullPath.startsWith(`${cleanRoot}/`) || fullPath.startsWith(`${cleanRoot}\\`)) {
      return fullPath.slice(cleanRoot.length + 1)
    }
  }
  const macHomeMatch = fullPath.match(/^\/Users\/[^/]+(\/.*)?$/)
  if (macHomeMatch) {
    return `~${macHomeMatch[1] ?? ''}`
  }
  const linuxHomeMatch = fullPath.match(/^\/home\/[^/]+(\/.*)?$/)
  if (linuxHomeMatch) {
    return `~${linuxHomeMatch[1] ?? ''}`
  }
  return fullPath
}

/** 提取适合单行展示的精简远端地址 */
export function formatCompactImportRemote(remoteUrl: string | null): string | null {
  const trimmed = remoteUrl?.trim()
  if (!trimmed) return null
  const parsed = parseRemoteUrl(trimmed)
  return parsed.displayTarget || trimmed
}

export interface BuildBatchImportItemsParams {
  source: ImportSourceTab
  items: readonly DiscoveredRepo[]
  selectedPaths: ReadonlySet<string>
  preserveSourceTreeGroups: boolean
  groupTarget: ImportGroupTarget
}

/** 构建提交给后端 `repo_import_batch` 的批量导入负载 */
export function buildBatchImportItems({
  source,
  items,
  selectedPaths,
  preserveSourceTreeGroups,
  groupTarget,
}: BuildBatchImportItemsParams): BatchImportItem[] {
  const result: BatchImportItem[] = []
  for (const item of items) {
    if (item.status !== 'available' || !selectedPaths.has(item.path)) {
      continue
    }
    if (source === 'sourcetree' && preserveSourceTreeGroups) {
      result.push({
        path: item.path,
        name: item.name,
        groupId: null,
        groupName: item.sourceGroup?.trim() || null,
      })
      continue
    }

    if (groupTarget.kind === 'existing') {
      result.push({
        path: item.path,
        name: item.name,
        groupId: groupTarget.groupId,
        groupName: null,
      })
    } else if (groupTarget.kind === 'new') {
      const trimmedName = groupTarget.groupName.trim()
      result.push({
        path: item.path,
        name: item.name,
        groupId: null,
        groupName: trimmedName || null,
      })
    } else {
      result.push({
        path: item.path,
        name: item.name,
        groupId: null,
        groupName: null,
      })
    }
  }
  return result
}
