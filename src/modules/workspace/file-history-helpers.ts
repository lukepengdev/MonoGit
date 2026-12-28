import type { FileHistoryEntry, LogSearchMode } from '@/lib/tauri'

export type HistoryTimeRange = 'all' | '7d' | '30d'

export interface HistorySearchFilters {
  query: string
  mode: LogSearchMode
  timeRange: HistoryTimeRange
  hideMerges: boolean
  dateYmd: string | null
}

export const DEFAULT_HISTORY_SEARCH_FILTERS: HistorySearchFilters = {
  query: '',
  mode: 'all',
  timeRange: 'all',
  hideMerges: false,
  dateYmd: null,
}

export const HISTORY_SEARCH_MODES: readonly LogSearchMode[] = [
  'all',
  'subject',
  'author',
  'path',
  'pickaxe',
]

export const HISTORY_TIME_RANGES: readonly HistoryTimeRange[] = ['all', '7d', '30d']

export type FileHistoryDisplayMode = 'history' | 'blame'
export type FileHistoryRightMode = 'diff' | 'snapshot'

/** 将筛选时间档位映射为后端 `since_days` 参数。 */
export function timeRangeToSinceDays(range: HistoryTimeRange): number | null {
  if (range === '7d') return 7
  if (range === '30d') return 30
  return null
}

/** 是否激活了任意后端检索或高级过滤条件。 */
export function hasActiveHistoryFilters(filters: HistorySearchFilters): boolean {
  return (
    filters.query.trim().length > 0 ||
    filters.timeRange !== 'all' ||
    filters.hideMerges ||
    Boolean(filters.dateYmd && filters.dateYmd.trim().length > 0)
  )
}

/** 统计「筛选」弹层内已激活的高级条件个数（用于触发按钮角标）。 */
export function countAdvancedHistoryFilters(filters: HistorySearchFilters): number {
  let count = 0
  if (filters.timeRange !== 'all') count += 1
  if (filters.hideMerges) count += 1
  return count
}

/** 判断两份历史搜索条件是否语义等价（避免无意义的重复后端检索）。 */
export function areHistoryFiltersEqual(
  a: HistorySearchFilters,
  b: HistorySearchFilters,
): boolean {
  return (
    a.query.trim() === b.query.trim() &&
    a.mode === b.mode &&
    a.timeRange === b.timeRange &&
    a.hideMerges === b.hideMerges &&
    (a.dateYmd?.trim() || null) === (b.dateYmd?.trim() || null)
  )
}

/** 规范化单文件历史条目的路径展示，提取重命名来源路径。 */
export function formatFileHistoryPath(
  entry: Pick<FileHistoryEntry, 'pathAtCommit' | 'origPath' | 'status'>,
): { currentPath: string; renamedFrom: string | null } {
  const renamedFrom =
    (entry.status === 'R' || entry.status === 'C') &&
    entry.origPath &&
    entry.origPath !== entry.pathAtCommit
      ? entry.origPath
      : null
  return {
    currentPath: entry.pathAtCommit,
    renamedFrom,
  }
}

/** 检测已加载文件历史中是否包含重命名轨迹。 */
export function hasRenameInFileHistory(entries: readonly FileHistoryEntry[]): boolean {
  return entries.some((entry) => entry.status === 'R' && Boolean(entry.origPath))
}

/** 键盘步进选中索引，自动夹紧在 `[0, total - 1]` 区间。 */
export function stepFileHistoryIndex(
  currentIndex: number,
  delta: -1 | 1,
  total: number,
): number {
  if (total <= 0) return -1
  if (currentIndex < 0) return 0
  return Math.max(0, Math.min(total - 1, currentIndex + delta))
}

/** 将文件快照拆分为显示行（移除末尾单个换行符带来的幽灵空行）。 */
export function splitSnapshotLines(content: string): string[] {
  if (content.length === 0) return []
  const normalized = content.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') {
    lines.pop()
  }
  return lines
}

/** 格式化文件字节数为易读的 KB / MB 字符串。 */
export function formatFileByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}
