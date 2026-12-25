import type { DiffHunk, DiffLine, DiffLineKind, FileDiff } from '@/lib/tauri'
import {
  buildGapRenderSegments,
  hunkGapEndBefore,
  hunkGapStartAfter,
  hunkPostOffset,
  type ContextGapControl,
  type ExpandedContextEntry,
  type ExpandedContextLineItem,
} from './diff-context-expand'

export interface WordSegment {
  text: string
  emphasized: boolean
}

export type UnifiedRow =
  | {
      type: 'hunk-header'
      key: string
      hunk: DiffHunk
    }
  | {
      type: 'context-expand'
      key: string
      gap: ContextGapControl
    }
  | {
      type: 'line'
      key: string
      hunkId: string
      lineIndex: number
      kind: DiffLineKind
      oldLine: number | null
      newLine: number | null
      content: string
      segments?: WordSegment[]
      isExpandedContext?: boolean
    }

export interface SplitCell {
  hunkId: string
  lineIndex: number
  kind: DiffLineKind
  lineNumber: number | null
  content: string
  segments?: WordSegment[]
}

export type SplitRow =
  | {
      type: 'hunk-header'
      key: string
      hunk: DiffHunk
    }
  | {
      type: 'context-expand'
      key: string
      gap: ContextGapControl
    }
  | {
      type: 'split-line'
      key: string
      hunkId: string
      left: SplitCell | null
      right: SplitCell | null
      isExpandedContext?: boolean
    }

const MAX_WORD_DIFF_CHARS = 500
const MAX_WORD_DIFF_TOKENS = 160

function tokenizeForWordDiff(text: string): string[] {
  return text.match(/\s+|[A-Za-z0-9_]+|./gu) ?? []
}

function mergeSegments(tokens: readonly string[], matched: readonly boolean[]): WordSegment[] {
  if (tokens.length === 0) return []
  const segments: WordSegment[] = []
  let currentEmph = !matched[0]
  let currentText = tokens[0]

  for (let i = 1; i < tokens.length; i += 1) {
    const emph = !matched[i]
    if (emph === currentEmph) {
      currentText += tokens[i]
    } else {
      segments.push({ text: currentText, emphasized: currentEmph })
      currentEmph = emph
      currentText = tokens[i]
    }
  }
  segments.push({ text: currentText, emphasized: currentEmph })
  return segments
}

/**
 * 基于 token 级别 LCS 计算相邻删改行的词级差异高亮；超长行直接降级以免阻塞主线程。
 */
export function computeWordDiff(
  oldText: string,
  newText: string,
): { oldSegments: WordSegment[]; newSegments: WordSegment[] } {
  if (
    oldText.length > MAX_WORD_DIFF_CHARS ||
    newText.length > MAX_WORD_DIFF_CHARS
  ) {
    return {
      oldSegments: oldText ? [{ text: oldText, emphasized: false }] : [],
      newSegments: newText ? [{ text: newText, emphasized: false }] : [],
    }
  }

  const oldTokens = tokenizeForWordDiff(oldText)
  const newTokens = tokenizeForWordDiff(newText)

  if (
    oldTokens.length > MAX_WORD_DIFF_TOKENS ||
    newTokens.length > MAX_WORD_DIFF_TOKENS
  ) {
    return {
      oldSegments: oldText ? [{ text: oldText, emphasized: false }] : [],
      newSegments: newText ? [{ text: newText, emphasized: false }] : [],
    }
  }

  const n = oldTokens.length
  const m = newTokens.length
  const cols = m + 1
  const dp = new Uint16Array((n + 1) * cols)

  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      if (oldTokens[i] === newTokens[j]) {
        dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)] + 1
      } else {
        const down = dp[(i + 1) * cols + j]
        const right = dp[i * cols + (j + 1)]
        dp[i * cols + j] = down >= right ? down : right
      }
    }
  }

  const oldMatched = new Array<boolean>(n).fill(false)
  const newMatched = new Array<boolean>(m).fill(false)
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (oldTokens[i] === newTokens[j]) {
      oldMatched[i] = true
      newMatched[j] = true
      i += 1
      j += 1
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
      i += 1
    } else {
      j += 1
    }
  }

  return {
    oldSegments: mergeSegments(oldTokens, oldMatched),
    newSegments: mergeSegments(newTokens, newMatched),
  }
}

interface PairedBlocks {
  deleteLines: DiffLine[]
  addLines: DiffLine[]
  nextIndex: number
}

function consumeChangeBlocks(lines: readonly DiffLine[], startIndex: number): PairedBlocks {
  const deleteLines: DiffLine[] = []
  const addLines: DiffLine[] = []
  let idx = startIndex

  while (idx < lines.length && lines[idx].kind === 'delete') {
    deleteLines.push(lines[idx])
    idx += 1
  }
  while (idx < lines.length && lines[idx].kind === 'add') {
    addLines.push(lines[idx])
    idx += 1
  }

  return { deleteLines, addLines, nextIndex: idx }
}

/** index 是间隙之后的 Hunk 下标，末尾间隙取 hunks.length。 */
function contextGapAt(
  hunks: readonly DiffHunk[],
  index: number,
  entry: ExpandedContextEntry | null,
) {
  const previous = hunks[index - 1]
  const next = hunks[index]
  const rawStart = previous ? hunkGapStartAfter(previous) : 1
  const rawEnd = next ? hunkGapEndBefore(next) : null
  if (rawEnd !== null && rawStart > rawEnd) return null

  let position: ContextGapControl['position'] = 'between'
  if (!previous) position = 'top'
  else if (!next) position = 'bottom'
  const gapId = position === 'between' ? `between-${index}` : position
  const segments = buildGapRenderSegments({
    gapId,
    position,
    rawStart,
    rawEnd,
    newOffset: previous ? hunkPostOffset(previous) : 0,
    entry,
  })
  return { gapId, ...segments }
}

interface CachedRowsEntry<TRow> {
  supportsContextExpand: boolean
  expandedContext: ExpandedContextEntry | null
  rows: TRow[]
}

const unifiedRowsCache = new WeakMap<FileDiff, CachedRowsEntry<UnifiedRow>>()
const splitRowsCache = new WeakMap<FileDiff, CachedRowsEntry<SplitRow>>()

/** 将结构化 FileDiff 展平为虚拟滚动统一视图行序列（含相邻删改行词级高亮与可选上下文展开）。 */
export function buildUnifiedRows(
  diff: FileDiff,
  options?: {
    supportsContextExpand?: boolean
    expandedContext?: ExpandedContextEntry | null
  },
): UnifiedRow[] {
  const allowExpand = Boolean(options?.supportsContextExpand && diff.hunks.length > 0)
  const expandedEntry = options?.expandedContext ?? null
  const cached = unifiedRowsCache.get(diff)
  if (
    cached &&
    cached.supportsContextExpand === allowExpand &&
    cached.expandedContext === expandedEntry
  ) {
    return cached.rows
  }

  const rows: UnifiedRow[] = []

  const pushGap = (index: number) => {
    const gap = contextGapAt(diff.hunks, index, expandedEntry)
    if (!gap) return
    const { gapId, prefixLines, control, suffixLines } = gap
    const pushLine = (item: ExpandedContextLineItem) => {
      rows.push({
        type: 'line',
        key: `ctx-${gapId}-${item.oldLine}`,
        hunkId: `ctx:${gapId}`,
        lineIndex: -1,
        kind: 'context',
        oldLine: item.oldLine,
        newLine: item.newLine,
        content: item.content,
        isExpandedContext: true,
      })
    }
    prefixLines.forEach(pushLine)
    if (control) {
      rows.push({
        type: 'context-expand',
        key: `expand-${gapId}`,
        gap: control,
      })
    }
    suffixLines.forEach(pushLine)
  }

  for (let hunkIdx = 0; hunkIdx < diff.hunks.length; hunkIdx += 1) {
    const hunk = diff.hunks[hunkIdx]
    if (allowExpand) pushGap(hunkIdx)

    rows.push({
      type: 'hunk-header',
      key: `${hunk.id}-header`,
      hunk,
    })

    let idx = 0
    while (idx < hunk.lines.length) {
      const line = hunk.lines[idx]
      if (line.kind === 'delete' || line.kind === 'add') {
        const block = consumeChangeBlocks(hunk.lines, idx)
        const pairCount = Math.min(block.deleteLines.length, block.addLines.length)
        const delSegments = new Array<WordSegment[] | undefined>(block.deleteLines.length)
        const addSegments = new Array<WordSegment[] | undefined>(block.addLines.length)

        for (let k = 0; k < pairCount; k += 1) {
          const wordDiff = computeWordDiff(
            block.deleteLines[k].content,
            block.addLines[k].content,
          )
          delSegments[k] = wordDiff.oldSegments
          addSegments[k] = wordDiff.newSegments
        }

        for (let d = 0; d < block.deleteLines.length; d += 1) {
          const dl = block.deleteLines[d]
          rows.push({
            type: 'line',
            key: `${hunk.id}-d-${idx}-${d}`,
            hunkId: hunk.id,
            lineIndex: idx + d,
            kind: dl.kind,
            oldLine: dl.oldLine,
            newLine: dl.newLine,
            content: dl.content,
            segments: delSegments[d],
          })
        }

        for (let a = 0; a < block.addLines.length; a += 1) {
          const al = block.addLines[a]
          rows.push({
            type: 'line',
            key: `${hunk.id}-a-${idx}-${a}`,
            hunkId: hunk.id,
            lineIndex: idx + block.deleteLines.length + a,
            kind: al.kind,
            oldLine: al.oldLine,
            newLine: al.newLine,
            content: al.content,
            segments: addSegments[a],
          })
        }

        idx = block.nextIndex
        continue
      }

      rows.push({
        type: 'line',
        key: `${hunk.id}-c-${idx}`,
        hunkId: hunk.id,
        lineIndex: idx,
        kind: line.kind,
        oldLine: line.oldLine,
        newLine: line.newLine,
        content: line.content,
      })
      idx += 1
    }
  }

  if (allowExpand) pushGap(diff.hunks.length)

  unifiedRowsCache.set(diff, {
    supportsContextExpand: allowExpand,
    expandedContext: expandedEntry,
    rows,
  })
  return rows
}

/** 将结构化 FileDiff 展平为虚拟滚动左右分栏视图行序列（含可选上下文展开）。 */
export function buildSplitRows(
  diff: FileDiff,
  options?: {
    supportsContextExpand?: boolean
    expandedContext?: ExpandedContextEntry | null
  },
): SplitRow[] {
  const allowExpand = Boolean(options?.supportsContextExpand && diff.hunks.length > 0)
  const expandedEntry = options?.expandedContext ?? null
  const cached = splitRowsCache.get(diff)
  if (
    cached &&
    cached.supportsContextExpand === allowExpand &&
    cached.expandedContext === expandedEntry
  ) {
    return cached.rows
  }

  const rows: SplitRow[] = []

  const pushGap = (index: number) => {
    const gap = contextGapAt(diff.hunks, index, expandedEntry)
    if (!gap) return
    const { gapId, prefixLines, control, suffixLines } = gap
    const pushLine = (item: ExpandedContextLineItem) => {
      rows.push({
        type: 'split-line',
        key: `ctx-${gapId}-${item.oldLine}`,
        hunkId: `ctx:${gapId}`,
        isExpandedContext: true,
        left: {
          hunkId: `ctx:${gapId}`,
          lineIndex: -1,
          kind: 'context',
          lineNumber: item.oldLine,
          content: item.content,
        },
        right: {
          hunkId: `ctx:${gapId}`,
          lineIndex: -1,
          kind: 'context',
          lineNumber: item.newLine,
          content: item.content,
        },
      })
    }
    prefixLines.forEach(pushLine)
    if (control) {
      rows.push({
        type: 'context-expand',
        key: `expand-${gapId}`,
        gap: control,
      })
    }
    suffixLines.forEach(pushLine)
  }

  for (let hunkIdx = 0; hunkIdx < diff.hunks.length; hunkIdx += 1) {
    const hunk = diff.hunks[hunkIdx]
    if (allowExpand) pushGap(hunkIdx)

    rows.push({
      type: 'hunk-header',
      key: `${hunk.id}-header`,
      hunk,
    })

    let idx = 0
    while (idx < hunk.lines.length) {
      const line = hunk.lines[idx]
      if (line.kind === 'delete' || line.kind === 'add') {
        const block = consumeChangeBlocks(hunk.lines, idx)
        const maxRows = Math.max(block.deleteLines.length, block.addLines.length)

        for (let k = 0; k < maxRows; k += 1) {
          const dl = block.deleteLines[k]
          const al = block.addLines[k]
          let oldSegments: WordSegment[] | undefined
          let newSegments: WordSegment[] | undefined

          if (dl && al) {
            const wordDiff = computeWordDiff(dl.content, al.content)
            oldSegments = wordDiff.oldSegments
            newSegments = wordDiff.newSegments
          }

          rows.push({
            type: 'split-line',
            key: `${hunk.id}-s-${idx}-${k}`,
            hunkId: hunk.id,
            left: dl
              ? {
                  hunkId: hunk.id,
                  lineIndex: idx + k,
                  kind: dl.kind,
                  lineNumber: dl.oldLine,
                  content: dl.content,
                  segments: oldSegments,
                }
              : null,
            right: al
              ? {
                  hunkId: hunk.id,
                  lineIndex: idx + block.deleteLines.length + k,
                  kind: al.kind,
                  lineNumber: al.newLine,
                  content: al.content,
                  segments: newSegments,
                }
              : null,
          })
        }

        idx = block.nextIndex
        continue
      }

      if (line.kind === 'noNewline') {
        rows.push({
          type: 'split-line',
          key: `${hunk.id}-nn-${idx}`,
          hunkId: hunk.id,
          left: {
            hunkId: hunk.id,
            lineIndex: idx,
            kind: 'noNewline',
            lineNumber: null,
            content: line.content,
          },
          right: null,
        })
      } else {
        rows.push({
          type: 'split-line',
          key: `${hunk.id}-c-${idx}`,
          hunkId: hunk.id,
          left: {
            hunkId: hunk.id,
            lineIndex: idx,
            kind: line.kind,
            lineNumber: line.oldLine,
            content: line.content,
          },
          right: {
            hunkId: hunk.id,
            lineIndex: idx,
            kind: line.kind,
            lineNumber: line.newLine,
            content: line.content,
          },
        })
      }
      idx += 1
    }
  }

  if (allowExpand) pushGap(diff.hunks.length)

  splitRowsCache.set(diff, {
    supportsContextExpand: allowExpand,
    expandedContext: expandedEntry,
    rows,
  })
  return rows
}

/** 拆分仓库相对路径为文件名与父目录路径，便于紧凑列表展示。 */
export function formatFileDir(filePath: string): { fileName: string; dirPath: string } {
  const slashIdx = filePath.lastIndexOf('/')
  if (slashIdx === -1) {
    return { fileName: filePath, dirPath: '' }
  }
  return {
    fileName: filePath.slice(slashIdx + 1),
    dirPath: filePath.slice(0, slashIdx),
  }
}

export interface SmartPathParts {
  prefix: string
  fileName: string
  fullDisplay: string
}

function pushUniqueCandidate(list: string[], candidate: string): void {
  if (!list.includes(candidate)) {
    list.push(candidate)
  }
}

/** 生成从完整路径到仅保留文件名的递减目录折叠候选列表。 */
export function buildSmartPathCandidates(
  filePath: string,
  origPath?: string | null,
): { candidates: string[]; fileName: string; fullDisplay: string } {
  const candidates: string[] = []

  if (origPath && origPath !== filePath) {
    const orig = formatFileDir(origPath)
    const next = formatFileDir(filePath)
    const fullDisplay = `${origPath} → ${filePath}`
    const fileName = next.fileName
    const nextDirPrefix = next.dirPath ? `${next.dirPath}/` : ''
    const nextParts = next.dirPath ? next.dirPath.split('/').filter(Boolean) : []

    pushUniqueCandidate(candidates, `${origPath} → ${nextDirPrefix}`)
    if (orig.dirPath && orig.dirPath === next.dirPath) {
      pushUniqueCandidate(candidates, `${next.dirPath}/${orig.fileName} → `)
    }
    if (orig.dirPath) {
      pushUniqueCandidate(candidates, `…/${orig.fileName} → ${nextDirPrefix}`)
    }
    pushUniqueCandidate(candidates, `${orig.fileName} → ${nextDirPrefix}`)
    if (nextParts.length >= 3) {
      pushUniqueCandidate(
        candidates,
        `${orig.fileName} → ${nextParts[0]}/…/${nextParts[nextParts.length - 1]}/`,
      )
    }
    if (nextParts.length >= 2) {
      pushUniqueCandidate(
        candidates,
        `${orig.fileName} → …/${nextParts[nextParts.length - 1]}/`,
      )
    }
    if (nextParts.length >= 1) {
      pushUniqueCandidate(candidates, `${orig.fileName} → …/`)
    }
    pushUniqueCandidate(candidates, `${orig.fileName} → `)
    pushUniqueCandidate(candidates, '… → ')
    pushUniqueCandidate(candidates, '')

    return { candidates, fileName, fullDisplay }
  }

  const { fileName, dirPath } = formatFileDir(filePath)
  const fullDisplay = filePath
  if (!dirPath) {
    return { candidates: [''], fileName, fullDisplay }
  }

  const parts = dirPath.split('/').filter(Boolean)
  pushUniqueCandidate(candidates, `${dirPath}/`)
  if (parts.length >= 3) {
    for (let tail = parts.length - 2; tail >= 1; tail -= 1) {
      pushUniqueCandidate(candidates, `${parts[0]}/…/${parts.slice(-tail).join('/')}/`)
    }
  }
  if (parts.length >= 2) {
    pushUniqueCandidate(candidates, `…/${parts[parts.length - 1]}/`)
  }
  pushUniqueCandidate(candidates, '…/')
  pushUniqueCandidate(candidates, '')

  return { candidates, fileName, fullDisplay }
}

/**
 * 基于可用像素宽度挑选优先完整保留文件名的目录前缀；
 * 若可用宽度尚未测量（<= 0），回退完整前缀以保持 SSR / 测试环境稳定。
 */
export function fitSmartPathParts(
  filePath: string,
  origPath: string | null | undefined,
  availableWidthPx: number,
  measureText: (text: string, isFileName: boolean) => number,
): SmartPathParts {
  const { candidates, fileName, fullDisplay } = buildSmartPathCandidates(filePath, origPath)
  if (availableWidthPx <= 0) {
    return { prefix: candidates[0] ?? '', fileName, fullDisplay }
  }

  const fileWidth = measureText(fileName, true)
  for (const prefix of candidates) {
    if (measureText(prefix, false) + fileWidth <= availableWidthPx) {
      return { prefix, fileName, fullDisplay }
    }
  }

  return { prefix: '', fileName, fullDisplay }
}
