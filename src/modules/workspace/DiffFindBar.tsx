import { useEffect, useRef, type KeyboardEvent } from 'react'
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react'
import { Tooltip } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'

export interface DiffFindBarProps {
  query: string
  caseSensitive: boolean
  activeIndex: number
  totalMatches: number
  focusToken?: number
  onQueryChange: (next: string) => void
  onCaseSensitiveChange: (next: boolean) => void
  onNext: () => void
  onPrev: () => void
  onClose: () => void
}

/**
 * Diff 画布右上角悬浮页内查找条（12px 圆角 + --shadow-elevated）：
 * - 支持 Enter / Shift+Enter 前后跳转、Aa 区分大小写与 Esc 关闭。
 */
export function DiffFindBar({
  query,
  caseSensitive,
  activeIndex,
  totalMatches,
  focusToken = 0,
  onQueryChange,
  onCaseSensitiveChange,
  onNext,
  onPrev,
  onClose,
}: DiffFindBarProps) {
  const { t } = useI18n()
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const timer = window.setTimeout(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [focusToken])

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      if (totalMatches === 0) return
      if (event.shiftKey) {
        onPrev()
      } else {
        onNext()
      }
    }
  }

  const counterText =
    totalMatches > 0 && activeIndex >= 0
      ? t('diff.find.counter', { current: activeIndex + 1, total: totalMatches })
      : t('diff.find.emptyCount')

  return (
    <div
      role="search"
      aria-label={t('diff.find.ariaLabel')}
      className="flex h-9 items-center gap-1 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] px-2 shadow-[var(--shadow-elevated)]"
    >
      <Search
        aria-hidden="true"
        className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
        strokeWidth={1.65}
      />
      <input
        ref={inputRef}
        type="text"
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        onKeyDown={handleKeyDown}
        placeholder={t('diff.find.placeholder')}
        aria-label={t('diff.find.ariaLabel')}
        className="type-compact w-[160px] bg-transparent text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)] outline-none sm:w-[188px]"
      />
      <span
        aria-live="polite"
        className="type-meta-mono min-w-[44px] text-right tabular-nums text-[var(--text-tertiary)]"
      >
        {counterText}
      </span>

      <Tooltip content={t('diff.find.caseSensitive')} side="bottom">
        <button
          type="button"
          aria-pressed={caseSensitive}
          aria-label={t('diff.find.caseSensitive')}
          onClick={() => onCaseSensitiveChange(!caseSensitive)}
          className={cn(
            'type-meta-mono focus-ring inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] font-medium transition-[background-color,color] duration-150',
            caseSensitive
              ? 'bg-[var(--selected-strong)] text-[var(--text-primary)]'
              : 'text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
          )}
        >
          Aa
        </button>
      </Tooltip>

      <Tooltip content={t('diff.find.prev')} side="bottom">
        <button
          type="button"
          disabled={totalMatches === 0}
          aria-label={t('diff.find.prev')}
          onClick={onPrev}
          className="focus-ring inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-secondary)] transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <ChevronUp className="h-3.5 w-3.5" strokeWidth={1.75} />
        </button>
      </Tooltip>

      <Tooltip content={t('diff.find.next')} side="bottom">
        <button
          type="button"
          disabled={totalMatches === 0}
          aria-label={t('diff.find.next')}
          onClick={onNext}
          className="focus-ring inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-secondary)] transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <ChevronDown className="h-3.5 w-3.5" strokeWidth={1.75} />
        </button>
      </Tooltip>

      <Tooltip content={t('diff.find.close')} side="bottom">
        <button
          type="button"
          aria-label={t('diff.find.close')}
          onClick={onClose}
          className="focus-ring inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
        >
          <X className="h-3.5 w-3.5" strokeWidth={1.75} />
        </button>
      </Tooltip>
    </div>
  )
}
