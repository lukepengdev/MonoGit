import type { StatusFile } from '@/lib/tauri'
import { changeFileKey, type LineDiffStats } from './changes-review-helpers'

export type ChangesViewMode = 'flat' | 'tree'

export type ChangesStatusFilter =
  | 'all'
  | 'conflict'
  | 'modified'
  | 'untracked'
  | 'added'
  | 'deleted'
  | 'staged'

export const CHANGES_STATUS_FILTERS: readonly ChangesStatusFilter[] = [
  'all',
  'conflict',
  'modified',
  'untracked',
  'added',
  'deleted',
  'staged',
]

export interface ChangesDirNode {
  /** 目录相对路径（无首尾斜杠） */
  dirPath: string
  /** 经单子目录压缩后的展示名称 */
  displayName: string
  subDirs: ChangesDirNode[]
  files: StatusFile[]
  fileCount: number
  additions: number
  deletions: number
}

export type ChangesFlatRow =
  | {
      type: 'header'
      key: string
      group: 'staged' | 'unstaged'
      count: number
      additions: number
      deletions: number
      collapsed: boolean
    }
  | {
      type: 'dir'
      key: string
      group: 'staged' | 'unstaged'
      dirPath: string
      displayName: string
      depth: number
      fileCount: number
      additions: number
      deletions: number
      collapsed: boolean
      files: StatusFile[]
    }
  | {
      type: 'file'
      key: string
      fileKey: string
      file: StatusFile
      depth: number
      insideTree: boolean
    }

function matchesStatusFilter(
  file: StatusFile,
  filter: ChangesStatusFilter,
): boolean {
  switch (filter) {
    case 'all':
      return true
    case 'staged':
      return file.staged
    case 'conflict':
      return !file.staged && file.status === 'U'
    case 'modified':
      return file.status === 'M' || file.status === 'R' || file.status === 'C'
    case 'untracked':
      return !file.staged && file.status === '?'
    case 'added':
      return file.status === 'A'
    case 'deleted':
      return file.status === 'D'
  }
}

function matchesPathQuery(file: StatusFile, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true
  if (file.path.toLowerCase().includes(normalizedQuery)) return true
  if (file.origPath && file.origPath.toLowerCase().includes(normalizedQuery)) return true
  return false
}

/** 按路径关键字与状态筛选工作区变更列表 */
export function filterStatusFiles(
  staged: readonly StatusFile[],
  unstaged: readonly StatusFile[],
  query: string,
  statusFilter: ChangesStatusFilter,
): { staged: StatusFile[]; unstaged: StatusFile[] } {
  const normalizedQuery = query.trim().toLowerCase()
  const filterList = (list: readonly StatusFile[]) =>
    list.filter(
      (file) => matchesPathQuery(file, normalizedQuery) && matchesStatusFilter(file, statusFilter),
    )

  return {
    staged: filterList(staged),
    unstaged: statusFilter === 'staged' ? [] : filterList(unstaged),
  }
}

/** 统计状态筛选各维度命中数量（基于当前关键字过滤或全量列表） */
export function countChangesStatusFilters(
  staged: readonly StatusFile[],
  unstaged: readonly StatusFile[],
  query = '',
): Record<ChangesStatusFilter, number> {
  const normalizedQuery = query.trim().toLowerCase()
  const all = [...staged, ...unstaged].filter((file) =>
    matchesPathQuery(file, normalizedQuery),
  )

  const counts: Record<ChangesStatusFilter, number> = {
    all: all.length,
    conflict: 0,
    modified: 0,
    untracked: 0,
    added: 0,
    deleted: 0,
    staged: 0,
  }

  for (const file of all) {
    if (file.staged) counts.staged += 1
    if (!file.staged && file.status === 'U') counts.conflict += 1
    if (file.status === 'M' || file.status === 'R' || file.status === 'C') counts.modified += 1
    if (!file.staged && file.status === '?') counts.untracked += 1
    if (file.status === 'A') counts.added += 1
    if (file.status === 'D') counts.deleted += 1
  }

  return counts
}

interface MutableDirNode {
  segment: string
  dirPath: string
  children: Map<string, MutableDirNode>
  files: StatusFile[]
}

function finalizeTreeNode(node: MutableDirNode): ChangesDirNode {
  const sortedChildren = Array.from(node.children.values())
    .sort((a, b) => a.segment.localeCompare(b.segment))
    .map(finalizeTreeNode)

  const sortedFiles = [...node.files].sort((a, b) => a.path.localeCompare(b.path))

  // 单子目录路径压缩：当前目录无直属文件且只有一个子目录时合并展示名称
  if (node.dirPath !== '' && sortedFiles.length === 0 && sortedChildren.length === 1) {
    const onlyChild = sortedChildren[0]
    return {
      ...onlyChild,
      displayName: `${node.segment}/${onlyChild.displayName}`,
    }
  }

  let fileCount = sortedFiles.length
  let additions = 0
  let deletions = 0
  for (const file of sortedFiles) {
    additions += file.additions ?? 0
    deletions += file.deletions ?? 0
  }
  for (const child of sortedChildren) {
    fileCount += child.fileCount
    additions += child.additions
    deletions += child.deletions
  }

  return {
    dirPath: node.dirPath,
    displayName: node.segment,
    subDirs: sortedChildren,
    files: sortedFiles,
    fileCount,
    additions,
    deletions,
  }
}

/** 将文件列表构造成按单子目录自动压缩的目录树（根节点代表仓库根目录） */
export function buildCompressedDirTree(files: readonly StatusFile[]): ChangesDirNode {
  const root: MutableDirNode = {
    segment: '',
    dirPath: '',
    children: new Map(),
    files: [],
  }

  for (const file of files) {
    const parts = file.path.split('/').filter(Boolean)
    if (parts.length <= 1) {
      root.files.push(file)
      continue
    }

    let current = root
    let accumPath = ''
    for (let i = 0; i < parts.length - 1; i += 1) {
      const segment = parts[i]
      accumPath = accumPath ? `${accumPath}/${segment}` : segment
      let child = current.children.get(segment)
      if (!child) {
        child = {
          segment,
          dirPath: accumPath,
          children: new Map(),
          files: [],
        }
        current.children.set(segment, child)
      }
      current = child
    }
    current.files.push(file)
  }

  return finalizeTreeNode(root)
}

/** 递归收集目录节点下的全部变更文件 */
export function collectDirFiles(node: ChangesDirNode): StatusFile[] {
  const out: StatusFile[] = []
  const visit = (cur: ChangesDirNode) => {
    for (const sub of cur.subDirs) visit(sub)
    for (const file of cur.files) out.push(file)
  }
  visit(node)
  return out
}

function appendTreeRows(input: {
  rows: ChangesFlatRow[]
  node: ChangesDirNode
  group: 'staged' | 'unstaged'
  depth: number
  collapsedDirs: ReadonlySet<string>
}) {
  const { rows, node, group, depth, collapsedDirs } = input

  for (const sub of node.subDirs) {
    const dirKey = `${group}:${sub.dirPath}`
    const collapsed = collapsedDirs.has(dirKey)
    rows.push({
      type: 'dir',
      key: `dir:${dirKey}`,
      group,
      dirPath: sub.dirPath,
      displayName: sub.displayName,
      depth,
      fileCount: sub.fileCount,
      additions: sub.additions,
      deletions: sub.deletions,
      collapsed,
      files: collectDirFiles(sub),
    })
    if (!collapsed) {
      appendTreeRows({
        rows,
        node: sub,
        group,
        depth: depth + 1,
        collapsedDirs,
      })
    }
  }

  for (const file of node.files) {
    const fileKey = changeFileKey(file)
    rows.push({
      type: 'file',
      key: fileKey,
      fileKey,
      file,
      depth,
      insideTree: true,
    })
  }
}

/** 展平已暂存与未暂存列表（支持平铺与压缩目录树模式）供虚拟滚动使用 */
export function flattenChangesRows(input: {
  staged: readonly StatusFile[]
  unstaged: readonly StatusFile[]
  viewMode: ChangesViewMode
  stagedCollapsed: boolean
  unstagedCollapsed: boolean
  collapsedDirs: ReadonlySet<string>
  stagedStats: LineDiffStats
  unstagedStats: LineDiffStats
}): ChangesFlatRow[] {
  const {
    staged,
    unstaged,
    viewMode,
    stagedCollapsed,
    unstagedCollapsed,
    collapsedDirs,
    stagedStats,
    unstagedStats,
  } = input
  const rows: ChangesFlatRow[] = []

  const appendGroup = (
    group: 'staged' | 'unstaged',
    files: readonly StatusFile[],
    stats: LineDiffStats,
    collapsed: boolean,
  ) => {
    if (files.length === 0) return
    rows.push({
      type: 'header',
      key: `header-${group}`,
      group,
      count: files.length,
      additions: stats.additions,
      deletions: stats.deletions,
      collapsed,
    })
    if (collapsed) return

    if (viewMode === 'flat') {
      for (const file of files) {
        const fileKey = changeFileKey(file)
        rows.push({
          type: 'file',
          key: fileKey,
          fileKey,
          file,
          depth: 0,
          insideTree: false,
        })
      }
      return
    }

    const tree = buildCompressedDirTree(files)
    appendTreeRows({
      rows,
      node: tree,
      group,
      depth: 0,
      collapsedDirs,
    })
  }

  appendGroup('staged', staged, stagedStats, stagedCollapsed)
  appendGroup('unstaged', unstaged, unstagedStats, unstagedCollapsed)
  return rows
}

/** 根据当前可见文件顺序计算 Shift 区间连选集合 */
export function computeRangeSelection(
  orderedKeys: readonly string[],
  anchorKey: string | null,
  targetKey: string,
  existing: ReadonlySet<string>,
): Set<string> {
  const targetIdx = orderedKeys.indexOf(targetKey)
  if (targetIdx === -1) return new Set(existing)

  const anchorIdx = anchorKey ? orderedKeys.indexOf(anchorKey) : -1
  if (anchorIdx === -1) {
    const next = new Set(existing)
    next.add(targetKey)
    return next
  }

  const start = Math.min(anchorIdx, targetIdx)
  const end = Math.max(anchorIdx, targetIdx)
  const next = new Set(existing)
  for (let i = start; i <= end; i += 1) {
    next.add(orderedKeys[i])
  }
  return next
}

/** 状态刷新后剔除已不存在的选中文件键 */
export function pruneSelectionKeys(
  selected: ReadonlySet<string>,
  validKeys: ReadonlySet<string>,
): Set<string> {
  if (selected.size === 0) return new Set()
  const next = new Set<string>()
  for (const key of selected) {
    if (validKeys.has(key)) {
      next.add(key)
    }
  }
  return next
}

/** 计算给定 StatusFile 列表用于储藏或丢弃的规范路径列表（含重命名原路径） */
export function collectStashablePaths(files: readonly StatusFile[]): string[] {
  const paths = new Set<string>()
  for (const file of files) {
    if (file.status === 'U') continue
    if (file.origPath) paths.add(file.origPath)
    paths.add(file.path)
  }
  return Array.from(paths)
}

/** 拆分批量丢弃文件中的已跟踪与未跟踪路径（跳过已暂存与冲突条目） */
export function partitionDiscardFiles(files: readonly StatusFile[]): {
  trackedPaths: string[]
  untrackedPaths: string[]
} {
  const trackedSet = new Set<string>()
  const untrackedSet = new Set<string>()
  for (const file of files) {
    if (file.staged || file.status === 'U') continue
    if (file.status === '?') {
      untrackedSet.add(file.path)
    } else {
      trackedSet.add(file.path)
    }
  }
  return {
    trackedPaths: Array.from(trackedSet),
    untrackedPaths: Array.from(untrackedSet),
  }
}

export interface DiscardSummary {
  trackedFiles: StatusFile[]
  untrackedOrNewFiles: StatusFile[]
  skippedConflictCount: number
}

/** 统计待丢弃文件中的已跟踪还原项与未跟踪/新建删除项（按路径去重并兼容全工作区 MM/A 条目） */
export function summarizeDiscardFiles(
  files: readonly StatusFile[],
  includeStaged = false,
): DiscardSummary {
  const byPath = new Map<string, { file: StatusFile; isNewOrUntracked: boolean }>()
  let skippedConflictCount = 0

  for (const file of files) {
    if (file.status === 'U') {
      skippedConflictCount += 1
      continue
    }
    if (!includeStaged && file.staged) {
      continue
    }

    const isNewOrUntracked =
      (!file.staged && file.status === '?') ||
      (includeStaged && file.staged && file.status === 'A')

    const existing = byPath.get(file.path)
    if (!existing) {
      byPath.set(file.path, { file, isNewOrUntracked })
      continue
    }

    const mergedIsNew = existing.isNewOrUntracked || isNewOrUntracked
    const preferredFile = file.staged && !existing.file.staged ? file : existing.file
    byPath.set(file.path, {
      file: preferredFile,
      isNewOrUntracked: mergedIsNew,
    })
  }

  const trackedFiles: StatusFile[] = []
  const untrackedOrNewFiles: StatusFile[] = []
  for (const entry of byPath.values()) {
    if (entry.isNewOrUntracked) {
      untrackedOrNewFiles.push(entry.file)
    } else {
      trackedFiles.push(entry.file)
    }
  }

  return {
    trackedFiles,
    untrackedOrNewFiles,
    skippedConflictCount,
  }
}

export interface ChangesStagedLayout {
  stagedRowCount: number
  stagedCardHeight: number
  getRowHeight: (index: number) => number
}

/** 计算已暂存独立白卡的覆盖行数、卡片总高度与虚拟滚动精确行高函数 */
export function computeChangesStagedLayout(
  rows: readonly ChangesFlatRow[],
  stagedCollapsed: boolean,
): ChangesStagedLayout {
  let stagedRowCount = 0
  if (rows[0]?.type === 'header' && rows[0].group === 'staged') {
    const nextHeaderIdx = rows.findIndex(
      (row, index) => index > 0 && row.type === 'header',
    )
    stagedRowCount = nextHeaderIdx === -1 ? rows.length : nextHeaderIdx
  }

  const getRowHeight = (index: number): number => {
    const row = rows[index]
    if (!row) return 32
    if (row.type === 'header') {
      if (row.group === 'staged') return 36
      return stagedRowCount > 0 ? 44 : 32
    }
    const base = row.type === 'dir' ? 28 : 32
    if (!stagedCollapsed && index > 0 && index < stagedRowCount) {
      const topPad = index === 1 ? 4 : 0
      const bottomPad = index === stagedRowCount - 1 ? 4 : 0
      return base + topPad + bottomPad
    }
    return base
  }

  let stagedCardHeight = 0
  for (let i = 0; i < stagedRowCount; i += 1) {
    stagedCardHeight += getRowHeight(i)
  }

  return {
    stagedRowCount,
    stagedCardHeight,
    getRowHeight,
  }
}
