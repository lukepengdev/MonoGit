import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, ArrowUpRight, RotateCcw } from 'lucide-react'
import { Button, CapsuleBadge, Dialog, useToast } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import {
  formatInvokeError,
  repoGitConfigGet,
  repoGitConfigSet,
  type RepoGitConfig,
} from '@/lib/tauri'
import { GitConfigForm } from './GitConfigForm'
import {
  buildUpdateConfigRequest,
  countDirtyConfigFields,
  countLocalOverrides,
  EMPTY_CONFIG_FORM_VALUES,
  extractFormValuesForScope,
  type EditableConfigKey,
  type RepoConfigFormValues,
} from './repo-config-helpers'

export interface RepoGitConfigDialogProps {
  open: boolean
  repoPath: string | null
  repoName?: string
  onOpenChange: (open: boolean) => void
  onOpenGlobalGitConfig?: () => void
  onSaved?: (config: RepoGitConfig, repoPath: string) => void
}

/**
 * 聚焦式仓库 Git 配置弹窗（.git/config）：
 * 专注管理当前仓库的覆写配置，支持单字段「恢复继承」、全部重置、实时作者预览，
 * 以及跳往全局配置（「设置 → Git」）时的未保存更改拦截。
 */
export function RepoGitConfigDialog({
  open,
  repoPath,
  repoName,
  onOpenChange,
  onOpenGlobalGitConfig,
  onSaved,
}: RepoGitConfigDialogProps) {
  const { t } = useI18n()
  const { toast } = useToast()

  const trimmedRepoPath = repoPath?.trim() ?? ''
  const hasRepo = trimmedRepoPath.length > 0

  const [config, setConfig] = useState<RepoGitConfig | null>(null)
  const [initialValues, setInitialValues] = useState<RepoConfigFormValues>(
    EMPTY_CONFIG_FORM_VALUES,
  )
  const [values, setValues] = useState<RepoConfigFormValues>(EMPTY_CONFIG_FORM_VALUES)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [dirtyGuardOpen, setDirtyGuardOpen] = useState(false)
  const loadedRepoPathRef = useRef<string | null>(null)

  useEffect(() => {
    setDirtyGuardOpen(false)
    if (!open || !trimmedRepoPath) {
      return
    }
    let active = true
    if (loadedRepoPathRef.current !== trimmedRepoPath) {
      setConfig(null)
      setInitialValues(EMPTY_CONFIG_FORM_VALUES)
      setValues(EMPTY_CONFIG_FORM_VALUES)
    }
    setLoading(true)

    void repoGitConfigGet(trimmedRepoPath)
      .then((res) => {
        if (!active) return
        loadedRepoPathRef.current = trimmedRepoPath
        setConfig(res)
        const next = extractFormValuesForScope(res, 'local')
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
  }, [open, trimmedRepoPath, t, toast])

  const dirtyCount = useMemo(
    () => countDirtyConfigFields(initialValues, values),
    [initialValues, values],
  )
  const overrideCount = useMemo(() => countLocalOverrides(values), [values])

  const persistChanges = async (afterSave?: () => void) => {
    if (!hasRepo || dirtyCount === 0) {
      onOpenChange(false)
      afterSave?.()
      return
    }
    const req = buildUpdateConfigRequest('local', initialValues, values)
    if (!req) {
      onOpenChange(false)
      afterSave?.()
      return
    }
    setSaving(true)
    try {
      const updated = await repoGitConfigSet(trimmedRepoPath, req)
      setConfig(updated)
      const next = extractFormValuesForScope(updated, 'local')
      setInitialValues(next)
      setValues(next)
      setDirtyGuardOpen(false)
      toast({
        title: t('repoConfig.savedToast'),
        variant: 'success',
        duration: 2400,
      })
      onSaved?.(updated, trimmedRepoPath)
      onOpenChange(false)
      afterSave?.()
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

  const handleResetField = (field: EditableConfigKey) => {
    setValues((prev) => ({ ...prev, [field]: '' }))
  }

  const handleResetAll = () => {
    setValues(EMPTY_CONFIG_FORM_VALUES)
  }

  const handleTryEditGlobal = () => {
    if (!onOpenGlobalGitConfig) return
    if (dirtyCount > 0) {
      setDirtyGuardOpen(true)
      return
    }
    onOpenChange(false)
    onOpenGlobalGitConfig()
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!saving) onOpenChange(next)
      }}
      title={repoName ? `${t('repoConfig.title')} · ${repoName}` : t('repoConfig.title')}
      description={trimmedRepoPath ? `${trimmedRepoPath}/.git/config` : undefined}
      size="lg"
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-3">
          <span className="type-meta text-[var(--text-tertiary)]">
            {dirtyCount > 0
              ? t('repoConfig.dirtySummary', { count: dirtyCount })
              : overrideCount > 0
                ? t('repoConfig.overrideCountBadge', { count: overrideCount })
                : t('repoConfig.inheritAllBadge')}
          </span>
          <div className="flex items-center gap-2">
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
              disabled={loading || dirtyCount === 0 || !hasRepo}
              onClick={() => void persistChanges()}
            >
              {dirtyCount > 0
                ? t('repoConfig.saveActionCount', { count: dirtyCount })
                : t('repoConfig.saveAction')}
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        {/* 顶部工具条：覆写计数 + 重置全部 + 跳转全局设置 */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <CapsuleBadge variant={overrideCount > 0 ? 'info' : 'subtle'}>
              {overrideCount > 0
                ? t('repoConfig.overrideCountBadge', { count: overrideCount })
                : t('repoConfig.inheritAllBadge')}
            </CapsuleBadge>
            <Button
              variant="secondary"
              size="sm"
              disabled={loading || saving || overrideCount === 0 || !hasRepo}
              leftIcon={<RotateCcw className="h-3.5 w-3.5" strokeWidth={1.65} />}
              onClick={handleResetAll}
            >
              {t('repoConfig.resetAllAction')}
            </Button>
          </div>

          {onOpenGlobalGitConfig && (
            <Button
              variant="ghost"
              size="sm"
              disabled={saving}
              onClick={handleTryEditGlobal}
            >
              <span className="inline-flex items-center gap-1">
                <span>{t('repoConfig.editGlobalLink')}</span>
                <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.65} />
              </span>
            </Button>
          )}
        </div>

        {/* 未保存跳往全局配置时的就地三选一拦截 */}
        {dirtyGuardOpen && dirtyCount > 0 && onOpenGlobalGitConfig && (
          <div className="flex flex-col gap-3 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] p-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-2.5">
              <AlertTriangle
                aria-hidden="true"
                className="mt-0.5 h-4 w-4 shrink-0 text-[var(--warning)]"
                strokeWidth={1.75}
              />
              <div className="min-w-0 space-y-0.5">
                <p className="type-compact-medium text-[var(--text-primary)]">
                  {t('repoConfig.unsavedGuardTitle', { count: dirtyCount })}
                </p>
                <p className="type-meta text-[var(--text-secondary)]">
                  {t('repoConfig.unsavedGuardDesc')}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
              <Button
                variant="ghost"
                size="sm"
                disabled={saving}
                onClick={() => setDirtyGuardOpen(false)}
              >
                {t('repoConfig.guardContinue')}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={saving}
                onClick={() => {
                  setDirtyGuardOpen(false)
                  onOpenChange(false)
                  onOpenGlobalGitConfig()
                }}
              >
                {t('repoConfig.guardDiscardAndGo')}
              </Button>
              <Button
                variant="primary"
                size="sm"
                isLoading={saving}
                onClick={() => void persistChanges(onOpenGlobalGitConfig)}
              >
                {t('repoConfig.guardSaveAndGo')}
              </Button>
            </div>
          </div>
        )}

        <GitConfigForm
          scope="local"
          config={config}
          values={values}
          disabled={saving || !hasRepo}
          loading={loading && !config}
          onChange={setValues}
          onResetField={handleResetField}
        />
      </div>
    </Dialog>
  )
}
