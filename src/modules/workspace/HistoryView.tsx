import { useEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  GitCommitHorizontal,
  MoreHorizontal,
  RefreshCw,
  Search,
  X,
} from 'lucide-react'
import { Button, CapsuleBadge, EmptyState, Tooltip, hasOpenDialog } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import type {
  BranchInfo,
  CommitFileChange,
  CommitRef,
  CommitSummary,
} from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { computeCommitAncestors, resolveHeadCommitHash } from './branch-helpers'
import type { CreateBranchDialogRequest, MergeRequestTarget } from './BranchDialogs'
import {
  computeCommitGraph,
  formatRelativeTime,
  laneColorVar,
  refPillClasses,
  type GraphEdge,
  type GraphRow,
} from './commit-graph'
import { CommitReviewPane } from './CommitReviewPane'
import type { DiffViewMode } from './DiffViewerPane'
import { SegmentedControl } from './ImagePreviewParts'

export interface HistoryScrollRequest {
  commitHash: string
  seq: number
}

export interface HistoryViewProps {
  repoPath: string
  branches: readonly BranchInfo[]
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
  diffMode: DiffViewMode
  onHistoryScopeChange: (currentOnly: boolean) => void
  onRefresh: () => void
  onLoadMore: () => void
  onSelectCommit: (commit: CommitSummary) => void
  onDiffModeChange: (mode: DiffViewMode) => void
  onRequestMergeCommit: (target: MergeRequestTarget) => void
  onRequestCreateBranchFromCommit: (req: CreateBranchDialogRequest) => void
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
  onCopyHash: (hash: string) => void
  onCopyPath: (path: string) => void
  onRevealPath: (path: string) => void
}

const COMMIT_ROW_HEIGHT = 54
const LANE_SPACING = 14
const LANE_PADDING_X = 11
const SINGLE_LANE_PADDING_X = 14
const MAX_VISIBLE_LANES = 8

const REF_PRIORITY: Record<CommitRef['kind'], number> = {
  head: 0,
  local: 1,
  tag: 2,
  remote: 3,
}

function pickPrimaryRef(refs: readonly CommitRef[]): CommitRef | null {
  if (refs.length === 0) return null
  let best = refs[0]
  for (let i = 1; i < refs.length; i += 1) {
    if ((REF_PRIORITY[refs[i].kind] ?? 9) < (REF_PRIORITY[best.kind] ?? 9)) {
      best = refs[i]
    }
  }
  return best
}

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
  selected,
}: {
  row: GraphRow
  svgWidth: number
  paddingX: number
  selected: boolean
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
          strokeWidth={1.5}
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
      ) : selected ? (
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
          r={3.5}
          fill="var(--bg)"
          stroke={nodeColor}
          strokeWidth={1.5}
        />
      )}
    </svg>
  )
}

/**
 * 历史与分支图视图（⌘2）：
 * - 中栏：虚拟化提交历史 + 1.5px SVG 泳道 Commit Graph（分页加载 100 条/页）
 * - 右栏：文档流审阅画布 CommitReviewPane（提交说明 + 吸顶文件头 + 懒加载连续 Diff + 迷你大纲）
 */
export function HistoryView({
  repoPath,
  branches,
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
  diffMode,
  onHistoryScopeChange,
  onRefresh,
  onLoadMore,
  onSelectCommit,
  onDiffModeChange,
  onRequestMergeCommit,
  onRequestCreateBranchFromCommit,
  onOpenCommitMenu,
  onOpenBranchMenu,
  onCopyHash,
  onCopyPath,
  onRevealPath,
}: HistoryViewProps) {
  const { locale, t } = useI18n()
  const scrollRef = useRef<HTMLDivElement>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const handledScrollSeqRef = useRef<number>(0)
  const pendingScrollRafRef = useRef<number | null>(null)
  const didInitialScrollRef = useRef(false)

  const trimmedQuery = searchQuery.trim().toLowerCase()
  const isFiltered = trimmedQuery.length > 0

  const headHash = useMemo(
    () => resolveHeadCommitHash(commits, currentBranch, isDetached),
    [commits, currentBranch, isDetached],
  )
  const headAncestors = useMemo(
    () => computeCommitAncestors(commits, headHash),
    [commits, headHash],
  )

  const findBranchForRef = (refItem: CommitRef): BranchInfo | null => {
    if (refItem.kind === 'tag') return null
    if (refItem.kind === 'head' && refItem.name === 'HEAD') return null
    if (refItem.kind === 'remote') {
      return branches.find((b) => b.isRemote && b.name === refItem.name) ?? null
    }
    return branches.find((b) => !b.isRemote && b.name === refItem.name) ?? null
  }

  const selectedIsAncestor = selectedCommit ? headAncestors.has(selectedCommit.hash) : true

  const visibleCommits = useMemo(() => {
    if (!isFiltered) return commits
    return commits.filter(
      (c) =>
        c.subject.toLowerCase().includes(trimmedQuery) ||
        c.shortHash.toLowerCase().includes(trimmedQuery) ||
        c.hash.toLowerCase().startsWith(trimmedQuery) ||
        c.authorName.toLowerCase().includes(trimmedQuery) ||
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
  const itemCount = visibleCommits.length + (showLoadMoreRow ? 1 : 0)

  const virtualizer = useVirtualizer({
    count: itemCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) =>
      index < visibleCommits.length ? COMMIT_ROW_HEIGHT : 44,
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
      lastVirtualIndex >= visibleCommits.length - 6
    ) {
      onLoadMore()
    }
  }, [
    showLoadMoreRow,
    loading,
    loadingMore,
    lastVirtualIndex,
    visibleCommits.length,
    onLoadMore,
  ])

  useEffect(() => {
    didInitialScrollRef.current = false
    return () => {
      if (pendingScrollRafRef.current !== null) {
        window.cancelAnimationFrame(pendingScrollRafRef.current)
        pendingScrollRafRef.current = null
      }
    }
  }, [repoPath])

  useEffect(() => {
    if (didInitialScrollRef.current || visibleCommits.length === 0) return
    didInitialScrollRef.current = true
    if (!scrollRequest && selectedCommit) {
      const idx = visibleCommits.findIndex((c) => c.hash === selectedCommit.hash)
      if (idx > 0) {
        virtualizer.scrollToIndex(idx, { align: 'center' })
      }
    }
  }, [repoPath, scrollRequest, selectedCommit, virtualizer, visibleCommits])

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

    const targetIdx = visibleCommits.findIndex((c) => c.hash === scrollRequest.commitHash)
    if (targetIdx < 0) {
      if (isFiltered) {
        setSearchQuery('')
      }
      return
    }

    handledScrollSeqRef.current = scrollRequest.seq
    virtualizer.scrollToIndex(targetIdx, { align: 'center' })
    if (pendingScrollRafRef.current !== null) {
      window.cancelAnimationFrame(pendingScrollRafRef.current)
    }
    const rafId = window.requestAnimationFrame(() => {
      pendingScrollRafRef.current = null
      virtualizer.scrollToIndex(targetIdx, { align: 'center' })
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
    virtualizer,
    visibleCommits,
  ])

  // J / K 在提交列表内切换下一条 / 上一条提交
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      if (hasOpenDialog() || isEditableTarget(event.target)) return
      const key = event.key.toLowerCase()
      if (key !== 'j' && key !== 'k') return
      if (visibleCommits.length === 0) return

      event.preventDefault()
      const currentIdx = selectedCommit
        ? visibleCommits.findIndex((c) => c.hash === selectedCommit.hash)
        : -1
      const nextIdx =
        key === 'j'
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
      virtualizer.scrollToIndex(nextIdx, { align: 'auto' })
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onSelectCommit, selectedCommit, virtualizer, visibleCommits])

  return (
    <div className="flex min-h-0 flex-1 flex-col md:flex-row">
      {/* 中栏：提交历史 + 1.5px 泳道分支图 */}
      <section className="flex h-[240px] w-full shrink-0 flex-col border-b border-[var(--border-subtle)] bg-[var(--bg)] md:h-auto md:w-[300px] md:border-b-0 md:border-r xl:w-[320px]">
        <div className="flex h-[52px] shrink-0 items-center justify-between gap-1.5 border-b border-[var(--border-subtle)] px-3.5 xl:px-4">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="type-compact-medium truncate text-[var(--text-primary)]">
              {t('workspace.history.title')}
            </span>
            <CapsuleBadge variant="subtle" mono className="px-1.5">
              {commits.length}
              {hasMore ? '+' : ''}
            </CapsuleBadge>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <SegmentedControl
              size="sm"
              ariaLabel={t('workspace.history.scopeAria')}
              value={historyCurrentOnly ? 'current' : 'all'}
              onChange={(next) => onHistoryScopeChange(next === 'current')}
              options={[
                { value: 'all', label: t('workspace.history.scopeAll') },
                { value: 'current', label: t('workspace.history.scopeCurrent') },
              ]}
            />

            <Tooltip content={t('workspace.history.refreshTooltip')} side="bottom">
              <Button
                variant="ghost"
                size="icon-sm"
                className="h-7 w-7"
                isLoading={loading}
                aria-label={t('workspace.history.refreshTooltip')}
                onClick={onRefresh}
              >
                <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.65} />
              </Button>
            </Tooltip>
          </div>
        </div>

        {/* 过滤栏 */}
        <div className="shrink-0 px-3.5 pb-3 pt-3 xl:px-4">
          <div className="flex h-9 items-center gap-2 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 focus-within:border-[var(--border-hover)]">
            <Search
              aria-hidden="true"
              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
              strokeWidth={1.65}
            />
            <input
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
                onClick={() => setSearchQuery('')}
                aria-label={t('settings.search.clear')}
                className="focus-ring inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <X className="h-3 w-3" strokeWidth={1.75} />
              </button>
            )}
          </div>
        </div>

        {/* 虚拟滚动列表 */}
        <div
          ref={scrollRef}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-2"
        >
          {loading && commits.length === 0 ? (
            <div className="flex h-full items-center justify-center p-4">
              <span className="type-compact text-[var(--text-tertiary)]">
                {t('workspace.history.loading')}
              </span>
            </div>
          ) : commits.length === 0 ? (
            <div className="flex h-full items-center justify-center px-6 text-center">
              <span className="type-compact text-[var(--text-tertiary)]">
                {t('workspace.history.emptyTitle')}
              </span>
            </div>
          ) : visibleCommits.length === 0 ? (
            <div className="flex h-full items-center justify-center p-4 text-center">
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
                if (vItem.index >= visibleCommits.length) {
                  return (
                    <div
                      key="load-more-row"
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        height: `${vItem.size}px`,
                        transform: `translateY(${vItem.start}px)`,
                      }}
                      className="flex items-center justify-center px-2"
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

                const commit = visibleCommits[vItem.index]
                const isSelected = selectedCommit?.hash === commit.hash
                const graphRow = graphLayout?.rows[vItem.index] ?? null
                const primaryRef = pickPrimaryRef(commit.refs)
                const matchedBranch = primaryRef ? findBranchForRef(primaryRef) : null

                return (
                  <div
                    key={commit.hash}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      height: `${vItem.size}px`,
                      transform: `translateY(${vItem.start}px)`,
                    }}
                    className="group relative flex items-center"
                  >
                    <button
                      type="button"
                      onClick={() => onSelectCommit(commit)}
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
                        'focus-ring flex h-full w-full items-center gap-1.5 rounded-[var(--radius-sm)] pr-3 text-left cursor-pointer',
                        'transition-[color,background-color] duration-150',
                        graphRow ? 'pl-1' : 'pl-2.5',
                        isSelected
                          ? 'bg-[var(--selected-strong)] text-[var(--text-primary)]'
                          : 'bg-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                      )}
                    >
                      {graphRow ? (
                        <CommitGraphCell
                          row={graphRow}
                          svgWidth={graphWidth}
                          paddingX={graphPaddingX}
                          selected={isSelected}
                        />
                      ) : (
                        <GitCommitHorizontal
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                      )}

                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex items-center gap-1.5">
                          <span
                            className={cn(
                              'min-w-0 flex-1 truncate',
                              isSelected
                                ? 'type-compact-medium text-[var(--text-primary)]'
                                : 'type-compact text-[var(--text-secondary)] group-hover:text-[var(--text-primary)]',
                            )}
                          >
                            {commit.subject}
                          </span>
                          {primaryRef && (
                            <span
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
                                  : undefined
                              }
                              className={cn(
                                'type-badge shrink-0 max-w-[84px] truncate rounded-[var(--radius-xs)] border px-1.5 py-0 font-mono',
                                matchedBranch && 'cursor-context-menu hover:border-[var(--border-hover)]',
                                refPillClasses(primaryRef.kind),
                              )}
                            >
                              {primaryRef.name}
                            </span>
                          )}
                          {commit.refs.length > 1 && (
                            <span
                              title={commit.refs.map((r) => r.name).join(', ')}
                              className="type-badge shrink-0 rounded-[var(--radius-xs)] border border-[var(--border)] bg-[var(--surface-raised)] px-1 py-0 font-mono text-[var(--text-tertiary)]"
                            >
                              +{commit.refs.length - 1}
                            </span>
                          )}
                        </div>

                        <div className="flex items-center justify-between gap-2">
                          <span className="type-meta-mono flex min-w-0 items-center gap-1.5 text-[var(--text-tertiary)]">
                            <span className="shrink-0">{commit.shortHash}</span>
                            <span aria-hidden="true">·</span>
                            <span className="truncate">{commit.authorName}</span>
                          </span>
                          <span className="type-meta shrink-0 tabular-nums text-[var(--text-quaternary)]">
                            {formatRelativeTime(commit.authoredAt, locale)}
                          </span>
                        </div>
                      </div>
                    </button>

                    <Tooltip
                      content={t('history.menu.ariaLabel', { hash: commit.shortHash })}
                      side="right"
                    >
                      <button
                        type="button"
                        aria-haspopup="menu"
                        aria-label={t('history.menu.ariaLabel', { hash: commit.shortHash })}
                        onClick={(event) => {
                          event.stopPropagation()
                          onSelectCommit(commit)
                          const rect = event.currentTarget.getBoundingClientRect()
                          onOpenCommitMenu(
                            commit,
                            rect.right + 4,
                            rect.bottom + 4,
                            event.currentTarget,
                          )
                        }}
                        className="focus-ring pointer-events-none absolute right-1.5 inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] border border-[var(--border)] bg-[var(--surface)] text-[var(--text-tertiary)] opacity-0 shadow-[var(--shadow-subtle)] transition-[opacity,color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] group-hover:pointer-events-auto group-hover:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 cursor-pointer"
                      >
                        <MoreHorizontal className="h-3.5 w-3.5" strokeWidth={1.7} />
                      </button>
                    </Tooltip>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </section>

      {/* 右栏：文档流审阅画布 */}
      {!selectedCommit ? (
        <div className="flex min-h-0 flex-1 flex-col bg-[var(--bg)] p-4 sm:p-5">
          <div className="flex flex-1 items-center justify-center rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface-raised)] p-6">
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
                className="max-w-[440px]"
              />
            ) : (
              <EmptyState
                variant="embedded"
                eyebrow="COMMIT INSPECTOR"
                title={t('workspace.history.selectTitle')}
                description={t('workspace.history.selectDesc')}
                className="max-w-[440px]"
              />
            )}
          </div>
        </div>
      ) : (
        <CommitReviewPane
          repoPath={repoPath}
          commit={selectedCommit}
          commitFiles={commitFiles}
          loadingCommitFiles={loadingCommitFiles}
          branches={branches}
          currentBranch={currentBranch}
          isDetached={isDetached}
          selectedIsAncestor={selectedIsAncestor}
          mutating={mutating}
          diffMode={diffMode}
          onDiffModeChange={onDiffModeChange}
          onRequestMergeCommit={onRequestMergeCommit}
          onRequestCreateBranchFromCommit={onRequestCreateBranchFromCommit}
          onOpenCommitMenu={onOpenCommitMenu}
          onOpenBranchMenu={onOpenBranchMenu}
          onCopyHash={onCopyHash}
          onCopyPath={onCopyPath}
          onRevealPath={onRevealPath}
        />
      )}
    </div>
  )
}
