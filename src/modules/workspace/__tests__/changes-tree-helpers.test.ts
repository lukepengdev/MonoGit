import { describe, expect, it } from 'vitest'
import type { StatusFile } from '@/lib/tauri'
import {
  buildCompressedDirTree,
  collectStashablePaths,
  computeRangeSelection,
  countChangesStatusFilters,
  filterStatusFiles,
  flattenChangesRows,
  partitionDiscardFiles,
  pruneSelectionKeys,
} from '../changes-tree-helpers'

function makeFile(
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
    additions: 2,
    deletions: 1,
    ...overrides,
  }
}

describe('changes-tree-helpers', () => {
  it('filters by path query, origPath, and status filter', () => {
    const staged = [
      makeFile('src/new.ts', { staged: true, status: 'A' }),
      makeFile('docs/old.md', { staged: true, status: 'D' }),
    ]
    const unstaged = [
      makeFile('src/app.tsx', { status: 'M' }),
      makeFile('src/renamed.ts', { status: 'R', origPath: 'src/legacyName.ts' }),
      makeFile('notes/todo.txt', { status: '?' }),
      makeFile('src/conflict.ts', { status: 'U' }),
    ]

    const byLegacyName = filterStatusFiles(staged, unstaged, 'LEGACY', 'all')
    expect(byLegacyName.staged).toHaveLength(0)
    expect(byLegacyName.unstaged.map((f) => f.path)).toEqual(['src/renamed.ts'])

    const onlyStaged = filterStatusFiles(staged, unstaged, '', 'staged')
    expect(onlyStaged.staged).toHaveLength(2)
    expect(onlyStaged.unstaged).toHaveLength(0)

    const onlyConflicts = filterStatusFiles(staged, unstaged, '', 'conflict')
    expect(onlyConflicts.unstaged.map((f) => f.path)).toEqual(['src/conflict.ts'])

    const onlyUntracked = filterStatusFiles(staged, unstaged, '', 'untracked')
    expect(onlyUntracked.unstaged.map((f) => f.path)).toEqual(['notes/todo.txt'])

    const counts = countChangesStatusFilters(staged, unstaged, '')
    expect(counts).toEqual({
      all: 6,
      conflict: 1,
      modified: 2,
      untracked: 1,
      added: 1,
      deleted: 1,
      staged: 2,
    })
  })

  it('compresses single-child folder chains cleanly', () => {
    const files = [
      makeFile('src/modules/workspace/DiffViewerPane.tsx', { additions: 10, deletions: 4 }),
      makeFile('src/modules/workspace/ChangesListPane.tsx', { additions: 5, deletions: 2 }),
      makeFile('src/modules/overview/OverviewView.tsx', { additions: 1, deletions: 0 }),
      makeFile('README.md', { additions: 2, deletions: 0 }),
    ]

    const tree = buildCompressedDirTree(files)
    expect(tree.files.map((f) => f.path)).toEqual(['README.md'])
    // Root has single child 'src', which splits into 'overview' and 'workspace' -> stops before branching
    expect(tree.subDirs).toHaveLength(1)
    const srcModules = tree.subDirs[0]
    expect(srcModules.displayName).toBe('src/modules')
    expect(srcModules.dirPath).toBe('src/modules')
    expect(srcModules.fileCount).toBe(3)
    expect(srcModules.subDirs.map((d) => d.displayName)).toEqual(['overview', 'workspace'])
  })

  it('flattens compressed tree rows and respects collapsedDirs', () => {
    const staged = [makeFile('src/a.ts', { staged: true })]
    const unstaged = [makeFile('src/deep/dir/b.ts'), makeFile('src/deep/dir/c.ts')]

    const rowsExpanded = flattenChangesRows({
      staged,
      unstaged,
      viewMode: 'tree',
      stagedCollapsed: false,
      unstagedCollapsed: false,
      collapsedDirs: new Set(),
      stagedStats: { additions: 2, deletions: 1 },
      unstagedStats: { additions: 4, deletions: 2 },
    })

    expect(rowsExpanded.map((r) => r.type)).toEqual([
      'header',
      'dir',
      'file',
      'header',
      'dir',
      'file',
      'file',
    ])
    const unstagedDir = rowsExpanded[4]
    expect(unstagedDir.type).toBe('dir')
    if (unstagedDir.type === 'dir') {
      expect(unstagedDir.displayName).toBe('src/deep/dir')
      expect(unstagedDir.fileCount).toBe(2)
    }

    const rowsCollapsed = flattenChangesRows({
      staged,
      unstaged,
      viewMode: 'tree',
      stagedCollapsed: false,
      unstagedCollapsed: false,
      collapsedDirs: new Set(['unstaged:src/deep/dir']),
      stagedStats: { additions: 2, deletions: 1 },
      unstagedStats: { additions: 4, deletions: 2 },
    })
    expect(rowsCollapsed.map((r) => r.type)).toEqual(['header', 'dir', 'file', 'header', 'dir'])
  })

  it('computes Shift range selection and prunes stale selection keys', () => {
    const order = ['u:a', 'u:b', 'u:c', 'u:d']
    const selected = computeRangeSelection(order, 'u:b', 'u:d', new Set(['s:0']))
    expect(Array.from(selected)).toEqual(['s:0', 'u:b', 'u:c', 'u:d'])

    const pruned = pruneSelectionKeys(selected, new Set(['u:b', 'u:d']))
    expect(Array.from(pruned)).toEqual(['u:b', 'u:d'])
  })

  it('collects stashable paths with origPath and partitions discardable files safely', () => {
    const files = [
      makeFile('src/renamed.ts', { status: 'R', origPath: 'src/old.ts' }),
      makeFile('src/untracked.ts', { status: '?' }),
      makeFile('src/conflict.ts', { status: 'U' }),
      makeFile('src/staged.ts', { status: 'M', staged: true }),
    ]

    expect(collectStashablePaths(files)).toEqual([
      'src/old.ts',
      'src/renamed.ts',
      'src/untracked.ts',
      'src/staged.ts',
    ])

    expect(partitionDiscardFiles(files)).toEqual({
      trackedPaths: ['src/renamed.ts'],
      untrackedPaths: ['src/untracked.ts'],
    })
  })
})
