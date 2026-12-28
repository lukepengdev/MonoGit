import { beforeEach, describe, expect, it } from 'vitest'
import type { OverviewAuthorEmailStat, RepoOverviewStatRow, RepoRecord } from '@/lib/tauri'
import {
  DEFAULT_AUTHOR_EMAIL_FILTER_PREF,
  OVERVIEW_AUTHOR_FILTER_STORAGE_KEY,
  OVERVIEW_TIME_RANGE_STORAGE_KEY,
  buildOverviewRepoRows,
  computeCalendarYearDayCount,
  computeCodingRhythmSummary,
  evaluateNetDelta,
  formatCompactSloc,
  parseAuthorEmailFilterPref,
  parseOverviewTimeRange,
  readInitialAuthorEmailFilterPref,
  readInitialOverviewTimeRange,
  resetAuthorEmailFilterPref,
  resolveEffectiveSelectedEmails,
  resolveOverviewTimeWindowParams,
  resolveRequestAuthorEmails,
  setIncludeAllAuthorsPref,
  toggleAuthorEmailPref,
  writeAuthorEmailFilterPref,
  writeOverviewTimeRange,
} from '../overview-insights-helpers'

function makeRepo(id: string, name: string, path: string): RepoRecord {
  return {
    id,
    name,
    path,
    headLabel: 'main',
    groupId: null,
    sortOrder: 0,
    pinnedAt: null,
    lastOpenedAt: 1,
    createdAt: 1,
  }
}

describe('overview-insights-helpers', () => {
  beforeEach(() => {
    const store = new Map<string, string>()
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value)
        },
        removeItem: (key: string) => {
          store.delete(key)
        },
      },
    })
  })

  it('persists and parses time range preference safely', () => {
    expect(parseOverviewTimeRange(null)).toBe('52w')
    expect(parseOverviewTimeRange('year')).toBe('year')
    expect(parseOverviewTimeRange('invalid')).toBe('52w')
    expect(readInitialOverviewTimeRange()).toBe('52w')

    writeOverviewTimeRange('year')
    expect(localStorage.getItem(OVERVIEW_TIME_RANGE_STORAGE_KEY)).toBe('year')
    expect(readInitialOverviewTimeRange()).toBe('year')
  })

  it('resolves time window params for 52w and current year', () => {
    const sampleDate = new Date(2026, 2, 15, 14, 30) // 2026-03-15
    expect(computeCalendarYearDayCount(sampleDate)).toBe(31 + 28 + 15)

    const p52 = resolveOverviewTimeWindowParams('52w', sampleDate)
    expect(p52).toEqual({
      days: 365,
      year: null,
      heatmapTotalDays: 365,
      referenceEndDate: '2026-03-15',
      currentYear: 2026,
    })

    const pYear = resolveOverviewTimeWindowParams('year', sampleDate)
    expect(pYear).toEqual({
      days: null,
      year: 2026,
      heatmapTotalDays: 74,
      referenceEndDate: '2026-03-15',
      currentYear: 2026,
    })
  })

  it('initializes and toggles author email filters with case-insensitive deduplication', () => {
    const detected: OverviewAuthorEmailStat[] = [
      { email: 'Dev@Example.com', commits: 120, isConfigured: true },
      { email: 'work@company.com', commits: 45, isConfigured: true },
      { email: 'teammate@company.com', commits: 80, isConfigured: false },
    ]

    expect(parseAuthorEmailFilterPref('not-json')).toEqual(DEFAULT_AUTHOR_EMAIL_FILTER_PREF)
    expect(readInitialAuthorEmailFilterPref()).toEqual(DEFAULT_AUTHOR_EMAIL_FILTER_PREF)

    // auto mode picks configured emails for display, sends null to IPC
    expect(resolveEffectiveSelectedEmails(detected, DEFAULT_AUTHOR_EMAIL_FILTER_PREF)).toEqual([
      'dev@example.com',
      'work@company.com',
    ])
    expect(resolveRequestAuthorEmails(DEFAULT_AUTHOR_EMAIL_FILTER_PREF)).toBeNull()

    // toggle off one configured email -> switches to custom mode
    const afterUncheck = toggleAuthorEmailPref(
      detected,
      DEFAULT_AUTHOR_EMAIL_FILTER_PREF,
      'work@company.com',
    )
    expect(afterUncheck).toEqual({
      mode: 'custom',
      emails: ['dev@example.com'],
      includeAllAuthors: false,
    })
    expect(resolveRequestAuthorEmails(afterUncheck)).toEqual(['dev@example.com'])

    // includeAllAuthors preserves custom checked emails
    const withAll = setIncludeAllAuthorsPref(afterUncheck, true)
    expect(withAll.includeAllAuthors).toBe(true)
    expect(withAll.emails).toEqual(['dev@example.com'])

    writeAuthorEmailFilterPref(withAll)
    expect(localStorage.getItem(OVERVIEW_AUTHOR_FILTER_STORAGE_KEY)).toBeTruthy()
    expect(readInitialAuthorEmailFilterPref()).toEqual(withAll)

    // reset back to auto preserves includeAllAuthors while resetting email selection
    const reset = resetAuthorEmailFilterPref(withAll)
    expect(reset).toEqual({
      mode: 'auto',
      emails: [],
      includeAllAuthors: true,
    })
    expect(resolveRequestAuthorEmails(reset)).toBeNull()
  })

  it('computes 24h peak coding window and percentage accurately', () => {
    const counts = Array.from({ length: 24 }, () => 0)
    counts[9] = 5
    counts[20] = 20
    counts[21] = 35
    counts[22] = 15
    // total = 75, peak 20..23 = 70 -> 93%
    const summary = computeCodingRhythmSummary(counts, 3)
    expect(summary.totalCommits).toBe(75)
    expect(summary.maxHourCount).toBe(35)
    expect(summary.peakStartHour).toBe(20)
    expect(summary.peakEndHour).toBe(23)
    expect(summary.peakWindowCommits).toBe(70)
    expect(summary.peakWindowPct).toBe(93)
    expect([...summary.peakHours]).toEqual([20, 21, 22])

    const empty = computeCodingRhythmSummary([])
    expect(empty.totalCommits).toBe(0)
    expect(empty.peakStartHour).toBeNull()
    expect(empty.peakHours.size).toBe(0)
  })

  it('detects net slimming when deleted exceeds added and formats compact SLOC', () => {
    expect(evaluateNetDelta(1200, 1850)).toEqual({
      net: -650,
      absFormatted: '650',
      isNetSlimming: true,
      kind: 'slimming',
    })
    expect(evaluateNetDelta(1850, 1200)).toEqual({
      net: 650,
      absFormatted: '650',
      isNetSlimming: false,
      kind: 'growth',
    })
    expect(evaluateNetDelta(500, 500)).toEqual({
      net: 0,
      absFormatted: '0',
      isNetSlimming: false,
      kind: 'flat',
    })

    expect(formatCompactSloc(842)).toBe('842')
    expect(formatCompactSloc(42810)).toBe('42.8k')
    expect(formatCompactSloc(152300)).toBe('152k')
    expect(formatCompactSloc(1250000)).toBe('1.25M')
  })

  it('joins repo metadata and maps top 5 primary languages to chart vars', () => {
    const registered: RepoRecord[] = [
      makeRepo('r1', 'MonoGit', '/Users/dev/MonoGit'),
      makeRepo('r2', 'CoreRust', '/Users/dev/CoreRust'),
      makeRepo('r3', 'GoSvc', '/Users/dev/GoSvc'),
      makeRepo('r4', 'PyML', '/Users/dev/PyML'),
      makeRepo('r5', 'SwiftApp', '/Users/dev/SwiftApp'),
      makeRepo('r6', 'KtAndroid', '/Users/dev/KtAndroid'),
    ]

    const stats: RepoOverviewStatRow[] = [
      {
        repoPath: '/Users/dev/KtAndroid/',
        primaryLanguageKey: 'kotlin',
        primaryLanguageName: 'Kotlin',
        secondaryLanguageName: null,
        sloc: 100,
        totalFiles: 5,
        recent30dAdded: 20,
        recent30dDeleted: 5,
        recent30dNet: 15,
        error: null,
      },
      {
        repoPath: '/Users/dev/MonoGit',
        primaryLanguageKey: 'typescript',
        primaryLanguageName: 'TypeScript',
        secondaryLanguageName: 'Rust',
        sloc: 600,
        totalFiles: 50,
        recent30dAdded: 300,
        recent30dDeleted: 400,
        recent30dNet: -100,
        error: null,
      },
      {
        repoPath: '/Users/dev/CoreRust',
        primaryLanguageKey: 'rust',
        primaryLanguageName: 'Rust',
        secondaryLanguageName: null,
        sloc: 500,
        totalFiles: 25,
        recent30dAdded: 50,
        recent30dDeleted: 10,
        recent30dNet: 40,
        error: null,
      },
      {
        repoPath: '/Users/dev/GoSvc',
        primaryLanguageKey: 'go',
        primaryLanguageName: 'Go',
        secondaryLanguageName: null,
        sloc: 400,
        totalFiles: 20,
        recent30dAdded: 10,
        recent30dDeleted: 10,
        recent30dNet: 0,
        error: null,
      },
      {
        repoPath: '/Users/dev/PyML',
        primaryLanguageKey: 'python',
        primaryLanguageName: 'Python',
        secondaryLanguageName: null,
        sloc: 300,
        totalFiles: 15,
        recent30dAdded: 0,
        recent30dDeleted: 0,
        recent30dNet: 0,
        error: null,
      },
      {
        repoPath: '/Users/dev/SwiftApp',
        primaryLanguageKey: 'swift',
        primaryLanguageName: 'Swift',
        secondaryLanguageName: null,
        sloc: 200,
        totalFiles: 10,
        recent30dAdded: 30,
        recent30dDeleted: 10,
        recent30dNet: 20,
        error: null,
      },
    ]

    const rows = buildOverviewRepoRows(stats, registered)
    expect(rows.map((r) => r.repoId)).toEqual(['r1', 'r2', 'r3', 'r4', 'r5', 'r6'])
    expect(rows.map((r) => r.languageColorVar)).toEqual([
      'var(--chart-1)',
      'var(--chart-2)',
      'var(--chart-3)',
      'var(--chart-4)',
      'var(--chart-5)',
      'var(--chart-other)',
    ])
    expect(Math.round(rows.reduce((sum, r) => sum + r.sharePct, 0))).toBe(100)
  })
})
