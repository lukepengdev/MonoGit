import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import { Check, Info, SlidersHorizontal, WrapText } from 'lucide-react'
import { Button, CapsuleBadge, Tooltip, useFloatingPopover } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import type { FileDiff } from '@/lib/tauri'
import { cn } from '@/lib/utils'

/** 展示文件权限变化（chmod）与行尾变化（LF <-> CRLF）元信息胶囊 */
export function DiffFileMetaBadges({ diff }: { diff: FileDiff | null | undefined }) {
  const { t } = useI18n()
  if (!diff) return null
  const hasMode = Boolean(diff.oldMode && diff.newMode && diff.oldMode !== diff.newMode)
  const hasEol = Boolean(diff.eolChange)
  if (!hasMode && !hasEol) return null

  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      {hasMode && diff.oldMode && diff.newMode && (
        <CapsuleBadge variant="warning" mono>
          {t('diff.meta.modeChange', { old: diff.oldMode, new: diff.newMode })}
        </CapsuleBadge>
      )}
      {diff.eolChange === 'lf-to-crlf' && (
        <CapsuleBadge variant="subtle" mono>
          {t('diff.meta.eolLfToCrlf')}
        </CapsuleBadge>
      )}
      {diff.eolChange === 'crlf-to-lf' && (
        <CapsuleBadge variant="subtle" mono>
          {t('diff.meta.eolCrlfToLf')}
        </CapsuleBadge>
      )}
    </span>
  )
}

/** 工作区启用 `-w` 忽略空白时展示 28px 安全提示条，提醒局部行/块暂存已暂停 */
export function IgnoreWhitespaceLockBanner({
  onDisable,
}: {
  onDisable?: () => void
}) {
  const { t } = useI18n()
  return (
    <div
      role="status"
      className="flex h-7 shrink-0 items-center justify-between gap-2 border-b border-[var(--warning-border)] bg-[var(--warning-soft)] px-3"
    >
      <span className="flex min-w-0 items-center gap-1.5 text-[var(--warning)]">
        <Info aria-hidden="true" className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
        <span className="type-meta truncate text-[var(--text-primary)]">
          {t('diff.ignoreWhitespaceLockBanner')}
        </span>
      </span>
      {onDisable && (
        <button
          type="button"
          onClick={onDisable}
          className="type-meta focus-ring shrink-0 cursor-pointer rounded-[var(--radius-xs)] px-1.5 py-0.5 font-medium text-[var(--text-secondary)] underline underline-offset-2 transition-[color,background-color] duration-150 hover:bg-[var(--surface)] hover:text-[var(--text-primary)]"
        >
          {t('diff.ignoreWhitespaceDisable')}
        </button>
      )}
    </div>
  )
}

/**
 * Diff 视图工具栏「显示选项」Popover：
 * 用于三栏 DiffViewerPane 紧凑文件头，收纳 `-w` 忽略空白与软换行，避免按钮拥挤。
 */
export function DiffDisplayOptionsPopover({
  ignoreWhitespace,
  wordWrap,
  onIgnoreWhitespaceChange,
  onWordWrapChange,
  buttonClassName,
}: {
  ignoreWhitespace: boolean
  wordWrap: boolean
  onIgnoreWhitespaceChange: (next: boolean) => void
  onWordWrapChange: (next: boolean) => void
  buttonClassName?: string
}) {
  const { t } = useI18n()
  const reducedMotion = useReducedMotion()
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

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
    align: 'end',
    preferredSide: 'bottom',
    sideOffset: 6,
    preferredWidth: 276,
    estimatedHeight: 132,
  })

  useEffect(() => {
    if (!open) return
    const timer = window.setTimeout(() => {
      const first = panelRef.current?.querySelector<HTMLButtonElement>('[role="menuitemcheckbox"]')
      first?.focus()
    }, 0)

    const onKeyDown = (event: KeyboardEvent) => {
      const panel = panelRef.current
      if (!panel) return
      const items = Array.from(
        panel.querySelectorAll<HTMLButtonElement>('[role="menuitemcheckbox"]'),
      )
      if (items.length === 0) return
      const idx = items.indexOf(document.activeElement as HTMLButtonElement)
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        items[(idx + 1) % items.length]?.focus()
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        items[(idx - 1 + items.length) % items.length]?.focus()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const activeCount = (ignoreWhitespace ? 1 : 0) + (wordWrap ? 1 : 0)

  return (
    <>
      <Tooltip content={t('diff.displayOptions.trigger')} side="bottom">
        <Button
          ref={triggerRef}
          variant={activeCount > 0 ? 'secondary' : 'ghost'}
          size="icon-sm"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={t('diff.displayOptions.ariaLabel')}
          onClick={() => setOpen((prev) => !prev)}
          className={cn('relative', buttonClassName)}
        >
          <SlidersHorizontal className="h-3.5 w-3.5" strokeWidth={1.65} />
          {activeCount > 0 && (
            <span
              aria-hidden="true"
              className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-[var(--accent)]"
            />
          )}
        </Button>
      </Tooltip>

      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {open && position && (
              <motion.div
                ref={panelRef}
                role="menu"
                aria-label={t('diff.displayOptions.ariaLabel')}
                initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
                animate={reducedMotion ? { opacity: 1 } : { opacity: 1, scale: 1 }}
                exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
                transition={
                  reducedMotion
                    ? motionTransitions.reduced
                    : motionTransitions.springSnappy
                }
                style={{
                  position: 'fixed',
                  top: `${position.top}px`,
                  left: `${position.left}px`,
                  width: `${position.width}px`,
                  maxWidth: `${position.maxWidth}px`,
                  maxHeight: `${position.maxHeight}px`,
                  transformOrigin: position.transformOrigin,
                }}
                className="z-[75] overflow-y-auto overscroll-contain rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] p-1.5 shadow-[var(--shadow-elevated)] outline-none select-none"
              >
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={ignoreWhitespace}
                  onClick={() => onIgnoreWhitespaceChange(!ignoreWhitespace)}
                  className={cn(
                    'focus-ring flex w-full cursor-pointer items-start gap-2.5 rounded-[var(--radius-sm)] px-2.5 py-2 text-left transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)]',
                    ignoreWhitespace && 'bg-[var(--selected)]',
                  )}
                >
                  <span
                    className={cn(
                      'mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[var(--radius-2xs)] border transition-[background-color,border-color] duration-150',
                      ignoreWhitespace
                        ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]'
                        : 'border-[var(--border-hover)] bg-[var(--surface)] text-transparent',
                    )}
                  >
                    <Check aria-hidden="true" className="h-3 w-3" strokeWidth={2.5} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="type-compact block font-medium text-[var(--text-primary)]">
                      {t('diff.displayOptions.ignoreWhitespace')}
                    </span>
                    <span className="type-meta mt-0.5 block text-[var(--text-tertiary)]">
                      {t('diff.displayOptions.ignoreWhitespaceDesc')}
                    </span>
                  </span>
                </button>

                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={wordWrap}
                  onClick={() => onWordWrapChange(!wordWrap)}
                  className={cn(
                    'focus-ring mt-0.5 flex w-full cursor-pointer items-start gap-2.5 rounded-[var(--radius-sm)] px-2.5 py-2 text-left transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)]',
                    wordWrap && 'bg-[var(--selected)]',
                  )}
                >
                  <span
                    className={cn(
                      'mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[var(--radius-2xs)] border transition-[background-color,border-color] duration-150',
                      wordWrap
                        ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]'
                        : 'border-[var(--border-hover)] bg-[var(--surface)] text-transparent',
                    )}
                  >
                    <Check aria-hidden="true" className="h-3 w-3" strokeWidth={2.5} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="type-compact flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                      <WrapText
                        aria-hidden="true"
                        className="h-3.5 w-3.5 text-[var(--text-tertiary)]"
                        strokeWidth={1.65}
                      />
                      <span>{t('diff.displayOptions.wordWrap')}</span>
                    </span>
                    <span className="type-meta mt-0.5 block text-[var(--text-tertiary)]">
                      {t('diff.displayOptions.wordWrapDesc')}
                    </span>
                  </span>
                </button>
              </motion.div>
            )}
          </AnimatePresence>,
          document.body,
        )}
    </>
  )
}
