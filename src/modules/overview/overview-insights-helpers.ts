import type {
  OverviewAuthorEmailStat,
  RepoOverviewStatRow,
  RepoRecord,
} from '@/lib/tauri'
import {
  computeCodingRhythmSummary,
  formatInsightsNumber,
  languageColorVar,
  type CodingRhythmSummary,
} from '@/modules/workspace/insights-helpers'

export type OverviewSubview = 'repos' | 'insights'
export type OverviewInsightsTimeRange = '52w' | 'year'

export const OVERVIEW_AUTHOR_FILTER_STORAGE_KEY =
  'monogit.overview.insights.authorFilter'
export const OVERVIEW_TIME_RANGE_STORAGE_KEY =
  'monogit.overview.insights.timeRange'

export interface AuthorEmailFilterPref {
  mode: 'auto' | 'custom'
  emails: string[]
  includeAllAuthors: boolean
}

export const DEFAULT_AUTHOR_EMAIL_FILTER_PREF: AuthorEmailFilterPref = {
  mode: 'auto',
  emails: [],
  includeAllAuthors: false,
}

export { computeCodingRhythmSummary, type CodingRhythmSummary }

export function normalizeEmailKey(email: string): string {
  return email.trim().toLowerCase()
}

function dedupeNormalizedEmails(emails: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of emails) {
    const trimmed = raw.trim()
    const key = normalizeEmailKey(trimmed)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(key)
  }
  return out
}

export function parseOverviewTimeRange(
  raw: string | null | undefined,
): OverviewInsightsTimeRange {
  return raw === 'year' ? 'year' : '52w'
}

export function readInitialOverviewTimeRange(): OverviewInsightsTimeRange {
  try {
    if (typeof localStorage === 'undefined') return '52w'
    return parseOverviewTimeRange(localStorage.getItem(OVERVIEW_TIME_RANGE_STORAGE_KEY))
  } catch {
    return '52w'
  }
}

export function writeOverviewTimeRange(range: OverviewInsightsTimeRange): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(OVERVIEW_TIME_RANGE_STORAGE_KEY, range)
    }
  } catch {
    // 忽略隐私模式或配额异常
  }
}

export function parseAuthorEmailFilterPref(
  raw: string | null | undefined,
): AuthorEmailFilterPref {
  if (!raw) return DEFAULT_AUTHOR_EMAIL_FILTER_PREF
  try {
    const parsed = JSON.parse(raw) as Partial<AuthorEmailFilterPref> | null
    if (!parsed || typeof parsed !== 'object') {
      return DEFAULT_AUTHOR_EMAIL_FILTER_PREF
    }
    const mode = parsed.mode === 'custom' ? 'custom' : 'auto'
    const emails = Array.isArray(parsed.emails)
      ? dedupeNormalizedEmails(
          parsed.emails.filter((item): item is string => typeof item === 'string'),
        )
      : []
    const includeAllAuthors = Boolean(parsed.includeAllAuthors)
    return { mode, emails, includeAllAuthors }
  } catch {
    return DEFAULT_AUTHOR_EMAIL_FILTER_PREF
  }
}

export function readInitialAuthorEmailFilterPref(): AuthorEmailFilterPref {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_AUTHOR_EMAIL_FILTER_PREF
    return parseAuthorEmailFilterPref(
      localStorage.getItem(OVERVIEW_AUTHOR_FILTER_STORAGE_KEY),
    )
  } catch {
    return DEFAULT_AUTHOR_EMAIL_FILTER_PREF
  }
}

export function writeAuthorEmailFilterPref(pref: AuthorEmailFilterPref): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(OVERVIEW_AUTHOR_FILTER_STORAGE_KEY, JSON.stringify(pref))
    }
  } catch {
    // 忽略隐私模式或配额异常
  }
}

/**
 * 解析当前生效的勾选邮箱列表（小写归一化）：
 * - auto 模式：选中所有已在本机 git config 中配置过 user.email 的邮箱；
 * - custom 模式：保留用户显式勾选的邮箱集合。
 */
export function resolveEffectiveSelectedEmails(
  detectedEmails: readonly OverviewAuthorEmailStat[],
  pref: AuthorEmailFilterPref,
): string[] {
  if (pref.mode === 'custom') {
    return dedupeNormalizedEmails(pref.emails)
  }
  return dedupeNormalizedEmails(
    detectedEmails.filter((item) => item.isConfigured).map((item) => item.email),
  )
}

/** 传给 Rust IPC 的 `authorEmails` 参数：auto 模式传 null 由后端匹配本机配置。 */
export function resolveRequestAuthorEmails(
  pref: AuthorEmailFilterPref,
): string[] | null {
  if (pref.mode !== 'custom') return null
  return dedupeNormalizedEmails(pref.emails)
}

export function toggleAuthorEmailPref(
  detectedEmails: readonly OverviewAuthorEmailStat[],
  currentPref: AuthorEmailFilterPref,
  targetEmail: string,
): AuthorEmailFilterPref {
  const targetKey = normalizeEmailKey(targetEmail)
  if (!targetKey) return currentPref
  const current = resolveEffectiveSelectedEmails(detectedEmails, currentPref)
  const exists = current.includes(targetKey)
  const nextEmails = exists
    ? current.filter((item) => item !== targetKey)
    : [...current, targetKey]
  return {
    mode: 'custom',
    emails: nextEmails,
    includeAllAuthors: currentPref.includeAllAuthors,
  }
}

export function setIncludeAllAuthorsPref(
  currentPref: AuthorEmailFilterPref,
  includeAllAuthors: boolean,
): AuthorEmailFilterPref {
  return {
    ...currentPref,
    includeAllAuthors,
  }
}

export function resetAuthorEmailFilterPref(
  currentPref: AuthorEmailFilterPref,
): AuthorEmailFilterPref {
  return {
    mode: 'auto',
    emails: [],
    includeAllAuthors: currentPref.includeAllAuthors,
  }
}

export function formatLocalYmd(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** 计算自当年 1 月 1 日至指定日期的自然日天数（含当日）。 */
export function computeCalendarYearDayCount(now: Date = new Date()): number {
  const startUtc = Date.UTC(now.getFullYear(), 0, 1)
  const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  return Math.max(1, Math.round((todayUtc - startUtc) / (24 * 60 * 60 * 1000)) + 1)
}

export interface OverviewTimeWindowParams {
  days: number | null
  year: number | null
  heatmapTotalDays: number
  referenceEndDate: string
  currentYear: number
}

export function resolveOverviewTimeWindowParams(
  range: OverviewInsightsTimeRange,
  now: Date = new Date(),
): OverviewTimeWindowParams {
  const currentYear = now.getFullYear()
  const referenceEndDate = formatLocalYmd(now)
  if (range === 'year') {
    return {
      days: null,
      year: currentYear,
      heatmapTotalDays: Math.max(7, computeCalendarYearDayCount(now)),
      referenceEndDate,
      currentYear,
    }
  }
  return {
    days: 365,
    year: null,
    heatmapTotalDays: 365,
    referenceEndDate,
    currentYear,
  }
}

export interface NetDeltaEvaluation {
  net: number
  absFormatted: string
  isNetSlimming: boolean
  kind: 'growth' | 'slimming' | 'flat'
}

/** 判定近 30 天增删是否为“净瘦身”（deleted > added）。 */
export function evaluateNetDelta(added: number, deleted: number): NetDeltaEvaluation {
  const safeAdded = Number.isFinite(added) ? Math.max(0, Math.trunc(added)) : 0
  const safeDeleted = Number.isFinite(deleted) ? Math.max(0, Math.trunc(deleted)) : 0
  const net = safeAdded - safeDeleted
  const absFormatted = formatInsightsNumber(Math.abs(net))
  if (safeDeleted > safeAdded) {
    return {
      net,
      absFormatted,
      isNetSlimming: true,
      kind: 'slimming',
    }
  }
  if (net > 0) {
    return {
      net,
      absFormatted,
      isNetSlimming: false,
      kind: 'growth',
    }
  }
  return {
    net: 0,
    absFormatted: '0',
    isNetSlimming: false,
    kind: 'flat',
  }
}

/** 紧凑体量数字格式化（如 842 -> "842", 42810 -> "42.8k", 1250000 -> "1.25M"）。 */
export function formatCompactSloc(value: number): string {
  const safe = Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0
  if (safe < 1000) {
    return formatInsightsNumber(safe)
  }
  if (safe < 1_000_000) {
    const k = safe / 1000
    const formatted = k >= 100 ? Math.round(k).toString() : k.toFixed(1).replace(/\.0$/, '')
    return `${formatted}k`
  }
  const m = safe / 1_000_000
  const formatted = m >= 10 ? m.toFixed(1).replace(/\.0$/, '') : m.toFixed(2).replace(/0$/, '').replace(/\.$/, '')
  return `${formatted}M`
}

export function normalizeRepoPathKey(path: string): string {
  const trimmed = path.trim()
  if (trimmed === '/' || trimmed === '\\') return trimmed
  return trimmed.replace(/[\\/]+$/, '')
}

export function extractRepoBaseName(path: string): string {
  const normalized = normalizeRepoPathKey(path)
  if (!normalized) return ''
  const parts = normalized.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? normalized
}

export interface OverviewRepoDisplayRow extends RepoOverviewStatRow {
  repoId: string | null
  repoName: string
  languageColorVar: string
  sharePct: number
}

/** 构建全仓代码体量表行：关联 RepoRecord ID 与名称、按主语言总体量分配 --chart-1..5 / --chart-other，并按 SLOC 降序排列。 */
export function buildOverviewRepoRows(
  statsRepos: readonly RepoOverviewStatRow[],
  registeredRepos: readonly RepoRecord[],
): OverviewRepoDisplayRow[] {
  const repoByPath = new Map<string, RepoRecord>()
  for (const repo of registeredRepos) {
    repoByPath.set(normalizeRepoPathKey(repo.path), repo)
  }

  const languageSlocTotals = new Map<string, number>()
  let totalSloc = 0
  for (const row of statsRepos) {
    const safeSloc = Math.max(0, row.sloc)
    totalSloc += safeSloc
    if (row.primaryLanguageKey) {
      languageSlocTotals.set(
        row.primaryLanguageKey,
        (languageSlocTotals.get(row.primaryLanguageKey) ?? 0) + safeSloc,
      )
    }
  }

  const sortedLangKeys = [...languageSlocTotals.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([key]) => key)
  const langRankByKey = new Map<string, number>()
  sortedLangKeys.forEach((key, idx) => {
    langRankByKey.set(key, idx)
  })

  return [...statsRepos]
    .map((row) => {
      const matchedRepo = repoByPath.get(normalizeRepoPathKey(row.repoPath))
      const langRank = row.primaryLanguageKey
        ? (langRankByKey.get(row.primaryLanguageKey) ?? -1)
        : -1
      const colorVar =
        langRank >= 0 ? languageColorVar(langRank) : 'var(--text-quaternary)'
      const sharePct = totalSloc > 0 ? (Math.max(0, row.sloc) / totalSloc) * 100 : 0

      return {
        ...row,
        repoId: matchedRepo?.id ?? null,
        repoName: matchedRepo?.name ?? extractRepoBaseName(row.repoPath),
        languageColorVar: colorVar,
        sharePct,
      }
    })
    .sort(
      (a, b) =>
        b.sloc - a.sloc ||
        b.totalFiles - a.totalFiles ||
        a.repoName.localeCompare(b.repoName),
    )
}
