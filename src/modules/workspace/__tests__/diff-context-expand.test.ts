import { describe, expect, it } from 'vitest'
import type { FileDiff } from '@/lib/tauri'
import {
  buildGapRenderSegments,
  computeExpandFetchRange,
  diffSupportsContextExpand,
  mergeExpandedLinesResult,
} from '../diff-context-expand'
import { buildUnifiedRows } from '../diff-helpers'

function makeMultiHunkDiff(): FileDiff {
  return {
    path: 'src/app.ts',
    origPath: null,
    staged: false,
    isUntracked: false,
    isBinary: false,
    tooLarge: false,
    byteSize: 400,
    additions: 2,
    deletions: 0,
    fileHeader: 'diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n',
    hunks: [
      {
        id: 'h0',
        header: '@@ -25,2 +25,3 @@',
        oldStart: 25,
        oldLines: 2,
        newStart: 25,
        newLines: 3,
        rawPatch: 'ORIGINAL_PATCH_H0',
        lines: [
          { kind: 'context', oldLine: 25, newLine: 25, content: 'line 25' },
          { kind: 'add', oldLine: null, newLine: 26, content: 'added 26' },
          { kind: 'context', oldLine: 26, newLine: 27, content: 'line 26' },
        ],
      },
      {
        id: 'h1',
        header: '@@ -55,2 +56,2 @@',
        oldStart: 55,
        oldLines: 2,
        newStart: 56,
        newLines: 2,
        rawPatch: 'ORIGINAL_PATCH_H1',
        lines: [
          { kind: 'context', oldLine: 55, newLine: 56, content: 'line 55' },
          { kind: 'add', oldLine: null, newLine: 57, content: 'added 57' },
          { kind: 'context', oldLine: 56, newLine: 58, content: 'line 56' },
        ],
      },
    ],
  }
}

describe('diff-context-expand', () => {
  it('computes directional fetch ranges clamped to gap bounds', () => {
    expect(computeExpandFetchRange({ oldStart: 1, oldEnd: 24, direction: 'up', step: 20 })).toEqual({
      startLine: 5,
      endLine: 24,
    })
    expect(computeExpandFetchRange({ oldStart: 27, oldEnd: 54, direction: 'down', step: 20 })).toEqual({
      startLine: 27,
      endLine: 46,
    })
    expect(computeExpandFetchRange({ oldStart: 1, oldEnd: 35, direction: 'all' })).toEqual({
      startLine: 1,
      endLine: 35,
    })
  })

  it('inserts context-expand controls and merges ranges cleanly without mutating rawPatch', () => {
    const diff = makeMultiHunkDiff()
    const baseRows = buildUnifiedRows(diff, { supportsContextExpand: true })
    expect(baseRows.filter((r) => r.type === 'context-expand').map((r) => r.key)).toEqual([
      'expand-top',
      'expand-between-1',
      'expand-bottom',
    ])

    // Expand bottom to EOF (totalLines = 60, last hunk ends at oldLine 56 -> bottom lines 57..60)
    const entry1 = mergeExpandedLinesResult(undefined, 'bottom', {
      lines: ['line 57', 'line 58', 'line 59', 'line 60'],
      totalLines: 60,
      startLine: 57,
      endLine: 60,
    })
    // Also expand full top gap 1..24
    const topLines = Array.from({ length: 24 }, (_, idx) => `top ${idx + 1}`)
    const entry2 = mergeExpandedLinesResult(entry1, 'top', {
      lines: topLines,
      totalLines: 60,
      startLine: 1,
      endLine: 24,
    })

    const rowsAfter = buildUnifiedRows(diff, {
      supportsContextExpand: true,
      expandedContext: entry2,
    })
    // Top and bottom gaps disappeared completely; only between gap remains
    expect(rowsAfter.filter((r) => r.type === 'context-expand').map((r) => r.key)).toEqual([
      'expand-between-1',
    ])

    // Expanded context lines carry isExpandedContext=true & original rawPatch stays untouched
    const expandedLine57 = rowsAfter.find(
      (r) => r.type === 'line' && r.isExpandedContext && r.oldLine === 57,
    )
    expect(expandedLine57?.type).toBe('line')
    if (expandedLine57?.type === 'line') {
      expect(expandedLine57.newLine).toBe(58)
      expect(expandedLine57.content).toBe('line 57')
    }
    expect(diff.hunks[0]?.rawPatch).toBe('ORIGINAL_PATCH_H0')
    expect(diff.hunks[1]?.rawPatch).toBe('ORIGINAL_PATCH_H1')
  })

  it('disables context expand on untracked, new-file, binary, or conflict diffs', () => {
    const normal = makeMultiHunkDiff()
    expect(diffSupportsContextExpand(normal)).toBe(true)
    expect(diffSupportsContextExpand({ ...normal, isUntracked: true })).toBe(false)
    expect(diffSupportsContextExpand({ ...normal, isBinary: true })).toBe(false)
    expect(
      diffSupportsContextExpand({
        ...normal,
        fileHeader: 'diff --git a/n.ts b/n.ts\n--- /dev/null\n+++ b/n.ts\n',
      }),
    ).toBe(false)

    // Verify prefix + suffix merge removes control cleanly when meeting in the middle
    const partial = mergeExpandedLinesResult(undefined, 'between-1', {
      lines: ['27', '28'],
      totalLines: 60,
      startLine: 27,
      endLine: 28,
    })
    const completed = mergeExpandedLinesResult(partial, 'between-1', {
      lines: ['29', '30'],
      totalLines: 60,
      startLine: 29,
      endLine: 30,
    })
    const gap = buildGapRenderSegments({
      gapId: 'between-1',
      position: 'between',
      rawStart: 27,
      rawEnd: 30,
      newOffset: 1,
      entry: completed,
    })
    expect(gap.control).toBeNull()
    expect(gap.prefixLines).toHaveLength(4)
  })
})
