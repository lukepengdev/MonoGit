import { useEffect, useMemo, useState } from 'react'
import {
  Button,
  CapsuleBadge,
  CardDivider,
  Dialog,
  SectionHeader,
  Select,
  SettingCard,
  SettingRow,
  useToast,
  type CapsuleBadgeVariant,
  type SelectOption,
} from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import {
  formatInvokeError,
  repoGitConfigGet,
  repoGitConfigSet,
  type ConfigValueDetail,
  type RepoGitConfig,
} from '@/lib/tauri'
import { cn } from '@/lib/utils'
import {
  buildUpdateConfigRequest,
  extractFormValuesForScope,
  isConfigFormDirty,
  looksLikeValidEmail,
  type RepoConfigFormValues,
  type RepoConfigScope,
} from './repo-config-helpers'

export interface RepoGitConfigDialogProps {
  open: boolean
  repoPath: string | null
  repoName?: string
  initialScope?: RepoConfigScope
  onOpenChange: (open: boolean) => void
  onSaved?: (config: RepoGitConfig) => void
}

function sourceBadgeVariant(source: ConfigValueDetail['source']): CapsuleBadgeVariant {
  switch (source) {
    case 'local':
      return 'info'
    case 'global':
      return 'subtle'
    case 'system':
      return 'subtle'
    default:
      return 'subtle'
  }
}

/**
 * 仓库级 / 全局 Git 配置弹窗：
 * 支持当前仓库 (.git/config) 与全局默认 (~/.gitconfig) 切换，展示来源徽章与生效值，并支持一键恢复继承全局。
 */
export function RepoGitConfigDialog({
  open,
  repoPath,
  repoName,
  initialScope = 'local',
  onOpenChange,
  onSaved,
}: RepoGitConfigDialogProps) {
  const { t } = useI18n()
  const { toast } = useToast()

  const hasRepo = Boolean(repoPath?.trim())
  const effectiveInitialScope: RepoConfigScope = hasRepo ? initialScope : 'global'

  const [scope, setScope] = useState<RepoConfigScope>(effectiveInitialScope)
  const [config, setConfig] = useState<RepoGitConfig | null>(null)
  const [initialValues, setInitialValues] = useState<RepoConfigFormValues>({
    userName: '',
    userEmail: '',
    pullRebase: '',
    coreAutocrlf: '',
    commitGpgsign: '',
  })
  const [values, setValues] = useState<RepoConfigFormValues>(initialValues)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open) return
    let active = true
    setScope(effectiveInitialScope)
    setLoading(true)

    void repoGitConfigGet(repoPath ?? '')
      .then((res) => {
        if (!active) return
        setConfig(res)
        const next = extractFormValuesForScope(res, effectiveInitialScope)
        setInitialValues(next)
        setValues(next)
      })
      .catch((err) => {
        if (active) {
          toast({
            title: t('error.actionFailed'),
            description: formatInvokeError(err),
            variant: 'danger',
          })
        }
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    return () => {
      active = false
    }
  }, [effectiveInitialScope, open, repoPath, t, toast])

  const handleSwitchScope = (nextScope: RepoConfigScope) => {
    if (nextScope === 'local' && !hasRepo) return
    setScope(nextScope)
    if (config) {
      const next = extractFormValuesForScope(config, nextScope)
      setInitialValues(next)
      setValues(next)
    }
  }

  const dirty = useMemo(
    () => isConfigFormDirty(initialValues, values),
    [initialValues, values],
  )
  const emailLooksValid = useMemo(
    () => looksLikeValidEmail(values.userEmail),
    [values.userEmail],
  )

  const inheritLabel = (globalVal: string | null | undefined) =>
    globalVal
      ? t('repoConfig.inheritOption', { value: globalVal })
      : t('repoConfig.inheritOptionUnset')

  const pullRebaseOptions = useMemo<SelectOption[]>(
    () => [
      { value: '', label: inheritLabel(config?.pullRebase.global) },
      { value: 'false', label: t('repoConfig.pullRebase.false') },
      { value: 'true', label: t('repoConfig.pullRebase.true') },
      { value: 'merges', label: t('repoConfig.pullRebase.merges') },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [config?.pullRebase.global, t],
  )

  const autocrlfOptions = useMemo<SelectOption[]>(
    () => [
      { value: '', label: inheritLabel(config?.coreAutocrlf.global) },
      { value: 'false', label: t('repoConfig.autocrlf.false') },
      { value: 'input', label: t('repoConfig.autocrlf.input') },
      { value: 'true', label: t('repoConfig.autocrlf.true') },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [config?.coreAutocrlf.global, t],
  )

  const gpgsignOptions = useMemo<SelectOption[]>(
    () => [
      { value: '', label: inheritLabel(config?.commitGpgsign.global) },
      { value: 'true', label: t('repoConfig.gpgsign.true') },
      { value: 'false', label: t('repoConfig.gpgsign.false') },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [config?.commitGpgsign.global, t],
  )

  const handleSave = async () => {
    if ((scope === 'local' && !hasRepo) || !dirty) {
      onOpenChange(false)
      return
    }
    const req = buildUpdateConfigRequest(scope, initialValues, values)
    if (!req) {
      onOpenChange(false)
      return
    }
    setSaving(true)
    try {
      const updated = await repoGitConfigSet(repoPath ?? '', req)
      setConfig(updated)
      const next = extractFormValuesForScope(updated, scope)
      setInitialValues(next)
      setValues(next)
      toast({
        title: t('repoConfig.savedToast'),
        variant: 'success',
        duration: 2400,
      })
      onSaved?.(updated)
      onOpenChange(false)
    } catch (err) {
      toast({
        title: t('error.actionFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    } finally {
      setSaving(false)
    }
  }

  const handleResetLocalIdentity = () => {
    if (scope !== 'local') {
      handleSwitchScope('local')
    }
    setValues((prev) => ({
      ...prev,
      userName: '',
      userEmail: '',
    }))
    toast({
      title: t('repoConfig.resetIdentityToast'),
      variant: 'neutral',
      duration: 2400,
    })
  }

  const renderSourceBadge = (detail: ConfigValueDetail | undefined) => {
    if (!detail) return null
    return (
      <CapsuleBadge variant={sourceBadgeVariant(detail.source)}>
        {t(`repoConfig.source.${detail.source}` as const)}
      </CapsuleBadge>
    )
  }

  const signingMeta = useMemo(() => {
    if (!config) return ''
    const key = config.userSigningkey.effective
    if (!key) return t('repoConfig.signingKeyUnset')
    return t('repoConfig.signingKeyMeta', {
      format: config.gpgFormat.effective || 'gpg',
      key,
    })
  }, [config, t])

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!saving) onOpenChange(next)
      }}
      title={repoName ? `${t('repoConfig.title')} · ${repoName}` : t('repoConfig.title')}
      description={repoPath ?? undefined}
      size="lg"
      footer={
        <>
          <Button
            variant="secondary"
            size="md"
            disabled={saving}
            onClick={() => onOpenChange(false)}
          >
            {t('ui.cancel')}
          </Button>
          <Button
            variant="primary"
            size="md"
            isLoading={saving}
            disabled={loading || !dirty || (scope === 'local' && !hasRepo)}
            onClick={() => void handleSave()}
          >
            {t('repoConfig.saveAction')}
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        {/* 作用域分段切换 */}
        <div
          role="group"
          aria-label={t('repoConfig.title')}
          className="inline-flex h-9 items-center gap-1 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] p-1"
        >
          {(['local', 'global'] as const).map((targetScope) => {
            const active = scope === targetScope
            return (
              <button
                key={targetScope}
                type="button"
                aria-pressed={active}
                disabled={saving || (targetScope === 'local' && !hasRepo)}
                onClick={() => handleSwitchScope(targetScope)}
                className={cn(
                  'type-compact focus-ring inline-flex h-7 items-center rounded-[var(--radius-sm)] px-3 cursor-pointer transition-[color,background-color,border-color] duration-150',
                  active
                    ? 'border border-[var(--border)] bg-[var(--surface)] font-medium text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                    : 'border border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                )}
              >
                {targetScope === 'local'
                  ? t('repoConfig.scopeLocal')
                  : t('repoConfig.scopeGlobal')}
              </button>
            )
          })}
        </div>

        {loading && !config ? (
          <div className="py-10 text-center type-compact text-[var(--text-tertiary)]">
            {t('repoConfig.loading')}
          </div>
        ) : (
          <>
            <div>
              <SectionHeader
                eyebrow="IDENTITY"
                title={t('repoConfig.identitySection')}
                action={
                  scope === 'local' &&
                  (values.userName.trim() !== '' || values.userEmail.trim() !== '') ? (
                    <Button variant="ghost" size="sm" onClick={handleResetLocalIdentity}>
                      {t('repoConfig.resetIdentity')}
                    </Button>
                  ) : undefined
                }
              />
              <SettingCard className="rounded-[var(--radius-subpanel)]">
                <SettingRow
                  label={
                    <span className="inline-flex flex-wrap items-center gap-2">
                      <span>{t('repoConfig.nameLabel')}</span>
                      {renderSourceBadge(config?.userName)}
                    </span>
                  }
                  description={
                    config?.userName.effective
                      ? t('repoConfig.effectiveValue', { value: config.userName.effective })
                      : t('repoConfig.effectiveUnset')
                  }
                >
                  <input
                    type="text"
                    value={values.userName}
                    disabled={saving}
                    onChange={(event) =>
                      setValues((prev) => ({ ...prev, userName: event.target.value }))
                    }
                    placeholder={
                      scope === 'local' && config?.userName.global
                        ? t('repoConfig.namePlaceholderLocal', {
                            value: config.userName.global,
                          })
                        : t('repoConfig.namePlaceholderGlobal')
                    }
                    aria-label={t('repoConfig.nameLabel')}
                    className="type-compact focus-ring h-9 w-full rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] px-3 text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)] sm:w-64"
                  />
                </SettingRow>

                <CardDivider inset />

                <SettingRow
                  label={
                    <span className="inline-flex flex-wrap items-center gap-2">
                      <span>{t('repoConfig.emailLabel')}</span>
                      {renderSourceBadge(config?.userEmail)}
                    </span>
                  }
                  description={
                    !emailLooksValid
                      ? t('repoConfig.emailWarning')
                      : config?.userEmail.effective
                        ? t('repoConfig.effectiveValue', { value: config.userEmail.effective })
                        : t('repoConfig.effectiveUnset')
                  }
                >
                  <input
                    type="email"
                    value={values.userEmail}
                    disabled={saving}
                    onChange={(event) =>
                      setValues((prev) => ({ ...prev, userEmail: event.target.value }))
                    }
                    placeholder={
                      scope === 'local' && config?.userEmail.global
                        ? t('repoConfig.emailPlaceholderLocal', {
                            value: config.userEmail.global,
                          })
                        : t('repoConfig.emailPlaceholderGlobal')
                    }
                    aria-label={t('repoConfig.emailLabel')}
                    className="type-meta-mono focus-ring h-9 w-full rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] px-3 text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)] sm:w-64"
                  />
                </SettingRow>
              </SettingCard>
            </div>

            <div>
              <SectionHeader eyebrow="WORKFLOW" title={t('repoConfig.workflowSection')} />
              <SettingCard className="rounded-[var(--radius-subpanel)]">
                <SettingRow
                  label={
                    <span className="inline-flex flex-wrap items-center gap-2">
                      <span>{t('repoConfig.pullRebaseLabel')}</span>
                      {renderSourceBadge(config?.pullRebase)}
                    </span>
                  }
                  description={t('repoConfig.pullRebaseDesc')}
                >
                  <Select
                    value={values.pullRebase}
                    options={pullRebaseOptions}
                    ariaLabel={t('repoConfig.pullRebaseLabel')}
                    disabled={saving}
                    onChange={(next) =>
                      setValues((prev) => ({ ...prev, pullRebase: next }))
                    }
                    className="w-full sm:w-56"
                  />
                </SettingRow>

                <CardDivider inset />

                <SettingRow
                  label={
                    <span className="inline-flex flex-wrap items-center gap-2">
                      <span>{t('repoConfig.autocrlfLabel')}</span>
                      {renderSourceBadge(config?.coreAutocrlf)}
                    </span>
                  }
                  description={t('repoConfig.autocrlfDesc')}
                >
                  <Select
                    value={values.coreAutocrlf}
                    options={autocrlfOptions}
                    ariaLabel={t('repoConfig.autocrlfLabel')}
                    disabled={saving}
                    onChange={(next) =>
                      setValues((prev) => ({ ...prev, coreAutocrlf: next }))
                    }
                    className="w-full sm:w-56"
                  />
                </SettingRow>
              </SettingCard>
            </div>

            <div>
              <SectionHeader eyebrow="SIGNING" title={t('repoConfig.signingSection')} />
              <SettingCard className="rounded-[var(--radius-subpanel)]">
                <SettingRow
                  label={
                    <span className="inline-flex flex-wrap items-center gap-2">
                      <span>{t('repoConfig.gpgsignLabel')}</span>
                      {renderSourceBadge(config?.commitGpgsign)}
                    </span>
                  }
                  description={signingMeta || t('repoConfig.gpgsignDesc')}
                >
                  <Select
                    value={values.commitGpgsign}
                    options={gpgsignOptions}
                    ariaLabel={t('repoConfig.gpgsignLabel')}
                    disabled={saving}
                    onChange={(next) =>
                      setValues((prev) => ({ ...prev, commitGpgsign: next }))
                    }
                    className="w-full sm:w-56"
                  />
                </SettingRow>
              </SettingCard>
            </div>
          </>
        )}
      </div>
    </Dialog>
  )
}
