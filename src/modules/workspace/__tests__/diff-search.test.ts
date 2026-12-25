import { describe, expect, it } from 'vitest'
import type { FileDiff } from '@/lib/tauri'
import { buildSplitRows, buildUnifiedRows } from '../diff-helpers'
import { findMatchesInText, searchSplitRows, searchUnifiedRows } from '../diff-search'

function makeSampleDiff(): FileDiff {
  return {
    path: 'src/demo.ts',
    origPath: null,
    staged: false,
    isUntracked: false,
    isBinary: false,
    tooLarge: false,
    byteSize: 200,
    additions: 1,
    deletions: 1,
    fileHeader: 'diff --git a/src/demo.ts b/src/demo.ts\n--- a/src/demo.ts\n+++ b/src/demo.ts\n',
    hunks: [
      {
        id: 'h0',
        header: '@@ -10,3 +10,3 @@',
        oldStart: 10,
        oldLines: 3,
        newStart: 10,
        newLines: 3,
        rawPatch: '@@ -10,3 +10,3 @@\n const Alpha = 1\n-const beta = alpha\n+const beta = ALPHA\n',
        lines: [
          { kind: 'context', oldLine: 10, newLine: 10, content: 'const Alpha = 1' },
          { kind: 'delete', oldLine: 11, newLine: null, content: 'const beta = alpha' },
          { kind: 'add', oldLine: null, newLine: 11, content: 'const beta = ALPHA' },
        ],
      },
    ],
  }
}

describe('diff-search', () => {
  it('returns original text offsets when case folding expands a character', () => {
    const text = 'İx𠀀İX'
    expect(findMatchesInText(text, 'x', false)).toEqual([
      { start: 1, end: 2 },
      { start: 5, end: 6 },
    ])
    expect(findMatchesInText(text, 'İ', false)).toEqual([
      { start: 0, end: 1 },
      { start: 4, end: 5 },
    ])
    expect(findMatchesInText(text, '𠀀', false)).toEqual([{ start: 2, end: 4 }])
    expect(findMatchesInText('İİİ', '\u0307i', false)).toEqual([{ start: 0, end: 2 }])
  })

  it('finds non-overlapping ranges with case-sensitivity support', () => {
    expect(findMatchesInText('aaaa', 'aa', false)).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 4 },
    ])
    expect(findMatchesInText('Alpha alpha ALPHA', 'Alpha', true)).toEqual([
      { start: 0, end: 5 },
    ])
    expect(findMatchesInText('Alpha alpha', '', false)).toEqual([])
  })

  it('scans unified rows accurately skipping hunk headers', () => {
    const unified = buildUnifiedRows(makeSampleDiff())
    const ci = searchUnifiedRows(unified, 'alpha', false)
    expect(ci.map((m) => [m.rowIndex, m.start, m.end])).toEqual([
      [1, 6, 11],
      [2, 13, 18],
      [3, 13, 18],
    ])

    const cs = searchUnifiedRows(unified, 'ALPHA', true)
    expect(cs.map((m) => [m.rowIndex, m.start, m.end])).toEqual([[3, 13, 18]])
  })

  it('scans split rows avoiding duplicate stops on identical context rows', () => {
    const split = buildSplitRows(makeSampleDiff())
    // Row 0 = hunk-header, Row 1 = identical context (side: 'both'), Row 2 = delete/add side
    const hits = searchSplitRows(split, 'alpha', false)
    expect(hits).toEqual([
      { rowIndex: 1, side: 'both', start: 6, end: 11 },
      { rowIndex: 2, side: 'left', start: 13, end: 18 },
      { rowIndex: 2, side: 'right', start: 13, end: 18 },
    ])
  })
})
