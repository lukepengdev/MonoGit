import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import {
  Archive,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  RefreshCw,
  Search,
  Square,
  Trash2,
  X,
} from 'lucide-react'
import {
  Button,
  CapsuleBadge,
  ConfirmDialog,
  EmptyState,
  OverlayScrollArea,
  Panel,
  PlatformIcon,
  Tooltip,
  useToast,
} from '@/components/ui'
import {
  cacheCleanGlobal,
  cacheCleanItems,
  cacheGitGc,
  cacheScanCancel,
  cacheScanGlobal,
  cacheScanOverview,
  formatStorageBytes,
  type CacheCleanTarget,
  type CacheEntryItem,
  type GlobalCacheItem,
  type GlobalCacheScanResult,
  type OrphanDerivedDataItem,
  type OverviewCacheScanResult,
  type RepoCacheScanResult,
} from '@/lib/cache-api'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import { resolveEffectivePlatform } from '@/lib/repo-platform'
import { formatInvokeError, revealInFileManager, type RepoRecord } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { MonoCheckbox } from '@/modules/overview/MonoCheckbox'
import { formatRelativeTime } from '@/modules/workspace/commit-graph'
import {
  CleanProgressBanner,
  StorageBarLegend,
  StorageDistributionBar,
  WorktreeCacheItemsList,
  useCacheCleanProgress,
} from './StorageSharedBlocks'
import {
  STORAGE_REPO_FILTERS,
  buildCleanConfirmDescription,
  buildCleanResultToast,
  buildGitGcToast,
  computeOverviewStorageStats,
  countStorageRepoFilters,
  filterAndSortRepoCaches,
  getCacheEcosystemLabel,
  isRepoDormant,
  isSafeCleanItem,
  selectDeepTargets,
  selectSafeTargets,
  summarizeCleanSelection,
  type StorageRepoFilter,
} from './storage-helpers'

export interface OverviewStorageViewProps {
  repos: readonly RepoRecord[]
  leadingToolbarSlot?: ReactNode
  onOpenRepo?: (repoId: string) => void
  onRevealPath?: (path: string) => void
  onCacheCleaned?: (affectedRepoPaths: string[]) => void
}

type PendingConfirmState =
  | {
      kind: 'entries'
      title: string
      description: string
      confirmText: string
      targets: CacheCleanTarget[]
      affectedRepoPaths: string[]
      cleanedRepoPathKey?: string
    }
  | {
      kind: 'orphan'
      title: string
      description: string
      confirmText: string
      targets: CacheCleanTarget[]
    }
  | {
      kind: 'global'
      title: string
      description: string
      confirmText: string
      cacheIds: string[]
    }

const FILTER_LABEL_KEYS: Record<
  StorageRepoFilter,
  'storage.filter.all' | 'storage.filter.stale' | 'storage.filter.large'
> = {
  all: 'storage.filter.all',
  stale: 'storage.filter.stale',
  large: 'storage.filter.large',
}

function formatClockTime(unixMs: number): string {
  if (!Number.isFinite(unixMs) || unixMs <= 0) return '—'
  const date = new Date(unixMs)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

export function OverviewStorageView({
  repos,
  leadingToolbarSlot,
  onOpenRepo,
  onRevealPath,
  onCacheCleaned,
}: OverviewStorageViewProps) {
  const { t, locale } = useI18n()
  const { toast } = useToast()
  const reducedMotion = useReducedMotion()

  const [overview, setOverview] = useState<OverviewCacheScanResult | null>(null)
  const [globalScan, setGlobalScan] = useState<GlobalCacheScanResult | null>(null)
  const [scanningOverview, setScanningOverview] = useState(false)
  const [scanningGlobal, setScanningGlobal] = useState(false)
  const [overviewError, setOverviewError] = useState<string | null>(null)

  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<StorageRepoFilter>('all')
  const [selectedRepoPaths, setSelectedRepoPaths] = useState<Set<string>>(() => new Set())
  const [expandedRepoPaths, setExpandedRepoPaths] = useState<Set<string>>(() => new Set())
  const [selectedItemsByRepo, setSelectedItemsByRepo] = useState<Record<string, Set<string>>>({})
  const [selectedOrphanPaths, setSelectedOrphanPaths] = useState<Set<string>>(() => new Set())
  const [selectedGlobalIds, setSelectedGlobalIds] = useState<Set<string>>(() => new Set())

  const [cleaning, setCleaning] = useState(false)
  const [gcRepoPath, setGcRepoPath] = useState<string | null>(null)
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirmState | null>(null)

  const searchRef = useRef<HTMLInputElement>(null)
  const overviewSeqRef = useRef(0)
  const globalSeqRef = useRef(0)
  const { cleanProgress, startProgress, finishProgress } = useCacheCleanProgress(true)

  const repoPathsKey = useMemo(
    () => JSON.stringify(repos.map((repo) => repo.path)),
    [repos],
  )
  const repoPaths = useMemo(
    () => JSON.parse(repoPathsKey) as string[],
    [repoPathsKey],
  )

  const repoByPath = useMemo(() => {
    const map = new Map<string, RepoRecord>()
    for (const repo of repos) {
      map.set(repo.path, repo)
    }
    return map
  }, [repos])

  const repoLastOpenedMap = useMemo(() => {
    const map: Record<string, number> = {}
    for (const repo of repos) {
      map[repo.path] = repo.lastOpenedAt
    }
    return map
  }, [repos])

  const runOverviewScan = useCallback(
    async (paths: string[], forceRefresh: boolean) => {
      const seq = ++overviewSeqRef.current
      setScanningOverview(true)
      setOverviewError(null)
      try {
        const res = await cacheScanOverview(paths, forceRefresh)
        if (overviewSeqRef.current !== seq) return
        setOverview(res)

        const validRepoSet = new Set(res.repos.map((r) => r.repoPath))
        setSelectedRepoPaths((prev) => {
          const next = new Set<string>()
          for (const p of prev) {
            if (validRepoSet.has(p)) next.add(p)
          }
          return next
        })

        const validOrphanSet = new Set(res.orphanDerivedData.map((o) => o.absPath))
        setSelectedOrphanPaths((prev) => {
          const next = new Set<string>()
          for (const p of prev) {
            if (validOrphanSet.has(p)) next.add(p)
          }
          return next
        })

        setSelectedItemsByRepo((prev) => {
          const next: Record<string, Set<string>> = {}
          for (const repoRes of res.repos) {
            const existingSelected = prev[repoRes.repoPath]
            if (!existingSelected) continue
            const itemPaths = new Set(repoRes.items.map((item) => item.absPath))
            const kept = new Set<string>()
            for (const p of existingSelected) {
              if (itemPaths.has(p)) kept.add(p)
            }
            next[repoRes.repoPath] = kept
          }
          return next
        })
      } catch (err) {
        if (overviewSeqRef.current !== seq) return
        setOverviewError(formatInvokeError(err))
      } finally {
        if (overviewSeqRef.current === seq) {
          setScanningOverview(false)
        }
      }
    },
    [],
  )

  const runGlobalScan = useCallback(async () => {
    const seq = ++globalSeqRef.current
    setScanningGlobal(true)
    try {
      const res = await cacheScanGlobal()
      if (globalSeqRef.current !== seq) return
      setGlobalScan(res)
      const validIds = new Set(
        res.items.filter((i) => i.exists && i.diskBytes > 0).map((i) => i.id),
      )
      setSelectedGlobalIds((prev) => {
        const next = new Set<string>()
        for (const id of prev) {
          if (validIds.has(id)) next.add(id)
        }
        return next
      })
    } catch {
      // 全局缓存异常不阻断主项目存储面板
    } finally {
      if (globalSeqRef.current === seq) {
        setScanningGlobal(false)
      }
    }
  }, [])

  useEffect(() => {
    void runOverviewScan(repoPaths, false)
  }, [repoPaths, runOverviewScan])

  useEffect(() => {
    void runGlobalScan()
  }, [runGlobalScan])

  const nowSec = Math.floor(Date.now() / 1000)

  const kpiStats = useMemo(
    () => computeOverviewStorageStats(overview, globalScan, repoLastOpenedMap, nowSec),
    [globalScan, nowSec, overview, repoLastOpenedMap],
  )

  const filterCounts = useMemo(
    () => countStorageRepoFilters(overview?.repos ?? [], repoLastOpenedMap, nowSec),
    [nowSec, overview?.repos, repoLastOpenedMap],
  )

  const visibleRepos = useMemo(
    () =>
      filterAndSortRepoCaches(
        overview?.repos ?? [],
        query,
        filter,
        repoLastOpenedMap,
        nowSec,
      ),
    [filter, nowSec, overview?.repos, query, repoLastOpenedMap],
  )

  const dormantSelectablePaths = useMemo(() => {
    if (!overview) return []
    return overview.repos
      .filter(
        (repo) =>
          !repo.hasActiveRun &&
          repo.totalReclaimableBytes > 0 &&
          isRepoDormant(repo, nowSec, repoLastOpenedMap[repo.repoPath]),
      )
      .map((repo) => repo.repoPath)
  }, [nowSec, overview, repoLastOpenedMap])

  const batchSafeTargets = useMemo(
    () => selectSafeTargets(overview?.repos ?? [], selectedRepoPaths),
    [overview?.repos, selectedRepoPaths],
  )

  const batchDeepTargets = useMemo(
    () => selectDeepTargets(overview?.repos ?? [], selectedRepoPaths),
    [overview?.repos, selectedRepoPaths],
  )

  const itemByAbsPath = useMemo(() => {
    const map = new Map<string, CacheEntryItem>()
    for (const repo of overview?.repos ?? []) {
      for (const item of repo.items) {
        map.set(item.absPath, item)
      }
    }
    return map
  }, [overview?.repos])

  const batchSafeItems = useMemo(
    () =>
      batchSafeTargets
        .map((tItem) => itemByAbsPath.get(tItem.absPath))
        .filter((x): x is CacheEntryItem => Boolean(x)),
    [batchSafeTargets, itemByAbsPath],
  )

  const batchDeepItems = useMemo(
    () =>
      batchDeepTargets
        .map((tItem) => itemByAbsPath.get(tItem.absPath))
        .filter((x): x is CacheEntryItem => Boolean(x)),
    [batchDeepTargets, itemByAbsPath],
  )

  const batchSafeSummary = useMemo(
    () => summarizeCleanSelection(batchSafeItems),
    [batchSafeItems],
  )

  const batchDeepSummary = useMemo(
    () => summarizeCleanSelection(batchDeepItems),
    [batchDeepItems],
  )

  const handleReveal = (absPath: string) => {
    if (onRevealPath) {
      onRevealPath(absPath)
    } else {
      void revealInFileManager(absPath)
    }
  }

  const toggleRepoSelect = (repoPath: string) => {
    setSelectedRepoPaths((prev) => {
      const next = new Set(prev)
      if (next.has(repoPath)) next.delete(repoPath)
      else next.add(repoPath)
      return next
    })
  }

  const toggleRepoExpand = (repoRes: RepoCacheScanResult) => {
    setExpandedRepoPaths((prev) => {
      const next = new Set(prev)
      if (next.has(repoRes.repoPath)) {
        next.delete(repoRes.repoPath)
      } else {
        next.add(repoRes.repoPath)
        setSelectedItemsByRepo((prevItems) => {
          if (prevItems[repoRes.repoPath]) return prevItems
          const defaults = new Set<string>()
          for (const item of repoRes.items) {
            if (isSafeCleanItem(item)) defaults.add(item.absPath)
          }
          return { ...prevItems, [repoRes.repoPath]: defaults }
        })
      }
      return next
    })
  }

  const toggleRepoItem = (repoPath: string, absPath: string) => {
    setSelectedItemsByRepo((prev) => {
      const current = new Set(prev[repoPath] ?? [])
      if (current.has(absPath)) current.delete(absPath)
      else current.add(absPath)
      return { ...prev, [repoPath]: current }
    })
  }

  const selectSafeItemsForRepo = (repoRes: RepoCacheScanResult) => {
    const next = new Set<string>()
    for (const item of repoRes.items) {
      if (isSafeCleanItem(item)) next.add(item.absPath)
    }
    setSelectedItemsByRepo((prev) => ({ ...prev, [repoRes.repoPath]: next }))
  }

  const openCleanEntriesConfirm = (
    targets: CacheCleanTarget[],
    items: readonly CacheEntryItem[],
    cleanedRepoPathKey?: string,
  ) => {
    if (targets.length === 0) return
    const summary = summarizeCleanSelection(items)
    const affectedRepoPaths = Array.from(
      new Set(targets.map((target) => target.repoPath).filter((p): p is string => Boolean(p))),
    )
    setPendingConfirm({
      kind: 'entries',
      title: t('storage.confirm.title'),
      description: buildCleanConfirmDescription(summary, formatStorageBytes, t),
      confirmText: t('storage.confirm.action', {
        size: formatStorageBytes(summary.estimatedFreedBytes),
      }),
      targets,
      affectedRepoPaths,
      cleanedRepoPathKey,
    })
  }

  const openOrphanCleanConfirm = (items: readonly OrphanDerivedDataItem[]) => {
    if (items.length === 0) return
    const totalBytes = items.reduce((sum, item) => sum + Math.max(0, item.reclaimableBytes), 0)
    const targets: CacheCleanTarget[] = items.map((item) => ({
      absPath: item.absPath,
      repoPath: null,
      worktreePath: null,
      tier: 'external-attributed',
    }))
    setPendingConfirm({
      kind: 'orphan',
      title: t('storage.confirm.orphanTitle'),
      description: t('storage.confirm.orphanDesc', {
        count: items.length,
        size: formatStorageBytes(totalBytes),
      }),
      confirmText: t('storage.confirm.action', {
        size: formatStorageBytes(totalBytes),
      }),
      targets,
    })
  }

  const openGlobalCleanConfirm = (items: readonly GlobalCacheItem[]) => {
    if (items.length === 0) return
    const totalBytes = items.reduce((sum, item) => sum + Math.max(0, item.diskBytes), 0)
    setPendingConfirm({
      kind: 'global',
      title: t('storage.confirm.globalTitle'),
      description: t('storage.confirm.globalDesc', {
        count: items.length,
        size: formatStorageBytes(totalBytes),
      }),
      confirmText: t('storage.confirm.action', {
        size: formatStorageBytes(totalBytes),
      }),
      cacheIds: items.map((item) => item.id),
    })
  }

  const handleConfirmPending = async () => {
    if (!pendingConfirm) return
    const totalCount =
      pendingConfirm.kind === 'global'
        ? pendingConfirm.cacheIds.length
        : pendingConfirm.targets.length

    const jobId = startProgress(totalCount)
    setCleaning(true)

    try {
      const res =
        pendingConfirm.kind === 'global'
          ? await cacheCleanGlobal(pendingConfirm.cacheIds, jobId)
          : await cacheCleanItems(pendingConfirm.targets, jobId)

      toast(buildCleanResultToast(res, formatStorageBytes, t))

      const kind = pendingConfirm.kind
      const affected =
        pendingConfirm.kind === 'entries' ? pendingConfirm.affectedRepoPaths : []
      const cleanedRepoKey =
        pendingConfirm.kind === 'entries' ? pendingConfirm.cleanedRepoPathKey : undefined
      setPendingConfirm(null)

      if (kind === 'global') {
        setSelectedGlobalIds(new Set())
        await runGlobalScan()
      } else {
        if (kind === 'orphan') {
          setSelectedOrphanPaths(new Set())
        } else if (cleanedRepoKey) {
          setSelectedItemsByRepo((prev) => ({
            ...prev,
            [cleanedRepoKey]: new Set(),
          }))
        } else {
          setSelectedRepoPaths(new Set())
        }
        await runOverviewScan(repoPaths, true)
        if (affected.length > 0) {
          onCacheCleaned?.(affected)
        }
      }
    } catch (err) {
      toast({
        title: t('storage.toast.cleanedFailed', { error: formatInvokeError(err) }),
        variant: 'danger',
      })
    } finally {
      finishProgress()
      setCleaning(false)
    }
  }

  const handleCancelScan = async () => {
    try {
      await cacheScanCancel()
      toast({
        title: t('storage.toast.scanCancelled'),
        variant: 'neutral',
        duration: 2000,
      })
    } catch {
      // 忽略取消竞态错误
    }
  }

  const handleGitGc = async (repoPath: string) => {
    setGcRepoPath(repoPath)
    try {
      const res = await cacheGitGc(repoPath)
      toast(buildGitGcToast(res, formatStorageBytes, t))
      if (res.freedBytes > 0) {
        onCacheCleaned?.([repoPath])
      }
      await runOverviewScan(repoPaths, true)
    } catch (err) {
      toast({
        title: t('error.actionFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    } finally {
      setGcRepoPath(null)
    }
  }

  const orphanItems = overview?.orphanDerivedData ?? []
  const selectedOrphanItems = useMemo(
    () => orphanItems.filter((item) => selectedOrphanPaths.has(item.absPath)),
    [orphanItems, selectedOrphanPaths],
  )

  const globalItems = globalScan?.items ?? []
  const selectedGlobalItems = useMemo(
    () => globalItems.filter((item) => selectedGlobalIds.has(item.id)),
    [globalItems, selectedGlobalIds],
  )

  const isInitialLoading = scanningOverview && !overview && repos.length > 0

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-[var(--bg)]">
      {/* 顶部工具栏：子视图切换 + 扫描时间 / 取消或强制重扫 */}
      <div className="flex shrink-0 flex-wrap items-center gap-2.5 px-6 pb-4 pt-5">
        {leadingToolbarSlot}

        <div className="ml-auto flex flex-wrap items-center gap-2">
          {overview?.cancelled && (
            <CapsuleBadge variant="warning">
              {t('storage.scan.cancelledBadge')}
            </CapsuleBadge>
          )}
          {overview && (
            <CapsuleBadge variant="subtle" mono>
              {t('storage.scan.lastScanned', {
                time: formatClockTime(overview.scannedAt),
                ms: overview.elapsedMs,
              })}
            </CapsuleBadge>
          )}

          {scanningOverview ? (
            <Tooltip content={t('storage.scan.cancelTooltip')} side="bottom">
              <Button
                variant="secondary"
                size="sm"
                leftIcon={<Square className="h-3.5 w-3.5" strokeWidth={1.75} />}
                onClick={() => void handleCancelScan()}
                className="h-9 rounded-[var(--radius-control)] px-3"
              >
                {t('storage.scan.cancel')}
              </Button>
            </Tooltip>
          ) : (
            <Tooltip content={t('storage.scan.rescanTooltip')} side="bottom">
              <Button
                variant="secondary"
                size="sm"
                disabled={cleaning}
                leftIcon={<RefreshCw className="h-3.5 w-3.5" strokeWidth={1.65} />}
                onClick={() => {
                  void runOverviewScan(repoPaths, true)
                  void runGlobalScan()
                }}
                className="h-9 rounded-[var(--radius-control)] px-3"
              >
                {t('storage.scan.rescan')}
              </Button>
            </Tooltip>
          )}
        </div>
      </div>

      <OverlayScrollArea
        scrollResetKey="overview-storage"
        className="min-h-0 flex-1"
        viewportClassName="px-6 pb-8 pt-1"
      >
        <div className="mx-auto flex w-full max-w-[1440px] flex-col gap-5">
          {cleanProgress && <CleanProgressBanner progress={cleanProgress} />}

          {/* Top KPI Panel */}
          <Panel
            eyebrow="STORAGE OVERVIEW"
            title={t('storage.kpi.title')}
            action={
              <span className="type-meta-mono text-[var(--text-tertiary)]">
                {t('storage.kpi.repoCountHint', { count: repos.length })}
              </span>
            }
          >
            {isInitialLoading ? (
              <div
                aria-busy="true"
                className="grid gap-4 divide-y divide-[var(--border-subtle)] sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x"
              >
                <div className="sr-only">{t('storage.scan.scanning')}</div>
                {Array.from({ length: 4 }, (_, idx) => (
                  <div
                    key={idx}
                    className={cn(
                      'space-y-2 pt-2 sm:pt-0',
                      idx === 0 ? 'lg:pr-4' : idx === 3 ? 'lg:pl-4' : 'lg:px-4',
                    )}
                  >
                    <div className="h-3.5 w-28 rounded-[var(--radius-2xs)] bg-[var(--border)] animate-pulse motion-reduce:animate-none" />
                    <div className="h-7 w-24 rounded-[var(--radius-2xs)] bg-[var(--border)] animate-pulse motion-reduce:animate-none" />
                    <div className="h-3.5 w-36 rounded-[var(--radius-2xs)] bg-[var(--border)] animate-pulse motion-reduce:animate-none" />
                  </div>
                ))}
              </div>
            ) : (
              <div className="grid gap-4 divide-y divide-[var(--border-subtle)] sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
                <div className="pt-1 sm:pt-0 lg:pr-4">
                  <div className="type-meta text-[var(--text-tertiary)]">
                    {t('storage.kpi.safeLabel')}
                  </div>
                  <div className="type-metric mt-1 tabular-nums text-[var(--text-primary)]">
                    {formatStorageBytes(kpiStats.safeReclaimableBytes)}
                  </div>
                  <div className="type-meta-mono mt-1 tabular-nums text-[var(--text-secondary)]">
                    {t('storage.kpi.safeSub', {
                      build: formatStorageBytes(overview?.totalBuildReclaimableBytes ?? 0),
                      external: formatStorageBytes(overview?.totalExternalReclaimableBytes ?? 0),
                    })}
                  </div>
                </div>

                <div className="pt-3 sm:pt-0 lg:px-4">
                  <div className="type-meta text-[var(--text-tertiary)]">
                    {t('storage.kpi.depsLabel')}
                  </div>
                  <div className="type-metric mt-1 tabular-nums text-[var(--text-primary)]">
                    {formatStorageBytes(kpiStats.dependencyReclaimableBytes)}
                  </div>
                  <div className="type-meta mt-1 text-[var(--text-secondary)]">
                    {t('storage.kpi.depsSub')}
                  </div>
                </div>

                <div className="pt-3 sm:pt-0 lg:px-4">
                  <div className="type-meta text-[var(--text-tertiary)]">
                    {t('storage.kpi.dormantLabel')}
                  </div>
                  <div className="type-metric mt-1 tabular-nums text-[var(--text-primary)]">
                    {formatStorageBytes(kpiStats.dormantReclaimableBytes)}
                  </div>
                  <div className="type-meta-mono mt-1 tabular-nums text-[var(--text-secondary)]">
                    {t('storage.kpi.dormantSub', { count: kpiStats.dormantRepoCount })}
                  </div>
                </div>

                <div className="pt-3 sm:pt-0 lg:pl-4">
                  <div className="type-meta text-[var(--text-tertiary)]">
                    {t('storage.kpi.orphanGlobalLabel')}
                  </div>
                  <div className="type-metric mt-1 tabular-nums text-[var(--text-primary)]">
                    {formatStorageBytes(kpiStats.orphanAndGlobalBytes)}
                  </div>
                  <div className="type-meta-mono mt-1 tabular-nums text-[var(--text-secondary)]">
                    {t('storage.kpi.orphanGlobalSub', {
                      orphan: formatStorageBytes(kpiStats.orphanBytes),
                      global: formatStorageBytes(kpiStats.globalBytes),
                    })}
                  </div>
                </div>
              </div>
            )}
          </Panel>

          {/* 错误条 */}
          {overviewError && (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-control)] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-4 py-3"
            >
              <span className="type-compact text-[var(--danger)]">{overviewError}</span>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void runOverviewScan(repoPaths, true)}
              >
                {t('storage.scan.retry')}
              </Button>
            </div>
          )}

          {/* 筛选与批量操作工具栏 */}
          {repos.length > 0 && (
            <div className="flex flex-wrap items-center gap-2.5">
              <label className="flex h-9 w-full items-center gap-2 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] px-3 text-[var(--text-tertiary)] transition-[border-color] duration-150 focus-within:border-[var(--border-hover)] sm:w-[240px]">
                <Search aria-hidden="true" className="h-4 w-4 shrink-0" strokeWidth={1.65} />
                <input
                  ref={searchRef}
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape' && query) {
                      event.preventDefault()
                      setQuery('')
                    }
                  }}
                  aria-label={t('storage.searchPlaceholder')}
                  placeholder={t('storage.searchPlaceholder')}
                  spellCheck={false}
                  autoComplete="off"
                  className="type-compact min-w-0 flex-1 bg-transparent text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)] outline-none [&::-webkit-search-cancel-button]:hidden"
                />
                {query && (
                  <Tooltip content={t('storage.clearSearch')} side="bottom">
                    <button
                      type="button"
                      onClick={() => {
                        setQuery('')
                        searchRef.current?.focus()
                      }}
                      aria-label={t('storage.clearSearch')}
                      className="focus-ring inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-pill)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                    >
                      <X className="h-3 w-3" strokeWidth={1.75} />
                    </button>
                  </Tooltip>
                )}
              </label>

              <div
                role="group"
                aria-label={t('storage.filterAria')}
                className="inline-flex h-9 items-center gap-0.5 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-[3px]"
              >
                {STORAGE_REPO_FILTERS.map((key) => {
                  const active = filter === key
                  return (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setFilter(key)}
                      className={cn(
                        'focus-ring inline-flex h-7 items-center gap-1.5 rounded-[var(--radius-sm)] border px-2.5 cursor-pointer',
                        'transition-[color,background-color,border-color] duration-150',
                        active
                          ? 'type-compact-medium border-[var(--border)] bg-[var(--surface)] text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                          : 'type-compact border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                      )}
                    >
                      <span>{t(FILTER_LABEL_KEYS[key])}</span>
                      <span className="type-badge font-mono tabular-nums text-[var(--text-quaternary)]">
                        {filterCounts[key]}
                      </span>
                    </button>
                  )
                })}
              </div>

              <Tooltip content={t('storage.selectDormantTooltip')} side="bottom">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={dormantSelectablePaths.length === 0 || cleaning}
                  onClick={() => setSelectedRepoPaths(new Set(dormantSelectablePaths))}
                  className="h-9 rounded-[var(--radius-control)] px-3"
                >
                  {t('storage.selectDormant')}
                </Button>
              </Tooltip>

              {selectedRepoPaths.size > 0 && (
                <div className="ml-auto flex flex-wrap items-center gap-2 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5">
                  <span className="type-meta-mono tabular-nums text-[var(--text-secondary)]">
                    {t('storage.batch.selectedCount', {
                      count: selectedRepoPaths.size,
                      safe: formatStorageBytes(batchSafeSummary.estimatedFreedBytes),
                      deep: formatStorageBytes(batchDeepSummary.estimatedFreedBytes),
                    })}
                  </span>

                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={cleaning || batchSafeTargets.length === 0}
                    onClick={() =>
                      openCleanEntriesConfirm(batchSafeTargets, batchSafeItems)
                    }
                  >
                    {t('storage.batch.cleanBuild')}
                  </Button>

                  <Button
                    variant="destructive"
                    size="sm"
                    disabled={cleaning || batchDeepTargets.length === 0}
                    onClick={() =>
                      openCleanEntriesConfirm(batchDeepTargets, batchDeepItems)
                    }
                  >
                    {t('storage.batch.deepClean')}
                  </Button>

                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={cleaning}
                    onClick={() => setSelectedRepoPaths(new Set())}
                  >
                    {t('storage.batch.clearSelection')}
                  </Button>
                </div>
              )}
            </div>
          )}

          {/* 项目缓存列表 Panel */}
          {repos.length === 0 ? (
            <EmptyState
              eyebrow="PROJECT CACHES"
              title={t('storage.repos.emptyTitle')}
              description={t('storage.repos.emptyDesc')}
            />
          ) : (
            <Panel
              eyebrow="PROJECT CACHES"
              title={t('storage.repos.title')}
              action={<StorageBarLegend />}
            >
              {isInitialLoading ? (
                <div className="space-y-2.5">
                  {Array.from({ length: 4 }, (_, idx) => (
                    <div
                      key={idx}
                      className="h-12 w-full rounded-[var(--radius-2xs)] bg-[var(--border)] animate-pulse motion-reduce:animate-none"
                    />
                  ))}
                </div>
              ) : visibleRepos.length === 0 ? (
                <p className="type-compact py-4 text-center text-[var(--text-tertiary)]">
                  {t('storage.repos.noMatches')}
                </p>
              ) : (
                <ul role="list" className="-mx-5 divide-y divide-[var(--border-subtle)] sm:-mx-6">
                  {visibleRepos.map((repoRes) => {
                    const repoRecord = repoByPath.get(repoRes.repoPath)
                    const effectivePlatform = repoRecord
                      ? resolveEffectivePlatform(repoRecord).primary
                      : 'generic'
                    const isDormant = isRepoDormant(
                      repoRes,
                      nowSec,
                      repoLastOpenedMap[repoRes.repoPath],
                    )
                    const isSelected = selectedRepoPaths.has(repoRes.repoPath)
                    const isExpanded = expandedRepoPaths.has(repoRes.repoPath)
                    const safeBytes =
                      repoRes.buildReclaimableBytes + repoRes.externalReclaimableBytes
                    const repoSafeTargets = selectSafeTargets([repoRes], [repoRes.repoPath])
                    const repoSafeItems = repoRes.hasActiveRun
                      ? []
                      : repoRes.items.filter(isSafeCleanItem)
                    const expandedItemSelection =
                      selectedItemsByRepo[repoRes.repoPath] ?? new Set<string>()
                    const expandedSelectedItems = repoRes.items.filter((item) =>
                      expandedItemSelection.has(item.absPath),
                    )
                    const expandedTargets: CacheCleanTarget[] = expandedSelectedItems.map(
                      (item) => ({
                        absPath: item.absPath,
                        repoPath: item.repoPath ?? repoRes.repoPath,
                        worktreePath: item.worktreePath,
                        tier: item.tier,
                      }),
                    )

                    const activityLabel = repoRes.lastCommitAt
                      ? t('storage.repos.lastActive', {
                          time: formatRelativeTime(repoRes.lastCommitAt, locale),
                        })
                      : repoRecord?.lastOpenedAt
                        ? t('storage.repos.lastOpened', {
                            time: formatRelativeTime(
                              Math.floor(repoRecord.lastOpenedAt / 1000),
                              locale,
                            ),
                          })
                        : t('storage.repos.noActivity')

                    return (
                      <li key={repoRes.repoPath} className="bg-[var(--surface)]">
                        <div className="flex flex-wrap items-center gap-3 px-5 py-3 transition-[background-color] duration-150 hover:bg-[var(--surface-hover)] motion-reduce:transition-none sm:flex-nowrap sm:px-6">
                          <MonoCheckbox
                            checked={isSelected}
                            disabled={cleaning}
                            ariaLabel={t('storage.repos.selectRepoAria', {
                              name: repoRes.repoName,
                            })}
                            onToggle={() => toggleRepoSelect(repoRes.repoPath)}
                          />

                          <Tooltip
                            content={
                              isExpanded
                                ? t('storage.repos.collapseTooltip')
                                : t('storage.repos.expandTooltip')
                            }
                            side="top"
                          >
                            <button
                              type="button"
                              aria-expanded={isExpanded}
                              aria-label={t('storage.repos.expandAria', {
                                name: repoRes.repoName,
                              })}
                              onClick={() => toggleRepoExpand(repoRes)}
                              className="focus-ring inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--selected)] hover:text-[var(--text-primary)] motion-reduce:transition-none"
                            >
                              {isExpanded ? (
                                <ChevronDown className="h-4 w-4" strokeWidth={1.75} />
                              ) : (
                                <ChevronRight className="h-4 w-4" strokeWidth={1.75} />
                              )}
                            </button>
                          </Tooltip>

                          <div
                            onClick={() => toggleRepoExpand(repoRes)}
                            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5"
                          >
                            <PlatformIcon
                              kind={effectivePlatform}
                              size={15}
                              className="shrink-0 text-[var(--text-tertiary)]"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="type-compact-medium truncate text-[var(--text-primary)]">
                                  {repoRes.repoName}
                                </span>
                                {isDormant && (
                                  <CapsuleBadge variant="warning">
                                    {t('storage.repos.dormantBadge')}
                                  </CapsuleBadge>
                                )}
                                {repoRes.hasActiveRun && (
                                  <CapsuleBadge variant="info" dot>
                                    {t('storage.repos.activeRunBadge')}
                                  </CapsuleBadge>
                                )}
                                {repoRes.worktreeCount > 1 && (
                                  <CapsuleBadge variant="subtle" mono>
                                    {t('storage.repos.worktreeCountBadge', {
                                      count: repoRes.worktreeCount,
                                    })}
                                  </CapsuleBadge>
                                )}
                              </div>
                              <div className="type-meta truncate text-[var(--text-tertiary)]">
                                {repoRes.error ? (
                                  <span className="text-[var(--danger)]">{repoRes.error}</span>
                                ) : (
                                  activityLabel
                                )}
                              </div>
                            </div>
                          </div>

                          <div className="hidden w-[160px] shrink-0 lg:block xl:w-[200px]">
                            <StorageDistributionBar repo={repoRes} />
                          </div>

                          <div className="flex shrink-0 items-center gap-4">
                            <div className="w-[72px] text-right">
                              <div className="type-badge text-[var(--text-quaternary)]">
                                {t('storage.repos.colSafe')}
                              </div>
                              <div className="type-meta-mono tabular-nums font-medium text-[var(--text-primary)]">
                                {formatStorageBytes(safeBytes)}
                              </div>
                            </div>

                            <div className="hidden w-[72px] text-right sm:block">
                              <div className="type-badge text-[var(--text-quaternary)]">
                                {t('storage.repos.colDeps')}
                              </div>
                              <div className="type-meta-mono tabular-nums text-[var(--text-secondary)]">
                                {formatStorageBytes(repoRes.dependencyReclaimableBytes)}
                              </div>
                            </div>

                            <div className="hidden w-[68px] text-right md:block">
                              <div className="type-badge text-[var(--text-quaternary)]">
                                {t('storage.repos.colGit')}
                              </div>
                              <div className="type-meta-mono tabular-nums text-[var(--text-tertiary)]">
                                {formatStorageBytes(repoRes.gitDirBytes)}
                              </div>
                            </div>

                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={
                                cleaning ||
                                repoRes.hasActiveRun ||
                                repoSafeTargets.length === 0
                              }
                              onClick={() =>
                                openCleanEntriesConfirm(repoSafeTargets, repoSafeItems)
                              }
                            >
                              {t('storage.repos.quickCleanBuild')}
                            </Button>
                          </div>
                        </div>

                        <AnimatePresence initial={false}>
                          {isExpanded && (
                            <motion.div
                              initial={reducedMotion ? { opacity: 1 } : { opacity: 0 }}
                              animate={{ opacity: 1 }}
                              exit={reducedMotion ? { opacity: 0 } : { opacity: 0 }}
                              transition={
                                reducedMotion
                                  ? motionTransitions.reduced
                                  : motionTransitions.easeSoft
                              }
                              className="space-y-3 border-t border-[var(--border-subtle)] bg-[var(--surface-raised)] px-5 py-4 sm:px-6"
                            >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex min-w-0 flex-wrap items-center gap-2">
                                <span
                                  title={repoRes.repoPath}
                                  className="type-meta-mono truncate text-[var(--text-tertiary)]"
                                >
                                  {repoRes.repoPath}
                                </span>
                                {repoRes.hasActiveRun && (
                                  <span className="type-meta text-[var(--warning)]">
                                    {t('storage.repos.activeRunHint')}
                                  </span>
                                )}
                              </div>

                              <div className="flex flex-wrap items-center gap-2">
                                {repoRecord && onOpenRepo && (
                                  <Button
                                    variant="secondary"
                                    size="sm"
                                    onClick={() => onOpenRepo(repoRecord.id)}
                                  >
                                    {t('storage.repos.openRepo')}
                                  </Button>
                                )}

                                <Tooltip content={t('storage.repos.revealFinder')} side="top">
                                  <Button
                                    variant="secondary"
                                    size="icon-sm"
                                    aria-label={t('storage.repos.revealFinder')}
                                    onClick={() => handleReveal(repoRes.repoPath)}
                                  >
                                    <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.65} />
                                  </Button>
                                </Tooltip>

                                <Tooltip content={t('storage.repos.gitGcTooltip')} side="top">
                                  <Button
                                    variant="secondary"
                                    size="sm"
                                    isLoading={gcRepoPath === repoRes.repoPath}
                                    disabled={
                                      cleaning ||
                                      gcRepoPath !== null ||
                                      repoRes.hasActiveRun
                                    }
                                    leftIcon={
                                      <Archive className="h-3.5 w-3.5" strokeWidth={1.65} />
                                    }
                                    onClick={() => void handleGitGc(repoRes.repoPath)}
                                  >
                                    {t('storage.repos.gitGc')}
                                  </Button>
                                </Tooltip>

                                {repoRes.items.length > 0 && (
                                  <>
                                    <Button
                                      variant="ghost"
                                      size="sm"
                                      disabled={cleaning || repoRes.hasActiveRun}
                                      onClick={() => selectSafeItemsForRepo(repoRes)}
                                    >
                                      {t('storage.repos.selectSafeItems')}
                                    </Button>

                                    <Button
                                      variant="destructive"
                                      size="sm"
                                      disabled={
                                        cleaning ||
                                        repoRes.hasActiveRun ||
                                        expandedTargets.length === 0
                                      }
                                      leftIcon={
                                        <Trash2 className="h-3.5 w-3.5" strokeWidth={1.65} />
                                      }
                                      onClick={() =>
                                        openCleanEntriesConfirm(
                                          expandedTargets,
                                          expandedSelectedItems,
                                          repoRes.repoPath,
                                        )
                                      }
                                    >
                                      {t('storage.repos.cleanSelectedItems', {
                                        count: expandedTargets.length,
                                      })}
                                    </Button>
                                  </>
                                )}
                              </div>
                            </div>

                            <WorktreeCacheItemsList
                              items={repoRes.items}
                              selectedPaths={expandedItemSelection}
                              disabled={cleaning || repoRes.hasActiveRun}
                              bordered={false}
                              onToggleItem={(absPath) =>
                                toggleRepoItem(repoRes.repoPath, absPath)
                              }
                              onRevealPath={handleReveal}
                            />
                            </motion.div>
                          )}
                        </AnimatePresence>
                      </li>
                    )
                  })}
                </ul>
              )}
            </Panel>
          )}

          {/* 孤儿 Xcode DerivedData Panel */}
          {orphanItems.length > 0 && (
            <Panel
              eyebrow="ORPHAN DERIVEDDATA"
              title={t('storage.orphan.title')}
              description={t('storage.orphan.description')}
              action={
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={cleaning}
                    onClick={() =>
                      setSelectedOrphanPaths(new Set(orphanItems.map((i) => i.absPath)))
                    }
                  >
                    {t('storage.orphan.selectAll')}
                  </Button>
                  {selectedOrphanItems.length > 0 ? (
                    <Button
                      variant="destructive"
                      size="sm"
                      disabled={cleaning}
                      leftIcon={<Trash2 className="h-3.5 w-3.5" strokeWidth={1.65} />}
                      onClick={() => openOrphanCleanConfirm(selectedOrphanItems)}
                    >
                      {t('storage.orphan.cleanSelected', {
                        count: selectedOrphanItems.length,
                      })}
                    </Button>
                  ) : (
                    <Button
                      variant="destructive"
                      size="sm"
                      disabled={cleaning}
                      leftIcon={<Trash2 className="h-3.5 w-3.5" strokeWidth={1.65} />}
                      onClick={() => openOrphanCleanConfirm(orphanItems)}
                    >
                      {t('storage.orphan.cleanAll')}
                    </Button>
                  )}
                </div>
              }
            >
              <ul role="list" className="-mx-5 divide-y divide-[var(--border-subtle)] sm:-mx-6">
                {orphanItems.map((item) => {
                  const checked = selectedOrphanPaths.has(item.absPath)
                  return (
                    <li
                      key={item.id}
                      className="flex items-center justify-between gap-3 px-5 py-2.5 transition-[background-color] duration-150 hover:bg-[var(--surface-hover)] motion-reduce:transition-none sm:px-6"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-3">
                        <MonoCheckbox
                          checked={checked}
                          disabled={cleaning}
                          ariaLabel={t('storage.orphan.selectAria', { name: item.dirName })}
                          onToggle={() => {
                            setSelectedOrphanPaths((prev) => {
                              const next = new Set(prev)
                              if (next.has(item.absPath)) next.delete(item.absPath)
                              else next.add(item.absPath)
                              return next
                            })
                          }}
                        />

                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="type-compact-medium truncate text-[var(--text-primary)]">
                              {item.dirName}
                            </span>
                            <span className="type-meta-mono tabular-nums text-[var(--text-quaternary)]">
                              {t('storage.repos.fileCount', {
                                count: item.fileCount.toLocaleString(),
                              })}
                            </span>
                          </div>
                          <div className="type-meta-mono truncate text-[var(--text-tertiary)]">
                            {item.workspacePath
                              ? t('storage.orphan.missingWorkspace', {
                                  path: item.workspacePath,
                                })
                              : t('storage.orphan.unknownWorkspace')}
                          </div>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-2">
                        <span className="type-meta-mono tabular-nums font-medium text-[var(--text-primary)]">
                          {formatStorageBytes(item.reclaimableBytes)}
                        </span>

                        <Tooltip content={t('storage.repos.revealFinder')} side="top">
                          <button
                            type="button"
                            aria-label={t('storage.repos.revealFinder')}
                            onClick={() => handleReveal(item.absPath)}
                            className="focus-ring inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--selected)] hover:text-[var(--text-primary)] motion-reduce:transition-none"
                          >
                            <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.65} />
                          </button>
                        </Tooltip>
                      </div>
                    </li>
                  )
                })}
              </ul>
            </Panel>
          )}

          {/* 全局工具链共享缓存 Panel */}
          <Panel
            eyebrow="GLOBAL CACHES"
            title={t('storage.global.title')}
            description={t('storage.global.description')}
            action={
              <div className="flex flex-wrap items-center gap-2">
                {globalScan && (
                  <span className="type-meta-mono tabular-nums text-[var(--text-secondary)]">
                    {formatStorageBytes(globalScan.totalBytes)}
                  </span>
                )}
                <Tooltip content={t('storage.global.refresh')} side="top">
                  <Button
                    variant="secondary"
                    size="icon-sm"
                    isLoading={scanningGlobal}
                    disabled={cleaning}
                    aria-label={t('storage.global.refresh')}
                    onClick={() => void runGlobalScan()}
                  >
                    <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.65} />
                  </Button>
                </Tooltip>
                <Button
                  variant="destructive"
                  size="sm"
                  disabled={cleaning || selectedGlobalItems.length === 0}
                  leftIcon={<Trash2 className="h-3.5 w-3.5" strokeWidth={1.65} />}
                  onClick={() => openGlobalCleanConfirm(selectedGlobalItems)}
                >
                  {t('storage.global.cleanSelected', {
                    count: selectedGlobalItems.length,
                  })}
                </Button>
              </div>
            }
          >
            {globalItems.length === 0 ? (
              <p className="type-compact py-2 text-[var(--text-tertiary)]">
                {t('storage.global.empty')}
              </p>
            ) : (
              <ul role="list" className="-mx-5 divide-y divide-[var(--border-subtle)] sm:-mx-6">
                {globalItems.map((item) => {
                  const selectable = item.exists && item.diskBytes > 0
                  const checked = selectedGlobalIds.has(item.id)
                  return (
                    <li
                      key={item.id}
                      className={cn(
                        'flex items-center justify-between gap-3 px-5 py-2.5 transition-[background-color] duration-150 hover:bg-[var(--surface-hover)] motion-reduce:transition-none sm:px-6',
                        !item.exists && 'opacity-60',
                      )}
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-3">
                        <MonoCheckbox
                          checked={checked}
                          disabled={cleaning || !selectable}
                          ariaLabel={t('storage.global.selectItemAria', { name: item.name })}
                          onToggle={() => {
                            setSelectedGlobalIds((prev) => {
                              const next = new Set(prev)
                              if (next.has(item.id)) next.delete(item.id)
                              else next.add(item.id)
                              return next
                            })
                          }}
                        />

                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="type-compact-medium text-[var(--text-primary)]">
                              {item.name}
                            </span>
                            <CapsuleBadge variant="muted">
                              {getCacheEcosystemLabel(item.ecosystem)}
                            </CapsuleBadge>
                            <CapsuleBadge
                              variant={item.cleanMethod === 'command' ? 'info' : 'subtle'}
                            >
                              {item.cleanMethod === 'command'
                                ? t('storage.global.methodCommand')
                                : t('storage.global.methodDir')}
                            </CapsuleBadge>
                          </div>

                          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                            <span
                              title={item.absPath}
                              className="type-meta-mono truncate text-[var(--text-tertiary)]"
                            >
                              {item.absPath}
                            </span>
                            {item.hint && (
                              <span className="type-meta text-[var(--text-quaternary)]">
                                · {item.hint}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-2">
                        {item.exists ? (
                          <>
                            <div className="text-right">
                              <div className="type-meta-mono tabular-nums font-medium text-[var(--text-primary)]">
                                {formatStorageBytes(item.diskBytes)}
                              </div>
                              <div className="type-badge font-mono tabular-nums text-[var(--text-quaternary)]">
                                {t('storage.repos.fileCount', {
                                  count: item.fileCount.toLocaleString(),
                                })}
                              </div>
                            </div>

                            <Tooltip content={t('storage.repos.revealFinder')} side="top">
                              <button
                                type="button"
                                aria-label={t('storage.repos.revealFinder')}
                                onClick={() => handleReveal(item.absPath)}
                                className="focus-ring inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--selected)] hover:text-[var(--text-primary)] motion-reduce:transition-none"
                              >
                                <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.65} />
                              </button>
                            </Tooltip>
                          </>
                        ) : (
                          <span className="type-meta text-[var(--text-quaternary)]">
                            {t('storage.global.notFound')}
                          </span>
                        )}
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
          </Panel>
        </div>
      </OverlayScrollArea>

      <ConfirmDialog
        open={pendingConfirm !== null}
        onOpenChange={(next) => {
          if (!next && !cleaning) setPendingConfirm(null)
        }}
        title={pendingConfirm?.title ?? ''}
        description={pendingConfirm?.description ?? ''}
        confirmText={pendingConfirm?.confirmText}
        destructive
        isLoading={cleaning}
        onConfirm={() => void handleConfirmPending()}
      />
    </div>
  )
}
