import { forwardRef, type MouseEvent, type ReactNode } from 'react'
import { motion, useReducedMotion, type HTMLMotionProps } from 'framer-motion'
import { Loader2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import { motionTransitions } from '@/lib/motion'

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'destructive'
export type ButtonSize = 'sm' | 'md' | 'icon-sm' | 'icon'

export interface ButtonProps extends Omit<HTMLMotionProps<'button'>, 'children'> {
  variant?: ButtonVariant
  size?: ButtonSize
  isLoading?: boolean
  loadingText?: string
  leftIcon?: ReactNode
  fullWidth?: boolean
  children?: ReactNode
}

const variantClasses: Record<ButtonVariant, string> = {
  primary:
    'border border-transparent bg-[var(--accent)] text-[var(--on-accent)] hover:opacity-90',
  secondary:
    'border border-[var(--border)] bg-[var(--surface)] text-[var(--text-primary)] hover:bg-[var(--surface-hover)] hover:border-[var(--border-hover)]',
  ghost:
    'border border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
  destructive:
    'border border-[var(--danger-border)] bg-[var(--surface)] text-[var(--danger)] hover:bg-[var(--danger-soft)]',
}

const sizeClasses: Record<ButtonSize, string> = {
  sm: 'h-8 px-3 type-compact-medium rounded-[var(--radius-sm)] gap-1.5',
  md: 'h-9 px-4 type-body-medium rounded-[var(--radius-control)] gap-2',
  'icon-sm': 'h-8 w-8 p-0 rounded-[var(--radius-sm)] justify-center shrink-0',
  icon: 'h-9 w-9 p-0 rounded-[var(--radius-control)] justify-center shrink-0',
}

/**
 * Mono 2.0 桌面端按钮（MW-I1 / MW-I2）：
 * - 完整六态：default / hover / active(scale 0.97) / focus-visible / disabled / loading
 * - loading 防闪灰：保持活跃底色与边框不切 opacity-40，附 aria-busy="true"
 * - destructive 默认描边态，悬停才浮现 danger-soft
 */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  (
    {
      variant = 'primary',
      size = 'md',
      isLoading = false,
      loadingText,
      leftIcon,
      fullWidth = false,
      disabled = false,
      className,
      children,
      type = 'button',
      onClick,
      ...props
    },
    ref,
  ) => {
    const reducedMotion = useReducedMotion()
    const isIconOnly = size === 'icon' || size === 'icon-sm'
    const isInteractive = !disabled && !isLoading

    const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
      if (!isInteractive) {
        event.preventDefault()
        return
      }
      onClick?.(event)
    }

    return (
      <motion.button
        ref={ref}
        type={type}
        disabled={disabled}
        aria-busy={isLoading || undefined}
        aria-disabled={isLoading || disabled || undefined}
        whileTap={isInteractive && !reducedMotion ? { scale: 0.97 } : undefined}
        transition={reducedMotion ? motionTransitions.reduced : motionTransitions.springSnappy}
        onClick={handleClick}
        className={cn(
          'relative inline-flex items-center justify-center whitespace-nowrap select-none focus-ring',
          'transition-[color,background-color,border-color,opacity] duration-150',
          variantClasses[variant],
          sizeClasses[size],
          fullWidth && 'w-full',
          isInteractive && 'cursor-pointer',
          isLoading && 'cursor-wait pointer-events-none',
          disabled && !isLoading && 'opacity-40 cursor-not-allowed pointer-events-none',
          className,
        )}
        {...props}
      >
        {isLoading ? (
          <Loader2
            aria-hidden="true"
            strokeWidth={1.65}
            className={cn(
              'shrink-0 animate-spin motion-reduce:animate-none',
              size === 'sm' || size === 'icon-sm' ? 'h-3.5 w-3.5' : 'h-4 w-4',
            )}
          />
        ) : (
          leftIcon && <span className="shrink-0 inline-flex items-center">{leftIcon}</span>
        )}

        {isLoading && loadingText ? (
          <span>{loadingText}</span>
        ) : (
          !(isLoading && isIconOnly) &&
          children !== undefined &&
          children !== null && (
            <span className="inline-flex items-center gap-1.5">{children}</span>
          )
        )}
      </motion.button>
    )
  },
)

Button.displayName = 'Button'
