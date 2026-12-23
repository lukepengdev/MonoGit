import { useCallback, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import { Check, ChevronDown, FolderTree, SlidersHorizontal } from 'lucide-react'
import { useFloatingPopover } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import { useShortcuts } from '@/lib/shortcuts'
import type { WorktreeAgent, WorktreeInfo } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { formatWorktreeShortLabel } from './worktree-helpers'

export interface WorktreePopoverProps {
  worktrees: readonly WorktreeInfo[]
  activeWorktreePath: string
  loading: boolean
  onOpenPopover?: () => void
  onSelectWorktree: (worktreePath: string) => void
  onManageWorktrees: () => void
}

function agentBadgeKey(agent: WorktreeAgent) {
  return `worktree.agent.${agent}` as const
}

/**
 * 顶栏 Worktree 快捷切换浮层（仅当存在多个 Worktree 或当前位于 Linked Worktree 时展示）：
 * 一键在主工作树与 Codex / Antigravity / Claude / Cursor 并行工作树之间切换审阅上下文。
 */
export function WorktreePopover({
  worktrees,
  activeWorktreePath,
  loading,
  onOpenPopover,
  onSelectWorktree,
  onManageWorktrees,
}: WorktreePopoverProps) {
  const { t } = useI18n()
  const shortcuts = useShortcuts()
  const worktreesShortcut = shortcuts.format('viewWorktrees')
  const reducedMotion = useReducedMotion()
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const panelId = useId()

  const activeWorktree =
    worktrees.find((wt) => wt.path === activeWorktreePath) ?? worktrees[0] ?? null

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
    preferredWidth: 348,
    estimatedHeight: 320,
  })

  if (!activeWorktree) return null

  const triggerLabel = formatWorktreeShortLabel(activeWorktree)

  const slideOffset = position?.side === 'top' ? 4 : -4

  const popoverTree = (
    <AnimatePresence>
      {open && (
        <motion.div
          ref={panelRef}
          id={panelId}
          role="dialog"
          aria-label={t('worktree.switcherAria')}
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
          className="fixed z-[65] flex w-[348px] flex-col overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-elevated)]"
        >
          <div className="min-h-0 flex-1 max-h-[296px] overflow-y-auto overscroll-contain p-1.5">
            {loading && worktrees.length === 0 ? (
              <div className="py-6 text-center">
                <span className="type-compact text-[var(--text-tertiary)]">
                  {t('worktree.loading')}
                </span>
              </div>
            ) : (
              <ul className="space-y-0.5" role="list">
                {worktrees.map((wt) => {
                  const isActive = wt.path === activeWorktreePath
                  const selectable = wt.exists && !wt.isBare

                  return (
                    <li key={wt.path}>
                      <button
                        type="button"
                        disabled={!selectable}
                        onClick={() => {
                          if (!selectable) return
                          onSelectWorktree(wt.path)
                          setOpen(false)
                          triggerRef.current?.focus()
                        }}
                        className={cn(
                          'focus-ring flex w-full items-start justify-between gap-2 rounded-[var(--radius-sm)] px-2.5 py-2 text-left',
                          'transition-[color,background-color] duration-150',
                          selectable ? 'cursor-pointer' : 'cursor-not-allowed opacity-50',
                          isActive
                            ? 'bg-[var(--surface-hover)] text-[var(--text-primary)]'
                            : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                        )}
                      >
                        <div className="flex min-w-0 flex-1 items-start gap-2">
                          <span className="mt-0.5 inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                            {isActive && (
                              <Check
                                aria-hidden="true"
                                className="h-3.5 w-3.5 text-[var(--text-primary)]"
                                strokeWidth={1.85}
                              />
                            )}
                          </span>

                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex items-center gap-1.5">
                              <span
                                className={cn(
                                  'type-compact truncate font-mono',
                                  isActive && 'font-medium text-[var(--text-primary)]',
                                )}
                              >
                                {wt.name}
                              </span>
                              {!wt.isMain && (
                                <span className="type-badge shrink-0 rounded-[var(--radius-xs)] border border-[var(--border)] bg-[var(--surface-raised)] px-1.5 py-0 text-[var(--text-tertiary)]">
                                  {t(agentBadgeKey(wt.agent))}
                                </span>
                              )}
                            </div>

                            <div className="type-meta-mono truncate text-[var(--text-tertiary)]">
                              {wt.branch
                                ? wt.branch
                                : wt.isDetached
                                  ? `${t('worktree.detachedBadge')} @ ${wt.shortHead}`
                                  : wt.shortHead}
                            </div>
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1 pt-0.5">
                          {wt.isPrunable || !wt.exists ? (
                            <span className="type-badge rounded-[var(--radius-xs)] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-1.5 py-0 text-[var(--danger)]">
                              {t('worktree.prunableBadge')}
                            </span>
                          ) : wt.isLocked ? (
                            <span className="type-badge rounded-[var(--radius-xs)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-1.5 py-0 text-[var(--warning)]">
                              {t('worktree.lockedBadge')}
                            </span>
                          ) : wt.isDirty ? (
                            <span className="type-badge rounded-[var(--radius-xs)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-1.5 py-0 font-mono text-[var(--warning)]">
                              {t('worktree.dirtyBadge', { count: wt.changeCount })}
                            </span>
                          ) : null}
                        </div>
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>

          <div className="shrink-0 border-t border-[var(--border-subtle)] p-1.5">
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                onManageWorktrees()
              }}
              className="focus-ring type-compact-medium flex h-8 w-full items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2.5 text-[var(--text-secondary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <span className="inline-flex items-center gap-2">
                <SlidersHorizontal className="h-3.5 w-3.5" strokeWidth={1.65} />
                <span>{t('worktree.manageAll')}</span>
              </span>
              {worktreesShortcut && (
                <span className="type-meta-mono text-[var(--text-quaternary)]">{worktreesShortcut}</span>
              )}
            </button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )

  return (
    <div className="no-drag relative min-w-0 shrink">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          if (open) {
            setOpen(false)
            return
          }
          setOpen(true)
          onOpenPopover?.()
        }}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={t('worktree.switcherAria')}
        className={cn(
          'focus-ring type-badge inline-flex h-7 max-w-[96px] items-center gap-1.5 rounded-[var(--radius-pill)] border px-2.5 sm:max-w-[150px] xl:max-w-[200px]',
          'transition-[color,background-color,border-color] duration-150 cursor-pointer',
          open
            ? 'border-[var(--border-hover)] bg-[var(--surface)] text-[var(--text-primary)]'
            : !activeWorktree.isMain
              ? 'border-[var(--border-hover)] bg-[var(--surface)] text-[var(--text-primary)] hover:bg-[var(--surface-hover)]'
              : 'border-[var(--border)] bg-[var(--surface-raised)] text-[var(--text-secondary)] hover:border-[var(--border-hover)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
        )}
      >
        <FolderTree aria-hidden="true" className="h-3 w-3 shrink-0" strokeWidth={1.75} />
        <span className="truncate font-mono">{triggerLabel}</span>
        <ChevronDown
          aria-hidden="true"
          className={cn(
            'h-3 w-3 shrink-0 opacity-75 transition-[transform] duration-150',
            open && 'rotate-180',
          )}
          strokeWidth={1.75}
        />
      </button>

      {typeof document !== 'undefined' ? createPortal(popoverTree, document.body) : popoverTree}
    </div>
  )
}
