import { tForLocale } from '@/lib/i18n/locales'
import type { Locale } from '@/lib/i18n/types'
import type {
  ActivityHeatmapDay,
  RepoActivityHeatmap,
  RepoCodeStats,
  RepoLanguageStat,
  RepoLargestFileStat,
} from '@/lib/tauri'

export type InsightsScope = 'code' | 'config'
export type HeatmapPalette = 'mono' | 'emerald'
export type HeatmapLevel = 0 | 1 | 2 | 3 | 4

export const HEATMAP_PALETTE_STORAGE_KEY = 'monogit.insights.heatmapPalette'
export const INSIGHTS_SCOPE_STORAGE_KEY = 'monogit.insights.scope'
export const LARGE_FILE_LINE_THRESHOLD = 2000
export const DEFAULT_HEATMAP_DAYS = 365

const CHART_PALETTE_VARS = [
  'var(--chart-1)',
  'var(--chart-2)',
  'var(--chart-3)',
  'var(--chart-4)',
  'var(--chart-5)',
] as const

const EN_SHORT_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const

export function parseHeatmapPalette(raw: string | null | undefined): HeatmapPalette {
  return raw === 'emerald' ? 'emerald' : 'mono'
}

export function readInitialHeatmapPalette(): HeatmapPalette {
  try {
    if (typeof localStorage === 'undefined') return 'mono'
    return parseHeatmapPalette(localStorage.getItem(HEATMAP_PALETTE_STORAGE_KEY))
  } catch {
    return 'mono'
  }
}

export function writeHeatmapPalette(palette: HeatmapPalette): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(HEATMAP_PALETTE_STORAGE_KEY, palette)
    }
  } catch {
    // 忽略隐私模式或存储配额异常
  }
}

export function parseInsightsScope(raw: string | null | undefined): InsightsScope {
  return raw === 'config' ? 'config' : 'code'
}

export function readInitialInsightsScope(): InsightsScope {
  try {
    if (typeof localStorage === 'undefined') return 'code'
    return parseInsightsScope(localStorage.getItem(INSIGHTS_SCOPE_STORAGE_KEY))
  } catch {
    return 'code'
  }
}

export function writeInsightsScope(scope: InsightsScope): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(INSIGHTS_SCOPE_STORAGE_KEY, scope)
    }
  } catch {
    // 忽略隐私模式或存储配额异常
  }
}

/** 前 5 大语言依次映射至 Mono 2.0 图表色板 --chart-1..5，第 6 项起统一归入 --chart-other。 */
export function languageColorVar(index: number): string {
  if (index >= 0 && index < CHART_PALETTE_VARS.length) {
    return CHART_PALETTE_VARS[index]
  }
  return 'var(--chart-other)'
}

export function filterLanguagesByScope(
  languages: readonly RepoLanguageStat[],
  scope: InsightsScope,
): RepoLanguageStat[] {
  const filtered =
    scope === 'code'
      ? languages.filter((item) => item.category === 'code')
      : [...languages]
  return filtered.sort(
    (a, b) =>
      b.sloc - a.sloc ||
      b.totalLines - a.totalLines ||
      b.files - a.files ||
      a.name.localeCompare(b.name),
  )
}

export function filterFilesByScope(
  files: readonly RepoLargestFileStat[],
  scope: InsightsScope,
): RepoLargestFileStat[] {
  const filtered =
    scope === 'code'
      ? files.filter((item) => item.category === 'code')
      : [...files]
  return filtered.sort(
    (a, b) =>
      b.totalLines - a.totalLines ||
      b.sloc - a.sloc ||
      a.path.localeCompare(b.path),
  )
}

export interface LanguageBreakdownItem extends RepoLanguageStat {
  colorVar: string
  sharePct: number
}

export interface LanguageBreakdownSummary {
  items: LanguageBreakdownItem[]
  totalFiles: number
  totalSloc: number
  totalComments: number
  totalBlanks: number
  totalLines: number
  nonCodeLines: number
}

export function buildLanguageBreakdown(
  languages: readonly RepoLanguageStat[],
  scope: InsightsScope,
): LanguageBreakdownSummary {
  const sorted = filterLanguagesByScope(languages, scope)
  let totalFiles = 0
  let totalSloc = 0
  let totalComments = 0
  let totalBlanks = 0
  let totalLines = 0

  for (const lang of sorted) {
    totalFiles += lang.files
    totalSloc += lang.sloc
    totalComments += lang.comments
    totalBlanks += lang.blanks
    totalLines += lang.totalLines
  }

  const useSlocBasis = totalSloc > 0
  const denominator = useSlocBasis ? totalSloc : totalLines

  const items: LanguageBreakdownItem[] = sorted.map((lang, index) => {
    const numerator = useSlocBasis ? lang.sloc : lang.totalLines
    const sharePct = denominator > 0 ? (numerator / denominator) * 100 : 0
    return {
      ...lang,
      colorVar: languageColorVar(index),
      sharePct,
    }
  })

  return {
    items,
    totalFiles,
    totalSloc,
    totalComments,
    totalBlanks,
    totalLines,
    nonCodeLines: totalComments + totalBlanks,
  }
}

export function buildLanguageColorMap(
  items: readonly LanguageBreakdownItem[],
): Record<string, string> {
  const map: Record<string, string> = {}
  for (const item of items) {
    map[item.key] = item.colorVar
  }
  return map
}

export interface OversizedFileRow extends RepoLargestFileStat {
  colorVar: string
  sharePct: number
  isLargeWarning: boolean
}

export function buildOversizedFileRows(
  files: readonly RepoLargestFileStat[],
  scope: InsightsScope,
  totalScopeSloc: number,
  totalScopeLines: number,
  languageColorMap: Readonly<Record<string, string>>,
  limit = 20,
): OversizedFileRow[] {
  const sorted = filterFilesByScope(files, scope).slice(0, limit)
  const useSlocBasis = totalScopeSloc > 0
  const denominator = useSlocBasis ? totalScopeSloc : totalScopeLines

  return sorted.map((file) => {
    const numerator = useSlocBasis ? file.sloc : file.totalLines
    const rawPct = denominator > 0 ? (numerator / denominator) * 100 : 0
    return {
      ...file,
      colorVar: languageColorMap[file.languageKey] ?? 'var(--chart-other)',
      sharePct: Math.max(0, Math.min(100, rawPct)),
      isLargeWarning: file.totalLines > LARGE_FILE_LINE_THRESHOLD,
    }
  })
}

export function parseYmdUtc(ymd: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim())
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(Date.UTC(year, month - 1, day))
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null
  }
  return date
}

export function formatYmdUtc(date: Date): string {
  const year = date.getUTCFullYear()
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  const day = String(date.getUTCDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function addDaysUtc(date: Date, deltaDays: number): Date {
  const copy = new Date(date.getTime())
  copy.setUTCDate(copy.getUTCDate() + deltaDays)
  return copy
}

export function formatMonthLabel(monthZeroIndexed: number, locale: Locale): string {
  const safe = ((monthZeroIndexed % 12) + 12) % 12
  if (locale === 'zh-CN') {
    return `${safe + 1}月`
  }
  return EN_SHORT_MONTHS[safe]
}

/**
 * 为 5 档提交热力图计算阈值 `[t1, t2, t3]`：
 * - `count <= 0` -> 0 级；
 * - `1..t1` -> 1 级；`t1+1..t2` -> 2 级；`t2+1..t3` -> 3 级；`> t3` -> 4 级。
 * 采用正值分位点 + 严格递增夹紧，避免单日合并爆发导致其余活跃日全部压扁为 1 级。
 */
export function computeHeatmapThresholds(
  counts: readonly number[],
): [number, number, number] {
  const positives = counts.filter((c) => c > 0).sort((a, b) => a - b)
  if (positives.length === 0) return [1, 2, 3]
  const max = positives[positives.length - 1]
  if (max <= 4) return [1, 2, 3]

  const pick = (ratio: number) =>
    positives[Math.min(positives.length - 1, Math.floor((positives.length - 1) * ratio))]

  const t3 = Math.min(max - 1, Math.max(3, pick(0.85)))
  const t2 = Math.min(t3 - 1, Math.max(2, pick(0.6)))
  const t1 = Math.min(t2 - 1, Math.max(1, pick(0.3)))
  return [Math.max(1, t1), Math.max(2, t2), Math.max(3, t3)]
}

export function quantizeHeatmapLevel(
  count: number,
  thresholds: readonly [number, number, number],
): HeatmapLevel {
  if (count <= 0) return 0
  if (count <= thresholds[0]) return 1
  if (count <= thresholds[1]) return 2
  if (count <= thresholds[2]) return 3
  return 4
}

export function heatmapFillVar(palette: HeatmapPalette, level: HeatmapLevel): string {
  return `var(--heatmap-${palette}-${level})`
}

export interface HeatmapCell {
  date: string
  day: ActivityHeatmapDay
  col: number
  row: number
  level: HeatmapLevel
}

export interface HeatmapMonthTick {
  col: number
  label: string
}

export interface HeatmapGridData {
  cells: HeatmapCell[]
  cols: number
  monthTicks: HeatmapMonthTick[]
  thresholds: [number, number, number]
}

export interface BuildHeatmapGridOptions {
  totalDays?: number
  referenceEndDate?: string
  locale?: Locale
}

/** 将后端返回的日提交数据对齐为周一为行 0 的 53×7 周网格。 */
export function buildHeatmapGrid(
  days: readonly ActivityHeatmapDay[],
  options: BuildHeatmapGridOptions = {},
): HeatmapGridData {
  const totalDays = Math.max(7, options.totalDays ?? DEFAULT_HEATMAP_DAYS)
  const locale = options.locale ?? 'zh-CN'

  const byDate = new Map<string, ActivityHeatmapDay>()
  let minParsed: Date | null = null
  let maxParsed: Date | null = null

  for (const entry of days) {
    const parsed = parseYmdUtc(entry.date)
    if (!parsed) continue
    const prev = byDate.get(entry.date)
    if (prev) {
      byDate.set(entry.date, {
        date: entry.date,
        commits: prev.commits + entry.commits,
        additions: prev.additions + entry.additions,
        deletions: prev.deletions + entry.deletions,
      })
    } else {
      byDate.set(entry.date, entry)
    }
    if (!minParsed || parsed.getTime() < minParsed.getTime()) {
      minParsed = parsed
    }
    if (!maxParsed || parsed.getTime() > maxParsed.getTime()) {
      maxParsed = parsed
    }
  }

  const refParsed = options.referenceEndDate
    ? parseYmdUtc(options.referenceEndDate)
    : null
  const todayUtc = (() => {
    const now = new Date()
    return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()))
  })()

  const anchorEndDate = refParsed ?? todayUtc
  const endDate =
    maxParsed && maxParsed.getTime() > anchorEndDate.getTime()
      ? maxParsed
      : anchorEndDate

  const defaultStartDate = addDaysUtc(endDate, -(totalDays - 1))
  const startDate =
    minParsed && minParsed.getTime() < defaultStartDate.getTime()
      ? minParsed
      : defaultStartDate

  const spanDays =
    Math.round((endDate.getTime() - startDate.getTime()) / (24 * 60 * 60 * 1000)) + 1

  const sequence: Array<{ ymd: string; utcDate: Date; day: ActivityHeatmapDay }> = []
  for (let i = 0; i < spanDays; i += 1) {
    const utcDate = addDaysUtc(startDate, i)
    const ymd = formatYmdUtc(utcDate)
    const found = byDate.get(ymd)
    sequence.push({
      ymd,
      utcDate,
      day: found ?? { date: ymd, commits: 0, additions: 0, deletions: 0 },
    })
  }

  const thresholds = computeHeatmapThresholds(sequence.map((item) => item.day.commits))
  const firstOffset = (sequence[0].utcDate.getUTCDay() + 6) % 7
  const totalSlots = firstOffset + sequence.length
  const cols = Math.ceil(totalSlots / 7)

  const cells: HeatmapCell[] = sequence.map((item, idx) => {
    const slot = firstOffset + idx
    const col = Math.floor(slot / 7)
    const row = slot % 7
    return {
      date: item.ymd,
      day: item.day,
      col,
      row,
      level: quantizeHeatmapLevel(item.day.commits, thresholds),
    }
  })

  const monthTicks: HeatmapMonthTick[] = []
  let lastMonth = -1
  let lastCol = -99
  for (let col = 0; col < cols; col += 1) {
    const firstIdxInCol = col * 7 - firstOffset
    const sampleIdx = Math.max(0, firstIdxInCol)
    if (sampleIdx >= sequence.length) continue
    if (firstIdxInCol < 0 && col === 0) {
      const m = sequence[0].utcDate.getUTCMonth()
      lastMonth = m
      lastCol = col
      monthTicks.push({ col, label: formatMonthLabel(m, locale) })
      continue
    }
    const m = sequence[firstIdxInCol]?.utcDate.getUTCMonth()
    if (m !== undefined && m !== lastMonth) {
      lastMonth = m
      if (col - lastCol >= 2) {
        lastCol = col
        monthTicks.push({ col, label: formatMonthLabel(m, locale) })
      }
    }
  }

  return {
    cells,
    cols,
    monthTicks,
    thresholds,
  }
}

export function joinRepoFilePath(repoPath: string, relativePath: string): string {
  const cleanRoot = repoPath.replace(/[/\\]+$/, '')
  const cleanRel = relativePath.replace(/^[/\\]+/, '')
  return cleanRoot ? `${cleanRoot}/${cleanRel}` : cleanRel
}

export function formatInsightsNumber(value: number): string {
  return Number(value).toLocaleString('en-US')
}

export function isInsightsRepoEmpty(
  codeStats: RepoCodeStats | null,
  heatmap: RepoActivityHeatmap | null,
): boolean {
  if (!codeStats || !heatmap) return false
  const hasAnyFiles = codeStats.languages.some(
    (lang) => lang.files > 0 || lang.totalLines > 0,
  )
  const hasAnyCommits = heatmap.totalCommits > 0 || heatmap.activeDays > 0
  return !hasAnyFiles && !hasAnyCommits
}

export interface FormatCodeInsightsSummaryOptions {
  repoName: string
  branchLabel: string | null
  scope: InsightsScope
  locale: Locale
  codeStats: RepoCodeStats | null
  heatmap: RepoActivityHeatmap | null
}

/** 生成可粘贴到文档、Issue 或 AI 对话的纯文本/Markdown 代码体量摘要。 */
export function formatCodeInsightsSummary({
  repoName,
  branchLabel,
  scope,
  locale,
  codeStats,
  heatmap,
}: FormatCodeInsightsSummaryOptions): string {
  const scopeLabel =
    scope === 'config'
      ? tForLocale(locale, 'insights.scope.includeConfig')
      : tForLocale(locale, 'insights.scope.codeOnly')

  const lines: string[] = [
    tForLocale(locale, 'insights.summaryHeader', { name: repoName || 'Repository' }),
    `- ${tForLocale(locale, 'insights.summaryScope', { scope: scopeLabel })}`,
  ]

  if (branchLabel) {
    lines.push(`- ${tForLocale(locale, 'insights.summaryBranch', { branch: branchLabel })}`)
  }

  const headHash = codeStats?.headShortHash ?? heatmap?.headShortHash ?? null
  if (headHash) {
    lines.push(`- ${tForLocale(locale, 'insights.summaryHead', { hash: headHash })}`)
  }

  if (codeStats) {
    const breakdown = buildLanguageBreakdown(codeStats.languages, scope)
    const colorMap = buildLanguageColorMap(breakdown.items)
    const topFiles = buildOversizedFileRows(
      codeStats.largestFiles,
      scope,
      breakdown.totalSloc,
      breakdown.totalLines,
      colorMap,
      5,
    )
    const net30d = codeStats.recent30dAdded - codeStats.recent30dDeleted
    const netFormatted =
      net30d > 0 ? `+${formatInsightsNumber(net30d)}` : formatInsightsNumber(net30d)

    lines.push(
      `- ${tForLocale(locale, 'insights.summarySloc', {
        sloc: formatInsightsNumber(breakdown.totalSloc),
        total: formatInsightsNumber(breakdown.totalLines),
        comments: formatInsightsNumber(breakdown.totalComments),
        blanks: formatInsightsNumber(breakdown.totalBlanks),
      })}`,
    )
    lines.push(
      `- ${tForLocale(locale, 'insights.summaryFiles', {
        files: formatInsightsNumber(breakdown.totalFiles),
        excluded: formatInsightsNumber(codeStats.excludedCount),
      })}`,
    )
    lines.push(
      `- ${tForLocale(locale, 'insights.summaryRecent30d', {
        added: formatInsightsNumber(codeStats.recent30dAdded),
        deleted: formatInsightsNumber(codeStats.recent30dDeleted),
        net: netFormatted,
      })}`,
    )

    if (heatmap) {
      lines.push(
        `- ${tForLocale(locale, 'insights.summaryHeatmap', {
          commits: formatInsightsNumber(heatmap.totalCommits),
          activeDays: formatInsightsNumber(heatmap.activeDays),
          longest: formatInsightsNumber(heatmap.longestStreakDays),
        })}`,
      )
    }

    if (breakdown.items.length > 0) {
      lines.push('', tForLocale(locale, 'insights.summaryLanguagesHeading'))
      for (const lang of breakdown.items) {
        lines.push(
          `- ${lang.name}: ${formatInsightsNumber(lang.sloc)} SLOC (${lang.sharePct.toFixed(1)}%) · ${formatInsightsNumber(lang.files)} files`,
        )
      }
    }

    if (topFiles.length > 0) {
      lines.push('', tForLocale(locale, 'insights.summaryTopFilesHeading'))
      topFiles.forEach((file, idx) => {
        lines.push(
          `${idx + 1}. \`${file.path}\` — ${formatInsightsNumber(file.totalLines)} lines (SLOC ${formatInsightsNumber(file.sloc)})`,
        )
      })
    }
  } else if (heatmap) {
    lines.push(
      `- ${tForLocale(locale, 'insights.summaryHeatmap', {
        commits: formatInsightsNumber(heatmap.totalCommits),
        activeDays: formatInsightsNumber(heatmap.activeDays),
        longest: formatInsightsNumber(heatmap.longestStreakDays),
      })}`,
    )
  }

  return lines.join('\n')
}

export interface CodingRhythmSummary {
  hourly: number[]
  totalCommits: number
  maxHourCount: number
  peakStartHour: number | null
  peakEndHour: number | null
  peakWindowCommits: number
  peakWindowPct: number
  peakHours: Set<number>
}

/** 计算 24 小时提交分布与连续 N 小时峰值编码时段及占全天比例。 */
export function computeCodingRhythmSummary(
  hourlyCounts: readonly number[],
  windowSize = 3,
): CodingRhythmSummary {
  const safeWindow = Math.max(1, Math.min(24, Math.trunc(windowSize)))
  const hourly = Array.from({ length: 24 }, (_, hour) => {
    const raw = hourlyCounts[hour] ?? 0
    return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 0
  })

  let totalCommits = 0
  let maxHourCount = 0
  for (const count of hourly) {
    totalCommits += count
    if (count > maxHourCount) {
      maxHourCount = count
    }
  }

  if (totalCommits <= 0) {
    return {
      hourly,
      totalCommits: 0,
      maxHourCount: 0,
      peakStartHour: null,
      peakEndHour: null,
      peakWindowCommits: 0,
      peakWindowPct: 0,
      peakHours: new Set<number>(),
    }
  }

  let bestStart = 0
  let bestSum = -1
  let bestPeakBar = -1
  for (let start = 0; start <= 24 - safeWindow; start += 1) {
    let windowSum = 0
    let windowPeakBar = 0
    for (let offset = 0; offset < safeWindow; offset += 1) {
      const count = hourly[start + offset]
      windowSum += count
      if (count > windowPeakBar) {
        windowPeakBar = count
      }
    }
    if (
      windowSum > bestSum ||
      (windowSum === bestSum && windowPeakBar > bestPeakBar)
    ) {
      bestSum = windowSum
      bestPeakBar = windowPeakBar
      bestStart = start
    }
  }

  const peakHours = new Set<number>()
  for (let offset = 0; offset < safeWindow; offset += 1) {
    peakHours.add(bestStart + offset)
  }

  return {
    hourly,
    totalCommits,
    maxHourCount,
    peakStartHour: bestStart,
    peakEndHour: bestStart + safeWindow,
    peakWindowCommits: bestSum,
    peakWindowPct: Math.round((bestSum / totalCommits) * 100),
    peakHours,
  }
}
