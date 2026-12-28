import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import {
  Archive,
  ArrowDownToLine,
  ArrowRightLeft,
  ArrowUp,
  CheckCheck,
  ClipboardCopy,
  CloudDownload,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  Folder,
  FolderOpen,
  GitBranch,
  GitBranchPlus,
  GitCommitHorizontal,
  GitCompareArrows,
  GitMerge,
  GitPullRequest,
  History,
  Layers,
  Minus,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Tag,
  Terminal,
  Trash2,
  UserCheck,
  type LucideIcon,
} from 'lucide-react'
import { clampContextMenuPosition } from '@/lib/desktop-behavior'
import {
  resolvePreferredEditor,
  resolvePreferredTerminal,
  useExternalTools,
} from '@/lib/external-tools'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import type {
  BranchInfo,
  CommitFileChange,
  CommitSummary,
  CompareMode,
  RemoteInfo,
  StashEntry,
  StatusFile,
  TagInfo,
} from '@/lib/tauri'
import { handleMenuRovingKeyDown } from '@/components/ui/use-menu-keyboard-nav'
import {
  buildBranchWebLink,
  buildCommitWebLink,
  buildPullRequestWebLink,
  resolveRemoteForBranch,
  resolveRemoteForCommit,
  stripRemoteFromBranchName,
} from '@/modules/remote/hosting-links'
import { canDeleteLocalBranch, createBranchRefResolver } from './branch-helpers'
import type { CreateBranchDialogRequest, MergeRequestTarget } from './BranchDialogs'
import type { ChangeDirContextTarget } from './ChangesListPane'
import { collectStashablePaths, partitionDiscardFiles } from './changes-tree-helpers'
import type { InteractiveRebaseRequest, RebaseRequestTarget } from './rebase-helpers'
import type { FileHistoryDisplayMode } from './file-history-helpers'
import type { CreateTagDialogRequest } from './TagDialogs'
import { buildTagStartPointRef } from './tag-helpers'

export type GitContextMenuState =
  | {
      kind: 'branch'
      branch: BranchInfo
      left: number
      top: number
      triggerEl: HTMLElement | null
      onAction?: () => void
    }
  | {
      kind: 'commit'
      commit: CommitSummary
      left: number
      top: number
      triggerEl: HTMLElement | null
    }
  | {
      kind: 'tag'
      tag: TagInfo
      left: number
      top: number
      triggerEl: HTMLElement | null
    }
  | {
      kind: 'remote'
      remote: RemoteInfo
      left: number
      top: number
      triggerEl: HTMLElement | null
    }
  | {
      kind: 'stash'
      stash: StashEntry
      left: number
      top: number
      triggerEl: HTMLElement | null
    }
  | {
      kind: 'change-file'
      file: StatusFile
      selectedFiles?: StatusFile[]
      left: number
      top: number
      triggerEl: HTMLElement | null
    }
  | {
      kind: 'change-dir'
      dir: ChangeDirContextTarget
      left: number
      top: number
      triggerEl: HTMLElement | null
    }
  | {
      kind: 'commit-file'
      commit: CommitSummary
      file: CommitFileChange
      fileIndex: number
      left: number
      top: number
      triggerEl: HTMLElement | null
    }

export interface GitContextMenuProps {
  menu: GitContextMenuState | null
  branches: readonly BranchInfo[]
  tags?: readonly TagInfo[]
  remotes?: readonly RemoteInfo[]
  stashes?: readonly StashEntry[]
  currentBranch: string
  isDetached: boolean
  activeWorktreePath: string | null
  headAncestors: ReadonlySet<string>
  headCommitHash?: string | null
  hasInProgressOp?: boolean
  mutating: boolean
  onClose: (restoreFocus: boolean) => void
  onRequestSwitchBranch: (branch: BranchInfo) => void
  onRequestMerge: (target: MergeRequestTarget) => void
  onRequestRebase?: (target: RebaseRequestTarget) => void
  onRequestInteractiveRebase?: (request: InteractiveRebaseRequest) => void
  onRequestCherryPick?: (commit: CommitSummary) => void
  onRequestRevertCommit?: (commit: CommitSummary) => void
  onRequestResetToCommit?: (commit: CommitSummary) => void
  onRequestCreateBranch: (req: CreateBranchDialogRequest) => void
  onRequestRenameBranch: (branch: BranchInfo) => void
  onRequestDeleteBranch: (branch: BranchInfo) => void
  onRequestCheckoutRemote: (branch: BranchInfo) => void
  onPushBranch: (branchName: string) => void
  onCopyBranchName: (branchName: string) => void
  onCheckoutCommit: (commit: CommitSummary) => void
  onCopyHash: (hash: string) => void
  onCopySubject: (subject: string) => void
  onFocusTag?: (tag: TagInfo) => void
  onPushTag?: (tagName: string) => void
  onRequestDeleteTag?: (tag: TagInfo) => void
  onCheckoutTag?: (tag: TagInfo) => void
  onCopyTagName?: (tagName: string) => void
  onRequestCreateTag?: (req: CreateTagDialogRequest) => void
  onFetchRemote?: (remoteName: string) => void
  onProbeRemote?: (remote: RemoteInfo) => void
  onEditRemote?: (remote: RemoteInfo) => void
  onCopyRemoteUrl?: (url: string) => void
  onOpenRemoteInBrowser?: (url: string) => void
  onRemoveRemote?: (remote: RemoteInfo) => void
  onInspectStash?: (stash: StashEntry) => void
  onStashApply?: (reference: string, restoreIndex?: boolean) => void
  onStashPop?: (reference: string) => void
  onRequestCreateBranchFromStash?: (stash: StashEntry) => void
  onCopyStashRef?: (reference: string) => void
  onRequestDropStash?: (stash: StashEntry) => void
  onRequestClearStashes?: () => void
  onStageFile?: (path: string) => void
  onUnstageFile?: (path: string) => void
  onStagePaths?: (paths: string[]) => void
  onUnstagePaths?: (paths: string[]) => void
  onRequestStashFile?: (file: StatusFile) => void
  onRequestStashPaths?: (paths: string[]) => void
  onRequestIgnoreFile?: (file: StatusFile) => void
  onRequestDiscardFile?: (file: StatusFile) => void
  onRequestDiscardFiles?: (files: StatusFile[], label?: string) => void
  onCopyFilePath?: (path: string) => void
  onRevealFilePath?: (path: string) => void
  onOpenFileHistory?: (
    filePath: string,
    mode: FileHistoryDisplayMode,
    rev?: string | null,
  ) => void
  onOpenCommitFileReview?: (fileIndex: number) => void
  onOpenFileInEditor?: (path: string) => void
  onOpenInTerminal?: (dirPath: string) => void
  onRequestCompareRefs?: (baseRef: string, headRef: string, mode?: CompareMode) => void
  compareBaseCommit?: CommitSummary | null
  onSetCompareBaseCommit?: (commit: CommitSummary | null) => void
  onOpenHostingUrl?: (url: string) => void
  onCopyCommitDiff?: (commit: CommitSummary) => void
  onExportCommitPatch?: (commit: CommitSummary) => void
  onCopyFileDiff?: (file: StatusFile) => void
}

/**
 * 统一的 Git 分支与提交节点右键菜单（MW-I3 / MW-C2）：
 * - 复用同一套分支菜单给侧栏分支树、顶栏 BranchPopover 与历史分支 Tag；
 * - 历史提交节点菜单聚焦合并、建分支、关联分支操作、分离头指针检出与复制；
 * - 支持 ArrowUp/Down、Home/End、Esc 关闭并回焦触发元素。
 */
export function GitContextMenu(props: GitContextMenuProps) {
  const {
    menu,
    branches,
    tags = [],
    remotes = [],
    stashes = [],
    currentBranch,
    isDetached,
    onClose,
  } = props
  const { t } = useI18n()
  const { detected, editorPref, terminalPref } = useExternalTools()
  const preferredEditor = useMemo(
    () =>
      resolvePreferredEditor(
        detected.editors,
        editorPref,
        t('settings.externalTools.customOption'),
        t('settings.externalTools.systemDefault'),
      ),
    [detected.editors, editorPref, t],
  )
  const preferredTerminal = useMemo(
    () => resolvePreferredTerminal(detected.terminals, terminalPref),
    [detected.terminals, terminalPref],
  )
  const reducedMotion = useReducedMotion()
  const menuRef = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const [adjustedPos, setAdjustedPos] = useState<{
    menu: GitContextMenuState
    left: number
    top: number
  } | null>(null)

  useLayoutEffect(() => {
    if (!menu) {
      setAdjustedPos(null)
      return
    }
    const el = menuRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const menuWidth = el.offsetWidth || rect.width
    const menuHeight = el.offsetHeight || rect.height
    const clamped = clampContextMenuPosition(
      menu.left,
      menu.top,
      menuWidth,
      Math.min(menuHeight, window.innerHeight - 16),
      window.innerWidth,
      window.innerHeight,
    )
    setAdjustedPos((prev) =>
      prev?.menu === menu && prev.left === clamped.left && prev.top === clamped.top
        ? prev
        : { menu, left: clamped.left, top: clamped.top },
    )
  }, [menu])

  useEffect(() => {
    if (!menu) return

    const focusTimer = window.setTimeout(() => {
      const firstItem = menuRef.current?.querySelector<HTMLButtonElement>(
        '[role="menuitem"]:not([disabled])',
      )
      firstItem?.focus()
    }, 0)

    const handlePointerDown = (event: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        onCloseRef.current(false)
      }
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onCloseRef.current(true)
        return
      }
      handleMenuRovingKeyDown(event, menuRef.current)
    }

    const handleDismiss = () => {
      onCloseRef.current(false)
    }

    document.addEventListener('pointerdown', handlePointerDown, true)
    window.addEventListener('keydown', handleKeyDown, true)
    window.addEventListener('scroll', handleDismiss, { capture: true, passive: true })
    window.addEventListener('resize', handleDismiss, { passive: true })
    window.addEventListener('blur', handleDismiss)

    return () => {
      window.clearTimeout(focusTimer)
      document.removeEventListener('pointerdown', handlePointerDown, true)
      window.removeEventListener('keydown', handleKeyDown, true)
      window.removeEventListener('scroll', handleDismiss, true)
      window.removeEventListener('resize', handleDismiss)
      window.removeEventListener('blur', handleDismiss)
    }
  }, [menu])

  const liveBranch = useMemo(() => {
    if (!menu || menu.kind !== 'branch') return null
    return (
      branches.find(
        (b) => b.isRemote === menu.branch.isRemote && b.name === menu.branch.name,
      ) ?? menu.branch
    )
  }, [branches, menu])

  const revision = useMemo(
    () => liveBranch ? createBranchRefResolver(branches)(liveBranch) : '',
    [branches, liveBranch],
  )

  const liveTag = useMemo(() => {
    if (!menu || menu.kind !== 'tag') return null
    return tags.find((tag) => tag.name === menu.tag.name) ?? menu.tag
  }, [menu, tags])

  const liveRemote = useMemo(() => {
    if (!menu || menu.kind !== 'remote') return null
    return remotes.find((r) => r.name === menu.remote.name) ?? menu.remote
  }, [menu, remotes])

  const liveStash = useMemo(() => {
    if (!menu || menu.kind !== 'stash') return null
    return (
      stashes.find((s) =>
        menu.stash.hash ? s.hash === menu.stash.hash : s.reference === menu.stash.reference,
      ) ?? menu.stash
    )
  }, [menu, stashes])

  const primaryCommitBranch = useMemo(() => {
    if (!menu || menu.kind !== 'commit') return null
    for (const ref of menu.commit.refs) {
      if (ref.kind === 'local' || (ref.kind === 'head' && ref.name !== 'HEAD')) {
        const matched = branches.find((b) => !b.isRemote && b.name === ref.name)
        if (matched) return matched
      }
    }
    return null
  }, [branches, menu])

  const targetBranchLabel = isDetached ? 'HEAD' : currentBranch || 'HEAD'
  const ariaLabel = getMenuAriaLabel(menu, t)
  const menuContext: MenuRenderContext = {
    props,
    targetBranchLabel,
    preferredEditorName: preferredEditor.name,
    preferredTerminalName: preferredTerminal.name,
    t,
  }

  const renderMenuBody = () => {
    if (!menu) return null
    switch (menu.kind) {
      case 'branch':
        return liveBranch ? renderBranchMenu(liveBranch, revision, menuContext) : null
      case 'commit':
        return renderCommitMenu(menu.commit, primaryCommitBranch, menuContext)
      case 'tag':
        return liveTag ? renderTagMenu(liveTag, menuContext) : null
      case 'remote':
        return liveRemote ? renderRemoteMenu(liveRemote, menuContext) : null
      case 'stash':
        return liveStash ? renderStashMenu(liveStash, menuContext) : null
      case 'change-file':
        return renderChangeFileMenu(menu.file, menu.selectedFiles, menuContext)
      case 'change-dir':
        return renderChangeDirMenu(menu.dir, menuContext)
      case 'commit-file':
        return renderCommitFileMenu(menu.commit, menu.file, menu.fileIndex, menuContext)
    }
  }

  const menuTree = (
    <AnimatePresence>
      {menu && (
        <motion.div
          ref={menuRef}
          role="menu"
          data-git-context-menu="true"
          aria-label={ariaLabel}
          onClick={(event) => {
            if (!menu || menu.kind !== 'branch' || !menu.onAction) return
            let cur: Node | null = event.target as Node | null
            while (cur && cur !== event.currentTarget) {
              if (
                typeof (cur as HTMLElement).getAttribute === 'function' &&
                (cur as HTMLElement).getAttribute('role') === 'menuitem'
              ) {
                if (!(cur as HTMLButtonElement).disabled) {
                  menu.onAction()
                }
                return
              }
              cur = cur.parentNode
            }
          }}
          initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
          animate={reducedMotion ? { opacity: 1 } : { opacity: 1, scale: 1 }}
          exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
          transition={
            reducedMotion ? motionTransitions.reduced : motionTransitions.springSnappy
          }
          style={{
            top: `${adjustedPos?.menu === menu ? adjustedPos.top : menu.top}px`,
            left: `${adjustedPos?.menu === menu ? adjustedPos.left : menu.left}px`,
          }}
          className="fixed z-[75] max-h-[calc(100vh-16px)] min-w-[232px] max-w-[min(280px,calc(100vw-16px))] overflow-y-auto overscroll-contain rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] p-1 shadow-[var(--shadow-elevated)] outline-none select-none"
        >
          {renderMenuBody()}
        </motion.div>
      )}
    </AnimatePresence>
  )

  return typeof document !== 'undefined' ? createPortal(menuTree, document.body) : menuTree
}

type TranslateFn = ReturnType<typeof useI18n>['t']

interface MenuRenderContext {
  props: GitContextMenuProps
  targetBranchLabel: string
  preferredEditorName: string
  preferredTerminalName: string
  t: TranslateFn
}

const MENU_ITEM_CLASS =
  'type-compact focus-ring flex h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--text-primary)] transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-40'
const MENU_DANGER_ITEM_CLASS =
  'type-compact focus-ring flex h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--danger)] transition-[background-color,color] duration-150 hover:bg-[var(--danger-soft)] disabled:cursor-not-allowed disabled:opacity-40'

function MenuDivider() {
  return <div className="my-1 border-t border-[var(--border-subtle)]" />
}

interface ContextMenuItemProps {
  icon: LucideIcon
  label: string
  hint?: string | null
  tone?: 'default' | 'danger'
  disabled?: boolean
  onSelect: () => void
  onClose: (restoreFocus: boolean) => void
}

function ContextMenuItem({
  icon: Icon,
  label,
  hint,
  tone = 'default',
  disabled,
  onSelect,
  onClose,
}: ContextMenuItemProps) {
  const isDanger = tone === 'danger'
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={() => {
        onClose(false)
        onSelect()
      }}
      className={isDanger ? MENU_DANGER_ITEM_CLASS : MENU_ITEM_CLASS}
    >
      <span className="flex min-w-0 items-center gap-2">
        <Icon
          aria-hidden="true"
          className={
            isDanger
              ? 'h-3.5 w-3.5 shrink-0'
              : 'h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]'
          }
          strokeWidth={1.65}
        />
        <span className="truncate">{label}</span>
      </span>
      {hint && (
        <span
          className={
            isDanger
              ? 'type-meta shrink-0'
              : 'type-meta shrink-0 text-[var(--text-quaternary)]'
          }
        >
          {hint}
        </span>
      )}
    </button>
  )
}

function getMenuAriaLabel(menu: GitContextMenuState | null, t: TranslateFn): string {
  if (!menu) return ''
  switch (menu.kind) {
    case 'branch':
      return t('branch.menu.ariaLabel', { name: menu.branch.name })
    case 'tag':
      return t('tag.menu.ariaLabel', { name: menu.tag.name })
    case 'remote':
      return t('remote.menu.ariaLabel', { name: menu.remote.name })
    case 'stash':
      return t('stash.menu.ariaLabel', { reference: menu.stash.reference })
    case 'change-file':
      return t('workspace.changes.menu.ariaLabel', { path: menu.file.path })
    case 'change-dir':
      return t('workspace.changes.dir.menuAria', { path: menu.dir.displayName })
    case 'commit':
    case 'commit-file':
      return t('history.menu.ariaLabel', { hash: menu.commit.shortHash })
  }
}

function renderBranchHostingItems({
  branch,
  remotes,
  onOpenHostingUrl,
  onClose,
  t,
}: {
  branch: BranchInfo
  remotes: readonly RemoteInfo[]
  onOpenHostingUrl?: (url: string) => void
  onClose: (restoreFocus: boolean) => void
  t: TranslateFn
}) {
  if (!onOpenHostingUrl) return null
  const branchRemote = resolveRemoteForBranch(branch, remotes)
  const hostingBranchName = branchRemote
    ? stripRemoteFromBranchName(branch, branchRemote.name)
    : branch.name
  const branchWebLink = branchRemote
    ? buildBranchWebLink(branchRemote, hostingBranchName)
    : null
  const prWebLink = branchRemote
    ? buildPullRequestWebLink(branchRemote, hostingBranchName)
    : null
  if (!branchWebLink && !prWebLink) return null

  return (
    <>
      <MenuDivider />
      {branchWebLink && (
        <ContextMenuItem
          icon={ExternalLink}
          label={t('hosting.viewBranch', {
            provider: branchWebLink.provider.label,
          })}
          onClose={onClose}
          onSelect={() => onOpenHostingUrl(branchWebLink.url)}
        />
      )}
      {prWebLink && (
        <ContextMenuItem
          icon={GitPullRequest}
          label={t(
            prWebLink.isMergeRequest
              ? 'hosting.createMergeRequest'
              : 'hosting.createPullRequest',
            { provider: prWebLink.provider.label },
          )}
          onClose={onClose}
          onSelect={() => onOpenHostingUrl(prWebLink.url)}
        />
      )}
    </>
  )
}

function renderPathActionsItems({
  targetPath,
  onCopyFilePath,
  onRevealFilePath,
  onClose,
  t,
  withLeadingDivider = false,
}: {
  targetPath: string
  onCopyFilePath?: (path: string) => void
  onRevealFilePath?: (path: string) => void
  onClose: (restoreFocus: boolean) => void
  t: TranslateFn
  withLeadingDivider?: boolean
}) {
  if (!onCopyFilePath && !onRevealFilePath) return null
  return (
    <>
      {withLeadingDivider && <MenuDivider />}
      {onCopyFilePath && (
        <ContextMenuItem
          icon={Copy}
          label={t('workspace.changes.menu.copyPath')}
          onClose={onClose}
          onSelect={() => onCopyFilePath(targetPath)}
        />
      )}
      {onRevealFilePath && (
        <ContextMenuItem
          icon={FolderOpen}
          label={t('workspace.changes.menu.revealInFinder')}
          onClose={onClose}
          onSelect={() => onRevealFilePath(targetPath)}
        />
      )}
    </>
  )
}

function renderBranchMenu(
  liveBranch: BranchInfo,
  revision: string,
  { props, targetBranchLabel, t }: MenuRenderContext,
) {
  const {
    remotes = [],
    activeWorktreePath,
    isDetached,
    hasInProgressOp = false,
    mutating,
    onClose,
    onRequestSwitchBranch,
    onRequestCheckoutRemote,
    onRequestMerge,
    onRequestRebase,
    onRequestCompareRefs,
    onRequestCreateBranch,
    onPushBranch,
    onRequestRenameBranch,
    onCopyBranchName,
    onOpenHostingUrl,
    onRequestDeleteBranch,
  } = props
  const isRemote = liveBranch.isRemote
  const isCurrentLocal = !isRemote && liveBranch.isCurrent
  const occupiedElsewhere =
    !isRemote &&
    Boolean(
      liveBranch.worktreePath &&
        (!activeWorktreePath || liveBranch.worktreePath !== activeWorktreePath),
    )
  const deleteGuard = isRemote
    ? { allowed: true, reason: null }
    : canDeleteLocalBranch(liveBranch, activeWorktreePath)
  const deleteHint =
    deleteGuard.reason === 'current'
      ? t('branch.menu.currentHint')
      : deleteGuard.reason === 'worktree'
        ? t('branch.menu.occupiedHint')
        : undefined

  return (
    <>
      <div className="type-meta-mono mb-1 truncate border-b border-[var(--border-subtle)] px-2.5 py-1.5 text-[var(--text-tertiary)]">
        {t(isRemote ? 'branch.menu.remoteHeader' : 'branch.menu.localHeader', {
          name: liveBranch.name,
        })}
      </div>

      {isRemote ? (
        <ContextMenuItem
          icon={CloudDownload}
          label={t('branch.menu.checkoutRemote')}
          disabled={mutating}
          onClose={onClose}
          onSelect={() => onRequestCheckoutRemote(liveBranch)}
        />
      ) : (
        <ContextMenuItem
          icon={ArrowRightLeft}
          label={
            occupiedElsewhere
              ? t('branch.menu.jumpWorktree')
              : t('branch.menu.switch')
          }
          hint={isCurrentLocal && !isDetached ? t('branch.menu.currentHint') : undefined}
          disabled={mutating || (isCurrentLocal && !isDetached)}
          onClose={onClose}
          onSelect={() => onRequestSwitchBranch(liveBranch)}
        />
      )}

      <ContextMenuItem
        icon={GitMerge}
        label={t('branch.menu.mergeInto', { target: targetBranchLabel })}
        disabled={mutating || isCurrentLocal || isDetached}
        onClose={onClose}
        onSelect={() =>
          onRequestMerge({
            kind: 'branch',
            ref: revision,
            displayName: liveBranch.name,
            shortHash: liveBranch.commitHash || undefined,
          })
        }
      />

      {onRequestRebase && (
        <ContextMenuItem
          icon={GitCommitHorizontal}
          label={t('branch.menu.rebaseOnto')}
          disabled={mutating || isCurrentLocal || isDetached || hasInProgressOp}
          onClose={onClose}
          onSelect={() =>
            onRequestRebase({
              kind: 'branch',
              ref: revision,
              displayName: liveBranch.name,
              shortHash: liveBranch.commitHash || undefined,
            })
          }
        />
      )}

      {onRequestCompareRefs && (
        <ContextMenuItem
          icon={GitCompareArrows}
          label={t('branch.menu.compareWithCurrent', { target: targetBranchLabel })}
          disabled={mutating || (isCurrentLocal && !isDetached)}
          onClose={onClose}
          onSelect={() => onRequestCompareRefs(targetBranchLabel, revision, 'three-dot')}
        />
      )}

      <ContextMenuItem
        icon={Plus}
        label={t('branch.menu.createFromBranch')}
        disabled={mutating}
        onClose={onClose}
        onSelect={() =>
          onRequestCreateBranch({
            startPoint: revision,
            startPointLabel: liveBranch.name,
          })
        }
      />

      {!isRemote && (
        <>
          <ContextMenuItem
            icon={ArrowUp}
            label={t('branch.menu.pushBranch')}
            disabled={mutating}
            onClose={onClose}
            onSelect={() => onPushBranch(liveBranch.name)}
          />
          <MenuDivider />
          <ContextMenuItem
            icon={Pencil}
            label={t('branch.menu.rename')}
            disabled={mutating}
            onClose={onClose}
            onSelect={() => onRequestRenameBranch(liveBranch)}
          />
        </>
      )}

      <ContextMenuItem
        icon={Copy}
        label={t('branch.menu.copyName')}
        onClose={onClose}
        onSelect={() => onCopyBranchName(liveBranch.name)}
      />

      {renderBranchHostingItems({
        branch: liveBranch,
        remotes,
        onOpenHostingUrl,
        onClose,
        t,
      })}

      <MenuDivider />

      <ContextMenuItem
        icon={Trash2}
        label={t(isRemote ? 'branch.menu.deleteRemote' : 'branch.menu.deleteLocal')}
        hint={deleteHint}
        tone="danger"
        disabled={mutating || !deleteGuard.allowed}
        onClose={onClose}
        onSelect={() => onRequestDeleteBranch(liveBranch)}
      />
    </>
  )
}

function renderCommitMenu(
  commit: CommitSummary,
  primaryCommitBranch: BranchInfo | null,
  { props, targetBranchLabel, t }: MenuRenderContext,
) {
  const {
    remotes = [],
    activeWorktreePath,
    headAncestors,
    headCommitHash = null,
    isDetached,
    hasInProgressOp = false,
    mutating,
    compareBaseCommit = null,
    onClose,
    onRequestMerge,
    onRequestCherryPick,
    onRequestRebase,
    onRequestCompareRefs,
    onSetCompareBaseCommit,
    onRequestCreateBranch,
    onRequestCreateTag,
    onRequestSwitchBranch,
    onRequestDeleteBranch,
    onRequestInteractiveRebase,
    onRequestRevertCommit,
    onRequestResetToCommit,
    onCheckoutCommit,
    onCopyHash,
    onCopySubject,
    onCopyCommitDiff,
    onExportCommitPatch,
    onOpenHostingUrl,
  } = props
  const isAncestor = headAncestors.has(commit.hash)
  const isCurrentHead = Boolean(headCommitHash && headCommitHash === commit.hash)
  const primaryDeleteGuard = primaryCommitBranch
    ? canDeleteLocalBranch(primaryCommitBranch, activeWorktreePath)
    : { allowed: false, reason: null }
  const commitWebLink =
    remotes.length > 0
      ? buildCommitWebLink(resolveRemoteForCommit(commit, remotes), commit.hash)
      : null
  const alreadyMergedHint = isAncestor ? t('history.menu.alreadyMergedHint') : undefined

  return (
    <>
      <div className="mb-1 space-y-0.5 border-b border-[var(--border-subtle)] px-2.5 py-1.5">
        <div className="type-meta-mono font-medium text-[var(--text-primary)]">
          {commit.shortHash}
        </div>
        <div className="type-meta truncate text-[var(--text-tertiary)]">
          {commit.subject}
        </div>
      </div>

      <ContextMenuItem
        icon={GitMerge}
        label={t('history.menu.mergeCommitInto', { target: targetBranchLabel })}
        hint={alreadyMergedHint}
        disabled={mutating || isAncestor || isDetached || hasInProgressOp}
        onClose={onClose}
        onSelect={() =>
          onRequestMerge({
            kind: 'commit',
            ref: commit.hash,
            displayName: commit.shortHash,
            shortHash: commit.shortHash,
          })
        }
      />

      {onRequestCherryPick && (
        <ContextMenuItem
          icon={GitBranchPlus}
          label={t('history.menu.cherryPickInto', { target: targetBranchLabel })}
          hint={alreadyMergedHint}
          disabled={mutating || isAncestor || isDetached || hasInProgressOp}
          onClose={onClose}
          onSelect={() => onRequestCherryPick(commit)}
        />
      )}

      {onRequestRebase && (
        <ContextMenuItem
          icon={GitCommitHorizontal}
          label={t('history.menu.rebaseOnto')}
          hint={alreadyMergedHint}
          disabled={mutating || isAncestor || isDetached || hasInProgressOp}
          onClose={onClose}
          onSelect={() =>
            onRequestRebase({
              kind: 'commit',
              ref: commit.hash,
              displayName: commit.shortHash,
              shortHash: commit.shortHash,
            })
          }
        />
      )}

      {onRequestCompareRefs && (
        <ContextMenuItem
          icon={GitCompareArrows}
          label={t('history.menu.compareWithHead')}
          disabled={mutating || headCommitHash === commit.hash}
          onClose={onClose}
          onSelect={() => onRequestCompareRefs(commit.hash, 'HEAD', 'two-dot')}
        />
      )}

      {onRequestCompareRefs &&
        compareBaseCommit &&
        compareBaseCommit.hash !== commit.hash && (
          <ContextMenuItem
            icon={ArrowRightLeft}
            label={t('history.menu.compareWithBase', {
              base: compareBaseCommit.shortHash,
            })}
            disabled={mutating}
            onClose={onClose}
            onSelect={() => onRequestCompareRefs(compareBaseCommit.hash, commit.hash, 'two-dot')}
          />
        )}

      {onSetCompareBaseCommit && (
        <ContextMenuItem
          icon={GitCompareArrows}
          label={
            compareBaseCommit?.hash === commit.hash
              ? t('history.menu.clearCompareBase', {
                  hash: commit.shortHash,
                })
              : t('history.menu.setCompareBase')
          }
          disabled={mutating}
          onClose={onClose}
          onSelect={() =>
            onSetCompareBaseCommit(
              compareBaseCommit?.hash === commit.hash ? null : commit,
            )
          }
        />
      )}

      <ContextMenuItem
        icon={GitBranch}
        label={t('history.menu.createFromCommit')}
        disabled={mutating}
        onClose={onClose}
        onSelect={() =>
          onRequestCreateBranch({
            startPoint: commit.hash,
            startPointLabel: t('branch.create.startCommitOption', {
              hash: commit.shortHash,
              subject: commit.subject,
            }),
          })
        }
      />

      {onRequestCreateTag && (
        <ContextMenuItem
          icon={Tag}
          label={t('history.menu.createTagFromCommit')}
          disabled={mutating}
          onClose={onClose}
          onSelect={() =>
            onRequestCreateTag({
              target: commit.hash,
              targetLabel: t('branch.create.startCommitOption', {
                hash: commit.shortHash,
                subject: commit.subject,
              }),
            })
          }
        />
      )}

      {primaryCommitBranch && (
        <>
          <MenuDivider />
          <div className="type-meta-mono truncate px-2.5 py-0.5 text-[var(--text-quaternary)]">
            {t('history.menu.relatedBranchLabel', { name: primaryCommitBranch.name })}
          </div>
          <ContextMenuItem
            icon={ArrowRightLeft}
            label={t('history.menu.switchBranch', { name: primaryCommitBranch.name })}
            disabled={mutating || (primaryCommitBranch.isCurrent && !isDetached)}
            onClose={onClose}
            onSelect={() => onRequestSwitchBranch(primaryCommitBranch)}
          />
          <ContextMenuItem
            icon={Trash2}
            label={t('history.menu.deleteBranch', { name: primaryCommitBranch.name })}
            tone="danger"
            disabled={mutating || !primaryDeleteGuard.allowed}
            onClose={onClose}
            onSelect={() => onRequestDeleteBranch(primaryCommitBranch)}
          />
        </>
      )}

      {(onRequestInteractiveRebase || onRequestRevertCommit || onRequestResetToCommit) && (
        <>
          <MenuDivider />
          <div className="type-eyebrow px-2.5 py-0.5 text-[var(--text-quaternary)]">
            {t('history.menu.remedySection')}
          </div>
          {onRequestInteractiveRebase && (
            <ContextMenuItem
              icon={Layers}
              label={t('history.menu.interactiveRebaseFrom', { target: commit.shortHash })}
              hint={!isAncestor ? t('history.menu.notAncestorHint') : undefined}
              disabled={mutating || isDetached || hasInProgressOp || !isAncestor}
              onClose={onClose}
              onSelect={() =>
                onRequestInteractiveRebase({
                  startCommitHash: commit.hash,
                  startShortHash: commit.shortHash,
                })
              }
            />
          )}
          {onRequestRevertCommit && (
            <ContextMenuItem
              icon={RotateCcw}
              label={t('history.menu.revertCommit')}
              disabled={mutating || isDetached || hasInProgressOp}
              onClose={onClose}
              onSelect={() => onRequestRevertCommit(commit)}
            />
          )}
          {onRequestResetToCommit && (
            <ContextMenuItem
              icon={ArrowRightLeft}
              label={t('history.menu.resetToCommit', { target: targetBranchLabel })}
              hint={isCurrentHead ? t('history.menu.currentHeadHint') : undefined}
              tone="danger"
              disabled={mutating || isDetached || hasInProgressOp || isCurrentHead}
              onClose={onClose}
              onSelect={() => onRequestResetToCommit(commit)}
            />
          )}
        </>
      )}

      <MenuDivider />

      <ContextMenuItem
        icon={GitCommitHorizontal}
        label={t('history.menu.checkoutDetached')}
        disabled={mutating}
        onClose={onClose}
        onSelect={() => onCheckoutCommit(commit)}
      />

      <MenuDivider />

      <ContextMenuItem
        icon={Copy}
        label={t('history.menu.copyFullHash')}
        onClose={onClose}
        onSelect={() => onCopyHash(commit.hash)}
      />

      <ContextMenuItem
        icon={Copy}
        label={t('history.menu.copySubject')}
        onClose={onClose}
        onSelect={() => onCopySubject(commit.subject)}
      />

      {onCopyCommitDiff && (
        <ContextMenuItem
          icon={ClipboardCopy}
          label={t('patch.copyCommitDiff')}
          onClose={onClose}
          onSelect={() => onCopyCommitDiff(commit)}
        />
      )}

      {onExportCommitPatch && (
        <ContextMenuItem
          icon={Download}
          label={t('patch.exportCommit')}
          onClose={onClose}
          onSelect={() => onExportCommitPatch(commit)}
        />
      )}

      {commitWebLink && onOpenHostingUrl && (
        <>
          <MenuDivider />
          <ContextMenuItem
            icon={ExternalLink}
            label={t('hosting.viewCommit', {
              provider: commitWebLink.provider.label,
            })}
            onClose={onClose}
            onSelect={() => onOpenHostingUrl(commitWebLink.url)}
          />
        </>
      )}
    </>
  )
}

function renderTagMenu(
  liveTag: TagInfo,
  { props, targetBranchLabel, t }: MenuRenderContext,
) {
  const {
    isDetached,
    mutating,
    onClose,
    onFocusTag,
    onRequestMerge,
    onRequestCreateBranch,
    onCheckoutTag,
    onPushTag,
    onCopyTagName,
    onCopyHash,
    onRequestDeleteTag,
  } = props
  const subtitle =
    liveTag.isAnnotated && liveTag.message
      ? liveTag.message.split(/\r?\n/)[0]
      : liveTag.shortHash

  return (
    <>
      <div className="mb-1 space-y-0.5 border-b border-[var(--border-subtle)] px-2.5 py-1.5">
        <div className="type-meta-mono truncate font-medium text-[var(--text-primary)]">
          {t('tag.menu.header', { name: liveTag.name })}
        </div>
        {subtitle && (
          <div className="type-meta truncate text-[var(--text-tertiary)]">
            {subtitle}
          </div>
        )}
      </div>

      {onFocusTag && (
        <ContextMenuItem
          icon={Search}
          label={t('tag.menu.locateInHistory')}
          onClose={onClose}
          onSelect={() => onFocusTag(liveTag)}
        />
      )}

      <ContextMenuItem
        icon={GitMerge}
        label={t('tag.menu.mergeInto', { target: targetBranchLabel })}
        disabled={mutating || isDetached}
        onClose={onClose}
        onSelect={() =>
          onRequestMerge({
            kind: 'tag',
            ref: buildTagStartPointRef(liveTag.name),
            displayName: liveTag.name,
            shortHash: liveTag.shortHash || undefined,
          })
        }
      />

      <ContextMenuItem
        icon={GitBranch}
        label={t('tag.menu.createBranchFromTag')}
        disabled={mutating}
        onClose={onClose}
        onSelect={() =>
          onRequestCreateBranch({
            startPoint: buildTagStartPointRef(liveTag.name),
            startPointLabel: t('tag.create.startTagOption', {
              name: liveTag.name,
            }),
          })
        }
      />

      {onCheckoutTag && (
        <ContextMenuItem
          icon={GitCommitHorizontal}
          label={t('tag.menu.checkoutDetached')}
          disabled={mutating || !liveTag.commitHash}
          onClose={onClose}
          onSelect={() => onCheckoutTag(liveTag)}
        />
      )}

      <MenuDivider />

      {onPushTag && (
        <ContextMenuItem
          icon={ArrowUp}
          label={t('tag.menu.pushTag')}
          disabled={mutating}
          onClose={onClose}
          onSelect={() => onPushTag(liveTag.name)}
        />
      )}

      {onCopyTagName && (
        <ContextMenuItem
          icon={Copy}
          label={t('tag.menu.copyName')}
          onClose={onClose}
          onSelect={() => onCopyTagName(liveTag.name)}
        />
      )}

      {liveTag.commitHash && (
        <ContextMenuItem
          icon={Copy}
          label={t('tag.menu.copyCommitHash')}
          onClose={onClose}
          onSelect={() => onCopyHash(liveTag.commitHash)}
        />
      )}

      {onRequestDeleteTag && (
        <>
          <MenuDivider />
          <ContextMenuItem
            icon={Trash2}
            label={t('tag.menu.deleteTag')}
            tone="danger"
            disabled={mutating}
            onClose={onClose}
            onSelect={() => onRequestDeleteTag(liveTag)}
          />
        </>
      )}
    </>
  )
}

function renderRemoteMenu(
  liveRemote: RemoteInfo,
  { props, t }: MenuRenderContext,
) {
  const {
    mutating,
    onClose,
    onFetchRemote,
    onProbeRemote,
    onEditRemote,
    onCopyRemoteUrl,
    onOpenRemoteInBrowser,
    onRemoveRemote,
  } = props

  return (
    <>
      <div className="type-meta truncate px-2.5 py-1 font-mono text-[var(--text-tertiary)]">
        {t('remote.menu.header', { name: liveRemote.name })}
      </div>

      {onFetchRemote && (
        <ContextMenuItem
          icon={CloudDownload}
          label={t('remote.menu.fetch')}
          disabled={mutating}
          onClose={onClose}
          onSelect={() => onFetchRemote(liveRemote.name)}
        />
      )}

      {onProbeRemote && (
        <ContextMenuItem
          icon={RefreshCw}
          label={t('remote.menu.probe')}
          disabled={mutating}
          onClose={onClose}
          onSelect={() => onProbeRemote(liveRemote)}
        />
      )}

      {onEditRemote && (
        <ContextMenuItem
          icon={Pencil}
          label={t('remote.menu.edit')}
          disabled={mutating}
          onClose={onClose}
          onSelect={() => onEditRemote(liveRemote)}
        />
      )}

      {onCopyRemoteUrl && (
        <ContextMenuItem
          icon={Copy}
          label={t('remote.menu.copyUrl')}
          onClose={onClose}
          onSelect={() => onCopyRemoteUrl(liveRemote.fetchUrl)}
        />
      )}

      {liveRemote.webUrl && onOpenRemoteInBrowser && (
        <ContextMenuItem
          icon={ExternalLink}
          label={t('remote.menu.openInBrowser')}
          onClose={onClose}
          onSelect={() => {
            if (liveRemote.webUrl) {
              onOpenRemoteInBrowser(liveRemote.webUrl)
            }
          }}
        />
      )}

      {onRemoveRemote && (
        <>
          <MenuDivider />
          <ContextMenuItem
            icon={Trash2}
            label={t('remote.menu.remove')}
            tone="danger"
            disabled={mutating}
            onClose={onClose}
            onSelect={() => onRemoveRemote(liveRemote)}
          />
        </>
      )}
    </>
  )
}

function renderStashMenu(
  liveStash: StashEntry,
  { props, t }: MenuRenderContext,
) {
  const {
    stashes = [],
    mutating,
    onClose,
    onInspectStash,
    onStashApply,
    onStashPop,
    onRequestCreateBranchFromStash,
    onCopyStashRef,
    onRequestDropStash,
    onRequestClearStashes,
  } = props

  return (
    <>
      <div className="mb-1 space-y-0.5 border-b border-[var(--border-subtle)] px-2.5 py-1.5">
        <div className="type-meta-mono truncate font-medium text-[var(--text-primary)]">
          {liveStash.reference}
        </div>
        <div className="type-meta truncate text-[var(--text-tertiary)]">
          {liveStash.message}
        </div>
      </div>

      {onInspectStash && (
        <ContextMenuItem
          icon={Eye}
          label={t('stash.menu.inspect')}
          onClose={onClose}
          onSelect={() => onInspectStash(liveStash)}
        />
      )}

      {onStashApply && (
        <>
          <ContextMenuItem
            icon={Play}
            label={t('stash.apply')}
            disabled={mutating}
            onClose={onClose}
            onSelect={() => onStashApply(liveStash.reference, false)}
          />
          <ContextMenuItem
            icon={Play}
            label={t('stash.applyWithIndex')}
            disabled={mutating}
            onClose={onClose}
            onSelect={() => onStashApply(liveStash.reference, true)}
          />
        </>
      )}

      {onStashPop && (
        <ContextMenuItem
          icon={ArrowDownToLine}
          label={t('stash.pop')}
          disabled={mutating}
          onClose={onClose}
          onSelect={() => onStashPop(liveStash.reference)}
        />
      )}

      {onRequestCreateBranchFromStash && (
        <ContextMenuItem
          icon={GitBranchPlus}
          label={t('stash.menu.createBranch')}
          disabled={mutating}
          onClose={onClose}
          onSelect={() => onRequestCreateBranchFromStash(liveStash)}
        />
      )}

      {onCopyStashRef && (
        <>
          <MenuDivider />
          <ContextMenuItem
            icon={Copy}
            label={t('stash.menu.copyReference')}
            onClose={onClose}
            onSelect={() => onCopyStashRef(liveStash.reference)}
          />
        </>
      )}

      {(onRequestDropStash || (stashes.length > 1 && onRequestClearStashes)) && (
        <>
          <MenuDivider />
          {onRequestDropStash && (
            <ContextMenuItem
              icon={Trash2}
              label={t('stash.drop')}
              tone="danger"
              disabled={mutating}
              onClose={onClose}
              onSelect={() => onRequestDropStash(liveStash)}
            />
          )}
          {stashes.length > 1 && onRequestClearStashes && (
            <ContextMenuItem
              icon={Trash2}
              label={t('stash.clear.action')}
              tone="danger"
              disabled={mutating}
              onClose={onClose}
              onSelect={onRequestClearStashes}
            />
          )}
        </>
      )}
    </>
  )
}

function renderChangeFileMenu(
  file: StatusFile,
  selectedFiles: StatusFile[] | undefined,
  { props, preferredEditorName, preferredTerminalName, t }: MenuRenderContext,
) {
  const {
    activeWorktreePath,
    mutating,
    onClose,
    onStageFile,
    onUnstageFile,
    onStagePaths,
    onUnstagePaths,
    onRequestStashFile,
    onRequestStashPaths,
    onRequestIgnoreFile,
    onRequestDiscardFile,
    onRequestDiscardFiles,
    onOpenFileHistory,
    onCopyFileDiff,
    onOpenFileInEditor,
    onOpenInTerminal,
    onCopyFilePath,
    onRevealFilePath,
  } = props

  const selectedList =
    selectedFiles && selectedFiles.length >= 2 ? selectedFiles : null
  if (selectedList) {
    const unstagedStagePaths = selectedList
      .filter((item) => !item.staged && item.status !== 'U')
      .map((item) => item.path)
    const stagedPaths = selectedList
      .filter((item) => item.staged)
      .map((item) => item.path)
    const stashPaths = collectStashablePaths(selectedList)
    const discardPartition = partitionDiscardFiles(selectedList)
    const discardAllowed = new Set([
      ...discardPartition.trackedPaths,
      ...discardPartition.untrackedPaths,
    ])
    const discardableFiles = selectedList.filter(
      (item) => !item.staged && discardAllowed.has(item.path),
    )

    return (
      <>
        <div className="type-meta-mono mb-1 truncate border-b border-[var(--border-subtle)] px-2.5 py-1.5 text-[var(--text-tertiary)]">
          {t('workspace.changes.menu.batchHeader', { count: selectedList.length })}
        </div>

        {unstagedStagePaths.length > 0 && onStagePaths && (
          <ContextMenuItem
            icon={Plus}
            label={t('workspace.changes.menu.batchStage', {
              count: unstagedStagePaths.length,
            })}
            disabled={mutating}
            onClose={onClose}
            onSelect={() => onStagePaths(unstagedStagePaths)}
          />
        )}

        {stagedPaths.length > 0 && onUnstagePaths && (
          <ContextMenuItem
            icon={Minus}
            label={t('workspace.changes.menu.batchUnstage', {
              count: stagedPaths.length,
            })}
            disabled={mutating}
            onClose={onClose}
            onSelect={() => onUnstagePaths(stagedPaths)}
          />
        )}

        {stashPaths.length > 0 && onRequestStashPaths && (
          <ContextMenuItem
            icon={Archive}
            label={t('workspace.changes.menu.batchStash', {
              count: stashPaths.length,
            })}
            disabled={mutating}
            onClose={onClose}
            onSelect={() => onRequestStashPaths(stashPaths)}
          />
        )}

        {discardableFiles.length > 0 && onRequestDiscardFiles && (
          <ContextMenuItem
            icon={RotateCcw}
            label={t('workspace.changes.menu.batchDiscard', {
              count: discardableFiles.length,
            })}
            tone="danger"
            disabled={mutating}
            onClose={onClose}
            onSelect={() => onRequestDiscardFiles(discardableFiles)}
          />
        )}
      </>
    )
  }

  const isConflicted = file.status === 'U'
  const absPath = activeWorktreePath ? `${activeWorktreePath}/${file.path}` : file.path

  return (
    <>
      <div className="type-meta-mono mb-1 truncate border-b border-[var(--border-subtle)] px-2.5 py-1.5 text-[var(--text-tertiary)]">
        {file.path}
      </div>

      {file.staged
        ? onUnstageFile && (
            <ContextMenuItem
              icon={Minus}
              label={t('workspace.changes.menu.unstage')}
              disabled={mutating}
              onClose={onClose}
              onSelect={() => onUnstageFile(file.path)}
            />
          )
        : isConflicted
          ? onStageFile && (
              <ContextMenuItem
                icon={CheckCheck}
                label={t('workspace.changes.menu.markResolved')}
                disabled={mutating}
                onClose={onClose}
                onSelect={() => onStageFile(file.path)}
              />
            )
          : onStageFile && (
              <ContextMenuItem
                icon={Plus}
                label={t('workspace.changes.menu.stage')}
                disabled={mutating}
                onClose={onClose}
                onSelect={() => onStageFile(file.path)}
              />
            )}

      {!isConflicted && onRequestStashFile && (
        <ContextMenuItem
          icon={Archive}
          label={t('workspace.changes.menu.stashFile')}
          disabled={mutating}
          onClose={onClose}
          onSelect={() => onRequestStashFile(file)}
        />
      )}

      {!file.staged && file.status === '?' && onRequestIgnoreFile && (
        <ContextMenuItem
          icon={EyeOff}
          label={t('workspace.changes.menu.ignoreFile')}
          disabled={mutating}
          onClose={onClose}
          onSelect={() => onRequestIgnoreFile(file)}
        />
      )}

      {!file.staged && !isConflicted && onRequestDiscardFile && (
        <ContextMenuItem
          icon={RotateCcw}
          label={t('workspace.changes.menu.discard')}
          tone="danger"
          disabled={mutating}
          onClose={onClose}
          onSelect={() => onRequestDiscardFile(file)}
        />
      )}

      {file.status !== '?' && onOpenFileHistory && (
        <>
          <MenuDivider />
          <ContextMenuItem
            icon={History}
            label={t('workspace.changes.menu.fileHistory')}
            onClose={onClose}
            onSelect={() => onOpenFileHistory(file.path, 'history')}
          />
          <ContextMenuItem
            icon={UserCheck}
            label={t('workspace.changes.menu.fileBlame')}
            onClose={onClose}
            onSelect={() => onOpenFileHistory(file.path, 'blame')}
          />
        </>
      )}

      {(onOpenFileInEditor ||
        onOpenInTerminal ||
        onCopyFileDiff ||
        onCopyFilePath ||
        onRevealFilePath) && (
        <>
          <MenuDivider />
          {onCopyFileDiff && (
            <ContextMenuItem
              icon={ClipboardCopy}
              label={t('patch.copyFileDiff')}
              onClose={onClose}
              onSelect={() => onCopyFileDiff(file)}
            />
          )}
          {onOpenFileInEditor && (
            <ContextMenuItem
              icon={Code2}
              label={t('externalTools.openInEditor', { editor: preferredEditorName })}
              disabled={file.status === 'D'}
              onClose={onClose}
              onSelect={() => onOpenFileInEditor(absPath)}
            />
          )}
          {onOpenInTerminal && activeWorktreePath && (
            <ContextMenuItem
              icon={Terminal}
              label={t('externalTools.openInTerminal', {
                terminal: preferredTerminalName,
              })}
              onClose={onClose}
              onSelect={() => onOpenInTerminal(activeWorktreePath)}
            />
          )}
          {renderPathActionsItems({
            targetPath: absPath,
            onCopyFilePath,
            onRevealFilePath,
            onClose,
            t,
          })}
        </>
      )}
    </>
  )
}

function renderChangeDirMenu(
  dir: ChangeDirContextTarget,
  { props, t }: MenuRenderContext,
) {
  const {
    activeWorktreePath,
    mutating,
    onClose,
    onStagePaths,
    onUnstagePaths,
    onRequestStashPaths,
    onRequestDiscardFiles,
    onCopyFilePath,
    onRevealFilePath,
  } = props
  const isStagedDir = dir.group === 'staged'
  const dirAllPaths = dir.files.map((item) => item.path)
  const dirStagePaths = dir.files
    .filter((item) => !item.staged && item.status !== 'U')
    .map((item) => item.path)
  const dirStashPaths = collectStashablePaths(dir.files)
  const dirDiscardPartition = partitionDiscardFiles(dir.files)
  const dirDiscardAllowed = new Set([
    ...dirDiscardPartition.trackedPaths,
    ...dirDiscardPartition.untrackedPaths,
  ])
  const dirDiscardableFiles = dir.files.filter(
    (item) => !item.staged && dirDiscardAllowed.has(item.path),
  )
  const absDirPath = activeWorktreePath
    ? `${activeWorktreePath}/${dir.dirPath}`
    : dir.dirPath

  return (
    <>
      <div className="mb-1 flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-2.5 py-1.5">
        <span className="type-meta-mono flex min-w-0 items-center gap-1.5 truncate text-[var(--text-tertiary)]">
          <Folder className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
          <span className="truncate">{dir.displayName}</span>
        </span>
        <span className="type-meta-mono shrink-0 tabular-nums text-[var(--text-quaternary)]">
          {t('workspace.changes.dir.filesCount', { count: dir.files.length })}
        </span>
      </div>

      {isStagedDir
        ? onUnstagePaths && (
            <ContextMenuItem
              icon={Minus}
              label={t('workspace.changes.dir.unstage')}
              disabled={mutating}
              onClose={onClose}
              onSelect={() => onUnstagePaths(dirAllPaths)}
            />
          )
        : dirStagePaths.length > 0 &&
          onStagePaths && (
            <ContextMenuItem
              icon={Plus}
              label={t('workspace.changes.dir.stage')}
              disabled={mutating}
              onClose={onClose}
              onSelect={() => onStagePaths(dirStagePaths)}
            />
          )}

      {dirStashPaths.length > 0 && onRequestStashPaths && (
        <ContextMenuItem
          icon={Archive}
          label={t('workspace.changes.dir.stash')}
          disabled={mutating}
          onClose={onClose}
          onSelect={() => onRequestStashPaths(dirStashPaths)}
        />
      )}

      {!isStagedDir && dirDiscardableFiles.length > 0 && onRequestDiscardFiles && (
        <ContextMenuItem
          icon={RotateCcw}
          label={t('workspace.changes.dir.discard')}
          tone="danger"
          disabled={mutating}
          onClose={onClose}
          onSelect={() => onRequestDiscardFiles(dirDiscardableFiles, dir.displayName)}
        />
      )}

      {renderPathActionsItems({
        targetPath: absDirPath,
        onCopyFilePath,
        onRevealFilePath,
        onClose,
        t,
        withLeadingDivider: true,
      })}
    </>
  )
}

function renderCommitFileMenu(
  commit: CommitSummary,
  file: CommitFileChange,
  fileIndex: number,
  { props, t }: MenuRenderContext,
) {
  const {
    activeWorktreePath,
    onClose,
    onOpenCommitFileReview,
    onOpenFileHistory,
    onCopyFilePath,
    onRevealFilePath,
  } = props
  const absPath = activeWorktreePath ? `${activeWorktreePath}/${file.path}` : file.path
  const blameRev = file.status === 'D' ? `${commit.hash}^` : null

  return (
    <>
      <div className="type-meta-mono mb-1 truncate border-b border-[var(--border-subtle)] px-2.5 py-1.5 text-[var(--text-tertiary)]">
        {file.path}
      </div>

      {onOpenCommitFileReview && (
        <ContextMenuItem
          icon={Eye}
          label={t('workspace.history.fileMenuReview')}
          onClose={onClose}
          onSelect={() => onOpenCommitFileReview(fileIndex)}
        />
      )}

      {onOpenFileHistory && (
        <>
          {onOpenCommitFileReview && <MenuDivider />}
          <ContextMenuItem
            icon={History}
            label={t('workspace.history.fileMenuHistory')}
            onClose={onClose}
            onSelect={() => onOpenFileHistory(file.path, 'history')}
          />
          <ContextMenuItem
            icon={UserCheck}
            label={t('workspace.history.fileMenuBlame')}
            onClose={onClose}
            onSelect={() => onOpenFileHistory(file.path, 'blame', blameRev)}
          />
        </>
      )}

      {renderPathActionsItems({
        targetPath: absPath,
        onCopyFilePath,
        onRevealFilePath,
        onClose,
        t,
        withLeadingDivider: true,
      })}
    </>
  )
}
