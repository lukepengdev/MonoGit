import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Archive, FolderOpen, GitBranch, RefreshCw, Trash2 } from 'lucide-react'
import {
  Button,
  CapsuleBadge,
  CardDivider,
  ConfirmDialog,
  Panel,
  Tooltip,
  useToast,
} from '@/components/ui'
import {
  cacheCleanItems,
  cacheGitGc,
  cacheScanRepo,
  formatStorageBytes,
  type RepoCacheScanResult,
} from '@/lib/cache-api'
import { useI18n } from '@/lib/i18n'
import { formatInvokeError, revealInFileManager } from '@/lib/tauri'
import {
  RepoDiskMetricsGrid,
  StorageBarLegend,
  StorageDistributionBar,
} from './StorageSharedBlocks'
import {
  buildCleanConfirmDescription,
  buildCleanResultToast,
  buildGitGcToast,
  createCleanJobId,
  getRepoBuildCacheItems,
  groupItemsByWorktree,
  isSafeCleanItem,
  selectSafeTargets,
  summarizeCleanSelection,
} from './storage-helpers'

export interface RepoDiskCacheCardProps {
  repoPath: string
  repoName: string
  onRevealPath?: (path: string) => void
  onOpenRepoCacheModal?: () => void
  onCacheCleaned?: () => void
}

export function RepoDiskCacheCard({
  repoPath,
  repoName,
  onRevealPath,
  onOpenRepoCacheModal,
  onCacheCleaned,
}: RepoDiskCacheCardProps) {
  const { t } = useI18n()
  const { toast } = useToast()

  const [scanResult, setScanResult] = useState<RepoCacheScanResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [cleaning, setCleaning] = useState(false)
  const [runningGc, setRunningGc] = useState(false)

  const scanSeqRef = useRef(0)

  const runScan = useCallback(
    async (forceRefresh: boolean) => {
      if (!repoPath) return
      const seq = ++scanSeqRef.current
      setLoading(true)
      setError(null)
      try {
        const res = await cacheScanRepo(repoPath, forceRefresh)
        if (scanSeqRef.current !== seq) return
        setScanResult(res)
      } catch (err) {
        if (scanSeqRef.current !== seq) return
        setError(formatInvokeError(err))
      } finally {
        if (scanSeqRef.current === seq) {
          setLoading(false)
        }
      }
    },
    [repoPath],
  )

  useEffect(() => {
    setScanResult(null)
    setConfirmOpen(false)
    void runScan(false)
    return () => {
      scanSeqRef.current += 1
    }
  }, [runScan])

  const safeTargets = useMemo(() => {
    if (!scanResult) return []
    return selectSafeTargets([scanResult], [scanResult.repoPath])
  }, [scanResult])

  const safeItems = useMemo(() => {
    if (!scanResult || scanResult.hasActiveRun) return []
    return getRepoBuildCacheItems(scanResult).filter(isSafeCleanItem)
  }, [scanResult])

  const safeSummary = useMemo(
    () => summarizeCleanSelection(safeItems),
    [safeItems],
  )

  const worktreeGroups = useMemo(
    () => (scanResult ? groupItemsByWorktree(scanResult.items) : []),
    [scanResult],
  )

  const confirmDescription = useMemo(
    () => buildCleanConfirmDescription(safeSummary, formatStorageBytes, t),
    [safeSummary, t],
  )

  const handleReveal = (absPath: string) => {
    if (onRevealPath) {
      onRevealPath(absPath)
    } else {
      void revealInFileManager(absPath)
    }
  }

  const handleConfirmClean = async () => {
    if (safeTargets.length === 0) return
    setCleaning(true)
    try {
      const res = await cacheCleanItems(safeTargets, createCleanJobId())
      toast(buildCleanResultToast(res, formatStorageBytes, t))
      setConfirmOpen(false)
      await runScan(true)
      onCacheCleaned?.()
    } catch (err) {
      toast({
        title: t('storage.toast.cleanedFailed', { error: formatInvokeError(err) }),
        variant: 'danger',
      })
    } finally {
      setCleaning(false)
    }
  }

  const handleGitGc = async () => {
    setRunningGc(true)
    try {
      const res = await cacheGitGc(repoPath)
      toast(buildGitGcToast(res, formatStorageBytes, t))
      if (res.freedBytes > 0) {
        onCacheCleaned?.()
      }
      await runScan(true)
    } catch (err) {
      toast({
        title: t('error.actionFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    } finally {
      setRunningGc(false)
    }
  }

  return (
    <>
      <Panel
        eyebrow="DISK & CACHE"
        title={t('storage.card.title')}
        action={
          <div className="flex items-center gap-2">
            {onOpenRepoCacheModal && (
              <Button
                variant="secondary"
                size="sm"
                onClick={onOpenRepoCacheModal}
              >
                {t('storage.card.inspectDetails')}
              </Button>
            )}
            <Tooltip content={t('storage.card.refreshTooltip')} side="top">
              <Button
                variant="secondary"
                size="icon-sm"
                isLoading={loading}
                aria-label={t('storage.card.refreshTooltip')}
                onClick={() => void runScan(true)}
              >
                <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.65} />
              </Button>
            </Tooltip>
          </div>
        }
      >
        {loading && !scanResult ? (
          <div className="space-y-4" aria-busy="true">
            <div className="h-2.5 w-full rounded-[var(--radius-pill)] bg-[var(--border)] animate-pulse motion-reduce:animate-none" />
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              {Array.from({ length: 4 }, (_, idx) => (
                <div
                  key={idx}
                  className="h-12 rounded-[var(--radius-2xs)] bg-[var(--border)] animate-pulse motion-reduce:animate-none"
                />
              ))}
            </div>
          </div>
        ) : error || scanResult?.error ? (
          <div className="flex flex-wrap items-center justify-between gap-3 py-1">
            <span className="type-compact text-[var(--danger)]">
              {error ?? scanResult?.error}
            </span>
            <Button variant="secondary" size="sm" onClick={() => void runScan(true)}>
              {t('storage.scan.retry')}
            </Button>
          </div>
        ) : scanResult ? (
          <div className="space-y-4">
            <div className="space-y-2">
              <StorageDistributionBar repo={scanResult} heightClassName="h-2.5" />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <StorageBarLegend />
                <span className="type-meta-mono tabular-nums text-[var(--text-tertiary)]">
                  {t('storage.card.reclaimableSummary', {
                    size: formatStorageBytes(scanResult.totalReclaimableBytes),
                  })}
                </span>
              </div>
            </div>

            <RepoDiskMetricsGrid result={scanResult} />

            {worktreeGroups.length > 0 && (
              <>
                <CardDivider />
                <div className="space-y-2">
                  <div className="type-meta font-medium text-[var(--text-tertiary)]">
                    {t('storage.card.worktreeBreakdown')}
                  </div>
                  <ul role="list" className="divide-y divide-[var(--border-subtle)]">
                    {worktreeGroups.map((group) => {
                      const label =
                        group.worktreePath === null
                          ? t('storage.repos.externalWorktree')
                          : group.isLinkedWorktree
                            ? group.worktreeLabel
                              ? `${t('storage.repos.linkedWorktree')} · ${group.worktreeLabel}`
                              : t('storage.repos.linkedWorktree')
                            : group.worktreeLabel || repoName

                      return (
                        <li
                          key={group.key}
                          className="flex min-h-9 items-center justify-between gap-3 py-1.5"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <GitBranch
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                              strokeWidth={1.65}
                            />
                            <span className="type-compact-medium truncate text-[var(--text-primary)]">
                              {label}
                            </span>
                            {group.isLinkedWorktree && (
                              <CapsuleBadge variant="outlined">
                                {t('storage.repos.linkedWorktree')}
                              </CapsuleBadge>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            <span className="type-meta-mono tabular-nums text-[var(--text-secondary)]">
                              {formatStorageBytes(group.totalReclaimableBytes)}
                            </span>
                            {group.worktreePath && (
                              <Tooltip content={t('storage.repos.revealFinder')} side="top">
                                <button
                                  type="button"
                                  aria-label={t('storage.repos.revealFinder')}
                                  onClick={() => handleReveal(group.worktreePath!)}
                                  className="focus-ring inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] motion-reduce:transition-none"
                                >
                                  <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.65} />
                                </button>
                              </Tooltip>
                            )}
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              </>
            )}

            <CardDivider />

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                {scanResult.hasActiveRun && (
                  <CapsuleBadge variant="info" dot>
                    {t('storage.repos.activeRunBadge')}
                  </CapsuleBadge>
                )}
                {scanResult.items.length === 0 && (
                  <span className="type-meta text-[var(--text-tertiary)]">
                    {t('storage.repos.noCacheItems')}
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Tooltip content={t('storage.repos.gitGcTooltip')} side="top">
                  <Button
                    variant="secondary"
                    size="sm"
                    isLoading={runningGc}
                    disabled={loading || cleaning || scanResult.hasActiveRun}
                    leftIcon={<Archive className="h-3.5 w-3.5" strokeWidth={1.65} />}
                    onClick={() => void handleGitGc()}
                  >
                    {t('storage.repos.gitGc')}
                  </Button>
                </Tooltip>

                <Button
                  variant="destructive"
                  size="sm"
                  isLoading={cleaning}
                  disabled={
                    loading ||
                    runningGc ||
                    scanResult.hasActiveRun ||
                    safeTargets.length === 0
                  }
                  leftIcon={<Trash2 className="h-3.5 w-3.5" strokeWidth={1.65} />}
                  onClick={() => setConfirmOpen(true)}
                >
                  {t('storage.card.cleanBuild')}
                </Button>
              </div>
            </div>
          </div>
        ) : null}
      </Panel>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={(next) => {
          if (!next && !cleaning) setConfirmOpen(false)
        }}
        title={t('storage.confirm.title')}
        description={confirmDescription}
        confirmText={t('storage.confirm.action', {
          size: formatStorageBytes(safeSummary.estimatedFreedBytes),
        })}
        destructive
        isLoading={cleaning}
        onConfirm={() => void handleConfirmClean()}
      />
    </>
  )
}
