import { Check, RefreshCw } from 'lucide-react'
import { Button, Dialog, PlatformIcon } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import {
  PLATFORM_LABEL_KEYS,
  REPO_PLATFORM_KINDS,
} from '@/lib/repo-platform'
import type { RepoPlatformKind, RepoRecord } from '@/lib/tauri'
import { cn } from '@/lib/utils'

export interface RepoPlatformDialogProps {
  repo: RepoRecord | null
  saving?: boolean
  redetecting?: boolean
  onClose: () => void
  onSelect: (repo: RepoRecord, override: RepoPlatformKind | null) => void
  onRedetect: (repo: RepoRecord) => void
}

/**
 * Mono 2.0 仓库项目平台覆写弹窗：
 * 展示自动探测结果（含跨端/复合仓子端），支持一键重新检测或手动指定任一平台。
 */
export function RepoPlatformDialog({
  repo,
  saving = false,
  redetecting = false,
  onClose,
  onSelect,
  onRedetect,
}: RepoPlatformDialogProps) {
  const { t } = useI18n()

  const autoInfo = repo?.platformAuto ?? null
  const autoPrimary: RepoPlatformKind = autoInfo?.primary ?? 'generic'
  const autoSelected = repo ? !repo.platformOverride : true
  const autoPrimaryLabel = t(PLATFORM_LABEL_KEYS[autoPrimary])
  const autoSubLabels = (autoInfo?.subPlatforms ?? []).map((kind) =>
    t(PLATFORM_LABEL_KEYS[kind]),
  )

  return (
    <Dialog
      open={repo !== null}
      onOpenChange={(open) => {
        if (!open && !saving) onClose()
      }}
      size="sm"
      title={t('platform.dialogTitle')}
      description={repo ? t('platform.dialogDesc', { name: repo.name }) : undefined}
      footer={
        <Button
          variant="secondary"
          size="sm"
          disabled={saving}
          onClick={onClose}
        >
          {t('ui.closeDialog')}
        </Button>
      }
    >
      {repo && (
        <div className="space-y-4">
          <div className="flex items-start gap-2 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] p-2">
            <button
              type="button"
              disabled={saving}
              onClick={() => onSelect(repo, null)}
              className={cn(
                'focus-ring flex min-w-0 flex-1 cursor-pointer items-start gap-2.5 rounded-[var(--radius-sm)] border px-2.5 py-2 text-left transition-[background-color,border-color,color] duration-150 disabled:cursor-not-allowed disabled:opacity-40',
                autoSelected
                  ? 'border-[var(--border-hover)] bg-[var(--surface)] text-[var(--text-primary)]'
                  : 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
              )}
            >
              <PlatformIcon
                kind={autoPrimary}
                size={16}
                className="mt-0.5 text-[var(--text-primary)]"
              />
              <span className="min-w-0 flex-1">
                <span className="type-compact-medium flex items-center gap-1.5 text-[var(--text-primary)]">
                  <span>{t('platform.followAuto')}</span>
                  {autoSelected && (
                    <Check
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-[var(--text-primary)]"
                      strokeWidth={1.85}
                    />
                  )}
                </span>
                <span className="type-meta mt-0.5 block text-[var(--text-tertiary)]">
                  {autoInfo?.framework
                    ? `${autoPrimaryLabel} · ${autoInfo.framework}`
                    : autoPrimaryLabel}
                </span>
                {autoSubLabels.length > 0 && (
                  <span className="type-meta mt-0.5 block text-[var(--text-quaternary)]">
                    {t('platform.subPlatforms', { list: autoSubLabels.join(' / ') })}
                  </span>
                )}
              </span>
            </button>

            <Button
              variant="secondary"
              size="sm"
              isLoading={redetecting}
              disabled={saving || redetecting}
              leftIcon={<RefreshCw className="h-3.5 w-3.5" strokeWidth={1.65} />}
              onClick={() => onRedetect(repo)}
              className="shrink-0"
            >
              {t('platform.redetect')}
            </Button>
          </div>

          <div className="space-y-2">
            <div className="type-compact-medium text-[var(--text-secondary)]">
              {t('platform.manualSection')}
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              {REPO_PLATFORM_KINDS.map((kind) => {
                const selected = repo.platformOverride === kind
                return (
                  <button
                    key={kind}
                    type="button"
                    disabled={saving}
                    onClick={() => onSelect(repo, kind)}
                    className={cn(
                      'focus-ring flex h-9 cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-sm)] border px-2.5 text-left transition-[background-color,border-color,color] duration-150 disabled:cursor-not-allowed disabled:opacity-40',
                      selected
                        ? 'type-compact-medium border-[var(--border-hover)] bg-[var(--selected-strong)] text-[var(--text-primary)]'
                        : 'type-compact border-[var(--border)] bg-[var(--surface)] text-[var(--text-secondary)] hover:border-[var(--border-hover)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <PlatformIcon
                        kind={kind}
                        size={15}
                        className={
                          selected
                            ? 'text-[var(--text-primary)]'
                            : 'text-[var(--text-tertiary)]'
                        }
                      />
                      <span className="truncate">{t(PLATFORM_LABEL_KEYS[kind])}</span>
                    </span>
                    {selected && (
                      <Check
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0 text-[var(--text-primary)]"
                        strokeWidth={1.85}
                      />
                    )}
                  </button>
                )
              })}
            </div>
          </div>
        </div>
      )}
    </Dialog>
  )
}
