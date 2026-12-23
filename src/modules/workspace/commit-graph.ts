import { tForLocale } from '@/lib/i18n/locales'
import type { Locale } from '@/lib/i18n/types'
import type { CommitRef, CommitSummary } from '@/lib/tauri'

export type GraphEdgeKind =
  | 'pass'
  | 'in'
  | 'out'
  | 'merge-in'
  | 'branch-out'
  | 'merge-out'

export interface GraphEdge {
  fromCol: number
  toCol: number
  kind: GraphEdgeKind
  colorIndex: number
}

export interface GraphRow {
  hash: string
  lane: number
  colorIndex: number
  hasIncoming: boolean
  isMerge: boolean
  laneCount: number
  edges: GraphEdge[]
}

export interface CommitGraphLayout {
  rows: GraphRow[]
  maxLanes: number
}

interface LaneSlot {
  hash: string
  colorIndex: number
}

const CHART_VARS = [
  'var(--chart-1)',
  'var(--chart-2)',
  'var(--chart-3)',
  'var(--chart-4)',
  'var(--chart-5)',
] as const

/** 将泳道色彩索引映射为 Mono 2.0 登记的 CSS 变量（0–4 对应 --chart-1..5，其余回退 --chart-other）。 */
export function laneColorVar(colorIndex: number): string {
  if (colorIndex >= 0 && colorIndex < CHART_VARS.length) {
    return CHART_VARS[colorIndex]
  }
  return 'var(--chart-other)'
}

function allocateColorIndex(
  lanes: readonly (LaneSlot | null)[],
  cursorRef: { next: number },
): number {
  const used = new Set<number>()
  for (const slot of lanes) {
    if (slot && slot.colorIndex < CHART_VARS.length) {
      used.add(slot.colorIndex)
    }
  }
  if (used.size >= CHART_VARS.length) {
    return CHART_VARS.length
  }
  for (let offset = 0; offset < CHART_VARS.length; offset += 1) {
    const candidate = (cursorRef.next + offset) % CHART_VARS.length
    if (!used.has(candidate)) {
      cursorRef.next = (candidate + 1) % CHART_VARS.length
      return candidate
    }
  }
  return CHART_VARS.length
}

function allocateFreeCol(lanes: (LaneSlot | null)[]): number {
  const emptyIdx = lanes.findIndex((slot) => slot === null)
  if (emptyIdx !== -1) return emptyIdx
  lanes.push(null)
  return lanes.length - 1
}

function trimTrailingNulls(lanes: (LaneSlot | null)[]): void {
  while (lanes.length > 0 && lanes[lanes.length - 1] === null) {
    lanes.pop()
  }
}

/**
 * 为按 `--topo-order --date-order` 排列的提交序列计算固定泳道、交汇与分叉拓扑（纯函数，无副作用）。
 */
export function computeCommitGraph(
  commits: readonly CommitSummary[],
): CommitGraphLayout {
  const activeLanes: (LaneSlot | null)[] = []
  const rows: GraphRow[] = []
  const colorCursor = { next: 0 }
  let maxLanes = 1

  for (const commit of commits) {
    const matchingCols: number[] = []
    for (let col = 0; col < activeLanes.length; col += 1) {
      if (activeLanes[col]?.hash === commit.hash) {
        matchingCols.push(col)
      }
    }

    const beforeLen = activeLanes.length
    let lane: number
    let colorIndex: number
    const hasIncoming = matchingCols.length > 0

    if (hasIncoming) {
      lane = matchingCols[0]
      colorIndex = activeLanes[lane]!.colorIndex
    } else {
      lane = allocateFreeCol(activeLanes)
      colorIndex = allocateColorIndex(activeLanes, colorCursor)
    }

    const edges: GraphEdge[] = []

    // 1. 顶部半区：当前泳道接入与其它并行指针汇聚（merge-in）
    if (hasIncoming) {
      edges.push({
        fromCol: lane,
        toCol: lane,
        kind: 'in',
        colorIndex,
      })
      for (let i = 1; i < matchingCols.length; i += 1) {
        const extraCol = matchingCols[i]
        const extraSlot = activeLanes[extraCol]
        edges.push({
          fromCol: extraCol,
          toCol: lane,
          kind: 'merge-in',
          colorIndex: extraSlot ? extraSlot.colorIndex : colorIndex,
        })
      }
    }

    // 2. 非当前 commit 占用的其余活跃泳道垂直贯通
    for (let col = 0; col < beforeLen; col += 1) {
      const slot = activeLanes[col]
      if (slot && slot.hash !== commit.hash) {
        edges.push({
          fromCol: col,
          toCol: col,
          kind: 'pass',
          colorIndex: slot.colorIndex,
        })
      }
    }

    // 清空指向当前提交的全部入边占用，准备落位父提交
    for (const col of matchingCols) {
      activeLanes[col] = null
    }

    // 3. 底部半区：第一父提交延续或收敛 + 次级父提交分叉（merge-out）
    if (commit.parents.length === 0) {
      activeLanes[lane] = null
    } else {
      const firstParent = commit.parents[0]
      const existingFirstCol = activeLanes.findIndex(
        (slot) => slot?.hash === firstParent,
      )

      if (existingFirstCol !== -1) {
        edges.push({
          fromCol: lane,
          toCol: existingFirstCol,
          kind: 'branch-out',
          colorIndex,
        })
        activeLanes[lane] = null
      } else {
        activeLanes[lane] = { hash: firstParent, colorIndex }
        edges.push({
          fromCol: lane,
          toCol: lane,
          kind: 'out',
          colorIndex,
        })
      }

      for (let p = 1; p < commit.parents.length; p += 1) {
        const parentHash = commit.parents[p]
        const existingCol = activeLanes.findIndex(
          (slot) => slot?.hash === parentHash,
        )
        if (existingCol !== -1) {
          const existingColor = activeLanes[existingCol]!.colorIndex
          edges.push({
            fromCol: lane,
            toCol: existingCol,
            kind: 'merge-out',
            colorIndex: existingColor,
          })
        } else {
          const newCol = allocateFreeCol(activeLanes)
          const mergeColor = allocateColorIndex(activeLanes, colorCursor)
          activeLanes[newCol] = { hash: parentHash, colorIndex: mergeColor }
          edges.push({
            fromCol: lane,
            toCol: newCol,
            kind: 'merge-out',
            colorIndex: mergeColor,
          })
        }
      }
    }

    const rowLaneCount = Math.max(
      beforeLen,
      activeLanes.length,
      lane + 1,
      ...edges.map((e) => Math.max(e.fromCol, e.toCol) + 1),
    )
    if (rowLaneCount > maxLanes) {
      maxLanes = rowLaneCount
    }

    rows.push({
      hash: commit.hash,
      lane,
      colorIndex,
      hasIncoming,
      isMerge: commit.parents.length > 1,
      laneCount: rowLaneCount,
      edges,
    })

    trimTrailingNulls(activeLanes)
  }

  return { rows, maxLanes }
}

/** 格式化相对时间（支持简体中文与英文，超过 7 天显示简洁日期）。 */
export function formatRelativeTime(
  unixSeconds: number,
  locale: Locale,
  nowMs: number = Date.now(),
): string {
  if (!unixSeconds || unixSeconds <= 0) return ''
  const diffSec = Math.max(0, Math.floor(nowMs / 1000) - unixSeconds)
  if (diffSec < 60) {
    return tForLocale(locale, 'time.justNow')
  }
  const mins = Math.floor(diffSec / 60)
  if (mins < 60) {
    return tForLocale(locale, 'time.minutesAgo', { count: mins })
  }
  const hours = Math.floor(mins / 60)
  if (hours < 24) {
    return tForLocale(locale, 'time.hoursAgo', { count: hours })
  }
  const days = Math.floor(hours / 24)
  if (days <= 7) {
    return tForLocale(locale, 'time.daysAgo', { count: days })
  }

  const date = new Date(unixSeconds * 1000)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  const currentYear = new Date(nowMs).getFullYear()
  if (date.getFullYear() === currentYear) {
    return `${month}-${day}`
  }
  return `${date.getFullYear()}-${month}-${day}`
}

export function refPillClasses(kind: CommitRef['kind']): string {
  switch (kind) {
    case 'head':
      return 'border-transparent bg-[var(--accent)] text-[var(--on-accent)]'
    case 'local':
      return 'border-[var(--border-hover)] bg-[var(--surface)] text-[var(--text-primary)]'
    case 'tag':
      return 'border-[var(--border)] bg-[var(--surface-raised)] text-[var(--text-secondary)]'
    default:
      return 'border-[var(--border)] bg-transparent text-[var(--text-tertiary)]'
  }
}

const DISPLAY_REF_PRIORITY: Record<CommitRef['kind'], number> = {
  head: 0,
  tag: 1,
  local: 2,
  remote: 3,
}

/** 按 `head → tag → local → remote` 稳定排序时间轴引用胶囊，避免标签被远程引用挤出可见槽位。 */
export function sortCommitRefsForDisplay(refs: readonly CommitRef[]): CommitRef[] {
  if (refs.length <= 1) return [...refs]
  return [...refs].sort(
    (a, b) => (DISPLAY_REF_PRIORITY[a.kind] ?? 9) - (DISPLAY_REF_PRIORITY[b.kind] ?? 9),
  )
}

export type CommitDayBucket = 'today' | 'yesterday' | 'earlier'

/** 按本地自然日归类提交时间（今天 / 昨天 / 更早）。 */
export function classifyCommitDay(
  unixSeconds: number,
  nowMs: number = Date.now(),
): CommitDayBucket {
  if (!unixSeconds || unixSeconds <= 0) return 'earlier'
  const nowDate = new Date(nowMs)
  const todayStartMs = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate(),
  ).getTime()
  const yesterdayStartMs = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate() - 1,
  ).getTime()
  const commitMs = unixSeconds * 1000
  if (commitMs >= todayStartMs) return 'today'
  if (commitMs >= yesterdayStartMs) return 'yesterday'
  return 'earlier'
}

const CONVENTIONAL_PREFIX_RE = /^([a-z]+(?:\([^)]+\))?!?:\s*)(.*)$/

/** 拆分 Conventional Commit 类型前缀与主题正文，便于时间轴弱化前缀提高扫读可读性。 */
export function splitCommitSubject(subject: string): {
  prefix: string | null
  rest: string
} {
  const match = CONVENTIONAL_PREFIX_RE.exec(subject)
  if (!match) {
    return { prefix: null, rest: subject }
  }
  return { prefix: match[1], rest: match[2] }
}

/** 格式化检查器用的紧凑时间戳（当年 MM-DD HH:mm，跨年补年份）。 */
export function formatCompactCommitDate(
  unixSeconds: number,
  nowMs: number = Date.now(),
): string {
  if (!unixSeconds || unixSeconds <= 0) return ''
  const date = new Date(unixSeconds * 1000)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  const currentYear = new Date(nowMs).getFullYear()
  if (date.getFullYear() === currentYear) {
    return `${month}-${day} ${hours}:${minutes}`
  }
  return `${date.getFullYear()}-${month}-${day} ${hours}:${minutes}`
}

export type TimelineItem =
  | { type: 'day-header'; key: string; bucket: CommitDayBucket }
  | {
      type: 'commit'
      key: string
      commit: CommitSummary
      commitIndex: number
      graphRow: GraphRow | null
    }
  | { type: 'load-more'; key: 'load-more-row' }

/** 构建含日期分组头与分枝图行的虚拟滚动时间轴项目列表。 */
export function buildTimelineItems(input: {
  commits: readonly CommitSummary[]
  graphLayout: CommitGraphLayout | null
  isFiltered: boolean
  showLoadMore: boolean
  nowMs?: number
}): { items: TimelineItem[]; virtualIndexByHash: Map<string, number> } {
  const { commits, graphLayout, isFiltered, showLoadMore, nowMs = Date.now() } = input
  const items: TimelineItem[] = []
  const virtualIndexByHash = new Map<string, number>()
  let lastBucket: CommitDayBucket | null = null

  for (let i = 0; i < commits.length; i += 1) {
    const commit = commits[i]
    if (!isFiltered) {
      const bucket = classifyCommitDay(commit.authoredAt, nowMs)
      if (bucket !== lastBucket) {
        lastBucket = bucket
        items.push({
          type: 'day-header',
          key: `day:${bucket}:${i}`,
          bucket,
        })
      }
    }
    virtualIndexByHash.set(commit.hash, items.length)
    items.push({
      type: 'commit',
      key: commit.hash,
      commit,
      commitIndex: i,
      graphRow: graphLayout?.rows[i] ?? null,
    })
  }

  if (showLoadMore) {
    items.push({ type: 'load-more', key: 'load-more-row' })
  }

  return { items, virtualIndexByHash }
}

export function formatCommitDate(unixSeconds: number, locale: Locale): string {
  if (!unixSeconds || unixSeconds <= 0) return ''
  return new Intl.DateTimeFormat(locale === 'zh-CN' ? 'zh-CN' : 'en-US', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(unixSeconds * 1000))
}
