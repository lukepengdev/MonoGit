import type { SelectOption } from '@/components/ui'
import type {
  BranchInfo,
  CommitFileChange,
  CommitSummary,
  CompareMode,
  WorktreeInfo,
} from '@/lib/tauri'
import type { ChangesViewMode } from './changes-tree-helpers'
import { createBranchRefResolver, partitionBranches } from './branch-helpers'

export interface CompareSessionState {
  baseRef: string
  headRef: string
  mode: CompareMode
  displayMode: 'single' | 'all'
}

export interface CompareFileEntry {
  originalIndex: number
  file: CommitFileChange
}

export type CompareDrawerRow =
  | {
      type: 'dir'
      key: string
      dirPath: string
      displayName: string
      depth: number
      fileCount: number
      additions: number
      deletions: number
      collapsed: boolean
      entries: CompareFileEntry[]
    }
  | {
      type: 'file'
      key: string
      entry: CompareFileEntry
      depth: number
      insideTree: boolean
    }

interface MutableCompareDir {
  name: string
  path: string
  children: Map<string, MutableCompareDir>
  files: CompareFileEntry[]
}

export function buildCompareSessionKey(
  repoPath: string,
  baseRef: string,
  headRef: string,
  mode: CompareMode,
  ignoreWhitespace = false,
): string {
  return `${repoPath}\0${baseRef}\0${headRef}\0${mode}\0${ignoreWhitespace ? '1' : '0'}`
}

/**
 * 为「Worktree 对比主分支」或无基准场景选择默认基线分支：
 * 优先主工作树分支（需不同于排除目标），其次本地 main/master，其次 origin/main|master，再其次当前分支。
 */
export function resolveDefaultBaseBranch(
  branches: readonly BranchInfo[],
  worktrees: readonly WorktreeInfo[],
  excludeRef?: string | null,
): string | null {
  const excluded = excludeRef?.trim() || null
  const usable = (candidate: string | null | undefined): candidate is string =>
    Boolean(candidate && candidate.trim().length > 0 && candidate.trim() !== excluded)

  const mainWt = worktrees.find((wt) => wt.isMain && !wt.isBare)
  if (mainWt && usable(mainWt.branch)) {
    return mainWt.branch.trim()
  }

  const localMain = branches.find((b) => !b.isRemote && b.name === 'main')
  if (localMain && usable(localMain.name)) return localMain.name

  const localMaster = branches.find((b) => !b.isRemote && b.name === 'master')
  if (localMaster && usable(localMaster.name)) return localMaster.name

  const remoteMain = branches.find(
    (b) => b.isRemote && (b.name === 'origin/main' || b.name === 'origin/master'),
  )
  if (remoteMain && usable(remoteMain.name)) return remoteMain.name

  const current = branches.find((b) => !b.isRemote && b.isCurrent)
  if (current && usable(current.name)) return current.name

  const anyOther = branches.find((b) => !b.isRemote && usable(b.name))
  if (anyOther) return anyOther.name

  const anyRemote = branches.find((b) => usable(b.name))
  return anyRemote ? anyRemote.name : null
}

/** 构造 Base / Head 下拉框选项，保留当前会话里传入的自定义提交哈希或 HEAD 引用 */
export function buildCompareRefOptions(
  branches: readonly BranchInfo[],
  extraRefs: readonly (string | null | undefined)[] = [],
): SelectOption[] {
  const seen = new Set<string>()
  const options: SelectOption[] = []

  const { local, remote } = partitionBranches(branches)
  const branchRef = createBranchRefResolver(local)
  for (const branch of [...local, ...remote]) {
    const value = branchRef(branch)
    if (!value || seen.has(value)) continue
    seen.add(value)
    options.push({ value, label: value })
  }

  for (const raw of extraRefs) {
    const trimmed = raw?.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    options.push({
      value: trimmed,
      label: /^[0-9a-f]{12,64}$/i.test(trimmed) ? trimmed.slice(0, 7) : trimmed,
    })
  }

  return options
}

/**
 * 为历史双选提交确定方向：较早提交为 Base、较新提交为 Head。
 * commits 列表按时间线倒序排列（索引越小越新），优先按索引顺序判定，缺席时按 authoredAt 兜底。
 */
export function orderCommitsForCompare(
  first: CommitSummary,
  second: CommitSummary,
  commits: readonly CommitSummary[],
): { base: CommitSummary; head: CommitSummary } {
  const idxA = commits.findIndex((c) => c.hash === first.hash)
  const idxB = commits.findIndex((c) => c.hash === second.hash)

  if (idxA !== -1 && idxB !== -1 && idxA !== idxB) {
    return idxA > idxB ? { base: first, head: second } : { base: second, head: first }
  }
  if (first.authoredAt !== second.authoredAt) {
    return first.authoredAt < second.authoredAt
      ? { base: first, head: second }
      : { base: second, head: first }
  }
  return { base: first, head: second }
}

export function filterCompareFiles(
  files: readonly CommitFileChange[],
  query: string,
): CompareFileEntry[] {
  const needle = query.trim().toLowerCase()
  const matched: CompareFileEntry[] = []
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]
    if (
      !needle ||
      file.path.toLowerCase().includes(needle) ||
      (file.origPath?.toLowerCase().includes(needle) ?? false)
    ) {
      matched.push({ originalIndex: i, file })
    }
  }
  return matched
}

function collectNodeEntries(node: MutableCompareDir, out: CompareFileEntry[]): void {
  const dirs = [...node.children.values()].sort((a, b) => a.name.localeCompare(b.name))
  for (const child of dirs) {
    collectNodeEntries(child, out)
  }
  const files = [...node.files].sort((a, b) => a.file.path.localeCompare(b.file.path))
  for (const item of files) {
    out.push(item)
  }
}

/** 构造区间对比文件抽屉行（支持单子目录压缩目录树或平铺，始终保留原始索引） */
export function buildCompareDrawerRows(
  entries: readonly CompareFileEntry[],
  viewMode: ChangesViewMode,
  collapsedDirs: ReadonlySet<string>,
): CompareDrawerRow[] {
  if (entries.length === 0) return []
  if (viewMode === 'flat') {
    return entries.map((entry) => ({
      type: 'file',
      key: `cmp:file:${entry.originalIndex}:${entry.file.path}`,
      entry,
      depth: 0,
      insideTree: false,
    }))
  }

  const root: MutableCompareDir = {
    name: '',
    path: '',
    children: new Map(),
    files: [],
  }

  for (const entry of entries) {
    const parts = entry.file.path.split('/').filter((seg) => seg.length > 0)
    if (parts.length <= 1) {
      root.files.push(entry)
      continue
    }
    let cursor = root
    let currentPath = ''
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i]
      currentPath = currentPath ? `${currentPath}/${seg}` : seg
      let child = cursor.children.get(seg)
      if (!child) {
        child = {
          name: seg,
          path: currentPath,
          children: new Map(),
          files: [],
        }
        cursor.children.set(seg, child)
      }
      cursor = child
    }
    cursor.files.push(entry)
  }

  const rows: CompareDrawerRow[] = []

  const appendDirNode = (node: MutableCompareDir, depth: number) => {
    let collapsed = node
    const nameParts = [node.name]
    while (collapsed.files.length === 0 && collapsed.children.size === 1) {
      const onlyChild = collapsed.children.values().next().value
      if (!onlyChild) break
      nameParts.push(onlyChild.name)
      collapsed = onlyChild
    }

    const dirEntries: CompareFileEntry[] = []
    collectNodeEntries(collapsed, dirEntries)
    let additions = 0
    let deletions = 0
    for (const item of dirEntries) {
      additions += item.file.additions ?? 0
      deletions += item.file.deletions ?? 0
    }

    const isCollapsed = collapsedDirs.has(collapsed.path)
    rows.push({
      type: 'dir',
      key: `cmp:dir:${collapsed.path}`,
      dirPath: collapsed.path,
      displayName: nameParts.join('/'),
      depth,
      fileCount: dirEntries.length,
      additions,
      deletions,
      collapsed: isCollapsed,
      entries: dirEntries,
    })

    if (isCollapsed) return

    const childDirs = [...collapsed.children.values()].sort((a, b) =>
      a.name.localeCompare(b.name),
    )
    for (const child of childDirs) {
      appendDirNode(child, depth + 1)
    }

    const directFiles = [...collapsed.files].sort((a, b) =>
      a.file.path.localeCompare(b.file.path),
    )
    for (const entry of directFiles) {
      rows.push({
        type: 'file',
        key: `cmp:file:${entry.originalIndex}:${entry.file.path}`,
        entry,
        depth: depth + 1,
        insideTree: true,
      })
    }
  }

  const topDirs = [...root.children.values()].sort((a, b) => a.name.localeCompare(b.name))
  for (const dir of topDirs) {
    appendDirNode(dir, 0)
  }

  const rootFiles = [...root.files].sort((a, b) => a.file.path.localeCompare(b.file.path))
  for (const entry of rootFiles) {
    rows.push({
      type: 'file',
      key: `cmp:file:${entry.originalIndex}:${entry.file.path}`,
      entry,
      depth: 0,
      insideTree: true,
    })
  }

  return rows
}

export function summarizeCompareFiles(files: readonly CommitFileChange[]): {
  additions: number
  deletions: number
} {
  let additions = 0
  let deletions = 0
  for (const f of files) {
    additions += f.additions ?? 0
    deletions += f.deletions ?? 0
  }
  return { additions, deletions }
}
