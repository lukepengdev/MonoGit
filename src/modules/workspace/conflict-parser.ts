import type {
  ConflictBlockSegment,
  ConflictFileData,
  ConflictSegment,
} from '@/lib/tauri'

export type ConflictBlockChoice = 'ours' | 'theirs' | 'both'
export type ConflictBothOrder = 'ours-first' | 'theirs-first'

export interface ConflictBlockDecision {
  choice: ConflictBlockChoice
  bothOrder: ConflictBothOrder
}

export type ConflictDecisionMap = Readonly<Record<number, ConflictBlockDecision>>

const MIN_MARKER_LEN = 7

function isLabeledMarkerLine(line: string, ch: '<' | '>'): boolean {
  let count = 0
  while (count < line.length && line[count] === ch) {
    count += 1
  }
  if (count < MIN_MARKER_LEN) return false
  if (count === line.length) return true
  return line[count] === ' '
}

/** 检测文本中是否包含未解决的冲突起止标记（与后端一致，不误报 Markdown `=======`）。 */
export function hasConflictMarkersInText(text: string): boolean {
  const lines = text.split('\n')
  for (const raw of lines) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (isLabeledMarkerLine(line, '<') || isLabeledMarkerLine(line, '>')) {
      return true
    }
  }
  return false
}

/** 提取全部冲突块段。 */
export function getConflictBlocks(data: ConflictFileData | null): ConflictBlockSegment[] {
  if (!data) return []
  return data.segments.filter(
    (segment): segment is ConflictBlockSegment => segment.kind === 'conflict',
  )
}

/** 判断该冲突文件是否可启用块级裁决画布（非二进制、非超大、存在结构化且无畸形标记的冲突块）。 */
export function canUseBlockResolver(data: ConflictFileData | null): boolean {
  return Boolean(
    data &&
      data.exists &&
      !data.isBinary &&
      !data.tooLarge &&
      !data.hasMalformedMarkers &&
      data.conflictCount > 0,
  )
}

/** 判断文件是否属于「外部编辑器已清除冲突标记」后的净文本态。 */
export function isExternallyCleanedConflict(
  data: ConflictFileData | null,
  hadMarkersOrOpenedExternally: boolean,
): boolean {
  return Boolean(
    hadMarkersOrOpenedExternally &&
      data &&
      data.exists &&
      !data.isBinary &&
      !data.tooLarge &&
      !data.hasConflictMarkers &&
      !data.hasMalformedMarkers &&
      data.conflictCount === 0,
  )
}

/** 根据块级选择返回该块裁决后的最终代码行数组。 */
export function resolveBlockLines(
  block: ConflictBlockSegment,
  decision: ConflictBlockDecision,
): string[] {
  switch (decision.choice) {
    case 'ours':
      return [...block.oursLines]
    case 'theirs':
      return [...block.theirsLines]
    case 'both':
      return decision.bothOrder === 'theirs-first'
        ? [...block.theirsLines, ...block.oursLines]
        : [...block.oursLines, ...block.theirsLines]
  }
}

/** 统计已裁决冲突块数量。 */
export function countResolvedBlocks(
  blocks: readonly ConflictBlockSegment[],
  decisions: ConflictDecisionMap,
): number {
  let count = 0
  for (const block of blocks) {
    if (decisions[block.id] !== undefined) {
      count += 1
    }
  }
  return count
}

/** 判断文件内所有冲突块是否均已裁决。 */
export function isAllConflictsResolved(
  data: ConflictFileData | null,
  decisions: ConflictDecisionMap,
): boolean {
  if (!canUseBlockResolver(data)) return false
  const blocks = getConflictBlocks(data)
  return blocks.length > 0 && countResolvedBlocks(blocks, decisions) === blocks.length
}

/** 构建全选我方/全选对方的裁决映射。 */
export function buildBatchDecisions(
  blocks: readonly ConflictBlockSegment[],
  choice: ConflictBlockChoice,
  bothOrder: ConflictBothOrder = 'ours-first',
): Record<number, ConflictBlockDecision> {
  const next: Record<number, ConflictBlockDecision> = {}
  for (const block of blocks) {
    next[block.id] = { choice, bothOrder }
  }
  return next
}

/** 按步进方向在冲突块之间循环定位目标块 ID。 */
export function stepConflictBlockId(
  blocks: readonly ConflictBlockSegment[],
  currentId: number | null,
  delta: -1 | 1,
): number | null {
  if (blocks.length === 0) return null
  if (currentId === null) {
    return delta > 0 ? blocks[0].id : blocks[blocks.length - 1].id
  }
  const idx = blocks.findIndex((b) => b.id === currentId)
  if (idx === -1) return blocks[0].id
  const nextIdx = (idx + delta + blocks.length) % blocks.length
  return blocks[nextIdx].id
}

/** 查找下一个尚未裁决的冲突块 ID（用于连续裁决跳转与外部编辑器定位行号）。 */
export function findNextUnresolvedBlockId(
  blocks: readonly ConflictBlockSegment[],
  decisions: ConflictDecisionMap,
  afterId: number | null = null,
): number | null {
  if (blocks.length === 0) return null
  const startIdx =
    afterId === null ? 0 : Math.max(0, blocks.findIndex((b) => b.id === afterId) + 1)

  for (let offset = 0; offset < blocks.length; offset += 1) {
    const candidate = blocks[(startIdx + offset) % blocks.length]
    if (decisions[candidate.id] === undefined) {
      return candidate.id
    }
  }
  return null
}

/** 按当前焦点块或首个未裁决块计算推荐跳转的 1-based 行号（供外部编辑器 `--goto`）。 */
export function resolveTargetEditorLine(
  data: ConflictFileData | null,
  decisions: ConflictDecisionMap,
  activeBlockId: number | null,
): number | undefined {
  const blocks = getConflictBlocks(data)
  if (blocks.length === 0) return undefined
  if (activeBlockId !== null) {
    const active = blocks.find((b) => b.id === activeBlockId)
    if (active) return active.startLine
  }
  const unresolvedId = findNextUnresolvedBlockId(blocks, decisions, null)
  if (unresolvedId !== null) {
    const target = blocks.find((b) => b.id === unresolvedId)
    if (target) return target.startLine
  }
  return blocks[0]?.startLine
}

function fnv1aUpdate(hash: number, text: string): number {
  let h = hash
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

/**
 * 计算冲突文件的稳定内容指纹（纳入段结构、起止行、标签与全部文本行内容哈希）。
 * - 同内容多次重读（新对象引用）得到相同指纹，避免 400ms 监听刷新误清空正在裁决的选择；
 * - 任意等长或不等长文本变动都会改变指纹，确保外部改动后重新裁决。
 */
export function buildConflictFingerprint(data: ConflictFileData): string {
  let hash = 2166136261
  hash = fnv1aUpdate(hash, `${data.path}\0${data.lineEnding}\0${data.trailingNewline ? 1 : 0}`)
  for (const segment of data.segments) {
    if (segment.kind === 'context') {
      hash = fnv1aUpdate(hash, `\x01ctx:${segment.startLine}-${segment.endLine}`)
      for (const line of segment.lines) {
        hash = fnv1aUpdate(hash, `\x02${line}`)
      }
    } else {
      hash = fnv1aUpdate(
        hash,
        `\x01blk:${segment.id}:${segment.startLine}-${segment.endLine}:${segment.oursLabel}:${segment.baseLabel ?? ''}:${segment.theirsLabel}`,
      )
      for (const line of segment.oursLines) {
        hash = fnv1aUpdate(hash, `\x03${line}`)
      }
      if (segment.baseLines) {
        hash = fnv1aUpdate(hash, '\x04B')
        for (const line of segment.baseLines) {
          hash = fnv1aUpdate(hash, `\x05${line}`)
        }
      }
      for (const line of segment.theirsLines) {
        hash = fnv1aUpdate(hash, `\x06${line}`)
      }
    }
  }
  return `${data.path}\0${data.byteSize}\0${data.conflictCount}\0${hash.toString(16)}`
}

/**
 * 将所有上下文段与已裁决的冲突块合成为可写回磁盘的最终文本，保留原始换行符（LF/CRLF）与末尾换行。
 * 若存在未裁决块则抛出错误。
 */
export function composeResolvedContent(
  data: ConflictFileData,
  decisions: ConflictDecisionMap,
): string {
  const outputLines: string[] = []
  for (const segment of data.segments) {
    appendSegmentLines(segment, decisions, outputLines)
  }
  if (outputLines.length === 0) {
    return ''
  }
  const eol = data.lineEnding === '\r\n' ? '\r\n' : '\n'
  const joined = outputLines.join(eol)
  return data.trailingNewline ? `${joined}${eol}` : joined
}

function appendSegmentLines(
  segment: ConflictSegment,
  decisions: ConflictDecisionMap,
  out: string[],
): void {
  if (segment.kind === 'context') {
    for (const line of segment.lines) {
      out.push(line)
    }
    return
  }
  const decision = decisions[segment.id]
  if (!decision) {
    throw new Error(`Conflict block #${segment.id} is unresolved`)
  }
  const chosen = resolveBlockLines(segment, decision)
  for (const line of chosen) {
    out.push(line)
  }
}
