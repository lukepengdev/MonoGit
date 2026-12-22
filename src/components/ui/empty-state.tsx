import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { Eyebrow } from './panel'

export interface EmptyStateProps {
  eyebrow?: string
  title: string
  description?: string
  action?: ReactNode
  className?: string
}

/**
 * Mono 2.0 虚线无插画空状态（MW-C5 / 第 5 节）：
 * 全宽 1px dashed border-hover + 20px 圆角，严禁插画装饰。
 */
export function EmptyState({
  eyebrow,
  title,
  description,
  action,
  className,
}: EmptyStateProps) {
  return (
    <div
      className={cn(
        'flex w-full flex-col items-center justify-center rounded-[var(--radius-card)] border border-dashed border-[var(--border-hover)] bg-[var(--surface)] px-6 py-12 text-center',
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
      {action && <div className="mt-5 flex items-center justify-center gap-2">{action}</div>}
    </div>
  )
}
