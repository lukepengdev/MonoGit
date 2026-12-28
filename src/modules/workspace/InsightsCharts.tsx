import { useMemo, useState, type ReactNode } from 'react'
import { useReducedMotion } from 'framer-motion'
import { useI18n } from '@/lib/i18n'
import type {
  ActivityHeatmapDay,
  RepoGrowthWeekPoint,
} from '@/lib/tauri'
import { cn } from '@/lib/utils'
import {
  buildHeatmapGrid,
  computeCodingRhythmSummary,
  formatInsightsNumber,
  heatmapFillVar,
  type HeatmapLevel,
  type HeatmapPalette,
} from './insights-helpers'

const HEATMAP_LEVELS: readonly HeatmapLevel[] = [0, 1, 2, 3, 4]
const RHYTHM_HOUR_TICKS = [0, 6, 12, 18, 23] as const

function padHour2(hour: number): string {
  return String(hour).padStart(2, '0')
}

export interface ActivityHeatmapProps {
  days: readonly ActivityHeatmapDay[]
  palette: HeatmapPalette
  onPaletteChange?: (palette: HeatmapPalette) => void
  selectedDate?: string | null
  onSelectDate?: (day: ActivityHeatmapDay) => void
  compact?: boolean
  totalDays?: number
  referenceEndDate?: string
  hoverHintText?: string
  showPaletteToggle?: boolean
  showLegend?: boolean
  headerMeta?: ReactNode
  className?: string
}

/**
 * 原生 SVG 53×7 提交热力图组件：
 * - 零重型图表库依赖，使用 tokens.css 例外 #8 登记的 --heatmap-mono-0..4 与 --heatmap-emerald-0..4；
 * - 支持悬停/聚焦实时数据读数、点击或键盘确认某天回调，并完整响应系统减弱动态偏好。
 */
export function ActivityHeatmap({
  days,
  palette,
  onPaletteChange,
  selectedDate = null,
  onSelectDate,
  compact = false,
  totalDays,
  referenceEndDate,
  hoverHintText,
  showPaletteToggle = true,
  showLegend = true,
  headerMeta,
  className,
}: ActivityHeatmapProps) {
  const { locale, t } = useI18n()
  const reducedMotion = useReducedMotion()
  const [hoveredDate, setHoveredDate] = useState<string | null>(null)

  const grid = useMemo(
    () =>
      buildHeatmapGrid(days, {
        totalDays,
        referenceEndDate,
        locale,
      }),
    [days, locale, referenceEndDate, totalDays],
  )

  const cellMap = useMemo(() => {
    const map = new Map<string, ActivityHeatmapDay>()
    for (const cell of grid.cells) {
      map.set(cell.date, cell.day)
    }
    return map
  }, [grid.cells])

  const cellSize = compact ? 10 : 11
  const gap = compact ? 3 : 3.5
  const step = cellSize + gap
  const leftPad = compact ? 0 : 28
  const topPad = compact ? 4 : 20
  const svgWidth = leftPad + grid.cols * step + 4
  const svgHeight = topPad + 7 * step + 4

  const weekdayLabels = useMemo(
    () => [
      { row: 0, text: t('insights.heatmap.weekdayMon') },
      { row: 2, text: t('insights.heatmap.weekdayWed') },
      { row: 4, text: t('insights.heatmap.weekdayFri') },
    ],
    [t],
  )

  const hoveredDay = hoveredDate ? (cellMap.get(hoveredDate) ?? null) : null
  const readoutText = hoveredDay
    ? hoveredDay.commits > 0
      ? t('insights.heatmap.dayReadout', {
          date: hoveredDay.date,
          commits: formatInsightsNumber(hoveredDay.commits),
          additions: formatInsightsNumber(hoveredDay.additions),
          deletions: formatInsightsNumber(hoveredDay.deletions),
        })
      : t('insights.heatmap.dayEmptyReadout', { date: hoveredDay.date })
    : (hoverHintText ?? t('insights.heatmap.hoverHint'))

  const minInteractiveWidth = Math.round(svgWidth * 0.72)
  const maxInteractiveWidth = Math.round(svgWidth * 1.75)

  return (
    <div className={cn('min-w-0 space-y-2.5', className)}>
      {(showPaletteToggle || showLegend || headerMeta) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">{headerMeta}</div>

          <div className="flex flex-wrap items-center gap-3">
            {showLegend && (
              <div
                aria-hidden="true"
                className="flex items-center gap-1.5 text-[var(--text-tertiary)]"
              >
                <span className="type-meta">{t('insights.heatmap.legendLess')}</span>
                <span className="flex items-center gap-1">
                  {HEATMAP_LEVELS.map((level) => (
                    <span
                      key={level}
                      className={cn(
                        'inline-block h-2.5 w-2.5 rounded-[2px]',
                        level === 0 && 'border border-[var(--border-subtle)]',
                      )}
                      style={{ backgroundColor: heatmapFillVar(palette, level) }}
                    />
                  ))}
                </span>
                <span className="type-meta">{t('insights.heatmap.legendMore')}</span>
              </div>
            )}

            {showPaletteToggle && onPaletteChange && (
              <div
                role="group"
                aria-label={t('insights.paletteAria')}
                className="inline-flex h-8 items-center gap-0.5 rounded-[var(--radius-pill)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-[3px]"
              >
                {(['mono', 'emerald'] as const).map((option) => {
                  const active = palette === option
                  const label =
                    option === 'mono'
                      ? t('insights.palette.mono')
                      : t('insights.palette.emerald')
                  return (
                    <button
                      key={option}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onPaletteChange(option)}
                      className={cn(
                        'focus-ring inline-flex h-6 items-center rounded-[var(--radius-pill)] border px-2.5 cursor-pointer',
                        reducedMotion
                          ? 'transition-none'
                          : 'transition-[color,background-color,border-color] duration-150',
                        active
                          ? 'type-meta font-medium border-[var(--border)] bg-[var(--surface)] text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                          : 'type-meta border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                      )}
                    >
                      {label}
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      )}

      <div className="overflow-x-auto pb-1">
        <div
          data-heatmap-canvas="true"
          style={
            compact
              ? undefined
              : {
                  minWidth: `${minInteractiveWidth}px`,
                  maxWidth: `${maxInteractiveWidth}px`,
                }
          }
        >
          <svg
            viewBox={`0 0 ${svgWidth} ${svgHeight}`}
            className="block h-auto w-full select-none"
            role="img"
            aria-label={t('insights.heatmap.ariaLabel')}
          >
            {!compact &&
              weekdayLabels.map((item) => (
                <text
                  key={item.row}
                  x={0}
                  y={topPad + item.row * step + cellSize - 1}
                  fontSize={12}
                  fill="var(--text-tertiary)"
                  fontFamily="var(--font-sans)"
                >
                  {item.text}
                </text>
              ))}

            {!compact &&
              grid.monthTicks.map((tick) => (
                <text
                  key={`${tick.col}-${tick.label}`}
                  x={leftPad + tick.col * step}
                  y={13}
                  fontSize={12}
                  fill="var(--text-tertiary)"
                  fontFamily="var(--font-mono)"
                >
                  {tick.label}
                </text>
              ))}

            {grid.cells.map((cell) => {
              const x = leftPad + cell.col * step
              const y = topPad + cell.row * step
              const isSelected = selectedDate === cell.date
              const isHovered = hoveredDate === cell.date
              const isInteractive = Boolean(onSelectDate && cell.day.commits > 0 && !compact)

              const stroke = isSelected
                ? 'var(--info)'
                : isHovered
                  ? 'var(--text-primary)'
                  : cell.level === 0
                    ? 'var(--border-subtle)'
                    : 'transparent'

              const strokeWidth = isSelected ? 1.75 : isHovered ? 1.5 : cell.level === 0 ? 0.65 : 0

              const cellLabel =
                cell.day.commits > 0
                  ? t('insights.heatmap.dayReadout', {
                      date: cell.date,
                      commits: formatInsightsNumber(cell.day.commits),
                      additions: formatInsightsNumber(cell.day.additions),
                      deletions: formatInsightsNumber(cell.day.deletions),
                    })
                  : t('insights.heatmap.dayEmptyReadout', { date: cell.date })

              return (
                <rect
                  key={cell.date}
                  data-date={cell.date}
                  data-level={cell.level}
                  x={x}
                  y={y}
                  width={cellSize}
                  height={cellSize}
                  rx={2.5}
                  fill={heatmapFillVar(palette, cell.level)}
                  stroke={stroke}
                  strokeWidth={strokeWidth}
                  role={isInteractive ? 'button' : undefined}
                  tabIndex={isInteractive ? 0 : undefined}
                  aria-label={isInteractive ? cellLabel : undefined}
                  aria-pressed={isInteractive ? isSelected : undefined}
                  onMouseEnter={() => setHoveredDate(cell.date)}
                  onMouseLeave={() =>
                    setHoveredDate((prev) => (prev === cell.date ? null : prev))
                  }
                  onFocus={() => setHoveredDate(cell.date)}
                  onBlur={() =>
                    setHoveredDate((prev) => (prev === cell.date ? null : prev))
                  }
                  onClick={
                    isInteractive ? () => onSelectDate?.(cell.day) : undefined
                  }
                  onKeyDown={
                    isInteractive
                      ? (event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault()
                            onSelectDate?.(cell.day)
                          }
                        }
                      : undefined
                  }
                  className={cn(
                    'outline-none focus-visible:stroke-[var(--focus-ring)] focus-visible:stroke-[2]',
                    isInteractive ? 'cursor-pointer' : 'cursor-default',
                    !reducedMotion && 'transition-[stroke,opacity] duration-150',
                  )}
                />
              )
            })}
          </svg>
        </div>
      </div>

      {!compact && (
        <div
          aria-live="polite"
          className="type-meta-mono truncate text-[var(--text-tertiary)]"
        >
          {readoutText}
        </div>
      )}
    </div>
  )
}

export interface CodingRhythmChartProps {
  hourlyCounts: readonly number[]
  windowSize?: number
  className?: string
}

/**
 * 原生 SVG 24 小时编码节律柱状图：
 * - 连续峰值时段使用 --chart-1 高亮，其余活跃时段使用 --text-quaternary；
 * - 支持柱条悬停/聚焦实时读数与减弱动态模式，无重型第三方图表依赖。
 */
export function CodingRhythmChart({
  hourlyCounts,
  windowSize = 3,
  className,
}: CodingRhythmChartProps) {
  const { t } = useI18n()
  const reducedMotion = useReducedMotion()
  const [hoveredHour, setHoveredHour] = useState<number | null>(null)

  const summary = useMemo(
    () => computeCodingRhythmSummary(hourlyCounts, windowSize),
    [hourlyCounts, windowSize],
  )

  const colStep = 24
  const barWidth = 14
  const sidePad = 6
  const topPad = 6
  const plotHeight = 64
  const axisLabelY = topPad + plotHeight + 16
  const svgWidth = sidePad * 2 + 23 * colStep + barWidth
  const svgHeight = axisLabelY + 4

  const hoveredCount = hoveredHour !== null ? (summary.hourly[hoveredHour] ?? 0) : null
  const readoutText =
    hoveredHour !== null && hoveredCount !== null
      ? t('overview.insights.rhythm.hourReadout', {
          hour: padHour2(hoveredHour),
          nextHour: padHour2(hoveredHour + 1),
          commits: formatInsightsNumber(hoveredCount),
        })
      : summary.peakStartHour !== null && summary.peakEndHour !== null
        ? t('overview.insights.rhythm.peakSummary', {
            start: padHour2(summary.peakStartHour),
            end: padHour2(summary.peakEndHour),
            pct: String(summary.peakWindowPct),
          })
        : t('overview.insights.rhythm.noCommits')

  return (
    <div className={cn('min-w-0 space-y-2', className)}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="type-meta font-medium text-[var(--text-secondary)]">
          {t('overview.insights.rhythm.title')}
        </span>
        <span
          aria-live="polite"
          className="type-meta-mono text-[var(--text-tertiary)]"
        >
          {readoutText}
        </span>
      </div>

      <div className="overflow-x-auto pb-0.5">
        <svg
          viewBox={`0 0 ${svgWidth} ${svgHeight}`}
          className="block h-24 w-full min-w-[440px] select-none"
          role="img"
          aria-label={t('overview.insights.rhythm.ariaLabel')}
        >
          {summary.hourly.map((count, hour) => {
            const x = sidePad + hour * colStep
            const activeRatio =
              summary.maxHourCount > 0 && count > 0
                ? count / summary.maxHourCount
                : 0
            const barHeight =
              count > 0
                ? Math.max(5, Math.round(activeRatio * plotHeight))
                : 2
            const y = topPad + plotHeight - barHeight
            const isPeak = count > 0 && summary.peakHours.has(hour)
            const isHovered = hoveredHour === hour
            const fill =
              count <= 0
                ? 'var(--border-subtle)'
                : isPeak
                  ? 'var(--chart-1)'
                  : 'var(--text-quaternary)'
            const ariaLabel = t('overview.insights.rhythm.hourReadout', {
              hour: padHour2(hour),
              nextHour: padHour2(hour + 1),
              commits: formatInsightsNumber(count),
            })

            return (
              <rect
                key={hour}
                data-hour={hour}
                data-peak={isPeak ? 'true' : 'false'}
                x={x}
                y={y}
                width={barWidth}
                height={barHeight}
                rx={4}
                fill={fill}
                fillOpacity={
                  hoveredHour !== null && !isHovered && count > 0 ? 0.48 : 1
                }
                stroke={isHovered ? 'var(--text-primary)' : 'transparent'}
                strokeWidth={isHovered ? 1.25 : 0}
                tabIndex={0}
                role="graphics-symbol"
                aria-label={ariaLabel}
                onMouseEnter={() => setHoveredHour(hour)}
                onMouseLeave={() =>
                  setHoveredHour((prev) => (prev === hour ? null : prev))
                }
                onFocus={() => setHoveredHour(hour)}
                onBlur={() =>
                  setHoveredHour((prev) => (prev === hour ? null : prev))
                }
                className={cn(
                  'cursor-default outline-none focus-visible:stroke-[var(--focus-ring)] focus-visible:stroke-[1.75]',
                  !reducedMotion && 'transition-[opacity,stroke] duration-150',
                )}
              />
            )
          })}

          {RHYTHM_HOUR_TICKS.map((hour) => {
            const x = sidePad + hour * colStep + barWidth / 2
            return (
              <text
                key={hour}
                x={x}
                y={axisLabelY}
                textAnchor="middle"
                fontSize={12}
                fill="var(--text-tertiary)"
                fontFamily="var(--font-mono)"
              >
                {padHour2(hour)}
              </text>
            )
          })}
        </svg>
      </div>
    </div>
  )
}

function formatAxisSloc(value: number, span: number): string {
  const safe = Math.max(0, value)
  if (safe < 1000) {
    return String(Math.round(safe))
  }
  const k = safe / 1000
  if (span < 5000) {
    return `${k.toFixed(1).replace(/\.0$/, '')}k`
  }
  return `${Math.round(k)}k`
}

function formatPointDeltaSloc(delta: number): string {
  const abs = Math.abs(delta)
  if (abs === 0) return '0'
  const sign = delta > 0 ? '+' : '−'
  if (abs < 1000) {
    return `${sign}${formatInsightsNumber(abs)}`
  }
  return `${sign}${(abs / 1000).toFixed(1).replace(/\.0$/, '')}k`
}

export interface LocGrowthChartProps {
  weeks: readonly RepoGrowthWeekPoint[]
  className?: string
}

/**
 * 原生 SVG 12 周净代码规模趋势折线图：
 * - --chart-1 折线 + --chart-1-soft 渐变面积填充 + 虚线 --border-subtle 参考网格；
 * - 突出显示净增峰值周节点，支持悬停/聚焦节点实时读数与减弱动态响应；
 * - 不足 2 周历史时展示克制空态。
 */
export function LocGrowthChart({ weeks, className }: LocGrowthChartProps) {
  const { t } = useI18n()
  const reducedMotion = useReducedMotion()
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null)

  const chartModel = useMemo(() => {
    if (weeks.length < 2) return null

    const w = 560
    const h = 186
    const padL = 48
    const padR = 16
    const padT = 16
    const padB = 30
    const plotW = w - padL - padR
    const plotH = h - padT - padB

    const slocs = weeks.map((item) => Math.max(0, item.estimatedSloc))
    const rawMin = Math.min(...slocs)
    const rawMax = Math.max(...slocs)
    const rawSpan = rawMax - rawMin

    const minY =
      rawSpan === 0
        ? Math.max(0, rawMin - Math.max(50, Math.round(rawMin * 0.1)))
        : Math.max(0, Math.floor(rawMin - rawSpan * 0.15))
    const maxY =
      rawSpan === 0
        ? rawMax + Math.max(50, Math.round(rawMax * 0.1))
        : Math.ceil(rawMax + rawSpan * 0.15)
    const spanY = Math.max(1, maxY - minY)

    const points = weeks.map((item, idx) => {
      const x = padL + (idx / (weeks.length - 1)) * plotW
      const ratio = (Math.max(0, item.estimatedSloc) - minY) / spanY
      const y = padT + (1 - ratio) * plotH
      return { ...item, idx, x, y }
    })

    let peakIdx: number | null = null
    let peakDelta = 0
    points.forEach((pt, idx) => {
      if (pt.delta > peakDelta) {
        peakDelta = pt.delta
        peakIdx = idx
      }
    })

    const linePath = points
      .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`)
      .join(' ')
    const baselineY = (padT + plotH).toFixed(1)
    const areaPath = `${linePath} L ${points[points.length - 1].x.toFixed(1)} ${baselineY} L ${points[0].x.toFixed(1)} ${baselineY} Z`

    const yTicks = [0.15, 0.5, 0.85].map((pct) => {
      const value = minY + spanY * pct
      const y = padT + (1 - pct) * plotH
      return {
        value,
        y,
        label: formatAxisSloc(value, spanY),
      }
    })

    return {
      w,
      h,
      padL,
      padR,
      points,
      peakIdx,
      linePath,
      areaPath,
      yTicks,
      spanY,
    }
  }, [weeks])

  if (!chartModel) {
    return (
      <div
        className={cn(
          'flex min-h-[186px] flex-col items-center justify-center rounded-[var(--radius-sm)] border border-dashed border-[var(--border-subtle)] px-4 py-6 text-center',
          className,
        )}
      >
        <p className="type-compact-medium text-[var(--text-secondary)]">
          {t('insights.growth.emptyTitle')}
        </p>
        <p className="type-meta mt-1 text-[var(--text-tertiary)]">
          {t('insights.growth.emptyDesc')}
        </p>
      </div>
    )
  }

  const hoveredPoint =
    hoveredIdx !== null ? (chartModel.points[hoveredIdx] ?? null) : null
  const readoutText = hoveredPoint
    ? t('insights.growth.pointReadout', {
        week: hoveredPoint.weekLabel,
        date: hoveredPoint.weekEndDate,
        sloc: formatInsightsNumber(hoveredPoint.estimatedSloc),
        delta: formatPointDeltaSloc(hoveredPoint.delta),
        commits: formatInsightsNumber(hoveredPoint.commits),
      })
    : t('insights.growth.hoverHint')

  return (
    <div className={cn('min-w-0 space-y-2', className)}>
      <div className="overflow-x-auto pb-0.5">
        <svg
          viewBox={`0 0 ${chartModel.w} ${chartModel.h}`}
          className="block h-auto w-full min-w-[420px] select-none"
          role="img"
          aria-label={t('insights.growth.ariaLabel')}
        >
          {chartModel.yTicks.map((tick, idx) => (
            <g key={idx}>
              <line
                x1={chartModel.padL}
                y1={tick.y}
                x2={chartModel.w - chartModel.padR}
                y2={tick.y}
                stroke="var(--border-subtle)"
                strokeDasharray="3 3"
              />
              <text
                x={chartModel.padL - 8}
                y={tick.y + 4}
                textAnchor="end"
                fontSize={12}
                fill="var(--text-tertiary)"
                fontFamily="var(--font-mono)"
              >
                {tick.label}
              </text>
            </g>
          ))}

          <path d={chartModel.areaPath} fill="var(--chart-1-soft)" />
          <path
            d={chartModel.linePath}
            fill="none"
            stroke="var(--chart-1)"
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
          />

          {chartModel.points.map((pt) => {
            const showTick =
              pt.idx % 2 === 0 || pt.idx === chartModel.points.length - 1
            const isPeak = chartModel.peakIdx === pt.idx
            const isHovered = hoveredIdx === pt.idx
            const pointLabel = t('insights.growth.pointReadout', {
              week: pt.weekLabel,
              date: pt.weekEndDate,
              sloc: formatInsightsNumber(pt.estimatedSloc),
              delta: formatPointDeltaSloc(pt.delta),
              commits: formatInsightsNumber(pt.commits),
            })

            return (
              <g key={pt.weekLabel}>
                {showTick && (
                  <text
                    x={pt.x}
                    y={chartModel.h - 6}
                    textAnchor="middle"
                    fontSize={12}
                    fill="var(--text-tertiary)"
                    fontFamily="var(--font-mono)"
                  >
                    {pt.weekLabel}
                  </text>
                )}
                <circle
                  data-week={pt.weekLabel}
                  data-peak={isPeak ? 'true' : 'false'}
                  cx={pt.x}
                  cy={pt.y}
                  r={isHovered ? 5.2 : isPeak ? 4.5 : 3.2}
                  fill={isPeak ? 'var(--warning)' : 'var(--surface)'}
                  stroke={isPeak ? 'var(--warning)' : 'var(--chart-1)'}
                  strokeWidth={isHovered ? 2.5 : 2}
                  tabIndex={0}
                  role="graphics-symbol"
                  aria-label={pointLabel}
                  onMouseEnter={() => setHoveredIdx(pt.idx)}
                  onMouseLeave={() =>
                    setHoveredIdx((prev) => (prev === pt.idx ? null : prev))
                  }
                  onFocus={() => setHoveredIdx(pt.idx)}
                  onBlur={() =>
                    setHoveredIdx((prev) => (prev === pt.idx ? null : prev))
                  }
                  className={cn(
                    'cursor-pointer outline-none focus-visible:stroke-[var(--focus-ring)] focus-visible:stroke-[2.5]',
                    !reducedMotion && 'transition-[r,stroke-width] duration-150',
                  )}
                />
              </g>
            )
          })}
        </svg>
      </div>

      <div
        aria-live="polite"
        className="type-meta-mono truncate text-[var(--text-tertiary)]"
      >
        {readoutText}
      </div>
    </div>
  )
}
