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
  ChevronDown,
  ChevronRight,
  FolderOpen,
  GitBranch,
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
  cacheCleanItems,
  cacheScanCancel,
  cacheScanOverview,
  formatStorageBytes,
  type CacheCleanTarget,
  type CacheEntryItem,
  type OverviewCacheScanResult,
  type RepoCacheScanResult,
} from '@/lib/cache-api'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import { resolveEffectivePlatform } from '@/lib/repo-platform'
import {
  formatInvokeError,
  repoWorktreePrune,
  revealInFileManager,
  type RepoRecord,
} from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { MonoCheckbox } from '@/modules/overview/MonoCheckbox'
import { formatRelativeTime } from '@/modules/workspace/commit-graph'
import {
  CleanProgressBanner,
  WorktreeCacheItemsList,
  useCacheCleanProgress,
} from './StorageSharedBlocks'
import {
  STORAGE_REPO_FILTERS,
  buildCleanConfirmDescription,
  buildCleanResultToast,
  collectOverviewStaleItems,
  computeOverviewStorageStats,
  countStorageRepoFilters,
  filterAndSortRepoCaches,
  getRepoBuildCacheBytes,
  getRepoBuildCacheItems,
  getRunnerCacheCategoryLabel,
  isRepoCleanableInOverview,
  isRepoDormant,
  isSafeCleanItem,
  selectSafeTargets,
  summarizeCleanSelection,
  summarizeStaleSelection,
  type OverviewStaleItem,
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
      kind: 'stale'
      title: string
      description: string
      confirmText: string
      pruneRepoPaths: string[]
      cacheTargets: CacheCleanTarget[]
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
  const [scanningOverview, setScanningOverview] = useState(false)
  const [overviewError, setOverviewError] = useState<string | null>(null)

  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<StorageRepoFilter>('all')
  const [selectedRepoPaths, setSelectedRepoPaths] = useState<Set<string>>(() => new Set())
  const [expandedRepoPaths, setExpandedRepoPaths] = useState<Set<string>>(() => new Set())
  const [selectedItemsByRepo, setSelectedItemsByRepo] = useState<Record<string, Set<string>>>({})
  const [selectedStaleIds, setSelectedStaleIds] = useState<Set<string>>(() => new Set())

  const [cleaning, setCleaning] = useState(false)
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirmState | null>(null)

  const searchRef = useRef<HTMLInputElement>(null)
  const overviewSeqRef = useRef(0)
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

        const cleanableRepoSet = new Set(
          res.repos.filter(isRepoCleanableInOverview).map((r) => r.repoPath),
        )
        setSelectedRepoPaths((prev) => {
          const next = new Set<string>()
          for (const p of prev) {
            if (cleanableRepoSet.has(p)) next.add(p)
          }
          return next
        })
        setExpandedRepoPaths((prev) => {
          const next = new Set<string>()
          for (const p of prev) {
            if (cleanableRepoSet.has(p)) next.add(p)
          }
          return next
        })

        const validStaleIds = new Set(collectOverviewStaleItems(res).map((item) => item.id))
        setSelectedStaleIds((prev) => {
          const next = new Set<string>()
          for (const id of prev) {
            if (validStaleIds.has(id)) next.add(id)
          }
          return next
        })

        setSelectedItemsByRepo((prev) => {
          const next: Record<string, Set<string>> = {}
          for (const repoRes of res.repos) {
            if (!isRepoCleanableInOverview(repoRes)) continue
            const existingSelected = prev[repoRes.repoPath]
            if (!existingSelected) continue
            const buildPaths = new Set(
              getRepoBuildCacheItems(repoRes).map((item) => item.absPath),
            )
            const kept = new Set<string>()
            for (const p of existingSelected) {
              if (buildPaths.has(p)) kept.add(p)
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

  useEffect(() => {
    void runOverviewScan(repoPaths, false)
  }, [repoPaths, runOverviewScan])

  const nowSec = Math.floor(Date.now() / 1000)

  const kpiStats = useMemo(
    () => computeOverviewStorageStats(overview, repoLastOpenedMap, nowSec),
    [nowSec, overview, repoLastOpenedMap],
  )

  const cleanableRepos = useMemo(
    () => (overview?.repos ?? []).filter(isRepoCleanableInOverview),
    [overview?.repos],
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
    return cleanableRepos
      .filter(
        (repo) =>
          !repo.hasActiveRun &&
          selectSafeTargets([repo], [repo.repoPath]).length > 0 &&
          isRepoDormant(repo, nowSec, repoLastOpenedMap[repo.repoPath]),
      )
      .map((repo) => repo.repoPath)
  }, [cleanableRepos, nowSec, repoLastOpenedMap])

  const batchSafeTargets = useMemo(
    () => selectSafeTargets(cleanableRepos, selectedRepoPaths),
    [cleanableRepos, selectedRepoPaths],
  )

  const itemByAbsPath = useMemo(() => {
    const map = new Map<string, CacheEntryItem>()
    for (const repo of cleanableRepos) {
      for (const item of getRepoBuildCacheItems(repo)) {
        map.set(item.absPath, item)
      }
    }
    return map
  }, [cleanableRepos])

  const batchSafeItems = useMemo(
    () =>
      batchSafeTargets
        .map((tItem) => itemByAbsPath.get(tItem.absPath))
        .filter((x): x is CacheEntryItem => Boolean(x)),
    [batchSafeTargets, itemByAbsPath],
  )

  const batchSafeSummary = useMemo(
    () => summarizeCleanSelection(batchSafeItems),
    [batchSafeItems],
  )

  const staleItems = useMemo(() => collectOverviewStaleItems(overview), [overview])

  const selectedStaleItems = useMemo(
    () => staleItems.filter((item) => selectedStaleIds.has(item.id)),
    [selectedStaleIds, staleItems],
  )

  const allStaleSelected =
    staleItems.length > 0 && selectedStaleItems.length === staleItems.length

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
          for (const item of getRepoBuildCacheItems(repoRes)) {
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
    for (const item of getRepoBuildCacheItems(repoRes)) {
      if (isSafeCleanItem(item)) next.add(item.absPath)
    }
    setSelectedItemsByRepo((prev) => ({ ...prev, [repoRes.repoPath]: next }))
  }

  const toggleStaleItem = (targetItem: OverviewStaleItem) => {
    setSelectedStaleIds((prev) => {
      const next = new Set(prev)
      if (targetItem.kind === 'prunable-worktree') {
        const siblingIds = staleItems
          .filter(
            (item): item is Extract<OverviewStaleItem, { kind: 'prunable-worktree' }> =>
              item.kind === 'prunable-worktree' &&
              item.worktree.repoPath === targetItem.worktree.repoPath,
          )
          .map((item) => item.id)
        const shouldAdd = !next.has(targetItem.id)
        for (const id of siblingIds) {
          if (shouldAdd) next.add(id)
          else next.delete(id)
        }
      } else {
        if (next.has(targetItem.id)) next.delete(targetItem.id)
        else next.add(targetItem.id)
      }
      return next
    })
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

  const openStaleCleanConfirm = (items: readonly OverviewStaleItem[]) => {
    if (items.length === 0) return
    const summary = summarizeStaleSelection(items, overview?.prunableWorktrees ?? [])
    const hasPrune = summary.pruneRepoPaths.length > 0
    const hasCaches = summary.cacheCount > 0
    if (!hasPrune && !hasCaches) return

    const sizeText = formatStorageBytes(summary.estimatedFreedBytes)
    const description =
      hasPrune && hasCaches
        ? t('storage.confirm.staleBoth', {
            worktrees: summary.effectivePruneCount,
            caches: summary.cacheCount,
            size: sizeText,
          })
        : hasPrune
          ? t('storage.confirm.staleWorktreesOnly', {
              worktrees: summary.effectivePruneCount,
            })
          : t('storage.confirm.staleCachesOnly', {
              caches: summary.cacheCount,
              size: sizeText,
            })

    const confirmText =
      hasCaches && summary.estimatedFreedBytes > 0
        ? t('storage.confirm.action', { size: sizeText })
        : t('storage.confirm.staleActionAll', {
            count: summary.effectivePruneCount + summary.cacheCount,
          })

    setPendingConfirm({
      kind: 'stale',
      title: t('storage.confirm.staleTitle'),
      description,
      confirmText,
      pruneRepoPaths: summary.pruneRepoPaths,
      cacheTargets: summary.cacheTargets,
    })
  }

  const handleConfirmPending = async () => {
    if (!pendingConfirm) return

    if (pendingConfirm.kind === 'entries') {
      const jobId = startProgress(pendingConfirm.targets.length)
      setCleaning(true)
      try {
        const res = await cacheCleanItems(pendingConfirm.targets, jobId)
        toast(buildCleanResultToast(res, formatStorageBytes, t))

        const affected = pendingConfirm.affectedRepoPaths
        const cleanedRepoKey = pendingConfirm.cleanedRepoPathKey
        setPendingConfirm(null)

        if (cleanedRepoKey) {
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
      } catch (err) {
        toast({
          title: t('storage.toast.cleanedFailed', { error: formatInvokeError(err) }),
          variant: 'danger',
        })
      } finally {
        finishProgress()
        setCleaning(false)
      }
      return
    }

    const { pruneRepoPaths, cacheTargets } = pendingConfirm
    const jobId =
      cacheTargets.length > 0 ? startProgress(cacheTargets.length) : undefined
    setCleaning(true)

    try {
      let prunedCount = 0
      const prunedPaths: string[] = []
      let failedCount = 0
      let firstError: string | null = null

      for (const repoPath of pruneRepoPaths) {
        try {
          await repoWorktreePrune(repoPath)
          prunedCount += 1
          prunedPaths.push(repoPath)
        } catch (err) {
          failedCount += 1
          if (!firstError) firstError = formatInvokeError(err)
        }
      }

      let cacheSucceeded = 0
      let cacheFailed = 0
      let freedBytes = 0

      if (cacheTargets.length > 0) {
        try {
          const cacheRes = await cacheCleanItems(cacheTargets, jobId)
          cacheSucceeded = cacheRes.succeededCount
          cacheFailed = cacheRes.failedCount
          freedBytes = cacheRes.freedBytes
          if (cacheRes.failedCount > 0 && !firstError) {
            firstError =
              cacheRes.outcomes.find((o) => !o.ok && o.error)?.error ??
              t('error.actionFailed')
          }
        } catch (err) {
          cacheFailed = cacheTargets.length
          if (!firstError) firstError = formatInvokeError(err)
        }
      }

      const totalSucceeded = prunedCount + cacheSucceeded
      const totalFailed = failedCount + cacheFailed

      if (totalFailed === 0) {
        if (prunedCount > 0 && cacheSucceeded > 0) {
          toast({
            title: t('storage.toast.staleCleanedBoth', {
              pruned: prunedCount,
              caches: cacheSucceeded,
              size: formatStorageBytes(freedBytes),
            }),
            variant: 'success',
          })
        } else if (prunedCount > 0) {
          toast({
            title: t('storage.toast.prunedWorktrees', { count: prunedCount }),
            variant: 'success',
          })
        } else {
          toast({
            title: t('storage.toast.cleanedAll', {
              count: cacheSucceeded,
              size: formatStorageBytes(freedBytes),
            }),
            variant: 'success',
          })
        }
      } else if (totalSucceeded > 0) {
        toast({
          title: t('storage.toast.stalePartial', {
            succeeded: totalSucceeded,
            failed: totalFailed,
            error: firstError ?? t('error.actionFailed'),
          }),
          variant: 'warning',
        })
      } else {
        toast({
          title: t('storage.toast.cleanedFailed', {
            error: firstError ?? t('error.actionFailed'),
          }),
          variant: 'danger',
        })
      }

      setPendingConfirm(null)
      setSelectedStaleIds(new Set())
      await runOverviewScan(repoPaths, true)
      if (prunedPaths.length > 0) {
        onCacheCleaned?.(prunedPaths)
      }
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

  const isInitialLoading = scanningOverview && !overview && repos.length > 0
  const staleSubtitle =
    kpiStats.prunableWorktreeCount > 0 && kpiStats.orphanCacheCount > 0
      ? t('storage.kpi.staleSubBoth', {
          worktrees: kpiStats.prunableWorktreeCount,
          caches: kpiStats.orphanCacheCount,
        })
      : kpiStats.prunableWorktreeCount > 0
        ? t('storage.kpi.staleSubWorktrees', {
            worktrees: kpiStats.prunableWorktreeCount,
          })
        : kpiStats.orphanCacheCount > 0
          ? t('storage.kpi.staleSubCaches', {
              caches: kpiStats.orphanCacheCount,
            })
          : t('storage.kpi.staleSubEmpty')

  const staleMetricText =
    kpiStats.orphanCacheBytes > 0
      ? formatStorageBytes(kpiStats.orphanCacheBytes)
      : kpiStats.prunableWorktreeCount > 0
        ? t('storage.kpi.staleCountOnly', {
            count: kpiStats.prunableWorktreeCount,
          })
        : formatStorageBytes(0)

  const nothingCleanable =
    overview !== null &&
    !isInitialLoading &&
    cleanableRepos.length === 0 &&
    staleItems.length === 0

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
                onClick={() => void runOverviewScan(repoPaths, true)}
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
                {t('storage.kpi.scannedSummary', {
                  total: repos.length,
                  cleanable: kpiStats.cleanableRepoCount,
                })}
              </span>
            }
          >
            {isInitialLoading ? (
              <div
                aria-busy="true"
                className="grid gap-4 divide-y divide-[var(--border-subtle)] sm:grid-cols-3 sm:divide-x sm:divide-y-0"
              >
                <div className="sr-only">{t('storage.scan.scanning')}</div>
                {Array.from({ length: 3 }, (_, idx) => (
                  <div
                    key={idx}
                    className={cn(
                      'space-y-2 pt-2 sm:pt-0',
                      idx === 0 ? 'sm:pr-4' : idx === 2 ? 'sm:pl-4' : 'sm:px-4',
                    )}
                  >
                    <div className="h-3.5 w-28 rounded-[var(--radius-2xs)] bg-[var(--border)] animate-pulse motion-reduce:animate-none" />
                    <div className="h-7 w-24 rounded-[var(--radius-2xs)] bg-[var(--border)] animate-pulse motion-reduce:animate-none" />
                    <div className="h-3.5 w-36 rounded-[var(--radius-2xs)] bg-[var(--border)] animate-pulse motion-reduce:animate-none" />
                  </div>
                ))}
              </div>
            ) : (
              <div className="grid gap-4 divide-y divide-[var(--border-subtle)] sm:grid-cols-3 sm:divide-x sm:divide-y-0">
                <div className="pt-1 sm:pt-0 sm:pr-4">
                  <div className="type-meta text-[var(--text-tertiary)]">
                    {t('storage.kpi.buildLabel')}
                  </div>
                  <div className="type-metric mt-1 tabular-nums text-[var(--text-primary)]">
                    {formatStorageBytes(kpiStats.buildReclaimableBytes)}
                  </div>
                  <div className="type-meta-mono mt-1 tabular-nums text-[var(--text-secondary)]">
                    {t('storage.kpi.buildSub', {
                      count: kpiStats.cleanableRepoCount,
                    })}
                  </div>
                </div>

                <div className="pt-3 sm:px-4 sm:pt-0">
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

                <div className="pt-3 sm:pl-4 sm:pt-0">
                  <div className="type-meta text-[var(--text-tertiary)]">
                    {t('storage.kpi.staleLabel')}
                  </div>
                  <div className="type-metric mt-1 tabular-nums text-[var(--text-primary)]">
                    {staleMetricText}
                  </div>
                  <div className="type-meta-mono mt-1 tabular-nums text-[var(--text-secondary)]">
                    {staleSubtitle}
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

          {/* 筛选与批量操作工具栏（仅存在可清理项目时展示） */}
          {cleanableRepos.length > 0 && (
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
                      size: formatStorageBytes(batchSafeSummary.estimatedFreedBytes),
                    })}
                  </span>

                  <Button
                    variant="destructive"
                    size="sm"
                    disabled={cleaning || batchSafeTargets.length === 0}
                    onClick={() =>
                      openCleanEntriesConfirm(batchSafeTargets, batchSafeItems)
                    }
                  >
                    {t('storage.batch.cleanBuild')}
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

          {/* 项目编译缓存列表 Panel */}
          {repos.length === 0 ? (
            <EmptyState
              eyebrow="BUILD CACHES"
              title={t('storage.repos.emptyTitle')}
              description={t('storage.repos.emptyDesc')}
            />
          ) : isInitialLoading ? (
            <Panel eyebrow="BUILD CACHES" title={t('storage.repos.title')}>
              <div className="space-y-2.5">
                {Array.from({ length: 4 }, (_, idx) => (
                  <div
                    key={idx}
                    className="h-12 w-full rounded-[var(--radius-2xs)] bg-[var(--border)] animate-pulse motion-reduce:animate-none"
                  />
                ))}
              </div>
            </Panel>
          ) : nothingCleanable ? (
            <EmptyState
              eyebrow="BUILD CACHES"
              title={t('storage.repos.allCleanTitle')}
              description={t('storage.repos.allCleanDesc', { count: repos.length })}
            />
          ) : cleanableRepos.length > 0 ? (
            <Panel eyebrow="BUILD CACHES" title={t('storage.repos.title')}>
              {visibleRepos.length === 0 ? (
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
                    const buildBytes = getRepoBuildCacheBytes(repoRes)
                    const repoBuildItems = getRepoBuildCacheItems(repoRes)
                    const repoSafeTargets = selectSafeTargets([repoRes], [repoRes.repoPath])
                    const repoSafeItems = repoRes.hasActiveRun
                      ? []
                      : repoBuildItems.filter(isSafeCleanItem)
                    const expandedItemSelection =
                      selectedItemsByRepo[repoRes.repoPath] ?? new Set<string>()
                    const expandedSelectedItems = repoBuildItems.filter((item) =>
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

                    const canBatchSelect =
                      !cleaning && !repoRes.hasActiveRun && repoSafeTargets.length > 0

                    return (
                      <li key={repoRes.repoPath} className="bg-[var(--surface)]">
                        <div className="flex flex-wrap items-center gap-3 px-5 py-3 transition-[background-color] duration-150 hover:bg-[var(--surface-hover)] motion-reduce:transition-none sm:flex-nowrap sm:px-6">
                          <MonoCheckbox
                            checked={isSelected}
                            disabled={!canBatchSelect}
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
                                {activityLabel}
                              </div>
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-3">
                            <span className="type-meta-mono min-w-[72px] text-right font-medium tabular-nums text-[var(--text-primary)]">
                              {formatStorageBytes(buildBytes)}
                            </span>

                            {repoSafeTargets.length === 0 && !repoRes.hasActiveRun ? (
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={cleaning}
                                onClick={() => toggleRepoExpand(repoRes)}
                              >
                                {t('storage.repos.inspectDetails')}
                              </Button>
                            ) : (
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={cleaning || repoRes.hasActiveRun}
                                onClick={() =>
                                  openCleanEntriesConfirm(repoSafeTargets, repoSafeItems)
                                }
                              >
                                {t('storage.repos.quickCleanBuild')}
                              </Button>
                            )}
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

                                  {repoBuildItems.length > 0 && (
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
                                items={repoBuildItems}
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
          ) : null}

          {/* 失效工作树与孤儿缓存 Panel（仅存在失效项时展示） */}
          {staleItems.length > 0 && (
            <Panel
              eyebrow="STALE & ORPHAN"
              title={t('storage.stale.title')}
              description={t('storage.stale.description')}
              action={
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={cleaning}
                    onClick={() => {
                      if (allStaleSelected) {
                        setSelectedStaleIds(new Set())
                      } else {
                        setSelectedStaleIds(new Set(staleItems.map((i) => i.id)))
                      }
                    }}
                  >
                    {allStaleSelected
                      ? t('storage.stale.clearAll')
                      : t('storage.stale.selectAll')}
                  </Button>
                  {selectedStaleItems.length > 0 ? (
                    <Button
                      variant="destructive"
                      size="sm"
                      disabled={cleaning}
                      leftIcon={<Trash2 className="h-3.5 w-3.5" strokeWidth={1.65} />}
                      onClick={() => openStaleCleanConfirm(selectedStaleItems)}
                    >
                      {t('storage.stale.cleanSelected', {
                        count: selectedStaleItems.length,
                      })}
                    </Button>
                  ) : (
                    <Button
                      variant="destructive"
                      size="sm"
                      disabled={cleaning}
                      leftIcon={<Trash2 className="h-3.5 w-3.5" strokeWidth={1.65} />}
                      onClick={() => openStaleCleanConfirm(staleItems)}
                    >
                      {t('storage.stale.cleanAll')}
                    </Button>
                  )}
                </div>
              }
            >
              <ul role="list" className="-mx-5 divide-y divide-[var(--border-subtle)] sm:-mx-6">
                {staleItems.map((item) => {
                  const checked = selectedStaleIds.has(item.id)

                  if (item.kind === 'prunable-worktree') {
                    const wt = item.worktree
                    const repoRecord = repoByPath.get(wt.repoPath)
                    return (
                      <li
                        key={item.id}
                        className="flex items-center justify-between gap-3 px-5 py-2.5 transition-[background-color] duration-150 hover:bg-[var(--surface-hover)] motion-reduce:transition-none sm:px-6"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-3">
                          <MonoCheckbox
                            checked={checked}
                            disabled={cleaning}
                            ariaLabel={t('storage.stale.selectWorktreeAria', {
                              name: wt.worktreeLabel,
                            })}
                            onToggle={() => toggleStaleItem(item)}
                          />

                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <GitBranch
                                aria-hidden="true"
                                className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                                strokeWidth={1.65}
                              />
                              <span className="type-compact-medium truncate text-[var(--text-primary)]">
                                {wt.repoName} · {wt.worktreeLabel}
                              </span>
                              <CapsuleBadge variant="warning">
                                {t('storage.stale.badgeWorktree')}
                              </CapsuleBadge>
                              {wt.branch && (
                                <CapsuleBadge variant="subtle" mono>
                                  {wt.branch}
                                </CapsuleBadge>
                              )}
                            </div>

                            <div
                              title={wt.worktreePath}
                              className="type-meta-mono mt-0.5 truncate text-[var(--text-tertiary)]"
                            >
                              {t('storage.stale.missingWorktreePath', {
                                path: wt.worktreePath,
                              })}
                            </div>
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-2">
                          <span className="type-meta text-[var(--text-quaternary)]">
                            {t('storage.stale.staleRecord')}
                          </span>
                          {repoRecord && onOpenRepo && (
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => onOpenRepo(repoRecord.id)}
                            >
                              {t('storage.repos.openRepo')}
                            </Button>
                          )}
                        </div>
                      </li>
                    )
                  }

                  if (item.kind === 'orphan-derived-data') {
                    const dd = item.derivedData
                    return (
                      <li
                        key={item.id}
                        className="flex items-center justify-between gap-3 px-5 py-2.5 transition-[background-color] duration-150 hover:bg-[var(--surface-hover)] motion-reduce:transition-none sm:px-6"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-3">
                          <MonoCheckbox
                            checked={checked}
                            disabled={cleaning}
                            ariaLabel={t('storage.stale.selectCacheAria', {
                              name: dd.dirName,
                            })}
                            onToggle={() => toggleStaleItem(item)}
                          />

                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="type-compact-medium truncate text-[var(--text-primary)]">
                                {dd.dirName}
                              </span>
                              <CapsuleBadge variant="warning">
                                {t('storage.stale.badgeDerivedData')}
                              </CapsuleBadge>
                              <span className="type-meta-mono tabular-nums text-[var(--text-quaternary)]">
                                {t('storage.repos.fileCount', {
                                  count: dd.fileCount.toLocaleString(),
                                })}
                              </span>
                            </div>
                            <div
                              title={dd.workspacePath ?? dd.absPath}
                              className="type-meta-mono mt-0.5 truncate text-[var(--text-tertiary)]"
                            >
                              {dd.workspacePath
                                ? t('storage.stale.missingWorkspace', {
                                    path: dd.workspacePath,
                                  })
                                : t('storage.stale.unknownWorkspace')}
                            </div>
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-2">
                          <span className="type-meta-mono tabular-nums font-medium text-[var(--text-primary)]">
                            {formatStorageBytes(dd.reclaimableBytes)}
                          </span>

                          <Tooltip content={t('storage.repos.revealFinder')} side="top">
                            <button
                              type="button"
                              aria-label={t('storage.repos.revealFinder')}
                              onClick={() => handleReveal(dd.absPath)}
                              className="focus-ring inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--selected)] hover:text-[var(--text-primary)] motion-reduce:transition-none"
                            >
                              <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.65} />
                            </button>
                          </Tooltip>
                        </div>
                      </li>
                    )
                  }

                  const runner = item.runnerCache
                  const categoryLabel = getRunnerCacheCategoryLabel(runner.category)
                  return (
                    <li
                      key={item.id}
                      className="flex items-center justify-between gap-3 px-5 py-2.5 transition-[background-color] duration-150 hover:bg-[var(--surface-hover)] motion-reduce:transition-none sm:px-6"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-3">
                        <MonoCheckbox
                          checked={checked}
                          disabled={cleaning}
                          ariaLabel={t('storage.stale.selectCacheAria', {
                            name: runner.dirName,
                          })}
                          onToggle={() => toggleStaleItem(item)}
                        />

                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="type-compact-medium truncate text-[var(--text-primary)]">
                              {runner.dirName}
                            </span>
                            <CapsuleBadge variant="warning">
                              {t('storage.stale.badgeRunnerCache')}
                            </CapsuleBadge>
                            <CapsuleBadge variant="muted">{categoryLabel}</CapsuleBadge>
                            <span className="type-meta-mono tabular-nums text-[var(--text-quaternary)]">
                              {t('storage.repos.fileCount', {
                                count: runner.fileCount.toLocaleString(),
                              })}
                            </span>
                          </div>
                          <div
                            title={runner.absPath}
                            className="type-meta mt-0.5 truncate text-[var(--text-tertiary)]"
                          >
                            {t('storage.stale.runnerCacheDesc', {
                              category: categoryLabel,
                            })}
                          </div>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-2">
                        <span className="type-meta-mono tabular-nums font-medium text-[var(--text-primary)]">
                          {formatStorageBytes(runner.reclaimableBytes)}
                        </span>

                        <Tooltip content={t('storage.repos.revealFinder')} side="top">
                          <button
                            type="button"
                            aria-label={t('storage.repos.revealFinder')}
                            onClick={() => handleReveal(runner.absPath)}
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
