import { useMemo, useState } from 'react'
import { AlertTriangle, Check, Copy, RotateCcw } from 'lucide-react'
import {
  Button,
  CapsuleBadge,
  CardDivider,
  Eyebrow,
  SectionHeader,
  Select,
  SettingCard,
  SettingRow,
  useToast,
  type CapsuleBadgeVariant,
  type SelectOption,
} from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { copyText, formatInvokeError, type ConfigValueDetail, type RepoGitConfig } from '@/lib/tauri'
import {
  isSigningKeyMissingWarning,
  looksLikeValidEmail,
  resolveEffectivePreview,
  SSH_SIGNING_SETUP_COMMAND,
  type EditableConfigKey,
  type RepoConfigFormValues,
  type RepoConfigScope,
} from './repo-config-helpers'

export interface GitConfigFormProps {
  scope: RepoConfigScope
  config: RepoGitConfig | null
  values: RepoConfigFormValues
  disabled?: boolean
  loading?: boolean
  onChange: (next: RepoConfigFormValues) => void
  onResetField?: (field: EditableConfigKey) => void
}

function sourceBadgeVariant(
  source: ConfigValueDetail['source'],
  warnUnset: boolean,
): CapsuleBadgeVariant {
  switch (source) {
    case 'local':
      return 'info'
    case 'unset':
      return warnUnset ? 'warning' : 'subtle'
    default:
      return 'subtle'
  }
}

/**
 * 共享 Git 配置表单：
 * - `global` 模式用于「设置 → Git」，直接读写 ~/.gitconfig；
 * - `local` 模式用于「仓库 Git 配置弹窗」，聚焦 .git/config 覆写与逐项恢复继承。
 */
export function GitConfigForm({
  scope,
  config,
  values,
  disabled = false,
  loading = false,
  onChange,
  onResetField,
}: GitConfigFormProps) {
  const { t } = useI18n()
  const { toast } = useToast()
  const [copiedCmd, setCopiedCmd] = useState(false)

  const preview = useMemo(
    () => resolveEffectivePreview(config, scope, values),
    [config, scope, values],
  )
  const emailLooksValid = useMemo(
    () => looksLikeValidEmail(values.userEmail),
    [values.userEmail],
  )
  const signingKeyMissing = useMemo(
    () => isSigningKeyMissingWarning(preview.commitGpgsign.value, config),
    [config, preview.commitGpgsign.value],
  )

  const authorPreviewText = useMemo(() => {
    const effName = preview.userName.value
    const effEmail = preview.userEmail.value
    if (!effName && !effEmail) {
      return t('repoConfig.globalAuthorUnset')
    }
    return `${effName || t('repoConfig.authorUnnamed')} <${effEmail || t('repoConfig.authorNoEmail')}>`
  }, [preview.userEmail.value, preview.userName.value, t])

  const localEmptyOption = (globalVal: string | null | undefined) => {
    if (scope === 'global') {
      return t('settings.git.globalUnsetOption')
    }
    return globalVal
      ? t('repoConfig.inheritOption', { value: globalVal })
      : t('repoConfig.inheritOptionUnset')
  }

  const pullRebaseOptions = useMemo<SelectOption[]>(
    () => [
      { value: '', label: localEmptyOption(config?.pullRebase.global) },
      { value: 'false', label: t('repoConfig.pullRebase.false') },
      { value: 'true', label: t('repoConfig.pullRebase.true') },
      { value: 'merges', label: t('repoConfig.pullRebase.merges') },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [config?.pullRebase.global, scope, t],
  )

  const autocrlfOptions = useMemo<SelectOption[]>(
    () => [
      { value: '', label: localEmptyOption(config?.coreAutocrlf.global) },
      { value: 'false', label: t('repoConfig.autocrlf.false') },
      { value: 'input', label: t('repoConfig.autocrlf.input') },
      { value: 'true', label: t('repoConfig.autocrlf.true') },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [config?.coreAutocrlf.global, scope, t],
  )

  const gpgsignOptions = useMemo<SelectOption[]>(
    () => [
      { value: '', label: localEmptyOption(config?.commitGpgsign.global) },
      { value: 'true', label: t('repoConfig.gpgsign.true') },
      { value: 'false', label: t('repoConfig.gpgsign.false') },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [config?.commitGpgsign.global, scope, t],
  )

  const renderFieldLabel = (
    fieldKey: EditableConfigKey,
    title: string,
    warnUnset = false,
  ) => {
    const fieldPreview = preview[fieldKey]
    const showReset =
      scope === 'local' &&
      Boolean(onResetField) &&
      values[fieldKey].trim() !== ''
    return (
      <span className="inline-flex flex-wrap items-center gap-2">
        <span>{title}</span>
        {config && (
          <CapsuleBadge variant={sourceBadgeVariant(fieldPreview.source, warnUnset)}>
            {t(`repoConfig.source.${fieldPreview.source}` as const)}
          </CapsuleBadge>
        )}
        {showReset && onResetField && (
          <button
            type="button"
            disabled={disabled}
            aria-label={t('repoConfig.resetFieldAria', { field: title })}
            onClick={() => onResetField(fieldKey)}
            className="type-meta focus-ring inline-flex h-5 cursor-pointer items-center gap-1 rounded-[var(--radius-pill)] border border-[var(--border)] bg-[var(--surface-raised)] px-2 text-[var(--text-secondary)] transition-[color,background-color,border-color] duration-150 hover:border-[var(--border-hover)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <RotateCcw className="h-3 w-3" strokeWidth={1.65} />
            <span>{t('repoConfig.resetField')}</span>
          </button>
        )}
      </span>
    )
  }

  const identityFieldDescription = (
    fieldKey: 'userName' | 'userEmail',
    invalidWarning?: string,
  ): string | undefined => {
    if (invalidWarning) return invalidWarning
    if (scope === 'local') {
      const globalVal = config?.[fieldKey].global?.trim()
      return globalVal
        ? t('repoConfig.globalDefaultHint', { value: globalVal })
        : t('repoConfig.globalDefaultUnsetHint')
    }
    const effVal = preview[fieldKey].value
    return effVal
      ? t('repoConfig.effectiveValue', { value: effVal })
      : t('repoConfig.effectiveUnset')
  }

  const signingMeta = useMemo(() => {
    if (!config) return t('repoConfig.gpgsignDesc')
    const key = config.userSigningkey.effective
    if (!key) return t('repoConfig.signingKeyUnset')
    return t('repoConfig.signingKeyMeta', {
      format: config.gpgFormat.effective || 'gpg',
      key,
    })
  }, [config, t])

  const handleCopySigningCmd = async () => {
    try {
      await copyText(SSH_SIGNING_SETUP_COMMAND)
      setCopiedCmd(true)
      toast({
        title: t('repoConfig.copiedSigningCmdToast'),
        variant: 'success',
        duration: 2200,
      })
      window.setTimeout(() => setCopiedCmd(false), 1800)
    } catch (err) {
      toast({
        title: t('error.actionFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    }
  }

  if (loading && !config) {
    return (
      <div className="type-compact py-10 text-center text-[var(--text-tertiary)]">
        {t('repoConfig.loading')}
      </div>
    )
  }

  return (
    <div className="space-y-5">
      {/* 实时作者预览条 */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <Eyebrow className="shrink-0">
            {scope === 'global' ? 'GLOBAL AUTHOR' : 'EFFECTIVE PREVIEW'}
          </Eyebrow>
          <span
            title={authorPreviewText}
            className="type-meta-mono truncate text-[var(--text-primary)]"
          >
            {authorPreviewText}
          </span>
        </div>
        <span className="type-meta-mono shrink-0 text-[var(--text-tertiary)]">
          {scope === 'global' ? '~/.gitconfig' : '.git/config'}
        </span>
      </div>

      {/* IDENTITY */}
      <div>
        <SectionHeader eyebrow="IDENTITY" title={t('repoConfig.identitySection')} />
        <SettingCard className="rounded-[var(--radius-subpanel)]">
          <SettingRow
            label={renderFieldLabel('userName', t('repoConfig.nameLabel'), true)}
            description={identityFieldDescription('userName')}
          >
            <input
              type="text"
              value={values.userName}
              disabled={disabled}
              onChange={(event) => onChange({ ...values, userName: event.target.value })}
              placeholder={
                scope === 'local' && config?.userName.global
                  ? t('repoConfig.namePlaceholderLocal', {
                      value: config.userName.global,
                    })
                  : t('repoConfig.namePlaceholderGlobal')
              }
              aria-label={t('repoConfig.nameLabel')}
              className="type-compact focus-ring h-9 w-full rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] px-3 text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)] transition-[border-color] duration-150 hover:border-[var(--border-hover)] sm:w-64"
            />
          </SettingRow>

          <CardDivider inset />

          <SettingRow
            label={renderFieldLabel('userEmail', t('repoConfig.emailLabel'), true)}
            description={identityFieldDescription(
              'userEmail',
              !emailLooksValid ? t('repoConfig.emailWarning') : undefined,
            )}
          >
            <input
              type="email"
              value={values.userEmail}
              disabled={disabled}
              onChange={(event) => onChange({ ...values, userEmail: event.target.value })}
              placeholder={
                scope === 'local' && config?.userEmail.global
                  ? t('repoConfig.emailPlaceholderLocal', {
                      value: config.userEmail.global,
                    })
                  : t('repoConfig.emailPlaceholderGlobal')
              }
              aria-label={t('repoConfig.emailLabel')}
              className="type-meta-mono focus-ring h-9 w-full rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] px-3 text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)] transition-[border-color] duration-150 hover:border-[var(--border-hover)] sm:w-64"
            />
          </SettingRow>
        </SettingCard>
      </div>

      {/* WORKFLOW */}
      <div>
        <SectionHeader eyebrow="WORKFLOW" title={t('repoConfig.workflowSection')} />
        <SettingCard className="rounded-[var(--radius-subpanel)]">
          <SettingRow
            label={renderFieldLabel('pullRebase', t('repoConfig.pullRebaseLabel'))}
            description={t('repoConfig.pullRebaseDesc')}
          >
            <Select
              value={values.pullRebase}
              options={pullRebaseOptions}
              ariaLabel={t('repoConfig.pullRebaseLabel')}
              disabled={disabled}
              onChange={(next) => onChange({ ...values, pullRebase: next })}
              className="w-full sm:w-56"
            />
          </SettingRow>

          <CardDivider inset />

          <SettingRow
            label={renderFieldLabel('coreAutocrlf', t('repoConfig.autocrlfLabel'))}
            description={t('repoConfig.autocrlfDesc')}
          >
            <Select
              value={values.coreAutocrlf}
              options={autocrlfOptions}
              ariaLabel={t('repoConfig.autocrlfLabel')}
              disabled={disabled}
              onChange={(next) => onChange({ ...values, coreAutocrlf: next })}
              className="w-full sm:w-56"
            />
          </SettingRow>
        </SettingCard>
      </div>

      {/* SIGNING */}
      <div>
        <SectionHeader eyebrow="SIGNING" title={t('repoConfig.signingSection')} />
        <SettingCard className="rounded-[var(--radius-subpanel)]">
          <SettingRow
            label={renderFieldLabel('commitGpgsign', t('repoConfig.gpgsignLabel'))}
            description={signingMeta}
          >
            <Select
              value={values.commitGpgsign}
              options={gpgsignOptions}
              ariaLabel={t('repoConfig.gpgsignLabel')}
              disabled={disabled}
              onChange={(next) => onChange({ ...values, commitGpgsign: next })}
              className="w-full sm:w-56"
            />
          </SettingRow>

          {signingKeyMissing && (
            <div className="mx-5 mb-4 space-y-2.5 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] p-3.5">
              <div className="flex items-start gap-2.5">
                <AlertTriangle
                  aria-hidden="true"
                  className="mt-0.5 h-4 w-4 shrink-0 text-[var(--warning)]"
                  strokeWidth={1.75}
                />
                <div className="min-w-0 space-y-1">
                  <p className="type-compact-medium text-[var(--text-primary)]">
                    {t('repoConfig.signingMissingTitle')}
                  </p>
                  <p className="type-meta text-[var(--text-secondary)]">
                    {t('repoConfig.signingMissingDesc')}
                  </p>
                </div>
              </div>

              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <code className="type-meta-mono block min-w-0 flex-1 overflow-x-auto rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5 text-[var(--text-secondary)]">
                  {SSH_SIGNING_SETUP_COMMAND}
                </code>
                <Button
                  variant="secondary"
                  size="sm"
                  leftIcon={
                    copiedCmd ? (
                      <Check
                        className="h-3.5 w-3.5 text-[var(--success)]"
                        strokeWidth={1.85}
                      />
                    ) : (
                      <Copy className="h-3.5 w-3.5" strokeWidth={1.65} />
                    )
                  }
                  onClick={() => void handleCopySigningCmd()}
                >
                  {t('repoConfig.copySigningCmd')}
                </Button>
              </div>
            </div>
          )}
        </SettingCard>
      </div>
    </div>
  )
}
