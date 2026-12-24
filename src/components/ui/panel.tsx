import type { HTMLAttributes, ReactNode } from 'react'
import { cn } from '@/lib/utils'

export interface EyebrowProps extends HTMLAttributes<HTMLSpanElement> {
  children: ReactNode
}

/**
 * 全大写英文眉标（不进多语言表，MW-T1 / MW-T3）。
 * 默认对读屏隐藏，需语义朗读时显式传入 aria-label。
 */
export function Eyebrow({ className, children, ...props }: EyebrowProps) {
  return (
    <span
      aria-hidden={props['aria-label'] ? undefined : true}
      className={cn('type-eyebrow inline-block text-[var(--text-tertiary)] select-none', className)}
      {...props}
    >
      {children}
    </span>
  )
}

export interface CardDividerProps {
  axis?: 'horizontal' | 'vertical'
  inset?: boolean
  className?: string
}

/** 1px border-subtle 卡片分割线（禁用系统 Divider） */
export function CardDivider({
  axis = 'horizontal',
  inset = false,
  className,
}: CardDividerProps) {
  if (axis === 'vertical') {
    return (
      <div
        role="separator"
        aria-orientation="vertical"
        className={cn('w-px self-stretch bg-[var(--border-subtle)] shrink-0', className)}
      />
    )
  }

  return (
    <div
      role="separator"
      aria-orientation="horizontal"
      className={cn(
        'h-px bg-[var(--border-subtle)] shrink-0',
        inset ? 'mx-5' : 'w-full',
        className,
      )}
    />
  )
}

export interface PanelProps extends HTMLAttributes<HTMLElement> {
  eyebrow?: string
  title?: string
  description?: string
  action?: ReactNode
  children: ReactNode
}

/**
 * 桌面标准卡片容器（MW-C2 / MW-C4）：
 * surface 底色 + 1px border + 20px 圆角，零阴影、零渐变、禁卡套卡。
 */
export function Panel({
  eyebrow,
  title,
  description,
  action,
  className,
  children,
  ...props
}: PanelProps) {
  const hasHeader = Boolean(eyebrow || title || description || action)

  return (
    <section
      className={cn(
        'rounded-[var(--radius-card)] border border-[var(--border)] bg-[var(--surface)] p-5 sm:p-6',
        className,
      )}
      {...props}
    >
      {hasHeader && (
        <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            {eyebrow && <Eyebrow>{eyebrow}</Eyebrow>}
            {title && (
              <h2 className="type-panel-title text-[var(--text-primary)]">{title}</h2>
            )}
            {description && (
              <p className="type-compact max-w-[65ch] text-[var(--text-tertiary)]">
                {description}
              </p>
            )}
          </div>
          {action && <div className="shrink-0 flex items-center gap-2">{action}</div>}
        </div>
      )}
      {children}
    </section>
  )
}

export interface SettingCardProps extends HTMLAttributes<HTMLElement> {
  children: ReactNode
}

/**
 * 逐行配置 / 详情卡片容器（MW-C4 / 第 3.2 节）：
 * 零外加内边距 + 20px 圆角 + 1px border，内部行由 CardDivider 分隔。
 */
export function SettingCard({ className, children, ...props }: SettingCardProps) {
  return (
    <section
      className={cn(
        'overflow-hidden rounded-[var(--radius-card)] border border-[var(--border)] bg-[var(--surface)]',
        className,
      )}
      {...props}
    >
      {children}
    </section>
  )
}

export interface SettingRowProps {
  label: ReactNode
  description?: string
  children: ReactNode
  className?: string
  interactive?: boolean
}

/**
 * SettingCard 内的标准单行（44px 基准行高、左主右次）。
 */
export function SettingRow({
  label,
  description,
  children,
  className,
  interactive = false,
}: SettingRowProps) {
  return (
    <div
      className={cn(
        'flex min-h-[48px] flex-col items-stretch gap-y-2 px-5 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-x-6',
        interactive &&
          'transition-[background-color] duration-150 hover:bg-[var(--surface-hover)]',
        className,
      )}
    >
      <div className="min-w-0 sm:flex-1">
        <div className="type-body text-[var(--text-primary)]">{label}</div>
        {description && (
          <p className="type-meta mt-0.5 max-w-[65ch] text-[var(--text-tertiary)]">
            {description}
          </p>
        )}
      </div>
      <div className="flex min-w-0 max-w-full items-center justify-start gap-2 sm:shrink-0 sm:justify-end sm:text-right">
        {children}
      </div>
    </div>
  )
}

export interface SectionHeaderProps {
  eyebrow?: string
  title?: string
  description?: string
  action?: ReactNode
  className?: string
}

/** 卡片外分区头（克制使用，不放粗大标题） */
export function SectionHeader({
  eyebrow,
  title,
  description,
  action,
  className,
}: SectionHeaderProps) {
  return (
    <div className={cn('mb-2.5 flex items-end justify-between gap-4 px-1', className)}>
      <div className="space-y-0.5">
        {eyebrow && <Eyebrow>{eyebrow}</Eyebrow>}
        {title && (
          <h2 className="type-compact-medium text-[var(--text-tertiary)]">{title}</h2>
        )}
        {description && (
          <p className="type-meta max-w-[65ch] text-[var(--text-tertiary)]">{description}</p>
        )}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  )
}
