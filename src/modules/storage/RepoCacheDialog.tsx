import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Archive, RefreshCw, Trash2 } from 'lucide-react'
import {
  Button,
  ConfirmDialog,
  Dialog,
  Switch,
  Tooltip,
  useToast,
} from '@/components/ui'
import {
  cacheCleanItems,
  cacheGitGc,
  cacheScanRepo,
  formatStorageBytes,
  type CacheCleanTarget,
  type RepoCacheScanResult,
} from '@/lib/cache-api'
import { useI18n } from '@/lib/i18n'
import { formatInvokeError, type RepoRecord } from '@/lib/tauri'
import {
  CleanProgressBanner,
  RepoDiskMetricsGrid,
  StorageBarLegend,
  StorageDistributionBar,
  WorktreeCacheItemsList,
  useCacheCleanProgress,
} from './StorageSharedBlocks'
import {
  buildCleanConfirmDescription,
  buildCleanResultToast,
  buildGitGcToast,
  isSafeCleanItem,
  summarizeCleanSelection,
} from './storage-helpers'

export interface RepoCacheDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  repo: RepoRecord | null
  onRevealPath?: (path: string) => void
  onCacheCleaned?: (affectedRepoPaths: string[]) => void
}

function buildInitialSelection(
  result: RepoCacheScanResult,
  includeDeps: boolean,
): Set<string> {
  const next = new Set<string>()
  for (const item of result.items) {
    if (item.unignoredWarning) continue
    if (isSafeCleanItem(item) || (includeDeps && item.tier === 'dependency')) {
      next.add(item.absPath)
    }
  }
  return next
}

export function RepoCacheDialog({
  open,
  onOpenChange,
  repo,
  onRevealPath,
  onCacheCleaned,
}: RepoCacheDialogProps) {
  const { t } = useI18n()
  const { toast } = useToast()
  const lastRepoRef = useRef<RepoRecord | null>(null)
  if (repo) {
    lastRepoRef.current = repo
  }
  const displayRepo = repo ?? lastRepoRef.current

  const [scanResult, setScanResult] = useState<RepoCacheScanResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [includeDeps, setIncludeDeps] = useState(false)
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set())
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [cleaning, setCleaning] = useState(false)
  const [runningGc, setRunningGc] = useState(false)

  const scanSeqRef = useRef(0)
  const includeDepsRef = useRef(includeDeps)
  includeDepsRef.current = includeDeps
  const { cleanProgress, startProgress, finishProgress } = useCacheCleanProgress(open)

  const runScan = useCallback(
    async (targetPath: string, forceRefresh: boolean, preserveSelection: boolean) => {
      const seq = ++scanSeqRef.current
      setLoading(true)
      setError(null)
      try {
        const result = await cacheScanRepo(targetPath, forceRefresh)
        if (scanSeqRef.current !== seq) return
        setScanResult(result)
        setSelectedPaths((prev) => {
          if (preserveSelection) {
            const existing = new Set(result.items.map((item) => item.absPath))
            const next = new Set<string>()
            for (const path of prev) {
              if (existing.has(path)) next.add(path)
            }
            return next
          }
          return buildInitialSelection(result, includeDepsRef.current)
        })
      } catch (err) {
        if (scanSeqRef.current !== seq) return
        setError(formatInvokeError(err))
      } finally {
        if (scanSeqRef.current === seq) {
          setLoading(false)
        }
      }
    },
    [],
  )

  useEffect(() => {
    if (!open || !repo?.path) {
      scanSeqRef.current += 1
      return
    }
    includeDepsRef.current = false
    setIncludeDeps(false)
    setConfirmOpen(false)
    setScanResult(null)
    setSelectedPaths(new Set())
    void runScan(repo.path, false, false)
  }, [open, repo?.path, runScan])

  const handleToggleIncludeDeps = (next: boolean) => {
    setIncludeDeps(next)
    if (!scanResult) return
    setSelectedPaths((prev) => {
      const updated = new Set(prev)
      for (const item of scanResult.items) {
        if (item.tier !== 'dependency') continue
        if (next) {
          if (!item.unignoredWarning) {
            updated.add(item.absPath)
          }
        } else {
          updated.delete(item.absPath)
        }
      }
      return updated
    })
  }

  const handleToggleItem = (absPath: string) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev)
      if (next.has(absPath)) next.delete(absPath)
      else next.add(absPath)
      return next
    })
  }

  const selectedItems = useMemo(() => {
    if (!scanResult) return []
    return scanResult.items.filter((item) => selectedPaths.has(item.absPath))
  }, [scanResult, selectedPaths])

  const selectionSummary = useMemo(
    () => summarizeCleanSelection(selectedItems),
    [selectedItems],
  )

  const confirmDescription = useMemo(
    () => buildCleanConfirmDescription(selectionSummary, formatStorageBytes, t),
    [selectionSummary, t],
  )

  const handleConfirmClean = async () => {
    if (!displayRepo || selectedItems.length === 0) return
    const targets: CacheCleanTarget[] = selectedItems.map((item) => ({
      absPath: item.absPath,
      repoPath: item.repoPath ?? displayRepo.path,
      worktreePath: item.worktreePath,
      tier: item.tier,
    }))
    const jobId = startProgress(targets.length)
    setCleaning(true)

    try {
      const res = await cacheCleanItems(targets, jobId)
      toast(buildCleanResultToast(res, formatStorageBytes, t))
      setConfirmOpen(false)
      await runScan(displayRepo.path, true, false)
      onCacheCleaned?.([displayRepo.path])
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

  const handleGitGc = async () => {
    if (!displayRepo) return
    setRunningGc(true)
    try {
      const res = await cacheGitGc(displayRepo.path)
      toast(buildGitGcToast(res, formatStorageBytes, t))
      if (res.freedBytes > 0) {
        onCacheCleaned?.([displayRepo.path])
      }
      await runScan(displayRepo.path, true, true)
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

  const isLocked = Boolean(scanResult?.hasActiveRun) || cleaning || runningGc

  return (
    <>
      <Dialog
        open={open && Boolean(displayRepo)}
        onOpenChange={(next) => {
          if (!next && cleaning) return
          onOpenChange(next)
        }}
        size="lg"
        title={t('storage.dialog.title', { name: displayRepo?.name ?? '' })}
        description={displayRepo?.path}
        footer={
          <div className="flex w-full flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Tooltip content={t('storage.repos.gitGcTooltip')} side="top">
                <Button
                  variant="secondary"
                  size="sm"
                  isLoading={runningGc}
                  disabled={!displayRepo || loading || cleaning || Boolean(scanResult?.hasActiveRun)}
                  leftIcon={<Archive className="h-3.5 w-3.5" strokeWidth={1.65} />}
                  onClick={() => void handleGitGc()}
                >
                  {t('storage.repos.gitGc')}
                </Button>
              </Tooltip>

              <Tooltip content={t('storage.card.refreshTooltip')} side="top">
                <Button
                  variant="secondary"
                  size="icon-sm"
                  isLoading={loading}
                  disabled={!displayRepo || cleaning}
                  aria-label={t('storage.card.refreshTooltip')}
                  onClick={() => {
                    if (displayRepo) void runScan(displayRepo.path, true, true)
                  }}
                >
                  <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.65} />
                </Button>
              </Tooltip>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {selectionSummary.count > 0 && (
                <span className="type-meta-mono tabular-nums text-[var(--text-secondary)]">
                  {t('storage.dialog.selectedSummary', {
                    count: selectionSummary.count,
                    size: formatStorageBytes(selectionSummary.estimatedFreedBytes),
                  })}
                </span>
              )}
              <Button
                variant="secondary"
                size="sm"
                disabled={cleaning}
                onClick={() => onOpenChange(false)}
              >
                {t('storage.dialog.close')}
              </Button>
              <Button
                variant="destructive"
                size="sm"
                isLoading={cleaning}
                disabled={isLocked || selectionSummary.count === 0}
                leftIcon={<Trash2 className="h-3.5 w-3.5" strokeWidth={1.65} />}
                onClick={() => setConfirmOpen(true)}
              >
                {t('storage.dialog.cleanSelected', { count: selectionSummary.count })}
              </Button>
            </div>
          </div>
        }
      >
        <div className="space-y-4">
          {cleanProgress && <CleanProgressBanner progress={cleanProgress} />}

          {loading && !scanResult ? (
            <div className="space-y-3 py-2" aria-busy="true">
              <div className="sr-only">{t('storage.dialog.loading')}</div>
              <div className="h-20 w-full rounded-[var(--radius-subpanel)] bg-[var(--border)] animate-pulse motion-reduce:animate-none" />
              <div className="h-32 w-full rounded-[var(--radius-subpanel)] bg-[var(--border)] animate-pulse motion-reduce:animate-none" />
            </div>
          ) : error || scanResult?.error ? (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-control)] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-4 py-3"
            >
              <span className="type-compact text-[var(--danger)]">
                {error ?? scanResult?.error}
              </span>
              {displayRepo && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void runScan(displayRepo.path, true, false)}
                >
                  {t('storage.scan.retry')}
                </Button>
              )}
            </div>
          ) : scanResult ? (
            <>
              <div className="space-y-3 rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface-raised)] p-4">
                <StorageDistributionBar repo={scanResult} heightClassName="h-2.5" />
                <StorageBarLegend />
                <RepoDiskMetricsGrid result={scanResult} compact />
              </div>

              {scanResult.hasActiveRun && (
                <div
                  role="status"
                  className="flex items-center gap-2 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-2.5"
                >
                  <AlertTriangle
                    aria-hidden="true"
                    className="h-4 w-4 shrink-0 text-[var(--warning)]"
                    strokeWidth={1.75}
                  />
                  <span className="type-compact text-[var(--text-primary)]">
                    {t('storage.repos.activeRunHint')}
                  </span>
                </div>
              )}

              {scanResult.dependencyReclaimableBytes > 0 && (
                <div className="flex items-center justify-between gap-4 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] px-4 py-3">
                  <div className="min-w-0">
                    <div className="type-compact-medium text-[var(--text-primary)]">
                      {t('storage.dialog.includeDepsLabel')}
                    </div>
                    <p className="type-meta text-[var(--text-tertiary)]">
                      {t('storage.dialog.includeDepsDesc')}
                    </p>
                  </div>
                  <Switch
                    checked={includeDeps}
                    disabled={isLocked}
                    aria-label={t('storage.dialog.includeDepsLabel')}
                    onCheckedChange={handleToggleIncludeDeps}
                  />
                </div>
              )}

              <WorktreeCacheItemsList
                items={scanResult.items}
                selectedPaths={selectedPaths}
                disabled={isLocked}
                onToggleItem={handleToggleItem}
                onRevealPath={onRevealPath}
              />
            </>
          ) : null}
        </div>
      </Dialog>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={(next) => {
          if (!next && !cleaning) setConfirmOpen(false)
        }}
        title={t('storage.confirm.title')}
        description={confirmDescription}
        confirmText={t('storage.confirm.action', {
          size: formatStorageBytes(selectionSummary.estimatedFreedBytes),
        })}
        destructive
        isLoading={cleaning}
        onConfirm={() => void handleConfirmClean()}
      />
    </>
  )
}
