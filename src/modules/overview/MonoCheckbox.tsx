import type { MouseEvent, ReactNode } from 'react'
import { Check, Minus } from 'lucide-react'
import { cn } from '@/lib/utils'

export interface MonoCheckboxProps {
  checked: boolean
  indeterminate?: boolean
  disabled?: boolean
  /** 仅控制复选框方框的置灰样式（外层整行按钮临时禁点时可保持可选项原色） */
  indicatorDisabled?: boolean
  onToggle?: (event: MouseEvent<HTMLButtonElement>) => void
  ariaLabel?: string
  title?: string
  className?: string
  children?: ReactNode
}

/**
 * Mono 2.0 共享复选框：支持选中/半选/禁用状态与无障碍 `role="checkbox"`。
 * 当外层已作为整行 `role="checkbox"` 按钮时可省略 `onToggle`，仅渲染纯装饰方框。
 */
export function MonoCheckbox({
  checked,
  indeterminate = false,
  disabled = false,
  indicatorDisabled,
  onToggle,
  ariaLabel,
  title,
  className,
  children,
}: MonoCheckboxProps) {
  const isActive = checked || indeterminate
  const isBoxDisabled = indicatorDisabled ?? disabled

  const indicator = (
    <span
      aria-hidden="true"
      className={cn(
        'inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[var(--radius-xs)] border transition-[background-color,border-color,color,opacity] duration-150',
        isBoxDisabled
          ? 'border-[var(--border)] bg-[var(--surface-raised)] text-[var(--text-quaternary)] opacity-60'
          : isActive
            ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]'
            : 'border-[var(--border-hover)] bg-[var(--surface)] text-transparent',
        !onToggle && className,
      )}
    >
      {indeterminate ? (
        <Minus className="h-3 w-3" strokeWidth={2.25} />
      ) : checked ? (
        <Check className="h-3 w-3" strokeWidth={2.25} />
      ) : null}
    </span>
  )

  if (!onToggle) {
    return indicator
  }

  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={indeterminate ? 'mixed' : checked}
      aria-label={ariaLabel}
      title={title}
      disabled={disabled}
      onClick={onToggle}
      className={cn(
        'focus-ring inline-flex cursor-pointer items-center rounded-[var(--radius-xs)] disabled:cursor-not-allowed',
        !children && 'justify-center',
        className,
      )}
    >
      {indicator}
      {children}
    </button>
  )
}
