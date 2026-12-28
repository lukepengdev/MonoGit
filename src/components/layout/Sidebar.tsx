import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import {
  Archive,
  BarChart3,
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  FolderTree,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequestDraft,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  SlidersHorizontal,
  Tag,
  X,
} from 'lucide-react'
import {
  CapsuleBadge,
  OverlayScrollArea,
  Tooltip,
  useFloatingPopover,
  type PopoverAlign,
  type PopoverSide,
} from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import { appendShortcutHint, useShortcuts, type ShortcutId } from '@/lib/shortcuts'
import type { BranchInfo, RemoteInfo, RepoGitConfig, StashEntry, TagInfo } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { formatCompactRemoteTarget } from '@/modules/remote/remote-helpers'
import {
  BranchPopover,
  type ActiveBranchMenuInfo,
} from '@/modules/workspace/BranchPopover'
import { partitionBranches } from '@/modules/workspace/branch-helpers'
import { formatRelativeTime } from '@/modules/workspace/commit-graph'
import {
  countRepoConfigOverrides,
  isIdentityMissing,
  isSigningKeyMissingWarning,
} from '@/modules/workspace/repo-config-helpers'
import { filterTags, formatTagTooltip } from '@/modules/workspace/tag-helpers'
import {
  resolveBranchSectionState,
  splitRemoteBranchDisplay,
  type BranchListTab,
} from './sidebar-prefs'

export type WorkspaceViewId = 'changes' | 'history' | 'worktrees' | 'insights'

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
  collapsed?: boolean
  onToggleCollapse?: () => void
  repoName?: string | null
  branchLabel?: string | null
  loadingBranches?: boolean
  mutating?: boolean
  onOpenBranchPopover?: () => void
  onCreateBranchQuick?: (name: string) => Promise<boolean>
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
    onAction?: () => void,
  ) => void
  activeBranchMenu?: ActiveBranchMenuInfo | null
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

const MENU_ITEM_CLASS =
  'type-compact focus-ring flex h-8 w-full cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--text-primary)] transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-40'

function useMenuKeyboardNav(open: boolean, panelRef: React.RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    if (!open) return
    const timer = window.setTimeout(() => {
      panelRef.current
        ?.querySelector<HTMLButtonElement>('[role="menuitem"]:not([disabled])')
        ?.focus()
    }, 0)

    const handleKeyDown = (event: KeyboardEvent) => {
      const panel = panelRef.current
      if (!panel) return
      const items = Array.from(
        panel.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])'),
      )
      if (items.length === 0) return
      const idx = items.indexOf(document.activeElement as HTMLButtonElement)
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        items[(idx + 1) % items.length]?.focus()
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        items[(idx - 1 + items.length) % items.length]?.focus()
      } else if (event.key === 'Home') {
        event.preventDefault()
        items[0]?.focus()
      } else if (event.key === 'End') {
        event.preventDefault()
        items[items.length - 1]?.focus()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [open, panelRef])
}

interface SidebarSectionHeaderProps {
  title: string
  count: number
  collapsed: boolean
  onToggle: () => void
  addTooltip?: string
  onAdd?: () => void
  addDisabled?: boolean
}

function SidebarSectionHeader({
  title,
  count,
  collapsed,
  onToggle,
  addTooltip,
  onAdd,
  addDisabled = false,
}: SidebarSectionHeaderProps) {
  return (
    <div className="group flex h-7 items-center justify-between gap-1 rounded-[var(--radius-xs)] px-2.5 transition-[background-color] duration-150 hover:bg-[var(--surface-hover)]">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={!collapsed}
        className="focus-ring inline-flex min-w-0 flex-1 items-center gap-1.5 rounded-[var(--radius-xs)] py-0.5 text-left text-[var(--text-tertiary)] transition-[color] duration-150 hover:text-[var(--text-primary)] cursor-pointer"
      >
        {collapsed ? (
          <ChevronRight className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
        ) : (
          <ChevronDown className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
        )}
        <span className="type-meta truncate font-medium">{title}</span>
      </button>

      <div className="flex shrink-0 items-center gap-1">
        {onAdd && addTooltip && (
          <Tooltip content={addTooltip} side="right">
            <button
              type="button"
              disabled={addDisabled}
              onClick={onAdd}
              aria-label={addTooltip}
              className="focus-ring inline-flex h-5 w-5 items-center justify-center rounded-[var(--radius-2xs)] text-[var(--text-tertiary)] opacity-0 transition-[opacity,color,background-color] duration-150 hover:bg-[var(--surface)] hover:text-[var(--text-primary)] group-hover:opacity-100 focus-visible:opacity-100 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
            >
              <Plus className="h-3 w-3" strokeWidth={1.75} />
            </button>
          </Tooltip>
        )}
        <span className="type-meta-mono min-w-[14px] text-right text-[var(--text-tertiary)]">
          {count}
        </span>
      </div>
    </div>
  )
}

interface QuickCreatePopoverProps {
  preferredSide: PopoverSide
  align: PopoverAlign
  hasLocalChanges: boolean
  onRequestCreateBranch?: () => void
  onRequestCreateStash?: () => void
  onRequestCreateTag?: () => void
  onOpenRemoteConfig?: (opts?: { mode?: 'list' | 'add' | 'edit'; remoteName?: string | null }) => void
  onAfterAction?: () => void
  renderTrigger: (ctx: {
    triggerRef: React.RefObject<HTMLButtonElement>
    open: boolean
    onToggle: () => void
  }) => ReactNode
}

function QuickCreatePopover({
  preferredSide,
  align,
  hasLocalChanges,
  onRequestCreateBranch,
  onRequestCreateStash,
  onRequestCreateTag,
  onOpenRemoteConfig,
  onAfterAction,
  renderTrigger,
}: QuickCreatePopoverProps) {
  const { t } = useI18n()
  const reducedMotion = useReducedMotion()
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  const handleClose = useCallback((restoreFocus: boolean) => {
    setOpen(false)
    if (restoreFocus) triggerRef.current?.focus()
  }, [])

  const position = useFloatingPopover({
    open,
    onClose: handleClose,
    triggerRef,
    panelRef,
    align,
    preferredSide,
    sideOffset: 6,
    preferredWidth: 212,
    estimatedHeight: 148,
  })

  useMenuKeyboardNav(open, panelRef)

  const runAction = (fn: () => void) => {
    setOpen(false)
    fn()
    onAfterAction?.()
  }

  const menuTree = (
    <AnimatePresence>
      {open && (
        <motion.div
          ref={panelRef}
          role="menu"
          aria-label={t('shell.sidebar.quickCreateAria')}
          initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
          animate={reducedMotion ? { opacity: 1 } : { opacity: 1, scale: 1 }}
          exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
          transition={reducedMotion ? motionTransitions.reduced : motionTransitions.springSnappy}
          style={{
            top: position?.top ?? 0,
            left: position?.left ?? 0,
            maxWidth: position?.maxWidth,
            maxHeight: position?.maxHeight,
            transformOrigin: position?.transformOrigin ?? '0% 100%',
            visibility: position ? 'visible' : 'hidden',
          }}
          className="fixed z-[70] w-[212px] overflow-y-auto overscroll-contain rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] p-1 shadow-[var(--shadow-elevated)] outline-none select-none"
        >
          {onRequestCreateBranch && (
            <button
              type="button"
              role="menuitem"
              onClick={() => runAction(onRequestCreateBranch)}
              className={MENU_ITEM_CLASS}
            >
              <GitBranch aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" strokeWidth={1.65} />
              <span className="truncate">{t('shell.sidebar.newBranchTooltip')}</span>
            </button>
          )}
          {onRequestCreateStash && (
            <button
              type="button"
              role="menuitem"
              disabled={!hasLocalChanges}
              title={
                hasLocalChanges
                  ? t('shell.sidebar.newStashTooltip')
                  : t('shell.sidebar.newStashDisabledTooltip')
              }
              onClick={() => runAction(onRequestCreateStash)}
              className={MENU_ITEM_CLASS}
            >
              <Archive aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" strokeWidth={1.65} />
              <span className="truncate">{t('shell.sidebar.newStashTooltip')}</span>
            </button>
          )}
          {onRequestCreateTag && (
            <button
              type="button"
              role="menuitem"
              onClick={() => runAction(onRequestCreateTag)}
              className={MENU_ITEM_CLASS}
            >
              <Tag aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" strokeWidth={1.65} />
              <span className="truncate">{t('shell.sidebar.newTagTooltip')}</span>
            </button>
          )}
          {onOpenRemoteConfig && (
            <button
              type="button"
              role="menuitem"
              onClick={() => runAction(() => onOpenRemoteConfig({ mode: 'add' }))}
              className={MENU_ITEM_CLASS}
            >
              <Cloud aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" strokeWidth={1.65} />
              <span className="truncate">{t('shell.sidebar.addRemoteTooltip')}</span>
            </button>
          )}
        </motion.div>
      )}
    </AnimatePresence>
  )

  return (
    <>
      {renderTrigger({
        triggerRef,
        open,
        onToggle: () => setOpen((prev) => !prev),
      })}
      {typeof document !== 'undefined' ? createPortal(menuTree, document.body) : null}
    </>
  )
}

interface StashRailPopoverProps {
  stashes: readonly StashEntry[]
  activeStashKey: string | null
  onInspectStash?: (entry: StashEntry) => void
  onRequestCreateStash?: () => void
  hasLocalChanges: boolean
  label: string
}

function StashRailPopover({
  stashes,
  activeStashKey,
  onInspectStash,
  onRequestCreateStash,
  hasLocalChanges,
  label,
}: StashRailPopoverProps) {
  const { locale, t } = useI18n()
  const reducedMotion = useReducedMotion()
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  const handleClose = useCallback((restoreFocus: boolean) => {
    setOpen(false)
    if (restoreFocus) triggerRef.current?.focus()
  }, [])

  const position = useFloatingPopover({
    open,
    onClose: handleClose,
    triggerRef,
    panelRef,
    align: 'start',
    preferredSide: 'right',
    sideOffset: 8,
    preferredWidth: 280,
    estimatedHeight: Math.min(300, stashes.length * 46 + 44),
  })

  useMenuKeyboardNav(open, panelRef)

  const handleTriggerClick = () => {
    if (stashes.length === 1 && onInspectStash) {
      onInspectStash(stashes[0])
      return
    }
    setOpen((prev) => !prev)
  }

  const menuTree = (
    <AnimatePresence>
      {open && (
        <motion.div
          ref={panelRef}
          role="menu"
          aria-label={t('shell.sidebar.stashPopoverAria')}
          initial={reducedMotion ? { opacity: 0 } : { opacity: 0, x: -4, scale: 0.98 }}
          animate={reducedMotion ? { opacity: 1 } : { opacity: 1, x: 0, scale: 1 }}
          exit={reducedMotion ? { opacity: 0 } : { opacity: 0, x: -4, scale: 0.98 }}
          transition={reducedMotion ? motionTransitions.reduced : motionTransitions.springSnappy}
          style={{
            top: position?.top ?? 0,
            left: position?.left ?? 0,
            maxWidth: position?.maxWidth,
            maxHeight: position?.maxHeight,
            transformOrigin: position?.transformOrigin ?? '0% 0%',
            visibility: position ? 'visible' : 'hidden',
          }}
          className="fixed z-[65] flex w-[280px] flex-col overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-elevated)] outline-none"
        >
          <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-3 py-2">
            <span className="type-compact-medium text-[var(--text-primary)]">
              {t('shell.sidebar.stashesTitle')}
              <span className="type-meta-mono ml-1.5 text-[var(--text-tertiary)]">
                {stashes.length}
              </span>
            </span>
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
                    setOpen(false)
                    onRequestCreateStash()
                  }}
                  aria-label={t('shell.sidebar.newStashTooltip')}
                  className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
                </button>
              </Tooltip>
            )}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
            {stashes.map((entry) => {
              const key = entry.hash || entry.reference
              const active = activeStashKey === key
              return (
                <button
                  key={key}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setOpen(false)
                    onInspectStash?.(entry)
                  }}
                  className={cn(
                    'focus-ring flex w-full cursor-pointer flex-col gap-0.5 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left transition-[background-color] duration-150',
                    active
                      ? 'bg-[var(--selected)] text-[var(--text-primary)]'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                  )}
                >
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
                </button>
              )
            })}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )

  return (
    <>
      <Tooltip content={t('shell.sidebar.stashesTitle')} side="right" className="block w-full">
        <button
          ref={triggerRef}
          type="button"
          aria-haspopup={stashes.length > 1 ? 'menu' : undefined}
          aria-expanded={stashes.length > 1 ? open : undefined}
          aria-label={t('shell.sidebar.stashesTitle')}
          onClick={handleTriggerClick}
          className={cn(
            'focus-ring relative mx-auto flex w-12 flex-col items-center justify-center gap-0.5 rounded-[var(--radius-sm)] py-1.5 cursor-pointer transition-[color,background-color] duration-150',
            open
              ? 'bg-[var(--selected)] text-[var(--text-primary)]'
              : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
          )}
        >
          <span className="relative inline-flex">
            <Archive className="h-4 w-4" strokeWidth={1.65} />
            <span className="type-badge absolute -right-2.5 -top-1.5 inline-flex h-[15px] min-w-[15px] items-center justify-center rounded-[var(--radius-pill)] border border-[var(--border)] bg-[var(--surface)] px-1 font-mono tabular-nums text-[var(--text-primary)]">
              {stashes.length}
            </span>
          </span>
          <span className="type-badge max-w-full truncate leading-[14px]">{label}</span>
        </button>
      </Tooltip>
      {typeof document !== 'undefined' ? createPortal(menuTree, document.body) : null}
    </>
  )
}

function summarizeRepoGitConfig(
  repoGitConfig: RepoGitConfig | null,
  t: ReturnType<typeof useI18n>['t'],
) {
  const effName = repoGitConfig?.userName.effective?.trim() ?? ''
  const effEmail = repoGitConfig?.userEmail.effective?.trim() ?? ''
  const missingIdentity = Boolean(repoGitConfig) && isIdentityMissing(effName, effEmail)
  const missingKey = Boolean(
    repoGitConfig &&
      isSigningKeyMissingWarning(repoGitConfig.commitGpgsign.effective ?? '', repoGitConfig),
  )
  const overrideCount = countRepoConfigOverrides(repoGitConfig)
  const authorSummary = repoGitConfig
    ? !effName && !effEmail
      ? t('repoConfig.sidebarMissingIdentityDetail')
      : `${effName || t('repoConfig.authorUnnamed')} · ${effEmail || t('repoConfig.authorNoEmail')}`
    : t('repoConfig.loading')

  return { missingIdentity, missingKey, overrideCount, authorSummary }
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
  collapsed = false,
  onToggleCollapse,
  repoName = null,
  branchLabel = null,
  loadingBranches = false,
  mutating = false,
  onOpenBranchPopover,
  onCreateBranchQuick,
  onSelectView,
  onFocusBranch,
  onRequestSwitchBranch,
  onRequestCreateBranch,
  onRequestCheckoutRemote,
  onOpenBranchMenu,
  activeBranchMenu = null,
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
  const isRail = Boolean(collapsed && !showCloseButton)

  const [branchesCollapsed, setBranchesCollapsed] = useState(false)
  const [branchTab, setBranchTab] = useState<BranchListTab>('local')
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
  const branchSectionState = resolveBranchSectionState(
    localBranches.length,
    remoteBranches.length,
    branchTab,
  )
  const activeBranches =
    branchSectionState.mode === 'remote' ? remoteBranches : localBranches
  const isRemoteBranchTab = branchSectionState.mode === 'remote'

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
    railLabel: string
    shortcutId: ShortcutId
    icon: typeof GitPullRequestDraft
    count?: number
  }[] = [
    {
      id: 'changes',
      label: t('shell.nav.changes'),
      railLabel: t('shell.sidebar.railChanges'),
      shortcutId: 'viewChanges',
      icon: GitPullRequestDraft,
      count: changeCount > 0 ? changeCount : undefined,
    },
    {
      id: 'history',
      label: t('shell.nav.history'),
      railLabel: t('shell.sidebar.railHistory'),
      shortcutId: 'viewHistory',
      icon: GitCommitHorizontal,
    },
    {
      id: 'worktrees',
      label: t('shell.nav.worktrees'),
      railLabel: t('shell.sidebar.railWorktrees'),
      shortcutId: 'viewWorktrees',
      icon: FolderTree,
      count: worktreeCount > 1 ? worktreeCount : undefined,
    },
    {
      id: 'insights',
      label: t('shell.nav.insights'),
      railLabel: t('shell.sidebar.railInsights'),
      shortcutId: 'viewInsights',
      icon: BarChart3,
    },
  ]

  const hasQuickCreateActions = Boolean(
    hasActiveRepo &&
      (onRequestCreateBranch ||
        onRequestCreateStash ||
        onRequestCreateTag ||
        onOpenRemoteConfig),
  )

  const configMeta = useMemo(
    () => summarizeRepoGitConfig(repoGitConfig, t),
    [repoGitConfig, t],
  )

  const toggleShortcut = shortcuts.format('toggleSidebar')
  const collapseTooltip = appendShortcutHint(
    t('shell.sidebar.collapseTooltip'),
    toggleShortcut,
    locale,
  )
  const expandTooltip = appendShortcutHint(
    t('shell.sidebar.expandTooltip'),
    toggleShortcut,
    locale,
  )

  // ---- 折叠态（60px 图标 + 短字 Rail） ----
  if (isRail) {
    const canUseBranchPopover = Boolean(
      hasActiveRepo &&
        onRequestSwitchBranch &&
        onRequestCreateBranch &&
        onRequestCheckoutRemote &&
        onOpenBranchMenu,
    )

    return (
      <div className="flex h-full w-[var(--sidebar-rail-width)] flex-col bg-[var(--bg)] select-none">
        {/* 48px 侧栏头，底线与右侧 TopBar 齐平 */}
        <div
          data-tauri-drag-region
          className="flex h-[var(--topbar-height)] shrink-0 items-center justify-center border-b border-[var(--border-subtle)]"
        >
          {onToggleCollapse && (
            <Tooltip content={expandTooltip} side="right" className="no-drag">
              <button
                type="button"
                onClick={onToggleCollapse}
                aria-label={expandTooltip}
                className="no-drag focus-ring inline-flex h-8 w-8 items-center justify-center rounded-[var(--radius-sm)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <PanelLeftOpen className="h-4 w-4" strokeWidth={1.65} />
              </button>
            </Tooltip>
          )}
        </div>

        {/* 高频工作区视图 + 分支浮层 + 非空储藏 */}
        <nav
          aria-label={t('shell.nav.ariaLabel')}
          className="scrollbar-hidden flex flex-1 flex-col items-center gap-1 overflow-y-auto px-1.5 py-2.5"
        >
          {viewItems.map((item) => {
            const Icon = item.icon
            const active = activeView === item.id
            const shortcutLabel = shortcuts.format(item.shortcutId)
            const tooltip = appendShortcutHint(item.label, shortcutLabel, locale)
            const isChangesBadge = item.id === 'changes'

            return (
              <Tooltip key={item.id} content={tooltip} side="right" className="block w-full">
                <button
                  type="button"
                  onClick={() => onSelectView(item.id)}
                  aria-current={active ? 'page' : undefined}
                  aria-label={tooltip}
                  className={cn(
                    'focus-ring relative mx-auto flex w-12 flex-col items-center justify-center gap-0.5 rounded-[var(--radius-sm)] py-1.5 cursor-pointer transition-[color,background-color] duration-150',
                    active
                      ? 'bg-[var(--selected-strong)] font-medium text-[var(--text-primary)]'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                  )}
                >
                  <span className="relative inline-flex">
                    <Icon className="h-4 w-4" strokeWidth={1.65} />
                    {item.count !== undefined && (
                      <span
                        className={cn(
                          'type-badge absolute -right-2.5 -top-1.5 inline-flex h-[15px] min-w-[15px] items-center justify-center rounded-[var(--radius-pill)] px-1 font-mono tabular-nums',
                          isChangesBadge
                            ? 'bg-[var(--warning)] font-semibold text-[var(--on-accent)]'
                            : 'border border-[var(--border)] bg-[var(--surface)] text-[var(--text-primary)]',
                        )}
                      >
                        {item.count}
                      </span>
                    )}
                  </span>
                  <span className="type-badge max-w-full truncate leading-[14px]">
                    {item.railLabel}
                  </span>
                </button>
              </Tooltip>
            )
          })}

          {hasActiveRepo && (
            <>
              <div className="my-1 w-6 border-t border-[var(--border-subtle)]" />

              {branches.length === 0 ? (
                loadingBranches ? (
                  <div
                    aria-hidden="true"
                    className="mx-auto flex w-12 flex-col items-center justify-center gap-0.5 rounded-[var(--radius-sm)] py-1.5 text-[var(--text-tertiary)]"
                  >
                    <GitBranch className="h-4 w-4" strokeWidth={1.65} />
                    <span className="type-badge max-w-full truncate leading-[14px]">
                      {t('shell.sidebar.railBranches')}
                    </span>
                  </div>
                ) : (
                  <Tooltip
                    content={t('shell.sidebar.railNoBranchesTooltip')}
                    side="right"
                    className="block w-full"
                  >
                    <button
                      type="button"
                      aria-disabled="true"
                      aria-label={t('shell.sidebar.railNoBranchesTooltip')}
                      onClick={(event) => event.preventDefault()}
                      className="focus-ring relative mx-auto flex w-12 cursor-not-allowed flex-col items-center justify-center gap-0.5 rounded-[var(--radius-sm)] py-1.5 text-[var(--text-tertiary)] opacity-45"
                    >
                      <GitBranch className="h-4 w-4" strokeWidth={1.65} />
                      <span className="type-badge max-w-full truncate leading-[14px]">
                        {t('shell.sidebar.railBranches')}
                      </span>
                    </button>
                  </Tooltip>
                )
              ) : canUseBranchPopover &&
              onRequestSwitchBranch &&
              onRequestCreateBranch &&
              onRequestCheckoutRemote &&
              onOpenBranchMenu ? (
                <BranchPopover
                  branchLabel={branchLabel || 'HEAD'}
                  isDetached={isDetached}
                  activeWorktreePath={activeWorktreePath}
                  branches={branches}
                  loading={loadingBranches}
                  mutating={mutating}
                  preferredSide="right"
                  activeBranchMenu={activeBranchMenu}
                  onOpenPopover={onOpenBranchPopover}
                  onRequestSwitchBranch={onRequestSwitchBranch}
                  onCreateBranch={onCreateBranchQuick ?? (async () => false)}
                  onRequestCreateBranch={() => onRequestCreateBranch()}
                  onRequestCheckoutRemote={onRequestCheckoutRemote}
                  onOpenBranchMenu={onOpenBranchMenu}
                  renderTrigger={({ triggerRef, open, panelId, onToggle }) => (
                    <Tooltip
                      content={t('shell.sidebar.branchesTitle')}
                      side="right"
                      className="block w-full"
                    >
                      <button
                        ref={triggerRef}
                        type="button"
                        aria-haspopup="dialog"
                        aria-expanded={open}
                        aria-controls={open ? panelId : undefined}
                        aria-label={t('shell.sidebar.branchesTitle')}
                        onClick={onToggle}
                        className={cn(
                          'focus-ring relative mx-auto flex w-12 flex-col items-center justify-center gap-0.5 rounded-[var(--radius-sm)] py-1.5 cursor-pointer transition-[color,background-color] duration-150',
                          open
                            ? 'bg-[var(--selected)] text-[var(--text-primary)]'
                            : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                        )}
                      >
                        <GitBranch className="h-4 w-4" strokeWidth={1.65} />
                        <span className="type-badge max-w-full truncate leading-[14px]">
                          {t('shell.sidebar.railBranches')}
                        </span>
                      </button>
                    </Tooltip>
                  )}
                />
              ) : (
                onRequestCreateBranch && (
                  <Tooltip
                    content={t('shell.sidebar.branchesTitle')}
                    side="right"
                    className="block w-full"
                  >
                    <button
                      type="button"
                      onClick={onRequestCreateBranch}
                      aria-label={t('shell.sidebar.branchesTitle')}
                      className="focus-ring relative mx-auto flex w-12 flex-col items-center justify-center gap-0.5 rounded-[var(--radius-sm)] py-1.5 text-[var(--text-secondary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      <GitBranch className="h-4 w-4" strokeWidth={1.65} />
                      <span className="type-badge max-w-full truncate leading-[14px]">
                        {t('shell.sidebar.railBranches')}
                      </span>
                    </button>
                  </Tooltip>
                )
              )}

              {stashes.length > 0 && (
                <StashRailPopover
                  stashes={stashes}
                  activeStashKey={activeStashKey}
                  onInspectStash={onInspectStash}
                  onRequestCreateStash={onRequestCreateStash}
                  hasLocalChanges={hasLocalChanges}
                  label={t('shell.sidebar.railStashes')}
                />
              )}
            </>
          )}
        </nav>

        {/* 底栏：快捷新建 + 仓库 Git 配置（完整保留 705887a1 预警态） */}
        {(hasQuickCreateActions || (hasActiveRepo && onOpenRepoGitConfig)) && (
          <div className="shrink-0 space-y-1 border-t border-[var(--border-subtle)] px-1.5 py-2">
            {hasQuickCreateActions && (
              <QuickCreatePopover
                preferredSide="right"
                align="end"
                hasLocalChanges={hasLocalChanges}
                onRequestCreateBranch={onRequestCreateBranch}
                onRequestCreateStash={onRequestCreateStash}
                onRequestCreateTag={onRequestCreateTag}
                onOpenRemoteConfig={onOpenRemoteConfig}
                renderTrigger={({ triggerRef, open, onToggle }) => (
                  <Tooltip content={t('shell.sidebar.quickCreateAria')} side="right" className="block w-full">
                    <button
                      ref={triggerRef}
                      type="button"
                      aria-haspopup="menu"
                      aria-expanded={open}
                      aria-label={t('shell.sidebar.quickCreateAria')}
                      onClick={onToggle}
                      className={cn(
                        'focus-ring mx-auto flex h-8 w-12 items-center justify-center rounded-[var(--radius-sm)] transition-[color,background-color] duration-150 cursor-pointer',
                        open
                          ? 'bg-[var(--selected)] text-[var(--text-primary)]'
                          : 'text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                      )}
                    >
                      <Plus className="h-4 w-4" strokeWidth={1.75} />
                    </button>
                  </Tooltip>
                )}
              />
            )}

            {hasActiveRepo && onOpenRepoGitConfig && (
              <Tooltip
                content={`${t('repoConfig.title')} · ${configMeta.authorSummary}`}
                side="right"
                className="block w-full"
              >
                <button
                  type="button"
                  aria-label={t('repoConfig.sidebarCardAria')}
                  onClick={onOpenRepoGitConfig}
                  className={cn(
                    'focus-ring relative mx-auto flex w-12 flex-col items-center justify-center gap-0.5 rounded-[var(--radius-sm)] border py-1.5 transition-[color,background-color,border-color] duration-150 cursor-pointer',
                    configMeta.missingIdentity || configMeta.missingKey
                      ? 'border-[var(--warning-border)] bg-[var(--warning-soft)] text-[var(--text-primary)]'
                      : 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                  )}
                >
                  <span className="relative inline-flex">
                    <SlidersHorizontal className="h-4 w-4" strokeWidth={1.65} />
                    {(configMeta.missingIdentity || configMeta.missingKey) && (
                      <span
                        aria-hidden="true"
                        className="absolute -right-1 -top-1 h-1.5 w-1.5 rounded-[var(--radius-pill)] bg-[var(--warning)]"
                      />
                    )}
                    {!configMeta.missingIdentity &&
                      !configMeta.missingKey &&
                      configMeta.overrideCount > 0 && (
                        <span
                          aria-hidden="true"
                          className="absolute -right-1 -top-1 h-1.5 w-1.5 rounded-[var(--radius-pill)] bg-[var(--info)]"
                        />
                      )}
                  </span>
                  <span className="type-badge max-w-full truncate leading-[14px]">
                    {t('shell.sidebar.railConfig')}
                  </span>
                </button>
              </Tooltip>
            )}
          </div>
        )}
      </div>
    )
  }

  // ---- 展开态（220px） ----
  return (
    <div className="flex h-full w-[var(--sidebar-width)] flex-col bg-[var(--bg)] select-none">
      {/* 头部：桌面端 48px 与 TopBar 齐平；窄屏抽屉保留关闭按钮 */}
      {showCloseButton && onClose ? (
        <div className="flex h-[var(--topbar-height)] shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3">
          <div className="flex min-w-0 items-center gap-2">
            <span className="type-compact-medium truncate text-[var(--text-primary)]">
              {repoName || t('shell.nav.ariaLabel')}
            </span>
            {hasActiveRepo && (
              <span className="shrink-0 rounded-[var(--radius-2xs)] border border-[var(--border)] bg-[var(--surface)] px-1.5 text-[10px] leading-[16px] text-[var(--text-tertiary)]">
                {t('shell.sidebar.workspaceBadge')}
              </span>
            )}
          </div>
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
      ) : (
        <div
          data-tauri-drag-region
          className="flex h-[var(--topbar-height)] shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3"
        >
          <div data-tauri-drag-region className="flex min-w-0 items-center gap-2">
            <span className="type-compact-medium truncate text-[var(--text-primary)]">
              {repoName || t('shell.nav.ariaLabel')}
            </span>
            {hasActiveRepo && (
              <span className="shrink-0 rounded-[var(--radius-2xs)] border border-[var(--border)] bg-[var(--surface)] px-1.5 text-[10px] leading-[16px] text-[var(--text-tertiary)]">
                {t('shell.sidebar.workspaceBadge')}
              </span>
            )}
          </div>
          {onToggleCollapse && (
            <Tooltip content={collapseTooltip} side="right" className="no-drag">
              <button
                type="button"
                onClick={onToggleCollapse}
                aria-label={collapseTooltip}
                className="no-drag focus-ring inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <PanelLeftClose className="h-4 w-4" strokeWidth={1.65} />
              </button>
            </Tooltip>
          )}
        </div>
      )}

      {/* 当前仓库范围：视图导航 + 单层分支 + 非空次级分组 */}
      <OverlayScrollArea
        as="nav"
        ariaLabel={t('shell.nav.ariaLabel')}
        viewportClassName="px-2.5 pb-4 pt-3"
        thumbInset={4}
      >
        <div className="space-y-4">
          {/* 主视图切换（移除不可见 <Kbd> 占位，数字严格对齐右缘基线） */}
          <ul className="space-y-0.5" role="list">
            {viewItems.map((item) => {
              const Icon = item.icon
              const active = activeView === item.id
              const shortcutLabel = shortcuts.format(item.shortcutId)
              const ariaLabel = shortcutLabel
                ? t('shell.nav.shortcutSuffix', {
                    label: item.label,
                    shortcut: shortcutLabel,
                  })
                : item.label
              const tooltipLabel = appendShortcutHint(item.label, shortcutLabel, locale)

              return (
                <li key={item.id}>
                  <Tooltip content={tooltipLabel} side="right" className="block w-full">
                    <button
                      type="button"
                      onClick={() => {
                        onSelectView(item.id)
                        onClose?.()
                      }}
                      aria-current={active ? 'page' : undefined}
                      aria-label={ariaLabel}
                      className={cn(
                        'group focus-ring flex h-[34px] w-full items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2.5 text-left cursor-pointer',
                        'transition-[color,background-color] duration-150',
                        active
                          ? 'type-body-medium bg-[var(--selected)] text-[var(--text-primary)]'
                          : 'type-body bg-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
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

                      {item.count !== undefined && (
                        <span className="type-meta-mono min-w-[14px] shrink-0 text-right text-[var(--text-tertiary)]">
                          {item.count}
                        </span>
                      )}
                    </button>
                  </Tooltip>
                </li>
              )
            })}
          </ul>

          {hasActiveRepo && <div className="border-t border-[var(--border-subtle)]" />}

          {/* 分支单层去嵌套（空仓无记录不可展开且不渲染 0；加载中保持静态占位避免误闪空态） */}
          {hasActiveRepo && (
            <div className="space-y-1.5">
              {branchSectionState.mode === 'empty' ? (
                loadingBranches ? (
                  <div className="flex h-7 items-center gap-1.5 px-2.5 text-[var(--text-tertiary)]">
                    <GitBranch aria-hidden="true" className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
                    <span className="type-meta truncate font-medium">
                      {t('shell.sidebar.branchesTitle')}
                    </span>
                  </div>
                ) : (
                  <div className="flex h-7 items-center gap-1.5 px-2.5 text-[var(--text-quaternary)]">
                    <GitBranch aria-hidden="true" className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
                    <span className="type-meta truncate">{t('shell.sidebar.emptyBranches')}</span>
                  </div>
                )
              ) : (
                <>
                  <SidebarSectionHeader
                    title={t('shell.sidebar.branchesTitle')}
                    count={activeBranches.length}
                    collapsed={branchesCollapsed}
                    onToggle={() => setBranchesCollapsed((prev) => !prev)}
                    addTooltip={onRequestCreateBranch ? t('shell.sidebar.newBranchTooltip') : undefined}
                    onAdd={
                      onRequestCreateBranch
                        ? () => {
                            onRequestCreateBranch()
                            onClose?.()
                          }
                        : undefined
                    }
                  />

                  {!branchesCollapsed && (
                    <div className="space-y-1.5">
                      {branchSectionState.showSwitcher && (
                        <div
                          role="group"
                          aria-label={t('shell.sidebar.branchTabAria')}
                          className="grid grid-cols-2 gap-0.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-0.5"
                        >
                          <button
                            type="button"
                            aria-pressed={!isRemoteBranchTab}
                            onClick={() => setBranchTab('local')}
                            className={cn(
                              'type-badge focus-ring flex h-[22px] items-center justify-center gap-1 rounded-[var(--radius-xs)] border px-1.5 cursor-pointer transition-[color,background-color,border-color] duration-150',
                              !isRemoteBranchTab
                                ? 'border-[var(--border)] bg-[var(--surface)] text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                                : 'border-transparent text-[var(--text-tertiary)] hover:text-[var(--text-primary)]',
                            )}
                          >
                            <span>{t('shell.sidebar.localBranches')}</span>
                            <span className="font-mono tabular-nums opacity-75">
                              {localBranches.length}
                            </span>
                          </button>
                          <button
                            type="button"
                            aria-pressed={isRemoteBranchTab}
                            onClick={() => setBranchTab('remote')}
                            className={cn(
                              'type-badge focus-ring flex h-[22px] items-center justify-center gap-1 rounded-[var(--radius-xs)] border px-1.5 cursor-pointer transition-[color,background-color,border-color] duration-150',
                              isRemoteBranchTab
                                ? 'border-[var(--border)] bg-[var(--surface)] text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                                : 'border-transparent text-[var(--text-tertiary)] hover:text-[var(--text-primary)]',
                            )}
                          >
                            <span>{t('shell.sidebar.remoteBranches')}</span>
                            <span className="font-mono tabular-nums opacity-75">
                              {remoteBranches.length}
                            </span>
                          </button>
                        </div>
                      )}

                      <ul className="space-y-0.5" role="list">
                        {activeBranches.map((branch) => {
                          if (isRemoteBranchTab) {
                            const isFocused = focusedBranchKey === `r:${branch.name}`
                            const { prefix, shortName } = splitRemoteBranchDisplay(
                              branch.name,
                              branch.remoteName,
                            )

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
                                    'focus-ring flex min-h-7 w-full items-start gap-1.5 rounded-[var(--radius-xs)] border border-transparent px-2.5 py-1 pr-7 text-left transition-[color,background-color] duration-150 cursor-pointer',
                                    isFocused
                                      ? 'bg-[var(--selected)] text-[var(--text-primary)]'
                                      : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                                  )}
                                >
                                  <Cloud
                                    aria-hidden="true"
                                    className="mt-[3px] h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                                    strokeWidth={1.65}
                                  />
                                  <span className="type-compact min-w-0 flex-1 font-mono [overflow-wrap:anywhere]">
                                    {prefix && (
                                      <span className="text-[var(--text-quaternary)]">{prefix}</span>
                                    )}
                                    <span>{shortName}</span>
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
                          }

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
                                  'focus-ring flex min-h-7 w-full items-start justify-between gap-1.5 rounded-[var(--radius-xs)] border border-transparent px-2.5 py-1 pr-7 text-left cursor-pointer',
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
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* 储藏分组（数量为 0 时直接隐藏） */}
          {hasActiveRepo && stashes.length > 0 && (
            <div className="space-y-1">
              <SidebarSectionHeader
                title={t('shell.sidebar.stashesTitle')}
                count={stashes.length}
                collapsed={stashesCollapsed}
                onToggle={() => setStashesCollapsed((prev) => !prev)}
                addTooltip={
                  onRequestCreateStash
                    ? hasLocalChanges
                      ? t('shell.sidebar.newStashTooltip')
                      : t('shell.sidebar.newStashDisabledTooltip')
                    : undefined
                }
                onAdd={
                  onRequestCreateStash
                    ? () => {
                        onRequestCreateStash()
                        onClose?.()
                      }
                    : undefined
                }
                addDisabled={!hasLocalChanges}
              />

              {!stashesCollapsed && (
                <div className="space-y-1">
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
                              'focus-ring flex min-h-7 w-full items-start gap-1.5 rounded-[var(--radius-xs)] border border-transparent px-2.5 py-1 pr-7 text-left transition-[color,background-color,border-color] duration-150 cursor-pointer',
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
                      className="focus-ring type-meta w-full rounded-[var(--radius-xs)] px-2.5 py-1 text-left text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      {showAllStashes
                        ? t('shell.sidebar.collapseStashesList')
                        : t('shell.sidebar.showAllStashes', { count: stashes.length })}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 标签分组（数量为 0 时直接隐藏） */}
          {hasActiveRepo && tags.length > 0 && (
            <div className="space-y-1">
              <SidebarSectionHeader
                title={t('shell.sidebar.tagsTitle')}
                count={tags.length}
                collapsed={tagsCollapsed}
                onToggle={() => setTagsCollapsed((prev) => !prev)}
                addTooltip={onRequestCreateTag ? t('shell.sidebar.newTagTooltip') : undefined}
                onAdd={
                  onRequestCreateTag
                    ? () => {
                        onRequestCreateTag()
                        onClose?.()
                      }
                    : undefined
                }
              />

              {!tagsCollapsed && (
                <div className="space-y-1.5">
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
                    <div className="px-2.5 py-1.5">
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
                            className="focus-ring flex min-h-7 w-full items-start justify-between gap-1.5 rounded-[var(--radius-xs)] border border-transparent bg-transparent px-2.5 py-1 pr-7 text-left text-[var(--text-secondary)] transition-[color,background-color,border-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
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
                      className="focus-ring type-meta w-full rounded-[var(--radius-xs)] px-2.5 py-1 text-left text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      {showAllTags
                        ? t('shell.sidebar.collapseTagsList')
                        : t('shell.sidebar.showAllTags', { count: filteredTags.length })}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 远端分组（数量为 0 时直接隐藏） */}
          {hasActiveRepo && remotes.length > 0 && (
            <div className="space-y-1">
              <SidebarSectionHeader
                title={t('shell.sidebar.remotesTitle')}
                count={remotes.length}
                collapsed={remotesCollapsed}
                onToggle={() => setRemotesCollapsed((prev) => !prev)}
                addTooltip={onOpenRemoteConfig ? t('shell.sidebar.addRemoteTooltip') : undefined}
                onAdd={
                  onOpenRemoteConfig
                    ? () => {
                        onOpenRemoteConfig({ mode: 'add' })
                        onClose?.()
                      }
                    : undefined
                }
              />

              {!remotesCollapsed && (
                <ul className="space-y-0.5" role="list">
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
                          className="focus-ring flex min-h-7 w-full items-start justify-between gap-1.5 rounded-[var(--radius-xs)] border border-transparent bg-transparent px-2.5 py-1 pr-7 text-left text-[var(--text-secondary)] transition-[color,background-color,border-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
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
              )}
            </div>
          )}
        </div>
      </OverlayScrollArea>

      {/* 底栏：快捷新建入口 + 705887a1 常驻仓库 Git 配置卡片 */}
      {(hasQuickCreateActions || (hasActiveRepo && onOpenRepoGitConfig)) && (
        <div className="shrink-0 space-y-2 border-t border-[var(--border-subtle)] px-2.5 py-2.5">
          {hasQuickCreateActions && (
            <QuickCreatePopover
              preferredSide="top"
              align="start"
              hasLocalChanges={hasLocalChanges}
              onRequestCreateBranch={onRequestCreateBranch}
              onRequestCreateStash={onRequestCreateStash}
              onRequestCreateTag={onRequestCreateTag}
              onOpenRemoteConfig={onOpenRemoteConfig}
              onAfterAction={onClose}
              renderTrigger={({ triggerRef, open, onToggle }) => (
                <button
                  ref={triggerRef}
                  type="button"
                  aria-haspopup="menu"
                  aria-expanded={open}
                  aria-label={t('shell.sidebar.quickCreateAria')}
                  onClick={onToggle}
                  className={cn(
                    'focus-ring flex h-8 w-full cursor-pointer items-center justify-between rounded-[var(--radius-sm)] px-2.5 text-left transition-[color,background-color] duration-150',
                    open
                      ? 'bg-[var(--selected)] text-[var(--text-primary)]'
                      : 'text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                  )}
                >
                  <span className="inline-flex items-center gap-2">
                    <Plus className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
                    <span className="type-compact">{t('shell.sidebar.quickCreateLabel')}</span>
                  </span>
                  <ChevronDown
                    aria-hidden="true"
                    className={cn(
                      'h-3.5 w-3.5 shrink-0 transition-transform duration-150',
                      open && 'rotate-180',
                    )}
                    strokeWidth={1.65}
                  />
                </button>
              )}
            />
          )}

          {hasActiveRepo && onOpenRepoGitConfig && (
            <button
              type="button"
              aria-label={t('repoConfig.sidebarCardAria')}
              title={configMeta.authorSummary}
              onClick={() => {
                onOpenRepoGitConfig()
                onClose?.()
              }}
              className={cn(
                'focus-ring flex w-full cursor-pointer flex-col gap-1 rounded-[var(--radius-sm)] border px-2.5 py-2 text-left transition-[color,background-color,border-color] duration-150 hover:bg-[var(--surface-hover)]',
                configMeta.missingIdentity || configMeta.missingKey
                  ? 'border-[var(--warning-border)] bg-[var(--warning-soft)]'
                  : configMeta.overrideCount > 0
                    ? 'border-[var(--info-border)] bg-[var(--surface)]'
                    : 'border-[var(--border)] bg-[var(--surface)]',
              )}
            >
              <div className="flex min-h-5 items-center justify-between gap-2">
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
                      configMeta.missingIdentity || configMeta.missingKey
                        ? 'warning'
                        : configMeta.overrideCount > 0
                          ? 'info'
                          : 'subtle'
                    }
                  >
                    {configMeta.missingIdentity
                      ? t('repoConfig.sidebarMissingIdentity')
                      : configMeta.missingKey
                        ? t('repoConfig.sidebarMissingKey')
                        : configMeta.overrideCount > 0
                          ? t('repoConfig.overrideCountBadge', { count: configMeta.overrideCount })
                          : t('repoConfig.inheritAllBadge')}
                  </CapsuleBadge>
                )}
              </div>

              <span className="type-meta-mono truncate text-[var(--text-tertiary)]">
                {configMeta.authorSummary}
              </span>
            </button>
          )}
        </div>
      )}
    </div>
  )
}

export function Sidebar({ mobileOpen = false, onMobileClose, ...contentProps }: SidebarProps) {
  return (
    <>
      {/* 桌面端可折叠左侧功能栏（220px 展开 / 60px Rail） */}
      <aside
        className={cn(
          'hidden h-full shrink-0 overflow-hidden border-r border-[var(--border-subtle)] transition-[width] duration-150 md:block',
          contentProps.collapsed
            ? 'w-[var(--sidebar-rail-width)]'
            : 'w-[var(--sidebar-width)]',
        )}
      >
        <SidebarContent {...contentProps} />
      </aside>

      {/* 窄屏抽屉侧栏（MW-L1，始终以展开态呈现） */}
      {mobileOpen && (
        <div className="fixed inset-0 z-40 flex md:hidden">
          <div
            onClick={onMobileClose}
            aria-hidden="true"
            className="fixed inset-0 bg-[var(--overlay-backdrop)] backdrop-blur-[6px]"
          />
          <aside className="relative z-10 h-full border-r border-[var(--border)] bg-[var(--bg)] shadow-[var(--shadow-elevated)]">
            <SidebarContent
              {...contentProps}
              collapsed={false}
              showCloseButton
              onClose={onMobileClose}
            />
          </aside>
        </div>
      )}
    </>
  )
}
