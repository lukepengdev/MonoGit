import { describe, expect, it } from 'vitest'
import type { FileDiff } from '@/lib/tauri'
import {
  buildSmartPathCandidates,
  buildSplitRows,
  buildUnifiedRows,
  computeWordDiff,
  fitSmartPathParts,
  formatFileDir,
} from '../diff-helpers'

describe('computeWordDiff', () => {
  it('marks changed tokens while keeping shared context unemphasized', () => {
    const { oldSegments, newSegments } = computeWordDiff(
      'const count = 10',
      'const count = 42',
    )
    expect(oldSegments.some((s) => s.emphasized && s.text === '10')).toBe(true)
    expect(newSegments.some((s) => s.emphasized && s.text === '42')).toBe(true)
    expect(oldSegments.some((s) => !s.emphasized && s.text.includes('const'))).toBe(true)
  })

  it('skips word diff cleanly on overly long lines', () => {
    const longOld = 'a'.repeat(600)
    const longNew = 'b'.repeat(600)
    const { oldSegments, newSegments } = computeWordDiff(longOld, longNew)
    expect(oldSegments).toEqual([{ text: longOld, emphasized: false }])
    expect(newSegments).toEqual([{ text: longNew, emphasized: false }])
  })

  it('keeps supplementary characters intact across word highlight boundaries', () => {
    const { oldSegments, newSegments } = computeWordDiff('字 𠀀', '字 𠀁')
    expect(oldSegments).toContainEqual({ text: '𠀀', emphasized: true })
    expect(newSegments).toContainEqual({ text: '𠀁', emphasized: true })
  })
})

describe('buildUnifiedRows & buildSplitRows', () => {
  const sampleDiff: FileDiff = {
    path: 'src/app.ts',
    origPath: null,
    staged: false,
    isUntracked: false,
    isBinary: false,
    tooLarge: false,
    byteSize: 120,
    additions: 2,
    deletions: 1,
    fileHeader: 'diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n',
    hunks: [
      {
        id: 'hunk-0-1-1',
        header: '@@ -1,2 +1,3 @@',
        oldStart: 1,
        oldLines: 2,
        newStart: 1,
        newLines: 3,
        rawPatch: '@@ -1,2 +1,3 @@\n line1\n-oldVal\n+newVal\n+extraLine\n',
        lines: [
          { kind: 'context', oldLine: 1, newLine: 1, content: 'line1' },
          { kind: 'delete', oldLine: 2, newLine: null, content: 'oldVal' },
          { kind: 'add', oldLine: null, newLine: 2, content: 'newVal' },
          { kind: 'add', oldLine: null, newLine: 3, content: 'extraLine' },
        ],
      },
    ],
  }

  it('builds unified rows with hunk header and paired word diff segments', () => {
    const rows = buildUnifiedRows(sampleDiff)
    expect(rows).toHaveLength(5)
    expect(rows[0].type).toBe('hunk-header')
    expect(rows[1].type).toBe('line')
    if (rows[2].type === 'line' && rows[3].type === 'line') {
      expect(rows[2].kind).toBe('delete')
      expect(rows[2].segments?.some((s) => s.emphasized)).toBe(true)
      expect(rows[3].kind).toBe('add')
      expect(rows[3].segments?.some((s) => s.emphasized)).toBe(true)
    }
    if (rows[4].type === 'line') {
      expect(rows[4].segments).toBeUndefined()
    }
  })

  it('builds split rows pairing delete/add lines and padding shorter side with null', () => {
    const rows = buildSplitRows(sampleDiff)
    expect(rows).toHaveLength(4)
    expect(rows[0].type).toBe('hunk-header')

    const contextRow = rows[1]
    if (contextRow.type === 'split-line') {
      expect(contextRow.left?.content).toBe('line1')
      expect(contextRow.right?.content).toBe('line1')
    }

    const pairedRow = rows[2]
    if (pairedRow.type === 'split-line') {
      expect(pairedRow.left?.content).toBe('oldVal')
      expect(pairedRow.right?.content).toBe('newVal')
      expect(pairedRow.left?.segments?.some((s) => s.emphasized)).toBe(true)
      expect(pairedRow.right?.segments?.some((s) => s.emphasized)).toBe(true)
    }

    const paddedRow = rows[3]
    if (paddedRow.type === 'split-line') {
      expect(paddedRow.left).toBeNull()
      expect(paddedRow.right?.content).toBe('extraLine')
    }
  })

  it('reuses cached rows for identical FileDiff reference and options, and invalidates on context change', () => {
    const unifiedFirst = buildUnifiedRows(sampleDiff)
    const unifiedSecond = buildUnifiedRows(sampleDiff)
    expect(unifiedSecond).toBe(unifiedFirst)

    const splitFirst = buildSplitRows(sampleDiff)
    const splitSecond = buildSplitRows(sampleDiff)
    expect(splitSecond).toBe(splitFirst)

    const expandedUnified = buildUnifiedRows(sampleDiff, {
      supportsContextExpand: true,
      expandedContext: null,
    })
    expect(expandedUnified).not.toBe(unifiedFirst)
    expect(
      buildUnifiedRows(sampleDiff, {
        supportsContextExpand: true,
        expandedContext: null,
      }),
    ).toBe(expandedUnified)

    const expandedEntry = {
      lines: new Map([[1, 'ctx']]),
      totalLines: 10,
      loadingGapIds: new Set<string>(),
      errorByGapId: new Map<string, string>(),
    }
    const withExpanded = buildUnifiedRows(sampleDiff, {
      supportsContextExpand: true,
      expandedContext: expandedEntry,
    })
    expect(withExpanded).not.toBe(expandedUnified)
    expect(
      buildUnifiedRows(sampleDiff, {
        supportsContextExpand: true,
        expandedContext: expandedEntry,
      }),
    ).toBe(withExpanded)
  })
})

describe('formatFileDir', () => {
  it('splits root files and nested Chinese paths accurately', () => {
    expect(formatFileDir('README.md')).toEqual({ fileName: 'README.md', dirPath: '' })
    expect(formatFileDir('src/模块/页面.tsx')).toEqual({
      fileName: '页面.tsx',
      dirPath: 'src/模块',
    })
  })
})

describe('buildSmartPathCandidates & fitSmartPathParts', () => {
  const fixedCharMeasure = (text: string) => text.length * 10

  it('handles root files without redundant directory prefixes', () => {
    expect(buildSmartPathCandidates('README.md')).toEqual({
      candidates: [''],
      fileName: 'README.md',
      fullDisplay: 'README.md',
    })
    expect(fitSmartPathParts('README.md', null, 120, fixedCharMeasure)).toEqual({
      prefix: '',
      fileName: 'README.md',
      fullDisplay: 'README.md',
    })
  })

  it('skips redundant …/dir/ candidate for single-level directories', () => {
    const { candidates } = buildSmartPathCandidates('src/App.tsx')
    expect(candidates).toEqual(['src/', '…/', ''])
    expect(candidates).not.toContain('…/src/')
  })

  it('progressively folds deep directory prefixes while preserving the full file name', () => {
    const deepPath = 'src/modules/workspace/components/dialogs/DiscardConfirmDialog.tsx'
    const { candidates, fileName } = buildSmartPathCandidates(deepPath)
    expect(fileName).toBe('DiscardConfirmDialog.tsx')
    expect(candidates).toEqual([
      'src/modules/workspace/components/dialogs/',
      'src/…/workspace/components/dialogs/',
      'src/…/components/dialogs/',
      'src/…/dialogs/',
      '…/dialogs/',
      '…/',
      '',
    ])

    // Full path fits
    expect(fitSmartPathParts(deepPath, null, 700, fixedCharMeasure).prefix).toBe(
      'src/modules/workspace/components/dialogs/',
    )
    // Intermediate fold
    expect(fitSmartPathParts(deepPath, null, 410, fixedCharMeasure).prefix).toBe(
      'src/…/dialogs/',
    )
    // Leaf parent fold
    expect(fitSmartPathParts(deepPath, null, 360, fixedCharMeasure).prefix).toBe('…/dialogs/')
    // Ellipsis only
    expect(fitSmartPathParts(deepPath, null, 270, fixedCharMeasure).prefix).toBe('…/')
    // Narrower than fileName + …/
    expect(fitSmartPathParts(deepPath, null, 240, fixedCharMeasure)).toEqual({
      prefix: '',
      fileName: 'DiscardConfirmDialog.tsx',
      fullDisplay: deepPath,
    })
  })

  it('folds rename paths cleanly for both same-directory and cross-directory moves', () => {
    const sameDir = buildSmartPathCandidates(
      'src/modules/workspace/DiscardConfirmDialog.tsx',
      'src/modules/workspace/ConfirmModal.tsx',
    )
    expect(sameDir.fileName).toBe('DiscardConfirmDialog.tsx')
    expect(sameDir.fullDisplay).toBe(
      'src/modules/workspace/ConfirmModal.tsx → src/modules/workspace/DiscardConfirmDialog.tsx',
    )
    expect(sameDir.candidates[0]).toBe(
      'src/modules/workspace/ConfirmModal.tsx → src/modules/workspace/',
    )
    expect(sameDir.candidates[1]).toBe('src/modules/workspace/ConfirmModal.tsx → ')
    expect(sameDir.candidates).toContain('ConfirmModal.tsx → …/workspace/')
    expect(sameDir.candidates).toContain('ConfirmModal.tsx → ')

    const crossDir = buildSmartPathCandidates(
      'src/modules/workspace/dialogs/DiscardConfirmDialog.tsx',
      'src/legacy/ConfirmModal.tsx',
    )
    expect(
      fitSmartPathParts(
        'src/modules/workspace/dialogs/DiscardConfirmDialog.tsx',
        'src/legacy/ConfirmModal.tsx',
        450,
        fixedCharMeasure,
      ).prefix,
    ).toBe('ConfirmModal.tsx → …/')
    expect(
      fitSmartPathParts(
        'src/modules/workspace/dialogs/DiscardConfirmDialog.tsx',
        'src/legacy/ConfirmModal.tsx',
        430,
        fixedCharMeasure,
      ).prefix,
    ).toBe('ConfirmModal.tsx → ')
    expect(
      fitSmartPathParts(
        'src/modules/workspace/dialogs/DiscardConfirmDialog.tsx',
        'src/legacy/ConfirmModal.tsx',
        400,
        fixedCharMeasure,
      ).prefix,
    ).toBe('… → ')
    expect(crossDir.candidates[crossDir.candidates.length - 1]).toBe('')
  })

  it('falls back to full candidate prefix when availableWidthPx <= 0', () => {
    expect(
      fitSmartPathParts(
        'src/modules/workspace/DiscardConfirmDialog.tsx',
        null,
        0,
        fixedCharMeasure,
      ),
    ).toEqual({
      prefix: 'src/modules/workspace/',
      fileName: 'DiscardConfirmDialog.tsx',
      fullDisplay: 'src/modules/workspace/DiscardConfirmDialog.tsx',
    })
  })
})
