import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { Eyebrow } from './panel'

export type EmptyStateVariant = 'card' | 'embedded'

export interface EmptyStateProps {
  variant?: EmptyStateVariant
  eyebrow?: string
  title: string
  description?: ReactNode
  action?: ReactNode
  className?: string
}

/**
 * Mono 2.0 无插画空状态（MW-C5 / MW-T4）：
 * - card：独立虚线 20px 白卡（用于全页空态与列表空态）
 * - embedded：无框纯居中排版（用于 16px surface-raised 审阅容器内部，杜绝卡套卡与圆角倒挂）
 */
export function EmptyState({
  variant = 'card',
  eyebrow,
  title,
  description,
  action,
  className,
}: EmptyStateProps) {
  return (
    <div
      className={cn(
        'flex w-full flex-col items-center justify-center text-center',
        variant === 'card'
          ? 'rounded-[var(--radius-card)] border border-dashed border-[var(--border-hover)] bg-[var(--surface)] px-6 py-12'
          : 'px-6 py-10',
        className,
      )}
    >
      {eyebrow && <Eyebrow className="mb-2">{eyebrow}</Eyebrow>}
      <h3 className="type-panel-title text-[var(--text-primary)]">{title}</h3>
      {description && (
        <p className="type-compact mt-2 max-w-[65ch] text-[var(--text-tertiary)]">
          {description}
        </p>
      )}
      {action && <div className="mt-5 flex flex-wrap items-center justify-center gap-2">{action}</div>}
    </div>
  )
}
