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
import { cn } from '@/lib/utils'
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
export function GitContextMenu({
  menu,
  branches,
  tags = [],
  remotes = [],
  stashes = [],
  currentBranch,
  isDetached,
  activeWorktreePath,
  headAncestors,
  headCommitHash = null,
  hasInProgressOp = false,
  mutating,
  onClose,
  onRequestSwitchBranch,
  onRequestMerge,
  onRequestRebase,
  onRequestInteractiveRebase,
  onRequestCherryPick,
  onRequestRevertCommit,
  onRequestResetToCommit,
  onRequestCreateBranch,
  onRequestRenameBranch,
  onRequestDeleteBranch,
  onRequestCheckoutRemote,
  onPushBranch,
  onCopyBranchName,
  onCheckoutCommit,
  onCopyHash,
  onCopySubject,
  onFocusTag,
  onPushTag,
  onRequestDeleteTag,
  onCheckoutTag,
  onCopyTagName,
  onRequestCreateTag,
  onFetchRemote,
  onProbeRemote,
  onEditRemote,
  onCopyRemoteUrl,
  onOpenRemoteInBrowser,
  onRemoveRemote,
  onInspectStash,
  onStashApply,
  onStashPop,
  onRequestCreateBranchFromStash,
  onCopyStashRef,
  onRequestDropStash,
  onRequestClearStashes,
  onStageFile,
  onUnstageFile,
  onStagePaths,
  onUnstagePaths,
  onRequestStashFile,
  onRequestStashPaths,
  onRequestIgnoreFile,
  onRequestDiscardFile,
  onRequestDiscardFiles,
  onCopyFilePath,
  onRevealFilePath,
  onOpenFileHistory,
  onOpenCommitFileReview,
  onOpenFileInEditor,
  onOpenInTerminal,
  onRequestCompareRefs,
  compareBaseCommit = null,
  onSetCompareBaseCommit,
  onOpenHostingUrl,
  onCopyCommitDiff,
  onExportCommitPatch,
  onCopyFileDiff,
}: GitContextMenuProps) {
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
        items[(currentIdx + 1) % items.length]?.focus()
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        items[(currentIdx - 1 + items.length) % items.length]?.focus()
      } else if (event.key === 'Home') {
        event.preventDefault()
        items[0]?.focus()
      } else if (event.key === 'End') {
        event.preventDefault()
        items[items.length - 1]?.focus()
      }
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

  const itemClass =
    'type-compact focus-ring flex h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--text-primary)] transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-40'
  const dangerItemClass =
    'type-compact focus-ring flex h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--danger)] transition-[background-color,color] duration-150 hover:bg-[var(--danger-soft)] disabled:cursor-not-allowed disabled:opacity-40'

  const ariaLabel = menu
    ? menu.kind === 'branch'
      ? t('branch.menu.ariaLabel', { name: menu.branch.name })
      : menu.kind === 'tag'
        ? t('tag.menu.ariaLabel', { name: menu.tag.name })
        : menu.kind === 'remote'
          ? t('remote.menu.ariaLabel', { name: menu.remote.name })
          : menu.kind === 'stash'
            ? t('stash.menu.ariaLabel', { reference: menu.stash.reference })
            : menu.kind === 'change-file'
              ? t('workspace.changes.menu.ariaLabel', { path: menu.file.path })
              : menu.kind === 'change-dir'
                ? t('workspace.changes.dir.menuAria', { path: menu.dir.displayName })
                : t('history.menu.ariaLabel', { hash: menu.commit.shortHash })
    : ''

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
          {menu.kind === 'branch' && liveBranch ? (
            liveBranch.isRemote ? (
              (() => {
                const branchRemote = resolveRemoteForBranch(liveBranch, remotes)
                const hostingBranchName = branchRemote
                  ? stripRemoteFromBranchName(liveBranch, branchRemote.name)
                  : liveBranch.name
                const branchWebLink = branchRemote
                  ? buildBranchWebLink(branchRemote, hostingBranchName)
                  : null
                const prWebLink = branchRemote
                  ? buildPullRequestWebLink(branchRemote, hostingBranchName)
                  : null

                return (
                  <>
                <div className="type-meta-mono mb-1 truncate border-b border-[var(--border-subtle)] px-2.5 py-1.5 text-[var(--text-tertiary)]">
                  {t('branch.menu.remoteHeader', { name: liveBranch.name })}
                </div>

                <button
                  type="button"
                  role="menuitem"
                  disabled={mutating}
                  onClick={() => {
                    onClose(false)
                    onRequestCheckoutRemote(liveBranch)
                  }}
                  className={itemClass}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <CloudDownload
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                      strokeWidth={1.65}
                    />
                    <span className="truncate">{t('branch.menu.checkoutRemote')}</span>
                  </span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  disabled={mutating || isDetached}
                  onClick={() => {
                    onClose(false)
                    onRequestMerge({
                      kind: 'branch',
                      ref: revision,
                      displayName: liveBranch.name,
                      shortHash: liveBranch.commitHash || undefined,
                    })
                  }}
                  className={itemClass}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <GitMerge
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                      strokeWidth={1.65}
                    />
                    <span className="truncate">
                      {t('branch.menu.mergeInto', { target: targetBranchLabel })}
                    </span>
                  </span>
                </button>

                {onRequestRebase && (
                  <button
                    type="button"
                    role="menuitem"
                    disabled={mutating || isDetached || hasInProgressOp}
                    onClick={() => {
                      onClose(false)
                      onRequestRebase({
                        kind: 'branch',
                        ref: revision,
                        displayName: liveBranch.name,
                        shortHash: liveBranch.commitHash || undefined,
                      })
                    }}
                    className={itemClass}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <GitCommitHorizontal
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                        strokeWidth={1.65}
                      />
                      <span className="truncate">{t('branch.menu.rebaseOnto')}</span>
                    </span>
                  </button>
                )}

                {onRequestCompareRefs && (
                  <button
                    type="button"
                    role="menuitem"
                    disabled={mutating}
                    onClick={() => {
                      onClose(false)
                      onRequestCompareRefs(targetBranchLabel, revision, 'three-dot')
                    }}
                    className={itemClass}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <GitCompareArrows
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                        strokeWidth={1.65}
                      />
                      <span className="truncate">
                        {t('branch.menu.compareWithCurrent', { target: targetBranchLabel })}
                      </span>
                    </span>
                  </button>
                )}

                <button
                  type="button"
                  role="menuitem"
                  disabled={mutating}
                  onClick={() => {
                    onClose(false)
                    onRequestCreateBranch({
                      startPoint: revision,
                      startPointLabel: liveBranch.name,
                    })
                  }}
                  className={itemClass}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Plus
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                      strokeWidth={1.65}
                    />
                    <span className="truncate">{t('branch.menu.createFromBranch')}</span>
                  </span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onClose(false)
                    onCopyBranchName(liveBranch.name)
                  }}
                  className={itemClass}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Copy
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                      strokeWidth={1.65}
                    />
                    <span className="truncate">{t('branch.menu.copyName')}</span>
                  </span>
                </button>

                {onOpenHostingUrl && (branchWebLink || prWebLink) && (
                  <>
                    <div className="my-1 border-t border-[var(--border-subtle)]" />
                    {branchWebLink && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          onClose(false)
                          onOpenHostingUrl(branchWebLink.url)
                        }}
                        className={itemClass}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <ExternalLink
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">
                            {t('hosting.viewBranch', {
                              provider: branchWebLink.provider.label,
                            })}
                          </span>
                        </span>
                      </button>
                    )}
                    {prWebLink && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          onClose(false)
                          onOpenHostingUrl(prWebLink.url)
                        }}
                        className={itemClass}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <GitPullRequest
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">
                            {t(
                              prWebLink.isMergeRequest
                                ? 'hosting.createMergeRequest'
                                : 'hosting.createPullRequest',
                              { provider: prWebLink.provider.label },
                            )}
                          </span>
                        </span>
                      </button>
                    )}
                  </>
                )}

                <div className="my-1 border-t border-[var(--border-subtle)]" />

                <button
                  type="button"
                  role="menuitem"
                  disabled={mutating}
                  onClick={() => {
                    onClose(false)
                    onRequestDeleteBranch(liveBranch)
                  }}
                  className={dangerItemClass}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Trash2 aria-hidden="true" className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
                    <span className="truncate">{t('branch.menu.deleteRemote')}</span>
                  </span>
                </button>
              </>
            )
            })()
            ) : (
              (() => {
                const occupiedElsewhere = Boolean(
                  liveBranch.worktreePath &&
                    (!activeWorktreePath || liveBranch.worktreePath !== activeWorktreePath),
                )
                const deleteGuard = canDeleteLocalBranch(liveBranch, activeWorktreePath)
                const branchRemote = resolveRemoteForBranch(liveBranch, remotes)
                const hostingBranchName = branchRemote
                  ? stripRemoteFromBranchName(liveBranch, branchRemote.name)
                  : liveBranch.name
                const branchWebLink = branchRemote
                  ? buildBranchWebLink(branchRemote, hostingBranchName)
                  : null
                const prWebLink = branchRemote
                  ? buildPullRequestWebLink(branchRemote, hostingBranchName)
                  : null

                return (
                  <>
                    <div className="type-meta-mono mb-1 truncate border-b border-[var(--border-subtle)] px-2.5 py-1.5 text-[var(--text-tertiary)]">
                      {t('branch.menu.localHeader', { name: liveBranch.name })}
                    </div>

                    <button
                      type="button"
                      role="menuitem"
                      disabled={mutating || (liveBranch.isCurrent && !isDetached)}
                      onClick={() => {
                        onClose(false)
                        onRequestSwitchBranch(liveBranch)
                      }}
                      className={itemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <ArrowRightLeft
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">
                          {occupiedElsewhere
                            ? t('branch.menu.jumpWorktree')
                            : t('branch.menu.switch')}
                        </span>
                      </span>
                      {liveBranch.isCurrent && !isDetached && (
                        <span className="type-meta shrink-0 text-[var(--text-quaternary)]">
                          {t('branch.menu.currentHint')}
                        </span>
                      )}
                    </button>

                    <button
                      type="button"
                      role="menuitem"
                      disabled={mutating || liveBranch.isCurrent || isDetached}
                      onClick={() => {
                        onClose(false)
                        onRequestMerge({
                          kind: 'branch',
                          ref: revision,
                          displayName: liveBranch.name,
                          shortHash: liveBranch.commitHash || undefined,
                        })
                      }}
                      className={itemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <GitMerge
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">
                          {t('branch.menu.mergeInto', { target: targetBranchLabel })}
                        </span>
                      </span>
                    </button>

                    {onRequestRebase && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={
                          mutating ||
                          liveBranch.isCurrent ||
                          isDetached ||
                          hasInProgressOp
                        }
                        onClick={() => {
                          onClose(false)
                          onRequestRebase({
                            kind: 'branch',
                            ref: revision,
                            displayName: liveBranch.name,
                            shortHash: liveBranch.commitHash || undefined,
                          })
                        }}
                        className={itemClass}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <GitCommitHorizontal
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">{t('branch.menu.rebaseOnto')}</span>
                        </span>
                      </button>
                    )}

                    {onRequestCompareRefs && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={mutating || (liveBranch.isCurrent && !isDetached)}
                        onClick={() => {
                          onClose(false)
                          onRequestCompareRefs(targetBranchLabel, revision, 'three-dot')
                        }}
                        className={itemClass}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <GitCompareArrows
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">
                            {t('branch.menu.compareWithCurrent', { target: targetBranchLabel })}
                          </span>
                        </span>
                      </button>
                    )}

                    <button
                      type="button"
                      role="menuitem"
                      disabled={mutating}
                      onClick={() => {
                        onClose(false)
                        onRequestCreateBranch({
                          startPoint: revision,
                          startPointLabel: liveBranch.name,
                        })
                      }}
                      className={itemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Plus
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">{t('branch.menu.createFromBranch')}</span>
                      </span>
                    </button>

                    <button
                      type="button"
                      role="menuitem"
                      disabled={mutating}
                      onClick={() => {
                        onClose(false)
                        onPushBranch(liveBranch.name)
                      }}
                      className={itemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <ArrowUp
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">{t('branch.menu.pushBranch')}</span>
                      </span>
                    </button>

                    <div className="my-1 border-t border-[var(--border-subtle)]" />

                    <button
                      type="button"
                      role="menuitem"
                      disabled={mutating}
                      onClick={() => {
                        onClose(false)
                        onRequestRenameBranch(liveBranch)
                      }}
                      className={itemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Pencil
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">{t('branch.menu.rename')}</span>
                      </span>
                    </button>

                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        onClose(false)
                        onCopyBranchName(liveBranch.name)
                      }}
                      className={itemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Copy
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">{t('branch.menu.copyName')}</span>
                      </span>
                    </button>

                    {onOpenHostingUrl && (branchWebLink || prWebLink) && (
                      <>
                        <div className="my-1 border-t border-[var(--border-subtle)]" />
                        {branchWebLink && (
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              onClose(false)
                              onOpenHostingUrl(branchWebLink.url)
                            }}
                            className={itemClass}
                          >
                            <span className="flex min-w-0 items-center gap-2">
                              <ExternalLink
                                aria-hidden="true"
                                className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                                strokeWidth={1.65}
                              />
                              <span className="truncate">
                                {t('hosting.viewBranch', {
                                  provider: branchWebLink.provider.label,
                                })}
                              </span>
                            </span>
                          </button>
                        )}
                        {prWebLink && (
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              onClose(false)
                              onOpenHostingUrl(prWebLink.url)
                            }}
                            className={itemClass}
                          >
                            <span className="flex min-w-0 items-center gap-2">
                              <GitPullRequest
                                aria-hidden="true"
                                className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                                strokeWidth={1.65}
                              />
                              <span className="truncate">
                                {t(
                                  prWebLink.isMergeRequest
                                    ? 'hosting.createMergeRequest'
                                    : 'hosting.createPullRequest',
                                  { provider: prWebLink.provider.label },
                                )}
                              </span>
                            </span>
                          </button>
                        )}
                      </>
                    )}

                    <div className="my-1 border-t border-[var(--border-subtle)]" />

                    <button
                      type="button"
                      role="menuitem"
                      disabled={mutating || !deleteGuard.allowed}
                      onClick={() => {
                        onClose(false)
                        onRequestDeleteBranch(liveBranch)
                      }}
                      className={dangerItemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Trash2 aria-hidden="true" className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
                        <span className="truncate">{t('branch.menu.deleteLocal')}</span>
                      </span>
                      {deleteGuard.reason === 'current' && (
                        <span className="type-meta shrink-0">{t('branch.menu.currentHint')}</span>
                      )}
                      {deleteGuard.reason === 'worktree' && (
                        <span className="type-meta shrink-0">{t('branch.menu.occupiedHint')}</span>
                      )}
                    </button>
                  </>
                )
              })()
            )
          ) : menu.kind === 'commit' ? (
            (() => {
              const commit = menu.commit
              const isAncestor = headAncestors.has(commit.hash)
              const isCurrentHead = Boolean(headCommitHash && headCommitHash === commit.hash)
              const primaryDeleteGuard = primaryCommitBranch
                ? canDeleteLocalBranch(primaryCommitBranch, activeWorktreePath)
                : { allowed: false, reason: null }
              const commitWebLink =
                remotes.length > 0
                  ? buildCommitWebLink(resolveRemoteForCommit(commit, remotes), commit.hash)
                  : null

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

                  <button
                    type="button"
                    role="menuitem"
                    disabled={mutating || isAncestor || isDetached || hasInProgressOp}
                    onClick={() => {
                      onClose(false)
                      onRequestMerge({
                        kind: 'commit',
                        ref: commit.hash,
                        displayName: commit.shortHash,
                        shortHash: commit.shortHash,
                      })
                    }}
                    className={itemClass}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <GitMerge
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                        strokeWidth={1.65}
                      />
                      <span className="truncate">
                        {t('history.menu.mergeCommitInto', { target: targetBranchLabel })}
                      </span>
                    </span>
                    {isAncestor && (
                      <span className="type-meta shrink-0 text-[var(--text-quaternary)]">
                        {t('history.menu.alreadyMergedHint')}
                      </span>
                    )}
                  </button>

                  {onRequestCherryPick && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={mutating || isAncestor || isDetached || hasInProgressOp}
                      onClick={() => {
                        onClose(false)
                        onRequestCherryPick(commit)
                      }}
                      className={itemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <GitBranchPlus
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">
                          {t('history.menu.cherryPickInto', { target: targetBranchLabel })}
                        </span>
                      </span>
                      {isAncestor && (
                        <span className="type-meta shrink-0 text-[var(--text-quaternary)]">
                          {t('history.menu.alreadyMergedHint')}
                        </span>
                      )}
                    </button>
                  )}

                  {onRequestRebase && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={mutating || isAncestor || isDetached || hasInProgressOp}
                      onClick={() => {
                        onClose(false)
                        onRequestRebase({
                          kind: 'commit',
                          ref: commit.hash,
                          displayName: commit.shortHash,
                          shortHash: commit.shortHash,
                        })
                      }}
                      className={itemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <GitCommitHorizontal
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">{t('history.menu.rebaseOnto')}</span>
                      </span>
                      {isAncestor && (
                        <span className="type-meta shrink-0 text-[var(--text-quaternary)]">
                          {t('history.menu.alreadyMergedHint')}
                        </span>
                      )}
                    </button>
                  )}

                  {onRequestCompareRefs && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={mutating || headCommitHash === commit.hash}
                      onClick={() => {
                        onClose(false)
                        onRequestCompareRefs(commit.hash, 'HEAD', 'two-dot')
                      }}
                      className={itemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <GitCompareArrows
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">{t('history.menu.compareWithHead')}</span>
                      </span>
                    </button>
                  )}

                  {onRequestCompareRefs &&
                    compareBaseCommit &&
                    compareBaseCommit.hash !== commit.hash && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={mutating}
                        onClick={() => {
                          onClose(false)
                          onRequestCompareRefs(
                            compareBaseCommit.hash,
                            commit.hash,
                            'two-dot',
                          )
                        }}
                        className={itemClass}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <ArrowRightLeft
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">
                            {t('history.menu.compareWithBase', {
                              base: compareBaseCommit.shortHash,
                            })}
                          </span>
                        </span>
                      </button>
                    )}

                  {onSetCompareBaseCommit && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={mutating}
                      onClick={() => {
                        onClose(false)
                        onSetCompareBaseCommit(
                          compareBaseCommit?.hash === commit.hash ? null : commit,
                        )
                      }}
                      className={itemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <GitCompareArrows
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">
                          {compareBaseCommit?.hash === commit.hash
                            ? t('history.menu.clearCompareBase', {
                                hash: commit.shortHash,
                              })
                            : t('history.menu.setCompareBase')}
                        </span>
                      </span>
                    </button>
                  )}

                  <button
                    type="button"
                    role="menuitem"
                    disabled={mutating}
                    onClick={() => {
                      onClose(false)
                      onRequestCreateBranch({
                        startPoint: commit.hash,
                        startPointLabel: t('branch.create.startCommitOption', {
                          hash: commit.shortHash,
                          subject: commit.subject,
                        }),
                      })
                    }}
                    className={itemClass}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <GitBranch
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                        strokeWidth={1.65}
                      />
                      <span className="truncate">{t('history.menu.createFromCommit')}</span>
                    </span>
                  </button>

                  {onRequestCreateTag && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={mutating}
                      onClick={() => {
                        onClose(false)
                        onRequestCreateTag({
                          target: commit.hash,
                          targetLabel: t('branch.create.startCommitOption', {
                            hash: commit.shortHash,
                            subject: commit.subject,
                          }),
                        })
                      }}
                      className={itemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Tag
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">{t('history.menu.createTagFromCommit')}</span>
                      </span>
                    </button>
                  )}

                  {primaryCommitBranch && (
                    <>
                      <div className="my-1 border-t border-[var(--border-subtle)]" />
                      <div className="type-meta-mono truncate px-2.5 py-0.5 text-[var(--text-quaternary)]">
                        {t('history.menu.relatedBranchLabel', { name: primaryCommitBranch.name })}
                      </div>
                      <button
                        type="button"
                        role="menuitem"
                        disabled={mutating || (primaryCommitBranch.isCurrent && !isDetached)}
                        onClick={() => {
                          onClose(false)
                          onRequestSwitchBranch(primaryCommitBranch)
                        }}
                        className={itemClass}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <ArrowRightLeft
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">
                            {t('history.menu.switchBranch', { name: primaryCommitBranch.name })}
                          </span>
                        </span>
                      </button>

                      <button
                        type="button"
                        role="menuitem"
                        disabled={mutating || !primaryDeleteGuard.allowed}
                        onClick={() => {
                          onClose(false)
                          onRequestDeleteBranch(primaryCommitBranch)
                        }}
                        className={dangerItemClass}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Trash2
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">
                            {t('history.menu.deleteBranch', { name: primaryCommitBranch.name })}
                          </span>
                        </span>
                      </button>
                    </>
                  )}

                  {(onRequestInteractiveRebase || onRequestRevertCommit || onRequestResetToCommit) && (
                    <>
                      <div className="my-1 border-t border-[var(--border-subtle)]" />
                      <div className="type-eyebrow px-2.5 py-0.5 text-[var(--text-quaternary)]">
                        {t('history.menu.remedySection')}
                      </div>
                      {onRequestInteractiveRebase && (
                        <button
                          type="button"
                          role="menuitem"
                          disabled={mutating || isDetached || hasInProgressOp || !isAncestor}
                          onClick={() => {
                            onClose(false)
                            onRequestInteractiveRebase({
                              startCommitHash: commit.hash,
                              startShortHash: commit.shortHash,
                            })
                          }}
                          className={itemClass}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <Layers
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                              strokeWidth={1.65}
                            />
                            <span className="truncate">
                              {t('history.menu.interactiveRebaseFrom', { target: commit.shortHash })}
                            </span>
                          </span>
                          {!isAncestor && (
                            <span className="type-meta shrink-0 text-[var(--text-quaternary)]">
                              {t('history.menu.notAncestorHint')}
                            </span>
                          )}
                        </button>
                      )}
                      {onRequestRevertCommit && (
                        <button
                          type="button"
                          role="menuitem"
                          disabled={mutating || isDetached || hasInProgressOp}
                          onClick={() => {
                            onClose(false)
                            onRequestRevertCommit(commit)
                          }}
                          className={itemClass}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <RotateCcw
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                              strokeWidth={1.65}
                            />
                            <span className="truncate">
                              {t('history.menu.revertCommit')}
                            </span>
                          </span>
                        </button>
                      )}
                      {onRequestResetToCommit && (
                        <button
                          type="button"
                          role="menuitem"
                          disabled={mutating || isDetached || hasInProgressOp || isCurrentHead}
                          onClick={() => {
                            onClose(false)
                            onRequestResetToCommit(commit)
                          }}
                          className={dangerItemClass}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <ArrowRightLeft
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0"
                              strokeWidth={1.65}
                            />
                            <span className="truncate">
                              {t('history.menu.resetToCommit', { target: targetBranchLabel })}
                            </span>
                          </span>
                          {isCurrentHead && (
                            <span className="type-meta shrink-0">
                              {t('history.menu.currentHeadHint')}
                            </span>
                          )}
                        </button>
                      )}
                    </>
                  )}

                  <div className="my-1 border-t border-[var(--border-subtle)]" />

                  <button
                    type="button"
                    role="menuitem"
                    disabled={mutating}
                    onClick={() => {
                      onClose(false)
                      onCheckoutCommit(commit)
                    }}
                    className={itemClass}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <GitCommitHorizontal
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                        strokeWidth={1.65}
                      />
                      <span className="truncate">{t('history.menu.checkoutDetached')}</span>
                    </span>
                  </button>

                  <div className="my-1 border-t border-[var(--border-subtle)]" />

                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      onClose(false)
                      onCopyHash(commit.hash)
                    }}
                    className={itemClass}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <Copy
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                        strokeWidth={1.65}
                      />
                      <span className="truncate">{t('history.menu.copyFullHash')}</span>
                    </span>
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      onClose(false)
                      onCopySubject(commit.subject)
                    }}
                    className={cn(itemClass)}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <Copy
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                        strokeWidth={1.65}
                      />
                      <span className="truncate">{t('history.menu.copySubject')}</span>
                    </span>
                  </button>

                  {(onCopyCommitDiff || onExportCommitPatch) && (
                    <>
                      {onCopyCommitDiff && (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            onClose(false)
                            onCopyCommitDiff(commit)
                          }}
                          className={itemClass}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <ClipboardCopy
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                              strokeWidth={1.65}
                            />
                            <span className="truncate">{t('patch.copyCommitDiff')}</span>
                          </span>
                        </button>
                      )}
                      {onExportCommitPatch && (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            onClose(false)
                            onExportCommitPatch(commit)
                          }}
                          className={itemClass}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <Download
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                              strokeWidth={1.65}
                            />
                            <span className="truncate">{t('patch.exportCommit')}</span>
                          </span>
                        </button>
                      )}
                    </>
                  )}

                  {commitWebLink && onOpenHostingUrl && (
                    <>
                      <div className="my-1 border-t border-[var(--border-subtle)]" />
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          onClose(false)
                          onOpenHostingUrl(commitWebLink.url)
                        }}
                        className={itemClass}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <ExternalLink
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">
                            {t('hosting.viewCommit', {
                              provider: commitWebLink.provider.label,
                            })}
                          </span>
                        </span>
                      </button>
                    </>
                  )}
                </>
              )
            })()
          ) : menu.kind === 'tag' && liveTag ? (
            (() => {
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
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        onClose(false)
                        onFocusTag(liveTag)
                      }}
                      className={itemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Search
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">{t('tag.menu.locateInHistory')}</span>
                      </span>
                    </button>
                  )}

                  <button
                    type="button"
                    role="menuitem"
                    disabled={mutating || isDetached}
                    onClick={() => {
                      onClose(false)
                      onRequestMerge({
                        kind: 'tag',
                        ref: buildTagStartPointRef(liveTag.name),
                        displayName: liveTag.name,
                        shortHash: liveTag.shortHash || undefined,
                      })
                    }}
                    className={itemClass}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <GitMerge
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                        strokeWidth={1.65}
                      />
                      <span className="truncate">
                        {t('tag.menu.mergeInto', { target: targetBranchLabel })}
                      </span>
                    </span>
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    disabled={mutating}
                    onClick={() => {
                      onClose(false)
                      onRequestCreateBranch({
                        startPoint: buildTagStartPointRef(liveTag.name),
                        startPointLabel: t('tag.create.startTagOption', {
                          name: liveTag.name,
                        }),
                      })
                    }}
                    className={itemClass}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <GitBranch
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                        strokeWidth={1.65}
                      />
                      <span className="truncate">{t('tag.menu.createBranchFromTag')}</span>
                    </span>
                  </button>

                  {onCheckoutTag && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={mutating || !liveTag.commitHash}
                      onClick={() => {
                        onClose(false)
                        onCheckoutTag(liveTag)
                      }}
                      className={itemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <GitCommitHorizontal
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">{t('tag.menu.checkoutDetached')}</span>
                      </span>
                    </button>
                  )}

                  <div className="my-1 border-t border-[var(--border-subtle)]" />

                  {onPushTag && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={mutating}
                      onClick={() => {
                        onClose(false)
                        onPushTag(liveTag.name)
                      }}
                      className={itemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <ArrowUp
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">{t('tag.menu.pushTag')}</span>
                      </span>
                    </button>
                  )}

                  {onCopyTagName && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        onClose(false)
                        onCopyTagName(liveTag.name)
                      }}
                      className={itemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Copy
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">{t('tag.menu.copyName')}</span>
                      </span>
                    </button>
                  )}

                  {liveTag.commitHash && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        onClose(false)
                        onCopyHash(liveTag.commitHash)
                      }}
                      className={itemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Copy
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">{t('tag.menu.copyCommitHash')}</span>
                      </span>
                    </button>
                  )}

                  {onRequestDeleteTag && (
                    <>
                      <div className="my-1 border-t border-[var(--border-subtle)]" />
                      <button
                        type="button"
                        role="menuitem"
                        disabled={mutating}
                        onClick={() => {
                          onClose(false)
                          onRequestDeleteTag(liveTag)
                        }}
                        className={dangerItemClass}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Trash2
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">{t('tag.menu.deleteTag')}</span>
                        </span>
                      </button>
                    </>
                  )}
                </>
              )
            })()
          ) : menu.kind === 'remote' && liveRemote ? (
            <>
              <div className="type-meta truncate px-2.5 py-1 font-mono text-[var(--text-tertiary)]">
                {t('remote.menu.header', { name: liveRemote.name })}
              </div>

              {onFetchRemote && (
                <button
                  type="button"
                  role="menuitem"
                  disabled={mutating}
                  onClick={() => {
                    onClose(false)
                    onFetchRemote(liveRemote.name)
                  }}
                  className={itemClass}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <CloudDownload
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                      strokeWidth={1.65}
                    />
                    <span className="truncate">{t('remote.menu.fetch')}</span>
                  </span>
                </button>
              )}

              {onProbeRemote && (
                <button
                  type="button"
                  role="menuitem"
                  disabled={mutating}
                  onClick={() => {
                    onClose(false)
                    onProbeRemote(liveRemote)
                  }}
                  className={itemClass}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <RefreshCw
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                      strokeWidth={1.65}
                    />
                    <span className="truncate">{t('remote.menu.probe')}</span>
                  </span>
                </button>
              )}

              {onEditRemote && (
                <button
                  type="button"
                  role="menuitem"
                  disabled={mutating}
                  onClick={() => {
                    onClose(false)
                    onEditRemote(liveRemote)
                  }}
                  className={itemClass}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Pencil
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                      strokeWidth={1.65}
                    />
                    <span className="truncate">{t('remote.menu.edit')}</span>
                  </span>
                </button>
              )}

              {onCopyRemoteUrl && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onClose(false)
                    onCopyRemoteUrl(liveRemote.fetchUrl)
                  }}
                  className={itemClass}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Copy
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                      strokeWidth={1.65}
                    />
                    <span className="truncate">{t('remote.menu.copyUrl')}</span>
                  </span>
                </button>
              )}

              {liveRemote.webUrl && onOpenRemoteInBrowser && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onClose(false)
                    if (liveRemote.webUrl) {
                      onOpenRemoteInBrowser(liveRemote.webUrl)
                    }
                  }}
                  className={itemClass}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <ExternalLink
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                      strokeWidth={1.65}
                    />
                    <span className="truncate">{t('remote.menu.openInBrowser')}</span>
                  </span>
                </button>
              )}

              {onRemoveRemote && (
                <>
                  <div className="my-1 border-t border-[var(--border-subtle)]" />
                  <button
                    type="button"
                    role="menuitem"
                    disabled={mutating}
                    onClick={() => {
                      onClose(false)
                      onRemoveRemote(liveRemote)
                    }}
                    className={dangerItemClass}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <Trash2
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0"
                        strokeWidth={1.65}
                      />
                      <span className="truncate">{t('remote.menu.remove')}</span>
                    </span>
                  </button>
                </>
              )}
            </>
          ) : menu.kind === 'stash' && liveStash ? (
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
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onClose(false)
                    onInspectStash(liveStash)
                  }}
                  className={itemClass}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Eye
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                      strokeWidth={1.65}
                    />
                    <span className="truncate">{t('stash.menu.inspect')}</span>
                  </span>
                </button>
              )}

              {onStashApply && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={mutating}
                    onClick={() => {
                      onClose(false)
                      onStashApply(liveStash.reference, false)
                    }}
                    className={itemClass}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <Play
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                        strokeWidth={1.65}
                      />
                      <span className="truncate">{t('stash.apply')}</span>
                    </span>
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    disabled={mutating}
                    onClick={() => {
                      onClose(false)
                      onStashApply(liveStash.reference, true)
                    }}
                    className={itemClass}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <Play
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                        strokeWidth={1.65}
                      />
                      <span className="truncate">{t('stash.applyWithIndex')}</span>
                    </span>
                  </button>
                </>
              )}

              {onStashPop && (
                <button
                  type="button"
                  role="menuitem"
                  disabled={mutating}
                  onClick={() => {
                    onClose(false)
                    onStashPop(liveStash.reference)
                  }}
                  className={itemClass}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <ArrowDownToLine
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                      strokeWidth={1.65}
                    />
                    <span className="truncate">{t('stash.pop')}</span>
                  </span>
                </button>
              )}

              {onRequestCreateBranchFromStash && (
                <button
                  type="button"
                  role="menuitem"
                  disabled={mutating}
                  onClick={() => {
                    onClose(false)
                    onRequestCreateBranchFromStash(liveStash)
                  }}
                  className={itemClass}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <GitBranchPlus
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                      strokeWidth={1.65}
                    />
                    <span className="truncate">{t('stash.menu.createBranch')}</span>
                  </span>
                </button>
              )}

              {onCopyStashRef && (
                <>
                  <div className="my-1 border-t border-[var(--border-subtle)]" />
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      onClose(false)
                      onCopyStashRef(liveStash.reference)
                    }}
                    className={itemClass}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <Copy
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                        strokeWidth={1.65}
                      />
                      <span className="truncate">{t('stash.menu.copyReference')}</span>
                    </span>
                  </button>
                </>
              )}

              {(onRequestDropStash || (stashes.length > 1 && onRequestClearStashes)) && (
                <>
                  <div className="my-1 border-t border-[var(--border-subtle)]" />
                  {onRequestDropStash && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={mutating}
                      onClick={() => {
                        onClose(false)
                        onRequestDropStash(liveStash)
                      }}
                      className={dangerItemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Trash2
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">{t('stash.drop')}</span>
                      </span>
                    </button>
                  )}

                  {stashes.length > 1 && onRequestClearStashes && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={mutating}
                      onClick={() => {
                        onClose(false)
                        onRequestClearStashes()
                      }}
                      className={dangerItemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Trash2
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">{t('stash.clear.action')}</span>
                      </span>
                    </button>
                  )}
                </>
              )}
            </>
          ) : menu.kind === 'change-file' ? (
            (() => {
              const selectedList =
                menu.selectedFiles && menu.selectedFiles.length >= 2
                  ? menu.selectedFiles
                  : null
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
                      <button
                        type="button"
                        role="menuitem"
                        disabled={mutating}
                        onClick={() => {
                          onClose(false)
                          onStagePaths(unstagedStagePaths)
                        }}
                        className={itemClass}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Plus
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">
                            {t('workspace.changes.menu.batchStage', {
                              count: unstagedStagePaths.length,
                            })}
                          </span>
                        </span>
                      </button>
                    )}

                    {stagedPaths.length > 0 && onUnstagePaths && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={mutating}
                        onClick={() => {
                          onClose(false)
                          onUnstagePaths(stagedPaths)
                        }}
                        className={itemClass}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Minus
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">
                            {t('workspace.changes.menu.batchUnstage', {
                              count: stagedPaths.length,
                            })}
                          </span>
                        </span>
                      </button>
                    )}

                    {stashPaths.length > 0 && onRequestStashPaths && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={mutating}
                        onClick={() => {
                          onClose(false)
                          onRequestStashPaths(stashPaths)
                        }}
                        className={itemClass}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Archive
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">
                            {t('workspace.changes.menu.batchStash', {
                              count: stashPaths.length,
                            })}
                          </span>
                        </span>
                      </button>
                    )}

                    {discardableFiles.length > 0 && onRequestDiscardFiles && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={mutating}
                        onClick={() => {
                          onClose(false)
                          onRequestDiscardFiles(discardableFiles)
                        }}
                        className={dangerItemClass}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <RotateCcw
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">
                            {t('workspace.changes.menu.batchDiscard', {
                              count: discardableFiles.length,
                            })}
                          </span>
                        </span>
                      </button>
                    )}
                  </>
                )
              }

              const file = menu.file
              const isConflicted = file.status === 'U'
              const absPath = activeWorktreePath ? `${activeWorktreePath}/${file.path}` : file.path
              return (
                <>
                  <div className="type-meta-mono mb-1 truncate border-b border-[var(--border-subtle)] px-2.5 py-1.5 text-[var(--text-tertiary)]">
                    {file.path}
                  </div>

                  {file.staged ? (
                    onUnstageFile && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={mutating}
                        onClick={() => {
                          onClose(false)
                          onUnstageFile(file.path)
                        }}
                        className={itemClass}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Minus
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">{t('workspace.changes.menu.unstage')}</span>
                        </span>
                      </button>
                    )
                  ) : isConflicted ? (
                    onStageFile && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={mutating}
                        onClick={() => {
                          onClose(false)
                          onStageFile(file.path)
                        }}
                        className={itemClass}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <CheckCheck
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">
                            {t('workspace.changes.menu.markResolved')}
                          </span>
                        </span>
                      </button>
                    )
                  ) : (
                    onStageFile && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={mutating}
                        onClick={() => {
                          onClose(false)
                          onStageFile(file.path)
                        }}
                        className={itemClass}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Plus
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">{t('workspace.changes.menu.stage')}</span>
                        </span>
                      </button>
                    )
                  )}

                  {!isConflicted && onRequestStashFile && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={mutating}
                      onClick={() => {
                        onClose(false)
                        onRequestStashFile(file)
                      }}
                      className={itemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Archive
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">{t('workspace.changes.menu.stashFile')}</span>
                      </span>
                    </button>
                  )}

                  {!file.staged && file.status === '?' && onRequestIgnoreFile && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={mutating}
                      onClick={() => {
                        onClose(false)
                        onRequestIgnoreFile(file)
                      }}
                      className={itemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <EyeOff
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">{t('workspace.changes.menu.ignoreFile')}</span>
                      </span>
                    </button>
                  )}

                  {!file.staged && !isConflicted && onRequestDiscardFile && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={mutating}
                      onClick={() => {
                        onClose(false)
                        onRequestDiscardFile(file)
                      }}
                      className={dangerItemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <RotateCcw
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">{t('workspace.changes.menu.discard')}</span>
                      </span>
                    </button>
                  )}

                  {file.status !== '?' && onOpenFileHistory && (
                    <>
                      <div className="my-1 border-t border-[var(--border-subtle)]" />
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          onClose(false)
                          onOpenFileHistory(file.path, 'history')
                        }}
                        className={itemClass}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <History
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">
                            {t('workspace.changes.menu.fileHistory')}
                          </span>
                        </span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          onClose(false)
                          onOpenFileHistory(file.path, 'blame')
                        }}
                        className={itemClass}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <UserCheck
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">
                            {t('workspace.changes.menu.fileBlame')}
                          </span>
                        </span>
                      </button>
                    </>
                  )}

                  {(onOpenFileInEditor ||
                    onOpenInTerminal ||
                    onCopyFileDiff ||
                    onCopyFilePath ||
                    onRevealFilePath) && (
                    <>
                      <div className="my-1 border-t border-[var(--border-subtle)]" />
                      {onCopyFileDiff && (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            onClose(false)
                            onCopyFileDiff(file)
                          }}
                          className={itemClass}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <ClipboardCopy
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                              strokeWidth={1.65}
                            />
                            <span className="truncate">{t('patch.copyFileDiff')}</span>
                          </span>
                        </button>
                      )}
                      {onOpenFileInEditor && (
                        <button
                          type="button"
                          role="menuitem"
                          disabled={file.status === 'D'}
                          onClick={() => {
                            onClose(false)
                            onOpenFileInEditor(absPath)
                          }}
                          className={itemClass}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <Code2
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                              strokeWidth={1.65}
                            />
                            <span className="truncate">
                              {t('externalTools.openInEditor', { editor: preferredEditor.name })}
                            </span>
                          </span>
                        </button>
                      )}
                      {onOpenInTerminal && activeWorktreePath && (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            onClose(false)
                            onOpenInTerminal(activeWorktreePath)
                          }}
                          className={itemClass}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <Terminal
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                              strokeWidth={1.65}
                            />
                            <span className="truncate">
                              {t('externalTools.openInTerminal', {
                                terminal: preferredTerminal.name,
                              })}
                            </span>
                          </span>
                        </button>
                      )}
                      {onCopyFilePath && (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            onClose(false)
                            onCopyFilePath(absPath)
                          }}
                          className={itemClass}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <Copy
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                              strokeWidth={1.65}
                            />
                            <span className="truncate">
                              {t('workspace.changes.menu.copyPath')}
                            </span>
                          </span>
                        </button>
                      )}
                      {onRevealFilePath && (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            onClose(false)
                            onRevealFilePath(absPath)
                          }}
                          className={itemClass}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <FolderOpen
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                              strokeWidth={1.65}
                            />
                            <span className="truncate">
                              {t('workspace.changes.menu.revealInFinder')}
                            </span>
                          </span>
                        </button>
                      )}
                    </>
                  )}
                </>
              )
            })()
          ) : menu.kind === 'change-dir' ? (
            (() => {
              const { dir } = menu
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

                  {isStagedDir ? (
                    onUnstagePaths && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={mutating}
                        onClick={() => {
                          onClose(false)
                          onUnstagePaths(dirAllPaths)
                        }}
                        className={itemClass}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Minus
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">{t('workspace.changes.dir.unstage')}</span>
                        </span>
                      </button>
                    )
                  ) : (
                    dirStagePaths.length > 0 &&
                    onStagePaths && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={mutating}
                        onClick={() => {
                          onClose(false)
                          onStagePaths(dirStagePaths)
                        }}
                        className={itemClass}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Plus
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">{t('workspace.changes.dir.stage')}</span>
                        </span>
                      </button>
                    )
                  )}

                  {dirStashPaths.length > 0 && onRequestStashPaths && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={mutating}
                      onClick={() => {
                        onClose(false)
                        onRequestStashPaths(dirStashPaths)
                      }}
                      className={itemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Archive
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">{t('workspace.changes.dir.stash')}</span>
                      </span>
                    </button>
                  )}

                  {!isStagedDir && dirDiscardableFiles.length > 0 && onRequestDiscardFiles && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={mutating}
                      onClick={() => {
                        onClose(false)
                        onRequestDiscardFiles(dirDiscardableFiles, dir.displayName)
                      }}
                      className={dangerItemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <RotateCcw
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">{t('workspace.changes.dir.discard')}</span>
                      </span>
                    </button>
                  )}

                  {(onCopyFilePath || onRevealFilePath) && (
                    <>
                      <div className="my-1 border-t border-[var(--border-subtle)]" />
                      {onCopyFilePath && (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            onClose(false)
                            onCopyFilePath(absDirPath)
                          }}
                          className={itemClass}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <Copy
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                              strokeWidth={1.65}
                            />
                            <span className="truncate">{t('workspace.changes.menu.copyPath')}</span>
                          </span>
                        </button>
                      )}
                      {onRevealFilePath && (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            onClose(false)
                            onRevealFilePath(absDirPath)
                          }}
                          className={itemClass}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <FolderOpen
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                              strokeWidth={1.65}
                            />
                            <span className="truncate">
                              {t('workspace.changes.menu.revealInFinder')}
                            </span>
                          </span>
                        </button>
                      )}
                    </>
                  )}
                </>
              )
            })()
          ) : menu.kind === 'commit-file' ? (
            (() => {
              const file = menu.file
              const absPath = activeWorktreePath ? `${activeWorktreePath}/${file.path}` : file.path
              const blameRev = file.status === 'D' ? `${menu.commit.hash}^` : null
              return (
                <>
                  <div className="type-meta-mono mb-1 truncate border-b border-[var(--border-subtle)] px-2.5 py-1.5 text-[var(--text-tertiary)]">
                    {file.path}
                  </div>

                  {onOpenCommitFileReview && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        onClose(false)
                        onOpenCommitFileReview(menu.fileIndex)
                      }}
                      className={itemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Eye
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <span className="truncate">
                          {t('workspace.history.fileMenuReview')}
                        </span>
                      </span>
                    </button>
                  )}

                  {onOpenFileHistory && (
                    <>
                      {onOpenCommitFileReview && (
                        <div className="my-1 border-t border-[var(--border-subtle)]" />
                      )}
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          onClose(false)
                          onOpenFileHistory(file.path, 'history')
                        }}
                        className={itemClass}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <History
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">
                            {t('workspace.history.fileMenuHistory')}
                          </span>
                        </span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          onClose(false)
                          onOpenFileHistory(file.path, 'blame', blameRev)
                        }}
                        className={itemClass}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <UserCheck
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                            strokeWidth={1.65}
                          />
                          <span className="truncate">
                            {t('workspace.history.fileMenuBlame')}
                          </span>
                        </span>
                      </button>
                    </>
                  )}

                  {(onCopyFilePath || onRevealFilePath) && (
                    <>
                      <div className="my-1 border-t border-[var(--border-subtle)]" />
                      {onCopyFilePath && (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            onClose(false)
                            onCopyFilePath(absPath)
                          }}
                          className={itemClass}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <Copy
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                              strokeWidth={1.65}
                            />
                            <span className="truncate">
                              {t('workspace.changes.menu.copyPath')}
                            </span>
                          </span>
                        </button>
                      )}
                      {onRevealFilePath && (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            onClose(false)
                            onRevealFilePath(absPath)
                          }}
                          className={itemClass}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <FolderOpen
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                              strokeWidth={1.65}
                            />
                            <span className="truncate">
                              {t('workspace.changes.menu.revealInFinder')}
                            </span>
                          </span>
                        </button>
                      )}
                    </>
                  )}
                </>
              )
            })()
          ) : null}
        </motion.div>
      )}
    </AnimatePresence>
  )

  return typeof document !== 'undefined' ? createPortal(menuTree, document.body) : menuTree
}
