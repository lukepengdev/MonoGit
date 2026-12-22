import { forwardRef, type TextareaHTMLAttributes } from 'react'
import { cn } from '@/lib/utils'

export type TextareaProps = TextareaHTMLAttributes<HTMLTextAreaElement>

/** Mono 2.0 多行文本域（surface-raised + 1px border + 12px 圆角） */
export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(
  ({ className, ...props }, ref) => (
    <textarea
      ref={ref}
      className={cn(
        'type-body flex min-h-[76px] w-full rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 py-2',
        'text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)]',
        'transition-[border-color,background-color] duration-150 hover:border-[var(--border-hover)]',
        'focus-ring resize-y disabled:cursor-not-allowed disabled:opacity-40',
        className,
      )}
      {...props}
    />
  ),
)

Textarea.displayName = 'Textarea'
