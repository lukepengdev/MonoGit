import { useMemo, useState } from 'react'
import {
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  FolderTree,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequestDraft,
  MoreHorizontal,
  Plus,
  Search,
  SlidersHorizontal,
  Tag,
  X,
} from 'lucide-react'
import { CapsuleBadge, Kbd, OverlayScrollArea, Tooltip } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { useShortcuts, type ShortcutId } from '@/lib/shortcuts'
import type { BranchInfo, RemoteInfo, RepoGitConfig, StashEntry, TagInfo } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { formatCompactRemoteTarget } from '@/modules/remote/remote-helpers'
import { partitionBranches } from '@/modules/workspace/branch-helpers'
import { formatRelativeTime } from '@/modules/workspace/commit-graph'
import {
  countRepoConfigOverrides,
  isIdentityMissing,
  isSigningKeyMissingWarning,
} from '@/modules/workspace/repo-config-helpers'
import { filterTags, formatTagTooltip } from '@/modules/workspace/tag-helpers'

export type WorkspaceViewId = 'changes' | 'history' | 'worktrees'

export interface SidebarProps {
  hasActiveRepo: boolean
  activeView: WorkspaceViewId
  changeCount?: number
  worktreeCount?: number
  branches?: readonly BranchInfo[]
  stashes?: readonly StashEntry[]
  hasLocalChanges?: boolean
  activeStashKey?: string | null
  tags?: readonly TagInfo[]
  remotes?: readonly RemoteInfo[]
  isDetached?: boolean
  activeWorktreePath?: string | null
  focusedBranchKey?: string | null
  onSelectView: (view: WorkspaceViewId) => void
  onFocusBranch?: (branch: BranchInfo) => void
  onRequestSwitchBranch?: (branch: BranchInfo) => void
  onRequestCreateBranch?: () => void
  onRequestCheckoutRemote?: (branch: BranchInfo) => void
  onOpenBranchMenu?: (
    branch: BranchInfo,
    clientX: number,
    clientY: number,
    triggerEl: HTMLElement | null,
  ) => void
  onInspectStash?: (entry: StashEntry) => void
  onRequestCreateStash?: () => void
  onOpenStashMenu?: (
    entry: StashEntry,
    clientX: number,
    clientY: number,
    triggerEl: HTMLElement | null,
  ) => void
  onFocusTag?: (tag: TagInfo) => void
  onRequestCreateTag?: () => void
  onOpenTagMenu?: (
    tag: TagInfo,
    clientX: number,
    clientY: number,
    triggerEl: HTMLElement | null,
  ) => void
  onOpenRemoteConfig?: (opts?: { mode?: 'list' | 'add' | 'edit'; remoteName?: string | null }) => void
  onOpenRemoteMenu?: (
    remote: RemoteInfo,
    clientX: number,
    clientY: number,
    triggerEl: HTMLElement | null,
  ) => void
  repoGitConfig?: RepoGitConfig | null
  onOpenRepoGitConfig?: () => void
  mobileOpen?: boolean
  onMobileClose?: () => void
}

function SidebarContent({
  hasActiveRepo,
  activeView,
  changeCount = 0,
  worktreeCount = 0,
  branches = [],
  stashes = [],
  hasLocalChanges = false,
  activeStashKey = null,
  tags = [],
  remotes = [],
  isDetached = false,
  activeWorktreePath = null,
  focusedBranchKey = null,
  onSelectView,
  onFocusBranch,
  onRequestSwitchBranch,
  onRequestCreateBranch,
  onRequestCheckoutRemote,
  onOpenBranchMenu,
  onInspectStash,
  onRequestCreateStash,
  onOpenStashMenu,
  onFocusTag,
  onRequestCreateTag,
  onOpenTagMenu,
  onOpenRemoteConfig,
  onOpenRemoteMenu,
  repoGitConfig = null,
  onOpenRepoGitConfig,
  showCloseButton = false,
  onClose,
}: Omit<SidebarProps, 'mobileOpen' | 'onMobileClose'> & {
  showCloseButton?: boolean
  onClose?: () => void
}) {
  const { locale, t } = useI18n()
  const shortcuts = useShortcuts()
  const [branchesCollapsed, setBranchesCollapsed] = useState(false)
  const [localBranchesCollapsed, setLocalBranchesCollapsed] = useState(false)
  const [remoteBranchesCollapsed, setRemoteBranchesCollapsed] = useState(false)
  const [stashesCollapsed, setStashesCollapsed] = useState(false)
  const [showAllStashes, setShowAllStashes] = useState(false)
  const [tagsCollapsed, setTagsCollapsed] = useState(false)
  const [remotesCollapsed, setRemotesCollapsed] = useState(false)
  const [tagQuery, setTagQuery] = useState('')
  const [showAllTags, setShowAllTags] = useState(false)

  const visibleStashes = useMemo(
    () => (showAllStashes ? stashes : stashes.slice(0, 15)),
    [showAllStashes, stashes],
  )
  const hasMoreStashes = stashes.length > 15

  const { local: localBranches, remote: remoteBranches } = useMemo(
    () => partitionBranches(branches),
    [branches],
  )

  const effectiveTagQuery = tags.length > 10 ? tagQuery : ''
  const filteredTags = useMemo(
    () => filterTags(tags, effectiveTagQuery),
    [tags, effectiveTagQuery],
  )
  const isTagFiltered = effectiveTagQuery.trim().length > 0
  const visibleTags = useMemo(
    () => (showAllTags || isTagFiltered ? filteredTags : filteredTags.slice(0, 20)),
    [filteredTags, isTagFiltered, showAllTags],
  )
  const hasMoreTags = !isTagFiltered && filteredTags.length > 20

  const viewItems: readonly {
    id: WorkspaceViewId
    label: string
    shortcutId: ShortcutId
    icon: typeof GitPullRequestDraft
    count?: number
  }[] = [
    {
      id: 'changes',
      label: t('shell.nav.changes'),
      shortcutId: 'viewChanges',
      icon: GitPullRequestDraft,
      count: changeCount > 0 ? changeCount : undefined,
    },
    {
      id: 'history',
      label: t('shell.nav.history'),
      shortcutId: 'viewHistory',
      icon: GitCommitHorizontal,
    },
    {
      id: 'worktrees',
      label: t('shell.nav.worktrees'),
      shortcutId: 'viewWorktrees',
      icon: FolderTree,
      count: worktreeCount > 1 ? worktreeCount : undefined,
    },
  ]

  return (
    <div className="flex h-full w-[var(--sidebar-width)] flex-col bg-[var(--bg)] select-none">
      {/* 窄屏抽屉头部：仅保留关闭按钮（桌面端由顶部仓库标签栏承载标题栏区域） */}
      {showCloseButton && onClose && (
        <div className="flex shrink-0 items-center justify-end px-3 pt-3">
          <Tooltip content={t('shell.sidebar.close')} side="left">
            <button
              type="button"
              onClick={onClose}
              aria-label={t('shell.sidebar.close')}
              className="focus-ring inline-flex h-8 w-8 items-center justify-center rounded-[var(--radius-sm)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <X className="h-4 w-4" strokeWidth={1.65} />
            </button>
          </Tooltip>
        </div>
      )}

      {/* 当前仓库范围：视图导航 + 分支树（仓库切换由顶部标签栏与总览台承担） */}
      <OverlayScrollArea
        as="nav"
        ariaLabel={t('shell.nav.ariaLabel')}
        viewportClassName="px-3 pb-4 pt-3"
        thumbInset={4}
      >
        <div className="space-y-5">
      {/* 主视图切换 */}
      <div className="space-y-1">
        <ul className="space-y-0.5" role="list">
          {viewItems.map((item) => {
            const Icon = item.icon
            const active = activeView === item.id
            const shortcutLabel = shortcuts.format(item.shortcutId)
            return (
              <li key={item.id}>
                <button
                  type="button"
                  onClick={() => {
                    onSelectView(item.id)
                    onClose?.()
                  }}
                  aria-current={active ? 'page' : undefined}
                  aria-label={
                    shortcutLabel
                      ? t('shell.nav.shortcutSuffix', {
                          label: item.label,
                          shortcut: shortcutLabel,
                        })
                      : item.label
                  }
                  className={cn(
                    'group focus-ring flex h-[34px] w-full items-center justify-between gap-2 rounded-[var(--radius-sm)] border px-2.5 text-left cursor-pointer',
                    'transition-[color,background-color,border-color] duration-150',
                    active
                      ? 'type-body-medium border-transparent bg-[var(--selected)] text-[var(--text-primary)]'
                      : 'type-body border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <Icon
                      aria-hidden="true"
                      strokeWidth={1.65}
                      className={cn(
                        'h-4 w-4 shrink-0 transition-[color] duration-150',
                        active
                          ? 'text-[var(--text-primary)]'
                          : 'text-[var(--text-tertiary)] group-hover:text-[var(--text-primary)]',
                      )}
                    />
                    <span className="truncate">{item.label}</span>
                  </span>

                  <span className="flex shrink-0 items-center gap-1.5">
                    {item.count !== undefined && (
                      <span className="type-meta-mono text-[var(--text-tertiary)]">
                        {item.count}
                      </span>
                    )}
                    {shortcutLabel && (
                      <Kbd className="opacity-0 transition-[opacity] duration-150 group-hover:opacity-100 group-focus-visible:opacity-100">
                        {shortcutLabel}
                      </Kbd>
                    )}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      </div>

      {/* 分支折叠树（已确认决策 1：本地 + 远程 + 右键 CRUD） */}
      {hasActiveRepo && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between px-2">
            <button
              type="button"
              onClick={() => setBranchesCollapsed((prev) => !prev)}
              aria-expanded={!branchesCollapsed}
              className="focus-ring inline-flex min-w-0 items-center gap-1 rounded-[var(--radius-xs)] px-1 py-0.5 text-left text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              {branchesCollapsed ? (
                <ChevronRight className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
              ) : (
                <ChevronDown className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
              )}
              <span className="type-meta truncate font-medium">
                {t('shell.sidebar.branchesTitle')}
              </span>
              <span className="type-meta-mono text-[var(--text-quaternary)]">
                {localBranches.length}
              </span>
            </button>

            {onRequestCreateBranch && (
              <Tooltip content={t('shell.sidebar.newBranchTooltip')} side="right">
                <button
                  type="button"
                  onClick={() => {
                    onRequestCreateBranch()
                    onClose?.()
                  }}
                  aria-label={t('shell.sidebar.newBranchTooltip')}
                  className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5" strokeWidth={1.65} />
                </button>
              </Tooltip>
            )}
          </div>

          {!branchesCollapsed && (
            localBranches.length === 0 && remoteBranches.length === 0 ? (
              <div className="px-3 py-1.5">
                <span className="type-meta text-[var(--text-quaternary)]">
                  {t('shell.sidebar.emptyBranches')}
                </span>
              </div>
            ) : (
              <div className="space-y-2 pl-1">
                {/* 本地分支 */}
                <div>
                  <button
                    type="button"
                    onClick={() => setLocalBranchesCollapsed((prev) => !prev)}
                    aria-expanded={!localBranchesCollapsed}
                    className="focus-ring flex w-full items-center justify-between rounded-[var(--radius-xs)] px-2 py-0.5 text-[var(--text-quaternary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-secondary)] cursor-pointer"
                  >
                    <span className="inline-flex items-center gap-1">
                      {localBranchesCollapsed ? (
                        <ChevronRight className="h-3 w-3 shrink-0" strokeWidth={1.65} />
                      ) : (
                        <ChevronDown className="h-3 w-3 shrink-0" strokeWidth={1.65} />
                      )}
                      <span className="type-meta">{t('shell.sidebar.localBranches')}</span>
                    </span>
                    <span className="type-meta-mono">{localBranches.length}</span>
                  </button>

                  {!localBranchesCollapsed && (
                    <ul className="mt-0.5 space-y-0.5" role="list">
                      {localBranches.map((branch) => {
                        const isCur = branch.isCurrent && !isDetached
                        const occupiedElsewhere = Boolean(
                          branch.worktreePath &&
                            activeWorktreePath &&
                            branch.worktreePath !== activeWorktreePath,
                        )
                        const isFocused = focusedBranchKey === `l:${branch.name}`
                        const branchTitle = isCur
                          ? t('shell.sidebar.currentBranchHint', { name: branch.name })
                          : occupiedElsewhere && branch.worktreePath
                            ? t('shell.sidebar.branchWtClickHint', {
                                name: branch.name,
                                path: branch.worktreePath,
                              })
                            : t('shell.sidebar.branchClickHint', { name: branch.name })

                        return (
                          <li key={`sb-l:${branch.name}`} className="group relative flex items-center">
                            <button
                              type="button"
                              aria-haspopup="menu"
                              aria-current={isCur ? 'true' : undefined}
                              title={branchTitle}
                              onClick={(event) => {
                                if (event.detail > 1) return
                                onFocusBranch?.(branch)
                                onClose?.()
                              }}
                              onDoubleClick={(event) => {
                                event.preventDefault()
                                if (isCur) return
                                onRequestSwitchBranch?.(branch)
                                onClose?.()
                              }}
                              onKeyDown={(event) => {
                                if (event.shiftKey && event.key === 'F10') {
                                  event.preventDefault()
                                  const rect = event.currentTarget.getBoundingClientRect()
                                  onOpenBranchMenu?.(
                                    branch,
                                    rect.right + 4,
                                    rect.bottom + 4,
                                    event.currentTarget,
                                  )
                                }
                              }}
                              onContextMenu={(event) => {
                                event.preventDefault()
                                event.stopPropagation()
                                onOpenBranchMenu?.(
                                  branch,
                                  event.clientX,
                                  event.clientY,
                                  event.currentTarget,
                                )
                              }}
                              className={cn(
                                'focus-ring flex min-h-7 w-full items-start justify-between gap-1.5 rounded-[var(--radius-xs)] border border-transparent px-2 py-1 pr-7 text-left cursor-pointer',
                                'transition-[color,background-color,border-color] duration-150',
                                isFocused
                                  ? 'bg-[var(--selected)] text-[var(--text-primary)]'
                                  : isCur
                                    ? 'bg-transparent text-[var(--text-primary)] hover:bg-[var(--surface-hover)]'
                                    : 'bg-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                              )}
                            >
                              <span className="flex min-w-0 flex-1 items-start gap-1.5">
                                {isCur ? (
                                  <Check
                                    aria-hidden="true"
                                    className="mt-[3px] h-3.5 w-3.5 shrink-0 text-[var(--text-primary)]"
                                    strokeWidth={1.8}
                                  />
                                ) : (
                                  <GitBranch
                                    aria-hidden="true"
                                    className="mt-[3px] h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                                    strokeWidth={1.65}
                                  />
                                )}
                                <span
                                  className={cn(
                                    'type-compact min-w-0 flex-1 font-mono [overflow-wrap:anywhere]',
                                    isCur && 'font-medium',
                                  )}
                                >
                                  {branch.name}
                                </span>
                              </span>

                              <span className="mt-[1px] flex shrink-0 items-center gap-1">
                                {occupiedElsewhere && (
                                  <span className="type-badge rounded-[var(--radius-2xs)] border border-[var(--border)] px-1 text-[var(--text-tertiary)]">
                                    WT
                                  </span>
                                )}
                                {(branch.ahead > 0 || branch.behind > 0) && (
                                  <span className="type-meta-mono text-[var(--text-tertiary)]">
                                    {branch.ahead > 0 ? `↑${branch.ahead}` : ''}
                                    {branch.behind > 0 ? `↓${branch.behind}` : ''}
                                  </span>
                                )}
                              </span>
                            </button>

                            <Tooltip
                              content={t('shell.sidebar.branchActionsAria', {
                                name: branch.name,
                              })}
                              side="right"
                            >
                              <button
                                type="button"
                                aria-haspopup="menu"
                                aria-label={t('shell.sidebar.branchActionsAria', {
                                  name: branch.name,
                                })}
                                onClick={(event) => {
                                  event.stopPropagation()
                                  const rect = event.currentTarget.getBoundingClientRect()
                                  onOpenBranchMenu?.(
                                    branch,
                                    rect.right + 4,
                                    rect.bottom + 4,
                                    event.currentTarget,
                                  )
                                }}
                                className="focus-ring absolute right-1 top-1 inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] opacity-0 transition-[opacity,color,background-color] duration-150 hover:bg-[var(--surface)] hover:text-[var(--text-primary)] group-hover:opacity-100 focus-visible:opacity-100 cursor-pointer"
                              >
                                <MoreHorizontal className="h-3.5 w-3.5" strokeWidth={1.7} />
                              </button>
                            </Tooltip>
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </div>

                {/* 远程分支 */}
                {remoteBranches.length > 0 && (
                  <div>
                    <button
                      type="button"
                      onClick={() => setRemoteBranchesCollapsed((prev) => !prev)}
                      aria-expanded={!remoteBranchesCollapsed}
                      className="focus-ring flex w-full items-center justify-between rounded-[var(--radius-xs)] px-2 py-0.5 text-[var(--text-quaternary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-secondary)] cursor-pointer"
                    >
                      <span className="inline-flex items-center gap-1">
                        {remoteBranchesCollapsed ? (
                          <ChevronRight className="h-3 w-3 shrink-0" strokeWidth={1.65} />
                        ) : (
                          <ChevronDown className="h-3 w-3 shrink-0" strokeWidth={1.65} />
                        )}
                        <span className="type-meta">{t('shell.sidebar.remoteBranches')}</span>
                      </span>
                      <span className="type-meta-mono">{remoteBranches.length}</span>
                    </button>

                    {!remoteBranchesCollapsed && (
                      <ul className="mt-0.5 space-y-0.5" role="list">
                        {remoteBranches.map((branch) => {
                          const isFocused = focusedBranchKey === `r:${branch.name}`
                          return (
                            <li key={`sb-r:${branch.name}`} className="group relative flex items-center">
                              <button
                                type="button"
                                aria-haspopup="menu"
                                title={t('shell.sidebar.remoteBranchClickHint', {
                                  name: branch.name,
                                })}
                                onClick={(event) => {
                                  if (event.detail > 1) return
                                  onFocusBranch?.(branch)
                                  onClose?.()
                                }}
                                onDoubleClick={(event) => {
                                  event.preventDefault()
                                  onRequestCheckoutRemote?.(branch)
                                  onClose?.()
                                }}
                                onKeyDown={(event) => {
                                  if (event.shiftKey && event.key === 'F10') {
                                    event.preventDefault()
                                    const rect = event.currentTarget.getBoundingClientRect()
                                    onOpenBranchMenu?.(
                                      branch,
                                      rect.right + 4,
                                      rect.bottom + 4,
                                      event.currentTarget,
                                    )
                                  }
                                }}
                                onContextMenu={(event) => {
                                  event.preventDefault()
                                  event.stopPropagation()
                                  onOpenBranchMenu?.(
                                    branch,
                                    event.clientX,
                                    event.clientY,
                                    event.currentTarget,
                                  )
                                }}
                                className={cn(
                                  'focus-ring flex min-h-7 w-full items-start gap-1.5 rounded-[var(--radius-xs)] border border-transparent px-2 py-1 pr-7 text-left transition-[color,background-color] duration-150 cursor-pointer',
                                  isFocused
                                    ? 'bg-[var(--selected)] text-[var(--text-primary)]'
                                    : 'text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                                )}
                              >
                                <Cloud
                                  aria-hidden="true"
                                  className="mt-[3px] h-3.5 w-3.5 shrink-0"
                                  strokeWidth={1.65}
                                />
                                <span className="type-compact min-w-0 flex-1 font-mono [overflow-wrap:anywhere]">
                                  {branch.name}
                                </span>
                              </button>

                              <Tooltip
                                content={t('shell.sidebar.branchActionsAria', {
                                  name: branch.name,
                                })}
                                side="right"
                              >
                                <button
                                  type="button"
                                  aria-haspopup="menu"
                                  aria-label={t('shell.sidebar.branchActionsAria', {
                                    name: branch.name,
                                  })}
                                  onClick={(event) => {
                                    event.stopPropagation()
                                    const rect = event.currentTarget.getBoundingClientRect()
                                    onOpenBranchMenu?.(
                                      branch,
                                      rect.right + 4,
                                      rect.bottom + 4,
                                      event.currentTarget,
                                    )
                                  }}
                                  className="focus-ring absolute right-1 top-1 inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] opacity-0 transition-[opacity,color,background-color] duration-150 hover:bg-[var(--surface)] hover:text-[var(--text-primary)] group-hover:opacity-100 focus-visible:opacity-100 cursor-pointer"
                                >
                                  <MoreHorizontal className="h-3.5 w-3.5" strokeWidth={1.7} />
                                </button>
                              </Tooltip>
                            </li>
                          )
                        })}
                      </ul>
                    )}
                  </div>
                )}
              </div>
            )
          )}
        </div>
      )}

      {/* 储藏折叠树 */}
      {hasActiveRepo && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between px-2">
            <button
              type="button"
              onClick={() => setStashesCollapsed((prev) => !prev)}
              aria-expanded={!stashesCollapsed}
              className="focus-ring inline-flex min-w-0 items-center gap-1 rounded-[var(--radius-xs)] px-1 py-0.5 text-left text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              {stashesCollapsed ? (
                <ChevronRight className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
              ) : (
                <ChevronDown className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
              )}
              <span className="type-meta truncate font-medium">
                {t('shell.sidebar.stashesTitle')}
              </span>
              <span className="type-meta-mono text-[var(--text-quaternary)]">
                {stashes.length}
              </span>
            </button>

            {onRequestCreateStash && (
              <Tooltip
                content={
                  hasLocalChanges
                    ? t('shell.sidebar.newStashTooltip')
                    : t('shell.sidebar.newStashDisabledTooltip')
                }
                side="right"
              >
                <button
                  type="button"
                  disabled={!hasLocalChanges}
                  onClick={() => {
                    onRequestCreateStash()
                    onClose?.()
                  }}
                  aria-label={t('shell.sidebar.newStashTooltip')}
                  className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5" strokeWidth={1.65} />
                </button>
              </Tooltip>
            )}
          </div>

          {!stashesCollapsed && (
            stashes.length === 0 ? (
              <div className="px-3 py-1.5">
                <span className="type-meta text-[var(--text-quaternary)]">
                  {t('shell.sidebar.emptyStashes')}
                </span>
              </div>
            ) : (
              <div className="space-y-1 pl-1">
                <ul className="space-y-0.5" role="list">
                  {visibleStashes.map((entry) => {
                    const entryKey = entry.hash || entry.reference
                    const isActive = activeStashKey === entryKey
                    return (
                      <li key={`sb-s:${entryKey}`} className="group relative flex items-center">
                        <button
                          type="button"
                          title={`${entry.reference} · ${entry.message}`}
                          aria-haspopup="menu"
                          onClick={() => {
                            onInspectStash?.(entry)
                            onClose?.()
                          }}
                          onKeyDown={(event) => {
                            if (event.shiftKey && event.key === 'F10') {
                              event.preventDefault()
                              const rect = event.currentTarget.getBoundingClientRect()
                              onOpenStashMenu?.(
                                entry,
                                rect.right + 4,
                                rect.bottom + 4,
                                event.currentTarget,
                              )
                            }
                          }}
                          onContextMenu={(event) => {
                            event.preventDefault()
                            event.stopPropagation()
                            onOpenStashMenu?.(
                              entry,
                              event.clientX,
                              event.clientY,
                              event.currentTarget,
                            )
                          }}
                          className={cn(
                            'focus-ring flex min-h-7 w-full items-start gap-1.5 rounded-[var(--radius-xs)] border border-transparent px-2 py-1 pr-7 text-left transition-[color,background-color,border-color] duration-150 cursor-pointer',
                            isActive
                              ? 'bg-[var(--selected)] text-[var(--text-primary)]'
                              : 'bg-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                          )}
                        >
                          <Archive
                            aria-hidden="true"
                            className="mt-[3px] h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                            strokeWidth={1.65}
                          />
                          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span className="type-compact truncate text-[var(--text-primary)]">
                              {entry.message}
                            </span>
                            <span className="type-meta-mono flex items-center gap-1 truncate text-[var(--text-quaternary)]">
                              <span className="truncate">{entry.branch || entry.reference}</span>
                              {entry.createdAt > 0 && (
                                <span className="shrink-0">
                                  · {formatRelativeTime(entry.createdAt, locale)}
                                </span>
                              )}
                            </span>
                          </span>
                        </button>

                        <Tooltip
                          content={t('shell.sidebar.stashActionsAria', {
                            name: entry.reference,
                          })}
                          side="right"
                        >
                          <button
                            type="button"
                            aria-haspopup="menu"
                            aria-label={t('shell.sidebar.stashActionsAria', {
                              name: entry.reference,
                            })}
                            onClick={(event) => {
                              event.stopPropagation()
                              const rect = event.currentTarget.getBoundingClientRect()
                              onOpenStashMenu?.(
                                entry,
                                rect.right + 4,
                                rect.bottom + 4,
                                event.currentTarget,
                              )
                            }}
                            className="focus-ring absolute right-1 top-1 inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] opacity-0 transition-[opacity,color,background-color] duration-150 hover:bg-[var(--surface)] hover:text-[var(--text-primary)] group-hover:opacity-100 focus-visible:opacity-100 cursor-pointer"
                          >
                            <MoreHorizontal className="h-3.5 w-3.5" strokeWidth={1.7} />
                          </button>
                        </Tooltip>
                      </li>
                    )
                  })}
                </ul>

                {hasMoreStashes && (
                  <button
                    type="button"
                    onClick={() => setShowAllStashes((prev) => !prev)}
                    className="focus-ring type-meta w-full rounded-[var(--radius-xs)] px-2 py-1 text-left text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    {showAllStashes
                      ? t('shell.sidebar.collapseStashesList')
                      : t('shell.sidebar.showAllStashes', { count: stashes.length })}
                  </button>
                )}
              </div>
            )
          )}
        </div>
      )}

      {/* 标签折叠树 */}
      {hasActiveRepo && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between px-2">
            <button
              type="button"
              onClick={() => setTagsCollapsed((prev) => !prev)}
              aria-expanded={!tagsCollapsed}
              className="focus-ring inline-flex min-w-0 items-center gap-1 rounded-[var(--radius-xs)] px-1 py-0.5 text-left text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              {tagsCollapsed ? (
                <ChevronRight className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
              ) : (
                <ChevronDown className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
              )}
              <span className="type-meta truncate font-medium">
                {t('shell.sidebar.tagsTitle')}
              </span>
              <span className="type-meta-mono text-[var(--text-quaternary)]">
                {tags.length}
              </span>
            </button>

            {onRequestCreateTag && (
              <Tooltip content={t('shell.sidebar.newTagTooltip')} side="right">
                <button
                  type="button"
                  onClick={() => {
                    onRequestCreateTag()
                    onClose?.()
                  }}
                  aria-label={t('shell.sidebar.newTagTooltip')}
                  className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5" strokeWidth={1.65} />
                </button>
              </Tooltip>
            )}
          </div>

          {!tagsCollapsed && (
            tags.length === 0 ? (
              <div className="px-3 py-1.5">
                <span className="type-meta text-[var(--text-quaternary)]">
                  {t('shell.sidebar.emptyTags')}
                </span>
              </div>
            ) : (
              <div className="space-y-1.5 pl-1">
                {tags.length > 10 && (
                  <div className="px-1">
                    <div className="flex h-7 items-center gap-1.5 rounded-[var(--radius-xs)] border border-[var(--border)] bg-[var(--surface)] px-2 focus-within:border-[var(--border-hover)]">
                      <Search
                        aria-hidden="true"
                        className="h-3 w-3 shrink-0 text-[var(--text-tertiary)]"
                        strokeWidth={1.65}
                      />
                      <input
                        type="text"
                        value={tagQuery}
                        onChange={(event) => setTagQuery(event.target.value)}
                        placeholder={t('shell.sidebar.filterTagsPlaceholder')}
                        aria-label={t('shell.sidebar.filterTagsPlaceholder')}
                        className="type-meta w-full min-w-0 bg-transparent text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)] outline-none"
                      />
                      {tagQuery && (
                        <button
                          type="button"
                          onClick={() => setTagQuery('')}
                          aria-label={t('shell.sidebar.clearTagFilter')}
                          className="focus-ring inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[var(--radius-2xs)] text-[var(--text-tertiary)] hover:text-[var(--text-primary)] cursor-pointer"
                        >
                          <X className="h-3 w-3" strokeWidth={1.75} />
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {visibleTags.length === 0 ? (
                  <div className="px-2 py-1.5">
                    <span className="type-meta text-[var(--text-quaternary)]">
                      {t('shell.sidebar.noMatchingTags')}
                    </span>
                  </div>
                ) : (
                  <ul className="space-y-0.5" role="list">
                    {visibleTags.map((tag) => (
                      <li key={`sb-t:${tag.name}`} className="group relative flex items-center">
                        <button
                          type="button"
                          title={formatTagTooltip(tag)}
                          aria-haspopup="menu"
                          onClick={() => {
                            onFocusTag?.(tag)
                            onClose?.()
                          }}
                          onKeyDown={(event) => {
                            if (event.shiftKey && event.key === 'F10') {
                              event.preventDefault()
                              const rect = event.currentTarget.getBoundingClientRect()
                              onOpenTagMenu?.(
                                tag,
                                rect.right + 4,
                                rect.bottom + 4,
                                event.currentTarget,
                              )
                            }
                          }}
                          onContextMenu={(event) => {
                            event.preventDefault()
                            event.stopPropagation()
                            onOpenTagMenu?.(
                              tag,
                              event.clientX,
                              event.clientY,
                              event.currentTarget,
                            )
                          }}
                          className="focus-ring flex min-h-7 w-full items-start justify-between gap-1.5 rounded-[var(--radius-xs)] border border-transparent bg-transparent px-2 py-1 pr-7 text-left text-[var(--text-secondary)] transition-[color,background-color,border-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                        >
                          <span className="flex min-w-0 flex-1 items-start gap-1.5">
                            <Tag
                              aria-hidden="true"
                              className="mt-[3px] h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                              strokeWidth={1.65}
                            />
                            <span className="type-compact min-w-0 flex-1 font-mono [overflow-wrap:anywhere]">
                              {tag.name}
                            </span>
                          </span>

                          {tag.shortHash && (
                            <span className="mt-[1px] shrink-0 type-meta-mono text-[var(--text-quaternary)]">
                              {tag.shortHash}
                            </span>
                          )}
                        </button>

                        <Tooltip
                          content={t('shell.sidebar.tagActionsAria', {
                            name: tag.name,
                          })}
                          side="right"
                        >
                          <button
                            type="button"
                            aria-haspopup="menu"
                            aria-label={t('shell.sidebar.tagActionsAria', {
                              name: tag.name,
                            })}
                            onClick={(event) => {
                              event.stopPropagation()
                              const rect = event.currentTarget.getBoundingClientRect()
                              onOpenTagMenu?.(
                                tag,
                                rect.right + 4,
                                rect.bottom + 4,
                                event.currentTarget,
                              )
                            }}
                            className="focus-ring absolute right-1 top-1 inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] opacity-0 transition-[opacity,color,background-color] duration-150 hover:bg-[var(--surface)] hover:text-[var(--text-primary)] group-hover:opacity-100 focus-visible:opacity-100 cursor-pointer"
                          >
                            <MoreHorizontal className="h-3.5 w-3.5" strokeWidth={1.7} />
                          </button>
                        </Tooltip>
                      </li>
                    ))}
                  </ul>
                )}

                {hasMoreTags && (
                  <button
                    type="button"
                    onClick={() => setShowAllTags((prev) => !prev)}
                    className="focus-ring type-meta w-full rounded-[var(--radius-xs)] px-2 py-1 text-left text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    {showAllTags
                      ? t('shell.sidebar.collapseTagsList')
                      : t('shell.sidebar.showAllTags', { count: filteredTags.length })}
                  </button>
                )}
              </div>
            )
          )}
        </div>
      )}

      {/* 远端折叠树 */}
      {hasActiveRepo && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between px-2">
            <button
              type="button"
              onClick={() => setRemotesCollapsed((prev) => !prev)}
              aria-expanded={!remotesCollapsed}
              className="focus-ring inline-flex min-w-0 items-center gap-1 rounded-[var(--radius-xs)] px-1 py-0.5 text-left text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              {remotesCollapsed ? (
                <ChevronRight className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
              ) : (
                <ChevronDown className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
              )}
              <span className="type-meta truncate font-medium">
                {t('shell.sidebar.remotesTitle')}
              </span>
              <span className="type-meta-mono text-[var(--text-quaternary)]">
                {remotes.length}
              </span>
            </button>

            {onOpenRemoteConfig && (
              <Tooltip content={t('shell.sidebar.addRemoteTooltip')} side="right">
                <button
                  type="button"
                  onClick={() => {
                    onOpenRemoteConfig({ mode: 'add' })
                    onClose?.()
                  }}
                  aria-label={t('shell.sidebar.addRemoteTooltip')}
                  className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5" strokeWidth={1.65} />
                </button>
              </Tooltip>
            )}
          </div>

          {!remotesCollapsed && (
            remotes.length === 0 ? (
              onOpenRemoteConfig ? (
                <button
                  type="button"
                  onClick={() => {
                    onOpenRemoteConfig({ mode: 'add' })
                    onClose?.()
                  }}
                  className="focus-ring type-meta mx-1 flex w-[calc(100%-0.5rem)] cursor-pointer items-center gap-1.5 rounded-[var(--radius-xs)] px-2 py-1.5 text-left text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                >
                  <Cloud className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
                  <span className="truncate">{t('shell.sidebar.emptyRemotesAction')}</span>
                </button>
              ) : (
                <div className="px-3 py-1.5">
                  <span className="type-meta text-[var(--text-quaternary)]">
                    {t('shell.sidebar.emptyRemotesAction')}
                  </span>
                </div>
              )
            ) : (
              <ul className="space-y-0.5 pl-1" role="list">
                {remotes.map((remote) => {
                  const targetDisplay = formatCompactRemoteTarget(remote)
                  return (
                    <li key={`sb-r:${remote.name}`} className="group relative flex items-center">
                      <button
                        type="button"
                        title={`${remote.name} (${remote.fetchUrl})`}
                        aria-haspopup="menu"
                        onClick={() => {
                          onOpenRemoteConfig?.({ mode: 'edit', remoteName: remote.name })
                          onClose?.()
                        }}
                        onKeyDown={(event) => {
                          if (event.shiftKey && event.key === 'F10') {
                            event.preventDefault()
                            const rect = event.currentTarget.getBoundingClientRect()
                            onOpenRemoteMenu?.(
                              remote,
                              rect.right + 4,
                              rect.bottom + 4,
                              event.currentTarget,
                            )
                          }
                        }}
                        onContextMenu={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          onOpenRemoteMenu?.(
                            remote,
                            event.clientX,
                            event.clientY,
                            event.currentTarget,
                          )
                        }}
                        className="focus-ring flex min-h-7 w-full items-start justify-between gap-1.5 rounded-[var(--radius-xs)] border border-transparent bg-transparent px-2 py-1 pr-7 text-left text-[var(--text-secondary)] transition-[color,background-color,border-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                      >
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <Cloud
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                              strokeWidth={1.65}
                            />
                            <span className="type-compact min-w-0 truncate font-mono text-[var(--text-primary)]">
                              {remote.name}
                            </span>
                            {remote.isDefault && (
                              <span className="type-badge shrink-0 rounded-[var(--radius-xs)] border border-[var(--border)] bg-[var(--surface)] px-1 text-[var(--text-tertiary)]">
                                {t('shell.sidebar.remoteDefaultBadge')}
                              </span>
                            )}
                          </span>
                          <span className="type-meta-mono truncate pl-5 text-[var(--text-quaternary)]">
                            {targetDisplay}
                          </span>
                        </span>
                      </button>

                      <Tooltip
                        content={t('shell.sidebar.remoteActionsAria', { name: remote.name })}
                        side="right"
                      >
                        <button
                          type="button"
                          aria-haspopup="menu"
                          aria-label={t('shell.sidebar.remoteActionsAria', {
                            name: remote.name,
                          })}
                          onClick={(event) => {
                            event.stopPropagation()
                            const rect = event.currentTarget.getBoundingClientRect()
                            onOpenRemoteMenu?.(
                              remote,
                              rect.right + 4,
                              rect.bottom + 4,
                              event.currentTarget,
                            )
                          }}
                          className="focus-ring absolute right-1 top-1 inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] opacity-0 transition-[opacity,color,background-color] duration-150 hover:bg-[var(--surface)] hover:text-[var(--text-primary)] group-hover:opacity-100 focus-visible:opacity-100 cursor-pointer"
                        >
                          <MoreHorizontal className="h-3.5 w-3.5" strokeWidth={1.7} />
                        </button>
                      </Tooltip>
                    </li>
                  )
                })}
              </ul>
            )
          )}
        </div>
      )}
        </div>
      </OverlayScrollArea>

      {hasActiveRepo && onOpenRepoGitConfig && (() => {
        const effName = repoGitConfig?.userName.effective?.trim() ?? ''
        const effEmail = repoGitConfig?.userEmail.effective?.trim() ?? ''
        const missingIdentity = Boolean(repoGitConfig) && isIdentityMissing(effName, effEmail)
        const missingKey = Boolean(
          repoGitConfig &&
            isSigningKeyMissingWarning(
              repoGitConfig.commitGpgsign.effective ?? '',
              repoGitConfig,
            ),
        )
        const overrideCount = countRepoConfigOverrides(repoGitConfig)
        const authorSummary = repoGitConfig
          ? !effName && !effEmail
            ? t('repoConfig.sidebarMissingIdentityDetail')
            : `${effName || t('repoConfig.authorUnnamed')} · ${effEmail || t('repoConfig.authorNoEmail')}`
          : t('repoConfig.loading')

        return (
          <div className="shrink-0 border-t border-[var(--border-subtle)] px-3 py-2.5">
            <button
              type="button"
              aria-label={t('repoConfig.sidebarCardAria')}
              title={authorSummary}
              onClick={() => {
                onOpenRepoGitConfig()
                onClose?.()
              }}
              className={cn(
                'focus-ring flex w-full cursor-pointer flex-col gap-1 rounded-[var(--radius-sm)] border px-2.5 py-2 text-left transition-[color,background-color,border-color] duration-150 hover:bg-[var(--surface-hover)]',
                missingIdentity || missingKey
                  ? 'border-[var(--warning-border)] bg-[var(--warning-soft)]'
                  : overrideCount > 0
                    ? 'border-[var(--info-border)] bg-[var(--surface)]'
                    : 'border-[var(--border)] bg-[var(--surface)]',
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex min-w-0 items-center gap-1.5 text-[var(--text-primary)]">
                  <SlidersHorizontal
                    aria-hidden="true"
                    className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                    strokeWidth={1.65}
                  />
                  <span className="type-compact-medium truncate">
                    {t('repoConfig.title')}
                  </span>
                </span>

                {repoGitConfig && (
                  <CapsuleBadge
                    variant={
                      missingIdentity || missingKey
                        ? 'warning'
                        : overrideCount > 0
                          ? 'info'
                          : 'subtle'
                    }
                  >
                    {missingIdentity
                      ? t('repoConfig.sidebarMissingIdentity')
                      : missingKey
                        ? t('repoConfig.sidebarMissingKey')
                        : overrideCount > 0
                          ? t('repoConfig.overrideCountBadge', { count: overrideCount })
                          : t('repoConfig.inheritAllBadge')}
                  </CapsuleBadge>
                )}
              </div>

              <span className="type-meta-mono truncate text-[var(--text-tertiary)]">
                {authorSummary}
              </span>
            </button>
          </div>
        )
      })()}
    </div>
  )
}

export function Sidebar({ mobileOpen = false, onMobileClose, ...contentProps }: SidebarProps) {
  return (
    <>
      {/* 桌面端固定 232px 左侧栏 */}
      <aside className="hidden h-full shrink-0 border-r border-[var(--border-subtle)] md:block">
        <SidebarContent {...contentProps} />
      </aside>

      {/* 窄屏抽屉侧栏（MW-L1） */}
      {mobileOpen && (
        <div className="fixed inset-0 z-40 flex md:hidden">
          <div
            onClick={onMobileClose}
            aria-hidden="true"
            className="fixed inset-0 bg-[var(--overlay-backdrop)] backdrop-blur-[6px]"
          />
          <aside className="relative z-10 h-full border-r border-[var(--border)] bg-[var(--bg)] shadow-[var(--shadow-elevated)]">
            <SidebarContent {...contentProps} showCloseButton onClose={onMobileClose} />
          </aside>
        </div>
      )}
    </>
  )
}
