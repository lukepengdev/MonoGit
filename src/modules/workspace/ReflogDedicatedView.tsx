import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { motion, useReducedMotion } from 'framer-motion'
import {
  ArrowLeft,
  Check,
  Copy,
  GitBranch,
  History,
  Maximize2,
  RefreshCw,
  RotateCcw,
} from 'lucide-react'
import {
  Button,
  CapsuleBadge,
  EmptyState,
  Eyebrow,
  Kbd,
  Select,
  Tooltip,
  hasOpenDialog,
  type SelectOption,
} from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import { useShortcuts } from '@/lib/shortcuts'
import {
  formatInvokeError,
  repoCommitDetail,
  repoCommitFiles,
  repoReflog,
  type BranchInfo,
  type CommitFileChange,
  type CommitSummary,
  type ReflogEntry,
} from '@/lib/tauri'
import { cn } from '@/lib/utils'
import type { CreateBranchDialogRequest } from './BranchDialogs'
import { CommitSignatureBadge } from './CommitSignatureBadge'
import { formatCompactCommitDate, formatRelativeTime } from './commit-graph'
import { formatCommitFileDisplay, sumCommitStats } from './commit-review-helpers'
import { STATUS_BADGE_CLASSES } from './diff-rows'
import {
  REFLOG_FILTERS,
  countReflogFilters,
  filterReflogEntries,
  reflogActionBadgeVariant,
  suggestRecoverBranchName,
  type ReflogFilter,
} from './reflog-helpers'

const REFLOG_PAGE_SIZE = 100
const ROW_HEIGHT = 44

export interface ReflogDedicatedViewProps {
  repoPath: string
  branches: readonly BranchInfo[]
  currentBranch: string
  isDetached: boolean
  isVisible: boolean
  mutating: boolean
  refreshToken?: number
  onClose: () => void
  onCreateBranchFromReflog: (req: CreateBranchDialogRequest) => void
  onResetBranchToCommit: (commit: CommitSummary) => void
  onInspectCommitDiff: (commit: CommitSummary, fileIndex: number) => void
  onCopyHash: (hash: string) => void
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  return (
    ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) ||
    target.closest('[role="menu"]') !== null
  )
}

function buildFallbackCommitSummary(entry: ReflogEntry): CommitSummary {
  return {
    hash: entry.hash,
    shortHash: entry.shortHash,
    parents: [],
    authorName: entry.authorName,
    authorEmail: entry.authorEmail,
    authoredAt: entry.authoredAt,
    subject: entry.commitSubject || entry.message,
    body: '',
    refs: [],
  }
}

/**
 * Reflog 历史恢复中心全幅专职视图：
 * - 覆盖左侧栏与主内容顶栏，仅保留顶部 44px 仓库标签栏
 * - 支持切换 HEAD / 本地分支、按孤立提交与操作类型筛选、虚拟滚动时间线与右侧检查器一键恢复
 */
export function ReflogDedicatedView({
  repoPath,
  branches,
  currentBranch,
  isDetached,
  isVisible,
  mutating,
  refreshToken = 0,
  onClose,
  onCreateBranchFromReflog,
  onResetBranchToCommit,
  onInspectCommitDiff,
  onCopyHash,
}: ReflogDedicatedViewProps) {
  const { locale, t } = useI18n()
  const shortcuts = useShortcuts()
  const reducedMotion = useReducedMotion()

  const scrollRef = useRef<HTMLDivElement>(null)
  const reqSeqRef = useRef(0)
  const detailSeqRef = useRef(0)
  const copiedTimerRef = useRef<number | null>(null)
  const prevRefreshTokenRef = useRef(refreshToken)
  const hasLoadedEntriesRef = useRef(false)

  const [targetRef, setTargetRef] = useState<string>('HEAD')
  const [filter, setFilter] = useState<ReflogFilter>('all')
  const [entries, setEntries] = useState<ReflogEntry[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [nextSkip, setNextSkip] = useState(0)
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selectedSelector, setSelectedSelector] = useState<string | null>(null)

  const [commitDetail, setCommitDetail] = useState<CommitSummary | null>(null)
  const [commitFiles, setCommitFiles] = useState<CommitFileChange[]>([])
  const [loadingFiles, setLoadingFiles] = useState(false)
  const [copiedHash, setCopiedHash] = useState(false)

  const localBranches = useMemo(
    () => branches.filter((b) => !b.isRemote),
    [branches],
  )

  const targetOptions = useMemo<SelectOption[]>(() => {
    const options: SelectOption[] = [{ value: 'HEAD', label: 'HEAD' }]
    for (const branch of localBranches) {
      options.push({
        value: branch.name,
        label: branch.name,
        description: branch.isCurrent && !isDetached ? currentBranch : undefined,
      })
    }
    return options
  }, [currentBranch, isDetached, localBranches])

  const loadReflogPage = useCallback(
    async (refName: string, skip: number, append: boolean, silent = false) => {
      const seq = append ? reqSeqRef.current : ++reqSeqRef.current
      if (append) {
        setLoadingMore(true)
      } else if (!silent) {
        setLoading(true)
        setError(null)
      }

      try {
        const page = await repoReflog(repoPath, refName, skip, REFLOG_PAGE_SIZE)
        if (reqSeqRef.current !== seq) return

        hasLoadedEntriesRef.current = page.entries.length > 0
        setEntries((prev) => {
          const next = append ? [...prev, ...page.entries] : page.entries
          return next
        })
        setHasMore(page.hasMore)
        setNextSkip(page.nextSkip)
        if (!append) {
          setSelectedSelector((prevSel) => {
            if (prevSel && page.entries.some((e) => e.selector === prevSel)) {
              return prevSel
            }
            const firstOrphan = page.entries.find((e) => e.isOrphaned)
            return firstOrphan?.selector ?? page.entries[0]?.selector ?? null
          })
        }
      } catch (err) {
        if (reqSeqRef.current === seq) {
          if (!silent) {
            setError(formatInvokeError(err))
          }
          if (!append && !silent) {
            setEntries([])
            setHasMore(false)
            setNextSkip(0)
          }
        }
      } finally {
        if (reqSeqRef.current === seq) {
          setLoading(false)
          setLoadingMore(false)
        }
      }
    },
    [repoPath],
  )

  useEffect(() => {
    if (!repoPath) return
    const isTokenRefresh = refreshToken !== prevRefreshTokenRef.current
    prevRefreshTokenRef.current = refreshToken
    void loadReflogPage(targetRef, 0, false, isTokenRefresh && hasLoadedEntriesRef.current)
  }, [loadReflogPage, refreshToken, repoPath, targetRef])

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current)
      }
    }
  }, [])

  const filterCounts = useMemo(() => countReflogFilters(entries), [entries])
  const visibleEntries = useMemo(
    () => filterReflogEntries(entries, filter),
    [entries, filter],
  )

  const selectedEntry = useMemo(() => {
    if (visibleEntries.length === 0) return null
    if (selectedSelector) {
      const matched = visibleEntries.find((e) => e.selector === selectedSelector)
      if (matched) return matched
    }
    return visibleEntries[0]
  }, [selectedSelector, visibleEntries])

  // 加载选中节点关联提交的完整详情（含 GPG/SSH 签名状态）与变更文件列表
  useEffect(() => {
    setCopiedHash(false)
    if (!selectedEntry || !repoPath) {
      setCommitDetail(null)
      setCommitFiles([])
      setLoadingFiles(false)
      return
    }
    const seq = ++detailSeqRef.current
    setCommitDetail(null)
    setLoadingFiles(true)

    void Promise.all([
      repoCommitDetail(repoPath, selectedEntry.hash).catch(() => null),
      repoCommitFiles(repoPath, selectedEntry.hash).catch(() => [] as CommitFileChange[]),
    ]).then(([detail, files]) => {
      if (detailSeqRef.current !== seq) return
      setCommitDetail(detail)
      setCommitFiles(files)
      setLoadingFiles(false)
    })
  }, [repoPath, selectedEntry])

  const virtualizer = useVirtualizer({
    count: visibleEntries.length + (hasMore && filter === 'all' ? 1 : 0),
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  })

  const virtualItems = virtualizer.getVirtualItems()
  const lastVirtualIdx =
    virtualItems.length > 0 ? virtualItems[virtualItems.length - 1].index : -1

  useEffect(() => {
    if (
      hasMore &&
      filter === 'all' &&
      !loading &&
      !loadingMore &&
      lastVirtualIdx >= visibleEntries.length - 5
    ) {
      void loadReflogPage(targetRef, nextSkip, true)
    }
  }, [
    filter,
    hasMore,
    lastVirtualIdx,
    loadReflogPage,
    loading,
    loadingMore,
    nextSkip,
    targetRef,
    visibleEntries.length,
  ])

  const activeCommitSummary = useMemo(() => {
    if (!selectedEntry) return null
    return commitDetail ?? buildFallbackCommitSummary(selectedEntry)
  }, [commitDetail, selectedEntry])

  // Esc 返回；J/K/↑↓ 切换记录；↵ 审阅对应提交 Diff
  useEffect(() => {
    if (!isVisible) return

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return
      if (hasOpenDialog()) return

      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
        return
      }
      if (isEditableTarget(event.target)) return

      if (shortcuts.matches('historyOpenReview', event)) {
        if (activeCommitSummary) {
          event.preventDefault()
          onInspectCommitDiff(activeCommitSummary, 0)
        }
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
      if ((!isNext && !isPrev) || visibleEntries.length === 0) return

      event.preventDefault()
      const currentIdx = selectedEntry
        ? visibleEntries.findIndex((e) => e.selector === selectedEntry.selector)
        : -1
      const nextIdx = isNext
        ? currentIdx < 0
          ? 0
          : Math.min(visibleEntries.length - 1, currentIdx + 1)
        : currentIdx <= 0
          ? 0
          : currentIdx - 1
      const nextEntry = visibleEntries[nextIdx]
      if (nextEntry) {
        setSelectedSelector(nextEntry.selector)
        virtualizer.scrollToIndex(nextIdx, { align: 'auto' })
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [
    activeCommitSummary,
    isVisible,
    onClose,
    onInspectCommitDiff,
    selectedEntry,
    shortcuts,
    virtualizer,
    visibleEntries,
  ])

  const stats = useMemo(() => sumCommitStats(commitFiles), [commitFiles])
  const filterLabel = (id: ReflogFilter) => t(`reflog.filter.${id}` as const)

  return (
    <motion.div
      initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 4 }}
      animate={reducedMotion ? { opacity: 1 } : { opacity: 1, y: 0 }}
      transition={reducedMotion ? motionTransitions.reduced : motionTransitions.easeSoft}
      className="flex min-h-0 flex-1 flex-col bg-[var(--bg)]"
    >
      {/* 52px 顶栏 */}
      <header className="flex min-h-[52px] shrink-0 flex-wrap items-center gap-2.5 border-b border-[var(--border)] bg-[var(--bg)] px-4 py-2">
        <Tooltip content={`${t('reflog.backToHistory')} (Esc)`} side="bottom">
          <Button
            variant="secondary"
            size="sm"
            leftIcon={<ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.65} />}
            onClick={onClose}
          >
            {t('reflog.backToHistory')}
          </Button>
        </Tooltip>

        <div className="flex items-center gap-2">
          <History className="h-4 w-4 text-[var(--text-tertiary)]" strokeWidth={1.65} />
          <h1 className="type-panel-title text-[var(--text-primary)]">
            {t('reflog.title')}
          </h1>
          <CapsuleBadge variant="subtle" mono>
            REFLOG
          </CapsuleBadge>
        </div>

        <div className="flex items-center gap-1.5">
          <span className="type-meta shrink-0 text-[var(--text-tertiary)]">
            {t('reflog.targetLabel')}
          </span>
          <div className="w-40">
            <Select
              value={targetRef}
              options={targetOptions}
              ariaLabel={t('reflog.targetAria')}
              onChange={(next) => {
                setTargetRef(next)
                setSelectedSelector(null)
              }}
            />
          </div>
        </div>

        <div
          role="group"
          aria-label={t('reflog.title')}
          className="inline-flex h-8 items-center gap-0.5 overflow-x-auto rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-0.5"
        >
          {REFLOG_FILTERS.map((id) => {
            const active = filter === id
            const count = filterCounts[id]
            return (
              <button
                key={id}
                type="button"
                aria-pressed={active}
                onClick={() => setFilter(id)}
                className={cn(
                  'type-meta focus-ring inline-flex h-[26px] shrink-0 items-center gap-1 rounded-[var(--radius-xs)] border px-2 cursor-pointer transition-[color,background-color,border-color] duration-150',
                  active
                    ? 'border-[var(--border)] bg-[var(--surface)] font-medium text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                    : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                )}
              >
                <span>{filterLabel(id)}</span>
                {(id === 'all' || count > 0) && (
                  <span
                    className={cn(
                      'font-mono tabular-nums',
                      id === 'orphaned' && count > 0
                        ? 'text-[var(--warning)]'
                        : 'text-[var(--text-quaternary)]',
                    )}
                  >
                    {count}
                  </span>
                )}
              </button>
            )
          })}
        </div>

        <div className="flex-1" />

        <span className="hidden items-center gap-1.5 type-meta text-[var(--text-quaternary)] xl:inline-flex">
          <Kbd className="h-[18px] min-w-[18px] px-1 py-0 leading-none">Esc</Kbd>
          <span>·</span>
          <span>{t('reflog.navHint')}</span>
        </span>

        <Tooltip content={t('reflog.refreshTooltip')} side="bottom">
          <Button
            variant="secondary"
            size="icon-sm"
            isLoading={loading}
            aria-label={t('reflog.refreshTooltip')}
            onClick={() => void loadReflogPage(targetRef, 0, false)}
          >
            <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.65} />
          </Button>
        </Tooltip>
      </header>

      {/* 左宽时间线 + 右 344px 检查器 */}
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <section className="flex min-h-[220px] min-w-0 flex-1 flex-col bg-[var(--bg)] md:min-h-0">
          {error ? (
            <div className="flex flex-1 items-center justify-center p-6">
              <EmptyState
                variant="embedded"
                eyebrow="REFLOG"
                title={t('error.actionFailed')}
                description={error}
                className="max-w-[440px]"
              />
            </div>
          ) : loading && entries.length === 0 ? (
            <div className="flex flex-1 items-center justify-center p-6">
              <span className="type-compact text-[var(--text-tertiary)]">
                {t('reflog.loading')}
              </span>
            </div>
          ) : entries.length === 0 ? (
            <div className="flex flex-1 items-center justify-center p-6">
              <EmptyState
                variant="embedded"
                eyebrow="REFLOG"
                title={t('reflog.emptyTitle')}
                description={t('reflog.emptyDesc')}
                className="max-w-[440px]"
              />
            </div>
          ) : visibleEntries.length === 0 ? (
            <div className="flex flex-1 items-center justify-center p-6">
              <EmptyState
                variant="embedded"
                eyebrow="FILTER"
                title={t('reflog.filteredEmptyTitle')}
                description={t('reflog.filteredEmptyDesc')}
                className="max-w-[440px]"
              />
            </div>
          ) : (
            <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
              <div
                className="relative w-full"
                style={{ height: `${virtualizer.getTotalSize()}px` }}
              >
                {virtualItems.map((vItem) => {
                  const isLoadMoreRow = vItem.index >= visibleEntries.length
                  if (isLoadMoreRow) {
                    return (
                      <div
                        key="reflog-load-more"
                        style={{
                          position: 'absolute',
                          top: 0,
                          left: 0,
                          width: '100%',
                          height: `${vItem.size}px`,
                          transform: `translateY(${vItem.start}px)`,
                        }}
                        className="flex items-center justify-center"
                      >
                        <Button
                          variant="ghost"
                          size="sm"
                          isLoading={loadingMore}
                          onClick={() => void loadReflogPage(targetRef, nextSkip, true)}
                        >
                          {loadingMore ? t('reflog.loadingMore') : t('reflog.loadMore')}
                        </Button>
                      </div>
                    )
                  }

                  const entry = visibleEntries[vItem.index]
                  if (!entry) return null
                  const selected = selectedEntry?.selector === entry.selector

                  return (
                    <div
                      key={entry.selector}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        height: `${vItem.size}px`,
                        transform: `translateY(${vItem.start}px)`,
                      }}
                    >
                      <button
                        type="button"
                        aria-current={selected ? 'true' : undefined}
                        onClick={() => setSelectedSelector(entry.selector)}
                        onDoubleClick={() =>
                          onInspectCommitDiff(buildFallbackCommitSummary(entry), 0)
                        }
                        className={cn(
                          'focus-ring relative flex h-10 w-full items-center gap-2.5 rounded-[var(--radius-sm)] px-3 text-left cursor-pointer transition-[background-color,color] duration-150',
                          selected
                            ? 'bg-[var(--selected-strong)] text-[var(--text-primary)] before:absolute before:left-0.5 before:top-2 before:bottom-2 before:w-0.5 before:rounded-full before:bg-[var(--accent)]'
                            : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                        )}
                      >
                        <span className="type-meta-mono w-24 shrink-0 truncate text-[var(--text-tertiary)]">
                          {entry.selector}
                        </span>

                        <CapsuleBadge variant={reflogActionBadgeVariant(entry.action)} mono>
                          {entry.rawAction}
                        </CapsuleBadge>

                        {entry.isOrphaned && (
                          <CapsuleBadge variant="warning" dot>
                            {t('reflog.orphanedBadge')}
                          </CapsuleBadge>
                        )}

                        {entry.isCurrentHead && (
                          <CapsuleBadge variant="solid">
                            {t('reflog.currentHeadBadge')}
                          </CapsuleBadge>
                        )}

                        <span
                          className={cn(
                            'type-compact min-w-0 flex-1 truncate',
                            selected
                              ? 'font-medium text-[var(--text-primary)]'
                              : 'text-[var(--text-primary)]',
                          )}
                        >
                          {entry.message || entry.commitSubject}
                        </span>

                        <span className="type-meta-mono w-16 shrink-0 text-right text-[var(--text-quaternary)]">
                          {entry.shortHash}
                        </span>

                        <span className="type-meta w-20 shrink-0 text-right tabular-nums text-[var(--text-quaternary)]">
                          {formatRelativeTime(entry.recordedAt, locale)}
                        </span>
                      </button>
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </section>

        {/* 右窄检查器（344px） */}
        <aside className="flex h-[340px] w-full shrink-0 flex-col gap-3 border-t border-[var(--border)] bg-[var(--bg)] p-3.5 md:h-auto md:w-[320px] md:border-l md:border-t-0 lg:w-[344px]">
          {!selectedEntry || !activeCommitSummary ? (
            <div className="flex min-h-0 flex-1 items-center justify-center rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface-raised)] p-5">
              <EmptyState
                variant="embedded"
                eyebrow="REFLOG INSPECTOR"
                title={t('reflog.selectTitle')}
                description={t('reflog.selectDesc')}
                className="max-w-[300px]"
              />
            </div>
          ) : (
            <>
              <div className="shrink-0 space-y-3 rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface-raised)] p-4">
                <div className="flex flex-wrap items-center gap-1.5">
                  <CapsuleBadge variant={reflogActionBadgeVariant(selectedEntry.action)} mono>
                    {selectedEntry.rawAction}
                  </CapsuleBadge>

                  <CommitSignatureBadge
                    signatureStatus={commitDetail?.signatureStatus}
                    signatureSigner={commitDetail?.signatureSigner}
                    signatureKey={commitDetail?.signatureKey}
                  />

                  <Tooltip content={t('workspace.history.copyHash')} side="bottom" className="ml-auto">
                    <button
                      type="button"
                      onClick={() => {
                        onCopyHash(selectedEntry.hash)
                        setCopiedHash(true)
                        if (copiedTimerRef.current !== null) {
                          window.clearTimeout(copiedTimerRef.current)
                        }
                        copiedTimerRef.current = window.setTimeout(() => {
                          setCopiedHash(false)
                        }, 1400)
                      }}
                      className="focus-ring type-meta-mono inline-flex items-center gap-1 rounded-[var(--radius-xs)] px-1.5 py-0.5 text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      <span>{selectedEntry.shortHash}</span>
                      {copiedHash ? (
                        <Check className="h-3 w-3 text-[var(--success)]" strokeWidth={1.75} />
                      ) : (
                        <Copy className="h-3 w-3" strokeWidth={1.65} />
                      )}
                    </button>
                  </Tooltip>
                </div>

                <h2 className="type-panel-title text-[var(--text-primary)] [overflow-wrap:anywhere]">
                  {selectedEntry.commitSubject || selectedEntry.message}
                </h2>

                <div className="space-y-0.5 type-meta text-[var(--text-tertiary)]">
                  <div>
                    {selectedEntry.authorName} · {t('reflog.recordedAtLabel')}{' '}
                    <span className="font-mono tabular-nums">
                      {formatCompactCommitDate(selectedEntry.recordedAt)}
                    </span>
                  </div>
                  <div className="truncate">
                    {t('reflog.actionLabel')}: {selectedEntry.message}
                  </div>
                </div>

                {selectedEntry.isOrphaned && (
                  <div className="space-y-1 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3 py-2.5">
                    <Eyebrow className="text-[var(--warning)]">ORPHANED COMMIT</Eyebrow>
                    <p className="type-meta font-medium text-[var(--text-primary)]">
                      {t('reflog.orphanedTitle')}
                    </p>
                    <p className="type-meta text-[var(--text-secondary)]">
                      {t('reflog.orphanedDesc')}
                    </p>
                  </div>
                )}

                <div className="grid grid-cols-1 gap-2 pt-0.5">
                  <Button
                    variant="primary"
                    size="sm"
                    fullWidth
                    disabled={mutating}
                    leftIcon={<GitBranch className="h-3.5 w-3.5" strokeWidth={1.65} />}
                    onClick={() =>
                      onCreateBranchFromReflog({
                        initialName: suggestRecoverBranchName(selectedEntry.shortHash),
                        startPoint: selectedEntry.hash,
                        startPointLabel: t('branch.create.startCommitOption', {
                          hash: selectedEntry.shortHash,
                          subject: selectedEntry.commitSubject || selectedEntry.message,
                        }),
                      })
                    }
                  >
                    {t('reflog.createBranchAction')}
                  </Button>

                  <Button
                    variant="secondary"
                    size="sm"
                    fullWidth
                    disabled={mutating || isDetached || selectedEntry.isCurrentHead}
                    leftIcon={<RotateCcw className="h-3.5 w-3.5" strokeWidth={1.65} />}
                    onClick={() => onResetBranchToCommit(activeCommitSummary)}
                  >
                    {t('reflog.resetBranchAction')}
                  </Button>
                </div>
              </div>

              <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface-raised)]">
                <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3.5 py-2.5">
                  <div className="flex items-center gap-2">
                    <span className="type-compact-medium text-[var(--text-primary)]">
                      {t('reflog.filesCount', { count: commitFiles.length })}
                    </span>
                    {(stats.additions > 0 || stats.deletions > 0) && (
                      <span className="type-meta-mono flex items-center gap-1 tabular-nums">
                        <span className="text-[var(--success)]">+{stats.additions}</span>
                        <span className="text-[var(--danger)]">−{stats.deletions}</span>
                      </span>
                    )}
                  </div>

                  {commitFiles.length > 0 && (
                    <Button
                      variant="ghost"
                      size="sm"
                      leftIcon={<Maximize2 className="h-3 w-3" strokeWidth={1.65} />}
                      onClick={() => onInspectCommitDiff(activeCommitSummary, 0)}
                    >
                      {t('reflog.inspectDiffAction')}
                    </Button>
                  )}
                </div>

                <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
                  {loadingFiles ? (
                    <div className="flex h-full items-center justify-center p-4">
                      <span className="type-meta text-[var(--text-tertiary)]">
                        {t('workspace.diff.loading')}
                      </span>
                    </div>
                  ) : commitFiles.length === 0 ? (
                    <div className="flex h-full items-center justify-center p-4 text-center">
                      <span className="type-meta text-[var(--text-tertiary)]">
                        {t('reflog.noFiles')}
                      </span>
                    </div>
                  ) : (
                    <ul className="space-y-0.5" role="list">
                      {commitFiles.map((file, idx) => {
                        const { fileName, dirPath } = formatCommitFileDisplay(file)
                        const statusColor =
                          STATUS_BADGE_CLASSES[file.status] ?? 'text-[var(--text-tertiary)]'
                        return (
                          <li key={`${file.status}:${file.path}`}>
                            <button
                              type="button"
                              onClick={() => onInspectCommitDiff(activeCommitSummary, idx)}
                              className="focus-ring flex w-full items-center gap-2 rounded-[var(--radius-xs)] px-2.5 py-1.5 text-left transition-[background-color] duration-150 hover:bg-[var(--surface-hover)] cursor-pointer"
                            >
                              <span
                                className={cn(
                                  'type-badge w-3.5 shrink-0 text-center font-mono',
                                  statusColor,
                                )}
                              >
                                {file.status}
                              </span>
                              <div className="min-w-0 flex-1">
                                <div className="type-compact truncate text-[var(--text-primary)]">
                                  {fileName}
                                </div>
                                {dirPath && (
                                  <div className="type-meta truncate text-[var(--text-quaternary)]">
                                    {dirPath}
                                  </div>
                                )}
                              </div>
                              {(file.additions !== null || file.deletions !== null) && (
                                <span className="type-meta-mono flex shrink-0 items-center gap-1 tabular-nums">
                                  {file.additions !== null && file.additions > 0 && (
                                    <span className="text-[var(--success)]">+{file.additions}</span>
                                  )}
                                  {file.deletions !== null && file.deletions > 0 && (
                                    <span className="text-[var(--danger)]">−{file.deletions}</span>
                                  )}
                                </span>
                              )}
                            </button>
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </div>
              </div>
            </>
          )}
        </aside>
      </div>
    </motion.div>
  )
}
