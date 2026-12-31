import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { t } from '@/lib/i18n/locales'
import { isTauriRuntime } from '@/lib/tauri'

export type CacheTier = 'build-artifact' | 'external-attributed' | 'dependency'

export type CacheEcosystem =
  | 'rust'
  | 'node'
  | 'xcode'
  | 'android'
  | 'harmony'
  | 'python'
  | 'cmake'
  | 'java'
  | 'flutter'
  | 'monogit-runner'

export interface CacheEntryItem {
  id: string
  repoPath: string | null
  worktreePath: string | null
  worktreeLabel: string | null
  isLinkedWorktree: boolean
  absPath: string
  displayPath: string
  ruleId: string
  ecosystem: CacheEcosystem
  tier: CacheTier
  logicalBytes: number
  diskBytes: number
  reclaimableBytes: number
  sharedHardlinkBytes: number
  hasSharedHardlinks: boolean
  unignoredWarning: boolean
  rebuildHint: string
  fileCount: number
}

export interface PrunableWorktreeItem {
  id: string
  repoPath: string
  repoName: string
  worktreePath: string
  worktreeLabel: string
  branch: string | null
  agent: string
  pruneReason: string | null
}

export interface RepoCacheScanResult {
  repoPath: string
  repoName: string
  lastCommitAt: number | null
  totalDiskBytes: number
  gitDirBytes: number
  sourceBytes: number
  buildReclaimableBytes: number
  externalReclaimableBytes: number
  dependencyReclaimableBytes: number
  totalReclaimableBytes: number
  totalLogicalBytes: number
  worktreeCount: number
  hasActiveRun: boolean
  items: CacheEntryItem[]
  prunableWorktrees: PrunableWorktreeItem[]
  scannedAt: number
  elapsedMs: number
  error: string | null
}

export interface OrphanDerivedDataItem {
  id: string
  absPath: string
  dirName: string
  workspacePath: string | null
  diskBytes: number
  reclaimableBytes: number
  fileCount: number
  lastModifiedAt: number | null
}

export interface OrphanRunnerCacheItem {
  id: string
  absPath: string
  dirName: string
  category: 'derived-data' | 'spm' | 'cargo' | string
  diskBytes: number
  reclaimableBytes: number
  fileCount: number
  lastModifiedAt: number | null
}

export interface OverviewCacheScanResult {
  repos: RepoCacheScanResult[]
  orphanDerivedData: OrphanDerivedDataItem[]
  orphanRunnerCaches: OrphanRunnerCacheItem[]
  prunableWorktrees: PrunableWorktreeItem[]
  totalBuildReclaimableBytes: number
  totalExternalReclaimableBytes: number
  totalDependencyReclaimableBytes: number
  totalOrphanBytes: number
  totalGitDirBytes: number
  scannedAt: number
  elapsedMs: number
  cancelled: boolean
}

export interface CacheCleanTarget {
  absPath: string
  repoPath: string | null
  worktreePath: string | null
  tier: CacheTier
}

export interface CacheCleanItemOutcome {
  absPath: string
  ok: boolean
  freedBytes: number
  error: string | null
}

export interface CacheCleanResult {
  succeededCount: number
  failedCount: number
  freedBytes: number
  outcomes: CacheCleanItemOutcome[]
}

export interface CacheCleanProgressEvent {
  jobId: string
  completed: number
  total: number
  currentPath: string
  freedBytes: number
  done: boolean
}

export interface GitGcResult {
  repoPath: string
  beforeBytes: number
  afterBytes: number
  freedBytes: number
}

function extractBaseName(repoPath: string): string {
  const normalized = repoPath.replace(/[/\\]+$/, '')
  const parts = normalized.split(/[/\\]/)
  return parts[parts.length - 1] || repoPath
}

function emptyRepoScanResult(repoPath: string): RepoCacheScanResult {
  return {
    repoPath,
    repoName: extractBaseName(repoPath),
    lastCommitAt: null,
    totalDiskBytes: 0,
    gitDirBytes: 0,
    sourceBytes: 0,
    buildReclaimableBytes: 0,
    externalReclaimableBytes: 0,
    dependencyReclaimableBytes: 0,
    totalReclaimableBytes: 0,
    totalLogicalBytes: 0,
    worktreeCount: 1,
    hasActiveRun: false,
    items: [],
    prunableWorktrees: [],
    scannedAt: Date.now(),
    elapsedMs: 0,
    error: null,
  }
}

export async function cacheScanRepo(
  repoPath: string,
  forceRefresh?: boolean,
): Promise<RepoCacheScanResult> {
  if (!isTauriRuntime()) {
    return emptyRepoScanResult(repoPath)
  }
  return invoke<RepoCacheScanResult>('cache_scan_repo', {
    repoPath,
    forceRefresh: forceRefresh ?? null,
  })
}

export async function cacheScanOverview(
  repoPaths: string[],
  forceRefresh?: boolean,
): Promise<OverviewCacheScanResult> {
  if (!isTauriRuntime()) {
    return {
      repos: repoPaths.map(emptyRepoScanResult),
      orphanDerivedData: [],
      orphanRunnerCaches: [],
      prunableWorktrees: [],
      totalBuildReclaimableBytes: 0,
      totalExternalReclaimableBytes: 0,
      totalDependencyReclaimableBytes: 0,
      totalOrphanBytes: 0,
      totalGitDirBytes: 0,
      scannedAt: Date.now(),
      elapsedMs: 0,
      cancelled: false,
    }
  }
  return invoke<OverviewCacheScanResult>('cache_scan_overview', {
    repoPaths,
    forceRefresh: forceRefresh ?? null,
  })
}

export async function cacheScanCancel(): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('cache_scan_cancel')
}

export async function cacheCleanItems(
  targets: CacheCleanTarget[],
  jobId?: string,
): Promise<CacheCleanResult> {
  if (!isTauriRuntime()) {
    throw new Error(t('error.actionFailed'))
  }
  return invoke<CacheCleanResult>('cache_clean_items', {
    targets,
    jobId: jobId ?? null,
  })
}

export async function cacheGitGc(repoPath: string): Promise<GitGcResult> {
  if (!isTauriRuntime()) {
    throw new Error(t('error.actionFailed'))
  }
  return invoke<GitGcResult>('cache_git_gc', { repoPath })
}

export function listenCacheCleanProgress(
  handler: (event: CacheCleanProgressEvent) => void,
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return Promise.resolve(() => {})
  }
  return listen<CacheCleanProgressEvent>('monogit://cache-clean-progress', (event) => {
    if (event.payload) {
      handler(event.payload)
    }
  }) as Promise<UnlistenFn>
}

export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B'
  }
  const kb = 1024
  const mb = kb * 1024
  const gb = mb * 1024
  const tb = gb * 1024

  if (bytes < kb) {
    return `${Math.round(bytes)} B`
  }
  if (bytes < mb) {
    return `${(bytes / kb).toFixed(1)} KB`
  }
  if (bytes < gb) {
    return `${(bytes / mb).toFixed(1)} MB`
  }
  if (bytes < tb) {
    return `${(bytes / gb).toFixed(2)} GB`
  }
  return `${(bytes / tb).toFixed(2)} TB`
}
