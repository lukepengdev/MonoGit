import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import {
  Check,
  ChevronDown,
  Cloud,
  GitBranch,
  Loader2,
  MoreHorizontal,
  Plus,
  Search,
} from 'lucide-react'
import {
  Button,
  Kbd,
  Tooltip,
  subscribeDialogOpen,
  useFloatingPopover,
  type PopoverSide,
} from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import type { BranchInfo } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { partitionBranches, validateBranchNameClient } from './branch-helpers'
import type { CreateBranchDialogRequest } from './BranchDialogs'

export interface BranchPopoverRenderTriggerContext {
  triggerRef: RefObject<HTMLButtonElement>
  open: boolean
  panelId: string
  mutating: boolean
  onToggle: () => void
}

export interface ActiveBranchMenuInfo {
  isRemote: boolean
  name: string
  triggerEl: HTMLElement | null
}

function isInsideGitContextMenu(target: Node | null): boolean {
  let current: Node | null = target
  while (current) {
    if (
      typeof (current as HTMLElement).getAttribute === 'function' &&
      (current as HTMLElement).getAttribute('data-git-context-menu') === 'true'
    ) {
      return true
    }
    current = current.parentNode
  }
  return false
}

export interface BranchPopoverProps {
  branchLabel: string
  isDetached?: boolean
  activeWorktreePath?: string | null
  branches: readonly BranchInfo[]
  loading: boolean
  mutating: boolean
  preferredSide?: PopoverSide
  activeBranchMenu?: ActiveBranchMenuInfo | null
  renderTrigger?: (ctx: BranchPopoverRenderTriggerContext) => ReactNode
  onOpenPopover?: () => void
  onRequestSwitchBranch: (branch: BranchInfo) => void
  onCreateBranch: (name: string) => Promise<boolean>
  onRequestCreateBranch: (req?: CreateBranchDialogRequest) => void
  onRequestCheckoutRemote: (branch: BranchInfo) => void
  onOpenBranchMenu: (
    branch: BranchInfo,
    clientX: number,
    clientY: number,
    triggerEl: HTMLElement | null,
    onAction?: () => void,
  ) => void
}

/**
 * TopBar 分支切换、新建与右键管理浮层（已确认决策 1 增强）：
 * 遵循 Mono 2.0 16px 浮层圆角与 shadow-elevated，支持本地/远程分栏、显式新建入口与右键 CRUD 菜单。
 */
export function BranchPopover({
  branchLabel,
  isDetached = false,
  activeWorktreePath,
  branches,
  loading,
  mutating,
  preferredSide = 'bottom',
  activeBranchMenu = null,
  renderTrigger,
  onOpenPopover,
  onRequestSwitchBranch,
  onCreateBranch,
  onRequestCreateBranch,
  onRequestCheckoutRemote,
  onOpenBranchMenu,
}: BranchPopoverProps) {
  const { t } = useI18n()
  const reducedMotion = useReducedMotion()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [tab, setTab] = useState<'local' | 'remote'>('local')
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const ignoreNextOutsideMouseDownRef = useRef(false)
  const suppressNextMoreClickElRef = useRef<HTMLElement | null>(null)
  const cleanupSuppressionRef = useRef<(() => void) | null>(null)
  const panelId = useId()

  const handleClose = useCallback((restoreFocus: boolean) => {
    setOpen(false)
    if (restoreFocus) {
      triggerRef.current?.focus()
    }
  }, [])

  const handleCloseFromMenuAction = useCallback(() => {
    setOpen(false)
  }, [])

  const shouldIgnoreOutsideMouseDown = useCallback((target: Node) => {
    if (ignoreNextOutsideMouseDownRef.current) {
      ignoreNextOutsideMouseDownRef.current = false
      return true
    }
    return isInsideGitContextMenu(target)
  }, [])

  const position = useFloatingPopover({
    open,
    onClose: handleClose,
    triggerRef,
    panelRef,
    align: 'start',
    preferredSide,
    sideOffset: 8,
    preferredWidth: 348,
    estimatedHeight: 380,
    shouldIgnoreOutsideMouseDown,
  })

  const hasOwnedBranchMenu = Boolean(
    open &&
      activeBranchMenu &&
      (!activeBranchMenu.triggerEl || panelRef.current?.contains(activeBranchMenu.triggerEl)),
  )

  useEffect(() => {
    if (!open) {
      ignoreNextOutsideMouseDownRef.current = false
      cleanupSuppressionRef.current?.()
      cleanupSuppressionRef.current = null
    }
  }, [open])

  useEffect(() => {
    return () => {
      cleanupSuppressionRef.current?.()
      cleanupSuppressionRef.current = null
    }
  }, [])

  useEffect(() => {
    if (!open) return
    return subscribeDialogOpen(() => {
      setOpen(false)
    })
  }, [open])

  useEffect(() => {
    if (!hasOwnedBranchMenu) return

    let outsideResetTimer: number | null = null

    const clearOutsideIgnore = () => {
      if (outsideResetTimer !== null) {
        window.clearTimeout(outsideResetTimer)
        outsideResetTimer = null
      }
      ignoreNextOutsideMouseDownRef.current = false
    }

    const handlePointerDownCapture = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target || isInsideGitContextMenu(target)) return

      const menuTrigger = activeBranchMenu?.triggerEl
      if (
        event.button === 0 &&
        menuTrigger &&
        typeof menuTrigger.getAttribute === 'function' &&
        menuTrigger.getAttribute('data-branch-more-button') === 'true' &&
        menuTrigger.contains(target)
      ) {
        cleanupSuppressionRef.current?.()
        suppressNextMoreClickElRef.current = menuTrigger
        let releaseTimer: number | null = null
        const detachListeners = () => {
          window.removeEventListener('pointerup', scheduleClear, true)
          window.removeEventListener('pointercancel', scheduleClear, true)
          window.removeEventListener('blur', clearNow)
        }
        const resetSuppression = () => {
          if (suppressNextMoreClickElRef.current === menuTrigger) {
            suppressNextMoreClickElRef.current = null
          }
          cleanupSuppressionRef.current = null
        }
        const clearNow = () => {
          detachListeners()
          if (releaseTimer !== null) {
            window.clearTimeout(releaseTimer)
            releaseTimer = null
          }
          resetSuppression()
        }
        const scheduleClear = () => {
          detachListeners()
          if (releaseTimer !== null) {
            window.clearTimeout(releaseTimer)
          }
          releaseTimer = window.setTimeout(() => {
            releaseTimer = null
            resetSuppression()
          }, 0)
        }
        cleanupSuppressionRef.current = clearNow
        window.addEventListener('pointerup', scheduleClear, true)
        window.addEventListener('pointercancel', scheduleClear, true)
        window.addEventListener('blur', clearNow)
        return
      }

      if (
        event.button === 0 &&
        !panelRef.current?.contains(target) &&
        !triggerRef.current?.contains(target)
      ) {
        ignoreNextOutsideMouseDownRef.current = true
        if (outsideResetTimer !== null) {
          window.clearTimeout(outsideResetTimer)
        }
        outsideResetTimer = window.setTimeout(() => {
          outsideResetTimer = null
          ignoreNextOutsideMouseDownRef.current = false
        }, 0)
      }
    }

    window.addEventListener('pointerdown', handlePointerDownCapture, true)
    window.addEventListener('blur', clearOutsideIgnore)

    return () => {
      window.removeEventListener('pointerdown', handlePointerDownCapture, true)
      window.removeEventListener('blur', clearOutsideIgnore)
      if (outsideResetTimer !== null) {
        window.clearTimeout(outsideResetTimer)
      }
    }
  }, [hasOwnedBranchMenu, activeBranchMenu])

  useEffect(() => {
    if (!open) return
    const timer = window.setTimeout(() => {
      inputRef.current?.focus()
    }, 10)
    return () => {
      window.clearTimeout(timer)
    }
  }, [open])

  const { local: localBranches, remote: remoteBranches } = useMemo(
    () => partitionBranches(branches),
    [branches],
  )

  const trimmedQuery = query.trim()

  const filteredBranches = useMemo(() => {
    const pool = tab === 'local' ? localBranches : remoteBranches
    if (!trimmedQuery) return pool
    const lower = trimmedQuery.toLowerCase()
    return pool.filter((b) => b.name.toLowerCase().includes(lower))
  }, [localBranches, remoteBranches, tab, trimmedQuery])

  const canQuickCreateBranch = useMemo(() => {
    if (tab !== 'local' || !trimmedQuery) return false
    if (!validateBranchNameClient(trimmedQuery).valid) return false
    return !localBranches.some((b) => b.name === trimmedQuery)
  }, [localBranches, tab, trimmedQuery])

  const handleToggle = () => {
    if (open) {
      setOpen(false)
      return
    }
    setQuery('')
    setTab('local')
    setOpen(true)
    onOpenPopover?.()
  }

  const handleSelectBranch = (branch: BranchInfo) => {
    if (mutating) return
    if (branch.isRemote) {
      setOpen(false)
      setQuery('')
      onRequestCheckoutRemote(branch)
      return
    }
    if (branch.isCurrent && !isDetached) {
      setOpen(false)
      triggerRef.current?.focus()
      return
    }
    setOpen(false)
    setQuery('')
    onRequestSwitchBranch(branch)
  }

  const handleQuickCreate = async () => {
    if (!canQuickCreateBranch || mutating) return
    const ok = await onCreateBranch(trimmedQuery)
    if (ok) {
      setOpen(false)
      setQuery('')
      triggerRef.current?.focus()
    }
  }

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      if (canQuickCreateBranch) {
        void handleQuickCreate()
      } else if (filteredBranches.length === 1 && !(filteredBranches[0].isCurrent && !isDetached)) {
        handleSelectBranch(filteredBranches[0])
      }
    }
  }

  const isRightSide = position?.side === 'right'
  const slideOffset = position?.side === 'top' ? 4 : -4
  const initialMotion = reducedMotion
    ? { opacity: 0 }
    : isRightSide
      ? { opacity: 0, x: -4, scale: 0.98 }
      : { opacity: 0, y: slideOffset, scale: 0.98 }

  const popoverTree = (
    <AnimatePresence>
      {open && (
        <motion.div
          ref={panelRef}
          id={panelId}
          role="dialog"
          aria-label={t('branch.switcherAria')}
          initial={initialMotion}
          animate={reducedMotion ? { opacity: 1 } : { opacity: 1, x: 0, y: 0, scale: 1 }}
          exit={initialMotion}
          transition={
            reducedMotion ? motionTransitions.reduced : motionTransitions.springSnappy
          }
          style={{
            top: position?.top ?? 0,
            left: position?.left ?? 0,
            maxWidth: position?.maxWidth,
            maxHeight: position?.maxHeight,
            transformOrigin: position?.transformOrigin ?? '0% 0%',
            visibility: position ? 'visible' : 'hidden',
          }}
          className="fixed z-[65] flex w-[348px] flex-col overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-elevated)]"
        >
          {/* 筛选、显式新建入口与本地/远程切换 */}
          <div className="shrink-0 space-y-2 border-b border-[var(--border-subtle)] p-2.5">
            <div className="flex items-center gap-1.5">
              <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-raised)] px-2.5 focus-within:border-[var(--border-hover)]">
                <Search
                  aria-hidden="true"
                  className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                  strokeWidth={1.65}
                />
                <input
                  ref={inputRef}
                  type="text"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={handleInputKeyDown}
                  placeholder={t('branch.searchPlaceholder')}
                  className="type-compact w-full bg-transparent text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)] outline-none"
                />
              </div>

              <Button
                variant="primary"
                size="sm"
                disabled={mutating}
                leftIcon={<Plus className="h-3.5 w-3.5" strokeWidth={1.75} />}
                onClick={() => {
                  setOpen(false)
                  onRequestCreateBranch(trimmedQuery ? { initialName: trimmedQuery } : undefined)
                }}
              >
                {t('branch.createButton')}
              </Button>
            </div>

            <div className="grid grid-cols-2 gap-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-0.5">
              <button
                type="button"
                onClick={() => setTab('local')}
                className={cn(
                  'type-meta focus-ring h-6 rounded-[var(--radius-xs)] font-medium transition-[background-color,color] duration-150 cursor-pointer',
                  tab === 'local'
                    ? 'bg-[var(--surface)] text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                    : 'text-[var(--text-tertiary)] hover:text-[var(--text-primary)]',
                )}
              >
                {t('branch.localTab', { count: localBranches.length })}
              </button>
              <button
                type="button"
                onClick={() => setTab('remote')}
                className={cn(
                  'type-meta focus-ring h-6 rounded-[var(--radius-xs)] font-medium transition-[background-color,color] duration-150 cursor-pointer',
                  tab === 'remote'
                    ? 'bg-[var(--surface)] text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                    : 'text-[var(--text-tertiary)] hover:text-[var(--text-primary)]',
                )}
              >
                {t('branch.remoteTab', { count: remoteBranches.length })}
              </button>
            </div>

            {canQuickCreateBranch && (
              <button
                type="button"
                disabled={mutating}
                onClick={() => void handleQuickCreate()}
                className="focus-ring flex h-8 w-full items-center gap-2 rounded-[var(--radius-sm)] border border-dashed border-[var(--border-hover)] bg-[var(--surface-raised)] px-2.5 text-left text-[var(--text-primary)] transition-[background-color,border-color] duration-150 hover:bg-[var(--surface-hover)] disabled:opacity-40 cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
                <span className="type-compact-medium truncate">
                  {t('branch.createAction', { name: trimmedQuery })}
                </span>
              </button>
            )}
          </div>

          {/* 分支列表 */}
          <div className="min-h-0 flex-1 max-h-[264px] overflow-y-auto overscroll-contain p-1.5">
            {loading && branches.length === 0 ? (
              <div className="py-6 text-center">
                <span className="type-compact text-[var(--text-tertiary)]">
                  {t('workspace.changes.loading')}
                </span>
              </div>
            ) : filteredBranches.length === 0 ? (
              <div className="py-6 text-center">
                <span className="type-compact text-[var(--text-tertiary)]">
                  {tab === 'remote' ? t('branch.emptyRemote') : t('branch.empty')}
                </span>
              </div>
            ) : (
              <ul className="space-y-0.5" role="list">
                {filteredBranches.map((branch) => {
                  const occupiedElsewhere = Boolean(
                    branch.worktreePath &&
                      activeWorktreePath &&
                      branch.worktreePath !== activeWorktreePath,
                  )
                  const activeCurrent = branch.isCurrent && !isDetached
                  const isMenuTarget = Boolean(
                    hasOwnedBranchMenu &&
                      activeBranchMenu &&
                      activeBranchMenu.isRemote === branch.isRemote &&
                      activeBranchMenu.name === branch.name,
                  )

                  return (
                    <li
                      key={`${branch.isRemote ? 'r' : 'l'}:${branch.name}`}
                      className="group relative flex items-center"
                    >
                      <button
                        type="button"
                        disabled={mutating}
                        onClick={() => handleSelectBranch(branch)}
                        onContextMenu={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          onOpenBranchMenu(
                            branch,
                            event.clientX,
                            event.clientY,
                            event.currentTarget,
                            handleCloseFromMenuAction,
                          )
                        }}
                        className={cn(
                          'focus-ring flex h-8 w-full items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2 pr-8 text-left cursor-pointer',
                          'transition-[color,background-color] duration-150',
                          activeCurrent || isMenuTarget
                            ? 'bg-[var(--surface-hover)] text-[var(--text-primary)]'
                            : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                        )}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                            {activeCurrent ? (
                              <Check
                                aria-hidden="true"
                                className="h-3.5 w-3.5 text-[var(--text-primary)]"
                                strokeWidth={1.85}
                              />
                            ) : branch.isRemote ? (
                              <Cloud
                                aria-hidden="true"
                                className="h-3.5 w-3.5 text-[var(--text-tertiary)]"
                                strokeWidth={1.65}
                              />
                            ) : null}
                          </span>
                          <span
                            className={cn(
                              'type-compact truncate font-mono',
                              activeCurrent && 'font-medium',
                            )}
                          >
                            {branch.name}
                          </span>
                        </span>

                        <span className="flex shrink-0 items-center gap-1.5">
                          {occupiedElsewhere && branch.worktreePath && (
                            <Tooltip
                              content={t('branch.jumpToWorktreeTooltip', {
                                path: branch.worktreePath,
                              })}
                              side="right"
                            >
                              <span className="type-badge rounded-[var(--radius-xs)] border border-[var(--border)] px-1.5 py-0 text-[var(--text-tertiary)]">
                                {t('branch.inWorktreeBadge')}
                              </span>
                            </Tooltip>
                          )}
                          {(branch.ahead > 0 || branch.behind > 0) && (
                            <span className="type-meta-mono text-[var(--text-tertiary)]">
                              {branch.ahead > 0 ? `↑${branch.ahead}` : ''}
                              {branch.behind > 0 ? `↓${branch.behind}` : ''}
                            </span>
                          )}
                          {branch.commitHash && (
                            <span className="type-meta-mono text-[var(--text-quaternary)]">
                              {branch.commitHash}
                            </span>
                          )}
                        </span>
                      </button>

                      <Tooltip
                        content={t('branch.moreActionsAria', { name: branch.name })}
                        side="right"
                        className="absolute right-1 top-1/2 -translate-y-1/2"
                      >
                        <button
                          type="button"
                          disabled={mutating}
                          data-branch-more-button="true"
                          aria-haspopup="menu"
                          aria-expanded={isMenuTarget}
                          onClick={(event) => {
                            event.stopPropagation()
                            if (suppressNextMoreClickElRef.current === event.currentTarget) {
                              cleanupSuppressionRef.current?.()
                              return
                            }
                            const rect = event.currentTarget.getBoundingClientRect()
                            onOpenBranchMenu(
                              branch,
                              rect.right + 4,
                              rect.bottom + 4,
                              event.currentTarget,
                              handleCloseFromMenuAction,
                            )
                          }}
                          aria-label={t('branch.moreActionsAria', { name: branch.name })}
                          className={cn(
                            'focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[opacity,color,background-color] duration-150 hover:bg-[var(--surface)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer',
                            isMenuTarget
                              ? 'bg-[var(--surface)] text-[var(--text-primary)] opacity-100'
                              : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100',
                          )}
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

          <div className="flex shrink-0 items-center justify-between border-t border-[var(--border-subtle)] px-3 py-1.5">
            <span className="type-meta text-[var(--text-quaternary)]">
              {t('branch.contextMenuHint')}
            </span>
            <Kbd>Esc</Kbd>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )

  if (renderTrigger) {
    return (
      <>
        {renderTrigger({
          triggerRef,
          open,
          panelId,
          mutating,
          onToggle: handleToggle,
        })}
        {typeof document !== 'undefined' ? createPortal(popoverTree, document.body) : popoverTree}
      </>
    )
  }

  return (
    <div className="no-drag relative min-w-0 shrink">
      <button
        ref={triggerRef}
        type="button"
        onClick={handleToggle}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={t('branch.switcherAria')}
        aria-busy={mutating || undefined}
        className={cn(
          'focus-ring type-badge inline-flex h-7 max-w-[132px] items-center gap-1.5 rounded-[var(--radius-pill)] border px-2.5 font-mono sm:max-w-[180px] xl:max-w-[220px]',
          'transition-[color,background-color,border-color] duration-150 cursor-pointer',
          open
            ? 'border-[var(--border-hover)] bg-[var(--surface)] text-[var(--text-primary)]'
            : 'border-[var(--border)] bg-[var(--surface-raised)] text-[var(--text-secondary)] hover:border-[var(--border-hover)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
        )}
      >
        {mutating ? (
          <Loader2
            aria-hidden="true"
            className="h-3 w-3 shrink-0 animate-spin motion-reduce:animate-none"
          />
        ) : (
          <GitBranch aria-hidden="true" className="h-3 w-3 shrink-0" strokeWidth={1.75} />
        )}
        <span className="truncate">{branchLabel}</span>
        {isDetached && (
          <span className="type-badge shrink-0 text-[var(--warning)]">
            · {t('branch.detachedLabel')}
          </span>
        )}
        <ChevronDown
          aria-hidden="true"
          className={cn(
            'h-3 w-3 shrink-0 text-[var(--text-tertiary)] transition-[transform] duration-150',
            open && 'rotate-180',
          )}
          strokeWidth={1.75}
        />
      </button>

      {typeof document !== 'undefined' ? createPortal(popoverTree, document.body) : popoverTree}
    </div>
  )
}
