import { Info } from 'lucide-react'
import { CapsuleBadge } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import type { FileDiff } from '@/lib/tauri'

/** 展示文件权限变化（chmod）与行尾变化（LF <-> CRLF）元信息胶囊 */
export function DiffFileMetaBadges({ diff }: { diff: FileDiff | null | undefined }) {
  const { t } = useI18n()
  if (!diff) return null
  const hasMode = Boolean(diff.oldMode && diff.newMode && diff.oldMode !== diff.newMode)
  const hasEol = Boolean(diff.eolChange)
  if (!hasMode && !hasEol) return null

  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      {hasMode && diff.oldMode && diff.newMode && (
        <CapsuleBadge variant="warning" mono>
          {t('diff.meta.modeChange', { old: diff.oldMode, new: diff.newMode })}
        </CapsuleBadge>
      )}
      {diff.eolChange === 'lf-to-crlf' && (
        <CapsuleBadge variant="subtle" mono>
          {t('diff.meta.eolLfToCrlf')}
        </CapsuleBadge>
      )}
      {diff.eolChange === 'crlf-to-lf' && (
        <CapsuleBadge variant="subtle" mono>
          {t('diff.meta.eolCrlfToLf')}
        </CapsuleBadge>
      )}
    </span>
  )
}

/** 工作区启用 `-w` 忽略空白时展示 28px 安全提示条，提醒局部行/块暂存已暂停 */
export function IgnoreWhitespaceLockBanner({
  onDisable,
}: {
  onDisable?: () => void
}) {
  const { t } = useI18n()
  return (
    <div
      role="status"
      className="flex h-7 shrink-0 items-center justify-between gap-2 border-b border-[var(--warning-border)] bg-[var(--warning-soft)] px-3"
    >
      <span className="flex min-w-0 items-center gap-1.5 text-[var(--warning)]">
        <Info aria-hidden="true" className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
        <span className="type-meta truncate text-[var(--text-primary)]">
          {t('diff.ignoreWhitespaceLockBanner')}
        </span>
      </span>
      {onDisable && (
        <button
          type="button"
          onClick={onDisable}
          className="type-meta focus-ring shrink-0 cursor-pointer rounded-[var(--radius-xs)] px-1.5 py-0.5 font-medium text-[var(--text-secondary)] underline underline-offset-2 transition-[color,background-color] duration-150 hover:bg-[var(--surface)] hover:text-[var(--text-primary)]"
        >
          {t('diff.ignoreWhitespaceDisable')}
        </button>
      )}
    </div>
  )
}
