import type { CommitFileChange, FileDiff } from '@/lib/tauri'
import {
  buildSplitRows,
  buildUnifiedRows,
  formatFileDir,
  type SplitRow,
  type UnifiedRow,
} from './diff-helpers'
import type { DiffViewMode } from './DiffViewerPane'
import { isImagePath, isVectorImage } from './image-helpers'

export const LARGE_FILE_CHANGE_THRESHOLD = 300
export const MANY_FILES_THRESHOLD = 15

export type CollapseReason = 'generated' | 'large' | 'binary' | 'many-files' | null

export type FileDiffState =
  | { status: 'loading' }
  | { status: 'ready'; diff: FileDiff }
  | { status: 'error'; message: string }

export type ReviewNoticeKind = 'loading' | 'binary' | 'too-large' | 'empty' | 'error'

export type ReviewRow =
  | { type: 'commit-header'; key: string }
  | {
      type: 'file-header'
      key: string
      fileIndex: number
      expanded: boolean
      collapseReason: CollapseReason
      isLastInFile: boolean
    }
  | { type: 'image-preview'; key: string; fileIndex: number; isLastInFile: true }
  | {
      type: 'hunk-header'
      key: string
      fileIndex: number
      header: string
      isLastInFile: boolean
    }
  | {
      type: 'line'
      key: string
      fileIndex: number
      row: Extract<UnifiedRow, { type: 'line' }>
      isLastInFile: boolean
    }
  | {
      type: 'split-line'
      key: string
      fileIndex: number
      row: Extract<SplitRow, { type: 'split-line' }>
      isLastInFile: boolean
    }
  | {
      type: 'notice'
      key: string
      fileIndex: number
      notice: ReviewNoticeKind
      errorMessage?: string
      byteSize?: number
      isLastInFile: true
    }
  | { type: 'file-gap'; key: string }
  | { type: 'end'; key: string }

const GENERATED_FILENAMES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'cargo.lock',
  'podfile.lock',
  'composer.lock',
  'gemfile.lock',
  'poetry.lock',
  'uv.lock',
])

const GENERATED_SUFFIXES = ['.min.js', '.min.css', '.map', '.snap']
const GENERATED_DIR_PATTERN = /(^|\/)(dist|build|coverage)\//

/** 判断路径是否属于锁文件、构建产物、压缩脚本或快照等默认折叠的生成文件 */
export function isGeneratedPath(path: string): boolean {
  const normalized = path.replace(/\\/g, '/').toLowerCase()
  const fileName = normalized.split('/').pop() ?? normalized
  if (GENERATED_FILENAMES.has(fileName)) return true
  if (GENERATED_SUFFIXES.some((suffix) => fileName.endsWith(suffix))) return true
  return GENERATED_DIR_PATTERN.test(normalized)
}

/** 非图片且 numstat 为空（`- -`）时视为二进制文件 */
export function isBinaryCommitFile(file: CommitFileChange): boolean {
  return file.additions === null && file.deletions === null && !isImagePath(file.path)
}

/** 计算单个文件在首次展示时是否需要自动折叠及折叠原因 */
export function autoCollapseReason(
  file: CommitFileChange,
  totalFiles: number,
): CollapseReason {
  if (isBinaryCommitFile(file)) return 'binary'
  if (isGeneratedPath(file.path)) return 'generated'
  if (
    !isImagePath(file.path) &&
    (file.additions ?? 0) + (file.deletions ?? 0) > LARGE_FILE_CHANGE_THRESHOLD
  ) {
    return 'large'
  }
  if (totalFiles > MANY_FILES_THRESHOLD) return 'many-files'
  return null
}

/** 初始默认展开的文件路径集合 */
export function computeDefaultExpandedPaths(files: readonly CommitFileChange[]): Set<string> {
  const next = new Set<string>()
  for (const file of files) {
    if (autoCollapseReason(file, files.length) === null) {
      next.add(file.path)
    }
  }
  return next
}

export function sumCommitStats(files: readonly CommitFileChange[]): {
  additions: number
  deletions: number
} {
  let additions = 0
  let deletions = 0
  for (const file of files) {
    additions += file.additions ?? 0
    deletions += file.deletions ?? 0
  }
  return { additions, deletions }
}

/** 格式化展示路径（含重命名原路径） */
export function formatCommitFileDisplay(file: Pick<CommitFileChange, 'path' | 'origPath'>): {
  fileName: string
  dirPath: string
  fullPath: string
} {
  const { fileName, dirPath } = formatFileDir(file.path)
  const fullPath =
    file.origPath && file.origPath !== file.path ? `${file.origPath} → ${file.path}` : file.path
  return { fileName, dirPath, fullPath }
}

/** 将提交头部与全部变更文件扁平化为单一虚拟滚动行描述 */
export function buildReviewRows(input: {
  commitHash: string
  files: readonly CommitFileChange[]
  expanded: ReadonlySet<string>
  svgSourcePaths?: ReadonlySet<string>
  diffs: ReadonlyMap<string, FileDiffState>
  mode: DiffViewMode
}): {
  rows: ReviewRow[]
  fileHeaderIndexes: number[]
  fileEndIndexes: number[]
} {
  const { commitHash, files, expanded, svgSourcePaths, diffs, mode } = input
  const rows: ReviewRow[] = [{ type: 'commit-header', key: `commit-header:${commitHash}` }]
  const fileHeaderIndexes: number[] = []
  const fileEndIndexes: number[] = []

  if (files.length === 0) {
    return { rows, fileHeaderIndexes, fileEndIndexes }
  }

  for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
    const file = files[fileIndex]
    const fileKey = `${commitHash}:${fileIndex}:${file.status}:${file.path}`
    const isExpanded = expanded.has(file.path)
    const collapseReason = autoCollapseReason(file, files.length)
    const isLastFile = fileIndex === files.length - 1

    fileHeaderIndexes.push(rows.length)

    if (!isExpanded) {
      rows.push({
        type: 'file-header',
        key: `fh:${fileKey}`,
        fileIndex,
        expanded: false,
        collapseReason,
        isLastInFile: true,
      })
      fileEndIndexes.push(rows.length - 1)
      if (!isLastFile) {
        rows.push({ type: 'file-gap', key: `gap:${fileKey}` })
      }
      continue
    }

    rows.push({
      type: 'file-header',
      key: `fh:${fileKey}`,
      fileIndex,
      expanded: true,
      collapseReason,
      isLastInFile: false,
    })

    const showImage =
      isImagePath(file.path) && !(isVectorImage(file.path) && svgSourcePaths?.has(file.path))

    if (showImage) {
      rows.push({
        type: 'image-preview',
        key: `img:${fileKey}`,
        fileIndex,
        isLastInFile: true,
      })
    } else if (isBinaryCommitFile(file)) {
      rows.push({
        type: 'notice',
        key: `notice:${fileKey}`,
        fileIndex,
        notice: 'binary',
        isLastInFile: true,
      })
    } else {
      const diffState = diffs.get(file.path)
      if (!diffState || diffState.status === 'loading') {
        rows.push({
          type: 'notice',
          key: `notice:${fileKey}`,
          fileIndex,
          notice: 'loading',
          isLastInFile: true,
        })
      } else if (diffState.status === 'error') {
        rows.push({
          type: 'notice',
          key: `notice:${fileKey}`,
          fileIndex,
          notice: 'error',
          errorMessage: diffState.message,
          isLastInFile: true,
        })
      } else if (diffState.diff.isBinary) {
        rows.push({
          type: 'notice',
          key: `notice:${fileKey}`,
          fileIndex,
          notice: 'binary',
          isLastInFile: true,
        })
      } else if (diffState.diff.tooLarge) {
        rows.push({
          type: 'notice',
          key: `notice:${fileKey}`,
          fileIndex,
          notice: 'too-large',
          byteSize: diffState.diff.byteSize,
          isLastInFile: true,
        })
      } else if (mode === 'unified') {
        const unified = buildUnifiedRows(diffState.diff)
        if (unified.length === 0) {
          rows.push({
            type: 'notice',
            key: `notice:${fileKey}`,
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
                key: `uh:${fileKey}:${item.key}`,
                fileIndex,
                header: item.hunk.header,
                isLastInFile,
              })
            } else {
              rows.push({
                type: 'line',
                key: `ul:${fileKey}:${item.key}`,
                fileIndex,
                row: item,
                isLastInFile,
              })
            }
          }
        }
      } else {
        const split = buildSplitRows(diffState.diff)
        if (split.length === 0) {
          rows.push({
            type: 'notice',
            key: `notice:${fileKey}`,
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
                key: `sh:${fileKey}:${item.key}`,
                fileIndex,
                header: item.hunk.header,
                isLastInFile,
              })
            } else {
              rows.push({
                type: 'split-line',
                key: `sl:${fileKey}:${item.key}`,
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
      rows.push({ type: 'file-gap', key: `gap:${fileKey}` })
    }
  }

  rows.push({ type: 'end', key: `end:${commitHash}` })
  return { rows, fileHeaderIndexes, fileEndIndexes }
}

/** 根据可视区首行索引定位当前所属文件；在提交头部区域或无文件时返回 -1 */
export function activeFileIndexAt(
  fileHeaderIndexes: readonly number[],
  firstVisibleIndex: number,
): number {
  if (fileHeaderIndexes.length === 0 || firstVisibleIndex < fileHeaderIndexes[0]) {
    return -1
  }
  let lo = 0
  let hi = fileHeaderIndexes.length - 1
  let result = 0
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (fileHeaderIndexes[mid] <= firstVisibleIndex) {
      result = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return result
}
