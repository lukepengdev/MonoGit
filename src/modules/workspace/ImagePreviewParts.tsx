import type { ReactNode } from 'react'
import { Tooltip } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import type { ImageSource } from './image-helpers'
import {
  CANVAS_BACKGROUNDS,
  canvasBackgroundClass,
  useImageThumbnail,
  type CanvasBackground,
} from './image-preview'

export interface SegmentedOption<T extends string> {
  value: T
  label: ReactNode
  tooltip?: string
  count?: number
}

/** 胶囊分段开关（与 Diff 视图 Unified / Split 开关同款样式） */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  iconOnly = false,
  size = 'md',
}: {
  options: readonly SegmentedOption<T>[]
  value: T
  onChange: (next: T) => void
  ariaLabel: string
  iconOnly?: boolean
  size?: 'sm' | 'md'
}) {
  const isSm = size === 'sm'
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={cn(
        'inline-flex shrink-0 items-center gap-0.5 rounded-[var(--radius-pill)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-0.5',
        isSm ? 'h-7' : 'h-8',
      )}
    >
      {options.map((option) => {
        const active = option.value === value
        const button = (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            aria-label={option.tooltip}
            onClick={() => onChange(option.value)}
            className={cn(
              'type-meta focus-ring inline-flex items-center justify-center gap-1 whitespace-nowrap rounded-[var(--radius-pill)] cursor-pointer',
              'transition-[color,background-color,border-color] duration-150',
              isSm ? 'h-5' : 'h-6',
              iconOnly ? (isSm ? 'w-6' : 'w-7') : isSm ? 'px-2' : 'px-2.5',
              active
                ? 'border border-[var(--border-hover)] bg-[var(--surface)] font-medium text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                : 'border border-transparent text-[var(--text-tertiary)] hover:text-[var(--text-primary)]',
            )}
          >
            {option.label}
            {option.count !== undefined && (
              <span
                className={cn(
                  'type-meta-mono tabular-nums',
                  active ? 'text-[var(--text-tertiary)]' : 'text-[var(--text-quaternary)]',
                )}
              >
                {option.count}
              </span>
            )}
          </button>
        )
        return option.tooltip ? (
          <Tooltip key={option.value} content={option.tooltip} side="top">
            {button}
          </Tooltip>
        ) : (
          button
        )
      })}
    </div>
  )
}

/** 画布背景切换：透明棋盘 / 浅色 / 深色 */
export function CanvasBackgroundSwitch({
  value,
  onChange,
  size = 'md',
}: {
  value: CanvasBackground
  onChange: (next: CanvasBackground) => void
  size?: 'sm' | 'md'
}) {
  const { t } = useI18n()
  const tooltips: Record<CanvasBackground, string> = {
    checker: t('workspace.image.bgChecker'),
    light: t('workspace.image.bgLight'),
    dark: t('workspace.image.bgDark'),
  }
  return (
    <SegmentedControl
      iconOnly
      size={size}
      ariaLabel={t('workspace.image.bgAria')}
      value={value}
      onChange={onChange}
      options={CANVAS_BACKGROUNDS.map((bg) => ({
        value: bg,
        tooltip: tooltips[bg],
        label: (
          <span
            aria-hidden="true"
            className={cn(
              'block h-3 w-3 rounded-full border border-[var(--border-hover)]',
              canvasBackgroundClass(bg),
              bg === 'checker' && 'mono-checker-sm',
            )}
          />
        ),
      }))}
    />
  )
}

/** 列表行 16px 图片微缩略图 */
export function ImageMicroThumbnail({
  repoPath,
  source,
  background,
  dimmed = false,
}: {
  repoPath: string
  source: ImageSource | null
  background: CanvasBackground
  dimmed?: boolean
}) {
  const state = useImageThumbnail(repoPath, source)
  return (
    <span
      aria-hidden="true"
      className={cn(
        'flex h-4 w-4 shrink-0 items-center justify-center overflow-hidden rounded-[var(--radius-2xs)] border border-[var(--border-subtle)]',
        canvasBackgroundClass(background),
        background === 'checker' && 'mono-checker-sm',
        dimmed && 'opacity-50',
      )}
    >
      {state.status === 'ready' && (
        <img
          src={state.value.url}
          alt=""
          draggable={false}
          className="h-full w-full object-contain"
        />
      )}
    </span>
  )
}
