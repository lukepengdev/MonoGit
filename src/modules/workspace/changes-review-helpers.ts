import type { DiffHunk, FileDiff, RepoStatus, StatusFile } from '@/lib/tauri'
import {
  isGeneratedPath,
  MANY_FILES_THRESHOLD,
  type CollapseReason,
  type FileDiffState,
  type ReviewNoticeKind,
} from './commit-review-helpers'
import {
  diffSupportsContextExpand,
  workingContextKey,
  type ContextGapControl,
  type ExpandedContextEntry,
} from './diff-context-expand'
import {
  buildSplitRows,
  buildUnifiedRows,
  type SplitRow,
  type UnifiedRow,
} from './diff-helpers'
import type { DiffViewMode } from './DiffViewerPane'
import { isImagePath, isVectorImage } from './image-helpers'
import { sortChangesWithConflictsFirst } from './merge-helpers'

export type ChangesReviewScope = 'all' | 'unstaged' | 'staged'
export type ChangesReviewDisplayMode = 'single' | 'all'

export type ChangesReviewRow =
  | {
      type: 'file-header'
      key: string
      fileKey: string
      fileIndex: number
      expanded: boolean
      collapseReason: CollapseReason
      isLastInFile: boolean
    }
  | {
      type: 'conflict-banner'
      key: string
      fileKey: string
      fileIndex: number
      isLastInFile: boolean
    }
  | {
      type: 'image-preview'
      key: string
      fileKey: string
      fileIndex: number
      isLastInFile: true
    }
  | {
      type: 'hunk-header'
      key: string
      fileKey: string
      fileIndex: number
      hunk: DiffHunk
      isLastInFile: boolean
    }
  | {
      type: 'context-expand'
      key: string
      fileKey: string
      fileIndex: number
      gap: ContextGapControl
      isLastInFile: boolean
    }
  | {
      type: 'line'
      key: string
      fileKey: string
      fileIndex: number
      row: Extract<UnifiedRow, { type: 'line' }>
      isLastInFile: boolean
    }
  | {
      type: 'split-line'
      key: string
      fileKey: string
      fileIndex: number
      row: Extract<SplitRow, { type: 'split-line' }>
      isLastInFile: boolean
    }
  | {
      type: 'notice'
      key: string
      fileKey: string
      fileIndex: number
      notice: ReviewNoticeKind
      errorMessage?: string
      byteSize?: number
      isLastInFile: true
    }
  | { type: 'file-gap'; key: string }
  | { type: 'end'; key: string }

/** 区分同路径在暂存区与工作区的独立变更条目 */
export function changeFileKey(file: Pick<StatusFile, 'staged' | 'path'>): string {
  return `${file.staged ? 'staged' : 'unstaged'}:${file.path}`
}

/** 用于工作区 Diff 缓存增量失效的精确内容与状态签名 */
export function changeFileSignature(file: StatusFile): string {
  return [
    file.staged ? 'S' : 'U',
    file.status,
    file.origPath ?? '',
    file.path,
    file.headOid ?? '',
    file.indexOid ?? '',
    file.worktreeStamp ?? '',
  ].join('\0')
}

/** 按范围筛选工作区变更列表：全部（已暂存优先 + 冲突置前未暂存）/ 更改 / 已暂存 */
export function buildScopedChangeFiles(
  status: RepoStatus | null,
  scope: ChangesReviewScope,
): StatusFile[] {
  const staged = status?.staged ?? []
  const unstaged = sortChangesWithConflictsFirst(status?.unstaged ?? [])
  if (scope === 'staged') return [...staged]
  if (scope === 'unstaged') return [...unstaged]
  return [...staged, ...unstaged]
}

/** 暂存/丢弃/切换范围后定位下一激活文件索引，避免焦点丢失 */
export function resolveNextActiveChangeIndex(input: {
  files: readonly StatusFile[]
  activeKey: string | null
  prevIndex: number
  prevWasConflict?: boolean
}): number {
  const { files, activeKey, prevIndex, prevWasConflict = false } = input
  if (files.length === 0) return -1
  if (activeKey !== null) {
    const exactIdx = files.findIndex((file) => changeFileKey(file) === activeKey)
    if (exactIdx >= 0) return exactIdx
  }
  if (prevWasConflict) {
    const conflictIdx = files.findIndex((file) => !file.staged && file.status === 'U')
    if (conflictIdx >= 0) return conflictIdx
  }
  return Math.max(0, Math.min(files.length - 1, prevIndex))
}

/** 工作区文件默认折叠原因（仅基于路径与总文件数，避免异步加载后卡片突变抖动） */
export function autoCollapseChangeReason(
  file: StatusFile,
  totalFiles: number,
): CollapseReason {
  if (isGeneratedPath(file.path)) return 'generated'
  if (totalFiles > MANY_FILES_THRESHOLD) return 'many-files'
  return null
}

/** 计算单个工作区文件当前是否处于展开状态 */
export function isChangeFileExpanded(
  file: StatusFile,
  totalFiles: number,
  overrides: ReadonlyMap<string, boolean>,
): boolean {
  const override = overrides.get(changeFileKey(file))
  if (override !== undefined) return override
  return autoCollapseChangeReason(file, totalFiles) === null
}

export interface LineDiffStats {
  additions: number
  deletions: number
}

/** 汇总工作区变更文件列表的新增与删除总行数。 */
export function sumStatusStats(
  files: readonly Pick<StatusFile, 'additions' | 'deletions'>[],
): LineDiffStats {
  let additions = 0
  let deletions = 0
  for (const file of files) {
    additions += file.additions ?? 0
    deletions += file.deletions ?? 0
  }
  return { additions, deletions }
}

/** 解析单个工作区文件的增删行数：已加载正常文本 Diff 优先，否则回退至 StatusFile 统计。 */
export function resolveChangeFileStats(
  file: Pick<StatusFile, 'additions' | 'deletions'>,
  diffState?: FileDiffState,
): LineDiffStats | null {
  if (diffState?.status === 'ready') {
    if (diffState.diff.isBinary) return null
    if (!diffState.diff.tooLarge) {
      return {
        additions: diffState.diff.additions,
        deletions: diffState.diff.deletions,
      }
    }
  }
  if (
    (file.additions !== undefined && file.additions !== null) ||
    (file.deletions !== undefined && file.deletions !== null)
  ) {
    return {
      additions: file.additions ?? 0,
      deletions: file.deletions ?? 0,
    }
  }
  return null
}

/** 判断差异状态是否包含可执行 Hunk 操作的正常文本差异 */
export function getReadyChangeDiff(
  diffs: ReadonlyMap<string, FileDiffState>,
  file: Pick<StatusFile, 'staged' | 'path'>,
): FileDiff | null {
  const state = diffs.get(changeFileKey(file))
  if (!state || state.status !== 'ready') return null
  if (state.diff.isBinary || state.diff.tooLarge) return null
  return state.diff
}

/** 将工作区范围文件列表扁平化为单一虚拟滚动行描述 */
export function buildChangesReviewRows(input: {
  scopeKey: string
  files: readonly StatusFile[]
  expandedOverrides: ReadonlyMap<string, boolean>
  svgSourceKeys?: ReadonlySet<string>
  diffs: ReadonlyMap<string, FileDiffState>
  mode: DiffViewMode
  expandedByFile?: ReadonlyMap<string, ExpandedContextEntry> | null
}): {
  rows: ChangesReviewRow[]
  fileHeaderIndexes: number[]
  fileEndIndexes: number[]
} {
  const {
    scopeKey,
    files,
    expandedOverrides,
    svgSourceKeys,
    diffs,
    mode,
    expandedByFile,
  } = input
  const rows: ChangesReviewRow[] = []
  const fileHeaderIndexes: number[] = []
  const fileEndIndexes: number[] = []

  if (files.length === 0) {
    return { rows, fileHeaderIndexes, fileEndIndexes }
  }

  for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
    const file = files[fileIndex]
    const fileKey = changeFileKey(file)
    const rowFileKey = `${scopeKey}:${fileIndex}:${file.status}:${fileKey}`
    const isExpanded = isChangeFileExpanded(file, files.length, expandedOverrides)
    const collapseReason = autoCollapseChangeReason(file, files.length)
    const isLastFile = fileIndex === files.length - 1
    const isConflicted = !file.staged && file.status === 'U'

    fileHeaderIndexes.push(rows.length)

    if (!isExpanded) {
      rows.push({
        type: 'file-header',
        key: `fh:${rowFileKey}`,
        fileKey,
        fileIndex,
        expanded: false,
        collapseReason,
        isLastInFile: true,
      })
      fileEndIndexes.push(rows.length - 1)
      if (!isLastFile) {
        rows.push({ type: 'file-gap', key: `gap:${rowFileKey}` })
      }
      continue
    }

    rows.push({
      type: 'file-header',
      key: `fh:${rowFileKey}`,
      fileKey,
      fileIndex,
      expanded: true,
      collapseReason,
      isLastInFile: false,
    })

    if (isConflicted) {
      rows.push({
        type: 'conflict-banner',
        key: `conflict:${rowFileKey}`,
        fileKey,
        fileIndex,
        isLastInFile: false,
      })
    }

    const showImage =
      isImagePath(file.path) &&
      file.status !== 'U' &&
      !(isVectorImage(file.path) && svgSourceKeys?.has(fileKey))

    if (showImage) {
      rows.push({
        type: 'image-preview',
        key: `img:${rowFileKey}`,
        fileKey,
        fileIndex,
        isLastInFile: true,
      })
    } else {
      const diffState = diffs.get(fileKey)
      if (!diffState || diffState.status === 'loading') {
        rows.push({
          type: 'notice',
          key: `notice:${rowFileKey}`,
          fileKey,
          fileIndex,
          notice: 'loading',
          isLastInFile: true,
        })
      } else if (diffState.status === 'error') {
        rows.push({
          type: 'notice',
          key: `notice:${rowFileKey}`,
          fileKey,
          fileIndex,
          notice: 'error',
          errorMessage: diffState.message,
          isLastInFile: true,
        })
      } else if (diffState.diff.isBinary) {
        rows.push({
          type: 'notice',
          key: `notice:${rowFileKey}`,
          fileKey,
          fileIndex,
          notice: 'binary',
          isLastInFile: true,
        })
      } else if (diffState.diff.tooLarge) {
        rows.push({
          type: 'notice',
          key: `notice:${rowFileKey}`,
          fileKey,
          fileIndex,
          notice: 'too-large',
          byteSize: diffState.diff.byteSize,
          isLastInFile: true,
        })
      } else if (mode === 'unified') {
        const unified = buildUnifiedRows(diffState.diff, {
          supportsContextExpand: diffSupportsContextExpand(diffState.diff),
          expandedContext: expandedByFile?.get(workingContextKey(fileKey, file)) ?? null,
        })
        if (unified.length === 0) {
          rows.push({
            type: 'notice',
            key: `notice:${rowFileKey}`,
            fileKey,
            fileIndex,
            notice: 'empty',
            isLastInFile: true,
          })
        } else {
          for (let i = 0; i < unified.length; i++) {
            const item = unified[i]
            const isLastInFile = i === unified.length - 1
            if (item.type === 'hunk-header') {
              rows.push({
                type: 'hunk-header',
                key: `uh:${rowFileKey}:${item.key}`,
                fileKey,
                fileIndex,
                hunk: item.hunk,
                isLastInFile,
              })
            } else if (item.type === 'context-expand') {
              rows.push({
                type: 'context-expand',
                key: `ce:${rowFileKey}:${item.key}`,
                fileKey,
                fileIndex,
                gap: item.gap,
                isLastInFile,
              })
            } else {
              rows.push({
                type: 'line',
                key: `ul:${rowFileKey}:${item.key}`,
                fileKey,
                fileIndex,
                row: item,
                isLastInFile,
              })
            }
          }
        }
      } else {
        const split = buildSplitRows(diffState.diff, {
          supportsContextExpand: diffSupportsContextExpand(diffState.diff),
          expandedContext: expandedByFile?.get(workingContextKey(fileKey, file)) ?? null,
        })
        if (split.length === 0) {
          rows.push({
            type: 'notice',
            key: `notice:${rowFileKey}`,
            fileKey,
            fileIndex,
            notice: 'empty',
            isLastInFile: true,
          })
        } else {
          for (let i = 0; i < split.length; i++) {
            const item = split[i]
            const isLastInFile = i === split.length - 1
            if (item.type === 'hunk-header') {
              rows.push({
                type: 'hunk-header',
                key: `sh:${rowFileKey}:${item.key}`,
                fileKey,
                fileIndex,
                hunk: item.hunk,
                isLastInFile,
              })
            } else if (item.type === 'context-expand') {
              rows.push({
                type: 'context-expand',
                key: `ce:${rowFileKey}:${item.key}`,
                fileKey,
                fileIndex,
                gap: item.gap,
                isLastInFile,
              })
            } else {
              rows.push({
                type: 'split-line',
                key: `sl:${rowFileKey}:${item.key}`,
                fileKey,
                fileIndex,
                row: item,
                isLastInFile,
              })
            }
          }
        }
      }
    }

    fileEndIndexes.push(rows.length - 1)
    if (!isLastFile) {
      rows.push({ type: 'file-gap', key: `gap:${rowFileKey}` })
    }
  }

  rows.push({ type: 'end', key: `end:${scopeKey}` })
  return { rows, fileHeaderIndexes, fileEndIndexes }
}
