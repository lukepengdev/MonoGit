import { cn } from '@/lib/utils'

export interface BrandMarkProps {
  className?: string
}

/**
 * 极简几何 MonoGit SVG 徽标（登记于 tokens.css 例外 #3）：
 * 仅使用 var(--accent) 与 var(--on-accent) 黑白反相语义色。
 */
export function BrandMark({ className }: BrandMarkProps) {
  return (
    <svg
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={cn('h-6 w-6 shrink-0', className)}
    >
      <rect width="24" height="24" rx="6" fill="var(--accent)" />
      <line
        x1="8.5"
        y1="7"
        x2="8.5"
        y2="17"
        stroke="var(--on-accent)"
        strokeWidth="1.75"
        strokeLinecap="round"
      />
      <path
        d="M8.5 15.5C8.5 12 15.5 12.5 15.5 8.5"
        stroke="var(--on-accent)"
        strokeWidth="1.75"
        strokeLinecap="round"
      />
      <circle cx="8.5" cy="7" r="1.75" fill="var(--accent)" stroke="var(--on-accent)" strokeWidth="1.5" />
      <circle cx="8.5" cy="17" r="1.75" fill="var(--accent)" stroke="var(--on-accent)" strokeWidth="1.5" />
      <circle cx="15.5" cy="8.5" r="1.75" fill="var(--accent)" stroke="var(--on-accent)" strokeWidth="1.5" />
    </svg>
  )
}
