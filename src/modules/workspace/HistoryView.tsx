import { useEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  Check,
  Copy,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  Maximize2,
  MoreHorizontal,
  RefreshCw,
  Search,
  Tag,
  X,
} from 'lucide-react'
import { Button, EmptyState, Kbd, Tooltip, hasOpenDialog } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { appendShortcutHint, useShortcuts } from '@/lib/shortcuts'
import type {
  BranchInfo,
  CommitFileChange,
  CommitRef,
  CommitSummary,
  TagInfo,
} from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { computeCommitAncestors, resolveHeadCommitHash } from './branch-helpers'
import type { CreateBranchDialogRequest, MergeRequestTarget } from './BranchDialogs'
import type { CreateTagDialogRequest } from './TagDialogs'
import { formatTagTooltip } from './tag-helpers'
import {
  buildTimelineItems,
  computeCommitGraph,
  formatCompactCommitDate,
  formatRelativeTime,
  laneColorVar,
  sortCommitRefsForDisplay,
  splitCommitSubject,
  type CommitDayBucket,
  type GraphEdge,
  type GraphRow,
} from './commit-graph'
import {
  formatCommitFileDisplay,
  isBinaryCommitFile,
  parseCommitBodyBlocks,
  sumCommitStats,
} from './commit-review-helpers'
import { CommitRefPill } from './CommitRefPill'
import type { CommitReviewDisplayMode } from './CommitDedicatedReviewView'
import { STATUS_BADGE_CLASSES } from './diff-rows'
import { imageFormatLabel, isImagePath } from './image-helpers'

export interface HistoryScrollRequest {
  commitHash: string
  seq: number
}

export interface HistoryViewProps {
  branches: readonly BranchInfo[]
  tags?: readonly TagInfo[]
  currentBranch: string
  isDetached: boolean
  commits: readonly CommitSummary[]
  hasMore: boolean
  loading: boolean
  loadingMore: boolean
  mutating: boolean
  historyCurrentOnly: boolean
  selectedCommit: CommitSummary | null
  scrollRequest?: HistoryScrollRequest | null
  onScrollRequestHandled?: (seq: number) => void
  commitFiles: readonly CommitFileChange[]
  loadingCommitFiles: boolean
  shortcutsEnabled?: boolean
  isVisible?: boolean
  onHistoryScopeChange: (currentOnly: boolean) => void
  onRefresh: () => void
  onLoadMore: () => void
  onSelectCommit: (commit: CommitSummary) => void
  onOpenReview: (mode: CommitReviewDisplayMode, fileIndex: number) => void
  onRequestMergeCommit: (target: MergeRequestTarget) => void
  onRequestCreateBranchFromCommit: (req: CreateBranchDialogRequest) => void
  onRequestCreateTagFromCommit?: (req: CreateTagDialogRequest) => void
  onOpenCommitMenu: (
    commit: CommitSummary,
    clientX: number,
    clientY: number,
    triggerEl: HTMLElement | null,
  ) => void
  onOpenBranchMenu: (
    branch: BranchInfo,
    clientX: number,
    clientY: number,
    triggerEl: HTMLElement | null,
  ) => void
  onOpenTagMenu?: (
    tag: TagInfo,
    clientX: number,
    clientY: number,
    triggerEl: HTMLElement | null,
  ) => void
  onCopyHash: (hash: string) => void
  onCopyEmail?: (email: string) => void
}

const COMMIT_ROW_HEIGHT = 40
const DAY_HEADER_HEIGHT = 34
const LOAD_MORE_HEIGHT = 44
const LANE_SPACING = 13
const LANE_PADDING_X = 13
const SINGLE_LANE_PADDING_X = 15
const MAX_VISIBLE_LANES = 8

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  return (
    ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) ||
    target.closest('[role="menu"]') !== null
  )
}

function laneCenterX(col: number, paddingX: number): number {
  return paddingX + col * LANE_SPACING
}

function buildEdgePath(edge: GraphEdge, rowHeight: number, paddingX: number): string {
  const midY = rowHeight / 2
  const x1 = laneCenterX(edge.fromCol, paddingX)
  const x2 = laneCenterX(edge.toCol, paddingX)

  if (edge.kind === 'pass') {
    return `M ${x1} 0 L ${x1} ${rowHeight}`
  }
  if (edge.kind === 'in') {
    return `M ${x1} 0 L ${x1} ${midY}`
  }
  if (edge.kind === 'out') {
    return `M ${x1} ${midY} L ${x1} ${rowHeight}`
  }
  if (edge.kind === 'merge-in') {
    const cy1 = midY * 0.55
    const cy2 = midY * 0.45
    return `M ${x1} 0 C ${x1} ${cy1}, ${x2} ${cy2}, ${x2} ${midY}`
  }
  const cy1 = midY + (rowHeight - midY) * 0.45
  const cy2 = midY + (rowHeight - midY) * 0.55
  return `M ${x1} ${midY} C ${x1} ${cy1}, ${x2} ${cy2}, ${x2} ${rowHeight}`
}

function CommitGraphCell({
  row,
  svgWidth,
  paddingX,
  hasHeadRef,
}: {
  row: GraphRow
  svgWidth: number
  paddingX: number
  hasHeadRef: boolean
}) {
  const midY = COMMIT_ROW_HEIGHT / 2
  const nodeColor = laneColorVar(row.colorIndex)
  const nodeX = laneCenterX(row.lane, paddingX)

  return (
    <svg
      aria-hidden="true"
      width={svgWidth}
      height={COMMIT_ROW_HEIGHT}
      viewBox={`0 0 ${svgWidth} ${COMMIT_ROW_HEIGHT}`}
      className="shrink-0 overflow-visible"
    >
      {row.edges.map((edge, idx) => (
        <path
          key={`${edge.kind}-${edge.fromCol}-${edge.toCol}-${idx}`}
          d={buildEdgePath(edge, COMMIT_ROW_HEIGHT, paddingX)}
          stroke={laneColorVar(edge.colorIndex)}
          strokeWidth={1.6}
          strokeLinecap="round"
          fill="none"
        />
      ))}
      {row.isMerge ? (
        <>
          <circle
            cx={nodeX}
            cy={midY}
            r={4.5}
            fill="var(--bg)"
            stroke={nodeColor}
            strokeWidth={1.75}
          />
          <circle cx={nodeX} cy={midY} r={1.6} fill={nodeColor} />
        </>
      ) : hasHeadRef ? (
        <circle
          cx={nodeX}
          cy={midY}
          r={4.5}
          fill={nodeColor}
          stroke={nodeColor}
          strokeWidth={1.5}
        />
      ) : (
        <circle
          cx={nodeX}
          cy={midY}
          r={3.6}
          fill="var(--bg)"
          stroke={nodeColor}
          strokeWidth={1.65}
        />
      )}
    </svg>
  )
}

function DayHeaderLabel({ bucket }: { bucket: CommitDayBucket }) {
  const { t } = useI18n()
  const label =
    bucket === 'today'
      ? t('workspace.history.dayToday')
      : bucket === 'yesterday'
        ? t('workspace.history.dayYesterday')
        : t('workspace.history.dayEarlier')

  return (
    <div className="flex h-full items-end px-4 pb-1 type-meta font-medium text-[var(--text-quaternary)]">
      {label}
    </div>
  )
}

/**
 * 历史「宽时间轴 + 窄检查器」双段浏览视图（⌘2）：
 * - 左宽栏：按日分组、40px 可读单行、前缀弱化、分支分级标签与 J/K/↵ 键盘导航
 * - 右窄栏（344px）：提交说明摘要 + 文件清单，点击任意文件或「审阅全部」即进入全幅专职 Diff 审阅模式
 */
export function HistoryView({
  branches,
  tags = [],
  currentBranch,
  isDetached,
  commits,
  hasMore,
  loading,
  loadingMore,
  mutating,
  historyCurrentOnly,
  selectedCommit,
  scrollRequest,
  onScrollRequestHandled,
  commitFiles,
  loadingCommitFiles,
  shortcutsEnabled = true,
  isVisible = true,
  onHistoryScopeChange,
  onRefresh,
  onLoadMore,
  onSelectCommit,
  onOpenReview,
  onRequestMergeCommit,
  onRequestCreateBranchFromCommit,
  onRequestCreateTagFromCommit,
  onOpenCommitMenu,
  onOpenBranchMenu,
  onOpenTagMenu,
  onCopyHash,
  onCopyEmail,
}: HistoryViewProps) {
  const { locale, t } = useI18n()
  const shortcuts = useShortcuts()
  const openReviewHint = shortcuts.format('historyOpenReview')
  const refreshTooltip = appendShortcutHint(
    t('workspace.history.refreshTooltip'),
    shortcuts.format('refresh'),
    locale,
  )
  const scrollRef = useRef<HTMLDivElement>(null)
  const filesScrollRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [copiedHash, setCopiedHash] = useState(false)
  const [copiedEmail, setCopiedEmail] = useState(false)
  const copiedTimerRef = useRef<number | null>(null)
  const copiedEmailTimerRef = useRef<number | null>(null)
  const handledScrollSeqRef = useRef<number>(0)
  const pendingScrollRafRef = useRef<number | null>(null)
  const visibilityRestoreRafRef = useRef<number | null>(null)
  const didInitialScrollRef = useRef(false)
  const savedScrollTopRef = useRef(0)
  const isVisibleRef = useRef(isVisible)
  isVisibleRef.current = isVisible
  const wasVisibleRef = useRef(isVisible)
  const hiddenCommitHashRef = useRef<string | null>(null)

  const trimmedQuery = searchQuery.trim().toLowerCase()
  const isFiltered = trimmedQuery.length > 0

  useEffect(() => {
    setCopiedHash(false)
    setCopiedEmail(false)
    if (filesScrollRef.current) {
      filesScrollRef.current.scrollTop = 0
    }
    if (copiedTimerRef.current !== null) {
      window.clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = null
    }
    if (copiedEmailTimerRef.current !== null) {
      window.clearTimeout(copiedEmailTimerRef.current)
      copiedEmailTimerRef.current = null
    }
  }, [selectedCommit?.hash])

  useEffect(
    () => () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current)
        copiedTimerRef.current = null
      }
      if (copiedEmailTimerRef.current !== null) {
        window.clearTimeout(copiedEmailTimerRef.current)
        copiedEmailTimerRef.current = null
      }
    },
    [],
  )

  const headHash = useMemo(
    () => resolveHeadCommitHash(commits, currentBranch, isDetached),
    [commits, currentBranch, isDetached],
  )
  const headAncestors = useMemo(
    () => computeCommitAncestors(commits, headHash),
    [commits, headHash],
  )

  const tagByName = useMemo(() => {
    const map = new Map<string, TagInfo>()
    for (const tag of tags) {
      map.set(tag.name, tag)
    }
    return map
  }, [tags])

  const findBranchForRef = (refItem: CommitRef): BranchInfo | null => {
    if (refItem.kind === 'tag') return null
    if (refItem.kind === 'head' && refItem.name === 'HEAD') return null
    if (refItem.kind === 'remote') {
      return branches.find((b) => b.isRemote && b.name === refItem.name) ?? null
    }
    return branches.find((b) => !b.isRemote && b.name === refItem.name) ?? null
  }

  const findTagForRef = (refItem: CommitRef, commit: CommitSummary): TagInfo | null => {
    if (refItem.kind !== 'tag') return null
    return (
      tagByName.get(refItem.name) ?? {
        name: refItem.name,
        commitHash: commit.hash,
        shortHash: commit.shortHash,
        isAnnotated: false,
        message: '',
        taggerName: '',
        createdAt: commit.authoredAt,
      }
    )
  }

  const selectedIsAncestor = selectedCommit ? headAncestors.has(selectedCommit.hash) : true
  const targetBranchLabel = isDetached ? 'HEAD' : currentBranch || 'HEAD'

  const visibleCommits = useMemo(() => {
    if (!isFiltered) return commits
    return commits.filter(
      (c) =>
        c.subject.toLowerCase().includes(trimmedQuery) ||
        c.shortHash.toLowerCase().includes(trimmedQuery) ||
        c.hash.toLowerCase().startsWith(trimmedQuery) ||
        c.authorName.toLowerCase().includes(trimmedQuery) ||
        c.authorEmail.toLowerCase().includes(trimmedQuery) ||
        c.refs.some((r) => r.name.toLowerCase().includes(trimmedQuery)),
    )
  }, [commits, isFiltered, trimmedQuery])

  const graphLayout = useMemo(
    () => (isFiltered ? null : computeCommitGraph(commits)),
    [commits, isFiltered],
  )

  const { graphWidth, graphPaddingX } = useMemo(() => {
    const lanes = Math.min(Math.max(graphLayout?.maxLanes ?? 1, 1), MAX_VISIBLE_LANES)
    if (lanes === 1) {
      return { graphWidth: SINGLE_LANE_PADDING_X * 2, graphPaddingX: SINGLE_LANE_PADDING_X }
    }
    return {
      graphWidth: LANE_PADDING_X * 2 + (lanes - 1) * LANE_SPACING,
      graphPaddingX: LANE_PADDING_X,
    }
  }, [graphLayout])

  const showLoadMoreRow = hasMore && !isFiltered
  const { items: timelineItems, virtualIndexByHash } = useMemo(
    () =>
      buildTimelineItems({
        commits: visibleCommits,
        graphLayout,
        isFiltered,
        showLoadMore: showLoadMoreRow,
      }),
    [graphLayout, isFiltered, showLoadMoreRow, visibleCommits],
  )

  const virtualizer = useVirtualizer({
    count: timelineItems.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => timelineItems[index]?.key ?? index,
    estimateSize: (index) => {
      const item = timelineItems[index]
      if (!item) return COMMIT_ROW_HEIGHT
      if (item.type === 'day-header') return DAY_HEADER_HEIGHT
      if (item.type === 'load-more') return LOAD_MORE_HEIGHT
      return COMMIT_ROW_HEIGHT
    },
    overscan: 12,
  })

  const virtualItems = virtualizer.getVirtualItems()
  const lastVirtualIndex =
    virtualItems.length > 0 ? virtualItems[virtualItems.length - 1].index : -1

  useEffect(() => {
    if (
      showLoadMoreRow &&
      !loading &&
      !loadingMore &&
      lastVirtualIndex >= timelineItems.length - 6
    ) {
      onLoadMore()
    }
  }, [
    lastVirtualIndex,
    loading,
    loadingMore,
    onLoadMore,
    showLoadMoreRow,
    timelineItems.length,
  ])

  useEffect(() => {
    didInitialScrollRef.current = false
    savedScrollTopRef.current = 0
    return () => {
      if (pendingScrollRafRef.current !== null) {
        window.cancelAnimationFrame(pendingScrollRafRef.current)
        pendingScrollRafRef.current = null
      }
      if (visibilityRestoreRafRef.current !== null) {
        window.cancelAnimationFrame(visibilityRestoreRafRef.current)
        visibilityRestoreRafRef.current = null
      }
    }
  }, [commits.length === 0])

  useEffect(() => {
    const prevVisible = wasVisibleRef.current
    wasVisibleRef.current = isVisible

    if (prevVisible && !isVisible) {
      hiddenCommitHashRef.current = selectedCommit?.hash ?? null
      if (scrollRef.current && scrollRef.current.scrollTop > 0) {
        savedScrollTopRef.current = scrollRef.current.scrollTop
      }
      return
    }

    if (!prevVisible && isVisible) {
      virtualizer.measure?.()
      const commitChangedWhileHidden =
        Boolean(selectedCommit?.hash) &&
        selectedCommit?.hash !== hiddenCommitHashRef.current
      if (commitChangedWhileHidden && selectedCommit && !scrollRequest) {
        const vIdx = virtualIndexByHash.get(selectedCommit.hash)
        if (vIdx !== undefined) {
          virtualizer.scrollToIndex(vIdx, { align: 'center' })
          if (visibilityRestoreRafRef.current !== null) {
            window.cancelAnimationFrame(visibilityRestoreRafRef.current)
          }
          visibilityRestoreRafRef.current = window.requestAnimationFrame(() => {
            visibilityRestoreRafRef.current = null
            virtualizer.scrollToIndex(vIdx, { align: 'center' })
          })
          return
        }
      }

      if (scrollRef.current) {
        const targetTop = savedScrollTopRef.current
        scrollRef.current.scrollTop = targetTop
        if (visibilityRestoreRafRef.current !== null) {
          window.cancelAnimationFrame(visibilityRestoreRafRef.current)
        }
        visibilityRestoreRafRef.current = window.requestAnimationFrame(() => {
          visibilityRestoreRafRef.current = null
          if (scrollRef.current) {
            scrollRef.current.scrollTop = targetTop
          }
        })
      }
    }
  }, [isVisible, scrollRequest, selectedCommit, virtualIndexByHash, virtualizer])

  useEffect(() => {
    if (didInitialScrollRef.current || visibleCommits.length === 0) return
    didInitialScrollRef.current = true
    if (!scrollRequest && selectedCommit) {
      const vIdx = virtualIndexByHash.get(selectedCommit.hash)
      if (vIdx !== undefined && vIdx > 0) {
        virtualizer.scrollToIndex(vIdx, { align: 'center' })
      }
    }
  }, [scrollRequest, selectedCommit, virtualIndexByHash, virtualizer, visibleCommits.length])

  useEffect(() => {
    if (!scrollRequest || handledScrollSeqRef.current === scrollRequest.seq) {
      return
    }

    if (!commits.some((c) => c.hash === scrollRequest.commitHash)) {
      if (loading || loadingMore) {
        return
      }
      handledScrollSeqRef.current = scrollRequest.seq
      onScrollRequestHandled?.(scrollRequest.seq)
      return
    }

    const vIdx = virtualIndexByHash.get(scrollRequest.commitHash)
    if (vIdx === undefined) {
      if (isFiltered) {
        setSearchQuery('')
      }
      return
    }

    handledScrollSeqRef.current = scrollRequest.seq
    virtualizer.scrollToIndex(vIdx, { align: 'center' })
    if (pendingScrollRafRef.current !== null) {
      window.cancelAnimationFrame(pendingScrollRafRef.current)
    }
    const rafId = window.requestAnimationFrame(() => {
      pendingScrollRafRef.current = null
      virtualizer.scrollToIndex(vIdx, { align: 'center' })
    })
    pendingScrollRafRef.current = rafId
    onScrollRequestHandled?.(scrollRequest.seq)
  }, [
    commits,
    isFiltered,
    loading,
    loadingMore,
    onScrollRequestHandled,
    scrollRequest,
    virtualIndexByHash,
    virtualizer,
  ])

  // J / K / ↑↓ 切换提交，↵ 进入专职审阅模式
  useEffect(() => {
    if (!shortcutsEnabled) return

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return
      if (hasOpenDialog() || isEditableTarget(event.target)) return

      if (shortcuts.matches('historyOpenReview', event)) {
        const targetEl = event.target instanceof HTMLElement ? event.target : null
        const isNonTimelineInteractive =
          targetEl !== null &&
          !targetEl.closest('[data-timeline-commit="true"]') &&
          Boolean(targetEl.closest('button, a, [role="button"], [role="menuitem"]'))
        if (isNonTimelineInteractive || !selectedCommit) return
        event.preventDefault()
        onOpenReview('single', 0)
        return
      }

      const isPlainArrow =
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        (event.key === 'ArrowDown' || event.key === 'ArrowUp')
      const isNext =
        shortcuts.matches('historyNextCommit', event) ||
        (isPlainArrow && event.key === 'ArrowDown')
      const isPrev =
        !isNext &&
        (shortcuts.matches('historyPrevCommit', event) ||
          (isPlainArrow && event.key === 'ArrowUp'))
      if (!isNext && !isPrev) {
        return
      }
      if (visibleCommits.length === 0) return

      event.preventDefault()
      const currentIdx = selectedCommit
        ? visibleCommits.findIndex((c) => c.hash === selectedCommit.hash)
        : -1
      const nextIdx = isNext
        ? currentIdx < 0
          ? 0
          : Math.min(visibleCommits.length - 1, currentIdx + 1)
        : currentIdx <= 0
          ? 0
          : currentIdx - 1
      const nextCommit = visibleCommits[nextIdx]
      if (nextCommit && nextCommit.hash !== selectedCommit?.hash) {
        onSelectCommit(nextCommit)
      }
      if (nextCommit) {
        const vIdx = virtualIndexByHash.get(nextCommit.hash)
        if (vIdx !== undefined) {
          virtualizer.scrollToIndex(vIdx, { align: 'auto' })
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [
    onOpenReview,
    onSelectCommit,
    selectedCommit,
    shortcuts,
    shortcutsEnabled,
    virtualIndexByHash,
    virtualizer,
    visibleCommits,
  ])

  const selectedStats = useMemo(() => sumCommitStats(commitFiles), [commitFiles])
  const selectedBodyBlocks = useMemo(
    () => (selectedCommit ? parseCommitBodyBlocks(selectedCommit.body) : []),
    [selectedCommit],
  )

  const filesVirtualizer = useVirtualizer({
    count: commitFiles.length,
    getScrollElement: () => filesScrollRef.current,
    estimateSize: (idx) => {
      const item = commitFiles[idx]
      if (!item) return 34
      return formatCommitFileDisplay(item).dirPath ? 48 : 34
    },
    overscan: 10,
  })

  const totalDelta = selectedStats.additions + selectedStats.deletions
  const addRatioPct = totalDelta > 0 ? (selectedStats.additions / totalDelta) * 100 : 50

  return (
    <div className="flex min-h-0 flex-1 flex-col md:flex-row">
      {/* 左宽栏：高可读时间轴 */}
      <section className="flex min-h-[220px] min-w-0 flex-1 flex-col bg-[var(--bg)] md:min-h-0">
        {/* 52px 搜索、分支范围开关与刷新 */}
        <div className="flex h-[52px] shrink-0 items-center gap-2.5 border-b border-[var(--border-subtle)] px-4">
          <div className="flex h-8 min-w-[140px] flex-1 max-w-[340px] items-center gap-2 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] px-2.5 focus-within:border-[var(--border-hover)]">
            <Search
              aria-hidden="true"
              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
              strokeWidth={1.65}
            />
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder={t('workspace.history.searchPlaceholder')}
              aria-label={t('workspace.history.searchPlaceholder')}
              className="type-compact w-full bg-transparent text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)] outline-none"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('')
                  searchInputRef.current?.focus()
                }}
                aria-label={t('settings.search.clear')}
                className="focus-ring inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <X className="h-3 w-3" strokeWidth={1.75} />
              </button>
            )}
          </div>

          <div
            role="group"
            aria-label={t('workspace.history.scopeAria')}
            className="inline-flex h-7 shrink-0 items-center gap-0.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-0.5"
          >
            {[
              { value: 'all', label: t('workspace.history.scopeAll') },
              { value: 'current', label: t('workspace.history.scopeCurrent') },
            ].map((option) => {
              const active = (historyCurrentOnly ? 'current' : 'all') === option.value
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onHistoryScopeChange(option.value === 'current')}
                  className={cn(
                    'type-meta focus-ring inline-flex h-[22px] items-center rounded-[var(--radius-xs)] border px-2 cursor-pointer transition-[color,background-color,border-color] duration-150',
                    active
                      ? 'border-[var(--border)] bg-[var(--surface)] font-medium text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                      : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                  )}
                >
                  {option.label}
                </button>
              )
            })}
          </div>

          <div className="flex-1" />

          <span className="hidden shrink-0 items-center gap-1.5 type-meta text-[var(--text-quaternary)] xl:inline-flex">
            <span>{t('workspace.history.navHintSwitch')}</span>
            {openReviewHint && (
              <>
                <span aria-hidden="true">·</span>
                <Kbd className="h-[18px] min-w-[18px] px-1 py-0 leading-none">{openReviewHint}</Kbd>
                <span>{t('workspace.history.navHintReview')}</span>
              </>
            )}
          </span>

          <Tooltip content={refreshTooltip} side="bottom">
            <Button
              variant="secondary"
              size="icon-sm"
              className="h-7 w-7"
              isLoading={loading}
              aria-label={refreshTooltip}
              onClick={onRefresh}
            >
              <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.65} />
            </Button>
          </Tooltip>
        </div>

        {/* 虚拟化提交时间轴 */}
        <div
          ref={scrollRef}
          onScroll={(event) => {
            if (isVisibleRef.current) {
              savedScrollTopRef.current = event.currentTarget.scrollTop
            }
          }}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-3"
        >
          {loading && commits.length === 0 ? (
            <div className="flex h-full items-center justify-center p-6">
              <span className="type-compact text-[var(--text-tertiary)]">
                {t('workspace.history.loading')}
              </span>
            </div>
          ) : commits.length === 0 ? (
            <div className="flex h-full items-center justify-center px-6 text-center">
              <EmptyState
                variant="embedded"
                eyebrow="HISTORY"
                title={t('workspace.history.emptyTitle')}
                description={t('workspace.history.emptyDesc')}
                className="max-w-[420px]"
              />
            </div>
          ) : visibleCommits.length === 0 ? (
            <div className="flex h-full items-center justify-center p-6 text-center">
              <span className="type-compact text-[var(--text-tertiary)]">
                {t('workspace.history.noMatches')}
              </span>
            </div>
          ) : (
            <div
              className="relative w-full"
              style={{ height: `${virtualizer.getTotalSize()}px` }}
            >
              {virtualItems.map((vItem) => {
                const item = timelineItems[vItem.index]
                if (!item) return null

                if (item.type === 'day-header') {
                  return (
                    <div
                      key={item.key}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        height: `${vItem.size}px`,
                        transform: `translateY(${vItem.start}px)`,
                      }}
                    >
                      <DayHeaderLabel bucket={item.bucket} />
                    </div>
                  )
                }

                if (item.type === 'load-more') {
                  return (
                    <div
                      key={item.key}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        height: `${vItem.size}px`,
                        transform: `translateY(${vItem.start}px)`,
                      }}
                      className="flex items-center justify-center px-3"
                    >
                      <Button
                        variant="secondary"
                        size="sm"
                        isLoading={loadingMore}
                        onClick={onLoadMore}
                      >
                        {t('workspace.history.loadMore')}
                      </Button>
                    </div>
                  )
                }

                const { commit, graphRow } = item
                const isSelected = selectedCommit?.hash === commit.hash
                const { prefix, rest } = splitCommitSubject(commit.subject)
                const hasHeadRef = commit.refs.some((r) => r.kind === 'head')
                const orderedRefs = sortCommitRefsForDisplay(commit.refs)
                const visibleRefs = orderedRefs.slice(0, 3)

                return (
                  <div
                    key={item.key}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      height: `${vItem.size}px`,
                      transform: `translateY(${vItem.start}px)`,
                    }}
                    className="px-1.5"
                  >
                    <button
                      type="button"
                      data-timeline-commit="true"
                      onClick={() => onSelectCommit(commit)}
                      onDoubleClick={() => {
                        onSelectCommit(commit)
                        onOpenReview('single', 0)
                      }}
                      onContextMenu={(event) => {
                        event.preventDefault()
                        event.stopPropagation()
                        onSelectCommit(commit)
                        onOpenCommitMenu(commit, event.clientX, event.clientY, event.currentTarget)
                      }}
                      onKeyDown={(event) => {
                        if (event.shiftKey && event.key === 'F10') {
                          event.preventDefault()
                          onSelectCommit(commit)
                          const rect = event.currentTarget.getBoundingClientRect()
                          onOpenCommitMenu(
                            commit,
                            rect.right - 24,
                            rect.bottom + 2,
                            event.currentTarget,
                          )
                        }
                      }}
                      aria-haspopup="menu"
                      aria-current={isSelected ? 'true' : undefined}
                      className={cn(
                        'focus-ring group relative flex h-full w-full items-center gap-2.5 rounded-[var(--radius-sm)] pr-3 text-left cursor-pointer transition-[color,background-color] duration-150',
                        graphRow ? 'pl-1' : 'pl-2.5',
                        isSelected
                          ? 'bg-[var(--selected-strong)] text-[var(--text-primary)] before:absolute before:left-0 before:top-[9px] before:bottom-[9px] before:w-0.5 before:rounded-full before:bg-[var(--accent)]'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                      )}
                    >
                      {graphRow ? (
                        <CommitGraphCell
                          row={graphRow}
                          svgWidth={graphWidth}
                          paddingX={graphPaddingX}
                          hasHeadRef={hasHeadRef}
                        />
                      ) : (
                        <GitCommitHorizontal
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                      )}

                      <span className="flex min-w-0 flex-1 items-center gap-2">
                        <span className={cn('truncate type-compact', isSelected && 'font-medium')}>
                          {prefix && (
                            <span className="text-[var(--text-tertiary)]">{prefix}</span>
                          )}
                          <span className="text-[var(--text-primary)]">{rest}</span>
                        </span>

                        {visibleRefs.map((refItem) => {
                          const matchedBranch = findBranchForRef(refItem)
                          const matchedTag = findTagForRef(refItem, commit)
                          const canOpenTagMenu = Boolean(matchedTag && onOpenTagMenu)
                          return (
                            <CommitRefPill
                              key={`${refItem.kind}:${refItem.name}`}
                              refItem={refItem}
                              title={matchedTag ? formatTagTooltip(matchedTag) : undefined}
                              maxWidthClass="max-w-[120px]"
                              interactive={Boolean(matchedBranch || canOpenTagMenu)}
                              onContextMenu={
                                matchedBranch
                                  ? (event) => {
                                      event.preventDefault()
                                      event.stopPropagation()
                                      onOpenBranchMenu(
                                        matchedBranch,
                                        event.clientX,
                                        event.clientY,
                                        event.currentTarget,
                                      )
                                    }
                                  : matchedTag && onOpenTagMenu
                                    ? (event) => {
                                        event.preventDefault()
                                        event.stopPropagation()
                                        onOpenTagMenu(
                                          matchedTag,
                                          event.clientX,
                                          event.clientY,
                                          event.currentTarget,
                                        )
                                      }
                                    : undefined
                              }
                            />
                          )
                        })}

                        {orderedRefs.length > 3 && (
                          <span
                            title={orderedRefs
                              .slice(3)
                              .map((r) => r.name)
                              .join(', ')}
                            className="type-badge shrink-0 rounded-[var(--radius-pill)] border border-[var(--border)] bg-[var(--surface-raised)] px-1.5 font-mono text-[var(--text-tertiary)]"
                          >
                            +{orderedRefs.length - 3}
                          </span>
                        )}
                      </span>

                      <span
                        title={
                          commit.authorEmail
                            ? `${commit.authorName} <${commit.authorEmail}>`
                            : commit.authorName
                        }
                        className="hidden w-[104px] shrink-0 truncate type-meta text-[var(--text-tertiary)] lg:inline-block"
                      >
                        {commit.authorName}
                      </span>
                      <span className="w-[66px] shrink-0 font-mono type-meta text-[var(--text-quaternary)]">
                        {commit.shortHash}
                      </span>
                      <span className="w-[58px] shrink-0 text-right tabular-nums type-meta text-[var(--text-quaternary)]">
                        {formatRelativeTime(commit.authoredAt, locale)}
                      </span>
                    </button>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </section>

      {/* 右窄栏（344px）：提交说明检查器 + 点击进入专职 Diff 审阅的文件清单 */}
      <aside
        data-selected-commit={selectedCommit?.hash}
        className="flex h-[320px] w-full shrink-0 flex-col gap-3 border-t border-[var(--border)] bg-[var(--bg)] p-3.5 md:h-auto md:w-[312px] md:border-l md:border-t-0 lg:w-[344px]"
      >
        {!selectedCommit ? (
          <div className="flex min-h-0 flex-1 items-center justify-center rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface-raised)] p-5">
            {loading && commits.length === 0 ? (
              <span className="type-compact text-[var(--text-tertiary)]">
                {t('workspace.history.loading')}
              </span>
            ) : commits.length === 0 ? (
              <EmptyState
                variant="embedded"
                eyebrow="HISTORY"
                title={t('workspace.history.emptyTitle')}
                description={t('workspace.history.emptyDesc')}
                className="max-w-[300px]"
              />
            ) : (
              <EmptyState
                variant="embedded"
                eyebrow="COMMIT INSPECTOR"
                title={t('workspace.history.selectTitle')}
                description={t('workspace.history.selectDesc')}
                className="max-w-[300px]"
              />
            )}
          </div>
        ) : (
          <>
            {/* 顶部提交信息卡 */}
            <div className="shrink-0 rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface-raised)] p-4">
              <div className="flex flex-wrap items-center gap-1.5">
                {sortCommitRefsForDisplay(selectedCommit.refs).map((refItem) => {
                  const matchedBranch = findBranchForRef(refItem)
                  const matchedTag = findTagForRef(refItem, selectedCommit)
                  const canOpenTagMenu = Boolean(matchedTag && onOpenTagMenu)
                  return (
                    <CommitRefPill
                      key={`insp-${refItem.kind}:${refItem.name}`}
                      refItem={refItem}
                      title={matchedTag ? formatTagTooltip(matchedTag) : undefined}
                      interactive={Boolean(matchedBranch || canOpenTagMenu)}
                      onContextMenu={
                        matchedBranch
                          ? (event) => {
                              event.preventDefault()
                              event.stopPropagation()
                              onOpenBranchMenu(
                                matchedBranch,
                                event.clientX,
                                event.clientY,
                                event.currentTarget,
                              )
                            }
                          : matchedTag && onOpenTagMenu
                            ? (event) => {
                                event.preventDefault()
                                event.stopPropagation()
                                onOpenTagMenu(
                                  matchedTag,
                                  event.clientX,
                                  event.clientY,
                                  event.currentTarget,
                                )
                              }
                            : undefined
                      }
                    />
                  )
                })}

                {selectedCommit.parents.length > 1 && (
                  <span className="type-badge inline-flex h-5 items-center rounded-[var(--radius-pill)] border border-[var(--border)] bg-[var(--surface)] px-2 text-[var(--text-secondary)]">
                    {t('workspace.history.mergeCommit')}
                  </span>
                )}

                <Tooltip
                  content={t('workspace.history.copyHash')}
                  side="bottom"
                  className={
                    selectedCommit.refs.length > 0 || selectedCommit.parents.length > 1
                      ? 'ml-auto'
                      : undefined
                  }
                >
                  <button
                    type="button"
                    aria-label={t('workspace.history.copyHash')}
                    onClick={() => {
                      onCopyHash(selectedCommit.hash)
                      setCopiedHash(true)
                      if (copiedTimerRef.current !== null) {
                        window.clearTimeout(copiedTimerRef.current)
                      }
                      copiedTimerRef.current = window.setTimeout(() => {
                        copiedTimerRef.current = null
                        setCopiedHash(false)
                      }, 1400)
                    }}
                    className="focus-ring type-meta-mono inline-flex items-center gap-1 rounded-[var(--radius-xs)] px-1.5 py-0.5 text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <span>{selectedCommit.shortHash}</span>
                    {copiedHash ? (
                      <Check className="h-3 w-3 text-[var(--success)]" strokeWidth={1.75} />
                    ) : (
                      <Copy className="h-3 w-3" strokeWidth={1.65} />
                    )}
                  </button>
                </Tooltip>
              </div>

              <h2 className="type-panel-title mt-2.5 text-[var(--text-primary)] [overflow-wrap:anywhere]">
                {selectedCommit.subject}
              </h2>

              {selectedBodyBlocks.length > 0 && (
                <div className="mt-2 max-h-[160px] space-y-1.5 overflow-y-auto overscroll-contain type-compact text-[var(--text-secondary)]">
                  {selectedBodyBlocks.map((block, idx) =>
                    block.type === 'list' ? (
                      <ul key={idx} className="list-disc space-y-0.5 pl-4">
                        {block.items.map((entry, entryIdx) => (
                          <li key={entryIdx} className="[overflow-wrap:anywhere]">
                            {entry}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p key={idx} className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                        {block.text}
                      </p>
                    ),
                  )}
                </div>
              )}

              <div className="mt-3 flex items-start gap-2.5">
                <span
                  aria-hidden="true"
                  className="type-badge mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[var(--radius-pill)] bg-[var(--accent)] font-semibold text-[var(--on-accent)]"
                >
                  {(selectedCommit.authorName.trim()[0] || '?').toUpperCase()}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="type-meta flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[var(--text-tertiary)]">
                    <span className="font-medium text-[var(--text-secondary)]">
                      {selectedCommit.authorName}
                    </span>
                    <span aria-hidden="true" className="text-[var(--text-quaternary)]">
                      ·
                    </span>
                    <span className="font-mono tabular-nums">
                      {formatCompactCommitDate(selectedCommit.authoredAt)}
                    </span>
                    <span aria-hidden="true" className="text-[var(--text-quaternary)]">
                      ·
                    </span>
                    <span>{formatRelativeTime(selectedCommit.authoredAt, locale)}</span>
                  </div>

                  {selectedCommit.authorEmail && (
                    <Tooltip
                      content={t('workspace.history.copyEmail')}
                      side="bottom"
                      className="mt-0.5 -ml-1 max-w-[calc(100%+0.25rem)]"
                    >
                      <button
                        type="button"
                        title={selectedCommit.authorEmail}
                        aria-label={t('workspace.history.copyEmail')}
                        onClick={() => {
                          onCopyEmail?.(selectedCommit.authorEmail)
                          setCopiedEmail(true)
                          if (copiedEmailTimerRef.current !== null) {
                            window.clearTimeout(copiedEmailTimerRef.current)
                          }
                          copiedEmailTimerRef.current = window.setTimeout(() => {
                            copiedEmailTimerRef.current = null
                            setCopiedEmail(false)
                          }, 1400)
                        }}
                        className="focus-ring type-meta-mono inline-flex min-w-0 max-w-full items-center gap-1 rounded-[var(--radius-xs)] px-1 py-0.5 text-[var(--text-quaternary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                      >
                        <span className="truncate">{selectedCommit.authorEmail}</span>
                        {copiedEmail && (
                          <Check
                            className="h-3 w-3 shrink-0 text-[var(--success)]"
                            strokeWidth={1.75}
                          />
                        )}
                      </button>
                    </Tooltip>
                  )}
                </div>
              </div>

              <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-[var(--border-subtle)] pt-3">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={mutating}
                  className="h-7 flex-auto px-2 type-meta"
                  leftIcon={<GitBranch className="h-3 w-3" strokeWidth={1.65} />}
                  onClick={() =>
                    onRequestCreateBranchFromCommit({
                      startPoint: selectedCommit.hash,
                      startPointLabel: t('branch.create.startCommitOption', {
                        hash: selectedCommit.shortHash,
                        subject: selectedCommit.subject,
                      }),
                    })
                  }
                >
                  {t('workspace.history.createBranchAction')}
                </Button>

                {onRequestCreateTagFromCommit && (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={mutating}
                    className="h-7 flex-auto px-2 type-meta"
                    leftIcon={<Tag className="h-3 w-3" strokeWidth={1.65} />}
                    onClick={() =>
                      onRequestCreateTagFromCommit({
                        target: selectedCommit.hash,
                        targetLabel: t('branch.create.startCommitOption', {
                          hash: selectedCommit.shortHash,
                          subject: selectedCommit.subject,
                        }),
                      })
                    }
                  >
                    {t('workspace.history.createTagAction')}
                  </Button>
                )}

                <Tooltip
                  content={
                    selectedIsAncestor
                      ? t('workspace.history.alreadyAncestorTooltip')
                      : t('history.menu.mergeCommitInto', { target: targetBranchLabel })
                  }
                  side="bottom"
                  className="flex-auto"
                >
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={mutating || selectedIsAncestor || isDetached}
                    className="h-7 w-full px-2 type-meta"
                    leftIcon={<GitMerge className="h-3 w-3" strokeWidth={1.65} />}
                    onClick={() =>
                      onRequestMergeCommit({
                        kind: 'commit',
                        ref: selectedCommit.hash,
                        displayName: selectedCommit.shortHash,
                        shortHash: selectedCommit.shortHash,
                      })
                    }
                  >
                    {t('workspace.history.mergeShortAction')}
                  </Button>
                </Tooltip>

                <Tooltip
                  content={t('history.menu.ariaLabel', { hash: selectedCommit.shortHash })}
                  side="bottom"
                  className="ml-auto shrink-0"
                >
                  <Button
                    variant="secondary"
                    size="icon-sm"
                    className="h-7 w-7"
                    aria-haspopup="menu"
                    aria-label={t('history.menu.ariaLabel', { hash: selectedCommit.shortHash })}
                    onClick={(event) => {
                      const rect = event.currentTarget.getBoundingClientRect()
                      onOpenCommitMenu(
                        selectedCommit,
                        rect.left,
                        rect.bottom + 4,
                        event.currentTarget,
                      )
                    }}
                  >
                    <MoreHorizontal className="h-3.5 w-3.5" strokeWidth={1.7} />
                  </Button>
                </Tooltip>
              </div>
            </div>

            {/* 底部改动文件清单卡（点击即进专职审阅） */}
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface-raised)]">
              <div className="flex shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] px-3.5 py-2.5">
                <span className="type-compact-medium text-[var(--text-primary)]">
                  {t('review.filesSummary', { count: commitFiles.length })}
                </span>

                {totalDelta > 0 && (
                  <>
                    <span className="type-meta-mono flex items-center gap-1 tabular-nums">
                      <span className="text-[var(--success)]">+{selectedStats.additions}</span>
                      <span className="text-[var(--danger)]">−{selectedStats.deletions}</span>
                    </span>
                    <span
                      aria-hidden="true"
                      className="flex h-1 w-10 shrink-0 overflow-hidden rounded-[var(--radius-pill)] bg-[var(--surface)]"
                    >
                      {selectedStats.additions > 0 && (
                        <span
                          style={{ width: `${addRatioPct}%` }}
                          className="h-full bg-[var(--success)]"
                        />
                      )}
                      {selectedStats.deletions > 0 && (
                        <span
                          style={{ width: `${100 - addRatioPct}%` }}
                          className="h-full bg-[var(--danger)]"
                        />
                      )}
                    </span>
                  </>
                )}

                <Button
                  variant="secondary"
                  size="sm"
                  disabled={commitFiles.length === 0}
                  className="ml-auto h-7 px-2.5 type-meta"
                  leftIcon={<Maximize2 className="h-3 w-3" strokeWidth={1.65} />}
                  onClick={() => onOpenReview('all', 0)}
                >
                  {t('workspace.history.reviewAllAction')}
                </Button>
              </div>

              <div
                ref={filesScrollRef}
                className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5"
              >
                {loadingCommitFiles && commitFiles.length === 0 ? (
                  <div className="py-8 text-center">
                    <span className="type-compact text-[var(--text-tertiary)]">
                      {t('workspace.changes.loading')}
                    </span>
                  </div>
                ) : commitFiles.length === 0 ? (
                  <div className="py-8 text-center">
                    <span className="type-compact text-[var(--text-tertiary)]">
                      {t('workspace.history.noFiles')}
                    </span>
                  </div>
                ) : (
                  <div
                    className="relative w-full"
                    style={{ height: `${filesVirtualizer.getTotalSize()}px` }}
                  >
                    {filesVirtualizer.getVirtualItems().map((vItem) => {
                      const file = commitFiles[vItem.index]
                      if (!file) return null
                      const { fileName, dirPath, fullPath } = formatCommitFileDisplay(file)
                      const statusColor =
                        STATUS_BADGE_CLASSES[file.status] ?? 'text-[var(--text-tertiary)]'
                      const fileIsImage = isImagePath(file.path)
                      const fileIsBinary = isBinaryCommitFile(file)
                      const hasFileStats = file.additions !== null || file.deletions !== null

                      return (
                        <div
                          key={`${file.status}:${file.path}`}
                          ref={filesVirtualizer.measureElement}
                          data-index={vItem.index}
                          style={{
                            position: 'absolute',
                            top: 0,
                            left: 0,
                            width: '100%',
                            transform: `translateY(${vItem.start}px)`,
                          }}
                        >
                          <button
                            type="button"
                            title={fullPath}
                            onClick={() => onOpenReview('single', vItem.index)}
                            className="focus-ring group flex min-h-8 w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1 text-left transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] cursor-pointer"
                          >
                            <span
                              className={cn(
                                'type-badge w-3.5 shrink-0 text-center font-mono',
                                statusColor,
                              )}
                            >
                              {file.status}
                            </span>

                            <span className="min-w-0 flex-1">
                              <span className="type-compact-medium block truncate font-mono text-[var(--text-primary)]">
                                {fileName}
                              </span>
                              {dirPath && (
                                <span className="type-meta block truncate text-[var(--text-quaternary)]">
                                  {dirPath}
                                </span>
                              )}
                            </span>

                            <span className="type-meta shrink-0 text-[var(--text-tertiary)] opacity-0 transition-opacity duration-150 group-hover:opacity-100">
                              {t('review.openCue')}
                            </span>

                            {fileIsImage ? (
                              <span className="type-badge shrink-0 font-mono text-[var(--text-tertiary)]">
                                {imageFormatLabel(file.path)}
                              </span>
                            ) : fileIsBinary ? (
                              <span className="type-badge shrink-0 font-mono text-[var(--text-tertiary)]">
                                BIN
                              </span>
                            ) : (
                              hasFileStats && (
                                <span className="type-meta-mono flex shrink-0 items-center gap-1 tabular-nums">
                                  <span className="text-[var(--success)]">
                                    +{file.additions ?? 0}
                                  </span>
                                  <span className="text-[var(--danger)]">
                                    −{file.deletions ?? 0}
                                  </span>
                                </span>
                              )
                            )}
                          </button>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>

              <div className="flex shrink-0 items-center justify-between border-t border-[var(--border-subtle)] px-3.5 py-2 type-meta text-[var(--text-quaternary)]">
                <span>{t('workspace.history.clickToReviewHint')}</span>
                {openReviewHint && (
                  <Kbd className="h-[18px] min-w-[18px] px-1 py-0 leading-none">{openReviewHint}</Kbd>
                )}
              </div>
            </div>
          </>
        )}
      </aside>
    </div>
  )
}
