import type { CommitFileChange, DiffHunk, FileDiff } from '@/lib/tauri'
import {
  diffSupportsContextExpand,
  type ContextGapControl,
  type ExpandedContextEntry,
} from './diff-context-expand'
import {
  buildSplitRows,
  buildUnifiedRows,
  formatFileDir,
  type SplitRow,
  type UnifiedRow,
} from './diff-helpers'
import type { DiffViewMode } from './DiffViewerPane'
import { isImagePath, isVectorImage } from './image-helpers'

const LARGE_FILE_CHANGE_THRESHOLD = 300
export const MANY_FILES_THRESHOLD = 15

export type CollapseReason = 'generated' | 'large' | 'binary' | 'many-files' | null

export type FileDiffState =
  | { status: 'loading' }
  | { status: 'ready'; diff: FileDiff }
  | { status: 'error'; message: string }

export type ReviewNoticeKind = 'loading' | 'binary' | 'too-large' | 'empty' | 'error'

export type ReviewRow =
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
      type: 'context-expand'
      key: string
      fileIndex: number
      gap: ContextGapControl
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

export type CommitBodyBlock =
  | { type: 'paragraph'; text: string }
  | { type: 'list'; items: string[] }

const BULLET_LINE_RE = /^\s*[-*•]\s+(.*)$/

/** 将提交正文拆分为段落与无序列表块，保留段落内部换行 */
export function parseCommitBodyBlocks(body: string): CommitBodyBlock[] {
  const normalized = body.replace(/\r\n?/g, '\n')
  if (normalized.trim().length === 0) return []

  const blocks: CommitBodyBlock[] = []
  let paragraphLines: string[] = []
  let listItems: string[] = []

  const flushParagraph = () => {
    if (paragraphLines.length > 0) {
      blocks.push({ type: 'paragraph', text: paragraphLines.join('\n') })
      paragraphLines = []
    }
  }

  const flushList = () => {
    if (listItems.length > 0) {
      blocks.push({ type: 'list', items: listItems })
      listItems = []
    }
  }

  for (const rawLine of normalized.split('\n')) {
    if (rawLine.trim().length === 0) {
      flushParagraph()
      flushList()
      continue
    }

    const bulletMatch = BULLET_LINE_RE.exec(rawLine)
    if (bulletMatch) {
      flushParagraph()
      const itemText = bulletMatch[1].trim()
      if (itemText.length > 0) {
        listItems.push(itemText)
      }
      continue
    }

    flushList()
    paragraphLines.push(rawLine)
  }

  flushParagraph()
  flushList()
  return blocks
}

/**
 * 将单个文件 Diff 状态追加为虚拟滚动通知行或正文行（Unified / Split 共用），
 * 直接透传 FileDiff 引用以命中 buildUnifiedRows / buildSplitRows 的 WeakMap 缓存。
 */
export function appendDiffContentRows<TRow>(input: {
  rows: TRow[]
  rowFileKey: string
  diffState: FileDiffState | undefined
  mode: DiffViewMode
  supportsContextExpand: boolean
  expandedContext: ExpandedContextEntry | null
  makeNoticeRow: (notice: {
    key: string
    notice: ReviewNoticeKind
    errorMessage?: string
    byteSize?: number
    isLastInFile: true
  }) => TRow
  makeHunkHeaderRow: (hunk: DiffHunk, key: string, isLastInFile: boolean) => TRow
  makeContextExpandRow: (gap: ContextGapControl, key: string, isLastInFile: boolean) => TRow
  makeUnifiedLineRow: (
    row: Extract<UnifiedRow, { type: 'line' }>,
    key: string,
    isLastInFile: boolean,
  ) => TRow
  makeSplitLineRow: (
    row: Extract<SplitRow, { type: 'split-line' }>,
    key: string,
    isLastInFile: boolean,
  ) => TRow
}): void {
  const {
    rows,
    rowFileKey,
    diffState,
    mode,
    supportsContextExpand,
    expandedContext,
    makeNoticeRow,
    makeHunkHeaderRow,
    makeContextExpandRow,
    makeUnifiedLineRow,
    makeSplitLineRow,
  } = input

  if (!diffState || diffState.status === 'loading') {
    rows.push(
      makeNoticeRow({
        key: `notice:${rowFileKey}`,
        notice: 'loading',
        isLastInFile: true,
      }),
    )
    return
  }
  if (diffState.status === 'error') {
    rows.push(
      makeNoticeRow({
        key: `notice:${rowFileKey}`,
        notice: 'error',
        errorMessage: diffState.message,
        isLastInFile: true,
      }),
    )
    return
  }
  if (diffState.diff.isBinary) {
    rows.push(
      makeNoticeRow({
        key: `notice:${rowFileKey}`,
        notice: 'binary',
        isLastInFile: true,
      }),
    )
    return
  }
  if (diffState.diff.tooLarge) {
    rows.push(
      makeNoticeRow({
        key: `notice:${rowFileKey}`,
        notice: 'too-large',
        byteSize: diffState.diff.byteSize,
        isLastInFile: true,
      }),
    )
    return
  }

  const expandOpts = {
    supportsContextExpand: supportsContextExpand && diffSupportsContextExpand(diffState.diff),
    expandedContext,
  }

  if (mode === 'unified') {
    const unified = buildUnifiedRows(diffState.diff, expandOpts)
    if (unified.length === 0) {
      rows.push(
        makeNoticeRow({
          key: `notice:${rowFileKey}`,
          notice: 'empty',
          isLastInFile: true,
        }),
      )
      return
    }
    for (let i = 0; i < unified.length; i += 1) {
      const item = unified[i]
      const isLastInFile = i === unified.length - 1
      if (item.type === 'hunk-header') {
        rows.push(makeHunkHeaderRow(item.hunk, `uh:${rowFileKey}:${item.key}`, isLastInFile))
      } else if (item.type === 'context-expand') {
        rows.push(makeContextExpandRow(item.gap, `ce:${rowFileKey}:${item.key}`, isLastInFile))
      } else {
        rows.push(makeUnifiedLineRow(item, `ul:${rowFileKey}:${item.key}`, isLastInFile))
      }
    }
    return
  }

  const split = buildSplitRows(diffState.diff, expandOpts)
  if (split.length === 0) {
    rows.push(
      makeNoticeRow({
        key: `notice:${rowFileKey}`,
        notice: 'empty',
        isLastInFile: true,
      }),
    )
    return
  }
  for (let i = 0; i < split.length; i += 1) {
    const item = split[i]
    const isLastInFile = i === split.length - 1
    if (item.type === 'hunk-header') {
      rows.push(makeHunkHeaderRow(item.hunk, `sh:${rowFileKey}:${item.key}`, isLastInFile))
    } else if (item.type === 'context-expand') {
      rows.push(makeContextExpandRow(item.gap, `ce:${rowFileKey}:${item.key}`, isLastInFile))
    } else {
      rows.push(makeSplitLineRow(item, `sl:${rowFileKey}:${item.key}`, isLastInFile))
    }
  }
}

/** 将全部变更文件扁平化为单一虚拟滚动行描述 */
export function buildReviewRows(input: {
  commitHash: string
  files: readonly CommitFileChange[]
  expanded: ReadonlySet<string>
  svgSourcePaths?: ReadonlySet<string>
  diffs: ReadonlyMap<string, FileDiffState>
  mode: DiffViewMode
  canExpandContext?: boolean
  expandedByFile?: ReadonlyMap<string, ExpandedContextEntry> | null
}): {
  rows: ReviewRow[]
  fileHeaderIndexes: number[]
  fileEndIndexes: number[]
} {
  const {
    commitHash,
    files,
    expanded,
    svgSourcePaths,
    diffs,
    mode,
    canExpandContext = false,
    expandedByFile,
  } = input
  const rows: ReviewRow[] = []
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
      appendDiffContentRows({
        rows,
        rowFileKey: fileKey,
        diffState: diffs.get(file.path),
        mode,
        supportsContextExpand: canExpandContext,
        expandedContext: expandedByFile?.get(file.path) ?? null,
        makeNoticeRow: (notice): ReviewRow => ({
          type: 'notice',
          fileIndex,
          ...notice,
        }),
        makeHunkHeaderRow: (hunk, key, isLastInFile): ReviewRow => ({
          type: 'hunk-header',
          key,
          fileIndex,
          header: hunk.header,
          isLastInFile,
        }),
        makeContextExpandRow: (gap, key, isLastInFile): ReviewRow => ({
          type: 'context-expand',
          key,
          fileIndex,
          gap,
          isLastInFile,
        }),
        makeUnifiedLineRow: (row, key, isLastInFile): ReviewRow => ({
          type: 'line',
          key,
          fileIndex,
          row,
          isLastInFile,
        }),
        makeSplitLineRow: (row, key, isLastInFile): ReviewRow => ({
          type: 'split-line',
          key,
          fileIndex,
          row,
          isLastInFile,
        }),
      })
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

export type ReviewFileStepTarget =
  | { kind: 'file'; fileIndex: number }
  | { kind: 'top' }
  | null

/** 计算「全部文件」审阅模式下 ⌥↑ / ⌥↓ 的下一跳转目标（按文件索引步进，解决页底触底与折叠间距定位问题）。 */
export function resolveReviewFileStep(input: {
  fileStarts: readonly number[]
  scrollTop: number
  lockedFileIndex: number | null
  delta: -1 | 1
}): ReviewFileStepTarget {
  const { fileStarts, scrollTop, lockedFileIndex, delta } = input
  const count = fileStarts.length
  if (count === 0) return null

  let baseline: number
  if (
    lockedFileIndex !== null &&
    lockedFileIndex >= 0 &&
    lockedFileIndex < count
  ) {
    baseline = lockedFileIndex
  } else if (scrollTop < fileStarts[0] - 4) {
    baseline = -1
  } else {
    baseline = 0
    for (let i = 0; i < count; i += 1) {
      if (fileStarts[i] <= scrollTop + 4) {
        baseline = i
      } else {
        break
      }
    }
  }

  if (delta === 1) {
    return baseline + 1 < count ? { kind: 'file', fileIndex: baseline + 1 } : null
  }

  if (baseline > 0) {
    return { kind: 'file', fileIndex: baseline - 1 }
  }
  if (baseline === 0 || scrollTop > 0) {
    return { kind: 'top' }
  }
  return null
}
