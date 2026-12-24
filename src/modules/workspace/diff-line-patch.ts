import type { DiffHunk, DiffLine, FileDiff, HunkAction } from '@/lib/tauri'

export interface HunkSelectionStats {
  total: number
  additions: number
  deletions: number
  allSelected: boolean
}

export interface LinePatchPayload {
  path: string
  staged: boolean
  hunkId: string
  hunkHeader: string
  fileHeader: string
  hunkRawPatch: string
  action: HunkAction
  selectedCount: number
  additions: number
  deletions: number
}

export interface HunkLineSelectionEntry {
  /** Hunk 内容签名（rawPatch），用于 Diff 刷新后自动失效旧选区 */
  hunkSignature: string
  /** 当前 Hunk 内已选中的 hunk.lines 下标集合（仅包含 add / delete 行） */
  lineIndices: ReadonlySet<number>
  /** Shift 区间连选的锚点及上次操作意图 */
  anchor: { lineIndex: number; selected: boolean } | null
}

export type LineSelectionMap = ReadonlyMap<string, HunkLineSelectionEntry>

const EMPTY_INDEX_SET: ReadonlySet<number> = new Set<number>()
const DEFAULT_NO_NEWLINE_TEXT = '\\ No newline at end of file'

/** 仅新增（+）与删除（-）行支持行级勾选 */
export function isSelectableDiffLine(line: Pick<DiffLine, 'kind'>): boolean {
  return line.kind === 'add' || line.kind === 'delete'
}

/**
 * 判断当前 FileDiff 是否允许启用行级选择：
 * 禁止只读（历史/储藏）、未跟踪（?）、冲突（U / combined diff）、二进制与超大文件。
 */
export function canSelectLinesInDiff(
  diff: FileDiff | null,
  options?: { readOnly?: boolean; fileStatus?: string | null; ignoreWhitespace?: boolean },
): boolean {
  if (!diff || options?.readOnly || options?.ignoreWhitespace) return false
  if (diff.isUntracked || diff.isBinary || diff.tooLarge) return false
  if (options?.fileStatus === '?' || options?.fileStatus === 'U') return false
  const trimmedHeader = diff.fileHeader.trim()
  if (!trimmedHeader) return false
  if (
    trimmedHeader.startsWith('diff --cc ') ||
    trimmedHeader.startsWith('diff --combined ')
  ) {
    return false
  }
  return true
}

/** 返回 Hunk 中全部可勾选行（+ / -）在 hunk.lines 中的下标序列 */
export function getSelectableLineIndices(hunk: DiffHunk): number[] {
  const result: number[] = []
  for (let i = 0; i < hunk.lines.length; i += 1) {
    if (isSelectableDiffLine(hunk.lines[i])) {
      result.push(i)
    }
  }
  return result
}

/** 构造多文件/单文件视图通用的 Hunk 选区唯一键 */
export function makeHunkSelectionKey(fileKey: string, hunkId: string): string {
  return `${fileKey}\0${hunkId}`
}

/** 读取与当前 Hunk 内容匹配的已选行下标集合；若 Hunk 已刷新则返回空集合 */
export function getValidHunkSelection(
  selections: LineSelectionMap,
  selectionKey: string,
  hunk: DiffHunk,
): ReadonlySet<number> {
  const entry = selections.get(selectionKey)
  if (!entry || entry.hunkSignature !== hunk.rawPatch) {
    return EMPTY_INDEX_SET
  }
  return entry.lineIndices
}

/** 统计当前 Hunk 内已选行的总数、新增数、删除数以及是否已全选此块 */
export function getHunkSelectionStats(
  hunk: DiffHunk,
  selectedIndices: ReadonlySet<number>,
): HunkSelectionStats {
  let selectableCount = 0
  let additions = 0
  let deletions = 0

  for (let i = 0; i < hunk.lines.length; i += 1) {
    const line = hunk.lines[i]
    if (!isSelectableDiffLine(line)) continue
    selectableCount += 1
    if (!selectedIndices.has(i)) continue
    if (line.kind === 'add') {
      additions += 1
    } else if (line.kind === 'delete') {
      deletions += 1
    }
  }

  const total = additions + deletions
  return {
    total,
    additions,
    deletions,
    allSelected: selectableCount > 0 && total === selectableCount,
  }
}

/** 单击或 Shift+单击区间连选切换 Hunk 内某变更行的选中状态 */
export function toggleHunkLineSelection(input: {
  selections: LineSelectionMap
  selectionKey: string
  hunk: DiffHunk
  lineIndex: number
  shiftKey: boolean
}): LineSelectionMap {
  const { selections, selectionKey, hunk, lineIndex, shiftKey } = input
  const targetLine = hunk.lines[lineIndex]
  if (!targetLine || !isSelectableDiffLine(targetLine)) {
    return selections
  }

  const existing = selections.get(selectionKey)
  const validExisting =
    existing && existing.hunkSignature === hunk.rawPatch ? existing : undefined
  const nextIndices = new Set<number>(validExisting?.lineIndices ?? [])

  let nextAnchor: { lineIndex: number; selected: boolean }

  if (shiftKey && validExisting?.anchor) {
    const start = Math.min(validExisting.anchor.lineIndex, lineIndex)
    const end = Math.max(validExisting.anchor.lineIndex, lineIndex)
    const targetSelected = validExisting.anchor.selected

    for (let i = start; i <= end; i += 1) {
      const line = hunk.lines[i]
      if (!line || !isSelectableDiffLine(line)) continue
      if (targetSelected) {
        nextIndices.add(i)
      } else {
        nextIndices.delete(i)
      }
    }
    nextAnchor = { lineIndex, selected: targetSelected }
  } else {
    const nextSelected = !nextIndices.has(lineIndex)
    if (nextSelected) {
      nextIndices.add(lineIndex)
    } else {
      nextIndices.delete(lineIndex)
    }
    nextAnchor = { lineIndex, selected: nextSelected }
  }

  const nextMap = new Map<string, HunkLineSelectionEntry>(selections)
  if (nextIndices.size === 0) {
    nextMap.delete(selectionKey)
  } else {
    nextMap.set(selectionKey, {
      hunkSignature: hunk.rawPatch,
      lineIndices: nextIndices,
      anchor: nextAnchor,
    })
  }
  return nextMap
}

/** 一键全选当前 Hunk 内所有变更行 */
export function selectAllLinesInHunk(
  selections: LineSelectionMap,
  selectionKey: string,
  hunk: DiffHunk,
): LineSelectionMap {
  const allIndices = getSelectableLineIndices(hunk)
  if (allIndices.length === 0) return selections

  const nextMap = new Map<string, HunkLineSelectionEntry>(selections)
  nextMap.set(selectionKey, {
    hunkSignature: hunk.rawPatch,
    lineIndices: new Set<number>(allIndices),
    anchor: { lineIndex: allIndices[allIndices.length - 1], selected: true },
  })
  return nextMap
}

/** 清空指定 Hunk 的已选行 */
export function clearHunkLineSelection(
  selections: LineSelectionMap,
  selectionKey: string,
): LineSelectionMap {
  if (!selections.has(selectionKey)) return selections
  const nextMap = new Map<string, HunkLineSelectionEntry>(selections)
  nextMap.delete(selectionKey)
  return nextMap
}

/** 判断选区集合中是否仍有至少一个与当前有效 Hunk 匹配的选中行 */
export function hasAnyActiveLineSelection(
  selections: LineSelectionMap,
  validHunkSignatures: ReadonlyMap<string, string>,
): boolean {
  for (const [key, entry] of selections) {
    if (entry.lineIndices.size > 0 && validHunkSignatures.get(key) === entry.hunkSignature) {
      return true
    }
  }
  return false
}

/** 清理已失效（文件切换或 Hunk 内容变更）的选区条目，未变化时返回原引用 */
export function pruneStaleLineSelections(
  selections: LineSelectionMap,
  validHunkSignatures: ReadonlyMap<string, string>,
): LineSelectionMap {
  let nextMap: Map<string, HunkLineSelectionEntry> | undefined
  for (const [key, entry] of selections) {
    if (entry.lineIndices.size === 0 || validHunkSignatures.get(key) !== entry.hunkSignature) {
      nextMap ??= new Map(selections)
      nextMap.delete(key)
    }
  }
  return nextMap ?? selections
}

function splitPreservingLines(raw: string): string[] {
  if (!raw) return []
  const out: string[] = []
  let start = 0
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === '\n') {
      out.push(raw.slice(start, i + 1))
      start = i + 1
    }
  }
  if (start < raw.length) {
    out.push(raw.slice(start))
  }
  return out
}

function extractRawBodyLines(rawPatch: string): string[] {
  const lines = splitPreservingLines(rawPatch)
  if (lines.length === 0) return []
  return lines[0].startsWith('@@') ? lines.slice(1) : []
}

function extractHunkHeaderSuffix(header: string): string {
  const closeIdx = header.indexOf(' @@', 2)
  if (closeIdx === -1) return ''
  return header.slice(closeIdx + 3)
}

function deriveCounterpartPathLine(line: string, targetSide: 'a' | 'b'): string {
  const fromPrefix = targetSide === 'a' ? '+++ ' : '--- '
  const toPrefix = targetSide === 'a' ? '--- ' : '+++ '
  const fromSide = targetSide === 'a' ? 'b/' : 'a/'
  const toSide = targetSide === 'a' ? 'a/' : 'b/'
  const rawPath = line.startsWith(fromPrefix) ? line.slice(fromPrefix.length) : line
  if (rawPath.startsWith(fromSide)) {
    return `${toPrefix}${toSide}${rawPath.slice(fromSide.length)}`
  }
  if (rawPath.startsWith(`"${fromSide}`)) {
    return `${toPrefix}"${toSide}${rawPath.slice(fromSide.length + 1)}`
  }
  return `${toPrefix}${rawPath}`
}

/**
 * 针对新增/删除/重命名文件的部分行补丁归一化 fileHeader：
 * - 新增文件部分 unstage/discard 时（oldCount > 0），不能保留 `new file mode` 与 `--- /dev/null`，
 *   否则 `git apply --reverse` 会将其视作整文件删除而失败；
 * - 删除文件部分 stage 时（newCount > 0），不能保留 `deleted file mode` 与 `+++ /dev/null`，
 *   否则 `git apply --cached` 会将其视作整文件删除而失败；
 * - 重命名文件部分 unstage 时，仅对当前已暂存目标路径（b/newPath）回退所选行，避免误撤销重命名本身。
 */
function normalizeFileHeaderForPartialPatch(
  fileHeader: string,
  action: HunkAction,
  oldCount: number,
  newCount: number,
): string {
  const rawLines = splitPreservingLines(fileHeader).map((line) =>
    line.endsWith('\n') ? line.slice(0, -1) : line,
  )
  if (rawLines.length === 0) return fileHeader

  const oldPathLine = rawLines.find((l) => l.startsWith('--- '))
  const newPathLine = rawLines.find((l) => l.startsWith('+++ '))

  const asModifiedFile = (modePrefix: string, missingPath: string, replacement: string) => {
    const lines = rawLines
      .filter((line) => !line.startsWith(modePrefix) && !line.startsWith('index '))
      .map((line) => line === missingPath ? replacement : line)
    return `${lines.join('\n')}\n`
  }

  // 场景 1：新文件部分反向应用（保留部分行）
  if (
    (action === 'unstage' || action === 'discard') &&
    oldPathLine === '--- /dev/null' &&
    newPathLine &&
    newPathLine !== '+++ /dev/null' &&
    oldCount > 0
  ) {
    const derivedOld = deriveCounterpartPathLine(newPathLine, 'a')
    return asModifiedFile('new file mode ', oldPathLine, derivedOld)
  }

  // 场景 2：已删除文件部分正向暂存（索引仍保留部分行）
  if (
    action === 'stage' &&
    newPathLine === '+++ /dev/null' &&
    oldPathLine &&
    oldPathLine !== '--- /dev/null' &&
    newCount > 0
  ) {
    const derivedNew = deriveCounterpartPathLine(oldPathLine, 'b')
    return asModifiedFile('deleted file mode ', newPathLine, derivedNew)
  }

  // 场景 3：已暂存重命名文件部分取消暂存（仅在目标路径上回退选中行，保持重命名）
  const hasRename = rawLines.some((l) => l.startsWith('rename from '))
  if (
    action === 'unstage' &&
    hasRename &&
    newPathLine &&
    newPathLine !== '+++ /dev/null' &&
    oldCount > 0
  ) {
    const derivedOld = deriveCounterpartPathLine(newPathLine, 'a')
    const targetOldPath = derivedOld.slice('--- '.length)
    const targetNewPath = newPathLine.slice('+++ '.length)
    return `diff --git ${targetOldPath} ${targetNewPath}\n${derivedOld}\n${newPathLine}\n`
  }

  return fileHeader.endsWith('\n') ? fileHeader : `${fileHeader}\n`
}

interface ContentLineEntry {
  kind: 'context' | 'add' | 'delete'
  selected: boolean
  text: string
  noNewlineText: string
}

/**
 * 基于 FileDiff / DiffHunk 与选中行下标构造合法的局部 Unified Patch：
 * - `stage`（正向 apply 到 index）：
 *   选中 `+` 保留为 `+`，选中 `-` 保留为 `-`，未选中 `-` 转为 `' '` 上下文，未选中 `+` 省略。
 * - `unstage`（`--cached --reverse`）与 `discard`（工作区 `--reverse`）：
 *   选中 `+` 保留为 `+`，选中 `-` 保留为 `-`，未选中 `+` 转为 `' '` 上下文，未选中 `-` 省略。
 * - 精准处理 `\ No newline at end of file`、CRLF 换行符、重算 `@@ -oldStart,oldCount +newStart,newCount @@`，
 *   并对新增/删除/重命名文件的部分补丁归一化 fileHeader。
 */
export function buildLinePatch(
  diff: FileDiff,
  hunk: DiffHunk,
  selectedIndices: ReadonlySet<number>,
  action: HunkAction,
): LinePatchPayload | null {
  if (!diff.fileHeader.trim() || hunk.lines.length === 0) {
    return null
  }

  const { additions, deletions, total: selectedCount } = getHunkSelectionStats(hunk, selectedIndices)
  if (selectedCount === 0) return null

  const rawBodyLines = extractRawBodyLines(hunk.rawPatch)
  const useRawEol = rawBodyLines.length === hunk.lines.length
  const entries: ContentLineEntry[] = []
  for (let i = 0; i < hunk.lines.length; i += 1) {
    const line = hunk.lines[i]
    if (line.kind === 'noNewline') {
      const prev = entries[entries.length - 1]
      if (prev) prev.noNewlineText = line.content || DEFAULT_NO_NEWLINE_TEXT
      continue
    }

    const eol = useRawEol && rawBodyLines[i].endsWith('\r\n') ? '\r\n' : '\n'
    entries.push({
      kind: line.kind,
      selected: selectedIndices.has(i),
      text: line.content + eol,
      noNewlineText: '',
    })
  }

  let body = ''
  let oldCount = 0
  let newCount = 0
  const emit = (prefix: ' ' | '+' | '-', entry: ContentLineEntry, keepMarker = true) => {
    if (prefix !== '+') oldCount += 1
    if (prefix !== '-') newCount += 1
    body += prefix + entry.text
    if (keepMarker && entry.noNewlineText) body += `${entry.noNewlineText}\n`
  }

  for (let pos = 0; pos < entries.length; pos += 1) {
    const entry = entries[pos]
    if (entry.kind === 'context') {
      emit(' ', entry)
      continue
    }
    if (entry.kind === 'add' && entry.selected) {
      emit('+', entry)
      continue
    }

    if (action === 'stage') {
      if (entry.kind === 'add') continue
      if (entry.selected) {
        emit('-', entry)
      } else if (
        entry.noNewlineText &&
        entries.slice(pos + 1).some((later) => later.kind === 'add' && later.selected)
      ) {
        // 未选中的旧末行保留，但追加新行前必须先补齐换行。
        emit('-', entry)
        emit('+', entry, false)
      } else {
        emit(' ', entry)
      }
      continue
    }

    // 反向应用：仅恢复选中的删除行，保留未选中的新增行。
    if (entry.kind === 'delete' && !entry.selected) continue
    const hasOldLineAfter =
      entry.noNewlineText &&
      entries.slice(pos + 1).some(
        (later) =>
          later.kind === 'context' ||
          (later.kind === 'delete' && later.selected) ||
          (later.kind === 'add' && !later.selected),
      )
    if (entry.kind === 'delete') {
      emit('-', entry, !hasOldLineAfter)
    } else if (hasOldLineAfter) {
      // 后面还有恢复行时，补齐保留行的换行。
      emit('-', entry, false)
      emit('+', entry)
    } else {
      emit(' ', entry)
    }
  }

  const oldStart = oldCount === 0 ? 0 : hunk.oldStart === 0 ? 1 : hunk.oldStart
  const newStart = newCount === 0 ? 0 : hunk.newStart === 0 ? 1 : hunk.newStart
  const suffix = extractHunkHeaderSuffix(hunk.header)
  const hunkHeader = `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@${suffix}`

  const hunkRawPatch = `${hunkHeader}\n${body}`
  const fileHeader = normalizeFileHeaderForPartialPatch(
    diff.fileHeader,
    action,
    oldCount,
    newCount,
  )

  return {
    path: diff.path,
    staged: diff.staged,
    hunkId: hunk.id,
    hunkHeader,
    fileHeader,
    hunkRawPatch,
    action,
    selectedCount,
    additions,
    deletions,
  }
}
