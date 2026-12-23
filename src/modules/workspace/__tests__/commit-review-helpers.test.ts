import { describe, expect, it } from 'vitest'
import type { CommitFileChange, FileDiff } from '@/lib/tauri'
import {
  activeFileIndexAt,
  autoCollapseReason,
  buildReviewRows,
  computeDefaultExpandedPaths,
  isGeneratedPath,
  parseCommitBodyBlocks,
  resolveReviewFileStep,
  type FileDiffState,
} from '../commit-review-helpers'

function makeFile(
  path: string,
  overrides: Partial<CommitFileChange> = {},
): CommitFileChange {
  return {
    path,
    origPath: null,
    status: 'M',
    additions: 10,
    deletions: 2,
    ...overrides,
  }
}

function makeDiff(path: string, overrides: Partial<FileDiff> = {}): FileDiff {
  return {
    path,
    origPath: null,
    staged: false,
    isUntracked: false,
    isBinary: false,
    tooLarge: false,
    byteSize: 256,
    additions: 1,
    deletions: 1,
    fileHeader: `diff --git a/${path} b/${path}\n`,
    hunks: [
      {
        id: 'hunk-0',
        header: '@@ -1,2 +1,2 @@',
        oldStart: 1,
        oldLines: 2,
        newStart: 1,
        newLines: 2,
        rawPatch: '@@ -1,2 +1,2 @@\n a\n-b\n+c\n',
        lines: [
          { kind: 'context', oldLine: 1, newLine: 1, content: 'a' },
          { kind: 'delete', oldLine: 2, newLine: null, content: 'b' },
          { kind: 'add', oldLine: null, newLine: 2, content: 'c' },
        ],
      },
    ],
    ...overrides,
  }
}

describe('isGeneratedPath', () => {
  it('detects lockfiles, minified bundles, snapshots, and build directories', () => {
    expect(isGeneratedPath('package-lock.json')).toBe(true)
    expect(isGeneratedPath('src-tauri/Cargo.lock')).toBe(true)
    expect(isGeneratedPath('web/assets/app.min.js')).toBe(true)
    expect(isGeneratedPath('tests/__snapshots__/view.test.ts.snap')).toBe(true)
    expect(isGeneratedPath('dist/index.js')).toBe(true)
    expect(isGeneratedPath('packages/ui/build/chunk.css')).toBe(true)
    expect(isGeneratedPath('coverage/lcov.info')).toBe(true)
  })

  it('does not treat regular source files as generated', () => {
    expect(isGeneratedPath('src/App.tsx')).toBe(false)
    expect(isGeneratedPath('src-tauri/build.rs')).toBe(false)
    expect(isGeneratedPath('src/modules/workspace/CommitReviewPane.tsx')).toBe(false)
  })
})

describe('autoCollapseReason & computeDefaultExpandedPaths', () => {
  it('classifies binary, generated, large, and many-files in priority order', () => {
    expect(
      autoCollapseReason(makeFile('assets/font.woff2', { additions: null, deletions: null }), 1),
    ).toBe('binary')

    // 光栅图片虽然 numstat 为 null，但走图片对比画布而不视为死二进制
    expect(
      autoCollapseReason(makeFile('assets/icon.png', { additions: null, deletions: null }), 1),
    ).toBeNull()
    expect(
      autoCollapseReason(makeFile('assets/icon.png', { additions: null, deletions: null }), 16),
    ).toBe('many-files')

    expect(
      autoCollapseReason(makeFile('package-lock.json', { additions: 500, deletions: 10 }), 20),
    ).toBe('generated')

    expect(
      autoCollapseReason(makeFile('src/big.ts', { additions: 200, deletions: 101 }), 1),
    ).toBe('large')
    expect(
      autoCollapseReason(makeFile('src/edge.ts', { additions: 200, deletions: 100 }), 1),
    ).toBeNull()

    expect(autoCollapseReason(makeFile('src/normal.ts'), 16)).toBe('many-files')
    expect(autoCollapseReason(makeFile('src/normal.ts'), 15)).toBeNull()
  })

  it('expands only normal files under thresholds by default', () => {
    const files = [
      makeFile('src/App.tsx'),
      makeFile('package-lock.json', { additions: 800, deletions: 20 }),
      makeFile('assets/logo.png', { additions: null, deletions: null }),
    ]
    const expanded = computeDefaultExpandedPaths(files)
    expect(Array.from(expanded)).toEqual(['src/App.tsx', 'assets/logo.png'])
  })
})

describe('buildReviewRows', () => {
  it('emits only file-header for collapsed files and never emits code or notice rows', () => {
    const files = [makeFile('package-lock.json'), makeFile('src/App.tsx')]
    const diffs = new Map<string, FileDiffState>([
      ['src/App.tsx', { status: 'ready', diff: makeDiff('src/App.tsx') }],
    ])

    const { rows, fileHeaderIndexes } = buildReviewRows({
      commitHash: 'abc1234',
      files,
      expanded: new Set(['src/App.tsx']),
      diffs,
      mode: 'unified',
    })

    expect(fileHeaderIndexes).toEqual([0, 2])
    expect(rows[0]).toMatchObject({
      type: 'file-header',
      fileIndex: 0,
      expanded: false,
      collapseReason: 'generated',
      isLastInFile: true,
    })
    expect(rows[1]).toEqual({ type: 'file-gap', key: 'gap:abc1234:0:M:package-lock.json' })
    expect(rows[2]).toMatchObject({
      type: 'file-header',
      fileIndex: 1,
      expanded: true,
      isLastInFile: false,
    })
  })

  it('returns empty rows and indexes when there are no files', () => {
    const emptyRes = buildReviewRows({
      commitHash: 'empty1',
      files: [],
      expanded: new Set(),
      diffs: new Map(),
      mode: 'unified',
    })
    expect(emptyRes.rows).toEqual([])
    expect(emptyRes.fileHeaderIndexes).toEqual([])
    expect(emptyRes.fileEndIndexes).toEqual([])
  })

  it('handles loading, error, binary, tooLarge, empty, unified, and split states', () => {
    const files = [
      makeFile('a.ts'),
      makeFile('b.ts'),
      makeFile('c.bin', { additions: null, deletions: null }),
      makeFile('d.ts'),
      makeFile('e.ts'),
      makeFile('f.ts'),
    ]
    const diffs = new Map<string, FileDiffState>([
      ['b.ts', { status: 'error', message: 'timeout' }],
      ['d.ts', { status: 'ready', diff: makeDiff('d.ts', { tooLarge: true, byteSize: 2048 }) }],
      ['e.ts', { status: 'ready', diff: makeDiff('e.ts', { hunks: [] }) }],
      ['f.ts', { status: 'ready', diff: makeDiff('f.ts') }],
    ])
    const expanded = new Set(files.map((f) => f.path))

    const unifiedRes = buildReviewRows({
      commitHash: 'h1',
      files,
      expanded,
      diffs,
      mode: 'unified',
    })

    const notices = unifiedRes.rows.filter((r) => r.type === 'notice')
    expect(notices.map((n) => (n.type === 'notice' ? n.notice : null))).toEqual([
      'loading',
      'error',
      'binary',
      'too-large',
      'empty',
    ])

    const fUnified = unifiedRes.rows.filter(
      (r) => (r.type === 'hunk-header' || r.type === 'line') && r.fileIndex === 5,
    )
    expect(fUnified.map((r) => r.type)).toEqual([
      'hunk-header',
      'line',
      'line',
      'line',
    ])
    expect(fUnified[fUnified.length - 1]).toMatchObject({ isLastInFile: true })

    const splitRes = buildReviewRows({
      commitHash: 'h1',
      files: [files[5]],
      expanded: new Set(['f.ts']),
      diffs,
      mode: 'split',
    })
    const fSplit = splitRes.rows.filter(
      (r) => r.type === 'hunk-header' || r.type === 'split-line',
    )
    expect(fSplit.map((r) => r.type)).toEqual([
      'hunk-header',
      'split-line',
      'split-line',
    ])
    expect(fSplit[fSplit.length - 1]).toMatchObject({ isLastInFile: true })
  })

  it('uses image-preview row for images and falls back to diff when SVG is in source mode', () => {
    const files = [makeFile('logo.svg', { additions: 5, deletions: 2 })]
    const diffs = new Map<string, FileDiffState>([
      ['logo.svg', { status: 'ready', diff: makeDiff('logo.svg') }],
    ])

    const previewRes = buildReviewRows({
      commitHash: 'h2',
      files,
      expanded: new Set(['logo.svg']),
      diffs,
      mode: 'unified',
    })
    expect(previewRes.rows.some((r) => r.type === 'image-preview')).toBe(true)

    const sourceRes = buildReviewRows({
      commitHash: 'h2',
      files,
      expanded: new Set(['logo.svg']),
      svgSourcePaths: new Set(['logo.svg']),
      diffs,
      mode: 'unified',
    })
    expect(sourceRes.rows.some((r) => r.type === 'image-preview')).toBe(false)
    expect(sourceRes.rows.some((r) => r.type === 'line')).toBe(true)
  })
})

describe('activeFileIndexAt', () => {
  it('returns -1 when empty or above the first file header, and resolves active index inside files', () => {
    expect(activeFileIndexAt([], 0)).toBe(-1)
    const headers = [0, 9, 24]
    expect(activeFileIndexAt(headers, -1)).toBe(-1)
    expect(activeFileIndexAt(headers, 0)).toBe(0)
    expect(activeFileIndexAt(headers, 8)).toBe(0)
    expect(activeFileIndexAt(headers, 9)).toBe(1)
    expect(activeFileIndexAt(headers, 23)).toBe(1)
    expect(activeFileIndexAt(headers, 24)).toBe(2)
    expect(activeFileIndexAt(headers, 100)).toBe(2)
  })
})

describe('parseCommitBodyBlocks', () => {
  it('returns empty list for blank bodies and splits paragraphs and bullet lists', () => {
    expect(parseCommitBodyBlocks('')).toEqual([])
    expect(parseCommitBodyBlocks('  \n\r\n  ')).toEqual([])

    const mixed = [
      'First paragraph line 1',
      'First paragraph line 2',
      '',
      '- item one',
      '* item two',
      '• item three',
      '',
      'Closing note',
    ].join('\r\n')

    expect(parseCommitBodyBlocks(mixed)).toEqual([
      { type: 'paragraph', text: 'First paragraph line 1\nFirst paragraph line 2' },
      { type: 'list', items: ['item one', 'item two', 'item three'] },
      { type: 'paragraph', text: 'Closing note' },
    ])
  })
})

describe('resolveReviewFileStep', () => {
  it('returns null when there are no files', () => {
    expect(
      resolveReviewFileStep({
        fileStarts: [],
        scrollTop: 0,
        lockedFileIndex: null,
        delta: 1,
      }),
    ).toBeNull()
    expect(
      resolveReviewFileStep({
        fileStarts: [],
        scrollTop: 120,
        lockedFileIndex: null,
        delta: -1,
      }),
    ).toBeNull()
  })

  it('steps down from commit header through all files and stops at the last file', () => {
    const fileStarts = [160, 224, 288]

    expect(
      resolveReviewFileStep({ fileStarts, scrollTop: 0, lockedFileIndex: null, delta: 1 }),
    ).toEqual({ kind: 'file', fileIndex: 0 })

    expect(
      resolveReviewFileStep({ fileStarts, scrollTop: 160, lockedFileIndex: 0, delta: 1 }),
    ).toEqual({ kind: 'file', fileIndex: 1 })

    expect(
      resolveReviewFileStep({ fileStarts, scrollTop: 224, lockedFileIndex: 1, delta: 1 }),
    ).toEqual({ kind: 'file', fileIndex: 2 })

    expect(
      resolveReviewFileStep({ fileStarts, scrollTop: 288, lockedFileIndex: 2, delta: 1 }),
    ).toBeNull()
  })

  it('steps up back to top from the first file or midway inside commit header', () => {
    const fileStarts = [160, 224, 288]

    expect(
      resolveReviewFileStep({ fileStarts, scrollTop: 160, lockedFileIndex: 0, delta: -1 }),
    ).toEqual({ kind: 'top' })

    expect(
      resolveReviewFileStep({ fileStarts, scrollTop: 80, lockedFileIndex: null, delta: -1 }),
    ).toEqual({ kind: 'top' })

    expect(
      resolveReviewFileStep({ fileStarts, scrollTop: 0, lockedFileIndex: null, delta: -1 }),
    ).toBeNull()
  })

  it('steps sequentially through bottom-clamped short or collapsed files using lockedFileIndex', () => {
    // Viewport maxScrollTop clamped at 200 even though files 1 and 2 start at 224 and 288
    const fileStarts = [160, 224, 288]

    expect(
      resolveReviewFileStep({ fileStarts, scrollTop: 200, lockedFileIndex: 1, delta: 1 }),
    ).toEqual({ kind: 'file', fileIndex: 2 })

    expect(
      resolveReviewFileStep({ fileStarts, scrollTop: 200, lockedFileIndex: 2, delta: 1 }),
    ).toBeNull()

    expect(
      resolveReviewFileStep({ fileStarts, scrollTop: 200, lockedFileIndex: 2, delta: -1 }),
    ).toEqual({ kind: 'file', fileIndex: 1 })
  })

  it('steps from scrollTop position when scrolled inside an expanded file without lockedFileIndex', () => {
    const fileStarts = [160, 224, 800]

    expect(
      resolveReviewFileStep({ fileStarts, scrollTop: 450, lockedFileIndex: null, delta: 1 }),
    ).toEqual({ kind: 'file', fileIndex: 2 })

    expect(
      resolveReviewFileStep({ fileStarts, scrollTop: 450, lockedFileIndex: null, delta: -1 }),
    ).toEqual({ kind: 'file', fileIndex: 0 })
  })
})
