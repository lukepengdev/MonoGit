import type { HTMLAttributes, ReactNode } from 'react'
import { cn } from '@/lib/utils'

export type CapsuleBadgeVariant =
  | 'solid'
  | 'outlined'
  | 'subtle'
  | 'muted'
  | 'dashed'
  | 'success'
  | 'warning'
  | 'info'
  | 'danger'

const variantClasses: Record<CapsuleBadgeVariant, string> = {
  solid: 'border border-transparent bg-[var(--accent)] text-[var(--on-accent)]',
  outlined: 'border border-[var(--border-hover)] bg-transparent text-[var(--text-primary)]',
  subtle: 'border border-[var(--border)] bg-[var(--surface-raised)] text-[var(--text-secondary)]',
  muted: 'border border-transparent bg-[var(--surface-raised)] text-[var(--text-tertiary)]',
  dashed:
    'border border-dashed border-[var(--border-hover)] bg-transparent text-[var(--text-secondary)]',
  success:
    'border border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]',
  warning:
    'border border-[var(--warning-border)] bg-[var(--warning-soft)] text-[var(--warning)]',
  info: 'border border-[var(--info-border)] bg-[var(--info-soft)] text-[var(--info)]',
  danger: 'border border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]',
}

const dotClasses: Record<CapsuleBadgeVariant, string> = {
  solid: 'bg-[var(--on-accent)]',
  outlined: 'bg-[var(--text-primary)]',
  subtle: 'bg-[var(--text-secondary)]',
  muted: 'bg-[var(--text-tertiary)]',
  dashed: 'bg-[var(--text-tertiary)]',
  success: 'bg-[var(--success)]',
  warning: 'bg-[var(--warning)]',
  info: 'bg-[var(--info)]',
  danger: 'bg-[var(--danger)]',
}

export interface CapsuleBadgeProps extends HTMLAttributes<HTMLSpanElement> {
  variant?: CapsuleBadgeVariant
  dot?: boolean
  mono?: boolean
  strikethrough?: boolean
  children: ReactNode
}

/**
 * Mono 2.0 胶囊徽标（主指南第 6.1 节 + MW-C1 / MW-T1）：
 * 高度 20px、水平内边距 8px、胶囊圆角、11px/500，严格走语义令牌。
 */
export function CapsuleBadge({
  variant = 'subtle',
  dot = false,
  mono = false,
  strikethrough = false,
  className,
  children,
  ...props
}: CapsuleBadgeProps) {
  return (
    <span
      className={cn(
        'type-badge inline-flex h-5 items-center gap-1.5 whitespace-nowrap rounded-[var(--radius-pill)] px-2',
        mono && 'font-mono tabular-nums',
        strikethrough && 'line-through',
        variantClasses[variant],
        className,
      )}
      {...props}
    >
      {dot && (
        <span
          aria-hidden="true"
          className={cn('h-[5px] w-[5px] shrink-0 rounded-[var(--radius-pill)]', dotClasses[variant])}
        />
      )}
      <span>{children}</span>
    </span>
  )
}
