import type { ReactNode } from 'react'
import { ArrowDown, ArrowUp, GitBranch, Menu } from 'lucide-react'
import { CapsuleBadge, Tooltip } from '@/components/ui'
import { useI18n } from '@/lib/i18n'

export interface TopBarProps {
  title: string
  branchLabel?: string | null
  branchSlot?: ReactNode
  ahead?: number
  behind?: number
  actions?: ReactNode
  onOpenMobileSidebar?: () => void
}

/**
 * 右侧主内容区 56px 顶栏：
 * 承载 data-tauri-drag-region 窗口拖拽，交互控件严格标记 no-drag。
 */
export function TopBar({
  title,
  branchLabel,
  branchSlot,
  ahead = 0,
  behind = 0,
  actions,
  onOpenMobileSidebar,
}: TopBarProps) {
  const { t } = useI18n()

  return (
    <header
      data-tauri-drag-region
      className="flex h-[var(--topbar-height)] shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg)] px-4 sm:gap-4 sm:px-6"
    >
      <div data-tauri-drag-region className="flex min-w-0 flex-1 items-center gap-2 sm:gap-2.5">
        {onOpenMobileSidebar && (
          <Tooltip content={t('shell.sidebar.open')} side="bottom" className="no-drag md:hidden">
            <button
              type="button"
              onClick={onOpenMobileSidebar}
              aria-label={t('shell.sidebar.open')}
              className="no-drag focus-ring inline-flex h-8 w-8 items-center justify-center rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] text-[var(--text-secondary)] transition-[color,background-color,border-color] duration-150 hover:border-[var(--border-hover)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <Menu className="h-4 w-4" strokeWidth={1.65} />
            </button>
          </Tooltip>
        )}

        <h1
          data-tauri-drag-region
          className="type-panel-title truncate text-[var(--text-primary)]"
        >
          {title}
        </h1>

        {branchSlot ? (
          branchSlot
        ) : (
          branchLabel && (
            <CapsuleBadge variant="subtle" mono className="no-drag shrink-0">
              <span className="inline-flex items-center gap-1">
                <GitBranch aria-hidden="true" className="h-3 w-3" strokeWidth={1.75} />
                <span>{branchLabel}</span>
              </span>
            </CapsuleBadge>
          )
        )}

        {ahead > 0 && (
          <CapsuleBadge variant="info" mono className="no-drag hidden shrink-0 sm:inline-flex">
            <span className="inline-flex items-center gap-0.5">
              <ArrowUp aria-hidden="true" className="h-3 w-3" strokeWidth={1.75} />
              <span>{ahead}</span>
            </span>
          </CapsuleBadge>
        )}

        {behind > 0 && (
          <CapsuleBadge variant="warning" mono className="no-drag hidden shrink-0 sm:inline-flex">
            <span className="inline-flex items-center gap-0.5">
              <ArrowDown aria-hidden="true" className="h-3 w-3" strokeWidth={1.75} />
              <span>{behind}</span>
            </span>
          </CapsuleBadge>
        )}
      </div>

      {actions && (
        <div className="no-drag flex shrink-0 items-center gap-2">{actions}</div>
      )}
    </header>
  )
}
