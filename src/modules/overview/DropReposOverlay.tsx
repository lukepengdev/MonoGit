import { FolderGit2 } from 'lucide-react'
import { useI18n } from '@/lib/i18n'

export interface DropReposOverlayProps {
  visible: boolean
  hoverGroupName: string | null
}

/**
 * 外部目录拖入全局浮层：
 * - 若总览台正悬停某分组卡片区域，则在顶部展示轻量提示胶囊并将分组本身高亮；
 * - 否则在视口居中呈现 Mono 2.0 `24px` 虚线 Dropzone。
 */
export function DropReposOverlay({ visible, hoverGroupName }: DropReposOverlayProps) {
  const { t } = useI18n()
  if (!visible) return null

  if (hoverGroupName) {
    return (
      <div
        aria-live="polite"
        className="pointer-events-none fixed inset-x-0 top-14 z-50 flex justify-center px-4"
      >
        <div className="flex items-center gap-2 rounded-[var(--radius-pill)] border border-[var(--border-hover)] bg-[var(--surface)] px-4 py-2 shadow-[var(--shadow-floating)]">
          <FolderGit2
            aria-hidden="true"
            className="h-4 w-4 text-[var(--text-primary)]"
            strokeWidth={1.65}
          />
          <span className="type-compact-medium text-[var(--text-primary)]">
            {t('overview.drop.intoGroupHint', { group: hoverGroupName })}
          </span>
        </div>
      </div>
    )
  }

  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-[var(--overlay-backdrop)] p-6 backdrop-blur-[4px]"
    >
      <div className="flex w-full max-w-[440px] flex-col items-center gap-3 rounded-[var(--radius-dialog)] border border-dashed border-[var(--border-hover)] bg-[var(--surface)] px-8 py-8 text-center shadow-[var(--shadow-elevated)]">
        <div className="flex h-11 w-11 items-center justify-center rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] text-[var(--text-primary)]">
          <FolderGit2 className="h-5 w-5" strokeWidth={1.65} />
        </div>
        <div className="space-y-1">
          <p className="type-dialog-title text-[var(--text-primary)]">
            {t('overview.drop.overlayTitle')}
          </p>
          <p className="type-compact text-[var(--text-tertiary)]">
            {t('overview.drop.overlayDesc')}
          </p>
        </div>
      </div>
    </div>
  )
}
