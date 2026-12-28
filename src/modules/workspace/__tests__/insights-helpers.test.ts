import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  ActivityHeatmapDay,
  RepoActivityHeatmap,
  RepoCodeStats,
  RepoLanguageStat,
  RepoLargestFileStat,
} from '@/lib/tauri'
import {
  HEATMAP_PALETTE_STORAGE_KEY,
  INSIGHTS_SCOPE_STORAGE_KEY,
  buildHeatmapGrid,
  buildLanguageBreakdown,
  buildLanguageColorMap,
  buildOversizedFileRows,
  computeHeatmapThresholds,
  filterFilesByScope,
  filterLanguagesByScope,
  formatCodeInsightsSummary,
  heatmapFillVar,
  isInsightsRepoEmpty,
  joinRepoFilePath,
  languageColorVar,
  parseHeatmapPalette,
  parseInsightsScope,
  quantizeHeatmapLevel,
  readInitialHeatmapPalette,
  readInitialInsightsScope,
  writeHeatmapPalette,
  writeInsightsScope,
} from '../insights-helpers'

const SAMPLE_LANGUAGES: RepoLanguageStat[] = [
  {
    key: 'ts',
    name: 'TypeScript',
    category: 'code',
    files: 120,
    sloc: 48000,
    comments: 3100,
    blanks: 5200,
    totalLines: 56300,
  },
  {
    key: 'rs',
    name: 'Rust',
    category: 'code',
    files: 40,
    sloc: 24000,
    comments: 1900,
    blanks: 2400,
    totalLines: 28300,
  },
  {
    key: 'css',
    name: 'CSS',
    category: 'code',
    files: 4,
    sloc: 600,
    comments: 40,
    blanks: 60,
    totalLines: 700,
  },
  {
    key: 'md',
    name: 'Markdown',
    category: 'configDocs',
    files: 10,
    sloc: 1200,
    comments: 0,
    blanks: 200,
    totalLines: 1400,
  },
  {
    key: 'json',
    name: 'JSON',
    category: 'configDocs',
    files: 8,
    sloc: 500,
    comments: 0,
    blanks: 0,
    totalLines: 500,
  },
  {
    key: 'toml',
    name: 'TOML',
    category: 'configDocs',
    files: 3,
    sloc: 120,
    comments: 15,
    blanks: 10,
    totalLines: 145,
  },
  {
    key: 'sh',
    name: 'Shell',
    category: 'code',
    files: 2,
    sloc: 80,
    comments: 10,
    blanks: 8,
    totalLines: 98,
  },
]

const SAMPLE_FILES: RepoLargestFileStat[] = [
  {
    path: 'src/App.tsx',
    languageKey: 'ts',
    languageName: 'TypeScript',
    category: 'code',
    sloc: 8200,
    comments: 300,
    blanks: 900,
    totalLines: 9400,
  },
  {
    path: 'docs/ARCHITECTURE.md',
    languageKey: 'md',
    languageName: 'Markdown',
    category: 'configDocs',
    sloc: 1850,
    comments: 0,
    blanks: 350,
    totalLines: 2200,
  },
  {
    path: 'src-tauri/src/git/mod.rs',
    languageKey: 'rs',
    languageName: 'Rust',
    category: 'code',
    sloc: 1500,
    comments: 150,
    blanks: 200,
    totalLines: 1850,
  },
]

describe('insights-helpers scope filtering and palette mapping', () => {
  it('filters code vs configDocs uniformly across languages and largest files', () => {
    const codeLangs = filterLanguagesByScope(SAMPLE_LANGUAGES, 'code')
    expect(codeLangs.map((l) => l.key)).toEqual(['ts', 'rs', 'css', 'sh'])

    const allLangs = filterLanguagesByScope(SAMPLE_LANGUAGES, 'config')
    expect(allLangs.map((l) => l.key)).toEqual([
      'ts',
      'rs',
      'md',
      'css',
      'json',
      'toml',
      'sh',
    ])

    expect(filterFilesByScope(SAMPLE_FILES, 'code').map((f) => f.path)).toEqual([
      'src/App.tsx',
      'src-tauri/src/git/mod.rs',
    ])
    expect(filterFilesByScope(SAMPLE_FILES, 'config').map((f) => f.path)).toEqual([
      'src/App.tsx',
      'docs/ARCHITECTURE.md',
      'src-tauri/src/git/mod.rs',
    ])
  })

  it('maps top 5 languages to --chart-1..5 and 6th+ to --chart-other', () => {
    expect(languageColorVar(0)).toBe('var(--chart-1)')
    expect(languageColorVar(1)).toBe('var(--chart-2)')
    expect(languageColorVar(2)).toBe('var(--chart-3)')
    expect(languageColorVar(3)).toBe('var(--chart-4)')
    expect(languageColorVar(4)).toBe('var(--chart-5)')
    expect(languageColorVar(5)).toBe('var(--chart-other)')
    expect(languageColorVar(9)).toBe('var(--chart-other)')

    const breakdown = buildLanguageBreakdown(SAMPLE_LANGUAGES, 'config')
    expect(breakdown.items.map((i) => i.colorVar)).toEqual([
      'var(--chart-1)',
      'var(--chart-2)',
      'var(--chart-3)',
      'var(--chart-4)',
      'var(--chart-5)',
      'var(--chart-other)',
      'var(--chart-other)',
    ])
    expect(breakdown.totalFiles).toBe(187)
    expect(breakdown.totalSloc).toBe(74500)
    expect(breakdown.nonCodeLines).toBe(12943)

    const colorMap = buildLanguageColorMap(breakdown.items)
    const fileRows = buildOversizedFileRows(
      SAMPLE_FILES,
      'config',
      breakdown.totalSloc,
      breakdown.totalLines,
      colorMap,
    )
    expect(fileRows[0].colorVar).toBe('var(--chart-1)')
    expect(fileRows[0].isLargeWarning).toBe(true)
    expect(fileRows[1].colorVar).toBe('var(--chart-3)')
    expect(fileRows[1].isLargeWarning).toBe(true)
    expect(fileRows[2].isLargeWarning).toBe(false)
  })

  it('handles zero-SLOC comment-only files safely without NaN shares', () => {
    const commentOnly: RepoLanguageStat[] = [
      {
        key: 'txt',
        name: 'Plain Text',
        category: 'configDocs',
        files: 1,
        sloc: 0,
        comments: 0,
        blanks: 5,
        totalLines: 5,
      },
    ]
    const breakdown = buildLanguageBreakdown(commentOnly, 'config')
    expect(breakdown.items[0].sharePct).toBe(100)
  })
})

describe('insights-helpers persistence', () => {
  const prevLocalStorage = globalThis.localStorage

  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: prevLocalStorage,
    })
  })

  it('parses and persists heatmap palette and scope safely', () => {
    const store = new Map<string, string>()
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v)
        },
      },
    })

    expect(parseHeatmapPalette(null)).toBe('mono')
    expect(parseHeatmapPalette('emerald')).toBe('emerald')
    expect(parseHeatmapPalette('unknown')).toBe('mono')
    expect(parseInsightsScope(null)).toBe('code')
    expect(parseInsightsScope('config')).toBe('config')

    expect(readInitialHeatmapPalette()).toBe('mono')
    writeHeatmapPalette('emerald')
    expect(store.get(HEATMAP_PALETTE_STORAGE_KEY)).toBe('emerald')
    expect(readInitialHeatmapPalette()).toBe('emerald')

    expect(readInitialInsightsScope()).toBe('code')
    writeInsightsScope('config')
    expect(store.get(INSIGHTS_SCOPE_STORAGE_KEY)).toBe('config')
    expect(readInitialInsightsScope()).toBe('config')
  })
})

describe('insights-helpers heatmap bucketing and grid layout', () => {
  it('computes monotonic 5-tier thresholds and fills CSS vars', () => {
    expect(computeHeatmapThresholds([])).toEqual([1, 2, 3])
    expect(computeHeatmapThresholds([0, 1, 2, 3])).toEqual([1, 2, 3])

    const skewed = [1, 1, 1, 1, 1, 2, 2, 3, 25]
    const thresholds = computeHeatmapThresholds(skewed)
    expect(thresholds[0]).toBeLessThan(thresholds[1])
    expect(thresholds[1]).toBeLessThan(thresholds[2])
    expect(quantizeHeatmapLevel(0, thresholds)).toBe(0)
    expect(quantizeHeatmapLevel(1, thresholds)).toBe(1)
    expect(quantizeHeatmapLevel(25, thresholds)).toBe(4)

    expect(heatmapFillVar('mono', 0)).toBe('var(--heatmap-mono-0)')
    expect(heatmapFillVar('emerald', 4)).toBe('var(--heatmap-emerald-4)')
  })

  it('builds Monday-aligned 53-week grid deterministically in UTC', () => {
    const sampleDays: ActivityHeatmapDay[] = [
      { date: '2026-12-24', commits: 4, additions: 400, deletions: 120 },
      { date: '2026-12-28', commits: 2, additions: 80, deletions: 20 },
    ]
    const grid = buildHeatmapGrid(sampleDays, {
      totalDays: 365,
      referenceEndDate: '2026-12-28',
      locale: 'zh-CN',
    })

    expect(grid.cells).toHaveLength(365)
    expect(grid.cols).toBeGreaterThanOrEqual(52)
    expect(grid.cols).toBeLessThanOrEqual(54)

    // 2026-12-28 is a Monday -> row 0
    const lastCell = grid.cells[grid.cells.length - 1]
    expect(lastCell.date).toBe('2026-12-28')
    expect(lastCell.row).toBe(0)
    expect(lastCell.day.commits).toBe(2)
    expect(lastCell.level).toBeGreaterThan(0)

    const dec24 = grid.cells.find((c) => c.date === '2026-12-24')
    expect(dec24?.day.commits).toBe(4)
    expect(dec24?.level).toBe(4)
    expect(grid.monthTicks.length).toBeGreaterThanOrEqual(11)
  })

  it('anchors heatmap grid end date to today when referenceEndDate is omitted and latest commit is older', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date(2026, 11, 28, 12, 0, 0))
      const sparseOlderDays: ActivityHeatmapDay[] = [
        { date: '2026-12-07', commits: 3, additions: 120, deletions: 40 },
      ]
      const grid = buildHeatmapGrid(sparseOlderDays)

      expect(grid.cells).toHaveLength(365)
      const lastCell = grid.cells[grid.cells.length - 1]
      expect(lastCell.date).toBe('2026-12-28')
      expect(lastCell.day.commits).toBe(0)
      expect(lastCell.level).toBe(0)

      const dec07 = grid.cells.find((c) => c.date === '2026-12-07')
      expect(dec07?.day.commits).toBe(3)
      expect(dec07?.level).toBe(3)

      // 若数据集本身包含晚于今天的日期（如跨时区提交），则向右扩展至 maxParsed
      const futureGrid = buildHeatmapGrid([
        { date: '2026-12-29', commits: 1, additions: 10, deletions: 0 },
      ])
      expect(futureGrid.cells[futureGrid.cells.length - 1].date).toBe('2026-12-29')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('insights-helpers path joining, empty detection, and summary generation', () => {
  it('joins repo paths cleanly and detects empty repositories', () => {
    expect(joinRepoFilePath('/Users/dev/MonoGit/', '/src/App.tsx')).toBe(
      '/Users/dev/MonoGit/src/App.tsx',
    )

    const emptyStats: RepoCodeStats = {
      headShortHash: null,
      scannedAt: 1000,
      fromCache: false,
      elapsedMs: 4,
      excludedCount: 0,
      languages: [],
      largestFiles: [],
      recent30dAdded: 0,
      recent30dDeleted: 0,
    }
    const emptyHeatmap: RepoActivityHeatmap = {
      headShortHash: null,
      scannedAt: 1000,
      fromCache: false,
      elapsedMs: 2,
      totalCommits: 0,
      currentStreakDays: 0,
      longestStreakDays: 0,
      activeDays: 0,
      days: [],
      hourlyCounts: Array.from({ length: 24 }, () => 0),
      detectedEmails: [],
    }
    expect(isInsightsRepoEmpty(emptyStats, emptyHeatmap)).toBe(true)
    expect(
      isInsightsRepoEmpty({ ...emptyStats, languages: SAMPLE_LANGUAGES }, emptyHeatmap),
    ).toBe(false)
  })

  it('formats bilingual plain-text codebase summaries honoring scope', () => {
    const codeStats: RepoCodeStats = {
      headShortHash: '804cd5b',
      scannedAt: 1700000000000,
      fromCache: true,
      elapsedMs: 2,
      excludedCount: 5,
      languages: SAMPLE_LANGUAGES,
      largestFiles: SAMPLE_FILES,
      recent30dAdded: 1200,
      recent30dDeleted: 1500,
    }
    const heatmap: RepoActivityHeatmap = {
      headShortHash: '804cd5b',
      scannedAt: 1700000000000,
      fromCache: true,
      elapsedMs: 3,
      totalCommits: 87,
      currentStreakDays: 5,
      longestStreakDays: 14,
      activeDays: 42,
      days: [],
      hourlyCounts: Array.from({ length: 24 }, () => 0),
      detectedEmails: [],
    }

    const zhSummary = formatCodeInsightsSummary({
      repoName: 'MonoGit',
      branchLabel: 'main',
      scope: 'code',
      locale: 'zh-CN',
      codeStats,
      heatmap,
    })
    expect(zhSummary).toContain('# MonoGit 代码体量摘要')
    expect(zhSummary).toContain('仅代码')
    expect(zhSummary).toContain('72,680')
    expect(zhSummary).toContain('-300')
    expect(zhSummary).not.toContain('docs/ARCHITECTURE.md')

    const enSummary = formatCodeInsightsSummary({
      repoName: 'MonoGit',
      branchLabel: 'main',
      scope: 'config',
      locale: 'en',
      codeStats,
      heatmap,
    })
    expect(enSummary).toContain('# MonoGit Codebase Summary')
    expect(enSummary).toContain('Include Config & Docs')
    expect(enSummary).toContain('docs/ARCHITECTURE.md')
  })
})
