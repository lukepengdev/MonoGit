import { describe, expect, it } from 'vitest'
import type { FileDiff, RepoStatus, StatusFile } from '@/lib/tauri'
import {
  autoCollapseChangeReason,
  buildChangesReviewRows,
  buildScopedChangeFiles,
  changeFileKey,
  changeFileSignature,
  isChangeFileExpanded,
  resolveChangeFileStats,
  resolveNextActiveChangeIndex,
  sumStatusStats,
} from '../changes-review-helpers'
import type { FileDiffState } from '../commit-review-helpers'

function makeStatusFile(
  path: string,
  overrides: Partial<StatusFile> = {},
): StatusFile {
  return {
    path,
    origPath: null,
    status: 'M',
    staged: false,
    headOid: 'head-1',
    indexOid: 'idx-1',
    worktreeStamp: '100-50',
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

function makeStatus(overrides: Partial<RepoStatus> = {}): RepoStatus {
  return {
    branch: 'main',
    isDetached: false,
    isInitialCommit: false,
    isMerging: false,
    mergeHead: null,
    mergeMessage: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    ...overrides,
  }
}

describe('changeFileKey & changeFileSignature', () => {
  it('differentiates staged and unstaged entries with the same path', () => {
    const staged = makeStatusFile('src/App.tsx', { staged: true })
    const unstaged = makeStatusFile('src/App.tsx', { staged: false })
    expect(changeFileKey(staged)).toBe('staged:src/App.tsx')
    expect(changeFileKey(unstaged)).toBe('unstaged:src/App.tsx')
    expect(changeFileKey(staged)).not.toBe(changeFileKey(unstaged))
  })

  it('changes signature when worktreeStamp, indexOid, or status changes', () => {
    const base = makeStatusFile('src/App.tsx')
    const edited = makeStatusFile('src/App.tsx', { worktreeStamp: '200-64' })
    const reindexed = makeStatusFile('src/App.tsx', { indexOid: 'idx-2' })
    const statusChanged = makeStatusFile('src/App.tsx', { status: 'D' })

    expect(changeFileSignature(base)).not.toBe(changeFileSignature(edited))
    expect(changeFileSignature(base)).not.toBe(changeFileSignature(reindexed))
    expect(changeFileSignature(base)).not.toBe(changeFileSignature(statusChanged))
  })
})

describe('buildScopedChangeFiles', () => {
  it('returns null-safe lists and orders conflicts first in unstaged/all scopes', () => {
    expect(buildScopedChangeFiles(null, 'all')).toEqual([])

    const status = makeStatus({
      staged: [makeStatusFile('src/staged.ts', { staged: true })],
      unstaged: [
        makeStatusFile('src/normal.ts', { status: 'M' }),
        makeStatusFile('src/conflict.ts', { status: 'U' }),
        makeStatusFile('notes.txt', { status: '?' }),
      ],
    })

    expect(buildScopedChangeFiles(status, 'staged').map((f) => f.path)).toEqual(['src/staged.ts'])
    expect(buildScopedChangeFiles(status, 'unstaged').map((f) => f.path)).toEqual([
      'src/conflict.ts',
      'src/normal.ts',
      'notes.txt',
    ])
    expect(buildScopedChangeFiles(status, 'all').map(changeFileKey)).toEqual([
      'staged:src/staged.ts',
      'unstaged:src/conflict.ts',
      'unstaged:src/normal.ts',
      'unstaged:notes.txt',
    ])
  })
})

describe('resolveNextActiveChangeIndex', () => {
  it('keeps matching key, prioritizes remaining conflicts, clamps index, and handles empty list', () => {
    const f1 = makeStatusFile('src/a.ts', { staged: true })
    const f2 = makeStatusFile('src/b.ts', { status: 'U' })
    const f3 = makeStatusFile('src/c.ts')

    expect(
      resolveNextActiveChangeIndex({
        files: [],
        activeKey: 'unstaged:src/a.ts',
        prevIndex: 1,
      }),
    ).toBe(-1)

    expect(
      resolveNextActiveChangeIndex({
        files: [f1, f2, f3],
        activeKey: 'unstaged:src/c.ts',
        prevIndex: 0,
      }),
    ).toBe(2)

    expect(
      resolveNextActiveChangeIndex({
        files: [f1, f2, f3],
        activeKey: 'unstaged:missing.ts',
        prevIndex: 0,
        prevWasConflict: true,
      }),
    ).toBe(1)

    expect(
      resolveNextActiveChangeIndex({
        files: [f1, f3],
        activeKey: 'unstaged:removed.ts',
        prevIndex: 5,
      }),
    ).toBe(1)
  })
})

describe('autoCollapseChangeReason & isChangeFileExpanded', () => {
  it('classifies generated files and >15 file lists, and honors user overrides', () => {
    const lock = makeStatusFile('package-lock.json')
    const normal = makeStatusFile('src/App.tsx')

    expect(autoCollapseChangeReason(lock, 1)).toBe('generated')
    expect(autoCollapseChangeReason(normal, 15)).toBeNull()
    expect(autoCollapseChangeReason(normal, 16)).toBe('many-files')

    const overrides = new Map<string, boolean>([
      [changeFileKey(lock), true],
      [changeFileKey(normal), false],
    ])
    expect(isChangeFileExpanded(lock, 1, overrides)).toBe(true)
    expect(isChangeFileExpanded(normal, 1, overrides)).toBe(false)
  })
})

describe('buildChangesReviewRows', () => {
  it('handles collapsed headers, conflict banners, images, SVG source override, and diff notices', () => {
    const lock = makeStatusFile('package-lock.json')
    const conflict = makeStatusFile('src/conflict.ts', { status: 'U' })
    const png = makeStatusFile('assets/logo.png')
    const svg = makeStatusFile('assets/icon.svg')
    const errFile = makeStatusFile('src/err.ts')
    const binFile = makeStatusFile('assets/font.woff2')
    const largeFile = makeStatusFile('src/big.ts')
    const emptyFile = makeStatusFile('src/empty.ts')
    const codeFile = makeStatusFile('src/main.ts', { staged: true })
    const loadingFile = makeStatusFile('src/loading.ts')

    const files = [
      lock,
      conflict,
      png,
      svg,
      errFile,
      binFile,
      largeFile,
      emptyFile,
      codeFile,
      loadingFile,
    ]

    const diffs = new Map<string, FileDiffState>([
      [changeFileKey(conflict), { status: 'ready', diff: makeDiff('src/conflict.ts', { hunks: [] }) }],
      [changeFileKey(svg), { status: 'ready', diff: makeDiff('assets/icon.svg') }],
      [changeFileKey(errFile), { status: 'error', message: 'git failed' }],
      [changeFileKey(binFile), { status: 'ready', diff: makeDiff('assets/font.woff2', { isBinary: true, hunks: [] }) }],
      [changeFileKey(largeFile), { status: 'ready', diff: makeDiff('src/big.ts', { tooLarge: true, byteSize: 2048, hunks: [] }) }],
      [changeFileKey(emptyFile), { status: 'ready', diff: makeDiff('src/empty.ts', { hunks: [] }) }],
      [changeFileKey(codeFile), { status: 'ready', diff: makeDiff('src/main.ts', { staged: true }) }],
    ])

    const unified = buildChangesReviewRows({
      scopeKey: 'repo\0all',
      files,
      expandedOverrides: new Map(),
      svgSourceKeys: new Set([changeFileKey(svg)]),
      diffs,
      mode: 'unified',
    })

    expect(unified.fileHeaderIndexes).toHaveLength(files.length)
    expect(unified.fileEndIndexes).toHaveLength(files.length)
    expect(unified.rows[unified.rows.length - 1]).toEqual({ type: 'end', key: 'end:repo\0all' })

    // Collapsed lockfile emits only header + file-gap
    expect(unified.rows[0]).toMatchObject({
      type: 'file-header',
      fileIndex: 0,
      expanded: false,
      collapseReason: 'generated',
      isLastInFile: true,
    })
    expect(unified.rows[1].type).toBe('file-gap')

    // Conflict emits header -> conflict-banner -> empty notice
    const conflictIdx = unified.fileHeaderIndexes[1]
    expect(unified.rows[conflictIdx + 1]).toMatchObject({
      type: 'conflict-banner',
      fileIndex: 1,
      isLastInFile: false,
    })
    expect(unified.rows[conflictIdx + 2]).toMatchObject({
      type: 'notice',
      fileIndex: 1,
      notice: 'empty',
    })

    // PNG emits image-preview, SVG with source override emits hunk + code lines
    expect(unified.rows[unified.fileHeaderIndexes[2] + 1]).toMatchObject({
      type: 'image-preview',
      fileIndex: 2,
    })
    const svgIdx = unified.fileHeaderIndexes[3]
    expect(unified.rows[svgIdx + 1]).toMatchObject({
      type: 'hunk-header',
      fileIndex: 3,
    })

    // Notices for error, binary, too-large, empty, and loading
    expect(unified.rows[unified.fileHeaderIndexes[4] + 1]).toMatchObject({
      type: 'notice',
      notice: 'error',
      errorMessage: 'git failed',
    })
    expect(unified.rows[unified.fileHeaderIndexes[5] + 1]).toMatchObject({
      type: 'notice',
      notice: 'binary',
    })
    expect(unified.rows[unified.fileHeaderIndexes[6] + 1]).toMatchObject({
      type: 'notice',
      notice: 'too-large',
      byteSize: 2048,
    })
    expect(unified.rows[unified.fileHeaderIndexes[7] + 1]).toMatchObject({
      type: 'notice',
      notice: 'empty',
    })
    expect(unified.rows[unified.fileHeaderIndexes[9] + 1]).toMatchObject({
      type: 'notice',
      notice: 'loading',
    })

    // Split mode carries hunk object and split-line rows
    const split = buildChangesReviewRows({
      scopeKey: 'repo\0all',
      files: [codeFile],
      expandedOverrides: new Map(),
      diffs,
      mode: 'split',
    })
    expect(split.rows[1]).toMatchObject({
      type: 'hunk-header',
      hunk: makeDiff('src/main.ts').hunks[0],
    })
    expect(split.rows[2]).toMatchObject({
      type: 'split-line',
    })
  })
})

describe('sumStatusStats & resolveChangeFileStats', () => {
  it('sums additions and deletions across status files safely', () => {
    expect(sumStatusStats([])).toEqual({ additions: 0, deletions: 0 })
    expect(
      sumStatusStats([
        makeStatusFile('src/a.ts', { additions: 5, deletions: 2 }),
        makeStatusFile('assets/logo.png', { additions: null, deletions: null }),
        makeStatusFile('src/b.ts', { additions: undefined, deletions: 3 }),
        makeStatusFile('src/c.ts', { additions: 4, deletions: undefined }),
      ]),
    ).toEqual({ additions: 9, deletions: 5 })
  })

  it('prefers ready non-large diff stats, hides binary stats, and falls back to StatusFile stats', () => {
    const fileWithStats = makeStatusFile('src/a.ts', { additions: 10, deletions: 4 })
    const fileWithoutStats = makeStatusFile('src/b.ts')
    const fileWithZero = makeStatusFile('src/empty.txt', { additions: 0, deletions: 0 })

    // 未加载 Diff 时回退到 StatusFile 统计
    expect(resolveChangeFileStats(fileWithStats)).toEqual({ additions: 10, deletions: 4 })
    expect(resolveChangeFileStats(fileWithStats, { status: 'loading' })).toEqual({
      additions: 10,
      deletions: 4,
    })
    expect(resolveChangeFileStats(fileWithoutStats)).toBeNull()
    expect(resolveChangeFileStats(fileWithZero)).toEqual({ additions: 0, deletions: 0 })

    // 已加载正常 Diff 优先于 StatusFile 统计
    expect(
      resolveChangeFileStats(fileWithStats, {
        status: 'ready',
        diff: makeDiff('src/a.ts', { additions: 12, deletions: 6 }),
      }),
    ).toEqual({ additions: 12, deletions: 6 })

    // 二进制 Diff 返回 null（即使 StatusFile 曾带数值）
    expect(
      resolveChangeFileStats(fileWithStats, {
        status: 'ready',
        diff: makeDiff('src/a.ts', { isBinary: true, additions: 0, deletions: 0, hunks: [] }),
      }),
    ).toBeNull()

    // tooLarge 的 Diff 回退至 StatusFile 统计（或 null）
    expect(
      resolveChangeFileStats(fileWithStats, {
        status: 'ready',
        diff: makeDiff('src/a.ts', { tooLarge: true, additions: 0, deletions: 0, hunks: [] }),
      }),
    ).toEqual({ additions: 10, deletions: 4 })
    expect(
      resolveChangeFileStats(fileWithoutStats, {
        status: 'ready',
        diff: makeDiff('src/b.ts', { tooLarge: true, additions: 0, deletions: 0, hunks: [] }),
      }),
    ).toBeNull()
  })
})
