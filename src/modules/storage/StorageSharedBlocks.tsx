import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, FolderOpen, GitBranch, Info } from 'lucide-react'
import { useReducedMotion } from 'framer-motion'
import { CapsuleBadge, Tooltip } from '@/components/ui'
import {
  formatStorageBytes,
  listenCacheCleanProgress,
  type CacheCleanProgressEvent,
  type CacheEntryItem,
  type RepoCacheScanResult,
} from '@/lib/cache-api'
import { useI18n } from '@/lib/i18n'
import { revealInFileManager } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { MonoCheckbox } from '@/modules/overview/MonoCheckbox'
import {
  computeStorageBarSegments,
  createCleanJobId,
  getCacheEcosystemLabel,
  getCacheTierLabelKey,
  groupItemsByWorktree,
} from './storage-helpers'

const SEGMENT_DEFS = [
  { key: 'sourcePct', labelKey: 'storage.legend.source', colorClass: 'bg-[var(--border-hover)]' },
  { key: 'gitDirPct', labelKey: 'storage.legend.git', colorClass: 'bg-[var(--text-tertiary)]' },
  { key: 'buildPct', labelKey: 'storage.legend.build', colorClass: 'bg-[var(--info)]' },
  { key: 'externalPct', labelKey: 'storage.legend.external', colorClass: 'bg-[var(--warning)]' },
  { key: 'dependencyPct', labelKey: 'storage.legend.dependency', colorClass: 'bg-[var(--text-secondary)]' },
] as const

export function StorageBarLegend({ className }: { className?: string }) {
  const { t } = useI18n()

  return (
    <div className={cn('flex flex-wrap items-center gap-x-3 gap-y-1', className)}>
      {SEGMENT_DEFS.map((seg) => (
        <span
          key={seg.key}
          className="type-meta inline-flex items-center gap-1.5 text-[var(--text-tertiary)]"
        >
          <span
            aria-hidden="true"
            className={cn('h-2 w-2 shrink-0 rounded-[var(--radius-pill)]', seg.colorClass)}
          />
          <span>{t(seg.labelKey)}</span>
        </span>
      ))}
    </div>
  )
}

export interface StorageDistributionBarProps {
  repo: Pick<
    RepoCacheScanResult,
    | 'totalDiskBytes'
    | 'sourceBytes'
    | 'gitDirBytes'
    | 'buildReclaimableBytes'
    | 'externalReclaimableBytes'
    | 'dependencyReclaimableBytes'
  >
  heightClassName?: string
  className?: string
}

export function StorageDistributionBar({
  repo,
  heightClassName = 'h-2',
  className,
}: StorageDistributionBarProps) {
  const { t } = useI18n()
  const segments = computeStorageBarSegments(repo)
  const tooltipText = t('storage.barTooltip', {
    source: formatStorageBytes(repo.sourceBytes),
    git: formatStorageBytes(repo.gitDirBytes),
    build: formatStorageBytes(repo.buildReclaimableBytes),
    external: formatStorageBytes(repo.externalReclaimableBytes),
    deps: formatStorageBytes(repo.dependencyReclaimableBytes),
  })

  return (
    <Tooltip content={tooltipText} side="top" className="block w-full">
      <div
        role="img"
        aria-label={tooltipText}
        className={cn(
          'flex w-full overflow-hidden rounded-[var(--radius-pill)] bg-[var(--surface-raised)]',
          heightClassName,
          className,
        )}
      >
        {SEGMENT_DEFS.map((seg) => {
          const pct = segments[seg.key]
          if (pct <= 0) return null
          return (
            <span
              key={seg.key}
              className={cn('h-full min-w-0', seg.colorClass)}
              style={{
                width: `${pct.toFixed(2)}%`,
                minWidth: '2px',
              }}
            />
          )
        })}
      </div>
    </Tooltip>
  )
}

export function useCacheCleanProgress(enabled: boolean) {
  const [cleanProgress, setCleanProgress] = useState<CacheCleanProgressEvent | null>(null)
  const activeJobIdRef = useRef<string | null>(null)

  useEffect(() => {
    if (!enabled) return
    let disposed = false
    let unlisten: (() => void) | null = null

    void listenCacheCleanProgress((event) => {
      if (disposed) return
      if (activeJobIdRef.current && event.jobId === activeJobIdRef.current) {
        setCleanProgress(event)
      }
    }).then((fn) => {
      if (disposed) {
        fn()
      } else {
        unlisten = fn
      }
    })

    return () => {
      disposed = true
      unlisten?.()
    }
  }, [enabled])

  const startProgress = useCallback((total: number): string => {
    const jobId = createCleanJobId()
    activeJobIdRef.current = jobId
    setCleanProgress({
      jobId,
      completed: 0,
      total,
      currentPath: '',
      freedBytes: 0,
      done: false,
    })
    return jobId
  }, [])

  const finishProgress = useCallback(() => {
    activeJobIdRef.current = null
    setCleanProgress(null)
  }, [])

  return { cleanProgress, startProgress, finishProgress }
}

export interface RepoDiskMetricsGridProps {
  result: Pick<
    RepoCacheScanResult,
    | 'totalDiskBytes'
    | 'gitDirBytes'
    | 'buildReclaimableBytes'
    | 'externalReclaimableBytes'
    | 'dependencyReclaimableBytes'
  >
  compact?: boolean
  className?: string
}

export function RepoDiskMetricsGrid({
  result,
  compact = false,
  className,
}: RepoDiskMetricsGridProps) {
  const { t } = useI18n()
  const safeBytes = result.buildReclaimableBytes + result.externalReclaimableBytes

  const cells = [
    { labelKey: 'storage.dialog.totalDisk' as const, bytes: result.totalDiskBytes },
    { labelKey: 'storage.dialog.gitDir' as const, bytes: result.gitDirBytes },
    { labelKey: 'storage.dialog.safeReclaimable' as const, bytes: safeBytes },
    {
      labelKey: 'storage.dialog.depsReclaimable' as const,
      bytes: result.dependencyReclaimableBytes,
    },
  ]

  if (compact) {
    return (
      <div
        className={cn(
          'grid grid-cols-2 gap-3 border-t border-[var(--border-subtle)] pt-3 sm:grid-cols-4',
          className,
        )}
      >
        {cells.map((cell) => (
          <div key={cell.labelKey}>
            <div className="type-meta text-[var(--text-tertiary)]">{t(cell.labelKey)}</div>
            <div className="type-meta-mono mt-0.5 tabular-nums font-medium text-[var(--text-primary)]">
              {formatStorageBytes(cell.bytes)}
            </div>
          </div>
        ))}
      </div>
    )
  }

  return (
    <div
      className={cn(
        'grid gap-4 divide-y divide-[var(--border-subtle)] sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x',
        className,
      )}
    >
      {cells.map((cell, idx) => (
        <div
          key={cell.labelKey}
          className={cn(
            idx === 0 ? 'pt-1 sm:pt-0 lg:pr-4' : idx === 3 ? 'pt-3 sm:pt-0 lg:pl-4' : 'pt-3 sm:pt-0 lg:px-4',
          )}
        >
          <div className="type-meta text-[var(--text-tertiary)]">{t(cell.labelKey)}</div>
          <div className="type-metric mt-1 tabular-nums text-[var(--text-primary)]">
            {formatStorageBytes(cell.bytes)}
          </div>
        </div>
      ))}
    </div>
  )
}

export interface CleanProgressBannerProps {
  progress: CacheCleanProgressEvent
  className?: string
}

export function CleanProgressBanner({ progress, className }: CleanProgressBannerProps) {
  const { t } = useI18n()
  const reducedMotion = useReducedMotion()
  const pct =
    progress.total > 0
      ? Math.min(100, Math.round((progress.completed / progress.total) * 100))
      : 0

  return (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        'rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] px-4 py-3',
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="type-compact-medium text-[var(--text-primary)]">
          {t('storage.progress.cleaning', {
            completed: progress.completed,
            total: progress.total,
            freed: formatStorageBytes(progress.freedBytes),
          })}
        </span>
        {progress.currentPath && (
          <span
            title={progress.currentPath}
            className="type-meta-mono max-w-[360px] truncate text-[var(--text-tertiary)]"
          >
            {progress.currentPath}
          </span>
        )}
      </div>
      <div className="mt-2 h-1.5 w-full overflow-hidden rounded-[var(--radius-pill)] bg-[var(--surface-raised)]">
        <div
          className={cn(
            'h-full rounded-[var(--radius-pill)] bg-[var(--accent)]',
            !reducedMotion && 'transition-[width] duration-150',
          )}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  )
}

export interface WorktreeCacheItemsListProps {
  items: readonly CacheEntryItem[]
  selectedPaths: ReadonlySet<string>
  disabled?: boolean
  bordered?: boolean
  onToggleItem: (absPath: string) => void
  onRevealPath?: (path: string) => void
  emptyText?: string
  className?: string
}

export function WorktreeCacheItemsList({
  items,
  selectedPaths,
  disabled = false,
  bordered = true,
  onToggleItem,
  onRevealPath,
  emptyText,
  className,
}: WorktreeCacheItemsListProps) {
  const { t } = useI18n()
  const groups = groupItemsByWorktree(items)

  if (groups.length === 0) {
    return (
      <p className={cn('type-compact py-3 text-[var(--text-tertiary)]', className)}>
        {emptyText ?? t('storage.repos.noCacheItems')}
      </p>
    )
  }

  const handleReveal = (absPath: string) => {
    if (onRevealPath) {
      onRevealPath(absPath)
    } else {
      void revealInFileManager(absPath)
    }
  }

  return (
    <div className={cn('space-y-3', className)}>
      {groups.map((group) => {
        const headerLabel =
          group.worktreePath === null
            ? t('storage.repos.externalWorktree')
            : group.isLinkedWorktree
              ? group.worktreeLabel
                ? `${t('storage.repos.linkedWorktree')} · ${group.worktreeLabel}`
                : t('storage.repos.linkedWorktree')
              : group.worktreeLabel
                ? `${t('storage.repos.mainWorktree')} · ${group.worktreeLabel}`
                : t('storage.repos.mainWorktree')

        return (
          <div
            key={group.key}
            className={cn(
              'overflow-hidden',
              bordered
                ? 'rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface-raised)]'
                : 'rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)]',
            )}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3.5 py-2">
              <div className="flex min-w-0 items-center gap-2">
                <GitBranch
                  aria-hidden="true"
                  className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                  strokeWidth={1.65}
                />
                <span className="type-compact-medium truncate text-[var(--text-primary)]">
                  {headerLabel}
                </span>
                {group.isLinkedWorktree && (
                  <CapsuleBadge variant="outlined">
                    {t('storage.repos.linkedWorktree')}
                  </CapsuleBadge>
                )}
                {group.worktreePath && (
                  <span
                    title={group.worktreePath}
                    className="type-meta-mono hidden truncate text-[var(--text-quaternary)] sm:inline"
                  >
                    {group.worktreePath}
                  </span>
                )}
              </div>
              <span className="type-meta-mono shrink-0 tabular-nums text-[var(--text-secondary)]">
                {formatStorageBytes(group.totalReclaimableBytes)}
              </span>
            </div>

            <ul role="list" className="divide-y divide-[var(--border-subtle)] bg-[var(--surface)]">
              {group.items.map((item) => {
                const checked = selectedPaths.has(item.absPath)
                const tierVariant =
                  item.tier === 'build-artifact'
                    ? 'info'
                    : item.tier === 'external-attributed'
                      ? 'warning'
                      : 'subtle'

                return (
                  <li
                    key={item.id}
                    className="flex items-start justify-between gap-3 px-3.5 py-2.5 transition-[background-color] duration-150 hover:bg-[var(--surface-hover)] motion-reduce:transition-none"
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-2.5">
                      <div className="pt-0.5">
                        <MonoCheckbox
                          checked={checked}
                          disabled={disabled}
                          ariaLabel={t('storage.repos.selectItemAria', {
                            path: item.displayPath,
                          })}
                          onToggle={() => onToggleItem(item.absPath)}
                        />
                      </div>

                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            title={item.absPath}
                            className="type-meta-mono [overflow-wrap:anywhere] text-[var(--text-primary)]"
                          >
                            {item.displayPath}
                          </span>
                          <CapsuleBadge variant={tierVariant}>
                            {t(getCacheTierLabelKey(item.tier))}
                          </CapsuleBadge>
                          <CapsuleBadge variant="muted">
                            {getCacheEcosystemLabel(item.ecosystem)}
                          </CapsuleBadge>
                          {item.hasSharedHardlinks && (
                            <Tooltip
                              content={t('storage.repos.hardlinkTooltip', {
                                logical: formatStorageBytes(item.logicalBytes),
                                shared: formatStorageBytes(item.sharedHardlinkBytes),
                                reclaimable: formatStorageBytes(item.reclaimableBytes),
                              })}
                              side="top"
                            >
                              <CapsuleBadge variant="info" className="cursor-help">
                                <Info aria-hidden="true" className="h-3 w-3" strokeWidth={1.75} />
                                {t('storage.repos.hardlinkBadge')}
                              </CapsuleBadge>
                            </Tooltip>
                          )}
                          {item.unignoredWarning && (
                            <Tooltip
                              content={t('storage.repos.unignoredTooltip')}
                              side="top"
                            >
                              <CapsuleBadge variant="warning" className="cursor-help">
                                <AlertTriangle
                                  aria-hidden="true"
                                  className="h-3 w-3"
                                  strokeWidth={1.75}
                                />
                                {t('storage.repos.unignoredBadge')}
                              </CapsuleBadge>
                            </Tooltip>
                          )}
                        </div>

                        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          {item.rebuildHint && (
                            <span className="type-meta text-[var(--text-tertiary)]">
                              {item.rebuildHint}
                            </span>
                          )}
                          <span className="type-meta-mono tabular-nums text-[var(--text-quaternary)]">
                            {t('storage.repos.fileCount', {
                              count: item.fileCount.toLocaleString(),
                            })}
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <div className="text-right">
                        <div className="type-meta-mono tabular-nums font-medium text-[var(--text-primary)]">
                          {formatStorageBytes(item.reclaimableBytes)}
                        </div>
                        {item.hasSharedHardlinks && item.logicalBytes > item.reclaimableBytes && (
                          <div className="type-badge font-mono tabular-nums text-[var(--text-quaternary)]">
                            {formatStorageBytes(item.logicalBytes)}
                          </div>
                        )}
                      </div>

                      <Tooltip content={t('storage.repos.revealFinder')} side="top">
                        <button
                          type="button"
                          aria-label={t('storage.repos.revealFinder')}
                          onClick={() => handleReveal(item.absPath)}
                          className="focus-ring inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--selected)] hover:text-[var(--text-primary)] motion-reduce:transition-none"
                        >
                          <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.65} />
                        </button>
                      </Tooltip>
                    </div>
                  </li>
                )
              })}
            </ul>
          </div>
        )
      })}
    </div>
  )
}
