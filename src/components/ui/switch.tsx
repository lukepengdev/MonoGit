import { forwardRef, type ButtonHTMLAttributes } from 'react'
import { motion, useReducedMotion } from 'framer-motion'
import { cn } from '@/lib/utils'
import { motionTransitions } from '@/lib/motion'

export interface SwitchProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onChange' | 'role'> {
  checked: boolean
  onCheckedChange: (checked: boolean) => void
}

/**
 * Mono 2.0 自绘开关（MWP3 / MW-I1 / 主指南第 4.4 节）：
 * 保留原生 role="switch" 与 aria-checked 语义，开启采用 accent/onAccent，关闭采用 surface-raised/surface。
 */
export const Switch = forwardRef<HTMLButtonElement, SwitchProps>(
  ({ checked, onCheckedChange, disabled = false, className, onClick, ...props }, ref) => {
    const reducedMotion = useReducedMotion()

    return (
      <button
        ref={ref}
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        onClick={(event) => {
          onClick?.(event)
          if (!event.defaultPrevented && !disabled) {
            onCheckedChange(!checked)
          }
        }}
        className={cn(
          'focus-ring relative inline-flex h-6 w-11 shrink-0 items-center rounded-[var(--radius-pill)] border p-[2px]',
          'transition-[background-color,border-color] duration-150',
          checked
            ? 'border-transparent bg-[var(--accent)]'
            : 'border-[var(--border)] bg-[var(--surface-raised)] hover:border-[var(--border-hover)]',
          disabled ? 'cursor-not-allowed opacity-40 pointer-events-none' : 'cursor-pointer',
          className,
        )}
        {...props}
      >
        <motion.span
          aria-hidden="true"
          animate={{ x: checked ? 20 : 0 }}
          transition={reducedMotion ? motionTransitions.reduced : motionTransitions.springSnappy}
          className={cn(
            'block h-[18px] w-[18px] rounded-[var(--radius-pill)] transition-[background-color,border-color] duration-150',
            checked
              ? 'border border-transparent bg-[var(--on-accent)]'
              : 'border border-[var(--border-hover)] bg-[var(--surface)]',
          )}
        />
      </button>
    )
  },
)

Switch.displayName = 'Switch'
