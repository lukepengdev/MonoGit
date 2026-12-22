import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  Copy,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  Folders,
  FolderTree,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequestDraft,
  GripVertical,
  ListPlus,
  MoreHorizontal,
  Pin,
  PinOff,
  Plus,
  Settings,
  Trash2,
  X,
} from 'lucide-react'
import { Kbd, OverlayScrollArea, Tooltip } from '@/components/ui'
import { clampContextMenuPosition } from '@/lib/desktop-behavior'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import { isTauriRuntime, type BranchInfo, type RepoGroupRecord, type RepoOrderItem, type RepoRecord } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { partitionBranches } from '@/modules/workspace/branch-helpers'
import { BrandMark } from './BrandMark'
import {
  applyGroupDrop,
  applyRepoDrop,
  buildSidebarRepoTree,
  canStepMoveGroup,
  canStepMoveRepo,
  moveRepoToGroup,
  sortRepoGroups,
  stepMoveGroup,
  stepMoveRepo,
  type RepoDropTarget,
} from './repo-sidebar-core'
import { useSidebarRepoDnd } from './useSidebarRepoDnd'

const MENU_ESTIMATED_WIDTH = 224
const REPO_MENU_BASE_HEIGHT = 292
const GROUP_MENU_ESTIMATED_HEIGHT = 216

type SidebarContextMenuState =
  | {
      kind: 'repo'
      repo: RepoRecord
      left: number
      top: number
      triggerEl: HTMLElement | null
    }
  | {
      kind: 'group'
      group: RepoGroupRecord
      left: number
      top: number
      triggerEl: HTMLElement | null
    }

export type WorkspaceViewId = 'changes' | 'history' | 'worktrees'

export interface SidebarReorderCommit {
  groupIds?: string[]
  repoOrders?: RepoOrderItem[]
  nextGroups?: RepoGroupRecord[]
  nextRepos?: RepoRecord[]
  toastMessage?: string
}

export interface SidebarProps {
  groups: readonly RepoGroupRecord[]
  repos: readonly RepoRecord[]
  activeRepoId: string | null
  activeView: WorkspaceViewId
  worktreeCount?: number
  branches?: readonly BranchInfo[]
  isDetached?: boolean
  activeWorktreePath?: string | null
  onSelectRepo: (id: string) => void
  onAddRepo: (groupId?: string | null) => void
  onRemoveRepo: (repo: RepoRecord) => void
  onTogglePinRepo: (repo: RepoRecord) => void
  onCopyRepoPath: (path: string) => void
  onRevealRepoPath: (path: string) => void
  onCreateGroup: (name: string) => Promise<RepoGroupRecord | null>
  onRenameGroup: (id: string, name: string) => Promise<boolean>
  onToggleGroupCollapse: (id: string, collapsed: boolean) => void
  onRequestDeleteGroup: (group: RepoGroupRecord) => void
  onReorderCommit: (commit: SidebarReorderCommit) => void
  onSelectView: (view: WorkspaceViewId) => void
  onSwitchBranch?: (branchName: string) => void
  onSwitchWorktree?: (worktreePath: string) => void
  onRequestCreateBranch?: () => void
  onRequestCheckoutRemote?: (branch: BranchInfo) => void
  onOpenBranchMenu?: (
    branch: BranchInfo,
    clientX: number,
    clientY: number,
    triggerEl: HTMLElement | null,
  ) => void
  onCloseExternalMenus?: () => void
  settingsOpen: boolean
  onOpenSettings: () => void
  mobileOpen?: boolean
  onMobileClose?: () => void
}

function DropInsertionLine({ className }: { className?: string }) {
  return <div aria-hidden="true" className={cn('mono-drop-line', className)} />
}

function SidebarContent({
  groups,
  repos,
  activeRepoId,
  activeView,
  worktreeCount = 0,
  branches = [],
  isDetached = false,
  activeWorktreePath = null,
  onSelectRepo,
  onAddRepo,
  onRemoveRepo,
  onTogglePinRepo,
  onCopyRepoPath,
  onRevealRepoPath,
  onCreateGroup,
  onRenameGroup,
  onToggleGroupCollapse,
  onRequestDeleteGroup,
  onReorderCommit,
  onSelectView,
  onSwitchBranch,
  onSwitchWorktree,
  onRequestCreateBranch,
  onRequestCheckoutRemote,
  onOpenBranchMenu,
  onCloseExternalMenus,
  settingsOpen,
  onOpenSettings,
  showCloseButton = false,
  onClose,
}: Omit<SidebarProps, 'mobileOpen' | 'onMobileClose'> & {
  showCloseButton?: boolean
  onClose?: () => void
}) {
  const { t } = useI18n()
  const reducedMotion = useReducedMotion()
  const desktopRuntime = isTauriRuntime()

  const [contextMenu, setContextMenu] = useState<SidebarContextMenuState | null>(null)
  const [adjustedMenuPos, setAdjustedMenuPos] = useState<{
    menu: SidebarContextMenuState
    left: number
    top: number
  } | null>(null)
  const [creatingGroup, setCreatingGroup] = useState(false)
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null)
  const [branchesCollapsed, setBranchesCollapsed] = useState(false)
  const [localBranchesCollapsed, setLocalBranchesCollapsed] = useState(false)
  const [remoteBranchesCollapsed, setRemoteBranchesCollapsed] = useState(false)
  const [liveAnnouncement, setLiveAnnouncement] = useState('')

  const treeRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const createInputRef = useRef<HTMLInputElement>(null)
  const renameInputRef = useRef<HTMLInputElement>(null)
  const createSettledRef = useRef(false)
  const renameSettledRef = useRef(false)

  const tree = useMemo(() => buildSidebarRepoTree(groups, repos), [groups, repos])
  const sortedGroups = useMemo(() => sortRepoGroups(groups), [groups])
  const { local: localBranches, remote: remoteBranches } = useMemo(
    () => partitionBranches(branches),
    [branches],
  )

  useEffect(() => {
    if (!contextMenu) return
    if (contextMenu.kind === 'repo') {
      const updated = repos.find((item) => item.id === contextMenu.repo.id)
      if (!updated) {
        setContextMenu(null)
      } else if (updated !== contextMenu.repo) {
        setContextMenu((prev) =>
          prev && prev.kind === 'repo' ? { ...prev, repo: updated } : prev,
        )
      }
    } else {
      const updated = groups.find((item) => item.id === contextMenu.group.id)
      if (!updated) {
        setContextMenu(null)
      } else if (updated !== contextMenu.group) {
        setContextMenu((prev) =>
          prev && prev.kind === 'group' ? { ...prev, group: updated } : prev,
        )
      }
    }
  }, [repos, groups, contextMenu])

  useEffect(() => {
    if (!creatingGroup) return
    createSettledRef.current = false
    const timer = window.setTimeout(() => {
      createInputRef.current?.focus()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [creatingGroup])

  useEffect(() => {
    if (!editingGroupId) return
    renameSettledRef.current = false
    const timer = window.setTimeout(() => {
      renameInputRef.current?.focus()
      renameInputRef.current?.select()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [editingGroupId])

  useLayoutEffect(() => {
    if (!contextMenu) {
      setAdjustedMenuPos(null)
      return
    }
    const el = menuRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const menuWidth = el.offsetWidth || rect.width
    const menuHeight = el.offsetHeight || rect.height
    const clamped = clampContextMenuPosition(
      contextMenu.left,
      contextMenu.top,
      menuWidth,
      Math.min(menuHeight, window.innerHeight - 16),
      window.innerWidth,
      window.innerHeight,
    )
    setAdjustedMenuPos((prev) =>
      prev?.menu === contextMenu && prev.left === clamped.left && prev.top === clamped.top
        ? prev
        : { menu: contextMenu, left: clamped.left, top: clamped.top },
    )
  }, [contextMenu])

  useEffect(() => {
    if (!contextMenu) return

    const focusTimer = window.setTimeout(() => {
      const firstItem = menuRef.current?.querySelector<HTMLButtonElement>(
        '[role="menuitem"]:not([disabled])',
      )
      firstItem?.focus()
    }, 0)

    const closeMenu = (restoreFocus: boolean) => {
      const trigger = contextMenu.triggerEl
      setContextMenu(null)
      if (restoreFocus) {
        trigger?.focus()
      }
    }

    const handlePointerDown = (event: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        closeMenu(false)
      }
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closeMenu(true)
        return
      }
      if (!menuRef.current) return
      const items = Array.from(
        menuRef.current.querySelectorAll<HTMLButtonElement>(
          '[role="menuitem"]:not([disabled])',
        ),
      )
      if (items.length === 0) return
      const currentIdx = items.indexOf(document.activeElement as HTMLButtonElement)
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        const next = items[(currentIdx + 1) % items.length]
        next?.focus()
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        const prev = items[(currentIdx - 1 + items.length) % items.length]
        prev?.focus()
      } else if (event.key === 'Home') {
        event.preventDefault()
        items[0]?.focus()
      } else if (event.key === 'End') {
        event.preventDefault()
        items[items.length - 1]?.focus()
      }
    }

    const handleViewportDismiss = () => {
      closeMenu(false)
    }

    document.addEventListener('pointerdown', handlePointerDown, true)
    window.addEventListener('keydown', handleKeyDown, true)
    window.addEventListener('scroll', handleViewportDismiss, { capture: true, passive: true })
    window.addEventListener('resize', handleViewportDismiss, { passive: true })
    window.addEventListener('blur', handleViewportDismiss)

    return () => {
      window.clearTimeout(focusTimer)
      document.removeEventListener('pointerdown', handlePointerDown, true)
      window.removeEventListener('keydown', handleKeyDown, true)
      window.removeEventListener('scroll', handleViewportDismiss, true)
      window.removeEventListener('resize', handleViewportDismiss)
      window.removeEventListener('blur', handleViewportDismiss)
    }
  }, [contextMenu])

  const formatDropToast = useCallback(
    (
      draggedRepo: RepoRecord,
      destination: ReturnType<typeof applyRepoDrop>['destination'],
    ) => {
      if (!destination) return undefined
      const wasPinned = draggedRepo.pinnedAt !== null
      const stayedSameBucket =
        (wasPinned && destination.kind === 'pinned') ||
        (!wasPinned && draggedRepo.groupId === null && destination.kind === 'ungrouped') ||
        (!wasPinned &&
          destination.kind === 'group' &&
          draggedRepo.groupId === destination.groupId)

      if (stayedSameBucket) {
        return t('shell.sidebar.orderUpdatedToast', { name: draggedRepo.name })
      }
      if (destination.kind === 'pinned') {
        return t('shell.sidebar.repoPinnedToast', { name: draggedRepo.name })
      }
      if (destination.kind === 'ungrouped') {
        return t('shell.sidebar.repoMovedToUngroupedToast', { name: draggedRepo.name })
      }
      const targetGroup = groups.find((g) => g.id === destination.groupId)
      return targetGroup
        ? t('shell.sidebar.repoMovedToGroupToast', {
            name: draggedRepo.name,
            group: targetGroup.name,
          })
        : t('shell.sidebar.orderUpdatedToast', { name: draggedRepo.name })
    },
    [groups, t],
  )

  const handleCommitRepoDrop = useCallback(
    (draggedRepoId: string, target: RepoDropTarget) => {
      const draggedRepo = repos.find((r) => r.id === draggedRepoId)
      const res = applyRepoDrop(groups, repos, draggedRepoId, target)
      if (!res.changed || !draggedRepo) return

      if (target.type === 'group-header' || target.type === 'group-empty') {
        const targetGroup = groups.find((g) => g.id === target.groupId)
        if (targetGroup?.collapsed) {
          onToggleGroupCollapse(targetGroup.id, false)
        }
      }

      const message = formatDropToast(draggedRepo, res.destination)
      setLiveAnnouncement(message ?? '')
      onReorderCommit({
        repoOrders: res.orderItems,
        nextRepos: res.repos,
        toastMessage: message,
      })
    },
    [formatDropToast, groups, onReorderCommit, onToggleGroupCollapse, repos],
  )

  const handleCommitGroupDrop = useCallback(
    (draggedGroupId: string, targetGroupId: string, position: 'before' | 'after') => {
      const draggedGroup = groups.find((g) => g.id === draggedGroupId)
      const res = applyGroupDrop(groups, draggedGroupId, targetGroupId, position)
      if (!res.changed || !draggedGroup) return

      const message = t('shell.sidebar.orderUpdatedToast', { name: draggedGroup.name })
      setLiveAnnouncement(message)
      onReorderCommit({
        groupIds: res.orderedGroupIds,
        nextGroups: res.groups,
        toastMessage: message,
      })
    },
    [groups, onReorderCommit, t],
  )

  const { activeDrag, ghostRef, startPointerTracking, consumeSuppressedClick } =
    useSidebarRepoDnd({
      groups,
      treeRef,
      disabled: creatingGroup || editingGroupId !== null,
      onBeforeDragStart: () => setContextMenu(null),
      onAutoExpandGroup: (groupId) => onToggleGroupCollapse(groupId, false),
      onCommitRepoDrop: handleCommitRepoDrop,
      onCommitGroupDrop: handleCommitGroupDrop,
    })

  const openRepoMenu = useCallback(
    (repo: RepoRecord, clientX: number, clientY: number, triggerEl: HTMLElement | null) => {
      onCloseExternalMenus?.()
      const estimatedHeight = REPO_MENU_BASE_HEIGHT + groups.length * 30
      const pos = clampContextMenuPosition(
        clientX,
        clientY,
        MENU_ESTIMATED_WIDTH,
        estimatedHeight,
        window.innerWidth,
        window.innerHeight,
      )
      setContextMenu({
        kind: 'repo',
        repo,
        left: pos.left,
        top: pos.top,
        triggerEl,
      })
    },
    [groups.length, onCloseExternalMenus],
  )

  const openGroupMenu = useCallback(
    (
      group: RepoGroupRecord,
      clientX: number,
      clientY: number,
      triggerEl: HTMLElement | null,
    ) => {
      onCloseExternalMenus?.()
      const pos = clampContextMenuPosition(
        clientX,
        clientY,
        MENU_ESTIMATED_WIDTH,
        GROUP_MENU_ESTIMATED_HEIGHT,
        window.innerWidth,
        window.innerHeight,
      )
      setContextMenu({
        kind: 'group',
        group,
        left: pos.left,
        top: pos.top,
        triggerEl,
      })
    },
    [onCloseExternalMenus],
  )

  const commitInlineCreate = useCallback(
    async (submit: boolean) => {
      if (createSettledRef.current) return
      createSettledRef.current = true
      const rawName = createInputRef.current?.value.trim() ?? ''
      setCreatingGroup(false)
      if (!submit || !rawName) return
      await onCreateGroup(rawName)
    },
    [onCreateGroup],
  )

  const commitInlineRename = useCallback(
    async (group: RepoGroupRecord, submit: boolean) => {
      if (renameSettledRef.current) return
      renameSettledRef.current = true
      const rawName = renameInputRef.current?.value.trim() ?? ''
      setEditingGroupId(null)
      if (!submit || !rawName || rawName === group.name) return
      await onRenameGroup(group.id, rawName)
    },
    [onRenameGroup],
  )

  const focusNodeLater = useCallback((selector: string) => {
    window.requestAnimationFrame(() => {
      treeRef.current?.querySelector<HTMLElement>(selector)?.focus()
    })
  }, [])

  const handleRepoKeyDown = useCallback(
    (repo: RepoRecord, event: ReactKeyboardEvent<HTMLButtonElement>) => {
      if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
        event.preventDefault()
        event.stopPropagation()
        const delta = event.key === 'ArrowUp' ? -1 : 1
        const res = stepMoveRepo(groups, repos, repo.id, delta)
        if (!res.changed) return
        const message = t('shell.sidebar.orderUpdatedToast', { name: repo.name })
        setLiveAnnouncement(message)
        onReorderCommit({
          repoOrders: res.orderItems,
          nextRepos: res.repos,
          toastMessage: message,
        })
        focusNodeLater(`[data-dnd-repo-id="${CSS.escape(repo.id)}"]`)
      } else if (event.shiftKey && event.key === 'F10') {
        event.preventDefault()
        const rect = event.currentTarget.getBoundingClientRect()
        openRepoMenu(repo, rect.left + 24, rect.bottom + 4, event.currentTarget)
      }
    },
    [focusNodeLater, groups, onReorderCommit, openRepoMenu, repos, t],
  )

  const handleGroupKeyDown = useCallback(
    (group: RepoGroupRecord, event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
        event.preventDefault()
        event.stopPropagation()
        const delta = event.key === 'ArrowUp' ? -1 : 1
        const res = stepMoveGroup(groups, group.id, delta)
        if (!res.changed) return
        const message = t('shell.sidebar.orderUpdatedToast', { name: group.name })
        setLiveAnnouncement(message)
        onReorderCommit({
          groupIds: res.orderedGroupIds,
          nextGroups: res.groups,
          toastMessage: message,
        })
        focusNodeLater(`[data-dnd-group-id="${CSS.escape(group.id)}"]`)
        return
      }
      if (event.key === 'ArrowLeft' && !group.collapsed) {
        event.preventDefault()
        onToggleGroupCollapse(group.id, true)
      } else if (event.key === 'ArrowRight' && group.collapsed) {
        event.preventDefault()
        onToggleGroupCollapse(group.id, false)
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        onToggleGroupCollapse(group.id, !group.collapsed)
      } else if (event.key === 'F2') {
        event.preventDefault()
        setEditingGroupId(group.id)
      } else if (event.shiftKey && event.key === 'F10') {
        event.preventDefault()
        const rect = event.currentTarget.getBoundingClientRect()
        openGroupMenu(group, rect.left + 24, rect.bottom + 4, event.currentTarget)
      }
    },
    [focusNodeLater, groups, onReorderCommit, onToggleGroupCollapse, openGroupMenu, t],
  )

  const activeDropTarget = activeDrag?.dropTarget ?? null
  const draggingRepo =
    activeDrag?.kind === 'repo'
      ? repos.find((r) => r.id === activeDrag.id) ?? null
      : null
  const draggingGroup =
    activeDrag?.kind === 'group'
      ? groups.find((g) => g.id === activeDrag.id) ?? null
      : null

  const renderRepoRow = (repo: RepoRecord, isPinned: boolean) => {
    const active = repo.id === activeRepoId
    const menuOpenForRepo = contextMenu?.kind === 'repo' && contextMenu.repo.id === repo.id
    const isDraggingThis = activeDrag?.kind === 'repo' && activeDrag.id === repo.id
    const dropPos =
      activeDropTarget?.type === 'repo' && activeDropTarget.repoId === repo.id
        ? activeDropTarget.position
        : null

    return (
      <li key={repo.id} className="relative">
        {dropPos === 'before' && <DropInsertionLine className="mb-1" />}
        <button
          type="button"
          data-dnd-repo-id={repo.id}
          aria-haspopup="menu"
          aria-expanded={menuOpenForRepo || undefined}
          aria-current={active ? 'true' : undefined}
          onPointerDown={(event) => startPointerTracking('repo', repo.id, event)}
          onClick={() => {
            if (consumeSuppressedClick()) return
            setContextMenu(null)
            onSelectRepo(repo.id)
            onClose?.()
          }}
          onKeyDown={(event) => handleRepoKeyDown(repo, event)}
          onContextMenu={(event: ReactMouseEvent<HTMLButtonElement>) => {
            event.preventDefault()
            event.stopPropagation()
            openRepoMenu(repo, event.clientX, event.clientY, event.currentTarget)
          }}
          className={cn(
            'group focus-ring relative flex h-8 w-full items-center justify-between gap-2 rounded-[var(--radius-sm)] border pl-5 pr-2.5 text-left cursor-pointer',
            'transition-[color,background-color,border-color,opacity] duration-150',
            isDraggingThis
              ? 'border-dashed border-[var(--border-hover)] bg-transparent opacity-35'
              : active
                ? 'type-compact-medium border-transparent bg-[var(--selected)] text-[var(--text-primary)]'
                : 'type-compact border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
          )}
        >
          <span
            aria-hidden="true"
            className="pointer-events-none absolute left-1 top-1/2 -translate-y-1/2 text-[var(--text-quaternary)] opacity-0 transition-[opacity] duration-150 group-hover:opacity-100 group-focus-visible:opacity-100"
          >
            <GripVertical className="h-3 w-3" strokeWidth={1.75} />
          </span>

          <span className="flex min-w-0 items-center gap-2">
            {isPinned ? (
              <Pin
                aria-hidden="true"
                strokeWidth={1.65}
                className={cn(
                  'h-3.5 w-3.5 shrink-0',
                  active ? 'text-[var(--text-primary)]' : 'text-[var(--text-tertiary)]',
                )}
              />
            ) : (
              <FolderGit2
                aria-hidden="true"
                strokeWidth={1.65}
                className={cn(
                  'h-3.5 w-3.5 shrink-0',
                  active ? 'text-[var(--text-primary)]' : 'text-[var(--text-tertiary)]',
                )}
              />
            )}
            <span className="truncate">{repo.name}</span>
          </span>

          {repo.headLabel && (
            <span className="type-meta-mono max-w-[74px] shrink-0 truncate text-[var(--text-tertiary)]">
              {repo.headLabel}
            </span>
          )}
        </button>
        {dropPos === 'after' && <DropInsertionLine className="mt-1" />}
      </li>
    )
  }

  const viewItems: readonly {
    id: WorkspaceViewId
    label: string
    shortcut: number
    icon: typeof GitPullRequestDraft
    count?: number
  }[] = [
    {
      id: 'changes',
      label: t('shell.nav.changes'),
      shortcut: 1,
      icon: GitPullRequestDraft,
    },
    {
      id: 'history',
      label: t('shell.nav.history'),
      shortcut: 2,
      icon: GitCommitHorizontal,
    },
    {
      id: 'worktrees',
      label: t('shell.nav.worktrees'),
      shortcut: 3,
      icon: FolderTree,
      count: worktreeCount > 1 ? worktreeCount : undefined,
    },
  ]

  const canShowUngroupedDropTarget =
    tree.hasGroups &&
    tree.ungrouped.length === 0 &&
    draggingRepo !== null &&
    (draggingRepo.groupId !== null || draggingRepo.pinnedAt !== null)

  const canShowPinnedZone = tree.pinned.length > 0

  return (
    <div className="flex h-full w-[var(--sidebar-width)] flex-col bg-[var(--bg)] select-none">
      {/* macOS 交通灯顶部拖拽安全区（tokens.css 例外 #1，浏览器窄屏抽屉不占位） */}
      {(desktopRuntime || !showCloseButton) && (
        <div
          data-tauri-drag-region
          className="h-[var(--traffic-light-safe-height)] shrink-0"
        />
      )}

      {/* 品牌头：几何 SVG Logo + MonoGit */}
      <div
        data-tauri-drag-region
        className={cn(
          'flex items-center justify-between gap-2 px-4 pb-3',
          desktopRuntime || !showCloseButton ? 'pt-1' : 'pt-3',
        )}
      >
        <div data-tauri-drag-region className="flex min-w-0 items-center gap-2.5">
          <BrandMark />
          <span
            data-tauri-drag-region
            className="type-panel-title truncate text-[var(--text-primary)]"
          >
            MonoGit
          </span>
        </div>

        {showCloseButton && onClose && (
          <Tooltip content={t('shell.sidebar.close')} side="left" className="no-drag">
            <button
              type="button"
              onClick={onClose}
              aria-label={t('shell.sidebar.close')}
              className="no-drag focus-ring inline-flex h-8 w-8 items-center justify-center rounded-[var(--radius-sm)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <X className="h-4 w-4" strokeWidth={1.65} />
            </button>
          </Tooltip>
        )}
      </div>

      {/* 中部可滚动区：仓库分组书签 + 视图导航 */}
      <OverlayScrollArea
        as="nav"
        ariaLabel={t('shell.nav.ariaLabel')}
        viewportClassName="px-3 pb-4"
        thumbInset={4}
      >
        <div className="space-y-5">
          {/* 本地仓库列表（置顶 + 未分组 + 分组） */}
          <div ref={treeRef} className="space-y-1.5">
            <div className="flex items-center justify-between px-2 pt-1">
              <span className="type-meta text-[var(--text-tertiary)]">
                {t('shell.sidebar.reposTitle')}
              </span>
              <div className="flex items-center gap-0.5">
                <Tooltip content={t('shell.sidebar.newGroupTooltip')} side="bottom">
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null)
                      setCreatingGroup(true)
                    }}
                    aria-label={t('shell.sidebar.newGroupTooltip')}
                    className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <ListPlus className="h-3.5 w-3.5" strokeWidth={1.65} />
                  </button>
                </Tooltip>
                <Tooltip content={t('shell.sidebar.openRepoTooltip')} side="right">
                  <button
                    type="button"
                    onClick={() => onAddRepo(null)}
                    aria-label={t('shell.sidebar.openRepoTooltip')}
                    className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <FolderPlus className="h-3.5 w-3.5" strokeWidth={1.65} />
                  </button>
                </Tooltip>
              </div>
            </div>

            {repos.length === 0 && !tree.hasGroups && !creatingGroup ? (
              <button
                type="button"
                onClick={() => onAddRepo(null)}
                className="focus-ring flex h-8 w-full items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-dashed border-[var(--border)] px-2.5 text-left text-[var(--text-tertiary)] transition-[border-color,color,background-color] duration-150 hover:border-[var(--border-hover)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <span className="type-compact truncate">{t('shell.sidebar.openRepo')}</span>
                <Kbd>⌘O</Kbd>
              </button>
            ) : (
              <div className="space-y-2">
                {/* 1. 置顶仓库区 */}
                {canShowPinnedZone && (
                  <div
                    data-dnd-pinned-zone="true"
                    className={cn(
                      'space-y-0.5 rounded-[var(--radius-sm)] transition-[background-color,border-color] duration-150',
                      activeDropTarget?.type === 'pinned-zone' &&
                        'border border-[var(--border-hover)] bg-[var(--accent-soft)] p-1',
                    )}
                  >
                    {tree.hasGroups && (
                      <div className="flex items-center justify-between px-2 py-0.5">
                        <span className="type-meta inline-flex items-center gap-1 text-[var(--text-quaternary)]">
                          <Pin className="h-3 w-3" strokeWidth={1.65} aria-hidden="true" />
                          <span>{t('shell.sidebar.pinnedTitle')}</span>
                        </span>
                        <span className="type-meta-mono text-[var(--text-quaternary)]">
                          {tree.pinned.length}
                        </span>
                      </div>
                    )}
                    <ul className="space-y-0.5" role="list">
                      {tree.pinned.map((repo) => renderRepoRow(repo, true))}
                    </ul>
                    {!tree.hasGroups && tree.ungrouped.length > 0 && (
                      <div className="mx-1.5 my-1 border-b border-[var(--border-subtle)]" />
                    )}
                  </div>
                )}

                {/* 2. 未分组仓库区 */}
                {!tree.hasGroups ? (
                  tree.ungrouped.length > 0 && (
                    <ul className="space-y-0.5" role="list">
                      {tree.ungrouped.map((repo) => renderRepoRow(repo, false))}
                    </ul>
                  )
                ) : (
                  <>
                    {tree.ungrouped.length > 0 && (
                      <div
                        data-dnd-ungrouped-zone="true"
                        className={cn(
                          'space-y-0.5 rounded-[var(--radius-sm)] transition-[background-color,border-color] duration-150',
                          activeDropTarget?.type === 'ungrouped-zone' &&
                            'border border-[var(--border-hover)] bg-[var(--accent-soft)] p-1',
                        )}
                      >
                        <div className="flex items-center justify-between px-2 py-0.5">
                          <span className="type-meta text-[var(--text-quaternary)]">
                            {t('shell.sidebar.ungroupedTitle')}
                          </span>
                          <span className="type-meta-mono text-[var(--text-quaternary)]">
                            {tree.ungrouped.length}
                          </span>
                        </div>
                        <ul className="space-y-0.5" role="list">
                          {tree.ungrouped.map((repo) => renderRepoRow(repo, false))}
                        </ul>
                      </div>
                    )}

                    {/* 3. 具名分组区 */}
                    <div className="space-y-1.5">
                      {tree.groups.map(({ group, repos: groupRepos }) => {
                        const isDraggingThisGroup =
                          activeDrag?.kind === 'group' && activeDrag.id === group.id
                        const groupDropPos =
                          activeDropTarget?.type === 'group-reorder' &&
                          activeDropTarget.groupId === group.id
                            ? activeDropTarget.position
                            : null
                        const headerDropActive =
                          activeDropTarget?.type === 'group-header' &&
                          activeDropTarget.groupId === group.id
                        const emptySlotActive =
                          activeDropTarget?.type === 'group-empty' &&
                          activeDropTarget.groupId === group.id
                        const isAutoExpanding =
                          activeDrag?.autoExpandGroupId === group.id && group.collapsed
                        const hasActiveInCollapsed =
                          group.collapsed && groupRepos.some((r) => r.id === activeRepoId)
                        const menuOpenForGroup =
                          contextMenu?.kind === 'group' && contextMenu.group.id === group.id

                        return (
                          <div key={group.id} className="relative">
                            {groupDropPos === 'before' && <DropInsertionLine className="mb-1" />}

                            <div
                              className={cn(
                                'space-y-0.5 transition-[opacity] duration-150',
                                isDraggingThisGroup && 'opacity-35',
                              )}
                            >
                              {editingGroupId === group.id ? (
                                <div className="flex h-7 items-center rounded-[var(--radius-sm)] border border-[var(--border-hover)] bg-[var(--surface)] px-2">
                                  <input
                                    ref={renameInputRef}
                                    type="text"
                                    defaultValue={group.name}
                                    aria-label={t('shell.sidebar.groupNameAria')}
                                    placeholder={t('shell.sidebar.groupNamePlaceholder')}
                                    onKeyDown={(event) => {
                                      if (event.key === 'Enter') {
                                        event.preventDefault()
                                        void commitInlineRename(group, true)
                                      } else if (event.key === 'Escape') {
                                        event.preventDefault()
                                        void commitInlineRename(group, false)
                                      }
                                    }}
                                    onBlur={() => {
                                      void commitInlineRename(group, true)
                                    }}
                                    className="type-meta w-full bg-transparent font-medium text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)] outline-none"
                                  />
                                </div>
                              ) : (
                                <div
                                  role="button"
                                  tabIndex={0}
                                  data-dnd-group-id={group.id}
                                  aria-expanded={!group.collapsed}
                                  aria-haspopup="menu"
                                  onPointerDown={(event) =>
                                    startPointerTracking('group', group.id, event)
                                  }
                                  onClick={() => {
                                    if (consumeSuppressedClick()) return
                                    setContextMenu(null)
                                    onToggleGroupCollapse(group.id, !group.collapsed)
                                  }}
                                  onDoubleClick={(event) => {
                                    event.stopPropagation()
                                    setEditingGroupId(group.id)
                                  }}
                                  onKeyDown={(event) => handleGroupKeyDown(group, event)}
                                  onContextMenu={(event) => {
                                    event.preventDefault()
                                    event.stopPropagation()
                                    openGroupMenu(
                                      group,
                                      event.clientX,
                                      event.clientY,
                                      event.currentTarget,
                                    )
                                  }}
                                  className={cn(
                                    'group focus-ring relative flex h-7 w-full items-center justify-between gap-1 rounded-[var(--radius-sm)] border pl-5 pr-1 cursor-pointer',
                                    'transition-[color,background-color,border-color] duration-150',
                                    headerDropActive
                                      ? 'border-[var(--border-hover)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                                      : 'border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                                  )}
                                >
                                  <span
                                    aria-hidden="true"
                                    className="pointer-events-none absolute left-1 top-1/2 -translate-y-1/2 text-[var(--text-quaternary)] opacity-0 transition-[opacity] duration-150 group-hover:opacity-100 group-focus-visible:opacity-100"
                                  >
                                    <GripVertical className="h-3 w-3" strokeWidth={1.75} />
                                  </span>

                                  <span className="flex min-w-0 items-center gap-1.5">
                                    {group.collapsed ? (
                                      <ChevronRight
                                        aria-hidden="true"
                                        className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                                        strokeWidth={1.65}
                                      />
                                    ) : (
                                      <ChevronDown
                                        aria-hidden="true"
                                        className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                                        strokeWidth={1.65}
                                      />
                                    )}
                                    <span className="type-meta truncate font-medium">
                                      {group.name}
                                    </span>
                                    {hasActiveInCollapsed && (
                                      <span
                                        title={t('shell.sidebar.activeInCollapsedAria')}
                                        aria-label={t('shell.sidebar.activeInCollapsedAria')}
                                        className="h-[5px] w-[5px] shrink-0 rounded-[var(--radius-pill)] bg-[var(--accent)]"
                                      />
                                    )}
                                  </span>

                                  <span className="flex shrink-0 items-center gap-1">
                                    {headerDropActive && (
                                      <span className="type-badge rounded-[var(--radius-pill)] border border-[var(--border)] bg-[var(--surface)] px-1.5 py-0.5 text-[var(--text-primary)]">
                                        {group.collapsed
                                          ? t('shell.sidebar.autoExpandHint')
                                          : t('shell.sidebar.dropIntoGroup')}
                                      </span>
                                    )}
                                    <span className="type-meta-mono px-0.5 text-[var(--text-quaternary)]">
                                      {groupRepos.length}
                                    </span>
                                    <Tooltip
                                      content={t('shell.sidebar.groupActionsAria', {
                                        name: group.name,
                                      })}
                                      side="right"
                                    >
                                      <button
                                        type="button"
                                        data-no-drag-item="true"
                                        aria-haspopup="menu"
                                        aria-expanded={menuOpenForGroup || undefined}
                                        aria-label={t('shell.sidebar.groupActionsAria', {
                                          name: group.name,
                                        })}
                                        onClick={(event) => {
                                          event.stopPropagation()
                                          const rect = event.currentTarget.getBoundingClientRect()
                                          openGroupMenu(
                                            group,
                                            rect.right,
                                            rect.bottom + 4,
                                            event.currentTarget,
                                          )
                                        }}
                                        className={cn(
                                          'focus-ring inline-flex h-5 w-5 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color,opacity] duration-150 hover:bg-[var(--surface)] hover:text-[var(--text-primary)] cursor-pointer',
                                          menuOpenForGroup
                                            ? 'opacity-100'
                                            : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100',
                                        )}
                                      >
                                        <MoreHorizontal className="h-3.5 w-3.5" strokeWidth={1.75} />
                                      </button>
                                    </Tooltip>
                                  </span>

                                  {isAutoExpanding && (
                                    <span
                                      aria-hidden="true"
                                      className="mono-expand-bar pointer-events-none absolute bottom-0 left-2 right-2 h-[2px] rounded-[var(--radius-pill)] bg-[var(--accent)]"
                                    />
                                  )}
                                </div>
                              )}

                              {!group.collapsed && (
                                <div className="ml-[11px] border-l border-[var(--border-subtle)] pl-2">
                                  {groupRepos.length === 0 ? (
                                    <button
                                      type="button"
                                      data-dnd-empty-group-id={group.id}
                                      onClick={() => onAddRepo(group.id)}
                                      className={cn(
                                        'type-meta focus-ring flex h-8 w-full items-center justify-center rounded-[var(--radius-sm)] border border-dashed px-2 text-center transition-[border-color,background-color,color] duration-150 cursor-pointer',
                                        emptySlotActive
                                          ? 'border-solid border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                                          : 'border-[var(--border)] text-[var(--text-quaternary)] hover:border-[var(--border-hover)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                                      )}
                                    >
                                      {t('shell.sidebar.emptyGroupSlot')}
                                    </button>
                                  ) : (
                                    <ul className="space-y-0.5" role="list">
                                      {groupRepos.map((repo) => renderRepoRow(repo, false))}
                                    </ul>
                                  )}
                                </div>
                              )}
                            </div>

                            {groupDropPos === 'after' && <DropInsertionLine className="mt-1" />}
                          </div>
                        )
                      })}
                    </div>

                    {canShowUngroupedDropTarget && (
                      <div
                        data-dnd-ungrouped-zone="true"
                        className={cn(
                          'type-meta flex h-8 w-full items-center justify-center rounded-[var(--radius-sm)] border border-dashed px-2.5 transition-[border-color,background-color,color] duration-150',
                          activeDropTarget?.type === 'ungrouped-zone'
                            ? 'border-solid border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                            : 'border-[var(--border-hover)] text-[var(--text-tertiary)]',
                        )}
                      >
                        {t('shell.sidebar.dropToUngroup')}
                      </div>
                    )}
                  </>
                )}
              </div>
            )}

            {/* 内联新建分组输入框 */}
            {creatingGroup && (
              <div className="pt-0.5">
                <div className="flex h-7 items-center rounded-[var(--radius-sm)] border border-[var(--border-hover)] bg-[var(--surface)] px-2">
                  <input
                    ref={createInputRef}
                    type="text"
                    aria-label={t('shell.sidebar.groupNameAria')}
                    placeholder={t('shell.sidebar.groupNamePlaceholder')}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        void commitInlineCreate(true)
                      } else if (event.key === 'Escape') {
                        event.preventDefault()
                        void commitInlineCreate(false)
                      }
                    }}
                    onBlur={() => {
                      const hasText = Boolean(createInputRef.current?.value.trim())
                      void commitInlineCreate(hasText)
                    }}
                    className="type-meta w-full bg-transparent font-medium text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)] outline-none"
                  />
                </div>
              </div>
            )}
          </div>

          {/* 主视图切换 */}
          <div className="space-y-1">
            <ul className="space-y-0.5" role="list">
              {viewItems.map((item) => {
                const Icon = item.icon
                const active = activeView === item.id
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      onClick={() => {
                        onSelectView(item.id)
                        onClose?.()
                      }}
                      aria-current={active ? 'page' : undefined}
                      aria-label={t('shell.nav.shortcutSuffix', {
                        label: item.label,
                        num: item.shortcut,
                      })}
                      className={cn(
                        'group focus-ring flex h-9 w-full items-center justify-between gap-2 rounded-[var(--radius-control)] border px-3 text-left cursor-pointer',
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
                        <Kbd className="opacity-0 transition-[opacity] duration-150 group-hover:opacity-100 group-focus-visible:opacity-100">
                          ⌘{item.shortcut}
                        </Kbd>
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          </div>

          {/* 分支折叠树（已确认决策 1：本地 + 远程 + 右键 CRUD） */}
          {activeRepoId && (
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
                        setContextMenu(null)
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

                            return (
                              <li key={`sb-l:${branch.name}`} className="group relative flex items-center">
                                <button
                                  type="button"
                                  aria-haspopup="menu"
                                  aria-current={isCur ? 'true' : undefined}
                                  onClick={() => {
                                    setContextMenu(null)
                                    if (isCur) {
                                      onClose?.()
                                      return
                                    }
                                    if (occupiedElsewhere && branch.worktreePath) {
                                      onSwitchWorktree?.(branch.worktreePath)
                                    } else {
                                      onSwitchBranch?.(branch.name)
                                    }
                                    onClose?.()
                                  }}
                                  onKeyDown={(event) => {
                                    if (event.shiftKey && event.key === 'F10') {
                                      event.preventDefault()
                                      setContextMenu(null)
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
                                    setContextMenu(null)
                                    onOpenBranchMenu?.(
                                      branch,
                                      event.clientX,
                                      event.clientY,
                                      event.currentTarget,
                                    )
                                  }}
                                  className={cn(
                                    'focus-ring flex h-8 w-full items-center justify-between gap-1.5 rounded-[var(--radius-sm)] border px-2 pr-7 text-left cursor-pointer',
                                    'transition-[color,background-color,border-color] duration-150',
                                    isCur
                                      ? 'border-transparent bg-transparent text-[var(--text-primary)] hover:bg-[var(--surface-hover)]'
                                      : 'border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                                  )}
                                >
                                  <span className="flex min-w-0 items-center gap-1.5">
                                    {isCur ? (
                                      <Check
                                        aria-hidden="true"
                                        className="h-3.5 w-3.5 shrink-0 text-[var(--text-primary)]"
                                        strokeWidth={1.8}
                                      />
                                    ) : (
                                      <GitBranch
                                        aria-hidden="true"
                                        className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                                        strokeWidth={1.65}
                                      />
                                    )}
                                    <span
                                      className={cn(
                                        'type-compact truncate font-mono',
                                        isCur && 'font-medium',
                                      )}
                                    >
                                      {branch.name}
                                    </span>
                                  </span>

                                  <span className="flex shrink-0 items-center gap-1">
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
                                      setContextMenu(null)
                                      const rect = event.currentTarget.getBoundingClientRect()
                                      onOpenBranchMenu?.(
                                        branch,
                                        rect.right + 4,
                                        rect.bottom + 4,
                                        event.currentTarget,
                                      )
                                    }}
                                    className="focus-ring absolute right-1 inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] opacity-0 transition-[opacity,color,background-color] duration-150 hover:bg-[var(--surface)] hover:text-[var(--text-primary)] group-hover:opacity-100 focus-visible:opacity-100 cursor-pointer"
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
                            {remoteBranches.map((branch) => (
                              <li key={`sb-r:${branch.name}`} className="group relative flex items-center">
                                <button
                                  type="button"
                                  aria-haspopup="menu"
                                  onClick={() => {
                                    setContextMenu(null)
                                    onRequestCheckoutRemote?.(branch)
                                    onClose?.()
                                  }}
                                  onKeyDown={(event) => {
                                    if (event.shiftKey && event.key === 'F10') {
                                      event.preventDefault()
                                      setContextMenu(null)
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
                                    setContextMenu(null)
                                    onOpenBranchMenu?.(
                                      branch,
                                      event.clientX,
                                      event.clientY,
                                      event.currentTarget,
                                    )
                                  }}
                                  className="focus-ring flex h-8 w-full items-center gap-1.5 rounded-[var(--radius-sm)] border border-transparent px-2 pr-7 text-left text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                                >
                                  <Cloud
                                    aria-hidden="true"
                                    className="h-3.5 w-3.5 shrink-0"
                                    strokeWidth={1.65}
                                  />
                                  <span className="type-compact truncate font-mono">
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
                                      setContextMenu(null)
                                      const rect = event.currentTarget.getBoundingClientRect()
                                      onOpenBranchMenu?.(
                                        branch,
                                        rect.right + 4,
                                        rect.bottom + 4,
                                        event.currentTarget,
                                      )
                                    }}
                                    className="focus-ring absolute right-1 inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] opacity-0 transition-[opacity,color,background-color] duration-150 hover:bg-[var(--surface)] hover:text-[var(--text-primary)] group-hover:opacity-100 focus-visible:opacity-100 cursor-pointer"
                                  >
                                    <MoreHorizontal className="h-3.5 w-3.5" strokeWidth={1.7} />
                                  </button>
                                </Tooltip>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                  </div>
                )
              )}
            </div>
          )}
        </div>
      </OverlayScrollArea>

      {/* 底部固定区：设置入口 */}
      <div className="mt-auto shrink-0 border-t border-[var(--border-subtle)] px-3 py-3">
        <button
          type="button"
          onClick={() => {
            onOpenSettings()
            onClose?.()
          }}
          aria-haspopup="dialog"
          aria-expanded={settingsOpen}
          aria-label={t('shell.settings.ariaLabel')}
          className={cn(
            'group focus-ring flex h-9 w-full items-center justify-between gap-2 rounded-[var(--radius-control)] border px-3 text-left cursor-pointer',
            'transition-[color,background-color,border-color] duration-150',
            settingsOpen
              ? 'type-body-medium border-[var(--border)] bg-[var(--surface)] text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
              : 'type-body border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
          )}
        >
          <span className="flex min-w-0 items-center gap-2.5">
            <Settings
              aria-hidden="true"
              strokeWidth={1.65}
              className={cn(
                'h-4 w-4 shrink-0 transition-[color] duration-150',
                settingsOpen
                  ? 'text-[var(--text-primary)]'
                  : 'text-[var(--text-tertiary)] group-hover:text-[var(--text-primary)]',
              )}
            />
            <span className="truncate">{t('shell.settings')}</span>
          </span>

          <Kbd className="opacity-0 transition-[opacity] duration-150 group-hover:opacity-100 group-focus-visible:opacity-100">
            ⌘,
          </Kbd>
        </button>
      </div>

      {/* 屏幕阅读器顺序变更播报 */}
      <div className="sr-only" aria-live="polite">
        {liveAnnouncement}
      </div>

      {/* 右键上下文菜单 Portal */}
      {(() => {
        const menuTree = (
          <AnimatePresence>
            {contextMenu && (
              <motion.div
                ref={menuRef}
                role="menu"
                aria-label={
                  contextMenu.kind === 'repo'
                    ? t('shell.sidebar.repoMenuAria', { name: contextMenu.repo.name })
                    : t('shell.sidebar.groupMenuAria', { name: contextMenu.group.name })
                }
                initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
                animate={reducedMotion ? { opacity: 1 } : { opacity: 1, scale: 1 }}
                exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
                transition={
                  reducedMotion ? motionTransitions.reduced : motionTransitions.springSnappy
                }
                style={{
                  top: `${adjustedMenuPos?.menu === contextMenu ? adjustedMenuPos.top : contextMenu.top}px`,
                  left: `${adjustedMenuPos?.menu === contextMenu ? adjustedMenuPos.left : contextMenu.left}px`,
                }}
                className="fixed z-[70] max-h-[calc(100vh-16px)] min-w-[208px] max-w-[min(244px,calc(100vw-16px))] overflow-y-auto overscroll-contain rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] p-1 shadow-[var(--shadow-elevated)] outline-none select-none"
              >
                {contextMenu.kind === 'repo' ? (
                  (() => {
                    const targetRepo = contextMenu.repo
                    const isPinned = targetRepo.pinnedAt !== null
                    const { canMoveUp, canMoveDown } = canStepMoveRepo(
                      groups,
                      repos,
                      targetRepo.id,
                    )

                    return (
                      <>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setContextMenu(null)
                            onRevealRepoPath(targetRepo.path)
                            onClose?.()
                          }}
                          className="type-compact focus-ring flex h-8 w-full cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--text-primary)] transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)]"
                        >
                          <FolderOpen
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">{t('topbar.revealInFinder')}</span>
                        </button>

                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setContextMenu(null)
                            onCopyRepoPath(targetRepo.path)
                            onClose?.()
                          }}
                          className="type-compact focus-ring flex h-8 w-full cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--text-primary)] transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)]"
                        >
                          <Copy
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">{t('topbar.copyPath')}</span>
                        </button>

                        <div className="my-1 border-t border-[var(--border-subtle)]" />

                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setContextMenu(null)
                            onTogglePinRepo(targetRepo)
                          }}
                          className="type-compact focus-ring flex h-8 w-full cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--text-primary)] transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)]"
                        >
                          {isPinned ? (
                            <PinOff
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                              strokeWidth={1.65}
                            />
                          ) : (
                            <Pin
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                              strokeWidth={1.65}
                            />
                          )}
                          <span className="truncate">
                            {isPinned
                              ? t('shell.sidebar.unpinRepo')
                              : t('shell.sidebar.pinRepo')}
                          </span>
                        </button>

                        <div className="my-1 border-t border-[var(--border-subtle)]" />

                        <div className="type-meta px-2.5 py-1 text-[var(--text-tertiary)]">
                          {t('shell.sidebar.moveToGroup')}
                        </div>
                        <div className="space-y-0.5 pl-1">
                          {sortedGroups.map((grp) => {
                            const isCurrent = !isPinned && targetRepo.groupId === grp.id
                            return (
                              <button
                                key={grp.id}
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                  setContextMenu(null)
                                  const res = moveRepoToGroup(groups, repos, targetRepo.id, grp.id)
                                  if (grp.collapsed) {
                                    onToggleGroupCollapse(grp.id, false)
                                  }
                                  if (!res.changed) return
                                  onReorderCommit({
                                    repoOrders: res.orderItems,
                                    nextRepos: res.repos,
                                    toastMessage: t('shell.sidebar.repoMovedToGroupToast', {
                                      name: targetRepo.name,
                                      group: grp.name,
                                    }),
                                  })
                                }}
                                className="type-meta focus-ring flex h-7 w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-xs)] px-2 text-left text-[var(--text-primary)] transition-[background-color] duration-150 hover:bg-[var(--surface-hover)]"
                              >
                                <span className="truncate">{grp.name}</span>
                                {isCurrent && (
                                  <Check
                                    aria-hidden="true"
                                    className="h-3.5 w-3.5 shrink-0 text-[var(--text-primary)]"
                                    strokeWidth={1.8}
                                  />
                                )}
                              </button>
                            )
                          })}

                          {(targetRepo.groupId !== null || isPinned) && (
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                setContextMenu(null)
                                const res = moveRepoToGroup(groups, repos, targetRepo.id, null)
                                if (!res.changed) return
                                onReorderCommit({
                                  repoOrders: res.orderItems,
                                  nextRepos: res.repos,
                                  toastMessage: t('shell.sidebar.repoMovedToUngroupedToast', {
                                    name: targetRepo.name,
                                  }),
                                })
                              }}
                              className="type-meta focus-ring flex h-7 w-full cursor-pointer items-center gap-2 rounded-[var(--radius-xs)] px-2 text-left text-[var(--text-secondary)] transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                            >
                              <span className="truncate">
                                {t('shell.sidebar.removeFromGroup')}
                              </span>
                            </button>
                          )}

                          <button
                            type="button"
                            role="menuitem"
                            onClick={async () => {
                              setContextMenu(null)
                              let index = groups.length + 1
                              let candidate = t('shell.sidebar.defaultNewGroupName', { index })
                              while (
                                groups.some(
                                  (g) => g.name.toLowerCase() === candidate.toLowerCase(),
                                )
                              ) {
                                index += 1
                                candidate = t('shell.sidebar.defaultNewGroupName', { index })
                              }
                              const created = await onCreateGroup(candidate)
                              if (!created) return
                              const res = moveRepoToGroup(
                                [...groups, created],
                                repos,
                                targetRepo.id,
                                created.id,
                              )
                              if (res.changed) {
                                onReorderCommit({
                                  repoOrders: res.orderItems,
                                  nextRepos: res.repos,
                                })
                              }
                              setEditingGroupId(created.id)
                            }}
                            className="type-meta focus-ring flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-[var(--radius-xs)] px-2 text-left text-[var(--text-secondary)] transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                          >
                            <Plus aria-hidden="true" className="h-3 w-3 shrink-0" strokeWidth={1.75} />
                            <span className="truncate">
                              {t('shell.sidebar.createGroupAndMove')}
                            </span>
                          </button>
                        </div>

                        <div className="my-1 border-t border-[var(--border-subtle)]" />

                        <button
                          type="button"
                          role="menuitem"
                          disabled={!canMoveUp}
                          onClick={() => {
                            setContextMenu(null)
                            const res = stepMoveRepo(groups, repos, targetRepo.id, -1)
                            if (!res.changed) return
                            onReorderCommit({
                              repoOrders: res.orderItems,
                              nextRepos: res.repos,
                            })
                          }}
                          className="type-compact focus-ring flex h-8 w-full cursor-pointer items-center justify-between rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--text-primary)] transition-[background-color] duration-150 hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <span className="inline-flex items-center gap-2">
                            <ArrowUp
                              aria-hidden="true"
                              className="h-3.5 w-3.5 text-[var(--text-tertiary)]"
                              strokeWidth={1.65}
                            />
                            <span>{t('shell.sidebar.moveUp')}</span>
                          </span>
                          <span className="type-meta-mono text-[var(--text-tertiary)]">⌥↑</span>
                        </button>

                        <button
                          type="button"
                          role="menuitem"
                          disabled={!canMoveDown}
                          onClick={() => {
                            setContextMenu(null)
                            const res = stepMoveRepo(groups, repos, targetRepo.id, 1)
                            if (!res.changed) return
                            onReorderCommit({
                              repoOrders: res.orderItems,
                              nextRepos: res.repos,
                            })
                          }}
                          className="type-compact focus-ring flex h-8 w-full cursor-pointer items-center justify-between rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--text-primary)] transition-[background-color] duration-150 hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <span className="inline-flex items-center gap-2">
                            <ArrowDown
                              aria-hidden="true"
                              className="h-3.5 w-3.5 text-[var(--text-tertiary)]"
                              strokeWidth={1.65}
                            />
                            <span>{t('shell.sidebar.moveDown')}</span>
                          </span>
                          <span className="type-meta-mono text-[var(--text-tertiary)]">⌥↓</span>
                        </button>

                        <div className="my-1 border-t border-[var(--border-subtle)]" />

                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setContextMenu(null)
                            onRemoveRepo(targetRepo)
                            onClose?.()
                          }}
                          className="type-compact focus-ring flex h-8 w-full cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--danger)] transition-[background-color,color] duration-150 hover:bg-[var(--danger-soft)]"
                        >
                          <Trash2
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">{t('shell.sidebar.removeRepo')}</span>
                        </button>
                      </>
                    )
                  })()
                ) : (
                  (() => {
                    const targetGroup = contextMenu.group
                    const { canMoveUp, canMoveDown } = canStepMoveGroup(groups, targetGroup.id)
                    return (
                      <>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setContextMenu(null)
                            onAddRepo(targetGroup.id)
                            onClose?.()
                          }}
                          className="type-compact focus-ring flex h-8 w-full cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--text-primary)] transition-[background-color] duration-150 hover:bg-[var(--surface-hover)]"
                        >
                          <FolderPlus
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">{t('shell.sidebar.addRepoToGroup')}</span>
                        </button>

                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setContextMenu(null)
                            setEditingGroupId(targetGroup.id)
                          }}
                          className="type-compact focus-ring flex h-8 w-full cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--text-primary)] transition-[background-color] duration-150 hover:bg-[var(--surface-hover)]"
                        >
                          <span className="truncate">{t('shell.sidebar.renameGroup')}</span>
                        </button>

                        <div className="my-1 border-t border-[var(--border-subtle)]" />

                        <button
                          type="button"
                          role="menuitem"
                          disabled={!canMoveUp}
                          onClick={() => {
                            setContextMenu(null)
                            const res = stepMoveGroup(groups, targetGroup.id, -1)
                            if (!res.changed) return
                            onReorderCommit({
                              groupIds: res.orderedGroupIds,
                              nextGroups: res.groups,
                            })
                          }}
                          className="type-compact focus-ring flex h-8 w-full cursor-pointer items-center justify-between rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--text-primary)] transition-[background-color] duration-150 hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <span className="inline-flex items-center gap-2">
                            <ArrowUp
                              aria-hidden="true"
                              className="h-3.5 w-3.5 text-[var(--text-tertiary)]"
                              strokeWidth={1.65}
                            />
                            <span>{t('shell.sidebar.moveGroupUp')}</span>
                          </span>
                          <span className="type-meta-mono text-[var(--text-tertiary)]">⌥↑</span>
                        </button>

                        <button
                          type="button"
                          role="menuitem"
                          disabled={!canMoveDown}
                          onClick={() => {
                            setContextMenu(null)
                            const res = stepMoveGroup(groups, targetGroup.id, 1)
                            if (!res.changed) return
                            onReorderCommit({
                              groupIds: res.orderedGroupIds,
                              nextGroups: res.groups,
                            })
                          }}
                          className="type-compact focus-ring flex h-8 w-full cursor-pointer items-center justify-between rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--text-primary)] transition-[background-color] duration-150 hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <span className="inline-flex items-center gap-2">
                            <ArrowDown
                              aria-hidden="true"
                              className="h-3.5 w-3.5 text-[var(--text-tertiary)]"
                              strokeWidth={1.65}
                            />
                            <span>{t('shell.sidebar.moveGroupDown')}</span>
                          </span>
                          <span className="type-meta-mono text-[var(--text-tertiary)]">⌥↓</span>
                        </button>

                        <div className="my-1 border-t border-[var(--border-subtle)]" />

                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setContextMenu(null)
                            onRequestDeleteGroup(targetGroup)
                            onClose?.()
                          }}
                          className="type-compact focus-ring flex h-8 w-full cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--danger)] transition-[background-color,color] duration-150 hover:bg-[var(--danger-soft)]"
                        >
                          <Trash2
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">{t('shell.sidebar.deleteGroup')}</span>
                        </button>
                      </>
                    )
                  })()
                )}
              </motion.div>
            )}
          </AnimatePresence>
        )

        return typeof document !== 'undefined' ? createPortal(menuTree, document.body) : menuTree
      })()}

      {/* Drag Ghost 浮层 Portal（MW-C2：仅浮层使用 shadow-elevated，MW-M3 尊重减弱动态） */}
      {(() => {
        if (!activeDrag) return null
        const ghostNode = (
          <div
            ref={ghostRef}
            aria-hidden="true"
            style={{
              left: `${activeDrag.initialX + 12}px`,
              top: `${activeDrag.initialY - 14}px`,
              transform: reducedMotion ? undefined : 'scale(1.02)',
            }}
            className="pointer-events-none fixed z-[90] flex h-8 w-[208px] items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-[var(--border-hover)] bg-[var(--surface)] px-2.5 text-[var(--text-primary)] shadow-[var(--shadow-elevated)] select-none"
          >
            {draggingRepo ? (
              <>
                <span className="flex min-w-0 items-center gap-2">
                  {draggingRepo.pinnedAt !== null ? (
                    <Pin className="h-3.5 w-3.5 shrink-0 text-[var(--text-primary)]" strokeWidth={1.65} />
                  ) : (
                    <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-[var(--text-primary)]" strokeWidth={1.65} />
                  )}
                  <span className="type-compact-medium truncate">{draggingRepo.name}</span>
                </span>
                {draggingRepo.headLabel && (
                  <span className="type-meta-mono max-w-[70px] shrink-0 truncate text-[var(--text-tertiary)]">
                    {draggingRepo.headLabel}
                  </span>
                )}
              </>
            ) : draggingGroup ? (
              <>
                <span className="flex min-w-0 items-center gap-2">
                  <Folders className="h-3.5 w-3.5 shrink-0 text-[var(--text-primary)]" strokeWidth={1.65} />
                  <span className="type-meta truncate font-medium">{draggingGroup.name}</span>
                </span>
                <span className="type-meta-mono shrink-0 text-[var(--text-tertiary)]">
                  {tree.groups.find((s) => s.group.id === draggingGroup.id)?.repos.length ?? 0}
                </span>
              </>
            ) : null}
          </div>
        )
        return typeof document !== 'undefined' ? createPortal(ghostNode, document.body) : ghostNode
      })()}
    </div>
  )
}

export function Sidebar({
  groups,
  repos,
  activeRepoId,
  activeView,
  worktreeCount,
  branches,
  isDetached,
  activeWorktreePath,
  onSelectRepo,
  onAddRepo,
  onRemoveRepo,
  onTogglePinRepo,
  onCopyRepoPath,
  onRevealRepoPath,
  onCreateGroup,
  onRenameGroup,
  onToggleGroupCollapse,
  onRequestDeleteGroup,
  onReorderCommit,
  onSelectView,
  onSwitchBranch,
  onSwitchWorktree,
  onRequestCreateBranch,
  onRequestCheckoutRemote,
  onOpenBranchMenu,
  onCloseExternalMenus,
  settingsOpen,
  onOpenSettings,
  mobileOpen = false,
  onMobileClose,
}: SidebarProps) {
  return (
    <>
      {/* 桌面端固定 232px 左侧栏 */}
      <aside className="hidden h-full shrink-0 border-r border-[var(--border-subtle)] md:block">
        <SidebarContent
          groups={groups}
          repos={repos}
          activeRepoId={activeRepoId}
          activeView={activeView}
          worktreeCount={worktreeCount}
          branches={branches}
          isDetached={isDetached}
          activeWorktreePath={activeWorktreePath}
          onSelectRepo={onSelectRepo}
          onAddRepo={onAddRepo}
          onRemoveRepo={onRemoveRepo}
          onTogglePinRepo={onTogglePinRepo}
          onCopyRepoPath={onCopyRepoPath}
          onRevealRepoPath={onRevealRepoPath}
          onCreateGroup={onCreateGroup}
          onRenameGroup={onRenameGroup}
          onToggleGroupCollapse={onToggleGroupCollapse}
          onRequestDeleteGroup={onRequestDeleteGroup}
          onReorderCommit={onReorderCommit}
          onSelectView={onSelectView}
          onSwitchBranch={onSwitchBranch}
          onSwitchWorktree={onSwitchWorktree}
          onRequestCreateBranch={onRequestCreateBranch}
          onRequestCheckoutRemote={onRequestCheckoutRemote}
          onOpenBranchMenu={onOpenBranchMenu}
          onCloseExternalMenus={onCloseExternalMenus}
          settingsOpen={settingsOpen}
          onOpenSettings={onOpenSettings}
        />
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
            <SidebarContent
              groups={groups}
              repos={repos}
              activeRepoId={activeRepoId}
              activeView={activeView}
              worktreeCount={worktreeCount}
              branches={branches}
              isDetached={isDetached}
              activeWorktreePath={activeWorktreePath}
              onSelectRepo={onSelectRepo}
              onAddRepo={onAddRepo}
              onRemoveRepo={onRemoveRepo}
              onTogglePinRepo={onTogglePinRepo}
              onCopyRepoPath={onCopyRepoPath}
              onRevealRepoPath={onRevealRepoPath}
              onCreateGroup={onCreateGroup}
              onRenameGroup={onRenameGroup}
              onToggleGroupCollapse={onToggleGroupCollapse}
              onRequestDeleteGroup={onRequestDeleteGroup}
              onReorderCommit={onReorderCommit}
              onSelectView={onSelectView}
              onSwitchBranch={onSwitchBranch}
              onSwitchWorktree={onSwitchWorktree}
              onRequestCreateBranch={onRequestCreateBranch}
              onRequestCheckoutRemote={onRequestCheckoutRemote}
              onOpenBranchMenu={onOpenBranchMenu}
              onCloseExternalMenus={onCloseExternalMenus}
              settingsOpen={settingsOpen}
              onOpenSettings={onOpenSettings}
              showCloseButton
              onClose={onMobileClose}
            />
          </aside>
        </div>
      )}
    </>
  )
}
