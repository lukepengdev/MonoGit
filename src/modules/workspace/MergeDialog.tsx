import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { Check, Cloud, GitBranch, Search, Tag, X } from 'lucide-react'
import { Button, CapsuleBadge, Dialog, Eyebrow, Select, type SelectOption } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import {
  repoCommitDetail,
  repoMergeCandidates,
  repoMergePreview,
  type BranchInfo,
  type CommitSummary,
  type MergePreview,
  type MergeStrategy,
  type TagInfo,
} from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { formatRelativeTime, sortCommitRefsForDisplay } from './commit-graph'
import { CommitRefPill } from './CommitRefPill'
import { createBranchRefResolver } from './branch-helpers'
import {
  canUseNoCommit,
  filterMergeBranches,
  filterMergeCandidates,
  filterMergeTags,
  isLikelyCommitHashQuery,
  sortMergeableBranches,
  type MergePickerTab,
  type MergeRequestTarget,
} from './merge-helpers'
import { buildTagStartPointRef } from './tag-helpers'

export type { MergeRequestTarget }

const ALL_SOURCES_VALUE = '__ALL__'
const CANDIDATE_PAGE_SIZE = 80
const COMMIT_ROW_HEIGHT = 48
const BRANCH_ROW_HEIGHT = 44
const TAG_ROW_HEIGHT = 44
const LIST_MAX_HEIGHT = 240

export interface MergeDialogProps {
  open: boolean
  repoPath: string | null
  initialTarget: MergeRequestTarget | null
  branches: readonly BranchInfo[]
  tags: readonly TagInfo[]
  targetBranchLabel: string
  isDetached: boolean
  isMerging: boolean
  dirtyCount: number
  mutating: boolean
  onClose: () => void
  onSubmit: (
    target: MergeRequestTarget,
    strategy: MergeStrategy,
    noCommit: boolean,
  ) => Promise<boolean>
}

function targetKey(target: MergeRequestTarget | null): string {
  if (!target) return ''
  return `${target.kind}:${target.ref}`
}

/**
 * 升级版合并确认与目标选择弹窗（对标 Sourcetree）：
 * - 支持从顶栏主动打开并在「提交节点 / 分支 / 标签」中检索挑选合入目标（按源分支筛选未合入节点）；
 * - 支持从右键/历史/审阅页带目标唤起并实时预检祖先关系与提交计数，支持 `--no-commit` 暂存审阅。
 */
export function MergeDialog({
  open,
  repoPath,
  initialTarget,
  branches,
  tags,
  targetBranchLabel,
  isDetached,
  isMerging,
  dirtyCount,
  mutating,
  onClose,
  onSubmit,
}: MergeDialogProps) {
  const { locale, t } = useI18n()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const listScrollRef = useRef<HTMLDivElement>(null)

  const [selectedTarget, setSelectedTarget] = useState<MergeRequestTarget | null>(null)
  const [pickerExpanded, setPickerExpanded] = useState(true)
  const [pickerTab, setPickerTab] = useState<MergePickerTab>('commits')
  const [sourceBranchRef, setSourceBranchRef] = useState<string>(ALL_SOURCES_VALUE)
  const [query, setQuery] = useState('')
  const [strategy, setStrategy] = useState<MergeStrategy>('default')
  const [noCommit, setNoCommit] = useState(false)

  const [candidates, setCandidates] = useState<CommitSummary[]>([])
  const [candidatesHasMore, setCandidatesHasMore] = useState(false)
  const [candidatesNextSkip, setCandidatesNextSkip] = useState(0)
  const [loadingCandidates, setLoadingCandidates] = useState(false)
  const [loadingMoreCandidates, setLoadingMoreCandidates] = useState(false)
  const [exactHashCommit, setExactHashCommit] = useState<CommitSummary | null>(null)

  const [preview, setPreview] = useState<MergePreview | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)

  const candidatesSeqRef = useRef(0)
  const previewSeqRef = useRef(0)
  const exactLookupSeqRef = useRef(0)
  const wasOpenRef = useRef(false)

  const branchRef = useMemo(() => createBranchRefResolver(branches), [branches])
  const mergeableBranches = useMemo(
    () => sortMergeableBranches(branches, isDetached),
    [branches, isDetached],
  )

  const sourceBranchOptions = useMemo<SelectOption[]>(() => {
    const options: SelectOption[] = [
      {
        value: ALL_SOURCES_VALUE,
        label: t('branch.merge.allBranchesOption'),
      },
    ]
    for (const b of mergeableBranches) {
      options.push({
        value: branchRef(b),
        label: b.isRemote
          ? t('branch.create.startRemoteOption', { name: b.name })
          : t('branch.create.startLocalOption', { name: b.name }),
        description: b.commitHash
          ? `${b.commitHash}${b.commitSubject ? ` ${b.commitSubject}` : ''}`
          : undefined,
      })
    }
    return options
  }, [branchRef, mergeableBranches, t])

  const loadCandidates = useCallback(
    async (sourceVal: string, append: boolean, skip = 0) => {
      if (!repoPath) return
      const seq = append ? candidatesSeqRef.current : ++candidatesSeqRef.current
      if (append) {
        setLoadingMoreCandidates(true)
      } else {
        setLoadingCandidates(true)
      }

      try {
        const sourceParam = sourceVal === ALL_SOURCES_VALUE ? null : sourceVal
        const page = await repoMergeCandidates(
          repoPath,
          sourceParam,
          skip,
          CANDIDATE_PAGE_SIZE,
        )
        if (candidatesSeqRef.current !== seq) return

        setCandidates((prev) => {
          if (!append) return page.commits
          const seen = new Set(prev.map((c) => c.hash))
          const next = [...prev]
          for (const item of page.commits) {
            if (!seen.has(item.hash)) {
              seen.add(item.hash)
              next.push(item)
            }
          }
          return next
        })
        setCandidatesHasMore(page.hasMore)
        setCandidatesNextSkip(page.nextSkip)
      } catch {
        if (candidatesSeqRef.current === seq && !append) {
          setCandidates([])
          setCandidatesHasMore(false)
          setCandidatesNextSkip(0)
        }
      } finally {
        if (candidatesSeqRef.current === seq) {
          if (append) {
            setLoadingMoreCandidates(false)
          } else {
            setLoadingCandidates(false)
          }
        }
      }
    },
    [repoPath],
  )

  // 弹窗打开瞬间重置上下文；关闭时递增序列防止异步回写
  useEffect(() => {
    const becameOpen = open && !wasOpenRef.current
    wasOpenRef.current = open

    if (!open) {
      candidatesSeqRef.current += 1
      previewSeqRef.current += 1
      exactLookupSeqRef.current += 1
      return
    }

    if (!becameOpen) return

    setStrategy('default')
    setNoCommit(false)
    setQuery('')
    setExactHashCommit(null)
    setCandidates([])
    setCandidatesHasMore(false)
    setCandidatesNextSkip(0)
    setPreview(null)
    setPreviewError(null)

    if (initialTarget) {
      setSelectedTarget(initialTarget)
      setPickerExpanded(false)
      setPickerTab(
        initialTarget.kind === 'branch'
          ? 'branches'
          : initialTarget.kind === 'tag'
            ? 'tags'
            : 'commits',
      )
      setSourceBranchRef(
        initialTarget.kind === 'branch' ? initialTarget.ref : ALL_SOURCES_VALUE,
      )
    } else {
      setSelectedTarget(null)
      setPickerExpanded(true)
      setPickerTab('commits')
      setSourceBranchRef(ALL_SOURCES_VALUE)
    }
  }, [initialTarget, open])

  // 当选择器展开且位于「提交节点」页签时按源分支加载未合入节点
  useEffect(() => {
    if (!open || !pickerExpanded || pickerTab !== 'commits' || !repoPath) return
    void loadCandidates(sourceBranchRef, false, 0)
  }, [loadCandidates, open, pickerExpanded, pickerTab, repoPath, sourceBranchRef])

  // 若输入像提交哈希且当前已加载候选未命中，通过 repoCommitDetail 精确补全候选节点
  useEffect(() => {
    if (!open || !pickerExpanded || pickerTab !== 'commits' || !repoPath) {
      setExactHashCommit(null)
      return
    }
    const trimmed = query.trim()
    if (!isLikelyCommitHashQuery(trimmed)) {
      setExactHashCommit(null)
      return
    }
    const lower = trimmed.toLowerCase()
    const alreadyInList = candidates.some(
      (c) =>
        c.hash.toLowerCase().startsWith(lower) ||
        c.shortHash.toLowerCase().startsWith(lower),
    )
    if (alreadyInList) {
      setExactHashCommit(null)
      return
    }

    const seq = ++exactLookupSeqRef.current
    const timer = window.setTimeout(() => {
      void repoCommitDetail(repoPath, trimmed)
        .then((detail) => {
          if (exactLookupSeqRef.current === seq) {
            setExactHashCommit(detail)
          }
        })
        .catch(() => {
          if (exactLookupSeqRef.current === seq) {
            setExactHashCommit(null)
          }
        })
    }, 250)

    return () => window.clearTimeout(timer)
  }, [candidates, open, pickerExpanded, pickerTab, query, repoPath])

  // 选中任意合并目标时立即发起后端预检
  const activeTargetRef = selectedTarget?.ref ?? null
  useEffect(() => {
    if (!open || !repoPath || !activeTargetRef) {
      previewSeqRef.current += 1
      setPreview(null)
      setPreviewLoading(false)
      setPreviewError(null)
      return
    }

    const seq = ++previewSeqRef.current
    setPreviewLoading(true)
    setPreviewError(null)

    void repoMergePreview(repoPath, activeTargetRef)
      .then((res) => {
        if (previewSeqRef.current === seq) {
          setPreview(res)
          setPreviewError(null)
        }
      })
      .catch((err) => {
        if (previewSeqRef.current === seq) {
          setPreview(null)
          setPreviewError(err instanceof Error ? err.message : String(err))
        }
      })
      .finally(() => {
        if (previewSeqRef.current === seq) {
          setPreviewLoading(false)
        }
      })
  }, [activeTargetRef, open, repoPath])

  // 切换选择器页签或筛选分支时回到列表顶部
  useEffect(() => {
    if (listScrollRef.current) {
      listScrollRef.current.scrollTop = 0
    }
  }, [pickerTab, sourceBranchRef, query])

  const filteredCommits = useMemo(() => {
    const base = filterMergeCandidates(candidates, query)
    if (
      exactHashCommit &&
      !base.some((c) => c.hash === exactHashCommit.hash)
    ) {
      return [exactHashCommit, ...base]
    }
    return base
  }, [candidates, exactHashCommit, query])

  const filteredBranches = useMemo(
    () => filterMergeBranches(mergeableBranches, query),
    [mergeableBranches, query],
  )

  const filteredTags = useMemo(() => filterMergeTags(tags, query), [tags, query])

  const showLoadMore =
    pickerTab === 'commits' && candidatesHasMore && !query.trim()

  const listCount = useMemo(() => {
    if (pickerTab === 'commits') {
      return filteredCommits.length + (showLoadMore ? 1 : 0)
    }
    if (pickerTab === 'branches') {
      return filteredBranches.length
    }
    return filteredTags.length
  }, [filteredBranches.length, filteredCommits.length, filteredTags.length, pickerTab, showLoadMore])

  const itemHeight =
    pickerTab === 'commits'
      ? COMMIT_ROW_HEIGHT
      : pickerTab === 'branches'
        ? BRANCH_ROW_HEIGHT
        : TAG_ROW_HEIGHT

  const virtualizer = useVirtualizer({
    count: pickerExpanded ? listCount : 0,
    getScrollElement: () => listScrollRef.current,
    estimateSize: () => itemHeight,
    overscan: 8,
    paddingStart: 4,
    paddingEnd: 4,
  })

  useEffect(() => {
    if (!open || !pickerExpanded) return
    virtualizer.measure()
  }, [open, pickerExpanded, listCount, pickerTab, virtualizer])

  const strategies: readonly {
    id: MergeStrategy
    title: string
    description: string
  }[] = [
    {
      id: 'default',
      title: t('branch.merge.strategyDefault'),
      description: t('branch.merge.strategyDefaultDesc'),
    },
    {
      id: 'no-ff',
      title: t('branch.merge.strategyNoFf'),
      description: t('branch.merge.strategyNoFfDesc'),
    },
    {
      id: 'ff-only',
      title: t('branch.merge.strategyFfOnly'),
      description: t('branch.merge.strategyFfOnlyDesc'),
    },
    {
      id: 'squash',
      title: t('branch.merge.strategySquash'),
      description: t('branch.merge.strategySquashDesc'),
    },
  ]

  const noCommitSupported = canUseNoCommit(strategy)
  const effectiveNoCommit = noCommitSupported && noCommit

  const selectedSourceValue = useMemo(() => {
    if (!selectedTarget) return ''
    if (selectedTarget.kind === 'commit') {
      const hash = selectedTarget.shortHash || selectedTarget.displayName
      const subject = preview?.targetSubject || selectedTarget.subject
      return subject ? `${hash} · ${subject}` : hash
    }
    const shortHash = preview?.targetShortHash || selectedTarget.shortHash
    return shortHash
      ? `${selectedTarget.displayName} (${shortHash})`
      : selectedTarget.displayName
  }, [preview?.targetShortHash, preview?.targetSubject, selectedTarget])

  const ffOnlyBlocked = Boolean(
    strategy === 'ff-only' &&
      preview &&
      !preview.alreadyMerged &&
      !preview.canFastForward,
  )

  const warningText = isMerging
    ? t('branch.merge.mergingWarning')
    : isDetached
      ? t('branch.merge.detachedWarning')
      : ffOnlyBlocked
        ? t('branch.merge.ffOnlyDivergedWarning')
        : dirtyCount > 0
          ? t('branch.merge.dirtyWarning', { count: dirtyCount })
          : null

  const canSubmit =
    Boolean(selectedTarget) &&
    !mutating &&
    !isDetached &&
    !isMerging &&
    !previewLoading &&
    !preview?.alreadyMerged &&
    !ffOnlyBlocked

  const renderPreviewBadge = () => {
    if (!selectedTarget) {
      return (
        <span className="type-compact text-[var(--text-quaternary)]">
          {t('branch.merge.selectTargetHint')}
        </span>
      )
    }
    if (previewLoading) {
      return (
        <span className="type-compact text-[var(--text-tertiary)]">
          {t('branch.merge.previewLoading')}
        </span>
      )
    }
    if (previewError) {
      return (
        <span className="type-compact text-[var(--danger)]">
          {t('branch.merge.previewFailed')}
        </span>
      )
    }
    if (!preview) return null

    if (preview.alreadyMerged) {
      return (
        <CapsuleBadge variant="subtle">
          {t('branch.merge.previewAlreadyMerged')}
        </CapsuleBadge>
      )
    }
    if (preview.canFastForward) {
      return (
        <CapsuleBadge variant="success">
          {t('branch.merge.previewFastForward', { count: preview.incomingCount })}
        </CapsuleBadge>
      )
    }
    if (!preview.mergeBaseShortHash) {
      return (
        <CapsuleBadge variant="warning">
          {t('branch.merge.previewUnrelated', { count: preview.incomingCount })}
        </CapsuleBadge>
      )
    }
    return (
      <CapsuleBadge variant="info">
        {t('branch.merge.previewMergeCommit', {
          count: preview.incomingCount,
          ahead: preview.headAheadCount,
        })}
      </CapsuleBadge>
    )
  }

  const currentSelectedKey = targetKey(selectedTarget)

  const handleSelectCommit = (commit: CommitSummary) => {
    setSelectedTarget({
      kind: 'commit',
      ref: commit.hash,
      displayName: commit.shortHash,
      shortHash: commit.shortHash,
      subject: commit.subject,
    })
  }

  const handleSelectBranch = (branch: BranchInfo) => {
    setSelectedTarget({
      kind: 'branch',
      ref: branchRef(branch),
      displayName: branch.name,
      shortHash: branch.commitHash || undefined,
      subject: branch.commitSubject || undefined,
    })
  }

  const handleSelectTag = (tag: TagInfo) => {
    setSelectedTarget({
      kind: 'tag',
      ref: buildTagStartPointRef(tag.name),
      displayName: tag.name,
      shortHash: tag.shortHash || undefined,
    })
  }

  const searchPlaceholder =
    pickerTab === 'commits'
      ? t('branch.merge.searchCommitsPlaceholder')
      : pickerTab === 'branches'
        ? t('branch.merge.searchBranchesPlaceholder')
        : t('branch.merge.searchTagsPlaceholder')

  const listHeight =
    listCount === 0 ? 112 : Math.min(listCount * itemHeight + 8, LIST_MAX_HEIGHT)

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !mutating) onClose()
      }}
      title={t('branch.merge.dialogTitle', { target: targetBranchLabel || 'HEAD' })}
      size="lg"
      initialFocusRef={cancelRef}
      footer={
        <>
          <Button
            ref={cancelRef}
            variant="secondary"
            size="md"
            disabled={mutating}
            onClick={onClose}
          >
            {t('ui.cancel')}
          </Button>
          <Button
            variant="primary"
            size="md"
            isLoading={mutating}
            disabled={!canSubmit}
            onClick={() => {
              if (!selectedTarget) return
              void onSubmit(selectedTarget, strategy, effectiveNoCommit).then((ok) => {
                if (ok) onClose()
              })
            }}
          >
            {t('branch.merge.confirmAction')}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {/* 目标选择面板（支持在「提交节点 / 分支 / 标签」中搜索点选） */}
        {pickerExpanded && (
          <div className="overflow-hidden rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)]">
            <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border-subtle)] p-2">
              <div
                role="tablist"
                aria-label={t('branch.merge.sourceLabel')}
                className="inline-flex h-8 shrink-0 items-center gap-0.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--surface)] p-0.5"
              >
                {(
                  [
                    { id: 'commits', label: t('branch.merge.tabCommits') },
                    { id: 'branches', label: t('branch.merge.tabBranches') },
                    { id: 'tags', label: t('branch.merge.tabTags') },
                  ] as const
                ).map((item) => {
                  const active = pickerTab === item.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => {
                        setPickerTab(item.id)
                        setQuery('')
                      }}
                      className={cn(
                        'type-meta focus-ring inline-flex h-[26px] items-center rounded-[var(--radius-xs)] border px-2.5 cursor-pointer transition-[color,background-color,border-color] duration-150',
                        active
                          ? 'border-[var(--border)] bg-[var(--surface-raised)] font-medium text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                          : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                      )}
                    >
                      {item.label}
                    </button>
                  )
                })}
              </div>

              {pickerTab === 'commits' && (
                <div className="min-w-[160px] flex-1">
                  <Select
                    options={sourceBranchOptions}
                    value={sourceBranchRef}
                    disabled={mutating}
                    ariaLabel={t('branch.merge.sourceBranchAria')}
                    onChange={(next) => setSourceBranchRef(next)}
                  />
                </div>
              )}

              {selectedTarget && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="ml-auto h-7 px-2 type-meta"
                  onClick={() => setPickerExpanded(false)}
                >
                  {t('branch.merge.hidePicker')}
                </Button>
              )}
            </div>

            <div className="flex h-9 items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface)] px-3">
              <Search
                aria-hidden="true"
                className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                strokeWidth={1.65}
              />
              <input
                ref={searchInputRef}
                type="text"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape' && query.length > 0) {
                    event.preventDefault()
                    event.stopPropagation()
                    setQuery('')
                  }
                }}
                placeholder={searchPlaceholder}
                aria-label={searchPlaceholder}
                className="type-compact min-w-0 flex-1 bg-transparent text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)] outline-none"
              />
              {query.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setQuery('')
                    searchInputRef.current?.focus()
                  }}
                  aria-label={t('settings.search.clear')}
                  className="focus-ring inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" strokeWidth={1.75} />
                </button>
              )}
            </div>

            <div
              ref={listScrollRef}
              style={{ height: listHeight }}
              className="overflow-y-auto overscroll-contain bg-[var(--surface)]"
            >
              {pickerTab === 'commits' && loadingCandidates && filteredCommits.length === 0 ? (
                <div className="flex h-full items-center justify-center px-4 text-center">
                  <span className="type-compact text-[var(--text-tertiary)]">
                    {t('workspace.history.loading')}
                  </span>
                </div>
              ) : listCount === 0 ? (
                <div className="flex h-full items-center justify-center px-4 text-center">
                  <span className="type-compact text-[var(--text-tertiary)]">
                    {pickerTab === 'commits'
                      ? t('branch.merge.emptyCandidates')
                      : pickerTab === 'branches'
                        ? t('branch.merge.emptyBranches')
                        : t('branch.merge.emptyTags')}
                  </span>
                </div>
              ) : (
                <div
                  className="relative w-full"
                  style={{ height: `${virtualizer.getTotalSize()}px` }}
                >
                  {virtualizer.getVirtualItems().map((vItem) => {
                    if (pickerTab === 'commits') {
                      if (showLoadMore && vItem.index === filteredCommits.length) {
                        return (
                          <div
                            key="load-more-candidates"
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
                              isLoading={loadingMoreCandidates}
                              onClick={() =>
                                void loadCandidates(sourceBranchRef, true, candidatesNextSkip)
                              }
                            >
                              {t('branch.merge.loadMoreCommits')}
                            </Button>
                          </div>
                        )
                      }

                      const commit = filteredCommits[vItem.index]
                      if (!commit) return null
                      const isSelected = currentSelectedKey === `commit:${commit.hash}`
                      const visibleRefs = sortCommitRefsForDisplay(commit.refs).slice(0, 2)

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
                          className="flex items-center px-1.5"
                        >
                          <button
                            type="button"
                            disabled={mutating}
                            onClick={() => handleSelectCommit(commit)}
                            className={cn(
                              'focus-ring relative flex h-[44px] w-full flex-col justify-center rounded-[var(--radius-sm)] px-2.5 text-left cursor-pointer transition-[color,background-color] duration-150',
                              isSelected
                                ? 'bg-[var(--selected-strong)] text-[var(--text-primary)] before:absolute before:left-0 before:top-[8px] before:bottom-[8px] before:w-0.5 before:rounded-full before:bg-[var(--accent)]'
                                : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                            )}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="flex min-w-0 flex-1 items-center gap-1.5">
                                <span
                                  className={cn(
                                    'type-compact truncate text-[var(--text-primary)]',
                                    isSelected && 'font-medium',
                                  )}
                                >
                                  {commit.subject}
                                </span>
                                {visibleRefs.map((refItem) => (
                                  <CommitRefPill
                                    key={`${refItem.kind}:${refItem.name}`}
                                    refItem={refItem}
                                    maxWidthClass="max-w-[96px]"
                                  />
                                ))}
                              </span>
                              <span className="flex shrink-0 items-center gap-1.5">
                                <span className="type-meta-mono text-[var(--text-tertiary)]">
                                  {commit.shortHash}
                                </span>
                                {isSelected && (
                                  <Check
                                    aria-hidden="true"
                                    className="h-3.5 w-3.5 text-[var(--text-primary)]"
                                    strokeWidth={2}
                                  />
                                )}
                              </span>
                            </div>
                            <div className="flex items-center gap-1.5 type-meta text-[var(--text-quaternary)]">
                              <span className="truncate">{commit.authorName}</span>
                              <span aria-hidden="true">·</span>
                              <span className="shrink-0 tabular-nums">
                                {formatRelativeTime(commit.authoredAt, locale)}
                              </span>
                            </div>
                          </button>
                        </div>
                      )
                    }

                    if (pickerTab === 'branches') {
                      const branch = filteredBranches[vItem.index]
                      if (!branch) return null
                      const isSelected = currentSelectedKey === `branch:${branchRef(branch)}`
                      return (
                        <div
                          key={`${branch.isRemote ? 'r' : 'l'}:${branch.name}`}
                          style={{
                            position: 'absolute',
                            top: 0,
                            left: 0,
                            width: '100%',
                            height: `${vItem.size}px`,
                            transform: `translateY(${vItem.start}px)`,
                          }}
                          className="flex items-center px-1.5"
                        >
                          <button
                            type="button"
                            disabled={mutating}
                            onClick={() => handleSelectBranch(branch)}
                            className={cn(
                              'focus-ring relative flex h-[40px] w-full items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2.5 text-left cursor-pointer transition-[color,background-color] duration-150',
                              isSelected
                                ? 'bg-[var(--selected-strong)] text-[var(--text-primary)] before:absolute before:left-0 before:top-[8px] before:bottom-[8px] before:w-0.5 before:rounded-full before:bg-[var(--accent)]'
                                : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                            )}
                          >
                            <span className="flex min-w-0 flex-1 items-center gap-2">
                              {branch.isRemote ? (
                                <Cloud
                                  aria-hidden="true"
                                  className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                                  strokeWidth={1.65}
                                />
                              ) : (
                                <GitBranch
                                  aria-hidden="true"
                                  className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                                  strokeWidth={1.65}
                                />
                              )}
                              <span className="min-w-0 flex-1">
                                <span
                                  className={cn(
                                    'type-compact block truncate font-mono text-[var(--text-primary)]',
                                    isSelected && 'font-medium',
                                  )}
                                >
                                  {branch.name}
                                </span>
                                {branch.commitSubject && (
                                  <span className="type-meta block truncate text-[var(--text-quaternary)]">
                                    {branch.commitSubject}
                                  </span>
                                )}
                              </span>
                            </span>
                            <span className="flex shrink-0 items-center gap-1.5">
                              {branch.isMerged && (
                                <CapsuleBadge variant="subtle">
                                  {t('branch.merge.alreadyMergedBadge')}
                                </CapsuleBadge>
                              )}
                              {branch.commitHash && (
                                <span className="type-meta-mono text-[var(--text-tertiary)]">
                                  {branch.commitHash}
                                </span>
                              )}
                              {isSelected && (
                                <Check
                                  aria-hidden="true"
                                  className="h-3.5 w-3.5 text-[var(--text-primary)]"
                                  strokeWidth={2}
                                />
                              )}
                            </span>
                          </button>
                        </div>
                      )
                    }

                    const tag = filteredTags[vItem.index]
                    if (!tag) return null
                    const tagRef = buildTagStartPointRef(tag.name)
                    const isSelected = currentSelectedKey === `tag:${tagRef}`
                    const tagDesc = tag.isAnnotated && tag.message ? tag.message.split(/\r?\n/)[0] : ''

                    return (
                      <div
                        key={tag.name}
                        style={{
                          position: 'absolute',
                          top: 0,
                          left: 0,
                          width: '100%',
                          height: `${vItem.size}px`,
                          transform: `translateY(${vItem.start}px)`,
                        }}
                        className="flex items-center px-1.5"
                      >
                        <button
                          type="button"
                          disabled={mutating}
                          onClick={() => handleSelectTag(tag)}
                          className={cn(
                            'focus-ring relative flex h-[40px] w-full items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2.5 text-left cursor-pointer transition-[color,background-color] duration-150',
                            isSelected
                              ? 'bg-[var(--selected-strong)] text-[var(--text-primary)] before:absolute before:left-0 before:top-[8px] before:bottom-[8px] before:w-0.5 before:rounded-full before:bg-[var(--accent)]'
                              : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                          )}
                        >
                          <span className="flex min-w-0 flex-1 items-center gap-2">
                            <Tag
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                              strokeWidth={1.65}
                            />
                            <span className="min-w-0 flex-1">
                              <span
                                className={cn(
                                  'type-compact block truncate font-mono text-[var(--text-primary)]',
                                  isSelected && 'font-medium',
                                )}
                              >
                                {tag.name}
                              </span>
                              {tagDesc && (
                                <span className="type-meta block truncate text-[var(--text-quaternary)]">
                                  {tagDesc}
                                </span>
                              )}
                            </span>
                          </span>
                          <span className="flex shrink-0 items-center gap-1.5">
                            {tag.shortHash && (
                              <span className="type-meta-mono text-[var(--text-tertiary)]">
                                {tag.shortHash}
                              </span>
                            )}
                            {isSelected && (
                              <Check
                                aria-hidden="true"
                                className="h-3.5 w-3.5 text-[var(--text-primary)]"
                                strokeWidth={2}
                              />
                            )}
                          </span>
                        </button>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        {/* 合并摘要与实时预检 */}
        <dl className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)]">
          <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
            <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
              {t('branch.merge.sourceLabel')}
            </dt>
            <dd className="flex min-w-0 flex-1 items-center justify-end gap-2">
              {selectedTarget ? (
                <span className="type-meta-mono min-w-0 truncate text-right text-[var(--text-primary)]">
                  {selectedSourceValue}
                </span>
              ) : (
                <span className="type-compact text-[var(--text-quaternary)]">
                  {t('branch.merge.selectTargetHint')}
                </span>
              )}
              {!pickerExpanded && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={mutating}
                  className="h-6 shrink-0 px-2 type-meta"
                  onClick={() => {
                    if (selectedTarget?.kind === 'branch') {
                      setPickerTab('commits')
                      setSourceBranchRef(selectedTarget.ref)
                    }
                    setPickerExpanded(true)
                  }}
                >
                  {t('branch.merge.changeTarget')}
                </Button>
              )}
            </dd>
          </div>

          <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
            <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
              {t('branch.merge.targetLabel')}
            </dt>
            <dd className="type-meta-mono min-w-0 break-words text-right text-[var(--text-primary)]">
              {targetBranchLabel}
            </dd>
          </div>

          <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
            <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
              {t('branch.merge.previewLabel')}
            </dt>
            <dd className="flex min-w-0 justify-end text-right">{renderPreviewBadge()}</dd>
          </div>

          <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
            <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
              {t('branch.merge.workspaceLabel')}
            </dt>
            <dd
              className={cn(
                'type-compact-medium min-w-0 text-right',
                dirtyCount > 0 ? 'text-[var(--warning)]' : 'text-[var(--success)]',
              )}
            >
              {dirtyCount > 0
                ? t('branch.merge.workspaceDirty', { count: dirtyCount })
                : t('branch.merge.workspaceClean')}
            </dd>
          </div>
        </dl>

        {/* 合并策略与 --no-commit */}
        <div className="space-y-2.5">
          <span className="type-compact-medium block text-[var(--text-secondary)]">
            {t('branch.merge.strategyLabel')}
          </span>
          <div
            role="radiogroup"
            aria-label={t('branch.merge.strategyLabel')}
            className="grid grid-cols-1 gap-2 sm:grid-cols-2"
          >
            {strategies.map((item) => {
              const selected = strategy === item.id
              return (
                <label
                  key={item.id}
                  className={cn(
                    'flex cursor-pointer items-start gap-2.5 rounded-[var(--radius-control)] border px-3 py-2.5 transition-[background-color,border-color] duration-150',
                    selected
                      ? 'border-[var(--border-hover)] bg-[var(--surface-hover)]'
                      : 'border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-hover)]',
                  )}
                >
                  <input
                    type="radio"
                    name="merge-strategy"
                    value={item.id}
                    checked={selected}
                    disabled={mutating}
                    onChange={() => setStrategy(item.id)}
                    className="focus-ring mt-0.5 h-4 w-4 shrink-0 accent-[var(--accent)]"
                  />
                  <span className="min-w-0">
                    <span className="type-compact-medium block text-[var(--text-primary)]">
                      {item.title}
                    </span>
                    <span className="type-meta block text-[var(--text-tertiary)]">
                      {item.description}
                    </span>
                  </span>
                </label>
              )
            })}
          </div>

          <label
            className={cn(
              'flex items-start gap-2.5 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] px-3 py-2.5',
              noCommitSupported && !mutating
                ? 'cursor-pointer hover:border-[var(--border)]'
                : 'cursor-not-allowed opacity-55',
            )}
          >
            <input
              type="checkbox"
              checked={effectiveNoCommit}
              disabled={mutating || !noCommitSupported}
              onChange={(event) => setNoCommit(event.target.checked)}
              className="focus-ring mt-0.5 h-4 w-4 shrink-0 rounded-[var(--radius-2xs)] accent-[var(--accent)]"
            />
            <span className="min-w-0">
              <span className="type-compact-medium block text-[var(--text-primary)]">
                {t('branch.merge.noCommitLabel')}
              </span>
              <span className="type-meta block text-[var(--text-tertiary)]">
                {noCommitSupported
                  ? t('branch.merge.noCommitDesc')
                  : t('branch.merge.noCommitUnsupportedHint')}
              </span>
            </span>
          </label>
        </div>

        {warningText && (
          <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-2.5">
            <Eyebrow className="text-[var(--warning)]">NOTE</Eyebrow>
            <p className="type-compact text-[var(--text-primary)]">{warningText}</p>
          </div>
        )}
      </div>
    </Dialog>
  )
}
