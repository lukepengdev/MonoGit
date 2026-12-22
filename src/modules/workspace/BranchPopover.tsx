import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import { Check, ChevronDown, GitBranch, GitMerge, Loader2, Plus, Search } from 'lucide-react'
import { Tooltip, useFloatingPopover } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import type { BranchInfo } from '@/lib/tauri'
import { cn } from '@/lib/utils'

export interface BranchPopoverProps {
  branchLabel: string
  isDetached?: boolean
  activeWorktreePath?: string | null
  branches: readonly BranchInfo[]
  loading: boolean
  mutating: boolean
  onOpenPopover?: () => void
  onSwitchBranch: (name: string) => Promise<boolean>
  onSwitchWorktree?: (worktreePath: string) => void
  onCreateBranch: (name: string) => Promise<boolean>
  onRequestMergeBranch: (name: string) => void
}

/**
 * TopBar 分支切换、新建与合并浮层：
 * 遵循 Mono 2.0 16px 浮层圆角与 shadow-elevated，支持 Esc 关闭回焦、即时创建及跨 Worktree 跳转。
 */
export function BranchPopover({
  branchLabel,
  isDetached = false,
  activeWorktreePath,
  branches,
  loading,
  mutating,
  onOpenPopover,
  onSwitchBranch,
  onSwitchWorktree,
  onCreateBranch,
  onRequestMergeBranch,
}: BranchPopoverProps) {
  const { t } = useI18n()
  const reducedMotion = useReducedMotion()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const panelId = useId()

  const handleClose = useCallback((restoreFocus: boolean) => {
    setOpen(false)
    if (restoreFocus) {
      triggerRef.current?.focus()
    }
  }, [])

  const position = useFloatingPopover({
    open,
    onClose: handleClose,
    triggerRef,
    panelRef,
    align: 'start',
    preferredSide: 'bottom',
    sideOffset: 8,
    preferredWidth: 320,
    estimatedHeight: 320,
  })

  useEffect(() => {
    if (!open) return
    const timer = window.setTimeout(() => {
      inputRef.current?.focus()
    }, 10)
    return () => {
      window.clearTimeout(timer)
    }
  }, [open])

  const trimmedQuery = query.trim()

  const filteredBranches = useMemo(() => {
    if (!trimmedQuery) return branches
    const lower = trimmedQuery.toLowerCase()
    return branches.filter((b) => b.name.toLowerCase().includes(lower))
  }, [branches, trimmedQuery])

  const canCreateBranch = useMemo(() => {
    if (!trimmedQuery) return false
    if (trimmedQuery.startsWith('-') || /\s/.test(trimmedQuery)) return false
    return !branches.some((b) => b.name === trimmedQuery)
  }, [branches, trimmedQuery])

  const handleToggle = () => {
    if (open) {
      setOpen(false)
      return
    }
    setQuery('')
    setOpen(true)
    onOpenPopover?.()
  }

  const handleSelectBranch = async (branch: BranchInfo) => {
    if (mutating) return
    if (branch.isCurrent) {
      setOpen(false)
      triggerRef.current?.focus()
      return
    }
    if (
      branch.worktreePath &&
      activeWorktreePath &&
      branch.worktreePath !== activeWorktreePath &&
      onSwitchWorktree
    ) {
      onSwitchWorktree(branch.worktreePath)
      setOpen(false)
      setQuery('')
      triggerRef.current?.focus()
      return
    }
    const ok = await onSwitchBranch(branch.name)
    if (ok) {
      setOpen(false)
      setQuery('')
      triggerRef.current?.focus()
    }
  }

  const handleCreate = async () => {
    if (!canCreateBranch || mutating) return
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
      if (canCreateBranch) {
        void handleCreate()
      } else if (filteredBranches.length === 1 && !filteredBranches[0].isCurrent) {
        void handleSelectBranch(filteredBranches[0])
      }
    }
  }

  const slideOffset = position?.side === 'top' ? 4 : -4

  const popoverTree = (
    <AnimatePresence>
      {open && (
        <motion.div
          ref={panelRef}
          id={panelId}
          role="dialog"
          aria-label={t('branch.switcherAria')}
          initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: slideOffset, scale: 0.98 }}
          animate={reducedMotion ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
          exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: slideOffset, scale: 0.98 }}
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
          className="fixed z-[65] flex w-[320px] flex-col overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-elevated)]"
        >
          {/* 筛选与新建分支输入 */}
          <div className="shrink-0 border-b border-[var(--border-subtle)] p-2">
            <div className="flex h-8 items-center gap-2 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-raised)] px-2.5 focus-within:border-[var(--border-hover)]">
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

            {canCreateBranch && (
              <button
                type="button"
                disabled={mutating}
                onClick={() => void handleCreate()}
                className="focus-ring mt-1.5 flex h-8 w-full items-center gap-2 rounded-[var(--radius-sm)] border border-dashed border-[var(--border-hover)] bg-[var(--surface-raised)] px-2.5 text-left text-[var(--text-primary)] transition-[background-color,border-color] duration-150 hover:bg-[var(--surface-hover)] disabled:opacity-40 cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
                <span className="type-compact-medium truncate">
                  {t('branch.createAction', { name: trimmedQuery })}
                </span>
              </button>
            )}
          </div>

          {/* 本地分支列表 */}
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
                  {t('branch.empty')}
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
                  return (
                    <li key={branch.name} className="group relative flex items-center">
                      <button
                        type="button"
                        disabled={mutating}
                        onClick={() => void handleSelectBranch(branch)}
                        className={cn(
                          'focus-ring flex h-8 w-full items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2 text-left cursor-pointer',
                          'transition-[color,background-color] duration-150',
                          !branch.isCurrent && 'pr-8',
                          branch.isCurrent
                            ? 'bg-[var(--surface-hover)] text-[var(--text-primary)]'
                            : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                        )}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                            {branch.isCurrent && (
                              <Check
                                aria-hidden="true"
                                className="h-3.5 w-3.5 text-[var(--text-primary)]"
                                strokeWidth={1.85}
                              />
                            )}
                          </span>
                          <span
                            className={cn(
                              'type-compact truncate font-mono',
                              branch.isCurrent && 'font-medium',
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
                              <span className="type-badge rounded-[var(--radius-xs)] border border-[var(--info-border)] bg-[var(--info-soft)] px-1.5 py-0 text-[var(--info)]">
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

                      {!branch.isCurrent && (
                        <Tooltip
                          content={t('branch.mergeTooltip', { name: branch.name })}
                          side="right"
                        >
                          <button
                            type="button"
                            disabled={mutating}
                            onClick={(event) => {
                              event.stopPropagation()
                              setOpen(false)
                              onRequestMergeBranch(branch.name)
                            }}
                            aria-label={t('branch.mergeTooltip', { name: branch.name })}
                            className="focus-ring absolute right-1 inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] opacity-0 transition-[opacity,color,background-color] duration-150 hover:bg-[var(--surface)] hover:text-[var(--text-primary)] group-hover:opacity-100 focus-visible:opacity-100 disabled:opacity-40 cursor-pointer"
                          >
                            <GitMerge className="h-3.5 w-3.5" strokeWidth={1.65} />
                          </button>
                        </Tooltip>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )

  return (
    <div className="no-drag relative shrink-0">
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
          'focus-ring type-badge inline-flex h-7 max-w-[220px] items-center gap-1.5 rounded-[var(--radius-pill)] border px-2.5 font-mono',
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
