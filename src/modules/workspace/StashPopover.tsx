import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import { Archive, ArrowDownToLine, Play, Trash2 } from 'lucide-react'
import { Button, CapsuleBadge, Switch, Tooltip } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import type { StashEntry } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { formatRelativeTime } from './commit-graph'

export interface StashPopoverProps {
  stashes: readonly StashEntry[]
  hasLocalChanges: boolean
  loading: boolean
  mutating: boolean
  onOpenPopover?: () => void
  onStashPush: (message: string, includeUntracked: boolean) => Promise<boolean>
  onStashApply: (reference: string) => Promise<boolean>
  onStashPop: (reference: string) => Promise<boolean>
  onRequestDropStash: (entry: StashEntry) => void
}

/**
 * 工作区轻量 Stash 管理浮层：
 * 入口位于中栏标题栏右侧，支持保存当前更改（含可选未跟踪文件）、Apply、Pop 与确认后 Drop。
 */
export function StashPopover({
  stashes,
  hasLocalChanges,
  loading,
  mutating,
  onOpenPopover,
  onStashPush,
  onStashApply,
  onStashPop,
  onRequestDropStash,
}: StashPopoverProps) {
  const { locale, t, term } = useI18n()
  const reducedMotion = useReducedMotion()
  const [open, setOpen] = useState(false)
  const [message, setMessage] = useState('')
  const [includeUntracked, setIncludeUntracked] = useState(true)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const panelId = useId()
  const switchLabelId = useId()

  useEffect(() => {
    if (!open) return
    const timer = window.setTimeout(() => {
      if (hasLocalChanges) {
        inputRef.current?.focus()
      }
    }, 10)
    const handleOutside = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false)
      }
    }
    const handleKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setOpen(false)
        triggerRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', handleOutside)
    document.addEventListener('keydown', handleKey)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('mousedown', handleOutside)
      document.removeEventListener('keydown', handleKey)
    }
  }, [open, hasLocalChanges])

  const handleToggle = () => {
    if (open) {
      setOpen(false)
      return
    }
    setOpen(true)
    onOpenPopover?.()
  }

  const handlePush = async () => {
    if (!hasLocalChanges || mutating) return
    const ok = await onStashPush(message, includeUntracked)
    if (ok) {
      setMessage('')
    }
  }

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      void handlePush()
    }
  }

  const stashTerm = term('stash')

  return (
    <div ref={rootRef} className="relative">
      <Tooltip content={t('stash.triggerTooltip', { term: stashTerm })} side="bottom">
        <Button
          ref={triggerRef}
          variant="ghost"
          size={stashes.length > 0 ? 'sm' : 'icon-sm'}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          aria-label={t('stash.triggerTooltip', { term: stashTerm })}
          onClick={handleToggle}
          className={cn(stashes.length > 0 && 'h-7 px-2 gap-1')}
        >
          <Archive className="h-3.5 w-3.5" strokeWidth={1.65} />
          {stashes.length > 0 && (
            <span className="type-meta-mono text-[var(--text-secondary)]">
              {stashes.length}
            </span>
          )}
        </Button>
      </Tooltip>

      <AnimatePresence>
        {open && (
          <motion.div
            id={panelId}
            role="dialog"
            aria-label={t('stash.title')}
            initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.98 }}
            animate={reducedMotion ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
            exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.98 }}
            transition={
              reducedMotion ? motionTransitions.reduced : motionTransitions.springSnappy
            }
            className="absolute right-0 top-full z-50 mt-2 w-[340px] overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-elevated)]"
          >
            {/* 头部 + 保存工作区区 */}
            <div className="space-y-2.5 border-b border-[var(--border-subtle)] p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="type-compact-medium text-[var(--text-primary)]">
                  {t('stash.title')}
                </span>
                <CapsuleBadge variant="subtle" mono>
                  {stashes.length}
                </CapsuleBadge>
              </div>

              <div className="space-y-2">
                <input
                  ref={inputRef}
                  type="text"
                  value={message}
                  disabled={!hasLocalChanges || mutating}
                  onChange={(event) => setMessage(event.target.value)}
                  onKeyDown={handleInputKeyDown}
                  placeholder={t('stash.messagePlaceholder')}
                  className="type-compact h-8 w-full rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-raised)] px-2.5 text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)] focus:border-[var(--border-hover)] disabled:opacity-50 outline-none"
                />

                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Switch
                      checked={includeUntracked}
                      disabled={mutating}
                      onCheckedChange={setIncludeUntracked}
                      aria-labelledby={switchLabelId}
                    />
                    <span
                      id={switchLabelId}
                      className="type-meta text-[var(--text-secondary)]"
                    >
                      {t('stash.includeUntracked')}
                    </span>
                  </div>

                  <Button
                    variant="primary"
                    size="sm"
                    disabled={!hasLocalChanges || mutating}
                    isLoading={mutating}
                    onClick={() => void handlePush()}
                  >
                    {t('stash.saveAction', { term: stashTerm })}
                  </Button>
                </div>
              </div>
            </div>

            {/* Stash 列表 */}
            <div className="max-h-[248px] overflow-y-auto overscroll-contain p-1.5">
              {loading && stashes.length === 0 ? (
                <div className="py-6 text-center">
                  <span className="type-compact text-[var(--text-tertiary)]">
                    {t('workspace.changes.loading')}
                  </span>
                </div>
              ) : stashes.length === 0 ? (
                <div className="py-6 text-center">
                  <span className="type-compact text-[var(--text-tertiary)]">
                    {t('stash.empty')}
                  </span>
                </div>
              ) : (
                <ul className="space-y-1" role="list">
                  {stashes.map((entry) => (
                    <li
                      key={entry.reference}
                      className="group rounded-[var(--radius-sm)] border border-transparent px-2.5 py-2 transition-[background-color,border-color] duration-150 hover:border-[var(--border-subtle)] hover:bg-[var(--surface-hover)]"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="type-compact-medium truncate text-[var(--text-primary)]">
                            {entry.message}
                          </div>
                          <div className="type-meta-mono flex flex-wrap items-center gap-1.5 text-[var(--text-tertiary)]">
                            <span>{entry.reference}</span>
                            {entry.branch && (
                              <>
                                <span>·</span>
                                <span className="truncate max-w-[110px]">{entry.branch}</span>
                              </>
                            )}
                            {entry.createdAt > 0 && (
                              <>
                                <span>·</span>
                                <span>{formatRelativeTime(entry.createdAt, locale)}</span>
                              </>
                            )}
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-0.5">
                          <Tooltip content={t('stash.apply')} side="top">
                            <button
                              type="button"
                              disabled={mutating}
                              onClick={() => void onStashApply(entry.reference)}
                              aria-label={`${t('stash.apply')} ${entry.reference}`}
                              className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer"
                            >
                              <Play className="h-3 w-3" strokeWidth={1.75} />
                            </button>
                          </Tooltip>
                          <Tooltip content={t('stash.pop')} side="top">
                            <button
                              type="button"
                              disabled={mutating}
                              onClick={() => void onStashPop(entry.reference)}
                              aria-label={`${t('stash.pop')} ${entry.reference}`}
                              className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer"
                            >
                              <ArrowDownToLine className="h-3 w-3" strokeWidth={1.75} />
                            </button>
                          </Tooltip>
                          <Tooltip content={t('stash.drop')} side="top">
                            <button
                              type="button"
                              disabled={mutating}
                              onClick={() => {
                                setOpen(false)
                                onRequestDropStash(entry)
                              }}
                              aria-label={`${t('stash.drop')} ${entry.reference}`}
                              className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] disabled:opacity-40 cursor-pointer"
                            >
                              <Trash2 className="h-3 w-3" strokeWidth={1.75} />
                            </button>
                          </Tooltip>
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
