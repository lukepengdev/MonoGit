import type {
  CommitFileChange,
  DiffHunk,
  FileBlobSource,
  FileDiff,
  FileLinesRangeResult,
  StashFileChange,
  StatusFile,
} from '@/lib/tauri'

export const CONTEXT_EXPAND_STEP = 20
export const CONTEXT_EXPAND_ALL_THRESHOLD = 40

export interface ExpandedContextEntry {
  /** 1-indexed 原文件行号 -> 文本内容 */
  lines: Map<number, string>
  /** 基础版本总行数（首次从后端读取返回后缓存） */
  totalLines: number | null
  loadingGapIds: Set<string>
  errorByGapId: Map<string, string>
}

export interface ContextGapControl {
  gapId: string
  position: 'top' | 'between' | 'bottom'
  oldStart: number
  oldEnd: number | null
  newOffset: number
  hiddenCount: number | null
  canExpandUp: boolean
  canExpandDown: boolean
  loading: boolean
  error?: string
}

export interface ExpandedContextLineItem {
  oldLine: number
  newLine: number
  content: string
}

export interface GapRenderSegments {
  prefixLines: ExpandedContextLineItem[]
  control: ContextGapControl | null
  suffixLines: ExpandedContextLineItem[]
}

export interface DiffContextSourceSpec {
  filePath: string
  source: FileBlobSource
  hash?: string | null
}

export function diffSupportsContextExpand(diff: FileDiff | null | undefined): boolean {
  if (!diff) return false
  if (diff.isUntracked || diff.isBinary || diff.tooLarge || diff.hunks.length === 0) {
    return false
  }
  const header = diff.fileHeader
  if (header.includes('--- /dev/null') || header.includes('+++ /dev/null')) {
    return false
  }
  if (
    header.trimStart().startsWith('diff --cc ') ||
    header.trimStart().startsWith('diff --combined ')
  ) {
    return false
  }
  return true
}

export function hunkGapEndBefore(hunk: DiffHunk): number {
  return hunk.oldLines === 0 ? hunk.oldStart : hunk.oldStart - 1
}

export function hunkGapStartAfter(hunk: DiffHunk): number {
  return hunk.oldLines === 0 ? hunk.oldStart + 1 : hunk.oldStart + hunk.oldLines
}

export function hunkNewStartAfter(hunk: DiffHunk): number {
  return hunk.newLines === 0 ? hunk.newStart + 1 : hunk.newStart + hunk.newLines
}

export function hunkPostOffset(hunk: DiffHunk): number {
  return hunkNewStartAfter(hunk) - hunkGapStartAfter(hunk)
}

/** 计算单个间隙的已展开前后缀上下文行及剩余折叠控制条 */
export function buildGapRenderSegments(input: {
  gapId: string
  position: 'top' | 'between' | 'bottom'
  rawStart: number
  rawEnd: number | null
  newOffset: number
  entry?: ExpandedContextEntry | null
}): GapRenderSegments {
  const { gapId, position, rawStart, rawEnd, newOffset, entry } = input
  const resolvedEnd = position === 'bottom' ? (entry?.totalLines ?? rawEnd) : rawEnd

  const prefixLines: ExpandedContextLineItem[] = []
  let remStart = Math.max(1, rawStart)
  while ((resolvedEnd === null || remStart <= resolvedEnd) && entry?.lines.has(remStart)) {
    prefixLines.push({
      oldLine: remStart,
      newLine: remStart + newOffset,
      content: entry.lines.get(remStart) ?? '',
    })
    remStart += 1
  }

  const suffixLines: ExpandedContextLineItem[] = []
  let remEnd = resolvedEnd
  if (remEnd !== null && position !== 'bottom') {
    while (remEnd >= remStart && entry?.lines.has(remEnd)) {
      suffixLines.push({
        oldLine: remEnd,
        newLine: remEnd + newOffset,
        content: entry.lines.get(remEnd) ?? '',
      })
      remEnd -= 1
    }
    suffixLines.reverse()
  }

  if (remEnd !== null && remStart > remEnd) {
    return { prefixLines, control: null, suffixLines }
  }

  const hiddenCount = remEnd !== null ? remEnd - remStart + 1 : null
  const loading = Boolean(entry?.loadingGapIds.has(gapId))
  const error = entry?.errorByGapId.get(gapId)

  return {
    prefixLines,
    control: {
      gapId,
      position,
      oldStart: remStart,
      oldEnd: remEnd,
      newOffset,
      hiddenCount,
      canExpandUp: position === 'top' || position === 'between',
      canExpandDown: position === 'between' || position === 'bottom',
      loading,
      error,
    },
    suffixLines,
  }
}

/** 计算点击向上/向下/全部展开时的精确 1-indexed 行号闭区间 */
export function computeExpandFetchRange(input: {
  oldStart: number
  oldEnd: number | null
  direction: 'up' | 'down' | 'all'
  step?: number
}): { startLine: number; endLine: number } {
  const step = input.step ?? CONTEXT_EXPAND_STEP
  const start = Math.max(1, input.oldStart)
  if (input.direction === 'all' && input.oldEnd !== null) {
    return {
      startLine: start,
      endLine: Math.max(start, Math.min(input.oldEnd, start + 199)),
    }
  }
  if (input.direction === 'up' && input.oldEnd !== null) {
    const endLine = Math.max(start, input.oldEnd)
    const startLine = Math.max(start, endLine - step + 1)
    return { startLine, endLine }
  }
  const unclampedEnd = start + step - 1
  const endLine =
    input.oldEnd !== null ? Math.min(input.oldEnd, unclampedEnd) : unclampedEnd
  return { startLine: start, endLine: Math.max(start, endLine) }
}

export function createEmptyExpandedEntry(): ExpandedContextEntry {
  return {
    lines: new Map(),
    totalLines: null,
    loadingGapIds: new Set(),
    errorByGapId: new Map(),
  }
}

export function mergeExpandedLinesResult(
  prev: ExpandedContextEntry | undefined,
  gapId: string,
  result: FileLinesRangeResult,
): ExpandedContextEntry {
  const nextLines = new Map(prev?.lines)
  for (let i = 0; i < result.lines.length; i += 1) {
    nextLines.set(result.startLine + i, result.lines[i] ?? '')
  }
  const loadingGapIds = new Set(prev?.loadingGapIds)
  loadingGapIds.delete(gapId)
  const errorByGapId = new Map(prev?.errorByGapId)
  errorByGapId.delete(gapId)

  return {
    lines: nextLines,
    totalLines: result.totalLines,
    loadingGapIds,
    errorByGapId,
  }
}

export function setExpandedGapLoading(
  prev: ExpandedContextEntry | undefined,
  gapId: string,
  loading: boolean,
  error?: string | null,
): ExpandedContextEntry {
  const next = prev
    ? {
        lines: prev.lines,
        totalLines: prev.totalLines,
        loadingGapIds: new Set(prev.loadingGapIds),
        errorByGapId: new Map(prev.errorByGapId),
      }
    : createEmptyExpandedEntry()
  if (loading) {
    next.loadingGapIds.add(gapId)
    next.errorByGapId.delete(gapId)
  } else {
    next.loadingGapIds.delete(gapId)
    if (error) {
      next.errorByGapId.set(gapId, error)
    } else {
      next.errorByGapId.delete(gapId)
    }
  }
  return next
}

/** 已暂存的上下文来自 HEAD，未暂存的来自索引。仅基准内容变化时才淘汰已展开行。 */
export function workingContextKey(
  key: string,
  file: Pick<StatusFile, 'staged' | 'headOid' | 'indexOid'> | null,
): string {
  const oid = file?.staged ? file.headOid : file?.indexOid
  return oid ? `${key}\0${oid}` : key
}

export function resolveWorkingContextSource(
  file: Pick<StatusFile, 'path' | 'origPath' | 'status' | 'staged'>,
  diff: FileDiff,
): DiffContextSourceSpec | null {
  if (!diffSupportsContextExpand(diff)) return null
  return {
    filePath: diff.origPath ?? file.origPath ?? file.path,
    source: file.staged ? 'head' : 'index',
    hash: null,
  }
}

export function resolveCommitContextSource(
  commitHash: string,
  parentCount: number,
  file: Pick<CommitFileChange, 'path' | 'origPath'>,
  diff: FileDiff,
): DiffContextSourceSpec | null {
  if (parentCount === 0 || !diffSupportsContextExpand(diff)) return null
  return {
    filePath: diff.origPath ?? file.origPath ?? file.path,
    source: 'parent',
    hash: commitHash,
  }
}

export function resolveStashContextSource(
  reference: string,
  file: Pick<StashFileChange, 'path' | 'origPath'>,
  diff: FileDiff,
): DiffContextSourceSpec | null {
  if (!diffSupportsContextExpand(diff)) return null
  return {
    filePath: diff.origPath ?? file.origPath ?? file.path,
    source: 'stash-parent',
    hash: reference,
  }
}

export function resolveCompareContextSource(
  baseObjectRef: string,
  file: Pick<CommitFileChange, 'path' | 'origPath'>,
  diff: FileDiff,
): DiffContextSourceSpec | null {
  if (!baseObjectRef.trim() || !diffSupportsContextExpand(diff)) return null
  return {
    filePath: diff.origPath ?? file.origPath ?? file.path,
    source: 'ref',
    hash: baseObjectRef,
  }
}
