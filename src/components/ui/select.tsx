import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import { Check, ChevronDown } from 'lucide-react'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { motionTransitions } from '@/lib/motion'
import { useFloatingPopover } from './popover'

export interface SelectOption {
  value: string
  label: string
  description?: string
}

export interface SelectProps {
  options: readonly SelectOption[]
  value: string
  placeholder?: string
  ariaLabel?: string
  disabled?: boolean
  onChange: (value: string) => void
  className?: string
  triggerClassName?: string
}

/**
 * Mono 2.0 桌面端下拉选择（MW-I3 / MW-T4 / 第 4.2 节）：
 * 触发器 36px 高 12px 圆角；浮层 12px 圆角 + p-1 + 内部选项 8px 同心圆角；
 * 完整支持 ArrowUp/Down、Home/End、Enter、Esc 关闭并回焦触发按钮。
 */
export function Select({
  options,
  value,
  placeholder,
  ariaLabel,
  disabled = false,
  onChange,
  className,
  triggerClassName,
}: SelectProps) {
  const { t } = useI18n()
  const resolvedPlaceholder = placeholder ?? t('ui.selectPlaceholder')
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLUListElement>(null)
  const listboxId = useId()
  const reducedMotion = useReducedMotion()

  const currentOption = options.find((opt) => opt.value === value)

  const handlePopoverClose = useCallback((restoreFocus: boolean) => {
    setOpen(false)
    if (restoreFocus) {
      triggerRef.current?.focus()
    }
  }, [])

  const position = useFloatingPopover({
    open,
    onClose: handlePopoverClose,
    triggerRef,
    panelRef,
    align: 'start',
    preferredSide: 'bottom',
    sideOffset: 6,
    estimatedHeight: 160,
    matchAnchorWidth: true,
  })

  useEffect(() => {
    if (!open || activeIndex < 0) return
    document
      .getElementById(`${listboxId}-option-${activeIndex}`)
      ?.scrollIntoView({ block: 'nearest' })
  }, [open, activeIndex, listboxId])

  const openMenu = () => {
    if (disabled) return
    const selectedIdx = options.findIndex((opt) => opt.value === value)
    setActiveIndex(selectedIdx >= 0 ? selectedIdx : options.length > 0 ? 0 : -1)
    setOpen(true)
  }

  const handleSelect = (opt: SelectOption, index: number) => {
    onChange(opt.value)
    setActiveIndex(index)
    setOpen(false)
    triggerRef.current?.focus()
  }

  const handleKeyDown = (event: KeyboardEvent) => {
    if (disabled) return
    if (!open) {
      if (
        event.key === 'ArrowDown' ||
        event.key === 'ArrowUp' ||
        event.key === 'Enter' ||
        event.key === ' '
      ) {
        event.preventDefault()
        openMenu()
      }
      return
    }

    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIndex((idx) =>
        options.length === 0 ? -1 : Math.min(options.length - 1, Math.max(0, idx + 1)),
      )
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex((idx) => (options.length === 0 ? -1 : Math.max(0, idx - 1)))
    } else if (event.key === 'Home') {
      event.preventDefault()
      if (options.length > 0) setActiveIndex(0)
    } else if (event.key === 'End') {
      event.preventDefault()
      if (options.length > 0) setActiveIndex(options.length - 1)
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      const target = options[activeIndex]
      if (target) handleSelect(target, activeIndex)
    } else if (event.key === 'Tab') {
      setOpen(false)
    }
  }

  const activeDescendantId =
    open && activeIndex >= 0 && activeIndex < options.length
      ? `${listboxId}-option-${activeIndex}`
      : undefined

  const slideOffset = position?.side === 'top' ? 4 : -4

  const listboxTree = (
    <AnimatePresence>
      {open && (
        <motion.ul
          ref={panelRef}
          id={listboxId}
          role="listbox"
          initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: slideOffset, scale: 0.98 }}
          animate={reducedMotion ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
          exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: slideOffset, scale: 0.98 }}
          transition={
            reducedMotion ? motionTransitions.reduced : motionTransitions.springSnappy
          }
          style={{
            top: position?.top ?? 0,
            left: position?.left ?? 0,
            width: position?.width,
            maxWidth: position?.maxWidth,
            maxHeight: position ? Math.min(240, position.maxHeight) : 240,
            transformOrigin: position?.transformOrigin ?? '50% 0%',
            visibility: position ? 'visible' : 'hidden',
          }}
          className="fixed z-[65] overflow-auto rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] p-1 shadow-[var(--shadow-elevated)] outline-none"
        >
          {options.map((opt, index) => {
            const selected = opt.value === value
            return (
              <li
                key={opt.value}
                id={`${listboxId}-option-${index}`}
                role="option"
                aria-selected={selected}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => handleSelect(opt, index)}
                className={cn(
                  'flex cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2.5 py-2 transition-[background-color,color] duration-150',
                  selected ? 'text-[var(--text-primary)]' : 'text-[var(--text-secondary)]',
                  activeIndex === index && 'bg-[var(--surface-hover)] text-[var(--text-primary)]',
                )}
              >
                <span className="min-w-0 flex flex-col">
                  <span className="type-compact truncate">{opt.label}</span>
                  {opt.description && (
                    <span className="type-meta truncate text-[var(--text-tertiary)]">
                      {opt.description}
                    </span>
                  )}
                </span>
                {selected && (
                  <Check
                    aria-hidden="true"
                    className="h-3.5 w-3.5 shrink-0 text-[var(--text-primary)]"
                    strokeWidth={1.75}
                  />
                )}
              </li>
            )
          })}
        </motion.ul>
      )}
    </AnimatePresence>
  )

  return (
    <div onKeyDown={handleKeyDown} className={cn('relative w-full', className)}>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={activeDescendantId}
        onClick={() => (open ? setOpen(false) : openMenu())}
        className={cn(
          'type-body focus-ring relative flex h-9 w-full items-center justify-between gap-2 rounded-[var(--radius-control)] border bg-[var(--surface-raised)] px-3 text-left',
          'transition-[border-color,color] duration-150',
          open
            ? 'border-[var(--border-hover)]'
            : 'border-[var(--border)] hover:border-[var(--border-hover)]',
          currentOption ? 'text-[var(--text-primary)]' : 'text-[var(--text-quaternary)]',
          disabled ? 'cursor-not-allowed opacity-40' : 'cursor-pointer',
          triggerClassName,
        )}
      >
        <span className="truncate">{currentOption?.label ?? resolvedPlaceholder}</span>
        <motion.span
          aria-hidden="true"
          animate={{ rotate: open ? 180 : 0 }}
          transition={reducedMotion ? motionTransitions.reduced : motionTransitions.springSnappy}
          className="inline-flex shrink-0 text-[var(--text-tertiary)]"
        >
          <ChevronDown className="h-4 w-4" strokeWidth={1.65} />
        </motion.span>
      </button>

      {typeof document !== 'undefined' ? createPortal(listboxTree, document.body) : listboxTree}
    </div>
  )
}
