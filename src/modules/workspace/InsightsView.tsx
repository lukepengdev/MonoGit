import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Check,
  Code2,
  Copy,
  FileText,
  History,
  RefreshCw,
  Sparkles,
  X,
} from 'lucide-react'
import {
  Button,
  CapsuleBadge,
  Dialog,
  EmptyState,
  Eyebrow,
  OverlayScrollArea,
  Panel,
  Tooltip,
  useToast,
} from '@/components/ui'
import {
  resolvePreferredEditor,
  useExternalTools,
} from '@/lib/external-tools'
import { useI18n } from '@/lib/i18n'
import { appendShortcutHint, useShortcuts } from '@/lib/shortcuts'
import {
  copyText,
  formatInvokeError,
  type RepoActivityHeatmap,
  type RepoBloatRadar,
  type RepoCodeStats,
} from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { formatRelativeTime } from './commit-graph'
import type { FileHistoryDisplayMode } from './file-history-helpers'
import { ActivityHeatmap, LocGrowthChart } from './InsightsCharts'
import {
  buildLanguageBreakdown,
  buildLanguageColorMap,
  buildOversizedFileRows,
  formatCodeInsightsSummary,
  formatInsightsNumber,
  isInsightsRepoEmpty,
  joinRepoFilePath,
  languageColorVar,
  readInitialHeatmapPalette,
  readInitialInsightsScope,
  writeHeatmapPalette,
  writeInsightsScope,
  type HeatmapPalette,
  type InsightsScope,
} from './insights-helpers'
import { buildAiSlimmingReport } from './insights-report'
import { RepoDiskCacheCard } from '@/modules/storage/RepoDiskCacheCard'

type RadarTabId = 'oversized' | 'churn' | 'stale'

interface RadarTableColumn<T> {
  key: string
  header: string
  headerClassName?: string
  cellClassName?: string
  render: (row: T) => ReactNode
}

interface RadarTableProps<T extends { path: string }> {
  rows: readonly T[]
  emptyText: string
  pathHeader: string
  languageHeader: string
  actionsHeader: string
  getLanguage: (row: T) => { name: string; color: string }
  renderPathExtra?: (row: T) => ReactNode
  columns: readonly RadarTableColumn<T>[]
  renderActions: (path: string) => ReactNode
}

function RadarTable<T extends { path: string }>({
  rows,
  emptyText,
  pathHeader,
  languageHeader,
  actionsHeader,
  getLanguage,
  renderPathExtra,
  columns,
  renderActions,
}: RadarTableProps<T>) {
  if (rows.length === 0) {
    return (
      <p className="type-compact py-2 text-[var(--text-tertiary)]">
        {emptyText}
      </p>
    )
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[660px] border-collapse text-left">
        <thead>
          <tr className="type-meta border-b border-[var(--border-subtle)] font-medium text-[var(--text-tertiary)]">
            <th className="py-2 pr-3">{pathHeader}</th>
            <th className="px-3 py-2">{languageHeader}</th>
            {columns.map((col) => (
              <th key={col.key} className={col.headerClassName}>
                {col.header}
              </th>
            ))}
            <th className="py-2 pl-3 text-right">{actionsHeader}</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-[var(--border-subtle)]">
          {rows.map((row) => {
            const lang = getLanguage(row)
            const pathExtra = renderPathExtra?.(row)
            return (
              <tr
                key={row.path}
                className="transition-[background-color] duration-150 hover:bg-[var(--surface-hover)] motion-reduce:transition-none"
              >
                <td className="py-2.5 pr-3">
                  {pathExtra ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="type-meta-mono [overflow-wrap:anywhere] text-[var(--text-primary)]">
                        {row.path}
                      </span>
                      {pathExtra}
                    </div>
                  ) : (
                    <span className="type-meta-mono [overflow-wrap:anywhere] text-[var(--text-primary)]">
                      {row.path}
                    </span>
                  )}
                </td>
                <td className="type-meta px-3 py-2.5 text-[var(--text-secondary)]">
                  <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                    <span
                      aria-hidden="true"
                      className="h-2 w-2 shrink-0 rounded-[var(--radius-pill)]"
                      style={{ backgroundColor: lang.color }}
                    />
                    <span>{lang.name}</span>
                  </span>
                </td>
                {columns.map((col) => (
                  <td key={col.key} className={col.cellClassName}>
                    {col.render(row)}
                  </td>
                ))}
                <td className="py-2.5 pl-3 text-right">
                  {renderActions(row.path)}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

export interface InsightsViewProps {
  repoPath: string
  repoName: string
  branchLabel: string | null
  codeStats: RepoCodeStats | null
  heatmap: RepoActivityHeatmap | null
  radar?: RepoBloatRadar | null
  loading: boolean
  codeStatsError?: string | null
  heatmapError?: string | null
  radarError?: string | null
  onRefresh: () => void
  onJumpToHistoryByDate?: (dateYmd: string) => void
  onOpenFileHistory?: (
    filePath: string,
    mode: FileHistoryDisplayMode,
    rev?: string | null,
  ) => void
  onOpenInEditor?: (absPath: string) => void
  onRevealPath?: (path: string) => void
  onOpenRepoCacheModal?: () => void
  onCacheCleaned?: () => void
  diskCacheRefreshKey?: number
}

/**
 * 单仓「统计」视图（⌘4）：
 * - CODEBASE OVERVIEW 四列核心体量指标 + 近 30 天增删
 * - LANGUAGES 五色堆叠占比条与鼠标悬停联动表
 * - ACTIVITY · 52 WEEKS 单仓热力图与按日期跳历史
 * - OVERSIZED FILES Top 20 大文件表与快捷跳转
 */
export function InsightsView({
  repoPath,
  repoName,
  branchLabel,
  codeStats,
  heatmap,
  radar = null,
  loading,
  codeStatsError = null,
  heatmapError = null,
  radarError = null,
  onRefresh,
  onJumpToHistoryByDate,
  onOpenFileHistory,
  onOpenInEditor,
  onRevealPath,
  onOpenRepoCacheModal,
  onCacheCleaned,
  diskCacheRefreshKey = 0,
}: InsightsViewProps) {
  const { locale, t } = useI18n()
  const { toast } = useToast()
  const shortcuts = useShortcuts()
  const { detected, editorPref } = useExternalTools()
  const preferredEditor = useMemo(
    () =>
      resolvePreferredEditor(
        detected.editors,
        editorPref,
        t('settings.externalTools.customOption'),
        t('settings.externalTools.systemDefault'),
      ),
    [detected.editors, editorPref, t],
  )

  const [scope, setScope] = useState<InsightsScope>(readInitialInsightsScope)
  const [palette, setPalette] = useState<HeatmapPalette>(readInitialHeatmapPalette)
  const [radarTab, setRadarTab] = useState<RadarTabId>('oversized')
  const [hoveredLangKey, setHoveredLangKey] = useState<string | null>(null)
  const [selectedDate, setSelectedDate] = useState<string | null>(null)
  const [copiedSummary, setCopiedSummary] = useState(false)
  const [aiModalOpen, setAiModalOpen] = useState(false)
  const [copiedAiReport, setCopiedAiReport] = useState(false)
  const copiedTimerRef = useRef<number | null>(null)
  const copiedAiTimerRef = useRef<number | null>(null)

  useEffect(() => {
    setRadarTab('oversized')
    setHoveredLangKey(null)
    setSelectedDate(null)
    setCopiedSummary(false)
    setAiModalOpen(false)
    setCopiedAiReport(false)
    if (copiedTimerRef.current !== null) {
      window.clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = null
    }
    if (copiedAiTimerRef.current !== null) {
      window.clearTimeout(copiedAiTimerRef.current)
      copiedAiTimerRef.current = null
    }
  }, [repoPath])

  useEffect(
    () => () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current)
        copiedTimerRef.current = null
      }
      if (copiedAiTimerRef.current !== null) {
        window.clearTimeout(copiedAiTimerRef.current)
        copiedAiTimerRef.current = null
      }
    },
    [],
  )

  const handleScopeChange = useCallback((next: InsightsScope) => {
    setScope(next)
    setHoveredLangKey(null)
    writeInsightsScope(next)
  }, [])

  const handlePaletteChange = useCallback((next: HeatmapPalette) => {
    setPalette(next)
    writeHeatmapPalette(next)
  }, [])

  const breakdown = useMemo(
    () =>
      codeStats
        ? buildLanguageBreakdown(codeStats.languages, scope)
        : null,
    [codeStats, scope],
  )

  const languageColorMap = useMemo(
    () => (breakdown ? buildLanguageColorMap(breakdown.items) : {}),
    [breakdown],
  )

  const oversizedRows = useMemo(
    () =>
      codeStats && breakdown
        ? buildOversizedFileRows(
            codeStats.largestFiles,
            scope,
            breakdown.totalSloc,
            breakdown.totalLines,
            languageColorMap,
            20,
          )
        : [],
    [breakdown, codeStats, languageColorMap, scope],
  )

  const maxOversizedShare = useMemo(
    () => Math.max(...oversizedRows.map((row) => row.sharePct), 1),
    [oversizedRows],
  )

  const selectedDay = useMemo(() => {
    if (!selectedDate || !heatmap) return null
    return heatmap.days.find((d) => d.date === selectedDate) ?? null
  }, [heatmap, selectedDate])

  const scopeLabel =
    scope === 'config'
      ? t('insights.scope.includeConfig')
      : t('insights.scope.codeOnly')

  const refreshTooltip = appendShortcutHint(
    t('insights.refreshTooltip'),
    shortcuts.format('refresh'),
    locale,
  )
  const historyShortcut = shortcuts.format('viewHistory')
  const jumpHistoryLabel = historyShortcut
    ? t('insights.heatmap.jumpHistoryWithShortcut', { shortcut: historyShortcut })
    : t('insights.heatmap.jumpHistory')

  const handleCopySummary = useCallback(async () => {
    if (!codeStats && !heatmap) return
    const text = formatCodeInsightsSummary({
      repoName,
      branchLabel,
      scope,
      locale,
      codeStats,
      heatmap,
    })
    try {
      await copyText(text)
      setCopiedSummary(true)
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current)
      }
      copiedTimerRef.current = window.setTimeout(() => {
        copiedTimerRef.current = null
        setCopiedSummary(false)
      }, 1600)
      toast({
        title: t('insights.copiedSummaryToast'),
        variant: 'success',
        duration: 2000,
      })
    } catch (err) {
      toast({
        title: t('error.actionFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    }
  }, [branchLabel, codeStats, heatmap, locale, repoName, scope, t, toast])

  const hasAnyData = Boolean(codeStats || heatmap || radar)
  const isInitialLoading = loading && !hasAnyData
  const isFullError =
    !loading && !hasAnyData && Boolean(codeStatsError || heatmapError || radarError)
  const isEmptyRepo =
    !loading &&
    !codeStatsError &&
    !heatmapError &&
    !radarError &&
    isInsightsRepoEmpty(codeStats, heatmap) &&
    (radar === null ||
      (radar.churnFiles.length === 0 &&
        radar.staleFiles.length === 0 &&
        radar.growthWeeks.length < 2))

  const headHash =
    codeStats?.headShortHash ?? heatmap?.headShortHash ?? radar?.headShortHash ?? null
  const primaryTimingStats = codeStats ?? heatmap ?? radar

  const renderFileActions = (filePath: string) => {
    const absPath = joinRepoFilePath(repoPath, filePath)
    return (
      <div className="inline-flex items-center gap-1.5">
        {onOpenFileHistory && (
          <>
            <Button
              variant="secondary"
              size="sm"
              className="h-7 px-2 type-meta"
              leftIcon={<History className="h-3 w-3" strokeWidth={1.65} />}
              onClick={() => onOpenFileHistory(filePath, 'history')}
            >
              {t('insights.files.actionHistory')}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              className="h-7 px-2 type-meta"
              leftIcon={<FileText className="h-3 w-3" strokeWidth={1.65} />}
              onClick={() => onOpenFileHistory(filePath, 'blame')}
            >
              {t('insights.files.actionBlame')}
            </Button>
          </>
        )}
        {onOpenInEditor && (
          <Tooltip
            content={t('externalTools.openInEditor', {
              editor: preferredEditor.name,
            })}
            side="top"
          >
            <Button
              variant="secondary"
              size="sm"
              className="h-7 px-2 type-meta"
              leftIcon={<Code2 className="h-3 w-3" strokeWidth={1.65} />}
              onClick={() => onOpenInEditor(absPath)}
            >
              {t('insights.files.actionEditor')}
            </Button>
          </Tooltip>
        )}
      </div>
    )
  }

  const aiReportMarkdown = useMemo(() => {
    if (!aiModalOpen) return ''
    return buildAiSlimmingReport({
      repoName,
      branchLabel,
      scope,
      locale,
      codeStats,
      radar,
    })
  }, [aiModalOpen, branchLabel, codeStats, locale, radar, repoName, scope])

  const handleCopyAiReport = useCallback(async () => {
    if (!aiReportMarkdown) return
    try {
      await copyText(aiReportMarkdown)
      setCopiedAiReport(true)
      if (copiedAiTimerRef.current !== null) {
        window.clearTimeout(copiedAiTimerRef.current)
      }
      copiedAiTimerRef.current = window.setTimeout(() => {
        copiedAiTimerRef.current = null
        setCopiedAiReport(false)
      }, 1600)
      toast({
        title: t('insights.aiModal.copiedToast'),
        variant: 'success',
        duration: 2000,
      })
    } catch (err) {
      toast({
        title: t('error.actionFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    }
  }, [aiReportMarkdown, t, toast])

  const renderToolbar = () => (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-2.5">
        <div
          role="group"
          aria-label={t('insights.scopeAria')}
          className="inline-flex h-9 items-center gap-0.5 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-[3px]"
        >
          {(
            [
              { value: 'code', label: t('insights.scope.codeOnly') },
              { value: 'config', label: t('insights.scope.includeConfig') },
            ] as const
          ).map((option) => {
            const active = scope === option.value
            return (
              <button
                key={option.value}
                type="button"
                aria-pressed={active}
                onClick={() => handleScopeChange(option.value)}
                className={cn(
                  'focus-ring inline-flex h-7 items-center rounded-[var(--radius-sm)] border px-3 cursor-pointer',
                  'transition-[color,background-color,border-color] duration-150',
                  active
                    ? 'type-compact-medium border-[var(--border)] bg-[var(--surface)] text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                    : 'type-compact border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                )}
              >
                {option.label}
              </button>
            )
          })}
        </div>

        {headHash && (
          <CapsuleBadge variant="subtle" mono>
            HEAD {headHash}
          </CapsuleBadge>
        )}

        {primaryTimingStats && (
          <span className="type-meta-mono hidden text-[var(--text-tertiary)] sm:inline">
            {primaryTimingStats.fromCache
              ? t('insights.cacheMeta', {
                  ms: formatInsightsNumber(primaryTimingStats.elapsedMs),
                })
              : t('insights.freshMeta', {
                  ms: formatInsightsNumber(primaryTimingStats.elapsedMs),
                })}
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="secondary"
          size="sm"
          disabled={loading || !hasAnyData || isEmptyRepo}
          leftIcon={
            copiedSummary ? (
              <Check className="h-3.5 w-3.5 text-[var(--success)]" strokeWidth={1.75} />
            ) : (
              <Copy className="h-3.5 w-3.5" strokeWidth={1.65} />
            )
          }
          onClick={() => void handleCopySummary()}
        >
          {copiedSummary ? t('insights.copiedSummary') : t('insights.copySummary')}
        </Button>

        <Button
          variant="secondary"
          size="sm"
          disabled={loading || !hasAnyData || isEmptyRepo}
          leftIcon={<Sparkles className="h-3.5 w-3.5" strokeWidth={1.65} />}
          onClick={() => setAiModalOpen(true)}
        >
          {t('insights.copyAiReport')}
        </Button>

        <Tooltip content={refreshTooltip} side="bottom">
          <Button
            variant="secondary"
            size="icon-sm"
            isLoading={loading}
            aria-label={refreshTooltip}
            onClick={onRefresh}
          >
            <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.65} />
          </Button>
        </Tooltip>
      </div>
    </div>
  )

  return (
    <section className="flex min-h-0 flex-1 flex-col bg-[var(--bg)]">
      <OverlayScrollArea
        scrollResetKey={repoPath}
        className="min-h-0 flex-1"
        viewportClassName="p-4 sm:p-6"
      >
        <div className="mx-auto flex w-full max-w-[1440px] flex-col gap-5">
          {renderToolbar()}

          {isInitialLoading ? (
            <div className="space-y-5" aria-busy="true">
              <div className="sr-only">{t('insights.loading')}</div>
              <Panel eyebrow="CODEBASE OVERVIEW" title={t('insights.overview.title')}>
                <div className="grid gap-4 divide-y divide-[var(--border-subtle)] sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
                  {Array.from({ length: 4 }, (_, idx) => (
                    <div
                      key={idx}
                      className={cn(
                        'space-y-2 pt-2 sm:pt-0',
                        idx === 0
                          ? 'lg:pr-4'
                          : idx === 3
                            ? 'lg:pl-4'
                            : 'lg:px-4',
                      )}
                    >
                      <div className="h-3.5 w-24 rounded-[var(--radius-2xs)] bg-[var(--border)] animate-pulse motion-reduce:animate-none" />
                      <div className="h-7 w-28 rounded-[var(--radius-2xs)] bg-[var(--border)] animate-pulse motion-reduce:animate-none" />
                      <div className="h-3.5 w-36 rounded-[var(--radius-2xs)] bg-[var(--border)] animate-pulse motion-reduce:animate-none" />
                    </div>
                  ))}
                </div>
              </Panel>
              <Panel eyebrow="LANGUAGES" title={t('insights.languages.title')}>
                <div className="space-y-4">
                  <div className="h-2.5 w-full rounded-[var(--radius-pill)] bg-[var(--border)] animate-pulse motion-reduce:animate-none" />
                  <div className="space-y-2.5">
                    {Array.from({ length: 4 }, (_, idx) => (
                      <div
                        key={idx}
                        className="h-7 w-full rounded-[var(--radius-2xs)] bg-[var(--border)] animate-pulse motion-reduce:animate-none"
                      />
                    ))}
                  </div>
                </div>
              </Panel>
              <Panel eyebrow="ACTIVITY · 52 WEEKS" title={t('insights.heatmap.title')}>
                <div className="h-36 w-full rounded-[var(--radius-2xs)] bg-[var(--border)] animate-pulse motion-reduce:animate-none" />
              </Panel>
            </div>
          ) : isFullError ? (
            <EmptyState
              eyebrow="INSIGHTS ERROR"
              title={t('insights.errorTitle')}
              description={
                codeStatsError || heatmapError || radarError || t('error.actionFailed')
              }
              action={
                <Button
                  variant="primary"
                  size="md"
                  leftIcon={<RefreshCw className="h-4 w-4" strokeWidth={1.65} />}
                  onClick={onRefresh}
                >
                  {t('insights.retry')}
                </Button>
              }
            />
          ) : isEmptyRepo ? (
            <EmptyState
              eyebrow="INSIGHTS"
              title={t('insights.emptyTitle')}
              description={t('insights.emptyDesc')}
            />
          ) : (
            <>
              {(codeStatsError || heatmapError || radarError) && (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-control)] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-4 py-3"
                >
                  <div className="min-w-0 space-y-0.5">
                    <Eyebrow className="text-[var(--danger)]">ERROR</Eyebrow>
                    <p className="type-compact text-[var(--text-primary)]">
                      {codeStatsError
                        ? t('insights.partialErrorCode', { error: codeStatsError })
                        : heatmapError
                          ? t('insights.partialErrorHeatmap', { error: heatmapError })
                          : t('insights.partialErrorRadar', { error: radarError ?? '' })}
                    </p>
                  </div>
                  <Button variant="secondary" size="sm" onClick={onRefresh}>
                    {t('insights.retry')}
                  </Button>
                </div>
              )}

              {/* 1. CODEBASE OVERVIEW（四列 MetricRow） */}
              {codeStats && breakdown && (
                <Panel
                  eyebrow="CODEBASE OVERVIEW"
                  title={t('insights.overview.title')}
                  action={
                    <span className="type-meta text-[var(--text-tertiary)]">
                      {codeStats.excludedCount > 0
                        ? t('insights.overview.excludedHint', {
                            count: formatInsightsNumber(codeStats.excludedCount),
                          })
                        : t('insights.overview.excludedFallback')}
                    </span>
                  }
                >
                  {(() => {
                    const net30d = codeStats.recent30dAdded - codeStats.recent30dDeleted
                    const netAbsFormatted = formatInsightsNumber(Math.abs(net30d))
                    return (
                      <div className="grid gap-4 divide-y divide-[var(--border-subtle)] sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
                        <div className="pt-2 sm:pt-0 lg:pr-4">
                          <div className="type-meta text-[var(--text-tertiary)]">
                            {t('insights.overview.slocLabel')}
                          </div>
                          <div className="type-metric mt-1 text-[var(--text-primary)]">
                            {formatInsightsNumber(breakdown.totalSloc)}
                          </div>
                          <div className="type-meta-mono mt-1 text-[var(--text-secondary)]">
                            {t('insights.overview.totalLinesSub', {
                              total: formatInsightsNumber(breakdown.totalLines),
                              scope: scopeLabel,
                            })}
                          </div>
                        </div>

                        <div className="pt-3 sm:pt-0 lg:px-4">
                          <div className="type-meta text-[var(--text-tertiary)]">
                            {t('insights.overview.nonCodeLabel')}
                          </div>
                          <div className="type-metric mt-1 text-[var(--text-primary)]">
                            {formatInsightsNumber(breakdown.nonCodeLines)}
                          </div>
                          <div className="type-meta-mono mt-1 text-[var(--text-secondary)]">
                            {t('insights.overview.nonCodeSub', {
                              comments: formatInsightsNumber(breakdown.totalComments),
                              blanks: formatInsightsNumber(breakdown.totalBlanks),
                            })}
                          </div>
                        </div>

                        <div className="pt-3 sm:pt-0 lg:px-4">
                          <div className="type-meta text-[var(--text-tertiary)]">
                            {t('insights.overview.filesLabel')}
                          </div>
                          <div className="type-metric mt-1 text-[var(--text-primary)]">
                            {formatInsightsNumber(breakdown.totalFiles)}
                          </div>
                          <div className="type-meta mt-1 text-[var(--text-secondary)]">
                            {t('insights.overview.filesSub')}
                          </div>
                        </div>

                        <div className="pt-3 sm:pt-0 lg:pl-4">
                          <div className="type-meta text-[var(--text-tertiary)]">
                            {t('insights.overview.recent30dLabel')}
                          </div>
                          <div className="type-metric mt-1 text-[var(--text-primary)]">
                            +{formatInsightsNumber(codeStats.recent30dAdded)} / −
                            {formatInsightsNumber(codeStats.recent30dDeleted)}
                          </div>
                          <div className="mt-1.5">
                            <CapsuleBadge
                              variant={
                                net30d > 0
                                  ? 'warning'
                                  : net30d < 0
                                    ? 'success'
                                    : 'subtle'
                              }
                            >
                              {net30d > 0
                                ? t('insights.overview.netGrowthBadge', {
                                    count: netAbsFormatted,
                                  })
                                : net30d < 0
                                  ? t('insights.overview.netSlimBadge', {
                                      count: `−${netAbsFormatted}`,
                                    })
                                  : t('insights.overview.netFlatBadge')}
                            </CapsuleBadge>
                          </div>
                        </div>
                      </div>
                    )
                  })()}
                </Panel>
              )}

              {/* 2. LANGUAGES（五色堆叠占比条 + 鼠标悬停联动明细表） */}
              {codeStats && breakdown && (
                <Panel
                  eyebrow="LANGUAGES"
                  title={t('insights.languages.title')}
                  action={
                    <span className="type-meta-mono text-[var(--text-tertiary)]">
                      {t('insights.languages.summary', {
                        count: formatInsightsNumber(breakdown.items.length),
                        scope: scopeLabel,
                      })}
                    </span>
                  }
                >
                  {breakdown.items.length === 0 ? (
                    <p className="type-compact py-2 text-[var(--text-tertiary)]">
                      {t('insights.languages.empty')}
                    </p>
                  ) : (
                    <>
                      <div className="flex h-2.5 w-full overflow-hidden rounded-[var(--radius-pill)] bg-[var(--surface-raised)]">
                        {breakdown.items.map((item) => {
                          const widthPct = Math.max(0.6, item.sharePct)
                          const dimmed =
                            hoveredLangKey !== null && hoveredLangKey !== item.key
                          return (
                            <div
                              key={item.key}
                              data-lang-bar={item.key}
                              title={`${item.name}: ${item.sharePct.toFixed(1)}%`}
                              onMouseEnter={() => setHoveredLangKey(item.key)}
                              onMouseLeave={() =>
                                setHoveredLangKey((prev) =>
                                  prev === item.key ? null : prev,
                                )
                              }
                              style={{
                                width: `${widthPct.toFixed(2)}%`,
                                backgroundColor: item.colorVar,
                                opacity: dimmed ? 0.35 : 1,
                              }}
                              className="h-full cursor-pointer transition-opacity duration-150 motion-reduce:transition-none"
                            />
                          )
                        })}
                      </div>

                      <div className="mt-4 overflow-x-auto">
                        <table className="w-full min-w-[540px] border-collapse text-left">
                          <thead>
                            <tr className="type-meta border-b border-[var(--border-subtle)] font-medium text-[var(--text-tertiary)]">
                              <th className="py-2 pr-3">
                                {t('insights.languages.colLanguage')}
                              </th>
                              <th className="px-3 py-2 text-right">
                                {t('insights.languages.colFiles')}
                              </th>
                              <th className="px-3 py-2 text-right">
                                {t('insights.languages.colSloc')}
                              </th>
                              <th className="px-3 py-2 text-right">
                                {t('insights.languages.colComments')}
                              </th>
                              <th className="px-3 py-2 text-right">
                                {t('insights.languages.colBlanks')}
                              </th>
                              <th className="py-2 pl-3 text-right">
                                {t('insights.languages.colShare')}
                              </th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[var(--border-subtle)]">
                            {breakdown.items.map((item) => {
                              const dimmed =
                                hoveredLangKey !== null && hoveredLangKey !== item.key
                              return (
                                <tr
                                  key={item.key}
                                  data-lang-row={item.key}
                                  onMouseEnter={() => setHoveredLangKey(item.key)}
                                  onMouseLeave={() =>
                                    setHoveredLangKey((prev) =>
                                      prev === item.key ? null : prev,
                                    )
                                  }
                                  style={{ opacity: dimmed ? 0.45 : 1 }}
                                  className="transition-[background-color,opacity] duration-150 hover:bg-[var(--surface-hover)] motion-reduce:transition-none"
                                >
                                  <td className="type-compact-medium py-2.5 pr-3 text-[var(--text-primary)]">
                                    <span className="inline-flex items-center gap-2">
                                      <span
                                        aria-hidden="true"
                                        className="h-2.5 w-2.5 shrink-0 rounded-[var(--radius-pill)]"
                                        style={{ backgroundColor: item.colorVar }}
                                      />
                                      <span>{item.name}</span>
                                    </span>
                                  </td>
                                  <td className="type-meta-mono px-3 py-2.5 text-right text-[var(--text-secondary)]">
                                    {formatInsightsNumber(item.files)}
                                  </td>
                                  <td className="type-compact-medium px-3 py-2.5 text-right font-mono tabular-nums text-[var(--text-primary)]">
                                    {formatInsightsNumber(item.sloc)}
                                  </td>
                                  <td className="type-meta-mono px-3 py-2.5 text-right text-[var(--text-secondary)]">
                                    {formatInsightsNumber(item.comments)}
                                  </td>
                                  <td className="type-meta-mono px-3 py-2.5 text-right text-[var(--text-secondary)]">
                                    {formatInsightsNumber(item.blanks)}
                                  </td>
                                  <td className="type-meta-mono py-2.5 pl-3 text-right text-[var(--text-primary)]">
                                    {item.sharePct.toFixed(1)}%
                                  </td>
                                </tr>
                              )
                            })}
                          </tbody>
                        </table>
                      </div>
                    </>
                  )}
                </Panel>
              )}

              {/* 3. ACTIVITY · 52 WEEKS & LOC GROWTH · 12 WEEKS（双栏响应式网格） */}
              {(heatmap || radar || loading) && (
                <div className="grid gap-5 xl:grid-cols-2">
                  {heatmap && (
                    <Panel
                      eyebrow="ACTIVITY · 52 WEEKS"
                      title={t('insights.heatmap.title')}
                      action={
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="type-meta-mono text-[var(--text-tertiary)]">
                            {t('insights.heatmap.subtitle', {
                              commits: formatInsightsNumber(heatmap.totalCommits),
                              activeDays: formatInsightsNumber(heatmap.activeDays),
                            })}
                            {branchLabel ? ` · ${branchLabel}` : ''}
                          </span>
                          {(heatmap.currentStreakDays > 0 ||
                            heatmap.longestStreakDays > 0) && (
                            <CapsuleBadge variant="subtle" mono>
                              {t('insights.heatmap.streakBadge', {
                                current: formatInsightsNumber(heatmap.currentStreakDays),
                                longest: formatInsightsNumber(heatmap.longestStreakDays),
                              })}
                            </CapsuleBadge>
                          )}
                        </div>
                      }
                    >
                      <ActivityHeatmap
                        days={heatmap.days}
                        palette={palette}
                        onPaletteChange={handlePaletteChange}
                        selectedDate={selectedDate}
                        onSelectDate={(day) =>
                          setSelectedDate((prev) =>
                            prev === day.date ? null : day.date,
                          )
                        }
                      />

                      {selectedDay && (
                        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-3">
                          <span className="type-meta-mono text-[var(--text-primary)]">
                            {t('insights.heatmap.dayReadout', {
                              date: selectedDay.date,
                              commits: formatInsightsNumber(selectedDay.commits),
                              additions: formatInsightsNumber(selectedDay.additions),
                              deletions: formatInsightsNumber(selectedDay.deletions),
                            })}
                          </span>

                          <div className="flex items-center gap-1.5">
                            <Tooltip content={t('insights.heatmap.clearDay')} side="top">
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                className="h-7 w-7"
                                aria-label={t('insights.heatmap.clearDay')}
                                onClick={() => setSelectedDate(null)}
                              >
                                <X className="h-3.5 w-3.5" strokeWidth={1.75} />
                              </Button>
                            </Tooltip>
                            {onJumpToHistoryByDate && (
                              <Button
                                variant="secondary"
                                size="sm"
                                className="h-7 px-2.5 type-meta"
                                onClick={() => onJumpToHistoryByDate(selectedDay.date)}
                              >
                                {jumpHistoryLabel}
                              </Button>
                            )}
                          </div>
                        </div>
                      )}
                    </Panel>
                  )}

                  {(radar || (loading && !radarError)) && (
                    <Panel
                      eyebrow="LOC GROWTH · 12 WEEKS"
                      title={t('insights.growth.title')}
                      action={
                        <span className="type-meta-mono text-[var(--text-tertiary)]">
                          {t('insights.growth.subtitle')}
                        </span>
                      }
                    >
                      {loading && !radar ? (
                        <div className="h-[186px] w-full rounded-[var(--radius-2xs)] bg-[var(--border)] animate-pulse motion-reduce:animate-none" />
                      ) : (
                        <LocGrowthChart weeks={radar?.growthWeeks ?? []} />
                      )}
                    </Panel>
                  )}
                </div>
              )}

              {/* 4. BLOAT & HEALTH RADAR（超大文件 / 高频震荡 / 沉睡大文件 + AI 瘦身诊断） */}
              {(codeStats || radar) && (
                <Panel
                  eyebrow="BLOAT & HEALTH RADAR"
                  title={t('insights.radar.title')}
                  action={
                    <button
                      type="button"
                      data-radar-copy-ai="true"
                      disabled={loading || !hasAnyData || isEmptyRepo}
                      onClick={() => setAiModalOpen(true)}
                      className="focus-ring type-compact-medium inline-flex items-center rounded-[var(--radius-sm)] px-2.5 py-1.5 text-[var(--text-primary)] transition-[background-color,opacity] duration-150 hover:bg-[var(--surface-hover)] disabled:pointer-events-none disabled:opacity-45 cursor-pointer"
                    >
                      {t('insights.radar.copyAiLink')}
                    </button>
                  }
                >
                  <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                    <div
                      role="group"
                      aria-label={t('insights.radar.dimensionAria')}
                      className="inline-flex h-8 flex-wrap items-center gap-0.5 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-[3px]"
                    >
                      {(
                        [
                          {
                            id: 'oversized' as const,
                            label: t('insights.radar.tabOversized'),
                          },
                          {
                            id: 'churn' as const,
                            label: t('insights.radar.tabChurn', {
                              days: String(radar?.churnDays ?? 90),
                            }),
                          },
                          {
                            id: 'stale' as const,
                            label: t('insights.radar.tabStale'),
                          },
                        ] as const
                      ).map((tab) => {
                        const active = radarTab === tab.id
                        return (
                          <button
                            key={tab.id}
                            type="button"
                            data-radar-tab={tab.id}
                            aria-pressed={active}
                            onClick={() => setRadarTab(tab.id)}
                            className={cn(
                              'focus-ring inline-flex h-[26px] items-center rounded-[var(--radius-sm)] border px-2.5 cursor-pointer',
                              'transition-[color,background-color,border-color] duration-150',
                              active
                                ? 'type-meta font-medium border-[var(--border)] bg-[var(--surface)] text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                                : 'type-meta border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                            )}
                          >
                            {tab.label}
                          </button>
                        )
                      })}
                    </div>

                    <span className="type-meta-mono text-[var(--text-tertiary)]">
                      {t('insights.files.summary', {
                        count: formatInsightsNumber(
                          radarTab === 'oversized'
                            ? oversizedRows.length
                            : radarTab === 'churn'
                              ? (radar?.churnFiles.length ?? 0)
                              : (radar?.staleFiles.length ?? 0),
                        ),
                      })}
                    </span>
                  </div>

                  {radarTab === 'oversized' ? (
                    <RadarTable
                      rows={oversizedRows}
                      emptyText={t('insights.files.empty')}
                      pathHeader={t('insights.files.colPath')}
                      languageHeader={t('insights.files.colLanguage')}
                      actionsHeader={t('insights.files.colActions')}
                      getLanguage={(file) => ({
                        name: file.languageName,
                        color: file.colorVar,
                      })}
                      renderPathExtra={(file) =>
                        file.isLargeWarning ? (
                          <CapsuleBadge variant="warning">
                            {t('insights.files.largeBadge')}
                          </CapsuleBadge>
                        ) : null
                      }
                      renderActions={renderFileActions}
                      columns={[
                        {
                          key: 'lines',
                          header: t('insights.files.colLines'),
                          headerClassName: 'px-3 py-2 text-right',
                          cellClassName:
                            'type-meta-mono px-3 py-2.5 text-right whitespace-nowrap',
                          render: (file) => (
                            <>
                              <span className="font-medium text-[var(--text-primary)]">
                                {formatInsightsNumber(file.totalLines)}
                              </span>
                              <span className="text-[var(--text-tertiary)]">
                                {' '}
                                / {formatInsightsNumber(file.sloc)}
                              </span>
                            </>
                          ),
                        },
                        {
                          key: 'share',
                          header: t('insights.files.colShare'),
                          headerClassName: 'w-[160px] px-3 py-2',
                          cellClassName: 'px-3 py-2.5',
                          render: (file) => {
                            const barWidth = Math.max(
                              3,
                              Math.round((file.sharePct / maxOversizedShare) * 100),
                            )
                            return (
                              <div className="flex items-center gap-2">
                                <div className="h-1.5 flex-1 overflow-hidden rounded-[var(--radius-pill)] bg-[var(--surface-raised)]">
                                  <div
                                    className="h-full rounded-[var(--radius-pill)]"
                                    style={{
                                      width: `${barWidth}%`,
                                      backgroundColor: file.colorVar,
                                    }}
                                  />
                                </div>
                                <span className="type-meta-mono w-11 shrink-0 text-right text-[var(--text-tertiary)]">
                                  {file.sharePct.toFixed(1)}%
                                </span>
                              </div>
                            )
                          },
                        },
                      ]}
                    />
                  ) : loading && !radar ? (
                    <div className="space-y-2.5 py-2">
                      {Array.from({ length: 4 }, (_, idx) => (
                        <div
                          key={idx}
                          className="h-8 w-full rounded-[var(--radius-2xs)] bg-[var(--border)] animate-pulse motion-reduce:animate-none"
                        />
                      ))}
                    </div>
                  ) : !radar ? (
                    <p className="type-compact py-2 text-[var(--text-tertiary)]">
                      {t('insights.radar.unavailable')}
                    </p>
                  ) : radarTab === 'churn' ? (
                    <RadarTable
                      rows={radar.churnFiles}
                      emptyText={t('insights.radar.churnEmpty', {
                        days: String(radar.churnDays),
                      })}
                      pathHeader={t('insights.files.colPath')}
                      languageHeader={t('insights.files.colLanguage')}
                      actionsHeader={t('insights.files.colActions')}
                      getLanguage={(file) => ({
                        name: file.languageName,
                        color:
                          languageColorMap[file.languageKey] ??
                          languageColorVar(99),
                      })}
                      renderActions={renderFileActions}
                      columns={[
                        {
                          key: 'churnCount',
                          header: t('insights.radar.colChurnCount'),
                          headerClassName: 'px-3 py-2 text-right',
                          cellClassName: 'px-3 py-2.5 text-right whitespace-nowrap',
                          render: (file) => (
                            <CapsuleBadge variant="warning" mono>
                              {t('insights.radar.churnBadge', {
                                count: formatInsightsNumber(file.commits),
                              })}
                            </CapsuleBadge>
                          ),
                        },
                        {
                          key: 'churnLines',
                          header: t('insights.radar.colChurnLines'),
                          headerClassName: 'px-3 py-2 text-right',
                          cellClassName:
                            'type-meta-mono px-3 py-2.5 text-right whitespace-nowrap',
                          render: (file) => (
                            <>
                              <span className="text-[var(--success)]">
                                +{formatInsightsNumber(file.additions)}
                              </span>{' '}
                              /{' '}
                              <span className="text-[var(--danger)]">
                                −{formatInsightsNumber(file.deletions)}
                              </span>
                            </>
                          ),
                        },
                        {
                          key: 'lastModified',
                          header: t('insights.radar.colLastModified'),
                          headerClassName: 'px-3 py-2 text-right',
                          cellClassName:
                            'type-meta px-3 py-2.5 text-right whitespace-nowrap text-[var(--text-tertiary)]',
                          render: (file) =>
                            file.lastModifiedAt > 0
                              ? formatRelativeTime(file.lastModifiedAt, locale)
                              : '—',
                        },
                      ]}
                    />
                  ) : (
                    <RadarTable
                      rows={radar.staleFiles}
                      emptyText={t('insights.radar.staleEmpty', {
                        days: String(radar.staleDays),
                      })}
                      pathHeader={t('insights.files.colPath')}
                      languageHeader={t('insights.files.colLanguage')}
                      actionsHeader={t('insights.files.colActions')}
                      getLanguage={(file) => ({
                        name: file.languageName,
                        color:
                          languageColorMap[file.languageKey] ??
                          languageColorVar(99),
                      })}
                      renderActions={renderFileActions}
                      columns={[
                        {
                          key: 'staleSloc',
                          header: t('insights.radar.colStaleSloc'),
                          headerClassName: 'px-3 py-2 text-right',
                          cellClassName:
                            'type-meta-mono px-3 py-2.5 text-right whitespace-nowrap',
                          render: (file) => (
                            <>
                              <span className="font-medium text-[var(--text-primary)]">
                                {formatInsightsNumber(file.sloc)}
                              </span>
                              <span className="text-[var(--text-tertiary)]">
                                {' '}
                                / {formatInsightsNumber(file.totalLines)}
                              </span>
                            </>
                          ),
                        },
                        {
                          key: 'staleDays',
                          header: t('insights.radar.colStaleDays'),
                          headerClassName: 'px-3 py-2 text-right',
                          cellClassName: 'px-3 py-2.5 text-right whitespace-nowrap',
                          render: (file) => (
                            <CapsuleBadge variant="subtle" mono>
                              {t('insights.radar.staleDaysValue', {
                                days: formatInsightsNumber(file.staleDays),
                              })}
                            </CapsuleBadge>
                          ),
                        },
                        {
                          key: 'lastModified',
                          header: t('insights.radar.colLastModified'),
                          headerClassName: 'px-3 py-2 text-right',
                          cellClassName:
                            'type-meta px-3 py-2.5 text-right whitespace-nowrap text-[var(--text-tertiary)]',
                          render: (file) =>
                            file.lastModifiedAt > 0
                              ? formatRelativeTime(file.lastModifiedAt, locale)
                              : '—',
                        },
                      ]}
                    />
                  )}
                </Panel>
              )}

              {/* 5. DISK & CACHE（单仓磁盘构成与构建缓存清理） */}
              <RepoDiskCacheCard
                key={diskCacheRefreshKey}
                repoPath={repoPath}
                repoName={repoName}
                onRevealPath={onRevealPath}
                onOpenRepoCacheModal={onOpenRepoCacheModal}
                onCacheCleaned={onCacheCleaned}
              />
            </>
          )}
        </div>
      </OverlayScrollArea>

      <Dialog
        open={aiModalOpen}
        onOpenChange={setAiModalOpen}
        size="lg"
        title={t('insights.aiModal.title', { name: repoName })}
        description={t('insights.aiModal.description')}
        footer={
          <div className="flex w-full flex-wrap items-center justify-between gap-3">
            <span className="type-meta text-[var(--text-tertiary)]">
              {t('insights.aiModal.footerHint')}
            </span>
            <div className="flex items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setAiModalOpen(false)}
              >
                {t('insights.aiModal.close')}
              </Button>
              <Button
                variant="primary"
                size="sm"
                leftIcon={
                  copiedAiReport ? (
                    <Check className="h-3.5 w-3.5" strokeWidth={1.75} />
                  ) : (
                    <Copy className="h-3.5 w-3.5" strokeWidth={1.65} />
                  )
                }
                onClick={() => void handleCopyAiReport()}
              >
                {copiedAiReport
                  ? t('insights.aiModal.copiedAction')
                  : t('insights.aiModal.copyAction')}
              </Button>
            </div>
          </div>
        }
      >
        <pre className="type-code overflow-x-auto whitespace-pre-wrap rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] p-4 text-[var(--text-primary)]">
          {aiReportMarkdown}
        </pre>
      </Dialog>
    </section>
  )
}
