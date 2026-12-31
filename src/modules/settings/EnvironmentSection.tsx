import { useEffect, useRef, useState } from 'react'
import { Check, Copy, RefreshCw, Terminal } from 'lucide-react'
import {
  Button,
  CapsuleBadge,
  CardDivider,
  SectionHeader,
  SettingCard,
  SettingRow,
  Switch,
  useToast,
} from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import {
  copyText,
  formatInvokeError,
  type AppInfo,
  type CliToolStatus,
  type GitEnvironment,
  type RunCacheStats,
} from '@/lib/tauri'
import { formatByteSize } from '@/modules/runner/run-config'
import type { SettingsDialogProps } from './SettingsDialog'

interface CopyActionButtonProps {
  copyKey: string
  copiedKey: string | null
  label: string
  value: string
  idleLabel?: string
  onCopy: (key: string, label: string, value: string) => Promise<void>
}

function CopyActionButton({
  copyKey,
  copiedKey,
  label,
  value,
  idleLabel,
  onCopy,
}: CopyActionButtonProps) {
  const { t } = useI18n()
  const isCopied = copiedKey === copyKey

  return (
    <Button
      variant="secondary"
      size="sm"
      leftIcon={
        isCopied ? (
          <Check className="h-3.5 w-3.5" strokeWidth={1.75} />
        ) : (
          <Copy className="h-3.5 w-3.5" strokeWidth={1.65} />
        )
      }
      onClick={() => void onCopy(copyKey, label, value)}
    >
      {isCopied ? t('settings.env.copied') : (idleLabel ?? t('settings.env.copy'))}
    </Button>
  )
}

export interface EnvironmentSectionProps {
  desktopRuntime: boolean
  envInfo: AppInfo | null
  localGitEnv: GitEnvironment | null
  refreshingGit: boolean
  onRefreshGit: () => Promise<void>
  updater?: SettingsDialogProps['updater']
  cliStatus: CliToolStatus | null
  cliMutating: boolean
  cliFallbackSuggested: boolean
  cliFeedbackMsg: string | null
  onCliUninstall: () => Promise<void>
  onCliInstall: (useUserDir: boolean) => Promise<void>
  cacheStats: RunCacheStats | null
  loadingCacheStats: boolean
  clearingCache: boolean
  onRefreshCacheStats: () => Promise<void>
  onRequestClearCache: () => void
  onOpenStorageManager?: () => void
}

/**
 * 设置弹窗 › 环境与诊断分类：
 * 本机 Git CLI、运行环境与更新检查、SQLite 数据库路径、命令行工具管理与 Worktree 构建缓存。
 */
export function EnvironmentSection({
  desktopRuntime,
  envInfo,
  localGitEnv,
  refreshingGit,
  onRefreshGit,
  updater,
  cliStatus,
  cliMutating,
  cliFallbackSuggested,
  cliFeedbackMsg,
  onCliUninstall,
  onCliInstall,
  cacheStats,
  loadingCacheStats,
  clearingCache,
  onRefreshCacheStats,
  onRequestClearCache,
  onOpenStorageManager,
}: EnvironmentSectionProps) {
  const { t } = useI18n()
  const { toast } = useToast()
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const copyTimerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
    }
  }, [])

  const handleCopy = async (key: string, label: string, value: string) => {
    try {
      await copyText(value)
      setCopiedKey(key)
      toast({ title: t('settings.env.copySuccess', { label }), variant: 'success', duration: 2200 })
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null
        setCopiedKey((cur) => (cur === key ? null : cur))
      }, 1800)
    } catch (err) {
      toast({
        title: t('error.actionFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    }
  }

  return (
    <div className="flex-1 space-y-5 overflow-y-auto px-4 py-5 sm:px-6">
      <div>
        <SectionHeader
          eyebrow="GIT CLI"
          title={t('settings.env.gitSection')}
          action={
            <Button
              variant="secondary"
              size="sm"
              isLoading={refreshingGit}
              leftIcon={<RefreshCw className="h-3.5 w-3.5" strokeWidth={1.65} />}
              onClick={() => void onRefreshGit()}
            >
              {t('settings.env.gitRefresh')}
            </Button>
          }
        />
        <SettingCard className="rounded-[var(--radius-subpanel)]">
          <SettingRow
            label={t('settings.env.gitStatusLabel')}
            description={localGitEnv?.message}
          >
            {localGitEnv ? (
              <CapsuleBadge variant={localGitEnv.available ? 'success' : 'warning'} dot>
                {localGitEnv.available
                  ? t('settings.env.gitReadyBadge')
                  : t('settings.env.gitUnavailableBadge')}
              </CapsuleBadge>
            ) : (
              <CapsuleBadge variant="subtle" dot>
                {t('settings.env.gitCheckingBadge')}
              </CapsuleBadge>
            )}
          </SettingRow>

          <CardDivider inset />

          <SettingRow label={t('settings.env.gitVersionLabel')}>
            <span className="type-meta-mono text-[var(--text-secondary)]">
              {localGitEnv?.version ?? t('settings.env.unknown')}
            </span>
          </SettingRow>

          <CardDivider inset />

          <SettingRow label={t('settings.env.gitPathLabel')}>
            <span
              title={localGitEnv?.executablePath ?? undefined}
              className="type-meta-mono min-w-0 max-w-full truncate text-[var(--text-secondary)] sm:max-w-[300px]"
            >
              {localGitEnv?.executablePath ?? t('settings.env.unknown')}
            </span>
          </SettingRow>
        </SettingCard>
      </div>

      <div>
        <SectionHeader eyebrow="RUNTIME" title={t('settings.env.appSection')} />
        <SettingCard className="rounded-[var(--radius-subpanel)]">
          <SettingRow label={t('settings.env.runtimeLabel')}>
            <CapsuleBadge variant={desktopRuntime ? 'success' : 'subtle'} dot>
              {desktopRuntime ? t('runtime.desktop') : t('runtime.browser')}
            </CapsuleBadge>
          </SettingRow>

          <CardDivider inset />

          <SettingRow label={t('settings.env.versionLabel')}>
            <span className="type-meta-mono tabular-nums text-[var(--text-secondary)]">
              v{envInfo?.version ?? '0.5.2'}
            </span>
          </SettingRow>

          {updater && (
            <>
              <CardDivider inset />
              <SettingRow
                label={t('settings.env.updateCheckLabel')}
                description={
                  updater.phase === 'available' || updater.phase === 'ready'
                    ? t('settings.env.updateAvailableDesc', {
                        version: `v${(updater.latestVersion ?? '').replace(/^[vV]+/, '')}`,
                      })
                    : updater.phase === 'up-to-date'
                      ? t('settings.env.updateUpToDateDesc')
                      : t('settings.env.updateCheckDesc')
                }
              >
                <div className="flex items-center gap-2">
                  {(updater.phase === 'available' || updater.phase === 'ready') &&
                    updater.latestVersion && (
                      <CapsuleBadge variant="info" mono>
                        ↑ v{updater.latestVersion.replace(/^[vV]+/, '')}
                      </CapsuleBadge>
                    )}
                  <Button
                    variant="secondary"
                    size="sm"
                    isLoading={updater.phase === 'checking'}
                    onClick={updater.onCheckUpdates}
                  >
                    {t('settings.env.updateCheckBtn')}
                  </Button>
                </div>
              </SettingRow>

              <CardDivider inset />

              <SettingRow
                label={t('settings.env.updateAutoLabel')}
                description={t('settings.env.updateAutoDesc')}
              >
                <Switch
                  checked={updater.autoCheck}
                  onCheckedChange={updater.onToggleAutoCheck}
                  aria-label={t('settings.env.updateAutoLabel')}
                />
              </SettingRow>
            </>
          )}

          <CardDivider inset />

          <SettingRow label={t('settings.env.dbPathLabel')}>
            <div className="flex min-w-0 max-w-full items-center gap-2">
              <span
                title={envInfo?.dbPath ?? undefined}
                className="type-meta-mono min-w-0 flex-1 truncate text-[var(--text-secondary)] sm:flex-initial sm:max-w-[240px]"
              >
                {envInfo?.dbPath ?? 'monogit.sqlite'}
              </span>
              {envInfo?.dbPath && (
                <CopyActionButton
                  copyKey="dbPath"
                  copiedKey={copiedKey}
                  label={t('settings.env.dbPathLabel')}
                  value={envInfo.dbPath}
                  onCopy={handleCopy}
                />
              )}
            </div>
          </SettingRow>
        </SettingCard>
      </div>

      {desktopRuntime && (
        <div>
          <SectionHeader eyebrow="COMMAND LINE" title={t('settings.env.cliSection')} />
          <SettingCard className="rounded-[var(--radius-subpanel)]">
            <SettingRow
              label={t('settings.env.cliLabel')}
              description={
                cliStatus?.installed && cliStatus.installPath
                  ? t('settings.env.cliInstalledDesc', { path: cliStatus.installPath })
                  : t('settings.env.cliNotInstalledDesc', {
                      path: cliStatus?.recommendedPath ?? '/usr/local/bin/monogit',
                    })
              }
            >
              <div className="flex flex-wrap items-center gap-2">
                <CapsuleBadge
                  variant={
                    cliStatus?.installed
                      ? cliStatus.managedByMonogit
                        ? 'success'
                        : 'warning'
                      : 'subtle'
                  }
                  dot
                >
                  {cliStatus?.installed
                    ? cliStatus.managedByMonogit
                      ? t('settings.env.cliBadgeInstalled')
                      : t('settings.env.cliBadgeUnmanaged')
                    : t('settings.env.cliBadgeNotInstalled')}
                </CapsuleBadge>
                {cliStatus?.installed ? (
                  <Button
                    variant="destructive"
                    size="sm"
                    disabled={cliMutating || !cliStatus.managedByMonogit}
                    isLoading={cliMutating}
                    onClick={() => void onCliUninstall()}
                  >
                    {t('settings.env.cliUninstallBtn')}
                  </Button>
                ) : (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={cliMutating}
                    isLoading={cliMutating}
                    leftIcon={<Terminal className="h-3.5 w-3.5" strokeWidth={1.65} />}
                    onClick={() => void onCliInstall(false)}
                  >
                    {t('settings.env.cliInstallBtn')}
                  </Button>
                )}
              </div>
            </SettingRow>

            {cliFallbackSuggested && (
              <>
                <CardDivider inset />
                <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                  <p className="type-compact min-w-0 flex-1 text-[var(--warning)]">
                    {cliFeedbackMsg || t('settings.env.cliPermissionFallbackDesc')}
                  </p>
                  <Button
                    variant="primary"
                    size="sm"
                    isLoading={cliMutating}
                    onClick={() => void onCliInstall(true)}
                  >
                    {t('settings.env.cliInstallUserDirBtn')}
                  </Button>
                </div>
              </>
            )}

            {cliStatus?.installed && cliStatus.pathExportHint && (
              <>
                <CardDivider inset />
                <SettingRow
                  label={t('settings.env.cliPathHintLabel')}
                  description={t('settings.env.cliPathHintDesc')}
                >
                  <CopyActionButton
                    copyKey="cliPathHint"
                    copiedKey={copiedKey}
                    label="PATH"
                    value={cliStatus.pathExportHint ?? ''}
                    idleLabel={t('settings.env.cliCopyExportBtn')}
                    onCopy={handleCopy}
                  />
                </SettingRow>
              </>
            )}

            <CardDivider inset />

            <SettingRow
              label={t('settings.env.cliUsageLabel')}
              description={t('settings.env.cliUsageDesc')}
            >
              <div className="flex items-center gap-2">
                <code className="type-meta-mono rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-raised)] px-2.5 py-1 text-[var(--text-primary)]">
                  monogit .
                </code>
                <CopyActionButton
                  copyKey="cliUsage"
                  copiedKey={copiedKey}
                  label="monogit ."
                  value="monogit ."
                  onCopy={handleCopy}
                />
              </div>
            </SettingRow>
          </SettingCard>
        </div>
      )}

      {desktopRuntime && (
        <div>
          <SectionHeader
            eyebrow="RUN CACHE"
            title={t('settings.env.runCacheSection')}
            action={
              <Button
                variant="secondary"
                size="sm"
                isLoading={loadingCacheStats}
                leftIcon={<RefreshCw className="h-3.5 w-3.5" strokeWidth={1.65} />}
                onClick={() => void onRefreshCacheStats()}
              >
                {t('settings.env.runCacheRefresh')}
              </Button>
            }
          />
          <SettingCard className="rounded-[var(--radius-subpanel)]">
            <SettingRow
              label={t('settings.env.runCacheLabel')}
              description={
                cacheStats && cacheStats.totalBytes > 0
                  ? t('settings.env.runCacheDesc', {
                      derived: formatByteSize(cacheStats.derivedDataBytes),
                      entries: cacheStats.derivedDataEntries,
                      spm: formatByteSize(cacheStats.spmBytes),
                      cargo: formatByteSize(cacheStats.cargoBytes),
                    })
                  : t('settings.env.runCacheEmpty')
              }
            >
              <div className="flex flex-wrap items-center justify-end gap-2">
                <span className="type-meta-mono tabular-nums text-[var(--text-secondary)]">
                  {formatByteSize(cacheStats?.totalBytes ?? 0)}
                </span>
                {onOpenStorageManager && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={onOpenStorageManager}
                  >
                    {t('settings.env.openStorageManager')}
                  </Button>
                )}
                <Button
                  variant="destructive"
                  size="sm"
                  disabled={!cacheStats || cacheStats.totalBytes === 0 || clearingCache}
                  onClick={onRequestClearCache}
                >
                  {t('settings.env.runCacheClear')}
                </Button>
              </div>
            </SettingRow>
          </SettingCard>
        </div>
      )}
    </div>
  )
}
