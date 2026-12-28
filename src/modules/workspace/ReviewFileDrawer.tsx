import { useEffect, useRef } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useI18n } from '@/lib/i18n'
import type { CommitFileChange } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { formatCommitFileDisplay, isBinaryCommitFile } from './commit-review-helpers'
import { STATUS_BADGE_CLASSES } from './diff-rows'
import { useReviewShortcutHints } from './DiffToolbarActions'
import { imageFormatLabel, isImagePath } from './image-helpers'

export interface ReviewFileDrawerProps<TFile extends CommitFileChange> {
  /** 切换提交或储藏时重置列表滚动位置 */
  resetKey: string
  files: readonly TFile[]
  loading: boolean
  activeIndex: number
  headerTitle: string
  totalStats: { additions: number; deletions: number }
  emptyText: string
  ariaLabel?: string
  getFileKey?: (file: TFile, index: number) => string
  onSelectFile: (index: number) => void
}

/**
 * 提交与储藏专职审阅共用的 256px 虚拟化文件清单抽屉：
 * 保持 48/34px 估算行高、`measureElement`、左侧 2px 选中指示条与底栏快捷键提示。
 */
export function ReviewFileDrawer<TFile extends CommitFileChange>({
  resetKey,
  files,
  loading,
  activeIndex,
  headerTitle,
  totalStats,
  emptyText,
  ariaLabel,
  getFileKey,
  onSelectFile,
}: ReviewFileDrawerProps<TFile>) {
  const { t } = useI18n()
  const { jumpFileHintLabel, toggleDrawerHintLabel } = useReviewShortcutHints()
  const scrollRef = useRef<HTMLDivElement>(null)

  const drawerVirtualizer = useVirtualizer({
    count: files.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (idx) => {
      const item = files[idx]
      if (!item) return 34
      return formatCommitFileDisplay(item).dirPath ? 48 : 34
    },
    overscan: 12,
  })

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0
    }
  }, [resetKey])

  useEffect(() => {
    if (files.length > 0 && activeIndex >= 0) {
      drawerVirtualizer.scrollToIndex(activeIndex, { align: 'auto' })
    }
  }, [activeIndex, drawerVirtualizer, files.length])

  return (
    <aside
      aria-label={ariaLabel}
      className="flex w-[240px] shrink-0 flex-col border-r border-[var(--border)] bg-[var(--bg)] max-sm:absolute max-sm:inset-y-0 max-sm:left-0 max-sm:z-30 max-sm:shadow-[var(--shadow-elevated)] lg:w-[256px]"
    >
      <div className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-3.5">
        <span className="type-compact-medium text-[var(--text-primary)]">{headerTitle}</span>
        {(totalStats.additions > 0 || totalStats.deletions > 0) && (
          <span className="type-meta-mono flex items-center gap-1.5 tabular-nums">
            <span className="text-[var(--success)]">+{totalStats.additions}</span>
            <span className="text-[var(--danger)]">−{totalStats.deletions}</span>
          </span>
        )}
      </div>

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
        {loading && files.length === 0 ? (
          <div className="py-8 text-center">
            <span className="type-meta text-[var(--text-tertiary)]">
              {t('workspace.changes.loading')}
            </span>
          </div>
        ) : files.length === 0 ? (
          <div className="py-8 text-center">
            <span className="type-meta text-[var(--text-tertiary)]">{emptyText}</span>
          </div>
        ) : (
          <div
            className="relative w-full"
            style={{ height: `${drawerVirtualizer.getTotalSize()}px` }}
          >
            {drawerVirtualizer.getVirtualItems().map((vItem) => {
              const item = files[vItem.index]
              if (!item) return null
              const { fileName, dirPath, fullPath } = formatCommitFileDisplay(item)
              const active = vItem.index === activeIndex
              const statusColor = STATUS_BADGE_CLASSES[item.status] ?? 'text-[var(--text-tertiary)]'
              const fileIsImage = isImagePath(item.path)
              const fileIsBinary = isBinaryCommitFile(item)
              const hasFileStats = item.additions !== null || item.deletions !== null
              const itemKey = getFileKey
                ? getFileKey(item, vItem.index)
                : `${item.status}:${item.path}`

              return (
                <div
                  key={itemKey}
                  ref={drawerVirtualizer.measureElement}
                  data-index={vItem.index}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${vItem.start}px)`,
                  }}
                >
                  <button
                    type="button"
                    title={fullPath}
                    onClick={() => onSelectFile(vItem.index)}
                    className={cn(
                      'focus-ring relative flex min-h-8 w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1 text-left cursor-pointer transition-[color,background-color] duration-150',
                      active
                        ? 'bg-[var(--selected-strong)] text-[var(--text-primary)] before:absolute before:left-0 before:top-1.5 before:bottom-1.5 before:w-0.5 before:rounded-full before:bg-[var(--accent)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    <span
                      className={cn(
                        'type-badge w-3.5 shrink-0 text-center font-mono',
                        statusColor,
                      )}
                    >
                      {item.status}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span
                        className={cn(
                          'type-compact block truncate font-mono',
                          active ? 'font-medium text-[var(--text-primary)]' : 'text-[var(--text-secondary)]',
                        )}
                      >
                        {fileName}
                      </span>
                      {dirPath && (
                        <span className="type-meta block truncate text-[var(--text-quaternary)]">
                          {dirPath}
                        </span>
                      )}
                    </span>

                    {fileIsImage ? (
                      <span className="type-badge shrink-0 font-mono text-[var(--text-tertiary)]">
                        {imageFormatLabel(item.path)}
                      </span>
                    ) : fileIsBinary ? (
                      <span className="type-badge shrink-0 font-mono text-[var(--text-tertiary)]">
                        BIN
                      </span>
                    ) : (
                      hasFileStats && (
                        <span className="type-meta-mono flex shrink-0 items-center gap-1 tabular-nums">
                          <span className="text-[var(--success)]">+{item.additions ?? 0}</span>
                          <span className="text-[var(--danger)]">−{item.deletions ?? 0}</span>
                        </span>
                      )
                    )}
                  </button>
                </div>
              )
            })}
          </div>
        )}
      </div>

      <div className="flex shrink-0 items-center justify-between border-t border-[var(--border-subtle)] px-3 py-2 type-meta text-[var(--text-quaternary)]">
        <span>{jumpFileHintLabel}</span>
        <span>{toggleDrawerHintLabel}</span>
      </div>
    </aside>
  )
}
