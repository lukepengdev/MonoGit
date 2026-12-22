import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

export interface KbdProps {
  children: ReactNode
  className?: string
}

/** 快捷键徽标（第 6 节：6px 圆角 + surface-raised + 1px border + 11px 等宽） */
export function Kbd({ children, className }: KbdProps) {
  return (
    <kbd
      className={cn(
        'type-badge inline-flex min-w-[20px] items-center justify-center rounded-[var(--radius-xs)] border border-[var(--border)] bg-[var(--surface-raised)] px-1.5 py-0.5 font-mono text-[var(--text-tertiary)] select-none',
        className,
      )}
    >
      {children}
    </kbd>
  )
}
