import { describe, expect, it } from 'vitest'
import type { FileDiff } from '@/lib/tauri'
import {
  buildSplitRows,
  buildUnifiedRows,
  computeWordDiff,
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
