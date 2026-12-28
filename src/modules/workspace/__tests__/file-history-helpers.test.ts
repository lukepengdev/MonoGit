import { describe, expect, it } from 'vitest'
import type { FileHistoryEntry } from '@/lib/tauri'
import {
  DEFAULT_HISTORY_SEARCH_FILTERS,
  areHistoryFiltersEqual,
  countAdvancedHistoryFilters,
  formatFileByteSize,
  formatFileHistoryPath,
  hasActiveHistoryFilters,
  hasRenameInFileHistory,
  splitSnapshotLines,
  stepFileHistoryIndex,
  timeRangeToSinceDays,
} from '../file-history-helpers'

function makeEntry(overrides: Partial<FileHistoryEntry> = {}): FileHistoryEntry {
  return {
    hash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    shortHash: 'aaaaaaa',
    parents: [],
    authorName: 'DeveloperDawn',
    authorEmail: 'dawn@monogit.local',
    authoredAt: 1760000000,
    subject: 'feat: sample',
    body: '',
    refs: [],
    pathAtCommit: 'src/app.ts',
    origPath: null,
    status: 'M',
    additions: 4,
    deletions: 1,
    ...overrides,
  }
}

describe('file-history-helpers', () => {
  it('maps time range presets to backend sinceDays', () => {
    expect(timeRangeToSinceDays('all')).toBeNull()
    expect(timeRangeToSinceDays('7d')).toBe(7)
    expect(timeRangeToSinceDays('30d')).toBe(30)
  })

  it('detects active history search filters and counts advanced toggles', () => {
    expect(hasActiveHistoryFilters(DEFAULT_HISTORY_SEARCH_FILTERS)).toBe(false)
    expect(countAdvancedHistoryFilters(DEFAULT_HISTORY_SEARCH_FILTERS)).toBe(0)

    expect(
      hasActiveHistoryFilters({
        ...DEFAULT_HISTORY_SEARCH_FILTERS,
        query: '  apply_hunk  ',
      }),
    ).toBe(true)

    const advancedOnly = {
      ...DEFAULT_HISTORY_SEARCH_FILTERS,
      timeRange: '7d' as const,
      hideMerges: true,
    }
    expect(hasActiveHistoryFilters(advancedOnly)).toBe(true)
    expect(countAdvancedHistoryFilters(advancedOnly)).toBe(2)

    expect(
      areHistoryFiltersEqual(
        { ...DEFAULT_HISTORY_SEARCH_FILTERS, query: ' foo ' },
        { ...DEFAULT_HISTORY_SEARCH_FILTERS, query: 'foo' },
      ),
    ).toBe(true)
    expect(
      areHistoryFiltersEqual(
        { ...DEFAULT_HISTORY_SEARCH_FILTERS, mode: 'all' },
        { ...DEFAULT_HISTORY_SEARCH_FILTERS, mode: 'pickaxe' },
      ),
    ).toBe(false)

    const dateFiltered = {
      ...DEFAULT_HISTORY_SEARCH_FILTERS,
      dateYmd: '2026-12-24',
    }
    expect(hasActiveHistoryFilters(dateFiltered)).toBe(true)
    expect(countAdvancedHistoryFilters(dateFiltered)).toBe(0)
    expect(areHistoryFiltersEqual(dateFiltered, DEFAULT_HISTORY_SEARCH_FILTERS)).toBe(false)
    expect(
      areHistoryFiltersEqual(dateFiltered, {
        ...DEFAULT_HISTORY_SEARCH_FILTERS,
        dateYmd: '2026-12-24',
      }),
    ).toBe(true)
  })

  it('extracts rename source paths and detects rename history', () => {
    const renamed = makeEntry({
      status: 'R',
      pathAtCommit: 'src/new.ts',
      origPath: 'src/old.ts',
    })
    const modified = makeEntry({
      status: 'M',
      pathAtCommit: 'src/new.ts',
      origPath: null,
    })

    expect(formatFileHistoryPath(renamed)).toEqual({
      currentPath: 'src/new.ts',
      renamedFrom: 'src/old.ts',
    })
    expect(formatFileHistoryPath(modified)).toEqual({
      currentPath: 'src/new.ts',
      renamedFrom: null,
    })
    expect(hasRenameInFileHistory([modified])).toBe(false)
    expect(hasRenameInFileHistory([modified, renamed])).toBe(true)
  })

  it('clamps keyboard stepping indices safely', () => {
    expect(stepFileHistoryIndex(0, -1, 5)).toBe(0)
    expect(stepFileHistoryIndex(4, 1, 5)).toBe(4)
    expect(stepFileHistoryIndex(1, 1, 5)).toBe(2)
    expect(stepFileHistoryIndex(-1, 1, 3)).toBe(0)
    expect(stepFileHistoryIndex(0, 1, 0)).toBe(-1)
  })

  it('splits snapshot content into lines without ghost trailing line and formats byte sizes', () => {
    expect(splitSnapshotLines('')).toEqual([])
    expect(splitSnapshotLines('a\nb\n')).toEqual(['a', 'b'])
    expect(splitSnapshotLines('a\r\nb\r\nc')).toEqual(['a', 'b', 'c'])
    expect(splitSnapshotLines('only-one')).toEqual(['only-one'])

    expect(formatFileByteSize(512)).toBe('1 KB')
    expect(formatFileByteSize(4096)).toBe('4 KB')
    expect(formatFileByteSize(2 * 1024 * 1024)).toBe('2.0 MB')
  })
})
