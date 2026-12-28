import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useVirtualizer } from '@tanstack/react-virtual'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import {
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  Filter,
  GitBranch,
  GitCommitHorizontal,
  GitCompareArrows,
  GitMerge,
  History,
  Layers,
  Maximize2,
  MoreHorizontal,
  RefreshCw,
  Search,
  Tag,
  UserCheck,
  X,
} from 'lucide-react'
import {
  Button,
  EmptyState,
  Kbd,
  Switch,
  Tooltip,
  hasOpenDialog,
  useFloatingPopover,
} from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import { appendShortcutHint, useShortcuts } from '@/lib/shortcuts'
import {
  repoCommitDetail,
  type BranchInfo,
  type CommitFileChange,
  type CommitRef,
  type CommitSummary,
  type LogSearchMode,
  type RemoteInfo,
  type TagInfo,
} from '@/lib/tauri'
import { cn, isEditableTarget } from '@/lib/utils'
import { buildCommitWebLink, resolveRemoteForCommit } from '@/modules/remote/hosting-links'
import { computeCommitAncestors, resolveHeadCommitHash } from './branch-helpers'
import type { CreateBranchDialogRequest, MergeRequestTarget } from './BranchDialogs'
import type { InteractiveRebaseRequest } from './rebase-helpers'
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
import { CommitSignatureBadge } from './CommitSignatureBadge'
import type { CommitReviewDisplayMode } from './CommitDedicatedReviewView'
import { orderCommitsForCompare } from './compare-helpers'
import { STATUS_BADGE_CLASSES } from './diff-rows'
import {
  DEFAULT_HISTORY_SEARCH_FILTERS,
  HISTORY_SEARCH_MODES,
  HISTORY_TIME_RANGES,
  areHistoryFiltersEqual,
  countAdvancedHistoryFilters,
  hasActiveHistoryFilters,
  type FileHistoryDisplayMode,
  type HistorySearchFilters,
  type HistoryTimeRange,
} from './file-history-helpers'
import { imageFormatLabel, isImagePath } from './image-helpers'

export interface HistoryScrollRequest {
  commitHash: string
  seq: number
}

export interface HistoryViewProps {
  repoPath?: string
  branches: readonly BranchInfo[]
  tags?: readonly TagInfo[]
  remotes?: readonly RemoteInfo[]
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
  onOpenReflog?: () => void
  onOpenCommitInBrowser?: (url: string) => void
  searchFilters?: HistorySearchFilters
  onSearchFiltersChange?: (filters: HistorySearchFilters) => void
  onOpenFileHistory?: (
    filePath: string,
    mode: FileHistoryDisplayMode,
    rev?: string | null,
  ) => void
  onOpenCommitFileMenu?: (
    commit: CommitSummary,
    file: CommitFileChange,
    fileIndex: number,
    clientX: number,
    clientY: number,
    triggerEl: HTMLElement | null,
  ) => void
  onCompareCommits?: (baseCommit: CommitSummary, headCommit: CommitSummary) => void
  hasInProgressOp?: boolean
  onRequestInteractiveRebase?: (request: InteractiveRebaseRequest) => void
}

const COMMIT_ROW_HEIGHT = 40
const DAY_HEADER_HEIGHT = 34
const LOAD_MORE_HEIGHT = 44
const LANE_SPACING = 13
const LANE_PADDING_X = 13
const SINGLE_LANE_PADDING_X = 15
const MAX_VISIBLE_LANES = 8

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
  repoPath,
  branches,
  tags = [],
  remotes = [],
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
  onOpenReflog,
  onOpenCommitInBrowser,
  searchFilters,
  onSearchFiltersChange,
  onOpenFileHistory,
  onOpenCommitFileMenu,
  onCompareCommits,
  hasInProgressOp = false,
  onRequestInteractiveRebase,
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
  const searchInputRef = useRef<HTMLInputElement>(null)
  const modeTriggerRef = useRef<HTMLButtonElement>(null)
  const modePanelRef = useRef<HTMLUListElement>(null)
  const filterTriggerRef = useRef<HTMLButtonElement>(null)
  const filterPanelRef = useRef<HTMLDivElement>(null)

  const isBackendSearch = Boolean(onSearchFiltersChange)
  const activeFilters = searchFilters ?? DEFAULT_HISTORY_SEARCH_FILTERS
  const [searchQuery, setSearchQuery] = useState(activeFilters.query)
  const [modeMenuOpen, setModeMenuOpen] = useState(false)
  const [modeActiveIndex, setModeActiveIndex] = useState(0)
  const [filterPopoverOpen, setFilterPopoverOpen] = useState(false)
  const searchDebounceRef = useRef<number | null>(null)
  const lastSubmittedFiltersRef = useRef<HistorySearchFilters>(activeFilters)

  const [secondSelectedCommit, setSecondSelectedCommit] = useState<CommitSummary | null>(null)
  const handledScrollSeqRef = useRef<number>(0)
  const pendingScrollRafRef = useRef<number | null>(null)
  const visibilityRestoreRafRef = useRef<number | null>(null)
  const didInitialScrollRef = useRef(false)
  const savedScrollTopRef = useRef(0)
  const isVisibleRef = useRef(isVisible)
  isVisibleRef.current = isVisible
  const wasVisibleRef = useRef(isVisible)
  const hiddenCommitHashRef = useRef<string | null>(null)

  // 外部重置搜索条件（例如切换仓库或热力图按日期跳转）时同步输入框草稿
  useEffect(() => {
    if (!isBackendSearch) return
    if (
      activeFilters.query !== lastSubmittedFiltersRef.current.query ||
      activeFilters.mode !== lastSubmittedFiltersRef.current.mode ||
      activeFilters.timeRange !== lastSubmittedFiltersRef.current.timeRange ||
      activeFilters.hideMerges !== lastSubmittedFiltersRef.current.hideMerges ||
      activeFilters.dateYmd !== lastSubmittedFiltersRef.current.dateYmd
    ) {
      lastSubmittedFiltersRef.current = activeFilters
      setSearchQuery(activeFilters.query)
    }
  }, [activeFilters, isBackendSearch])

  useEffect(
    () => () => {
      if (searchDebounceRef.current !== null) {
        window.clearTimeout(searchDebounceRef.current)
        searchDebounceRef.current = null
      }
    },
    [],
  )

  const commitFiltersImmediately = useCallback(
    (next: HistorySearchFilters) => {
      if (searchDebounceRef.current !== null) {
        window.clearTimeout(searchDebounceRef.current)
        searchDebounceRef.current = null
      }
      lastSubmittedFiltersRef.current = next
      onSearchFiltersChange?.(next)
    },
    [onSearchFiltersChange],
  )

  const handleQueryInputChange = useCallback(
    (nextValue: string) => {
      setSearchQuery(nextValue)
      if (!onSearchFiltersChange) return
      if (searchDebounceRef.current !== null) {
        window.clearTimeout(searchDebounceRef.current)
      }
      const nextFilters: HistorySearchFilters = {
        ...activeFilters,
        query: nextValue,
      }
      if (nextValue.trim().length === 0) {
        if (!areHistoryFiltersEqual(lastSubmittedFiltersRef.current, nextFilters)) {
          commitFiltersImmediately(nextFilters)
        }
        return
      }
      searchDebounceRef.current = window.setTimeout(() => {
        searchDebounceRef.current = null
        if (!areHistoryFiltersEqual(lastSubmittedFiltersRef.current, nextFilters)) {
          lastSubmittedFiltersRef.current = nextFilters
          onSearchFiltersChange(nextFilters)
        }
      }, 260)
    },
    [activeFilters, commitFiltersImmediately, onSearchFiltersChange],
  )

  const handleModeMenuClose = useCallback((restoreFocus: boolean) => {
    setModeMenuOpen(false)
    if (restoreFocus) {
      modeTriggerRef.current?.focus()
    }
  }, [])

  const modePopoverPos = useFloatingPopover({
    open: modeMenuOpen,
    onClose: handleModeMenuClose,
    triggerRef: modeTriggerRef,
    panelRef: modePanelRef,
    align: 'start',
    preferredSide: 'bottom',
    sideOffset: 6,
    preferredWidth: 168,
    estimatedHeight: 196,
  })

  const handleFilterPopoverClose = useCallback((restoreFocus: boolean) => {
    setFilterPopoverOpen(false)
    if (restoreFocus) {
      filterTriggerRef.current?.focus()
    }
  }, [])

  const filterPopoverPos = useFloatingPopover({
    open: filterPopoverOpen,
    onClose: handleFilterPopoverClose,
    triggerRef: filterTriggerRef,
    panelRef: filterPanelRef,
    align: 'start',
    preferredSide: 'bottom',
    sideOffset: 6,
    preferredWidth: 268,
    estimatedHeight: 170,
  })

  const modeLabel = useCallback(
    (mode: LogSearchMode): string => {
      switch (mode) {
        case 'subject':
          return t('workspace.history.searchMode.subject')
        case 'author':
          return t('workspace.history.searchMode.author')
        case 'path':
          return t('workspace.history.searchMode.path')
        case 'pickaxe':
          return t('workspace.history.searchMode.pickaxe')
        default:
          return t('workspace.history.searchMode.all')
      }
    },
    [t],
  )

  const searchPlaceholder = useMemo(() => {
    if (!isBackendSearch) return t('workspace.history.searchPlaceholder')
    switch (activeFilters.mode) {
      case 'subject':
        return t('workspace.history.searchPlaceholder.subject')
      case 'author':
        return t('workspace.history.searchPlaceholder.author')
      case 'path':
        return t('workspace.history.searchPlaceholder.path')
      case 'pickaxe':
        return t('workspace.history.searchPlaceholder.pickaxe')
      default:
        return t('workspace.history.searchPlaceholder.all')
    }
  }, [activeFilters.mode, isBackendSearch, t])

  const handleSelectSearchMode = useCallback(
    (mode: LogSearchMode) => {
      setModeMenuOpen(false)
      commitFiltersImmediately({
        ...activeFilters,
        query: searchQuery,
        mode,
      })
      searchInputRef.current?.focus()
    },
    [activeFilters, commitFiltersImmediately, searchQuery],
  )

  const trimmedQuery = searchQuery.trim().toLowerCase()
  const advancedFilterCount = countAdvancedHistoryFilters(activeFilters)
  const hasBackendFilters = isBackendSearch && hasActiveHistoryFilters(activeFilters)
  const isFiltered = isBackendSearch ? hasBackendFilters : trimmedQuery.length > 0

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

  const selectedIsAncestor = selectedCommit ? headAncestors.has(selectedCommit.hash) : true
  const targetBranchLabel = isDetached ? 'HEAD' : currentBranch || 'HEAD'

  const visibleCommits = useMemo(() => {
    if (isBackendSearch || !isFiltered) return commits
    return commits.filter(
      (c) =>
        c.subject.toLowerCase().includes(trimmedQuery) ||
        c.shortHash.toLowerCase().includes(trimmedQuery) ||
        c.hash.toLowerCase().startsWith(trimmedQuery) ||
        c.authorName.toLowerCase().includes(trimmedQuery) ||
        c.authorEmail.toLowerCase().includes(trimmedQuery) ||
        c.refs.some((r) => r.name.toLowerCase().includes(trimmedQuery)),
    )
  }, [commits, isBackendSearch, isFiltered, trimmedQuery])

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

  const showLoadMoreRow = hasMore && (isBackendSearch || !isFiltered)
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
        if (isBackendSearch) {
          commitFiltersImmediately(DEFAULT_HISTORY_SEARCH_FILTERS)
        }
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
    commitFiltersImmediately,
    commits,
    isBackendSearch,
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
        setSecondSelectedCommit(null)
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

  useEffect(() => {
    if (!secondSelectedCommit) return
    if (!selectedCommit || selectedCommit.hash === secondSelectedCommit.hash) {
      setSecondSelectedCommit(null)
      return
    }
    if (!commits.some((c) => c.hash === secondSelectedCommit.hash)) {
      setSecondSelectedCommit(null)
    }
  }, [commits, secondSelectedCommit, selectedCommit])

  useEffect(() => {
    if (!shortcutsEnabled || !secondSelectedCommit) return
    const handleEsc = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || hasOpenDialog()) return
      if (event.key === 'Escape') {
        event.preventDefault()
        setSecondSelectedCommit(null)
      }
    }
    window.addEventListener('keydown', handleEsc)
    return () => window.removeEventListener('keydown', handleEsc)
  }, [secondSelectedCommit, shortcutsEnabled])

  const comparePair = useMemo(
    () =>
      selectedCommit && secondSelectedCommit && onCompareCommits
        ? orderCommitsForCompare(selectedCommit, secondSelectedCommit, commits)
        : null,
    [commits, onCompareCommits, secondSelectedCommit, selectedCommit],
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col md:flex-row">
      {/* 左宽栏：高可读时间轴 */}
      <section className="flex min-h-[220px] min-w-0 flex-1 flex-col bg-[var(--bg)] md:min-h-0">
        {/* 44px 搜索（前置维度下拉）、高级筛选、分支范围开关与刷新 */}
        <div className="flex h-[44px] shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] px-4">
          <div className="flex h-7 min-w-[180px] flex-1 max-w-[440px] items-center overflow-hidden rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] focus-within:border-[var(--border-hover)]">
            {isBackendSearch && (
              <button
                ref={modeTriggerRef}
                type="button"
                aria-label={t('workspace.history.searchModeAria')}
                aria-haspopup="listbox"
                aria-expanded={modeMenuOpen}
                onClick={() => {
                  const idx = HISTORY_SEARCH_MODES.indexOf(activeFilters.mode)
                  setModeActiveIndex(idx >= 0 ? idx : 0)
                  setModeMenuOpen((prev) => !prev)
                }}
                onKeyDown={(event) => {
                  if (!modeMenuOpen) {
                    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                      event.preventDefault()
                      const idx = HISTORY_SEARCH_MODES.indexOf(activeFilters.mode)
                      setModeActiveIndex(idx >= 0 ? idx : 0)
                      setModeMenuOpen(true)
                    }
                    return
                  }
                  if (event.key === 'ArrowDown') {
                    event.preventDefault()
                    setModeActiveIndex((i) => Math.min(HISTORY_SEARCH_MODES.length - 1, i + 1))
                  } else if (event.key === 'ArrowUp') {
                    event.preventDefault()
                    setModeActiveIndex((i) => Math.max(0, i - 1))
                  } else if (event.key === 'Home') {
                    event.preventDefault()
                    setModeActiveIndex(0)
                  } else if (event.key === 'End') {
                    event.preventDefault()
                    setModeActiveIndex(HISTORY_SEARCH_MODES.length - 1)
                  } else if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    const chosen = HISTORY_SEARCH_MODES[modeActiveIndex]
                    if (chosen) {
                      setModeMenuOpen(false)
                      commitFiltersImmediately({
                        ...activeFilters,
                        query: searchQuery,
                        mode: chosen,
                      })
                      searchInputRef.current?.focus()
                    }
                  }
                }}
                className="type-meta focus-ring inline-flex h-full shrink-0 items-center gap-1 border-r border-[var(--border-subtle)] bg-[var(--surface-raised)] px-2.5 font-medium text-[var(--text-primary)] transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)] cursor-pointer"
              >
                <span>{modeLabel(activeFilters.mode)}</span>
                <ChevronDown
                  aria-hidden="true"
                  className={cn(
                    'h-3 w-3 text-[var(--text-tertiary)] transition-transform duration-150',
                    modeMenuOpen && 'rotate-180',
                  )}
                  strokeWidth={1.75}
                />
              </button>
            )}

            <Search
              aria-hidden="true"
              className="ml-2.5 h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
              strokeWidth={1.65}
            />
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(event) => handleQueryInputChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && isBackendSearch) {
                  event.preventDefault()
                  commitFiltersImmediately({ ...activeFilters, query: searchQuery })
                } else if (event.key === 'Escape' && searchQuery) {
                  event.preventDefault()
                  event.stopPropagation()
                  setSearchQuery('')
                  if (isBackendSearch) {
                    commitFiltersImmediately({ ...activeFilters, query: '' })
                  }
                }
              }}
              placeholder={searchPlaceholder}
              aria-label={searchPlaceholder}
              className="type-compact h-full w-full bg-transparent px-2 text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)] outline-none"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('')
                  if (isBackendSearch) {
                    commitFiltersImmediately({ ...activeFilters, query: '' })
                  }
                  searchInputRef.current?.focus()
                }}
                aria-label={t('settings.search.clear')}
                className="focus-ring mr-1.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <X className="h-3 w-3" strokeWidth={1.75} />
              </button>
            )}
          </div>

          {isBackendSearch && (
            <button
              ref={filterTriggerRef}
              type="button"
              aria-haspopup="dialog"
              aria-expanded={filterPopoverOpen}
              onClick={() => setFilterPopoverOpen((prev) => !prev)}
              className={cn(
                'type-meta focus-ring inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[var(--radius-sm)] border px-2.5 cursor-pointer transition-[color,background-color,border-color] duration-150',
                advancedFilterCount > 0 || filterPopoverOpen
                  ? 'border-[var(--border-hover)] bg-[var(--surface)] font-medium text-[var(--text-primary)]'
                  : 'border-[var(--border)] bg-[var(--surface)] text-[var(--text-secondary)] hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]',
              )}
            >
              <Filter aria-hidden="true" className="h-3.5 w-3.5 text-[var(--text-tertiary)]" strokeWidth={1.65} />
              <span>{t('workspace.history.filterAction')}</span>
              {advancedFilterCount > 0 && (
                <span className="type-badge inline-flex h-4 min-w-4 items-center justify-center rounded-[var(--radius-pill)] bg-[var(--info-soft)] px-1 font-mono tabular-nums text-[var(--info)]">
                  {advancedFilterCount}
                </span>
              )}
              <ChevronDown
                aria-hidden="true"
                className={cn(
                  'h-3 w-3 text-[var(--text-tertiary)] transition-transform duration-150',
                  filterPopoverOpen && 'rotate-180',
                )}
                strokeWidth={1.75}
              />
            </button>
          )}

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

          {onOpenReflog && (
            <Tooltip content={t('reflog.entryTooltip')} side="bottom">
              <Button
                variant="secondary"
                size="sm"
                className="h-7 shrink-0 px-2.5 type-meta"
                leftIcon={<History className="h-3.5 w-3.5" strokeWidth={1.65} />}
                onClick={onOpenReflog}
              >
                {t('reflog.entryButton')}
              </Button>
            </Tooltip>
          )}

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

        {/* 激活筛选胶囊条（仅激活后端检索或高级过滤时显示） */}
        {hasBackendFilters && (
          <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--surface-raised)] px-4 py-1.5">
            <span className="type-meta text-[var(--text-tertiary)]">
              {t('workspace.history.activeFiltersLabel')}
            </span>

            {activeFilters.query.trim().length > 0 && (
              <span className="type-badge inline-flex items-center gap-1 rounded-[var(--radius-pill)] border border-[var(--info-border)] bg-[var(--info-soft)] px-2 py-0.5 font-mono text-[var(--info)]">
                <span className="max-w-[220px] truncate">
                  {modeLabel(activeFilters.mode)}: {activeFilters.query.trim()}
                </span>
                <button
                  type="button"
                  aria-label={t('settings.search.clear')}
                  onClick={() => {
                    setSearchQuery('')
                    commitFiltersImmediately({ ...activeFilters, query: '' })
                  }}
                  className="focus-ring inline-flex h-3.5 w-3.5 items-center justify-center rounded-full hover:bg-[var(--surface)]/60 cursor-pointer"
                >
                  <X className="h-2.5 w-2.5" strokeWidth={2} />
                </button>
              </span>
            )}

            {activeFilters.timeRange !== 'all' && (
              <span className="type-badge inline-flex items-center gap-1 rounded-[var(--radius-pill)] border border-[var(--border)] bg-[var(--surface)] px-2 py-0.5 text-[var(--text-secondary)]">
                <span>
                  {activeFilters.timeRange === '7d'
                    ? t('workspace.history.activeChipTime7d')
                    : t('workspace.history.activeChipTime30d')}
                </span>
                <button
                  type="button"
                  aria-label={t('workspace.history.filterReset')}
                  onClick={() =>
                    commitFiltersImmediately({
                      ...activeFilters,
                      query: searchQuery,
                      timeRange: 'all',
                    })
                  }
                  className="focus-ring inline-flex h-3.5 w-3.5 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <X className="h-2.5 w-2.5" strokeWidth={2} />
                </button>
              </span>
            )}

            {activeFilters.hideMerges && (
              <span className="type-badge inline-flex items-center gap-1 rounded-[var(--radius-pill)] border border-[var(--border)] bg-[var(--surface)] px-2 py-0.5 text-[var(--text-secondary)]">
                <span>{t('workspace.history.activeChipHideMerges')}</span>
                <button
                  type="button"
                  aria-label={t('workspace.history.filterReset')}
                  onClick={() =>
                    commitFiltersImmediately({
                      ...activeFilters,
                      query: searchQuery,
                      hideMerges: false,
                    })
                  }
                  className="focus-ring inline-flex h-3.5 w-3.5 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <X className="h-2.5 w-2.5" strokeWidth={2} />
                </button>
              </span>
            )}

            {activeFilters.dateYmd && (
              <span className="type-badge inline-flex items-center gap-1 rounded-[var(--radius-pill)] border border-[var(--info-border)] bg-[var(--info-soft)] px-2 py-0.5 font-mono text-[var(--info)]">
                <span>
                  {t('workspace.history.activeChipDate', {
                    date: activeFilters.dateYmd,
                  })}
                </span>
                <button
                  type="button"
                  aria-label={t('workspace.history.clearDateFilter')}
                  onClick={() =>
                    commitFiltersImmediately({
                      ...activeFilters,
                      query: searchQuery,
                      dateYmd: null,
                    })
                  }
                  className="focus-ring inline-flex h-3.5 w-3.5 items-center justify-center rounded-full hover:bg-[var(--surface)]/60 cursor-pointer"
                >
                  <X className="h-2.5 w-2.5" strokeWidth={2} />
                </button>
              </span>
            )}

            <div className="ml-auto flex items-center gap-2.5">
              <span className="type-meta-mono tabular-nums text-[var(--text-tertiary)]">
                {loading
                  ? t('workspace.history.searching')
                  : hasMore
                    ? t('workspace.history.searchHitCountMore', { count: visibleCommits.length })
                    : t('workspace.history.searchHitCount', { count: visibleCommits.length })}
              </span>
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('')
                  commitFiltersImmediately(DEFAULT_HISTORY_SEARCH_FILTERS)
                }}
                className="type-meta focus-ring rounded-[var(--radius-xs)] px-1.5 py-0.5 text-[var(--text-secondary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                {t('workspace.history.filterReset')}
              </button>
            </div>
          </div>
        )}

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
              {hasBackendFilters ? (
                <EmptyState
                  variant="embedded"
                  eyebrow="SEARCH"
                  title={t('workspace.history.noMatches')}
                  action={
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        setSearchQuery('')
                        commitFiltersImmediately(DEFAULT_HISTORY_SEARCH_FILTERS)
                      }}
                    >
                      {t('workspace.history.filterReset')}
                    </Button>
                  }
                  className="max-w-[420px]"
                />
              ) : (
                <EmptyState
                  variant="embedded"
                  eyebrow="HISTORY"
                  title={t('workspace.history.emptyTitle')}
                  description={t('workspace.history.emptyDesc')}
                  className="max-w-[420px]"
                />
              )}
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
                const isSecondSelected = secondSelectedCommit?.hash === commit.hash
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
                      onClick={(event) => {
                        if (
                          (event.metaKey || event.ctrlKey) &&
                          onCompareCommits &&
                          selectedCommit
                        ) {
                          if (commit.hash === selectedCommit.hash) return
                          setSecondSelectedCommit((prev) =>
                            prev?.hash === commit.hash ? null : commit,
                          )
                          return
                        }
                        setSecondSelectedCommit(null)
                        onSelectCommit(commit)
                      }}
                      onDoubleClick={() => {
                        setSecondSelectedCommit(null)
                        onSelectCommit(commit)
                        onOpenReview('single', 0)
                      }}
                      onContextMenu={(event) => {
                        event.preventDefault()
                        event.stopPropagation()
                        setSecondSelectedCommit(null)
                        onSelectCommit(commit)
                        onOpenCommitMenu(commit, event.clientX, event.clientY, event.currentTarget)
                      }}
                      onKeyDown={(event) => {
                        if (event.shiftKey && event.key === 'F10') {
                          event.preventDefault()
                          setSecondSelectedCommit(null)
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
                      aria-current={isSelected || isSecondSelected ? 'true' : undefined}
                      className={cn(
                        'focus-ring group relative flex h-full w-full items-center gap-2.5 rounded-[var(--radius-sm)] pr-3 text-left cursor-pointer transition-[color,background-color] duration-150',
                        graphRow ? 'pl-1' : 'pl-2.5',
                        isSelected
                          ? 'bg-[var(--selected-strong)] text-[var(--text-primary)] before:absolute before:left-0 before:top-[9px] before:bottom-[9px] before:w-0.5 before:rounded-full before:bg-[var(--accent)]'
                          : isSecondSelected
                            ? 'bg-[var(--selected)] text-[var(--text-primary)] before:absolute before:left-0 before:top-[9px] before:bottom-[9px] before:w-0.5 before:rounded-full before:bg-[var(--text-tertiary)]'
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

                        {renderCommitRefPills({
                          refs: visibleRefs,
                          commit,
                          branches,
                          tagByName,
                          maxWidthClass: 'max-w-[120px]',
                          onOpenBranchMenu,
                          onOpenTagMenu,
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

      {/* 右窄栏（344px）：44px 齐平检查器头 + 16px 边距内容区 */}
      <HistoryCommitInspector
        repoPath={repoPath}
        branches={branches}
        remotes={remotes}
        tagByName={tagByName}
        commitsCount={commits.length}
        loading={loading}
        mutating={mutating}
        isDetached={isDetached}
        hasInProgressOp={hasInProgressOp}
        headAncestors={headAncestors}
        selectedCommit={selectedCommit}
        selectedIsAncestor={selectedIsAncestor}
        targetBranchLabel={targetBranchLabel}
        comparePair={comparePair}
        commitFiles={commitFiles}
        loadingCommitFiles={loadingCommitFiles}
        openReviewHint={openReviewHint}
        onOpenReview={onOpenReview}
        onRequestMergeCommit={onRequestMergeCommit}
        onRequestCreateBranchFromCommit={onRequestCreateBranchFromCommit}
        onRequestCreateTagFromCommit={onRequestCreateTagFromCommit}
        onOpenCommitMenu={onOpenCommitMenu}
        onOpenBranchMenu={onOpenBranchMenu}
        onOpenTagMenu={onOpenTagMenu}
        onCopyHash={onCopyHash}
        onCopyEmail={onCopyEmail}
        onOpenCommitInBrowser={onOpenCommitInBrowser}
        onOpenFileHistory={onOpenFileHistory}
        onOpenCommitFileMenu={onOpenCommitFileMenu}
        onCompareCommits={onCompareCommits}
        onRequestInteractiveRebase={onRequestInteractiveRebase}
        onClearCompare={() => setSecondSelectedCommit(null)}
      />

      <HistorySearchPopovers
        modeMenuOpen={modeMenuOpen}
        modePanelRef={modePanelRef}
        modePopoverPos={modePopoverPos}
        modeActiveIndex={modeActiveIndex}
        setModeActiveIndex={setModeActiveIndex}
        onSelectMode={handleSelectSearchMode}
        modeLabel={modeLabel}
        filterPopoverOpen={filterPopoverOpen}
        filterPanelRef={filterPanelRef}
        filterPopoverPos={filterPopoverPos}
        activeFilters={activeFilters}
        advancedFilterCount={advancedFilterCount}
        searchQuery={searchQuery}
        commitFiltersImmediately={commitFiltersImmediately}
      />
    </div>
  )
}

function findBranchForRef(
  refItem: CommitRef,
  branches: readonly BranchInfo[],
): BranchInfo | null {
  if (refItem.kind === 'tag') return null
  if (refItem.kind === 'head' && refItem.name === 'HEAD') return null
  if (refItem.kind === 'remote') {
    return branches.find((b) => b.isRemote && b.name === refItem.name) ?? null
  }
  return branches.find((b) => !b.isRemote && b.name === refItem.name) ?? null
}

function findTagForRef(
  refItem: CommitRef,
  commit: CommitSummary,
  tagByName: ReadonlyMap<string, TagInfo>,
): TagInfo | null {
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

function renderCommitRefPills({
  refs,
  commit,
  branches,
  tagByName,
  keyPrefix = '',
  maxWidthClass,
  onOpenBranchMenu,
  onOpenTagMenu,
}: {
  refs: readonly CommitRef[]
  commit: CommitSummary
  branches: readonly BranchInfo[]
  tagByName: ReadonlyMap<string, TagInfo>
  keyPrefix?: string
  maxWidthClass?: string
  onOpenBranchMenu: HistoryViewProps['onOpenBranchMenu']
  onOpenTagMenu?: HistoryViewProps['onOpenTagMenu']
}) {
  return refs.map((refItem) => {
    const matchedBranch = findBranchForRef(refItem, branches)
    const matchedTag = findTagForRef(refItem, commit, tagByName)
    const canOpenTagMenu = Boolean(matchedTag && onOpenTagMenu)
    return (
      <CommitRefPill
        key={`${keyPrefix}${refItem.kind}:${refItem.name}`}
        refItem={refItem}
        title={matchedTag ? formatTagTooltip(matchedTag) : undefined}
        maxWidthClass={maxWidthClass}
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
  })
}

interface HistoryCommitInspectorProps {
  repoPath?: string
  branches: readonly BranchInfo[]
  remotes: readonly RemoteInfo[]
  tagByName: ReadonlyMap<string, TagInfo>
  commitsCount: number
  loading: boolean
  mutating: boolean
  isDetached: boolean
  hasInProgressOp: boolean
  headAncestors: ReadonlySet<string>
  selectedCommit: CommitSummary | null
  selectedIsAncestor: boolean
  targetBranchLabel: string
  comparePair: { base: CommitSummary; head: CommitSummary } | null
  commitFiles: readonly CommitFileChange[]
  loadingCommitFiles: boolean
  openReviewHint: string
  onOpenReview: (mode: CommitReviewDisplayMode, fileIndex: number) => void
  onRequestMergeCommit: (target: MergeRequestTarget) => void
  onRequestCreateBranchFromCommit: (req: CreateBranchDialogRequest) => void
  onRequestCreateTagFromCommit?: (req: CreateTagDialogRequest) => void
  onOpenCommitMenu: HistoryViewProps['onOpenCommitMenu']
  onOpenBranchMenu: HistoryViewProps['onOpenBranchMenu']
  onOpenTagMenu?: HistoryViewProps['onOpenTagMenu']
  onCopyHash: (hash: string) => void
  onCopyEmail?: (email: string) => void
  onOpenCommitInBrowser?: (url: string) => void
  onOpenFileHistory?: HistoryViewProps['onOpenFileHistory']
  onOpenCommitFileMenu?: HistoryViewProps['onOpenCommitFileMenu']
  onCompareCommits?: HistoryViewProps['onCompareCommits']
  onRequestInteractiveRebase?: (request: InteractiveRebaseRequest) => void
  onClearCompare: () => void
}

function HistoryCommitInspector({
  repoPath,
  branches,
  remotes,
  tagByName,
  commitsCount,
  loading,
  mutating,
  isDetached,
  hasInProgressOp,
  headAncestors,
  selectedCommit,
  selectedIsAncestor,
  targetBranchLabel,
  comparePair,
  commitFiles,
  loadingCommitFiles,
  openReviewHint,
  onOpenReview,
  onRequestMergeCommit,
  onRequestCreateBranchFromCommit,
  onRequestCreateTagFromCommit,
  onOpenCommitMenu,
  onOpenBranchMenu,
  onOpenTagMenu,
  onCopyHash,
  onCopyEmail,
  onOpenCommitInBrowser,
  onOpenFileHistory,
  onOpenCommitFileMenu,
  onCompareCommits,
  onRequestInteractiveRebase,
  onClearCompare,
}: HistoryCommitInspectorProps) {
  const { locale, t } = useI18n()
  const filesScrollRef = useRef<HTMLDivElement>(null)
  const detailCacheRef = useRef<Map<string, CommitSummary>>(new Map())
  const detailSeqRef = useRef(0)
  const [loadedDetail, setLoadedDetail] = useState<{
    key: string
    detail: CommitSummary
  } | null>(null)
  const [copiedHash, setCopiedHash] = useState(false)
  const [copiedEmail, setCopiedEmail] = useState(false)
  const copiedTimerRef = useRef<number | null>(null)
  const copiedEmailTimerRef = useRef<number | null>(null)

  useEffect(() => {
    if (!repoPath || !selectedCommit?.hash || selectedCommit.signatureStatus !== undefined) {
      return
    }
    const cacheKey = `${repoPath}:${selectedCommit.hash}`
    const cached = detailCacheRef.current.get(cacheKey)
    if (cached) {
      setLoadedDetail({ key: cacheKey, detail: cached })
      return
    }
    const seq = ++detailSeqRef.current
    void repoCommitDetail(repoPath, selectedCommit.hash)
      .then((detail) => {
        if (!detail) return
        detailCacheRef.current.set(cacheKey, detail)
        if (detailSeqRef.current === seq) {
          setLoadedDetail({ key: cacheKey, detail })
        }
      })
      .catch(() => {
        // 签名查询失败不影响主面板
      })
  }, [repoPath, selectedCommit?.hash, selectedCommit?.signatureStatus])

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
    <aside
      data-selected-commit={selectedCommit?.hash}
      className="flex h-[320px] w-full shrink-0 flex-col border-t border-[var(--border-subtle)] bg-[var(--bg)] md:h-auto md:w-[312px] md:border-l md:border-t-0 lg:w-[344px]"
    >
      <div className="flex h-[44px] shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4">
        {selectedCommit && !comparePair ? (() => {
          const detailMatched = loadedDetail?.key === `${repoPath ?? ''}:${selectedCommit.hash}`
          const sigStatus = detailMatched
            ? loadedDetail.detail.signatureStatus
            : selectedCommit.signatureStatus
          const sigSigner = detailMatched
            ? loadedDetail.detail.signatureSigner
            : selectedCommit.signatureSigner
          const sigKey = detailMatched
            ? loadedDetail.detail.signatureKey
            : selectedCommit.signatureKey
          const commitWebLink =
            remotes.length > 0
              ? buildCommitWebLink(
                  resolveRemoteForCommit(selectedCommit, remotes),
                  selectedCommit.hash,
                )
              : null

          return (
            <>
              <div className="flex min-w-0 items-center gap-1.5">
                <Tooltip content={t('workspace.history.copyHash')} side="bottom">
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
                    className="focus-ring type-meta-mono inline-flex items-center gap-1 rounded-[var(--radius-xs)] px-1.5 py-0.5 font-medium text-[var(--text-primary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] cursor-pointer"
                  >
                    <span>{selectedCommit.shortHash}</span>
                    {copiedHash ? (
                      <Check className="h-3 w-3 text-[var(--success)]" strokeWidth={1.75} />
                    ) : (
                      <Copy className="h-3 w-3 text-[var(--text-tertiary)]" strokeWidth={1.65} />
                    )}
                  </button>
                </Tooltip>

                <CommitSignatureBadge
                  signatureStatus={sigStatus}
                  signatureSigner={sigSigner}
                  signatureKey={sigKey}
                />

                {commitWebLink && onOpenCommitInBrowser && (
                  <Tooltip
                    content={t('hosting.viewCommit', {
                      provider: commitWebLink.provider.label,
                    })}
                    side="bottom"
                  >
                    <button
                      type="button"
                      aria-label={t('hosting.viewCommit', {
                        provider: commitWebLink.provider.label,
                      })}
                      onClick={() => onOpenCommitInBrowser(commitWebLink.url)}
                      className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      <ExternalLink className="h-3 w-3" strokeWidth={1.65} />
                    </button>
                  </Tooltip>
                )}
              </div>

              <Button
                variant="primary"
                size="sm"
                disabled={commitFiles.length === 0}
                className="h-7 shrink-0 px-2.5 type-meta"
                leftIcon={<Maximize2 className="h-3 w-3" strokeWidth={1.65} />}
                onClick={() => onOpenReview('all', 0)}
              >
                {t('workspace.history.reviewAllAction')}
              </Button>
            </>
          )
        })() : (
          <span className="type-eyebrow text-[var(--text-quaternary)]">
            {comparePair ? 'COMMIT COMPARE' : commitsCount === 0 ? 'HISTORY' : 'COMMIT INSPECTOR'}
          </span>
        )}
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3 p-4">
        {!selectedCommit ? (
          <div className="flex min-h-0 flex-1 items-center justify-center rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface-raised)] p-5">
            {loading && commitsCount === 0 ? (
              <span className="type-compact text-[var(--text-tertiary)]">
                {t('workspace.history.loading')}
              </span>
            ) : commitsCount === 0 ? (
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
        ) : comparePair && onCompareCommits ? (
          <div className="flex min-h-0 flex-1 flex-col gap-3 rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface-raised)] p-4">
            <div className="space-y-1">
              <div className="type-meta font-mono uppercase tracking-[0.14em] text-[var(--text-quaternary)]">
                {t('workspace.history.compareEyebrow')}
              </div>
              <h3 className="type-compact-medium text-[var(--text-primary)]">
                {t('workspace.history.compareTitle')}
              </h3>
              <p className="type-meta text-[var(--text-tertiary)]">
                {t('workspace.history.compareHint')}
              </p>
            </div>

            <div className="space-y-2">
              <div className="rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--surface)] p-2.5">
                <div className="type-meta font-mono text-[var(--text-quaternary)]">
                  {t('workspace.history.compareBaseLabel')}
                </div>
                <div className="mt-1 flex items-center gap-2">
                  <span className="type-meta-mono shrink-0 rounded-[var(--radius-xs)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] px-1.5 py-0.5 text-[var(--text-secondary)]">
                    {comparePair.base.shortHash}
                  </span>
                  <span className="type-compact truncate text-[var(--text-primary)]">
                    {comparePair.base.subject}
                  </span>
                </div>
              </div>

              <div className="rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--surface)] p-2.5">
                <div className="type-meta font-mono text-[var(--text-quaternary)]">
                  {t('workspace.history.compareHeadLabel')}
                </div>
                <div className="mt-1 flex items-center gap-2">
                  <span className="type-meta-mono shrink-0 rounded-[var(--radius-xs)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] px-1.5 py-0.5 text-[var(--text-secondary)]">
                    {comparePair.head.shortHash}
                  </span>
                  <span className="type-compact truncate text-[var(--text-primary)]">
                    {comparePair.head.subject}
                  </span>
                </div>
              </div>
            </div>

            <div className="mt-auto flex flex-col gap-2 pt-2">
              <Button
                variant="primary"
                size="sm"
                leftIcon={<GitCompareArrows className="h-3.5 w-3.5" strokeWidth={1.65} />}
                onClick={() => onCompareCommits(comparePair.base, comparePair.head)}
                className="w-full justify-center"
              >
                {t('workspace.history.compareOpenReview')}
              </Button>
              {onRequestInteractiveRebase &&
                (() => {
                  const canSquashRange =
                    !mutating &&
                    !isDetached &&
                    !hasInProgressOp &&
                    Boolean(
                      headAncestors?.has(comparePair.base.hash) &&
                        headAncestors?.has(comparePair.head.hash),
                    )
                  return (
                    <Tooltip
                      content={
                        canSquashRange
                          ? t('workspace.history.squashCompareTooltip')
                          : t('workspace.history.squashCompareDisabledHint')
                      }
                      side="top"
                    >
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={!canSquashRange}
                        leftIcon={<Layers className="h-3.5 w-3.5" strokeWidth={1.65} />}
                        onClick={() =>
                          onRequestInteractiveRebase({
                            startCommitHash: comparePair.base.hash,
                            startShortHash: comparePair.base.shortHash,
                            squashHeadHash: comparePair.head.hash,
                          })
                        }
                        className="w-full justify-center"
                      >
                        {t('workspace.history.squashCompareCommits')}
                      </Button>
                    </Tooltip>
                  )
                })()}
              <Button
                variant="secondary"
                size="sm"
                leftIcon={<X className="h-3.5 w-3.5" strokeWidth={1.65} />}
                onClick={onClearCompare}
                className="w-full justify-center"
              >
                {t('workspace.history.compareClear')}
              </Button>
            </div>
          </div>
        ) : (
          <>
            {/* 顶部提交信息卡 */}
            <div className="shrink-0 rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface-raised)] p-4">
              {(selectedCommit.refs.length > 0 || selectedCommit.parents.length > 1) && (
                <div className="mb-2.5 flex flex-wrap items-center gap-1.5">
                  {renderCommitRefPills({
                    refs: sortCommitRefsForDisplay(selectedCommit.refs),
                    commit: selectedCommit,
                    branches,
                    tagByName,
                    keyPrefix: 'insp-',
                    onOpenBranchMenu,
                    onOpenTagMenu,
                  })}

                  {selectedCommit.parents.length > 1 && (
                    <span className="type-badge inline-flex h-5 items-center rounded-[var(--radius-pill)] border border-[var(--border)] bg-[var(--surface)] px-2 text-[var(--text-secondary)]">
                      {t('workspace.history.mergeCommit')}
                    </span>
                  )}
                </div>
              )}

              <h2 className="type-panel-title text-[var(--text-primary)] [overflow-wrap:anywhere]">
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
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3.5 py-2.5">
                <span className="type-compact-medium text-[var(--text-primary)]">
                  {t('review.filesSummary', { count: commitFiles.length })}
                </span>

                {totalDelta > 0 && (
                  <div className="flex items-center gap-2">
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
                  </div>
                )}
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
                          onContextMenu={
                            onOpenCommitFileMenu && selectedCommit
                              ? (event) => {
                                  event.preventDefault()
                                  event.stopPropagation()
                                  const triggerBtn =
                                    event.currentTarget.querySelector<HTMLElement>(
                                      '[data-commit-file-btn="true"]',
                                    ) ?? event.currentTarget
                                  onOpenCommitFileMenu(
                                    selectedCommit,
                                    file,
                                    vItem.index,
                                    event.clientX,
                                    event.clientY,
                                    triggerBtn,
                                  )
                                }
                              : undefined
                          }
                          style={{
                            position: 'absolute',
                            top: 0,
                            left: 0,
                            width: '100%',
                            transform: `translateY(${vItem.start}px)`,
                          }}
                        >
                          <div className="group flex min-h-8 w-full items-center gap-1 rounded-[var(--radius-sm)] pr-1.5 transition-[background-color] duration-150 hover:bg-[var(--surface-hover)]">
                            <button
                              type="button"
                              data-commit-file-btn="true"
                              title={fullPath}
                              onClick={() => onOpenReview('single', vItem.index)}
                              onKeyDown={
                                onOpenCommitFileMenu && selectedCommit
                                  ? (event) => {
                                      if (event.shiftKey && event.key === 'F10') {
                                        event.preventDefault()
                                        const rect = event.currentTarget.getBoundingClientRect()
                                        onOpenCommitFileMenu(
                                          selectedCommit,
                                          file,
                                          vItem.index,
                                          rect.right - 24,
                                          rect.bottom + 2,
                                          event.currentTarget,
                                        )
                                      }
                                    }
                                  : undefined
                              }
                              aria-haspopup={onOpenCommitFileMenu ? 'menu' : undefined}
                              className="focus-ring flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1 text-left cursor-pointer"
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

                              {fileIsImage ? (
                                <span className="type-badge shrink-0 font-mono text-[var(--text-tertiary)] group-hover:hidden">
                                  {imageFormatLabel(file.path)}
                                </span>
                              ) : fileIsBinary ? (
                                <span className="type-badge shrink-0 font-mono text-[var(--text-tertiary)] group-hover:hidden">
                                  BIN
                                </span>
                              ) : (
                                hasFileStats && (
                                  <span className="type-meta-mono flex shrink-0 items-center gap-1 tabular-nums group-hover:hidden">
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

                            {onOpenFileHistory && (
                              <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex group-focus-within:flex">
                                <Tooltip content={t('workspace.history.fileActionHistory')} side="top">
                                  <button
                                    type="button"
                                    aria-label={t('workspace.history.fileActionHistory')}
                                    onClick={(event) => {
                                      event.stopPropagation()
                                      onOpenFileHistory(file.path, 'history')
                                    }}
                                    className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface)] hover:text-[var(--text-primary)] cursor-pointer"
                                  >
                                    <History className="h-3.5 w-3.5" strokeWidth={1.65} />
                                  </button>
                                </Tooltip>
                                <Tooltip content={t('workspace.history.fileActionBlame')} side="top">
                                  <button
                                    type="button"
                                    aria-label={t('workspace.history.fileActionBlame')}
                                    onClick={(event) => {
                                      event.stopPropagation()
                                      const blameRev =
                                        file.status === 'D' && selectedCommit
                                          ? `${selectedCommit.hash}^`
                                          : null
                                      onOpenFileHistory(file.path, 'blame', blameRev)
                                    }}
                                    className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface)] hover:text-[var(--text-primary)] cursor-pointer"
                                  >
                                    <UserCheck className="h-3.5 w-3.5" strokeWidth={1.65} />
                                  </button>
                                </Tooltip>
                              </div>
                            )}
                          </div>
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
      </div>
    </aside>
  )
}

interface HistorySearchPopoversProps {
  modeMenuOpen: boolean
  modePanelRef: RefObject<HTMLUListElement>
  modePopoverPos: ReturnType<typeof useFloatingPopover>
  modeActiveIndex: number
  setModeActiveIndex: (index: number) => void
  onSelectMode: (mode: LogSearchMode) => void
  modeLabel: (mode: LogSearchMode) => string
  filterPopoverOpen: boolean
  filterPanelRef: RefObject<HTMLDivElement>
  filterPopoverPos: ReturnType<typeof useFloatingPopover>
  activeFilters: HistorySearchFilters
  advancedFilterCount: number
  searchQuery: string
  commitFiltersImmediately: (next: HistorySearchFilters) => void
}

function HistorySearchPopovers({
  modeMenuOpen,
  modePanelRef,
  modePopoverPos,
  modeActiveIndex,
  setModeActiveIndex,
  onSelectMode,
  modeLabel,
  filterPopoverOpen,
  filterPanelRef,
  filterPopoverPos,
  activeFilters,
  advancedFilterCount,
  searchQuery,
  commitFiltersImmediately,
}: HistorySearchPopoversProps) {
  const { t } = useI18n()
  const reducedMotion = useReducedMotion()
  if (typeof document === 'undefined') return null

  return (
    <>
      {/* 检索维度下拉浮层（Portaled，MW-I3 / MW-T4） */}
      {createPortal(
        <AnimatePresence>
          {modeMenuOpen && (
            <motion.ul
              ref={modePanelRef}
              role="listbox"
              aria-label={t('workspace.history.searchModeAria')}
              initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.98 }}
              animate={reducedMotion ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
              exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.98 }}
              transition={
                reducedMotion ? motionTransitions.reduced : motionTransitions.springSnappy
              }
              style={{
                top: modePopoverPos?.top ?? 0,
                left: modePopoverPos?.left ?? 0,
                width: 168,
                transformOrigin: modePopoverPos?.transformOrigin ?? '0% 0%',
                visibility: modePopoverPos ? 'visible' : 'hidden',
              }}
              className="fixed z-[65] rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] p-1 shadow-[var(--shadow-elevated)] outline-none"
            >
              {HISTORY_SEARCH_MODES.map((modeOpt, idx) => {
                const selected = activeFilters.mode === modeOpt
                return (
                  <li
                    key={modeOpt}
                    role="option"
                    aria-selected={selected}
                    onMouseEnter={() => setModeActiveIndex(idx)}
                    onClick={() => onSelectMode(modeOpt)}
                    className={cn(
                      'flex h-8 cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2.5 type-compact transition-[background-color,color] duration-150',
                      selected ? 'font-medium text-[var(--text-primary)]' : 'text-[var(--text-secondary)]',
                      modeActiveIndex === idx && 'bg-[var(--surface-hover)] text-[var(--text-primary)]',
                    )}
                  >
                    <span className="truncate">{modeLabel(modeOpt)}</span>
                    {selected && (
                      <Check className="h-3.5 w-3.5 shrink-0 text-[var(--text-primary)]" strokeWidth={1.75} />
                    )}
                  </li>
                )
              })}
            </motion.ul>
          )}
        </AnimatePresence>,
        document.body,
      )}

      {/* 高级筛选 Popover（16px 浮层：时间范围 + 隐藏合并提交） */}
      {createPortal(
        <AnimatePresence>
          {filterPopoverOpen && (
            <motion.div
              ref={filterPanelRef}
              role="dialog"
              aria-label={t('workspace.history.filterPopoverTitle')}
              initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.98 }}
              animate={reducedMotion ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
              exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.98 }}
              transition={
                reducedMotion ? motionTransitions.reduced : motionTransitions.springSnappy
              }
              style={{
                top: filterPopoverPos?.top ?? 0,
                left: filterPopoverPos?.left ?? 0,
                width: 268,
                transformOrigin: filterPopoverPos?.transformOrigin ?? '0% 0%',
                visibility: filterPopoverPos ? 'visible' : 'hidden',
              }}
              className="fixed z-[65] space-y-3 rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)] p-3.5 shadow-[var(--shadow-elevated)] outline-none"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="type-compact-medium text-[var(--text-primary)]">
                  {t('workspace.history.filterPopoverTitle')}
                </span>
                {advancedFilterCount > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      commitFiltersImmediately({
                        ...activeFilters,
                        query: searchQuery,
                        timeRange: 'all',
                        hideMerges: false,
                      })
                    }
                    className="type-meta focus-ring rounded-[var(--radius-xs)] px-1.5 py-0.5 text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    {t('workspace.history.filterReset')}
                  </button>
                )}
              </div>

              <div className="space-y-1.5">
                <div className="type-meta text-[var(--text-tertiary)]">
                  {t('workspace.history.filterTimeRange')}
                </div>
                <div
                  role="group"
                  aria-label={t('workspace.history.filterTimeRange')}
                  className="grid grid-cols-3 gap-1"
                >
                  {HISTORY_TIME_RANGES.map((range: HistoryTimeRange) => {
                    const active = activeFilters.timeRange === range
                    const label =
                      range === '7d'
                        ? t('workspace.history.filterTime.7d')
                        : range === '30d'
                          ? t('workspace.history.filterTime.30d')
                          : t('workspace.history.filterTime.all')
                    return (
                      <button
                        key={range}
                        type="button"
                        aria-pressed={active}
                        onClick={() =>
                          commitFiltersImmediately({
                            ...activeFilters,
                            query: searchQuery,
                            timeRange: range,
                          })
                        }
                        className={cn(
                          'type-meta focus-ring h-7 rounded-[var(--radius-xs)] border cursor-pointer transition-[color,background-color,border-color] duration-150',
                          active
                            ? 'border-transparent bg-[var(--accent)] font-medium text-[var(--on-accent)]'
                            : 'border-[var(--border)] bg-[var(--surface-raised)] text-[var(--text-secondary)] hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]',
                        )}
                      >
                        {label}
                      </button>
                    )
                  })}
                </div>
              </div>

              <div className="flex items-center justify-between gap-3 border-t border-[var(--border-subtle)] pt-2.5">
                <span className="type-compact text-[var(--text-primary)]">
                  {t('workspace.history.filterHideMerges')}
                </span>
                <Switch
                  checked={activeFilters.hideMerges}
                  aria-label={t('workspace.history.filterHideMerges')}
                  onCheckedChange={(checked) =>
                    commitFiltersImmediately({
                      ...activeFilters,
                      query: searchQuery,
                      hideMerges: checked,
                    })
                  }
                />
              </div>
            </motion.div>
          )}
        </AnimatePresence>,
        document.body,
      )}
    </>
  )
}
