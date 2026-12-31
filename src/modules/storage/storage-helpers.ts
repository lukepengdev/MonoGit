import type {
  CacheCleanResult,
  CacheCleanTarget,
  CacheEcosystem,
  CacheEntryItem,
  CacheTier,
  GitGcResult,
  OrphanDerivedDataItem,
  OrphanRunnerCacheItem,
  OverviewCacheScanResult,
  PrunableWorktreeItem,
  RepoCacheScanResult,
} from '@/lib/cache-api'
import type { MessageKey } from '@/lib/i18n'

export type StorageRepoFilter = 'all' | 'stale' | 'large'

export const STORAGE_REPO_FILTERS: readonly StorageRepoFilter[] = ['all', 'stale', 'large']

export const STORAGE_DORMANT_DAYS = 30
export const STORAGE_DORMANT_SECONDS = STORAGE_DORMANT_DAYS * 24 * 60 * 60
export const STORAGE_LARGE_REPO_BYTES = 1024 * 1024 * 1024

export type RepoLastOpenedLookup =
  | Readonly<Record<string, number>>
  | ReadonlyMap<string, number>

function readLastOpenedMs(
  map: RepoLastOpenedLookup | undefined,
  repoPath: string,
): number | undefined {
  if (!map) return undefined
  if (map instanceof Map) {
    return map.get(repoPath)
  }
  return (map as Readonly<Record<string, number>>)[repoPath]
}

/**
 * 判定仓库是否超过 30 天未活跃（休眠仓）：
 * 优先对比 `lastCommitAt`（秒级时间戳）；若尚无提交（`null`），回退比较 `lastOpenedMs`（毫秒级）。
 */
export function isRepoDormant(
  repo: Pick<RepoCacheScanResult, 'lastCommitAt'>,
  nowSec: number,
  lastOpenedMs?: number,
): boolean {
  if (!Number.isFinite(nowSec)) return false
  if (repo.lastCommitAt !== null && Number.isFinite(repo.lastCommitAt)) {
    return nowSec - repo.lastCommitAt > STORAGE_DORMANT_SECONDS
  }
  if (
    typeof lastOpenedMs === 'number' &&
    Number.isFinite(lastOpenedMs) &&
    lastOpenedMs > 0
  ) {
    const openedSec = lastOpenedMs / 1000
    return nowSec - openedSec > STORAGE_DORMANT_SECONDS
  }
  return false
}

export function getRepoBuildCacheItems(
  repo: Pick<RepoCacheScanResult, 'items'>,
): CacheEntryItem[] {
  return repo.items.filter(
    (item) => isSafeCacheTier(item.tier) && clampNonNegative(item.reclaimableBytes) > 0,
  )
}

export function getRepoBuildCacheBytes(
  repo: Pick<RepoCacheScanResult, 'buildReclaimableBytes' | 'externalReclaimableBytes'>,
): number {
  return (
    clampNonNegative(repo.buildReclaimableBytes) +
    clampNonNegative(repo.externalReclaimableBytes)
  )
}

export function isRepoCleanableInOverview(
  repo: Pick<
    RepoCacheScanResult,
    'error' | 'buildReclaimableBytes' | 'externalReclaimableBytes'
  >,
): boolean {
  return repo.error === null && getRepoBuildCacheBytes(repo) > 0
}

export function isRepoLargeCache(
  repo: Pick<RepoCacheScanResult, 'buildReclaimableBytes' | 'externalReclaimableBytes'>,
): boolean {
  return getRepoBuildCacheBytes(repo) >= STORAGE_LARGE_REPO_BYTES
}

export function matchesStorageQuery(
  repo: Pick<RepoCacheScanResult, 'repoName' | 'repoPath'>,
  query: string,
): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return (
    repo.repoName.toLowerCase().includes(needle) ||
    repo.repoPath.toLowerCase().includes(needle)
  )
}

export function countStorageRepoFilters(
  repos: readonly RepoCacheScanResult[],
  repoLastOpenedMap?: RepoLastOpenedLookup,
  nowSec: number = Math.floor(Date.now() / 1000),
): Record<StorageRepoFilter, number> {
  let all = 0
  let stale = 0
  let large = 0
  for (const repo of repos) {
    if (!isRepoCleanableInOverview(repo)) continue
    all += 1
    const lastOpenedMs = readLastOpenedMs(repoLastOpenedMap, repo.repoPath)
    if (isRepoDormant(repo, nowSec, lastOpenedMs)) stale += 1
    if (isRepoLargeCache(repo)) large += 1
  }
  return {
    all,
    stale,
    large,
  }
}

/**
 * 过滤可清理项目缓存结果，并按可清理编译缓存大小降序、仓库名称升序排列。
 */
export function filterAndSortRepoCaches(
  repos: readonly RepoCacheScanResult[],
  query: string,
  filter: StorageRepoFilter,
  repoLastOpenedMap?: RepoLastOpenedLookup,
  nowSec: number = Math.floor(Date.now() / 1000),
): RepoCacheScanResult[] {
  const filtered = repos.filter((repo) => {
    if (!isRepoCleanableInOverview(repo)) return false
    if (!matchesStorageQuery(repo, query)) return false
    if (filter === 'stale') {
      const lastOpenedMs = readLastOpenedMs(repoLastOpenedMap, repo.repoPath)
      return isRepoDormant(repo, nowSec, lastOpenedMs)
    }
    if (filter === 'large') {
      return isRepoLargeCache(repo)
    }
    return true
  })

  return filtered.sort((a, b) => {
    const buildDiff = getRepoBuildCacheBytes(b) - getRepoBuildCacheBytes(a)
    if (buildDiff !== 0) {
      return buildDiff
    }
    const byName = a.repoName.localeCompare(b.repoName)
    if (byName !== 0) return byName
    return a.repoPath.localeCompare(b.repoPath)
  })
}

export function isSafeCacheTier(tier: CacheTier): boolean {
  return tier === 'build-artifact' || tier === 'external-attributed'
}

export function isSafeCleanItem(item: Pick<CacheEntryItem, 'tier' | 'unignoredWarning'>): boolean {
  return isSafeCacheTier(item.tier) && !item.unignoredWarning
}

function toTargetSet(selectedRepoPaths: ReadonlySet<string> | readonly string[]): ReadonlySet<string> {
  return selectedRepoPaths instanceof Set ? selectedRepoPaths : new Set(selectedRepoPaths)
}

/**
 * 收集选中仓库中可安全清理的编译缓存（构建产物 + 外部归属编译缓存）目标，
 * 自动跳过正在运行的工作区与未写入 .gitignore 的风险目录。
 */
export function selectSafeTargets(
  repos: readonly RepoCacheScanResult[],
  selectedRepoPaths: ReadonlySet<string> | readonly string[],
): CacheCleanTarget[] {
  const selectedSet = toTargetSet(selectedRepoPaths)
  if (selectedSet.size === 0) return []

  const seenPaths = new Set<string>()
  const targets: CacheCleanTarget[] = []

  for (const repo of repos) {
    if (!selectedSet.has(repo.repoPath)) continue
    if (repo.hasActiveRun) continue

    for (const item of repo.items) {
      if (item.unignoredWarning) continue
      if (!isSafeCacheTier(item.tier)) continue
      if (clampNonNegative(item.reclaimableBytes) <= 0) continue
      if (seenPaths.has(item.absPath)) continue
      seenPaths.add(item.absPath)
      targets.push({
        absPath: item.absPath,
        repoPath: item.repoPath ?? repo.repoPath,
        worktreePath: item.worktreePath,
        tier: item.tier,
      })
    }
  }

  return targets
}

export interface StorageBarSegments {
  sourcePct: number
  gitDirPct: number
  buildPct: number
  externalPct: number
  dependencyPct: number
  totalBytes: number
}

function clampNonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0
}

function floorPct4(bytes: number, denominator: number): number {
  if (bytes <= 0 || denominator <= 0) return 0
  return Math.floor((bytes / denominator) * 1_000_000) / 10_000
}

/**
 * 计算仓库磁盘构成堆叠条百分比（source / gitDir / build / external / dependency），
 * 确保五段比例总和始终 <= 100%。
 */
export function computeStorageBarSegments(
  repo: Pick<
    RepoCacheScanResult,
    | 'totalDiskBytes'
    | 'sourceBytes'
    | 'gitDirBytes'
    | 'buildReclaimableBytes'
    | 'externalReclaimableBytes'
    | 'dependencyReclaimableBytes'
  >,
): StorageBarSegments {
  const source = clampNonNegative(repo.sourceBytes)
  const gitDir = clampNonNegative(repo.gitDirBytes)
  const build = clampNonNegative(repo.buildReclaimableBytes)
  const external = clampNonNegative(repo.externalReclaimableBytes)
  const dependency = clampNonNegative(repo.dependencyReclaimableBytes)

  const partSum = source + gitDir + build + external + dependency
  const denominator = Math.max(clampNonNegative(repo.totalDiskBytes), partSum)

  if (denominator <= 0) {
    return {
      sourcePct: 0,
      gitDirPct: 0,
      buildPct: 0,
      externalPct: 0,
      dependencyPct: 0,
      totalBytes: 0,
    }
  }

  return {
    sourcePct: floorPct4(source, denominator),
    gitDirPct: floorPct4(gitDir, denominator),
    buildPct: floorPct4(build, denominator),
    externalPct: floorPct4(external, denominator),
    dependencyPct: floorPct4(dependency, denominator),
    totalBytes: denominator,
  }
}

export interface WorktreeCacheGroup {
  key: string
  worktreePath: string | null
  worktreeLabel: string | null
  isLinkedWorktree: boolean
  totalReclaimableBytes: number
  items: CacheEntryItem[]
}

const TIER_PRIORITY: Record<CacheTier, number> = {
  'build-artifact': 0,
  'external-attributed': 1,
  dependency: 2,
}

export function groupItemsByWorktree(
  items: readonly CacheEntryItem[],
): WorktreeCacheGroup[] {
  const groups = new Map<string, WorktreeCacheGroup>()

  for (const item of items) {
    const key = item.worktreePath
      ? `wt:${item.worktreePath}`
      : item.repoPath
        ? `repo:${item.repoPath}`
        : 'external'

    let group = groups.get(key)
    if (!group) {
      group = {
        key,
        worktreePath: item.worktreePath,
        worktreeLabel: item.worktreeLabel,
        isLinkedWorktree: item.isLinkedWorktree,
        totalReclaimableBytes: 0,
        items: [],
      }
      groups.set(key, group)
    }

    group.totalReclaimableBytes += clampNonNegative(item.reclaimableBytes)
    group.items.push(item)
  }

  const ordered = Array.from(groups.values())
  for (const group of ordered) {
    group.items.sort((a, b) => {
      const tierDiff = (TIER_PRIORITY[a.tier] ?? 9) - (TIER_PRIORITY[b.tier] ?? 9)
      if (tierDiff !== 0) return tierDiff
      if (b.reclaimableBytes !== a.reclaimableBytes) {
        return b.reclaimableBytes - a.reclaimableBytes
      }
      return a.displayPath.localeCompare(b.displayPath)
    })
  }

  ordered.sort((a, b) => {
    if (a.isLinkedWorktree !== b.isLinkedWorktree) {
      return a.isLinkedWorktree ? 1 : -1
    }
    if ((a.worktreePath === null) !== (b.worktreePath === null)) {
      return a.worktreePath === null ? 1 : -1
    }
    return (a.worktreeLabel ?? a.worktreePath ?? '').localeCompare(
      b.worktreeLabel ?? b.worktreePath ?? '',
    )
  })

  return ordered
}

export interface OverviewStorageStats {
  buildReclaimableBytes: number
  cleanableRepoCount: number
  dormantReclaimableBytes: number
  dormantRepoCount: number
  orphanCacheBytes: number
  orphanCacheCount: number
  prunableWorktreeCount: number
}

export function computeOverviewStorageStats(
  overview: OverviewCacheScanResult | null,
  repoLastOpenedMap?: RepoLastOpenedLookup,
  nowSec: number = Math.floor(Date.now() / 1000),
): OverviewStorageStats {
  const buildReclaimableBytes = overview
    ? clampNonNegative(overview.totalBuildReclaimableBytes) +
      clampNonNegative(overview.totalExternalReclaimableBytes)
    : 0

  let cleanableRepoCount = 0
  let dormantReclaimableBytes = 0
  let dormantRepoCount = 0
  if (overview) {
    for (const repo of overview.repos) {
      if (!isRepoCleanableInOverview(repo)) continue
      cleanableRepoCount += 1
      const lastOpenedMs = readLastOpenedMs(repoLastOpenedMap, repo.repoPath)
      if (isRepoDormant(repo, nowSec, lastOpenedMs)) {
        dormantRepoCount += 1
        dormantReclaimableBytes += getRepoBuildCacheBytes(repo)
      }
    }
  }

  const orphanDerivedCount = overview?.orphanDerivedData.length ?? 0
  const orphanRunnerCount = overview?.orphanRunnerCaches.length ?? 0
  const orphanCacheCount = orphanDerivedCount + orphanRunnerCount
  const prunableWorktreeCount = overview?.prunableWorktrees.length ?? 0
  const orphanCacheBytes = overview
    ? overview.orphanDerivedData.reduce(
        (sum, item) => sum + clampNonNegative(item.reclaimableBytes),
        0,
      ) +
      overview.orphanRunnerCaches.reduce(
        (sum, item) => sum + clampNonNegative(item.reclaimableBytes),
        0,
      )
    : 0

  return {
    buildReclaimableBytes,
    cleanableRepoCount,
    dormantReclaimableBytes,
    dormantRepoCount,
    orphanCacheBytes,
    orphanCacheCount,
    prunableWorktreeCount,
  }
}

export type OverviewStaleItem =
  | {
      kind: 'prunable-worktree'
      id: string
      worktree: PrunableWorktreeItem
    }
  | {
      kind: 'orphan-derived-data'
      id: string
      derivedData: OrphanDerivedDataItem
    }
  | {
      kind: 'orphan-runner-cache'
      id: string
      runnerCache: OrphanRunnerCacheItem
    }

export function collectOverviewStaleItems(
  overview: OverviewCacheScanResult | null,
): OverviewStaleItem[] {
  if (!overview) return []

  const worktrees: OverviewStaleItem[] = overview.prunableWorktrees.map((worktree) => ({
    kind: 'prunable-worktree',
    id: worktree.id,
    worktree,
  }))

  const orphanCaches: Array<{ bytes: number; name: string; item: OverviewStaleItem }> = [
    ...overview.orphanDerivedData.map((derivedData) => ({
      bytes: clampNonNegative(derivedData.reclaimableBytes),
      name: derivedData.dirName,
      item: {
        kind: 'orphan-derived-data' as const,
        id: derivedData.id,
        derivedData,
      },
    })),
    ...overview.orphanRunnerCaches.map((runnerCache) => ({
      bytes: clampNonNegative(runnerCache.reclaimableBytes),
      name: runnerCache.dirName,
      item: {
        kind: 'orphan-runner-cache' as const,
        id: runnerCache.id,
        runnerCache,
      },
    })),
  ]

  orphanCaches.sort((a, b) => {
    if (b.bytes !== a.bytes) return b.bytes - a.bytes
    return a.name.localeCompare(b.name)
  })

  return [...worktrees, ...orphanCaches.map((entry) => entry.item)]
}

export interface StaleSelectionSummary {
  pruneRepoPaths: string[]
  effectivePruneCount: number
  cacheTargets: CacheCleanTarget[]
  cacheCount: number
  estimatedFreedBytes: number
}

export function summarizeStaleSelection(
  selectedItems: readonly OverviewStaleItem[],
  allPrunableWorktrees: readonly PrunableWorktreeItem[],
): StaleSelectionSummary {
  const pruneRepoSet = new Set<string>()
  const pruneRepoPaths: string[] = []
  const seenCachePaths = new Set<string>()
  const cacheTargets: CacheCleanTarget[] = []
  let estimatedFreedBytes = 0

  for (const item of selectedItems) {
    if (item.kind === 'prunable-worktree') {
      if (!pruneRepoSet.has(item.worktree.repoPath)) {
        pruneRepoSet.add(item.worktree.repoPath)
        pruneRepoPaths.push(item.worktree.repoPath)
      }
      continue
    }

    const raw =
      item.kind === 'orphan-derived-data' ? item.derivedData : item.runnerCache
    if (seenCachePaths.has(raw.absPath)) continue
    seenCachePaths.add(raw.absPath)
    estimatedFreedBytes += clampNonNegative(raw.reclaimableBytes)
    cacheTargets.push({
      absPath: raw.absPath,
      repoPath: null,
      worktreePath: null,
      tier: 'external-attributed',
    })
  }

  let effectivePruneCount = 0
  if (pruneRepoSet.size > 0) {
    for (const wt of allPrunableWorktrees) {
      if (pruneRepoSet.has(wt.repoPath)) {
        effectivePruneCount += 1
      }
    }
    if (effectivePruneCount === 0) {
      effectivePruneCount = pruneRepoSet.size
    }
  }

  return {
    pruneRepoPaths,
    effectivePruneCount,
    cacheTargets,
    cacheCount: cacheTargets.length,
    estimatedFreedBytes,
  }
}

export function getRunnerCacheCategoryLabel(category: string): string {
  switch (category) {
    case 'derived-data':
      return 'DerivedData'
    case 'spm':
      return 'SwiftPM'
    case 'cargo':
      return 'Cargo'
    default:
      return category
  }
}

export interface CleanSelectionSummary {
  count: number
  estimatedFreedBytes: number
  hasHardlinks: boolean
  totalSharedHardlinkBytes: number
  hasDependencies: boolean
  hasUnignored: boolean
  sampleHints: string[]
}

export function summarizeCleanSelection(
  items: readonly Pick<
    CacheEntryItem,
    | 'absPath'
    | 'reclaimableBytes'
    | 'sharedHardlinkBytes'
    | 'hasSharedHardlinks'
    | 'tier'
    | 'unignoredWarning'
    | 'rebuildHint'
  >[],
): CleanSelectionSummary {
  const seen = new Set<string>()
  const hintSeen = new Set<string>()
  const sampleHints: string[] = []
  let estimatedFreedBytes = 0
  let totalSharedHardlinkBytes = 0
  let hasHardlinks = false
  let hasDependencies = false
  let hasUnignored = false

  for (const item of items) {
    if (seen.has(item.absPath)) continue
    seen.add(item.absPath)
    estimatedFreedBytes += clampNonNegative(item.reclaimableBytes)
    if (item.hasSharedHardlinks || item.sharedHardlinkBytes > 0) {
      hasHardlinks = true
      totalSharedHardlinkBytes += clampNonNegative(item.sharedHardlinkBytes)
    }
    if (item.tier === 'dependency') {
      hasDependencies = true
    }
    if (item.unignoredWarning) {
      hasUnignored = true
    }
    const hint = item.rebuildHint.trim()
    if (hint && !hintSeen.has(hint) && sampleHints.length < 3) {
      hintSeen.add(hint)
      sampleHints.push(hint)
    }
  }

  return {
    count: seen.size,
    estimatedFreedBytes,
    hasHardlinks,
    totalSharedHardlinkBytes,
    hasDependencies,
    hasUnignored,
    sampleHints,
  }
}

export function getCacheTierLabelKey(tier: CacheTier): MessageKey {
  switch (tier) {
    case 'build-artifact':
      return 'storage.tier.buildArtifact'
    case 'external-attributed':
      return 'storage.tier.externalAttributed'
    case 'dependency':
      return 'storage.tier.dependency'
  }
}

export function getCacheEcosystemLabel(ecosystem: CacheEcosystem | string): string {
  switch (ecosystem) {
    case 'rust':
      return 'Rust'
    case 'node':
      return 'Node'
    case 'xcode':
      return 'Xcode'
    case 'android':
      return 'Android'
    case 'harmony':
      return 'HarmonyOS'
    case 'python':
      return 'Python'
    case 'cmake':
      return 'CMake'
    case 'java':
      return 'Java'
    case 'flutter':
      return 'Flutter'
    case 'monogit-runner':
      return 'Runner'
    default:
      return ecosystem
  }
}

export function createCleanJobId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `clean-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

export function buildCleanConfirmDescription(
  summary: CleanSelectionSummary,
  formatBytes: (bytes: number) => string,
  translate: (key: MessageKey, params?: Record<string, string | number>) => string,
): string {
  const parts: string[] = [
    translate('storage.confirm.baseDesc', {
      count: summary.count,
      size: formatBytes(summary.estimatedFreedBytes),
    }),
  ]
  if (summary.hasDependencies) {
    parts.push(translate('storage.confirm.depsNotice'))
  }
  if (summary.sampleHints.length > 0) {
    parts.push(
      translate('storage.confirm.rebuildHints', {
        hints: summary.sampleHints.join(' · '),
      }),
    )
  }
  if (summary.hasHardlinks && summary.totalSharedHardlinkBytes > 0) {
    parts.push(
      translate('storage.confirm.hardlinkNotice', {
        shared: formatBytes(summary.totalSharedHardlinkBytes),
      }),
    )
  }
  if (summary.hasUnignored) {
    parts.push(translate('storage.confirm.unignoredNotice'))
  }
  return parts.join(' ')
}

export function buildCleanResultToast(
  res: CacheCleanResult,
  formatBytes: (bytes: number) => string,
  translate: (key: MessageKey, params?: Record<string, string | number>) => string,
): { title: string; variant: 'success' | 'warning' | 'danger' } {
  if (res.failedCount === 0) {
    return {
      title: translate('storage.toast.cleanedAll', {
        count: res.succeededCount,
        size: formatBytes(res.freedBytes),
      }),
      variant: 'success',
    }
  }
  if (res.succeededCount > 0) {
    return {
      title: translate('storage.toast.cleanedPartial', {
        succeeded: res.succeededCount,
        failed: res.failedCount,
        size: formatBytes(res.freedBytes),
      }),
      variant: 'warning',
    }
  }
  const firstErr =
    res.outcomes.find((o) => !o.ok && o.error)?.error ?? translate('error.actionFailed')
  return {
    title: translate('storage.toast.cleanedFailed', { error: firstErr }),
    variant: 'danger',
  }
}

export function buildGitGcToast(
  res: GitGcResult,
  formatBytes: (bytes: number) => string,
  translate: (key: MessageKey, params?: Record<string, string | number>) => string,
): { title: string; variant: 'success' | 'neutral' } {
  if (res.freedBytes > 0) {
    return {
      title: translate('storage.toast.gcFreed', {
        freed: formatBytes(res.freedBytes),
        before: formatBytes(res.beforeBytes),
        after: formatBytes(res.afterBytes),
      }),
      variant: 'success',
    }
  }
  return {
    title: translate('storage.toast.gcCompact', {
      size: formatBytes(res.afterBytes),
    }),
    variant: 'neutral',
  }
}
