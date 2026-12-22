import { useEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  Copy,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  MoreHorizontal,
  RefreshCw,
  Search,
  X,
} from 'lucide-react'
import { Button, CapsuleBadge, EmptyState, Tooltip } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import type {
  BranchInfo,
  CommitFileChange,
  CommitRef,
  CommitSummary,
  FileDiff,
} from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { computeCommitAncestors, resolveHeadCommitHash } from './branch-helpers'
import type { CreateBranchDialogRequest, MergeRequestTarget } from './BranchDialogs'
import {
  computeCommitGraph,
  formatRelativeTime,
  laneColorVar,
  type GraphEdge,
  type GraphRow,
} from './commit-graph'
import { formatFileDir } from './diff-helpers'
import {
  DiffViewerPane,
  type DiffFileDescriptor,
  type DiffViewMode,
} from './DiffViewerPane'
import { isImagePath, resolveCommitImageSources, stepIndex } from './image-helpers'
import type { ImageNav } from './ImageCompareCanvas'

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
  commitFiles: readonly CommitFileChange[]
  loadingCommitFiles: boolean
  selectedFile: CommitFileChange | null
  activeDiff: FileDiff | null
  loadingDiff: boolean
  diffMode: DiffViewMode
  onHistoryScopeChange: (currentOnly: boolean) => void
  onRefresh: () => void
  onLoadMore: () => void
  onSelectCommit: (commit: CommitSummary) => void
  onSelectFile: (file: CommitFileChange) => void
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
const MAX_VISIBLE_LANES = 8

const STATUS_BADGE_CLASSES: Record<string, string> = {
  M: 'text-[var(--warning)]',
  A: 'text-[var(--success)]',
  D: 'text-[var(--danger)]',
  R: 'text-[var(--info)]',
  C: 'text-[var(--info)]',
  U: 'text-[var(--danger)]',
}

function laneCenterX(col: number): number {
  return LANE_PADDING_X + col * LANE_SPACING
}

function buildEdgePath(edge: GraphEdge, rowHeight: number): string {
  const midY = rowHeight / 2
  const x1 = laneCenterX(edge.fromCol)
  const x2 = laneCenterX(edge.toCol)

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
}: {
  row: GraphRow
  svgWidth: number
}) {
  const midY = COMMIT_ROW_HEIGHT / 2
  const nodeColor = laneColorVar(row.colorIndex)
  const nodeX = laneCenterX(row.lane)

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
          d={buildEdgePath(edge, COMMIT_ROW_HEIGHT)}
          stroke={laneColorVar(edge.colorIndex)}
          strokeWidth={1.5}
          strokeLinecap="round"
          fill="none"
        />
      ))}
      {row.isMerge ? (
        <circle
          cx={nodeX}
          cy={midY}
          r={4}
          fill="var(--bg)"
          stroke={nodeColor}
          strokeWidth={1.75}
        />
      ) : (
        <circle
          cx={nodeX}
          cy={midY}
          r={3.5}
          fill={nodeColor}
          stroke="var(--bg)"
          strokeWidth={1.5}
        />
      )}
    </svg>
  )
}

function refPillClasses(kind: CommitRef['kind']): string {
  switch (kind) {
    case 'head':
      return 'border-[var(--info-border)] bg-[var(--info-soft)] text-[var(--info)]'
    case 'local':
      return 'border-[var(--border-hover)] bg-[var(--surface)] text-[var(--text-primary)]'
    case 'tag':
      return 'border-[var(--warning-border)] bg-[var(--warning-soft)] text-[var(--warning)]'
    default:
      return 'border-[var(--border)] bg-[var(--surface-raised)] text-[var(--text-tertiary)]'
  }
}

function formatCommitDate(unixSeconds: number, locale: 'zh-CN' | 'en'): string {
  if (!unixSeconds || unixSeconds <= 0) return ''
  return new Intl.DateTimeFormat(locale === 'zh-CN' ? 'zh-CN' : 'en-US', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(unixSeconds * 1000))
}

/**
 * 历史与分支图视图（⌘2）：
 * - 中栏：虚拟化提交历史 + 1.5px SVG 泳道 Commit Graph（分页加载 100 条/页）
 * - 右栏：提交详情头 + 变更文件清单 + 只读 DiffViewerPane 复用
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
  commitFiles,
  loadingCommitFiles,
  selectedFile,
  activeDiff,
  loadingDiff,
  diffMode,
  onHistoryScopeChange,
  onRefresh,
  onLoadMore,
  onSelectCommit,
  onSelectFile,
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

  const targetBranchLabel = isDetached ? 'HEAD' : currentBranch || 'HEAD'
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

  const graphWidth = useMemo(() => {
    const lanes = Math.min(Math.max(graphLayout?.maxLanes ?? 1, 1), MAX_VISIBLE_LANES)
    return LANE_PADDING_X * 2 + (lanes - 1) * LANE_SPACING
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

  const diffSelectedFile = useMemo<DiffFileDescriptor | null>(() => {
    if (!selectedFile) return null
    return {
      path: selectedFile.path,
      origPath: selectedFile.origPath,
      status: selectedFile.status,
      staged: false,
    }
  }, [selectedFile])

  const imageFiles = useMemo(
    () => commitFiles.filter((file) => isImagePath(file.path)),
    [commitFiles],
  )
  const imageSources = useMemo(
    () =>
      selectedFile && selectedCommit
        ? resolveCommitImageSources(selectedFile, selectedCommit.hash)
        : null,
    [selectedCommit, selectedFile],
  )
  const imageIndex = selectedFile
    ? imageFiles.findIndex((file) => file.path === selectedFile.path)
    : -1
  const imageNav: ImageNav | null =
    imageSources && imageIndex >= 0
      ? {
          index: imageIndex,
          total: imageFiles.length,
          onStep: (delta) => {
            const next = imageFiles[stepIndex(imageIndex, delta, imageFiles.length)]
            if (next) onSelectFile(next)
          },
        }
      : null

  return (
    <div className="flex min-h-0 flex-1 flex-col md:flex-row">
      {/* 中栏：提交历史 + 1.5px 泳道分支图 */}
      <section className="flex w-full shrink-0 flex-col border-b border-[var(--border-subtle)] bg-[var(--bg)] md:w-[340px] md:border-b-0 md:border-r xl:w-[380px]">
        <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4">
          <div className="flex min-w-0 items-center gap-2">
            <span className="type-compact-medium truncate text-[var(--text-primary)]">
              {t('workspace.history.title')}
            </span>
            <CapsuleBadge variant="subtle" mono>
              {commits.length}
              {hasMore ? '+' : ''}
            </CapsuleBadge>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <div className="inline-flex rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-raised)] p-0.5">
              <button
                type="button"
                onClick={() => onHistoryScopeChange(false)}
                className={cn(
                  'type-meta focus-ring rounded-[var(--radius-xs)] px-2 py-0.5 font-medium transition-[background-color,color] duration-150 cursor-pointer',
                  !historyCurrentOnly
                    ? 'bg-[var(--surface)] text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                    : 'text-[var(--text-tertiary)] hover:text-[var(--text-primary)]',
                )}
              >
                {t('workspace.history.scopeAll')}
              </button>
              <button
                type="button"
                onClick={() => onHistoryScopeChange(true)}
                className={cn(
                  'type-meta focus-ring rounded-[var(--radius-xs)] px-2 py-0.5 font-medium transition-[background-color,color] duration-150 cursor-pointer',
                  historyCurrentOnly
                    ? 'bg-[var(--surface)] text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                    : 'text-[var(--text-tertiary)] hover:text-[var(--text-primary)]',
                )}
              >
                {t('workspace.history.scopeCurrent')}
              </button>
            </div>

            <Tooltip content={t('workspace.history.refreshTooltip')} side="bottom">
              <Button
                variant="ghost"
                size="icon-sm"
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
        <div className="shrink-0 border-b border-[var(--border-subtle)] px-3 py-2">
          <div className="flex h-8 items-center gap-2 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-raised)] px-2.5 focus-within:border-[var(--border-hover)]">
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
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 py-1.5"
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
                const visibleRefs = commit.refs.slice(0, 2)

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
                        'focus-ring flex h-full w-full items-center gap-1.5 rounded-[var(--radius-sm)] border pr-8 text-left cursor-pointer',
                        'transition-[color,background-color,border-color] duration-150',
                        graphRow ? 'pl-1' : 'pl-2.5',
                        isSelected
                          ? 'border-transparent bg-[var(--selected-strong)] text-[var(--text-primary)]'
                          : 'border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                      )}
                    >
                      {graphRow ? (
                        <CommitGraphCell row={graphRow} svgWidth={graphWidth} />
                      ) : (
                        <GitCommitHorizontal
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                      )}

                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex items-center gap-1.5">
                          <span className="type-compact-medium min-w-0 flex-1 truncate text-[var(--text-primary)]">
                            {commit.subject}
                          </span>
                          {visibleRefs.map((refItem) => {
                            const matchedBranch = findBranchForRef(refItem)
                            return (
                              <span
                                key={`${refItem.kind}:${refItem.name}`}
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
                                  'type-badge shrink-0 max-w-[92px] truncate rounded-[var(--radius-xs)] border px-1.5 py-0 font-mono',
                                  matchedBranch && 'cursor-context-menu hover:border-[var(--border-hover)]',
                                  refPillClasses(refItem.kind),
                                )}
                              >
                                {refItem.name}
                              </span>
                            )
                          })}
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
                        className="focus-ring absolute right-1 inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] opacity-0 transition-[opacity,color,background-color] duration-150 hover:bg-[var(--surface-raised)] hover:text-[var(--text-primary)] group-hover:opacity-100 focus-visible:opacity-100 cursor-pointer"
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

      {/* 右栏：提交详情 + 变更文件清单 + 只读 Diff 复用 */}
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
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {/* 提交头信息 */}
          <div className="shrink-0 space-y-2 border-b border-[var(--border-subtle)] bg-[var(--bg)] px-5 py-3.5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1 space-y-1">
                <h2 className="type-panel-title text-[var(--text-primary)]">
                  {selectedCommit.subject}
                </h2>
                {selectedCommit.body && (
                  <p className="type-compact max-h-24 overflow-y-auto whitespace-pre-wrap text-[var(--text-secondary)]">
                    {selectedCommit.body}
                  </p>
                )}
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                {selectedCommit.parents.length > 1 && (
                  <CapsuleBadge variant="subtle">
                    {t('workspace.history.mergeCommit')}
                  </CapsuleBadge>
                )}

                <Tooltip
                  content={
                    selectedIsAncestor
                      ? t('workspace.history.alreadyAncestorTooltip')
                      : t('history.menu.mergeCommitInto', { target: targetBranchLabel })
                  }
                  side="bottom"
                >
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={mutating || selectedIsAncestor || isDetached}
                    leftIcon={<GitMerge className="h-3.5 w-3.5" strokeWidth={1.65} />}
                    onClick={() =>
                      onRequestMergeCommit({
                        kind: 'commit',
                        ref: selectedCommit.hash,
                        displayName: selectedCommit.shortHash,
                        shortHash: selectedCommit.shortHash,
                      })
                    }
                  >
                    {t('workspace.history.mergeAction', { target: targetBranchLabel })}
                  </Button>
                </Tooltip>

                <Button
                  variant="secondary"
                  size="sm"
                  disabled={mutating}
                  leftIcon={<GitBranch className="h-3.5 w-3.5" strokeWidth={1.65} />}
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

                <Tooltip content={t('workspace.history.copyHash')} side="bottom">
                  <button
                    type="button"
                    onClick={() => onCopyHash(selectedCommit.hash)}
                    aria-label={t('workspace.history.copyHash')}
                    className="focus-ring type-meta-mono inline-flex h-8 items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-raised)] px-2.5 text-[var(--text-secondary)] transition-[color,background-color,border-color] duration-150 hover:border-[var(--border-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <span>{selectedCommit.shortHash}</span>
                    <Copy className="h-3 w-3" strokeWidth={1.65} />
                  </button>
                </Tooltip>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="type-meta flex flex-wrap items-center gap-2 text-[var(--text-tertiary)]">
                <span className="font-medium text-[var(--text-secondary)]">
                  {selectedCommit.authorName}
                </span>
                {selectedCommit.authorEmail && (
                  <span className="font-mono text-[var(--text-quaternary)]">
                    &lt;{selectedCommit.authorEmail}&gt;
                  </span>
                )}
                <span aria-hidden="true">·</span>
                <span className="tabular-nums">
                  {formatCommitDate(selectedCommit.authoredAt, locale)}
                </span>
              </div>

              {selectedCommit.refs.length > 0 && (
                <div className="flex flex-wrap items-center gap-1">
                  {selectedCommit.refs.map((refItem) => {
                    const matchedBranch = findBranchForRef(refItem)
                    return (
                      <span
                        key={`detail-${refItem.kind}:${refItem.name}`}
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
                          'type-badge rounded-[var(--radius-xs)] border px-1.5 py-0 font-mono',
                          matchedBranch && 'cursor-context-menu hover:border-[var(--border-hover)]',
                          refPillClasses(refItem.kind),
                        )}
                      >
                        {refItem.name}
                      </span>
                    )
                  })}
                </div>
              )}
            </div>
          </div>

          {/* 当前提交变更文件清单 */}
          <div className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--surface-raised)]/40 px-4 py-2">
            <div className="mb-1.5 flex items-center justify-between gap-2 px-1">
              <span className="type-meta font-medium text-[var(--text-secondary)]">
                {t('workspace.history.filesTitle')}
              </span>
              <CapsuleBadge variant="subtle" mono>
                {commitFiles.length}
              </CapsuleBadge>
            </div>

            {loadingCommitFiles ? (
              <div className="py-3 text-center">
                <span className="type-compact text-[var(--text-tertiary)]">
                  {t('workspace.changes.loading')}
                </span>
              </div>
            ) : commitFiles.length === 0 ? (
              <div className="py-2 text-center">
                <span className="type-compact text-[var(--text-tertiary)]">
                  {t('workspace.history.noFiles')}
                </span>
              </div>
            ) : (
              <div className="max-h-[144px] space-y-0.5 overflow-y-auto overscroll-contain">
                {commitFiles.map((file) => {
                  const active = selectedFile?.path === file.path
                  const { fileName, dirPath } = formatFileDir(file.path)
                  const statusColor =
                    STATUS_BADGE_CLASSES[file.status] ?? 'text-[var(--text-tertiary)]'

                  return (
                    <button
                      key={`${file.status}:${file.path}`}
                      type="button"
                      onClick={() => onSelectFile(file)}
                      aria-current={active ? 'true' : undefined}
                      className={cn(
                        'focus-ring relative flex h-7 w-full items-center gap-2 rounded-[var(--radius-sm)] border px-2 text-left cursor-pointer',
                        'transition-[color,background-color,border-color] duration-150',
                        active
                          ? 'border-transparent bg-[var(--selected-strong)] text-[var(--text-primary)] before:absolute before:left-0.5 before:top-1.5 before:bottom-1.5 before:w-0.5 before:rounded-full before:bg-[var(--accent)]'
                          : 'border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                      )}
                    >
                      <span
                        className={cn(
                          'type-badge w-3.5 shrink-0 text-center font-mono',
                          statusColor,
                        )}
                      >
                        {file.status}
                      </span>
                      <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
                        <span className="type-compact truncate text-[var(--text-primary)]">
                          {fileName}
                        </span>
                        {dirPath && (
                          <span className="type-meta min-w-0 truncate text-[var(--text-quaternary)]">
                            {dirPath}
                          </span>
                        )}
                      </span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          {/* 只读 Diff 阅读画布 */}
          <DiffViewerPane
            repoPath={repoPath}
            contextKey={selectedCommit.hash}
            readOnly
            selectedFile={diffSelectedFile}
            diff={activeDiff}
            loading={loadingDiff}
            mutating={false}
            diffMode={diffMode}
            onDiffModeChange={onDiffModeChange}
            onCopyPath={onCopyPath}
            onRevealPath={onRevealPath}
            imageSources={imageSources}
            imageNav={imageNav}
          />
        </div>
      )}
    </div>
  )
}
