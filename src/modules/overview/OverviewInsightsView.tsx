import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import {
  ArrowRight,
  Check,
  ChevronDown,
  RefreshCw,
  RotateCcw,
  User,
  Users,
  X,
} from 'lucide-react'
import {
  Button,
  CapsuleBadge,
  CardDivider,
  EmptyState,
  OverlayScrollArea,
  Panel,
  Tooltip,
  useFloatingPopover,
} from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import {
  formatInvokeError,
  overviewDayCommits,
  type ActivityHeatmapDay,
  type GlobalDayCommitItem,
  type OverviewGlobalInsights,
  type RepoRecord,
} from '@/lib/tauri'
import { cn } from '@/lib/utils'
import {
  formatInsightsNumber,
  readInitialHeatmapPalette,
  writeHeatmapPalette,
  type HeatmapPalette,
} from '@/modules/workspace/insights-helpers'
import { ActivityHeatmap, CodingRhythmChart } from '@/modules/workspace/InsightsCharts'
import {
  buildOverviewRepoRows,
  evaluateNetDelta,
  extractRepoBaseName,
  formatCompactSloc,
  normalizeEmailKey,
  normalizeRepoPathKey,
  resetAuthorEmailFilterPref,
  resolveEffectiveSelectedEmails,
  resolveOverviewTimeWindowParams,
  resolveRequestAuthorEmails,
  setIncludeAllAuthorsPref,
  toggleAuthorEmailPref,
  type AuthorEmailFilterPref,
  type OverviewInsightsTimeRange,
} from './overview-insights-helpers'

export interface OverviewInsightsViewProps {
  repos: readonly RepoRecord[]
  data: OverviewGlobalInsights | null
  loading: boolean
  error?: string | null
  timeRange: OverviewInsightsTimeRange
  onTimeRangeChange: (next: OverviewInsightsTimeRange) => void
  authorFilter: AuthorEmailFilterPref
  onAuthorFilterChange: (next: AuthorEmailFilterPref) => void
  onRefresh: () => void
  onOpenRepoInsights?: (repoId: string) => void
  /** 可选嵌入在工具栏最左侧的前置槽位（例如 [ 仓库 | 统计 ] 分段切换） */
  leadingToolbarSlot?: ReactNode
}

/**
 * 总览台全局「统计」视图（方案 A）：
 * - 顶部工具栏：时间范围切换、作者邮箱识别合并浮层、SQLite 缓存状态提示与强制刷新
 * - 卡片 1（PERSONAL OVERVIEW）：跨仓去重提交数、Streak、近 30 天增删与净瘦身徽标、本地总 SLOC
 * - 卡片 2（ACTIVITY · ALL REPOSITORIES）：全仓热力图 + 同卡内联跨仓提交明细 + 24 小时编码节律
 * - 卡片 3（CODEBASE ACROSS REPOS）：全仓代码体量明细表，支持点击直达单仓「统计」
 */
export function OverviewInsightsView({
  repos,
  data,
  loading,
  error = null,
  timeRange,
  onTimeRangeChange,
  authorFilter,
  onAuthorFilterChange,
  onRefresh,
  onOpenRepoInsights,
  leadingToolbarSlot,
}: OverviewInsightsViewProps) {
  const { t } = useI18n()
  const reducedMotion = useReducedMotion()

  const [palette, setPalette] = useState<HeatmapPalette>(readInitialHeatmapPalette)
  const [authorPopoverOpen, setAuthorPopoverOpen] = useState(false)
  const [selectedDate, setSelectedDate] = useState<string | null>(null)
  const [dayCommits, setDayCommits] = useState<GlobalDayCommitItem[]>([])
  const [dayCommitsLoading, setDayCommitsLoading] = useState(false)
  const [dayCommitsError, setDayCommitsError] = useState<string | null>(null)

  const authorTriggerRef = useRef<HTMLButtonElement>(null)
  const authorPanelRef = useRef<HTMLDivElement>(null)
  const dayCommitsReqSeq = useRef(0)

  const closeAuthorPopover = useCallback((restoreFocus: boolean) => {
    setAuthorPopoverOpen(false)
    if (restoreFocus) {
      window.requestAnimationFrame(() => {
        authorTriggerRef.current?.focus()
      })
    }
  }, [])

  const popoverPos = useFloatingPopover({
    open: authorPopoverOpen,
    onClose: closeAuthorPopover,
    triggerRef: authorTriggerRef,
    panelRef: authorPanelRef,
    align: 'start',
    preferredSide: 'bottom',
    preferredWidth: 340,
    estimatedHeight: 320,
  })

  const repoPaths = useMemo(() => repos.map((repo) => repo.path), [repos])

  const repoNameByPath = useMemo(() => {
    const map = new Map<string, { id: string; name: string }>()
    for (const repo of repos) {
      map.set(normalizeRepoPathKey(repo.path), { id: repo.id, name: repo.name })
    }
    return map
  }, [repos])

  const timeWindow = useMemo(
    () => resolveOverviewTimeWindowParams(timeRange),
    [timeRange],
  )

  const detectedEmails = data?.authorEmails ?? []
  const effectiveSelectedEmails = useMemo(
    () => resolveEffectiveSelectedEmails(detectedEmails, authorFilter),
    [authorFilter, detectedEmails],
  )
  const effectiveSelectedEmailSet = useMemo(
    () => new Set(effectiveSelectedEmails.map(normalizeEmailKey)),
    [effectiveSelectedEmails],
  )

  const repoRows = useMemo(
    () => buildOverviewRepoRows(data?.repos ?? [], repos),
    [data?.repos, repos],
  )

  const handlePaletteChange = useCallback((next: HeatmapPalette) => {
    setPalette(next)
    writeHeatmapPalette(next)
  }, [])

  // 筛选条件或主快照切换时关闭并作废旧的当日展开请求
  useEffect(() => {
    dayCommitsReqSeq.current += 1
    setSelectedDate(null)
    setDayCommits([])
    setDayCommitsLoading(false)
    setDayCommitsError(null)
  }, [
    timeRange,
    authorFilter.mode,
    authorFilter.includeAllAuthors,
    authorFilter.emails,
    repoPaths,
    data?.scannedAt,
  ])

  const handleSelectDay = useCallback(
    async (day: ActivityHeatmapDay) => {
      if (selectedDate === day.date) {
        dayCommitsReqSeq.current += 1
        setSelectedDate(null)
        setDayCommits([])
        setDayCommitsLoading(false)
        setDayCommitsError(null)
        return
      }

      const seq = ++dayCommitsReqSeq.current
      setSelectedDate(day.date)
      setDayCommits([])
      setDayCommitsLoading(true)
      setDayCommitsError(null)

      try {
        const items = await overviewDayCommits(repoPaths, day.date, {
          authorEmails: resolveRequestAuthorEmails(authorFilter),
          includeAllAuthors: authorFilter.includeAllAuthors,
          includeMerges: true,
        })
        if (dayCommitsReqSeq.current !== seq) return
        setDayCommits(items)
      } catch (err) {
        if (dayCommitsReqSeq.current !== seq) return
        setDayCommitsError(formatInvokeError(err))
      } finally {
        if (dayCommitsReqSeq.current === seq) {
          setDayCommitsLoading(false)
        }
      }
    },
    [authorFilter, repoPaths, selectedDate],
  )

  const clearSelectedDay = useCallback(() => {
    dayCommitsReqSeq.current += 1
    setSelectedDate(null)
    setDayCommits([])
    setDayCommitsLoading(false)
    setDayCommitsError(null)
  }, [])

  const authorSummaryLabel = useMemo(() => {
    if (authorFilter.includeAllAuthors) {
      return t('overview.insights.authorAllCollaborators')
    }
    const count = effectiveSelectedEmails.length
    if (count === 1) {
      return t('overview.insights.authorMyCommitsSingle')
    }
    if (count > 1) {
      return t('overview.insights.authorMyCommits', {
        count: formatInsightsNumber(count),
      })
    }
    return t('overview.insights.authorMyCommitsAuto')
  }, [authorFilter.includeAllAuthors, effectiveSelectedEmails.length, t])

  const cacheStatusLabel = useMemo(() => {
    if (!data) return null
    const ms = formatInsightsNumber(data.elapsedMs)
    if (data.repoCount > 0 && data.cacheHits >= data.repoCount) {
      return t('overview.insights.cacheHitMeta', { ms })
    }
    if (data.cacheHits > 0) {
      return t('overview.insights.cachePartialMeta', {
        hits: formatInsightsNumber(data.cacheHits),
        total: formatInsightsNumber(data.repoCount),
        ms,
      })
    }
    return t('overview.insights.freshMeta', { ms })
  }, [data, t])

  const net30d = useMemo(
    () =>
      data
        ? evaluateNetDelta(data.recent30dAdded, data.recent30dDeleted)
        : null,
    [data],
  )

  const isEmptyRepos = repos.length === 0
  const isInitialLoading = !isEmptyRepos && loading && !data
  const isFullError = !isEmptyRepos && !loading && !data && Boolean(error)

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-[var(--bg)]">
      {/* 工具栏：前置子视图切换 + 时间范围 + 作者邮箱过滤 + 缓存态与刷新 */}
      <div className="flex shrink-0 flex-wrap items-center gap-2.5 px-6 pb-4 pt-5">
        {leadingToolbarSlot}

        <div
          role="group"
          aria-label={t('overview.insights.rangeAria')}
          className="inline-flex h-9 items-center gap-0.5 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-[3px]"
        >
          {(
            [
              { value: '52w', label: t('overview.insights.range52w') },
              {
                value: 'year',
                label: t('overview.insights.rangeYear', {
                  year: String(timeWindow.currentYear),
                }),
              },
            ] as const
          ).map((option) => {
            const active = timeRange === option.value
            return (
              <button
                key={option.value}
                type="button"
                aria-pressed={active}
                onClick={() => onTimeRangeChange(option.value)}
                className={cn(
                  'focus-ring inline-flex h-7 items-center rounded-[var(--radius-sm)] border px-2.5 cursor-pointer',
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

        <button
          ref={authorTriggerRef}
          type="button"
          aria-haspopup="dialog"
          aria-expanded={authorPopoverOpen}
          aria-label={t('overview.insights.authorAria')}
          onClick={() => setAuthorPopoverOpen((prev) => !prev)}
          className={cn(
            'focus-ring inline-flex h-9 items-center gap-2 rounded-[var(--radius-control)] border px-3 cursor-pointer',
            'transition-[color,background-color,border-color] duration-150',
            authorPopoverOpen
              ? 'border-[var(--border-hover)] bg-[var(--surface-hover)] text-[var(--text-primary)]'
              : 'border-[var(--border)] bg-[var(--surface)] text-[var(--text-primary)] hover:border-[var(--border-hover)]',
          )}
        >
          {authorFilter.includeAllAuthors ? (
            <Users
              aria-hidden="true"
              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
              strokeWidth={1.65}
            />
          ) : (
            <User
              aria-hidden="true"
              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
              strokeWidth={1.65}
            />
          )}
          <span className="type-compact">{authorSummaryLabel}</span>
          <ChevronDown
            aria-hidden="true"
            className={cn(
              'h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]',
              !reducedMotion && 'transition-transform duration-150',
              authorPopoverOpen && 'rotate-180',
            )}
            strokeWidth={1.75}
          />
        </button>

        <div className="ml-auto flex items-center gap-2">
          {cacheStatusLabel && (
            <CapsuleBadge variant="subtle" mono>
              {cacheStatusLabel}
            </CapsuleBadge>
          )}

          <Tooltip content={t('overview.insights.refreshTooltip')} side="bottom">
            <Button
              variant="secondary"
              size="sm"
              isLoading={loading}
              disabled={isEmptyRepos}
              leftIcon={<RefreshCw className="h-3.5 w-3.5" strokeWidth={1.65} />}
              onClick={onRefresh}
              className="h-9 rounded-[var(--radius-control)] px-3"
            >
              {t('overview.insights.refreshLabel')}
            </Button>
          </Tooltip>
        </div>
      </div>

      {/* 主体内容区 */}
      <OverlayScrollArea
        scrollResetKey="overview-insights"
        className="min-h-0 flex-1"
        viewportClassName="px-6 pb-8 pt-1"
      >
        <div className="mx-auto flex w-full max-w-[1440px] flex-col gap-5">
          {isEmptyRepos ? (
            <EmptyState
              eyebrow="OVERVIEW INSIGHTS"
              title={t('overview.insights.emptyTitle')}
              description={t('overview.insights.emptyDesc')}
            />
          ) : isInitialLoading ? (
            <div className="space-y-5" aria-busy="true">
              <div className="sr-only">{t('overview.insights.loading')}</div>
              <Panel
                eyebrow="PERSONAL OVERVIEW"
                title={t('overview.insights.personal.title')}
              >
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

              <Panel
                eyebrow="ACTIVITY · ALL REPOSITORIES"
                title={t('overview.insights.activity.title')}
              >
                <div className="space-y-4">
                  <div className="h-32 w-full rounded-[var(--radius-2xs)] bg-[var(--border)] animate-pulse motion-reduce:animate-none" />
                  <CardDivider />
                  <div className="h-24 w-full rounded-[var(--radius-2xs)] bg-[var(--border)] animate-pulse motion-reduce:animate-none" />
                </div>
              </Panel>

              <Panel
                eyebrow="CODEBASE ACROSS REPOS"
                title={t('overview.insights.repos.title')}
              >
                <div className="space-y-2.5">
                  {Array.from({ length: 4 }, (_, idx) => (
                    <div
                      key={idx}
                      className="h-8 w-full rounded-[var(--radius-2xs)] bg-[var(--border)] animate-pulse motion-reduce:animate-none"
                    />
                  ))}
                </div>
              </Panel>
            </div>
          ) : isFullError ? (
            <EmptyState
              eyebrow="INSIGHTS ERROR"
              title={t('overview.insights.errorTitle')}
              description={error ?? t('error.actionFailed')}
              action={
                <Button
                  variant="primary"
                  size="md"
                  leftIcon={<RefreshCw className="h-4 w-4" strokeWidth={1.65} />}
                  onClick={onRefresh}
                >
                  {t('overview.insights.retry')}
                </Button>
              }
            />
          ) : data ? (
            <>
              {error && (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-control)] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-4 py-3"
                >
                  <span className="type-compact text-[var(--danger)]">{error}</span>
                  <Button variant="secondary" size="sm" onClick={onRefresh}>
                    {t('overview.insights.retry')}
                  </Button>
                </div>
              )}

              {/* 卡片 1：PERSONAL OVERVIEW */}
              <Panel
                eyebrow="PERSONAL OVERVIEW"
                title={t('overview.insights.personal.title')}
                action={
                  <span className="type-meta-mono text-[var(--text-tertiary)]">
                    {t('overview.insights.personal.scopeHint', {
                      repos: formatInsightsNumber(data.repoCount),
                    })}
                  </span>
                }
              >
                <div className="grid gap-4 divide-y divide-[var(--border-subtle)] sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
                  <div className="pt-1 sm:pt-0 lg:pr-4">
                    <div className="type-meta text-[var(--text-tertiary)]">
                      {t('overview.insights.personal.commitsLabel')}
                    </div>
                    <div className="type-metric mt-1 text-[var(--text-primary)]">
                      {formatInsightsNumber(data.totalCommits)}
                    </div>
                    <div className="type-meta mt-1 text-[var(--text-secondary)]">
                      {timeRange === 'year'
                        ? t('overview.insights.personal.commitsSubYear', {
                            year: String(timeWindow.currentYear),
                          })
                        : t('overview.insights.personal.commitsSub52w')}
                    </div>
                  </div>

                  <div className="pt-3 sm:pt-0 lg:px-4">
                    <div className="type-meta text-[var(--text-tertiary)]">
                      {t('overview.insights.personal.streakLabel')}
                    </div>
                    <div className="type-metric mt-1 text-[var(--text-primary)]">
                      {t('overview.insights.personal.streakValue', {
                        days: formatInsightsNumber(data.currentStreakDays),
                      })}
                    </div>
                    <div className="type-meta-mono mt-1 text-[var(--text-secondary)]">
                      {t('overview.insights.personal.streakSub', {
                        longest: formatInsightsNumber(data.longestStreakDays),
                        today: formatInsightsNumber(data.todayCommits),
                      })}
                    </div>
                  </div>

                  <div className="pt-3 sm:pt-0 lg:px-4">
                    <div className="type-meta text-[var(--text-tertiary)]">
                      {t('overview.insights.personal.recent30dLabel')}
                    </div>
                    <div className="type-metric mt-1 text-[var(--text-primary)]">
                      +{formatInsightsNumber(data.recent30dAdded)} / −
                      {formatInsightsNumber(data.recent30dDeleted)}
                    </div>
                    {net30d && (
                      <div className="mt-1.5">
                        <CapsuleBadge
                          variant={
                            net30d.isNetSlimming
                              ? 'success'
                              : net30d.kind === 'growth'
                                ? 'warning'
                                : 'subtle'
                          }
                        >
                          {net30d.isNetSlimming
                            ? t('overview.insights.personal.netSlimBadge')
                            : net30d.kind === 'growth'
                              ? t('overview.insights.personal.netGrowthBadge', {
                                  count: net30d.absFormatted,
                                })
                              : t('overview.insights.personal.netFlatBadge')}
                        </CapsuleBadge>
                      </div>
                    )}
                  </div>

                  <div className="pt-3 sm:pt-0 lg:pl-4">
                    <div className="type-meta text-[var(--text-tertiary)]">
                      {t('overview.insights.personal.slocLabel')}
                    </div>
                    <div className="type-metric mt-1 text-[var(--text-primary)]">
                      {formatCompactSloc(data.totalSloc)}
                    </div>
                    <div className="type-meta-mono mt-1 text-[var(--text-secondary)]">
                      {t('overview.insights.personal.slocSub', {
                        sloc: formatInsightsNumber(data.totalSloc),
                        files: formatInsightsNumber(data.totalFiles),
                      })}
                    </div>
                  </div>
                </div>
              </Panel>

              {/* 卡片 2：ACTIVITY · ALL REPOSITORIES（全仓热力图 + 内联当日明细 + 24h 节律） */}
              <Panel
                eyebrow="ACTIVITY · ALL REPOSITORIES"
                title={t('overview.insights.activity.title')}
                action={
                  <span className="type-meta-mono text-[var(--text-tertiary)]">
                    {t('overview.insights.activity.subtitle', {
                      commits: formatInsightsNumber(data.totalCommits),
                      repos: formatInsightsNumber(data.repoCount),
                    })}
                  </span>
                }
              >
                <ActivityHeatmap
                  days={data.days}
                  palette={palette}
                  onPaletteChange={handlePaletteChange}
                  selectedDate={selectedDate}
                  onSelectDate={(day) => void handleSelectDay(day)}
                  totalDays={timeWindow.heatmapTotalDays}
                  referenceEndDate={timeWindow.referenceEndDate}
                  hoverHintText={t('overview.insights.activity.hoverHint')}
                />

                {selectedDate !== null && (
                  <>
                    <CardDivider className="my-4" />
                    <div className="space-y-3" data-day-commits-panel={selectedDate}>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="type-compact-medium text-[var(--text-primary)]">
                            {t('overview.insights.dayCommits.title', {
                              date: selectedDate,
                            })}
                          </span>
                          {!dayCommitsLoading && !dayCommitsError && (
                            <CapsuleBadge variant="subtle" mono>
                              {t('overview.insights.dayCommits.countBadge', {
                                count: formatInsightsNumber(dayCommits.length),
                              })}
                            </CapsuleBadge>
                          )}
                        </div>

                        <Tooltip content={t('insights.heatmap.clearDay')} side="top">
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            className="h-7 w-7"
                            aria-label={t('insights.heatmap.clearDay')}
                            onClick={clearSelectedDay}
                          >
                            <X className="h-3.5 w-3.5" strokeWidth={1.75} />
                          </Button>
                        </Tooltip>
                      </div>

                      {dayCommitsLoading ? (
                        <div className="type-compact py-2 text-[var(--text-tertiary)]">
                          {t('overview.insights.dayCommits.loading')}
                        </div>
                      ) : dayCommitsError ? (
                        <div className="type-compact py-2 text-[var(--danger)]">
                          {t('overview.insights.dayCommits.error', {
                            error: dayCommitsError,
                          })}
                        </div>
                      ) : dayCommits.length === 0 ? (
                        <div className="type-compact py-2 text-[var(--text-tertiary)]">
                          {t('overview.insights.dayCommits.empty')}
                        </div>
                      ) : (
                        <ul className="divide-y divide-[var(--border-subtle)]">
                          {dayCommits.map((item) => {
                            const matched = repoNameByPath.get(
                              normalizeRepoPathKey(item.repoPath),
                            )
                            const repoLabel =
                              matched?.name ?? extractRepoBaseName(item.repoPath)
                            return (
                              <li
                                key={`${item.repoPath}-${item.hash}`}
                                className="flex min-h-9 flex-wrap items-center justify-between gap-2 py-2"
                              >
                                <div className="flex min-w-0 flex-1 items-center gap-2">
                                  <CapsuleBadge variant="subtle" className="shrink-0">
                                    {repoLabel}
                                  </CapsuleBadge>
                                  <span className="type-meta-mono shrink-0 text-[var(--text-tertiary)]">
                                    {item.shortHash}
                                  </span>
                                  <span className="type-compact truncate text-[var(--text-primary)]">
                                    {item.subject}
                                  </span>
                                </div>

                                <div className="flex shrink-0 items-center gap-3">
                                  <span className="type-meta-mono text-[var(--text-secondary)]">
                                    <span className="text-[var(--success)]">
                                      +{formatInsightsNumber(item.additions)}
                                    </span>{' '}
                                    /{' '}
                                    <span className="text-[var(--danger)]">
                                      −{formatInsightsNumber(item.deletions)}
                                    </span>
                                  </span>
                                  <span className="type-meta-mono w-11 text-right text-[var(--text-tertiary)]">
                                    {item.timeHm}
                                  </span>
                                </div>
                              </li>
                            )
                          })}
                        </ul>
                      )}
                    </div>
                  </>
                )}

                <CardDivider className="my-4" />
                <CodingRhythmChart hourlyCounts={data.hourlyCounts} />
              </Panel>

              {/* 卡片 3：CODEBASE ACROSS REPOS */}
              <Panel
                eyebrow="CODEBASE ACROSS REPOS"
                title={t('overview.insights.repos.title')}
                description={t('overview.insights.repos.subtitle')}
                action={
                  <span className="type-meta-mono text-[var(--text-tertiary)]">
                    {t('overview.insights.repos.summary', {
                      count: formatInsightsNumber(repoRows.length),
                    })}
                  </span>
                }
              >
                {repoRows.length === 0 ? (
                  <p className="type-compact py-2 text-[var(--text-tertiary)]">
                    {t('overview.insights.repos.empty')}
                  </p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[680px] border-collapse text-left">
                      <thead>
                        <tr className="type-meta border-b border-[var(--border-subtle)] font-medium text-[var(--text-tertiary)]">
                          <th className="py-2 pr-3">
                            {t('overview.insights.repos.colRepo')}
                          </th>
                          <th className="px-3 py-2">
                            {t('overview.insights.repos.colLanguage')}
                          </th>
                          <th className="px-3 py-2 text-right">
                            {t('overview.insights.repos.colSloc')}
                          </th>
                          <th className="px-3 py-2 text-right">
                            {t('overview.insights.repos.colFiles')}
                          </th>
                          <th className="px-3 py-2 text-right">
                            {t('overview.insights.repos.colRecent30d')}
                          </th>
                          <th className="py-2 pl-3 text-right">
                            {t('overview.insights.repos.colShare')}
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--border-subtle)]">
                        {repoRows.map((row) => {
                          const canOpen = Boolean(row.repoId && onOpenRepoInsights)
                          const netSign =
                            row.recent30dNet > 0
                              ? `+${formatInsightsNumber(row.recent30dNet)}`
                              : row.recent30dNet < 0
                                ? `−${formatInsightsNumber(Math.abs(row.recent30dNet))}`
                                : '0'
                          const langLabel =
                            row.primaryLanguageName ??
                            t('overview.insights.repos.unknownLanguage')

                          return (
                            <tr
                              key={row.repoPath}
                              data-repo-insights-row={row.repoPath}
                              onClick={
                                canOpen && row.repoId
                                  ? () => onOpenRepoInsights?.(row.repoId!)
                                  : undefined
                              }
                              className={cn(
                                'h-10 transition-[background-color] duration-150 motion-reduce:transition-none',
                                canOpen &&
                                  'cursor-pointer hover:bg-[var(--surface-hover)]',
                              )}
                            >
                              <td className="py-2 pr-3">
                                {canOpen && row.repoId ? (
                                  <button
                                    type="button"
                                    onClick={(event) => {
                                      event.stopPropagation()
                                      onOpenRepoInsights?.(row.repoId!)
                                    }}
                                    className="focus-ring inline-flex max-w-[260px] items-center gap-1.5 rounded-[var(--radius-2xs)] text-left text-[var(--text-primary)] hover:underline cursor-pointer"
                                  >
                                    <span className="type-compact-medium truncate">
                                      {row.repoName}
                                    </span>
                                    <ArrowRight
                                      aria-hidden="true"
                                      className="h-3 w-3 shrink-0 text-[var(--text-quaternary)]"
                                      strokeWidth={1.75}
                                    />
                                  </button>
                                ) : (
                                  <span className="type-compact-medium text-[var(--text-primary)]">
                                    {row.repoName}
                                  </span>
                                )}
                              </td>
                              <td className="px-3 py-2">
                                <span className="inline-flex items-center gap-2 text-[var(--text-secondary)]">
                                  <span
                                    aria-hidden="true"
                                    className="h-2.5 w-2.5 shrink-0 rounded-[var(--radius-pill)]"
                                    style={{ backgroundColor: row.languageColorVar }}
                                  />
                                  <span className="type-compact truncate">
                                    {langLabel}
                                  </span>
                                  {row.secondaryLanguageName && (
                                    <span className="type-meta text-[var(--text-quaternary)]">
                                      · {row.secondaryLanguageName}
                                    </span>
                                  )}
                                </span>
                              </td>
                              <td className="type-compact-medium px-3 py-2 text-right font-mono tabular-nums text-[var(--text-primary)]">
                                {formatInsightsNumber(row.sloc)}
                              </td>
                              <td className="type-meta-mono px-3 py-2 text-right text-[var(--text-secondary)]">
                                {formatInsightsNumber(row.totalFiles)}
                              </td>
                              <td
                                className={cn(
                                  'type-meta-mono px-3 py-2 text-right',
                                  row.recent30dNet < 0
                                    ? 'text-[var(--success)]'
                                    : row.recent30dNet > 0
                                      ? 'text-[var(--text-secondary)]'
                                      : 'text-[var(--text-tertiary)]',
                                )}
                              >
                                {netSign}
                              </td>
                              <td className="py-2 pl-3 text-right">
                                <div className="inline-flex items-center justify-end gap-2">
                                  <div className="h-1.5 w-16 overflow-hidden rounded-[var(--radius-pill)] bg-[var(--surface-raised)]">
                                    <div
                                      className="h-full rounded-[var(--radius-pill)]"
                                      style={{
                                        width: `${Math.min(100, Math.max(row.sharePct > 0 ? 4 : 0, row.sharePct)).toFixed(1)}%`,
                                        backgroundColor: row.languageColorVar,
                                      }}
                                    />
                                  </div>
                                  <span className="type-meta-mono w-12 text-right text-[var(--text-primary)]">
                                    {row.sharePct.toFixed(1)}%
                                  </span>
                                </div>
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </Panel>
            </>
          ) : null}
        </div>
      </OverlayScrollArea>

      {/* 作者邮箱识别与合并浮动弹层 */}
      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {authorPopoverOpen && popoverPos && (
              <motion.div
                ref={authorPanelRef}
                role="dialog"
                aria-modal="false"
                aria-label={t('overview.insights.authorPopoverTitle')}
                initial={
                  reducedMotion ? { opacity: 1 } : { opacity: 0, y: -4, scale: 0.985 }
                }
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={
                  reducedMotion ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.985 }
                }
                transition={
                  reducedMotion
                    ? motionTransitions.reduced
                    : motionTransitions.springSnappy
                }
                style={{
                  position: 'fixed',
                  top: `${popoverPos.top}px`,
                  left: `${popoverPos.left}px`,
                  width: `${popoverPos.width}px`,
                  maxWidth: `${popoverPos.maxWidth}px`,
                  maxHeight: `${popoverPos.maxHeight}px`,
                  transformOrigin: popoverPos.transformOrigin,
                }}
                className="z-[80] flex flex-col overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)] p-3 shadow-[var(--shadow-elevated)]"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="type-compact-medium text-[var(--text-primary)]">
                    {t('overview.insights.authorPopoverTitle')}
                  </span>
                  {authorFilter.mode === 'custom' && (
                    <button
                      type="button"
                      onClick={() =>
                        onAuthorFilterChange(resetAuthorEmailFilterPref(authorFilter))
                      }
                      className="focus-ring type-meta inline-flex items-center gap-1 rounded-[var(--radius-xs)] px-1.5 py-0.5 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      <RotateCcw className="h-3 w-3" strokeWidth={1.75} />
                      <span>{t('overview.insights.authorResetDefault')}</span>
                    </button>
                  )}
                </div>

                <p className="type-meta mt-1 text-[var(--text-tertiary)]">
                  {t('overview.insights.authorPopoverHint')}
                </p>

                <label className="has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-[var(--focus-ring)] mt-3 flex cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] px-2.5 py-2">
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <input
                      type="checkbox"
                      checked={authorFilter.includeAllAuthors}
                      onChange={(event) =>
                        onAuthorFilterChange(
                          setIncludeAllAuthorsPref(
                            authorFilter,
                            event.target.checked,
                          ),
                        )
                      }
                      className="sr-only"
                    />
                    <span
                      aria-hidden="true"
                      className={cn(
                        'inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[var(--radius-2xs)] border',
                        authorFilter.includeAllAuthors
                          ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]'
                          : 'border-[var(--border)] bg-[var(--surface)] text-transparent',
                      )}
                    >
                      <Check className="h-3 w-3" strokeWidth={2.25} />
                    </span>
                    <span className="type-compact-medium truncate text-[var(--text-primary)]">
                      {t('overview.insights.authorIncludeAllLabel')}
                    </span>
                  </span>
                </label>

                <div className="my-2.5 border-t border-[var(--border-subtle)]" />

                <div className="type-meta mb-1.5 font-medium text-[var(--text-tertiary)]">
                  {t('overview.insights.authorEmailListLabel')}
                </div>

                {detectedEmails.length === 0 ? (
                  <p className="type-compact py-3 text-center text-[var(--text-tertiary)]">
                    {t('overview.insights.authorNoEmails')}
                  </p>
                ) : (
                  <ul
                    className={cn(
                      'max-h-[200px] space-y-1 overflow-y-auto p-0.5',
                      authorFilter.includeAllAuthors && 'opacity-65',
                    )}
                  >
                    {detectedEmails.map((entry) => {
                      const checked = effectiveSelectedEmailSet.has(
                        normalizeEmailKey(entry.email),
                      )
                      return (
                        <li key={entry.email}>
                          <label className="has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-[var(--focus-ring)] flex cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2 py-1.5 transition-[background-color] duration-150 hover:bg-[var(--surface-hover)]">
                            <span className="inline-flex min-w-0 flex-1 items-center gap-2">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() =>
                                  onAuthorFilterChange(
                                    toggleAuthorEmailPref(
                                      detectedEmails,
                                      authorFilter,
                                      entry.email,
                                    ),
                                  )
                                }
                                className="sr-only"
                              />
                              <span
                                aria-hidden="true"
                                className={cn(
                                  'inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[var(--radius-2xs)] border',
                                  checked
                                    ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]'
                                    : 'border-[var(--border)] bg-[var(--surface)] text-transparent',
                                )}
                              >
                                <Check className="h-3 w-3" strokeWidth={2.25} />
                              </span>
                              <span className="type-meta-mono truncate text-[var(--text-primary)]">
                                {entry.email}
                              </span>
                              {entry.isConfigured && (
                                <CapsuleBadge variant="subtle" className="shrink-0">
                                  {t('overview.insights.authorConfiguredBadge')}
                                </CapsuleBadge>
                              )}
                            </span>
                            <span className="type-meta-mono shrink-0 text-[var(--text-tertiary)]">
                              {t('overview.insights.authorCommitsCount', {
                                count: formatInsightsNumber(entry.commits),
                              })}
                            </span>
                          </label>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </motion.div>
            )}
          </AnimatePresence>,
          document.body,
        )}
    </div>
  )
}
