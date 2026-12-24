import type { BlameLine } from '@/lib/tauri'

/**
 * 纯中性灰度年龄热力档位（0 = 最近/最深，3 = 最早/最浅）。
 * 严守 Mono 2.0 无彩色原则，全部映射到 tokens.css 已登记中性令牌。
 */
export type BlameAgeTier = 0 | 1 | 2 | 3

const BLAME_AGE_COLOR_VARS: readonly [string, string, string, string] = [
  'var(--text-primary)',
  'var(--text-secondary)',
  'var(--text-quaternary)',
  'var(--border-hover)',
]

export interface BlameRow extends BlameLine {
  groupId: string
  isGroupStart: boolean
  groupSize: number
  ageTier: BlameAgeTier
  ageColorVar: string
}

export interface BlameTraceFrame {
  filePath: string
  rev: string | null
  label: string
  fromCommitShortHash?: string
}

export interface BlameParentTarget {
  rev: string
  filePath: string
  label: string
}

/** 将年龄档位映射为 Mono 2.0 中性灰度 CSS 变量（近深远浅）。 */
export function blameAgeTierColorVar(tier: BlameAgeTier): string {
  return BLAME_AGE_COLOR_VARS[tier]
}

/**
 * 按文件内提交时间跨度计算单行灰度年龄档位（0=最新，3=最久远）：
 * - 未提交行归为 0 档（最新）；
 * - 若文件仅包含单一时间戳，按距今绝对天数回退分档（7天 / 30天 / 180天）；
 * - 否则按相对时间区间等分为 4 档，确保任何仓库年代跨度均有清晰灰度层次。
 */
export function computeBlameAgeTier(
  authoredAt: number,
  isUncommitted: boolean,
  minTs: number,
  maxTs: number,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): BlameAgeTier {
  if (isUncommitted) return 0
  if (authoredAt <= 0) return 3

  const span = maxTs - minTs
  if (span <= 0) {
    const ageDays = Math.max(0, (nowSeconds - authoredAt) / 86_400)
    if (ageDays <= 7) return 0
    if (ageDays <= 30) return 1
    if (ageDays <= 180) return 2
    return 3
  }

  // ratio 越接近 1 代表越新，0 代表最早
  const ratio = (authoredAt - minTs) / span
  if (ratio >= 0.75) return 0
  if (ratio >= 0.45) return 1
  if (ratio >= 0.18) return 2
  return 3
}

/**
 * 将后端 Blame 行数组转换为可直接虚拟滚动渲染的行模型：
 * 自动合并相邻相同 commitHash 为连续 Blame 块，并计算纯中性灰度热力条颜色。
 */
export function buildBlameRows(
  lines: readonly BlameLine[],
  nowSeconds: number = Math.floor(Date.now() / 1000),
): BlameRow[] {
  if (lines.length === 0) return []

  let minTs = Number.POSITIVE_INFINITY
  let maxTs = Number.NEGATIVE_INFINITY
  for (const line of lines) {
    if (!line.isUncommitted && line.authoredAt > 0) {
      if (line.authoredAt < minTs) minTs = line.authoredAt
      if (line.authoredAt > maxTs) maxTs = line.authoredAt
    }
  }
  if (!Number.isFinite(minTs) || !Number.isFinite(maxTs)) {
    minTs = 0
    maxTs = 0
  }

  // 先识别连续同提交块范围以便回填 groupSize
  const groupRuns: Array<{ start: number; end: number; commitHash: string }> = []
  let i = 0
  while (i < lines.length) {
    const start = i
    const commitHash = lines[i].commitHash
    while (i + 1 < lines.length && lines[i + 1].commitHash === commitHash) {
      i += 1
    }
    groupRuns.push({ start, end: i, commitHash })
    i += 1
  }

  const rows: BlameRow[] = new Array(lines.length)
  for (const run of groupRuns) {
    const groupSize = run.end - run.start + 1
    const groupId = `${run.commitHash}:${lines[run.start].lineNumber}`
    for (let idx = run.start; idx <= run.end; idx += 1) {
      const line = lines[idx]
      const ageTier = computeBlameAgeTier(
        line.authoredAt,
        line.isUncommitted,
        minTs,
        maxTs,
        nowSeconds,
      )
      rows[idx] = {
        ...line,
        groupId,
        isGroupStart: idx === run.start,
        groupSize,
        ageTier,
        ageColorVar: blameAgeTierColorVar(ageTier),
      }
    }
  }

  return rows
}

/** 推入一层父提交追溯栈（避免连续重复压入相同 rev + filePath）。 */
export function pushBlameTraceFrame(
  stack: readonly BlameTraceFrame[],
  next: BlameTraceFrame,
): BlameTraceFrame[] {
  const top = stack[stack.length - 1]
  if (top && top.filePath === next.filePath && top.rev === next.rev) {
    return [...stack]
  }
  return [...stack, next]
}

/** 弹出当前追溯层，始终保留至少 1 层根帧。 */
export function popBlameTraceFrame(
  stack: readonly BlameTraceFrame[],
): BlameTraceFrame[] {
  if (stack.length <= 1) return [...stack]
  return stack.slice(0, stack.length - 1)
}

/**
 * 解析点击「追溯此提交之前 (Parent)」时的目标 rev 与历史路径：
 * - 未提交行与无 `previousCommit` 的文件创建提交返回 null（不可继续向前追溯）；
 * - 若该提交发生过重命名，自动沿 `previousFilename` 穿透追溯旧路径。
 */
export function resolveParentTraceTarget(
  line: Pick<BlameLine, 'isUncommitted' | 'previousCommit' | 'previousFilename'>,
  currentFilePath: string,
): BlameParentTarget | null {
  if (line.isUncommitted || !line.previousCommit) {
    return null
  }
  return {
    rev: line.previousCommit,
    filePath: line.previousFilename?.trim() || currentFilePath,
    label: line.previousCommit.slice(0, 7),
  }
}
