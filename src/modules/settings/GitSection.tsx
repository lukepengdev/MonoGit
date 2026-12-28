import { useMemo } from 'react'
import { AlertTriangle, ArrowUpRight } from 'lucide-react'
import {
  Button,
  CapsuleBadge,
  Eyebrow,
  SectionHeader,
  Select,
  SettingCard,
  SettingRow,
} from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import type { RepoGitConfig } from '@/lib/tauri'
import { GitConfigForm } from '@/modules/workspace/GitConfigForm'
import type { RepoConfigFormValues } from '@/modules/workspace/repo-config-helpers'
import {
  AUTO_FETCH_INTERVAL_OPTIONS,
  type AutoFetchIntervalMinutes,
} from '@/modules/workspace/refresh-helpers'

export interface GitSectionProps {
  autoFetchInterval: AutoFetchIntervalMinutes
  onAutoFetchIntervalChange: (raw: string) => void
  activeRepoName: string | null
  activeRepoOverrideCount: number
  canOpenActiveRepoConfig: boolean
  globalConfig: RepoGitConfig | null
  globalValues: RepoConfigFormValues
  onGlobalValuesChange: (values: RepoConfigFormValues) => void
  loadingGlobalConfig: boolean
  savingGlobalConfig: boolean
  globalDirtyCount: number
  bridgeGuardOpen: boolean
  onDismissBridgeGuard: () => void
  onTryOpenActiveRepoConfig: () => void
  onDiscardGlobalConfig: () => void
  onDiscardAndOpenActiveRepoConfig: () => void
  onSaveGlobalConfig: () => void
  onSaveAndOpenActiveRepoConfig: () => void
}

/**
 * 设置弹窗 › Git 分类：
 * 当前仓库配置跳转桥接、后台自动获取间隔与全局 Git 配置（~/.gitconfig）编辑。
 */
export function GitSection({
  autoFetchInterval,
  onAutoFetchIntervalChange,
  activeRepoName,
  activeRepoOverrideCount,
  canOpenActiveRepoConfig,
  globalConfig,
  globalValues,
  onGlobalValuesChange,
  loadingGlobalConfig,
  savingGlobalConfig,
  globalDirtyCount,
  bridgeGuardOpen,
  onDismissBridgeGuard,
  onTryOpenActiveRepoConfig,
  onDiscardGlobalConfig,
  onDiscardAndOpenActiveRepoConfig,
  onSaveGlobalConfig,
  onSaveAndOpenActiveRepoConfig,
}: GitSectionProps) {
  const { t } = useI18n()

  const autoFetchOptions = useMemo(
    () =>
      AUTO_FETCH_INTERVAL_OPTIONS.map((mins) => ({
        value: String(mins),
        label:
          mins === 0
            ? t('settings.git.autoFetchOff')
            : t('settings.git.autoFetchMinutes', { minutes: mins }),
      })),
    [t],
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex-1 space-y-5 overflow-y-auto px-4 py-5 sm:px-6">
        {activeRepoName && canOpenActiveRepoConfig && (
          <div className="space-y-3 rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--bg)] p-4">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Eyebrow>ACTIVE REPO</Eyebrow>
                  <span className="type-compact-medium text-[var(--text-primary)]">
                    {activeRepoName}
                  </span>
                  <CapsuleBadge
                    variant={activeRepoOverrideCount > 0 ? 'info' : 'subtle'}
                  >
                    {activeRepoOverrideCount > 0
                      ? t('repoConfig.overrideCountBadge', {
                          count: activeRepoOverrideCount,
                        })
                      : t('repoConfig.inheritAllBadge')}
                  </CapsuleBadge>
                </div>
                <p className="type-meta text-[var(--text-tertiary)]">
                  {t('settings.git.bridgeDesc', { name: activeRepoName })}
                </p>
              </div>
              <Button
                variant="secondary"
                size="sm"
                disabled={savingGlobalConfig}
                onClick={onTryOpenActiveRepoConfig}
                className="shrink-0"
              >
                <span className="inline-flex items-center gap-1">
                  <span>{t('settings.git.bridgeAction')}</span>
                  <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.65} />
                </span>
              </Button>
            </div>

            {bridgeGuardOpen && globalDirtyCount > 0 && (
              <div className="flex flex-col gap-3 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] p-3.5 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex min-w-0 items-start gap-2.5">
                  <AlertTriangle
                    aria-hidden="true"
                    className="mt-0.5 h-4 w-4 shrink-0 text-[var(--warning)]"
                    strokeWidth={1.75}
                  />
                  <div className="min-w-0 space-y-0.5">
                    <p className="type-compact-medium text-[var(--text-primary)]">
                      {t('settings.git.unsavedBridgeGuardTitle', {
                        count: globalDirtyCount,
                      })}
                    </p>
                    <p className="type-meta text-[var(--text-secondary)]">
                      {t('settings.git.unsavedBridgeGuardDesc')}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={savingGlobalConfig}
                    onClick={onDismissBridgeGuard}
                  >
                    {t('repoConfig.guardContinue')}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={savingGlobalConfig}
                    onClick={onDiscardAndOpenActiveRepoConfig}
                  >
                    {t('repoConfig.guardDiscardAndGo')}
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    isLoading={savingGlobalConfig}
                    onClick={onSaveAndOpenActiveRepoConfig}
                  >
                    {t('repoConfig.guardSaveAndGo')}
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}

        <div className="space-y-2">
          <SectionHeader eyebrow="REMOTE SYNC" title={t('settings.git.autoFetchSection')} />
          <SettingCard className="rounded-[var(--radius-subpanel)]">
            <SettingRow
              label={t('settings.git.autoFetchLabel')}
              description={t('settings.git.autoFetchDesc')}
            >
              <Select
                value={String(autoFetchInterval)}
                options={autoFetchOptions}
                ariaLabel={t('settings.git.autoFetchLabel')}
                onChange={onAutoFetchIntervalChange}
                className="w-full sm:w-44"
              />
            </SettingRow>
          </SettingCard>
        </div>

        <GitConfigForm
          scope="global"
          config={globalConfig}
          values={globalValues}
          disabled={savingGlobalConfig}
          loading={loadingGlobalConfig && !globalConfig}
          onChange={onGlobalValuesChange}
        />
      </div>

      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-[var(--border-subtle)] bg-[var(--bg)] px-4 py-3 sm:px-6">
        <div>
          {globalDirtyCount > 0 ? (
            <CapsuleBadge variant="warning">
              {t('settings.git.unsavedCount', { count: globalDirtyCount })}
            </CapsuleBadge>
          ) : (
            <span className="type-meta text-[var(--text-tertiary)]">
              {t('settings.git.globalSynced')}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            disabled={globalDirtyCount === 0 || savingGlobalConfig}
            onClick={onDiscardGlobalConfig}
          >
            {t('settings.git.discardChanges')}
          </Button>
          <Button
            variant="primary"
            size="sm"
            isLoading={savingGlobalConfig}
            disabled={loadingGlobalConfig || globalDirtyCount === 0}
            onClick={onSaveGlobalConfig}
          >
            {t('settings.git.saveGlobalAction')}
          </Button>
        </div>
      </div>
    </div>
  )
}
