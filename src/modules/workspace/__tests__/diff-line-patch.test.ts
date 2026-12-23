import { describe, expect, it } from 'vitest'
import type { DiffHunk, FileDiff } from '@/lib/tauri'
import { buildSplitRows, buildUnifiedRows } from '../diff-helpers'
import {
  buildLinePatch,
  canSelectLinesInDiff,
  clearHunkLineSelection,
  getHunkSelectionStats,
  getSelectableLineIndices,
  getValidHunkSelection,
  hasAnyActiveLineSelection,
  makeHunkSelectionKey,
  pruneStaleLineSelections,
  selectAllLinesInHunk,
  toggleHunkLineSelection,
  type LineSelectionMap,
} from '../diff-line-patch'

function makeMixedDiff(overrides: Partial<FileDiff> = {}): FileDiff {
  const hunk: DiffHunk = {
    id: 'hunk-0-42-42',
    header: '@@ -42,4 +42,7 @@ export function buildSyncSummary',
    oldStart: 42,
    oldLines: 4,
    newStart: 42,
    newLines: 7,
    rawPatch: [
      '@@ -42,4 +42,7 @@ export function buildSyncSummary',
      ' export function buildSyncSummary(items: SyncItem[]) {',
      '-  const active = items.filter((i) => i.enabled)',
      '+  const active = items.filter((item) => item.enabled && !item.skipped)',
      "+  console.log('[debug] active count:', active.length)",
      '+  // TODO: remove temporary telemetry',
      '   return active.map((item) => item.label)',
      '+    .filter(Boolean)',
      ' }',
      '',
    ].join('\n'),
    lines: [
      { kind: 'context', oldLine: 42, newLine: 42, content: 'export function buildSyncSummary(items: SyncItem[]) {' },
      { kind: 'delete', oldLine: 43, newLine: null, content: '  const active = items.filter((i) => i.enabled)' },
      { kind: 'add', oldLine: null, newLine: 43, content: '  const active = items.filter((item) => item.enabled && !item.skipped)' },
      { kind: 'add', oldLine: null, newLine: 44, content: "  console.log('[debug] active count:', active.length)" },
      { kind: 'add', oldLine: null, newLine: 45, content: '  // TODO: remove temporary telemetry' },
      { kind: 'context', oldLine: 44, newLine: 46, content: '  return active.map((item) => item.label)' },
      { kind: 'add', oldLine: null, newLine: 47, content: '    .filter(Boolean)' },
      { kind: 'context', oldLine: 45, newLine: 48, content: '}' },
    ],
  }

  return {
    path: 'src/modules/workspace/sync-helpers.ts',
    origPath: null,
    staged: false,
    isUntracked: false,
    isBinary: false,
    tooLarge: false,
    byteSize: 420,
    additions: 4,
    deletions: 1,
    fileHeader: [
      'diff --git a/src/modules/workspace/sync-helpers.ts b/src/modules/workspace/sync-helpers.ts',
      'index 1111111..2222222 100644',
      '--- a/src/modules/workspace/sync-helpers.ts',
      '+++ b/src/modules/workspace/sync-helpers.ts',
      '',
    ].join('\n'),
    hunks: [hunk],
    ...overrides,
  }
}

describe('canSelectLinesInDiff', () => {
  it('enables tracked text diffs and blocks read-only, untracked, conflict, binary, and large diffs', () => {
    const base = makeMixedDiff()
    expect(canSelectLinesInDiff(base)).toBe(true)
    expect(canSelectLinesInDiff(base, { readOnly: true })).toBe(false)
    expect(canSelectLinesInDiff(base, { fileStatus: '?' })).toBe(false)
    expect(canSelectLinesInDiff(base, { fileStatus: 'U' })).toBe(false)
    expect(canSelectLinesInDiff(makeMixedDiff({ isUntracked: true }))).toBe(false)
    expect(canSelectLinesInDiff(makeMixedDiff({ isBinary: true }))).toBe(false)
    expect(canSelectLinesInDiff(makeMixedDiff({ tooLarge: true }))).toBe(false)
    expect(canSelectLinesInDiff(makeMixedDiff({ fileHeader: 'diff --cc shared.txt\n' }))).toBe(false)
    expect(canSelectLinesInDiff(null)).toBe(false)
  })
})

describe('buildLinePatch — stage / unstage / discard core semantics', () => {
  it('constructs a forward stage patch keeping selected +/-, converting unselected - to context, and omitting unselected +', () => {
    const diff = makeMixedDiff()
    const hunk = diff.hunks[0]

    // Select only lines 1 (delete) and 2 (add) — leave debug log lines (3, 4) and .filter (6) unstaged
    const patch = buildLinePatch(diff, hunk, new Set([1, 2]), 'stage')
    expect(patch).not.toBeNull()
    expect(patch?.selectedCount).toBe(2)
    expect(patch?.additions).toBe(1)
    expect(patch?.deletions).toBe(1)
    expect(patch?.hunkHeader).toBe('@@ -42,4 +42,4 @@ export function buildSyncSummary')
    expect(patch?.hunkRawPatch).toBe(
      [
        '@@ -42,4 +42,4 @@ export function buildSyncSummary',
        ' export function buildSyncSummary(items: SyncItem[]) {',
        '-  const active = items.filter((i) => i.enabled)',
        '+  const active = items.filter((item) => item.enabled && !item.skipped)',
        '   return active.map((item) => item.label)',
        ' }',
        '',
      ].join('\n'),
    )
  })

  it('converts unselected delete to context when staging only an added line', () => {
    const diff = makeMixedDiff()
    const hunk = diff.hunks[0]

    // Select only line 6 (+ .filter(Boolean)), leaving line 1 (delete) unselected
    const patch = buildLinePatch(diff, hunk, new Set([6]), 'stage')
    expect(patch).not.toBeNull()
    expect(patch?.selectedCount).toBe(1)
    expect(patch?.additions).toBe(1)
    expect(patch?.deletions).toBe(0)
    expect(patch?.hunkHeader).toBe('@@ -42,4 +42,5 @@ export function buildSyncSummary')
    expect(patch?.hunkRawPatch).toBe(
      [
        '@@ -42,4 +42,5 @@ export function buildSyncSummary',
        ' export function buildSyncSummary(items: SyncItem[]) {',
        '   const active = items.filter((i) => i.enabled)',
        '   return active.map((item) => item.label)',
        '+    .filter(Boolean)',
        ' }',
        '',
      ].join('\n'),
    )
  })

  it('constructs a reverse unstage patch keeping selected +/-, converting unselected + to context, and omitting unselected -', () => {
    const diff = makeMixedDiff({ staged: true })
    const hunk = diff.hunks[0]

    // Unstage only the two debug lines (indices 3 and 4)
    const patch = buildLinePatch(diff, hunk, new Set([3, 4]), 'unstage')
    expect(patch).not.toBeNull()
    expect(patch?.selectedCount).toBe(2)
    expect(patch?.additions).toBe(2)
    expect(patch?.deletions).toBe(0)
    expect(patch?.hunkHeader).toBe('@@ -42,5 +42,7 @@ export function buildSyncSummary')
    expect(patch?.hunkRawPatch).toBe(
      [
        '@@ -42,5 +42,7 @@ export function buildSyncSummary',
        ' export function buildSyncSummary(items: SyncItem[]) {',
        '   const active = items.filter((item) => item.enabled && !item.skipped)',
        "+  console.log('[debug] active count:', active.length)",
        '+  // TODO: remove temporary telemetry',
        '   return active.map((item) => item.label)',
        '     .filter(Boolean)',
        ' }',
        '',
      ].join('\n'),
    )
  })

  it('constructs a reverse discard patch restoring a deleted line without touching unselected adds', () => {
    const diff = makeMixedDiff()
    const hunk = diff.hunks[0]

    // Discard only the deleted line (index 1), keeping all added lines intact in working tree
    const patch = buildLinePatch(diff, hunk, new Set([1]), 'discard')
    expect(patch).not.toBeNull()
    expect(patch?.selectedCount).toBe(1)
    expect(patch?.additions).toBe(0)
    expect(patch?.deletions).toBe(1)
    expect(patch?.hunkHeader).toBe('@@ -42,8 +42,7 @@ export function buildSyncSummary')
    expect(patch?.hunkRawPatch).toBe(
      [
        '@@ -42,8 +42,7 @@ export function buildSyncSummary',
        ' export function buildSyncSummary(items: SyncItem[]) {',
        '-  const active = items.filter((i) => i.enabled)',
        '   const active = items.filter((item) => item.enabled && !item.skipped)',
        "   console.log('[debug] active count:', active.length)",
        '   // TODO: remove temporary telemetry',
        '   return active.map((item) => item.label)',
        '     .filter(Boolean)',
        ' }',
        '',
      ].join('\n'),
    )
  })

  it('returns null when selection is empty or only contains context/noNewline indices', () => {
    const diff = makeMixedDiff()
    const hunk = diff.hunks[0]
    expect(buildLinePatch(diff, hunk, new Set(), 'stage')).toBeNull()
    expect(buildLinePatch(diff, hunk, new Set([0, 5, 7]), 'stage')).toBeNull()
  })
})

describe('buildLinePatch — No newline at end of file & CRLF & file header edge cases', () => {
  it('handles unselected no-newline delete followed by selected add in forward stage', () => {
    const hunk: DiffHunk = {
      id: 'hunk-0-1-1',
      header: '@@ -1,2 +1,3 @@',
      oldStart: 1,
      oldLines: 2,
      newStart: 1,
      newLines: 3,
      rawPatch: [
        '@@ -1,2 +1,3 @@',
        ' first',
        '-last-old',
        '\\ No newline at end of file',
        '+last-new',
        '+extra',
        '',
      ].join('\n'),
      lines: [
        { kind: 'context', oldLine: 1, newLine: 1, content: 'first' },
        { kind: 'delete', oldLine: 2, newLine: null, content: 'last-old' },
        { kind: 'noNewline', oldLine: null, newLine: null, content: '\\ No newline at end of file' },
        { kind: 'add', oldLine: null, newLine: 2, content: 'last-new' },
        { kind: 'add', oldLine: null, newLine: 3, content: 'extra' },
      ],
    }
    const diff = makeMixedDiff({ hunks: [hunk] })

    // Select only '+extra' (index 4); '-last-old' (no LF) must gain LF so '+extra' can follow it
    const patch = buildLinePatch(diff, hunk, new Set([4]), 'stage')
    expect(patch?.hunkRawPatch).toBe(
      [
        '@@ -1,2 +1,3 @@',
        ' first',
        '-last-old',
        '\\ No newline at end of file',
        '+last-old',
        '+extra',
        '',
      ].join('\n'),
    )

    // Reverse discard: select only '-last-old' (index 1), leaving '+last-new' and '+extra' as context
    // '-last-old' is no longer at EOF of B', so its \ No newline marker must NOT be emitted
    const reversePatch = buildLinePatch(diff, hunk, new Set([1]), 'discard')
    expect(reversePatch?.hunkRawPatch).toBe(
      [
        '@@ -1,4 +1,3 @@',
        ' first',
        '-last-old',
        ' last-new',
        ' extra',
        '',
      ].join('\n'),
    )
  })

  it('preserves no-newline marker on final add line for both stage and reverse actions', () => {
    const hunk: DiffHunk = {
      id: 'hunk-0-1-1',
      header: '@@ -1,1 +1,3 @@',
      oldStart: 1,
      oldLines: 1,
      newStart: 1,
      newLines: 3,
      rawPatch: [
        '@@ -1,1 +1,3 @@',
        ' keep',
        '+added1',
        '+added2',
        '\\ No newline at end of file',
        '',
      ].join('\n'),
      lines: [
        { kind: 'context', oldLine: 1, newLine: 1, content: 'keep' },
        { kind: 'add', oldLine: null, newLine: 2, content: 'added1' },
        { kind: 'add', oldLine: null, newLine: 3, content: 'added2' },
        { kind: 'noNewline', oldLine: null, newLine: null, content: '\\ No newline at end of file' },
      ],
    }
    const diff = makeMixedDiff({ hunks: [hunk] })

    // Stage only added1 -> added2 and its noNewline marker are omitted
    const stageFirst = buildLinePatch(diff, hunk, new Set([1]), 'stage')
    expect(stageFirst?.hunkRawPatch).toBe(
      ['@@ -1,1 +1,2 @@', ' keep', '+added1', ''].join('\n'),
    )

    // Stage only added2 -> keeps noNewline marker
    const stageSecond = buildLinePatch(diff, hunk, new Set([2]), 'stage')
    expect(stageSecond?.hunkRawPatch).toBe(
      ['@@ -1,1 +1,2 @@', ' keep', '+added2', '\\ No newline at end of file', ''].join('\n'),
    )

    // Discard only added1 -> added2 becomes context and MUST keep noNewline marker
    const discardFirst = buildLinePatch(diff, hunk, new Set([1]), 'discard')
    expect(discardFirst?.hunkRawPatch).toBe(
      ['@@ -1,2 +1,3 @@', ' keep', '+added1', ' added2', '\\ No newline at end of file', ''].join('\n'),
    )
  })

  it('normalizes fileHeader when partially unstaging a newly staged file and preserves it on full unstage', () => {
    const hunk: DiffHunk = {
      id: 'hunk-0-0-1',
      header: '@@ -0,0 +1,3 @@',
      oldStart: 0,
      oldLines: 0,
      newStart: 1,
      newLines: 3,
      rawPatch: '@@ -0,0 +1,3 @@\n+a\n+b\n+c\n',
      lines: [
        { kind: 'add', oldLine: null, newLine: 1, content: 'a' },
        { kind: 'add', oldLine: null, newLine: 2, content: 'b' },
        { kind: 'add', oldLine: null, newLine: 3, content: 'c' },
      ],
    }
    const diff = makeMixedDiff({
      path: 'new-file.ts',
      staged: true,
      fileHeader: [
        'diff --git a/new-file.ts b/new-file.ts',
        'new file mode 100644',
        'index 0000000..1234567',
        '--- /dev/null',
        '+++ b/new-file.ts',
        '',
      ].join('\n'),
      hunks: [hunk],
    })

    const partial = buildLinePatch(diff, hunk, new Set([1]), 'unstage')
    expect(partial?.hunkHeader).toBe('@@ -1,2 +1,3 @@')
    expect(partial?.fileHeader).toBe(
      'diff --git a/new-file.ts b/new-file.ts\n--- a/new-file.ts\n+++ b/new-file.ts\n',
    )
    expect(partial?.hunkRawPatch).toBe('@@ -1,2 +1,3 @@\n a\n+b\n c\n')

    const full = buildLinePatch(diff, hunk, new Set([0, 1, 2]), 'unstage')
    expect(full?.hunkHeader).toBe('@@ -0,0 +1,3 @@')
    expect(full?.fileHeader).toContain('new file mode 100644')
    expect(full?.fileHeader).toContain('--- /dev/null')
  })

  it('normalizes fileHeader when partially staging a deleted file and preserves it on partial discard', () => {
    const hunk: DiffHunk = {
      id: 'hunk-0-1-0',
      header: '@@ -1,3 +0,0 @@',
      oldStart: 1,
      oldLines: 3,
      newStart: 0,
      newLines: 0,
      rawPatch: '@@ -1,3 +0,0 @@\n-a\n-b\n-c\n',
      lines: [
        { kind: 'delete', oldLine: 1, newLine: null, content: 'a' },
        { kind: 'delete', oldLine: 2, newLine: null, content: 'b' },
        { kind: 'delete', oldLine: 3, newLine: null, content: 'c' },
      ],
    }
    const diff = makeMixedDiff({
      path: 'old-file.ts',
      staged: false,
      fileHeader: [
        'diff --git a/old-file.ts b/old-file.ts',
        'deleted file mode 100644',
        'index 1234567..0000000',
        '--- a/old-file.ts',
        '+++ /dev/null',
        '',
      ].join('\n'),
      hunks: [hunk],
    })

    const partialStage = buildLinePatch(diff, hunk, new Set([1]), 'stage')
    expect(partialStage?.hunkHeader).toBe('@@ -1,3 +1,2 @@')
    expect(partialStage?.fileHeader).toBe(
      'diff --git a/old-file.ts b/old-file.ts\n--- a/old-file.ts\n+++ b/old-file.ts\n',
    )
    expect(partialStage?.hunkRawPatch).toBe('@@ -1,3 +1,2 @@\n a\n-b\n c\n')

    const partialDiscard = buildLinePatch(diff, hunk, new Set([1]), 'discard')
    expect(partialDiscard?.hunkHeader).toBe('@@ -1,1 +0,0 @@')
    expect(partialDiscard?.fileHeader).toContain('deleted file mode 100644')
    expect(partialDiscard?.fileHeader).toContain('+++ /dev/null')
    expect(partialDiscard?.hunkRawPatch).toBe('@@ -1,1 +0,0 @@\n-b\n')
  })

  it('preserves CRLF line endings recovered from rawPatch', () => {
    const hunk: DiffHunk = {
      id: 'hunk-0-1-1',
      header: '@@ -1,2 +1,3 @@',
      oldStart: 1,
      oldLines: 2,
      newStart: 1,
      newLines: 3,
      rawPatch: '@@ -1,2 +1,3 @@\n line1\r\n-old\r\n+new1\r\n+new2\r\n',
      lines: [
        { kind: 'context', oldLine: 1, newLine: 1, content: 'line1' },
        { kind: 'delete', oldLine: 2, newLine: null, content: 'old' },
        { kind: 'add', oldLine: null, newLine: 2, content: 'new1' },
        { kind: 'add', oldLine: null, newLine: 3, content: 'new2' },
      ],
    }
    const diff = makeMixedDiff({ hunks: [hunk] })
    const patch = buildLinePatch(diff, hunk, new Set([1, 2]), 'stage')
    expect(patch?.hunkRawPatch).toBe('@@ -1,2 +1,2 @@\n line1\r\n-old\r\n+new1\r\n')
  })
})

describe('Selection state helpers & Unified/Split row mapping', () => {
  it('maps every selectable Unified and Split row back to its exact hunk.lines index', () => {
    const diff = makeMixedDiff()
    const hunk = diff.hunks[0]
    const unified = buildUnifiedRows(diff)
    const split = buildSplitRows(diff)

    const unifiedLineIndices = unified
      .filter((r): r is Extract<typeof r, { type: 'line' }> => r.type === 'line')
      .map((r) => ({ hunkId: r.hunkId, lineIndex: r.lineIndex, kind: r.kind }))

    expect(unifiedLineIndices).toEqual(
      hunk.lines.map((l, idx) => ({ hunkId: hunk.id, lineIndex: idx, kind: l.kind })),
    )

    const splitSelectableIndices = new Set<number>()
    for (const row of split) {
      if (row.type !== 'split-line') continue
      expect(row.hunkId).toBe(hunk.id)
      if (row.left && (row.left.kind === 'add' || row.left.kind === 'delete')) {
        expect(hunk.lines[row.left.lineIndex].content).toBe(row.left.content)
        splitSelectableIndices.add(row.left.lineIndex)
      }
      if (row.right && (row.right.kind === 'add' || row.right.kind === 'delete')) {
        expect(hunk.lines[row.right.lineIndex].content).toBe(row.right.content)
        splitSelectableIndices.add(row.right.lineIndex)
      }
    }
    expect(Array.from(splitSelectableIndices).sort((a, b) => a - b)).toEqual(
      getSelectableLineIndices(hunk),
    )
  })

  it('handles single toggle, Shift+click range select & deselect, select all, clear, and stale pruning', () => {
    const diff = makeMixedDiff()
    const hunk = diff.hunks[0]
    const key = makeHunkSelectionKey('unstaged:sync-helpers.ts', hunk.id)
    let selections: LineSelectionMap = new Map()

    // Click context line -> ignored
    selections = toggleHunkLineSelection({
      selections,
      selectionKey: key,
      hunk,
      lineIndex: 0,
      shiftKey: false,
    })
    expect(selections.size).toBe(0)

    // Single click line 1 (delete)
    selections = toggleHunkLineSelection({
      selections,
      selectionKey: key,
      hunk,
      lineIndex: 1,
      shiftKey: false,
    })
    expect(Array.from(getValidHunkSelection(selections, key, hunk))).toEqual([1])

    // Shift+click line 4 (add) -> selects selectable indices 1, 2, 3, 4 (skips none inside range)
    selections = toggleHunkLineSelection({
      selections,
      selectionKey: key,
      hunk,
      lineIndex: 4,
      shiftKey: true,
    })
    expect(Array.from(getValidHunkSelection(selections, key, hunk)).sort((a, b) => a - b)).toEqual([
      1, 2, 3, 4,
    ])
    expect(getHunkSelectionStats(hunk, getValidHunkSelection(selections, key, hunk))).toEqual({
      total: 4,
      additions: 3,
      deletions: 1,
      allSelected: false,
    })

    // Select all lines in hunk (adds index 6, skips context index 5)
    selections = selectAllLinesInHunk(selections, key, hunk)
    expect(getHunkSelectionStats(hunk, getValidHunkSelection(selections, key, hunk))).toEqual({
      total: 5,
      additions: 4,
      deletions: 1,
      allSelected: true,
    })

    // Uncheck line 4, then Shift+click line 2 -> deselects 2, 3, 4
    selections = toggleHunkLineSelection({
      selections,
      selectionKey: key,
      hunk,
      lineIndex: 4,
      shiftKey: false,
    })
    selections = toggleHunkLineSelection({
      selections,
      selectionKey: key,
      hunk,
      lineIndex: 2,
      shiftKey: true,
    })
    expect(Array.from(getValidHunkSelection(selections, key, hunk)).sort((a, b) => a - b)).toEqual([
      1, 6,
    ])

    // Valid signature check & stale pruning
    const validMap = new Map([[key, hunk.rawPatch]])
    expect(hasAnyActiveLineSelection(selections, validMap)).toBe(true)
    expect(pruneStaleLineSelections(selections, validMap)).toBe(selections)

    const staleMap = new Map([[key, '@@ -1,1 +1,1 @@\n-x\n+y\n']])
    expect(hasAnyActiveLineSelection(selections, staleMap)).toBe(false)
    expect(pruneStaleLineSelections(selections, staleMap).size).toBe(0)

    // Clear hunk selection
    selections = clearHunkLineSelection(selections, key)
    expect(selections.size).toBe(0)
  })
})
