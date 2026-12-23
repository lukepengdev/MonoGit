import type { SplitRow, UnifiedRow } from './diff-helpers'

export interface TextMatchRange {
  start: number
  end: number
}

export interface DiffFindMatch {
  rowIndex: number
  side?: 'left' | 'right' | 'both'
  start: number
  end: number
}

/** 在单行文本中查找非重叠命中区间（防空串死循环，兼容区分/不区分大小写） */
export function findMatchesInText(
  text: string,
  query: string,
  caseSensitive: boolean,
): TextMatchRange[] {
  const needle = query
  if (!needle || !text) return []

  const haystack = caseSensitive ? text : text.toLowerCase()
  const target = caseSensitive ? needle : needle.toLowerCase()
  if (!target) return []

  const ranges: TextMatchRange[] = []
  let offset = 0
  while (offset <= haystack.length - target.length) {
    const idx = haystack.indexOf(target, offset)
    if (idx === -1) break
    const end = idx + target.length
    if (end <= text.length) {
      ranges.push({ start: idx, end })
    }
    offset = end > idx ? end : idx + 1
  }
  return ranges
}

export interface DiffSearchRow {
  readonly type: string
}

export function searchUnifiedRows(
  rows: readonly DiffSearchRow[],
  query: string,
  caseSensitive: boolean,
): DiffFindMatch[] {
  if (!query) return []
  const matches: DiffFindMatch[] = []
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const item = rows[rowIndex]
    if (item.type !== 'line') continue
    const wrapper = item as { row?: Extract<UnifiedRow, { type: 'line' }> }
    const lineRow =
      wrapper.row ?? (item as unknown as Extract<UnifiedRow, { type: 'line' }>)
    if (!lineRow || typeof lineRow.content !== 'string') continue
    const hits = findMatchesInText(lineRow.content, query, caseSensitive)
    for (const hit of hits) {
      matches.push({ rowIndex, start: hit.start, end: hit.end })
    }
  }
  return matches
}

export function searchSplitRows(
  rows: readonly DiffSearchRow[],
  query: string,
  caseSensitive: boolean,
): DiffFindMatch[] {
  if (!query) return []
  const matches: DiffFindMatch[] = []
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const item = rows[rowIndex]
    if (item.type !== 'split-line') continue
    const wrapper = item as { row?: Extract<SplitRow, { type: 'split-line' }> }
    const splitRow =
      wrapper.row ?? (item as unknown as Extract<SplitRow, { type: 'split-line' }>)
    if (!splitRow || !('left' in splitRow) || !('right' in splitRow)) continue

    const sameUnchangedContext =
      splitRow.left !== null &&
      splitRow.right !== null &&
      splitRow.left.kind === 'context' &&
      splitRow.right.kind === 'context' &&
      splitRow.left.content === splitRow.right.content

    if (sameUnchangedContext && splitRow.left) {
      const hits = findMatchesInText(splitRow.left.content, query, caseSensitive)
      for (const hit of hits) {
        matches.push({ rowIndex, side: 'both', start: hit.start, end: hit.end })
      }
      continue
    }

    if (splitRow.left) {
      const leftHits = findMatchesInText(splitRow.left.content, query, caseSensitive)
      for (const hit of leftHits) {
        matches.push({ rowIndex, side: 'left', start: hit.start, end: hit.end })
      }
    }
    if (splitRow.right) {
      const rightHits = findMatchesInText(splitRow.right.content, query, caseSensitive)
      for (const hit of rightHits) {
        matches.push({ rowIndex, side: 'right', start: hit.start, end: hit.end })
      }
    }
  }
  return matches
}
