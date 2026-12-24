import { useEffect, useState } from 'react'
import { Check, FolderSync, Plus, X } from 'lucide-react'
import { Button, CardDivider, Dialog, SettingCard, SettingRow, Switch } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import type { RepoRunInspection } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { resolveEffectiveSyncFiles, type RepoRunPreference } from './run-config'

export interface RunSettingsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  inspection: RepoRunInspection | null
  pref: RepoRunPreference
  isLinkedWorktree: boolean
  onSave: (next: RepoRunPreference) => Promise<void>
  onSyncNow: (files: string[]) => Promise<void>
}

export function RunSettingsDialog({
  open,
  onOpenChange,
  inspection,
  pref,
  isLinkedWorktree,
  onSave,
  onSyncNow,
}: RunSettingsDialogProps) {
  const { t } = useI18n()
  const [syncFiles, setSyncFiles] = useState<string[]>([])
  const [newFileInput, setNewFileInput] = useState('')
  const [pathError, setPathError] = useState<string | null>(null)
  const [autoInstallDeps, setAutoInstallDeps] = useState(true)
  const [useSharedCache, setUseSharedCache] = useState(true)
  const [customCommand, setCustomCommand] = useState('')
  const [syncing, setSyncing] = useState(false)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open) return
    setSyncFiles(resolveEffectiveSyncFiles(inspection, pref))
    setAutoInstallDeps(pref.autoInstallDeps ?? true)
    setUseSharedCache(pref.useSharedCache ?? true)
    setCustomCommand(pref.customCommand ?? '')
    setNewFileInput('')
    setPathError(null)
  }, [open, inspection, pref])

  const allCandidates = Array.from(
    new Set([...(inspection?.suggestedSyncFiles ?? []), ...syncFiles]),
  )

  const toggleSyncFile = (rel: string) => {
    setSyncFiles((prev) =>
      prev.includes(rel) ? prev.filter((item) => item !== rel) : [...prev, rel],
    )
  }

  const handleAddSyncFile = () => {
    const cleaned = newFileInput.trim().replace(/\\/g, '/')
    if (
      !cleaned ||
      cleaned.startsWith('/') ||
      cleaned.startsWith('~') ||
      cleaned.split('/').some((seg) => seg === '..')
    ) {
      setPathError(t('runner.settings.syncPathInvalid'))
      return
    }
    setPathError(null)
    if (!syncFiles.includes(cleaned)) {
      setSyncFiles((prev) => [...prev, cleaned])
    }
    setNewFileInput('')
  }

  const handleSyncNow = async () => {
    if (syncFiles.length === 0) return
    setSyncing(true)
    try {
      await onSyncNow(syncFiles)
    } finally {
      setSyncing(false)
    }
  }

  const handleSave = async () => {
    setSaving(true)
    try {
      await onSave({
        ...pref,
        syncFiles,
        syncFilesConfigured: true,
        autoInstallDeps,
        useSharedCache,
        customCommand: customCommand.trim(),
      })
      onOpenChange(false)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!saving && !syncing) onOpenChange(next)
      }}
      title={t('runner.settings.title')}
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
            onClick={() => void handleSave()}
          >
            {t('ui.confirm')}
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="type-compact-medium text-[var(--text-primary)]">
                {t('runner.settings.syncTitle')}
              </h3>
              <p className="type-meta text-[var(--text-tertiary)]">
                {t('runner.settings.syncDesc')}
              </p>
            </div>
            {isLinkedWorktree && (
              <Button
                variant="secondary"
                size="sm"
                isLoading={syncing}
                disabled={syncFiles.length === 0}
                leftIcon={<FolderSync className="h-3.5 w-3.5" strokeWidth={1.65} />}
                onClick={() => void handleSyncNow()}
              >
                {t('runner.settings.syncNow')}
              </Button>
            )}
          </div>

          <SettingCard className="rounded-[var(--radius-subpanel)]">
            {allCandidates.length === 0 ? (
              <div className="type-meta px-4 py-3 text-[var(--text-tertiary)]">
                {t('runner.settings.syncEmpty')}
              </div>
            ) : (
              allCandidates.map((rel, idx) => {
                const checked = syncFiles.includes(rel)
                const isPreset = inspection?.suggestedSyncFiles.includes(rel)
                return (
                  <div key={rel}>
                    {idx > 0 && <CardDivider inset />}
                    <div className="flex h-11 items-center justify-between gap-3 px-4 transition-[background-color] duration-150 hover:bg-[var(--surface-hover)]">
                      <button
                        type="button"
                        role="checkbox"
                        aria-checked={checked}
                        onClick={() => toggleSyncFile(rel)}
                        className="focus-ring flex min-w-0 flex-1 items-center gap-2.5 text-left cursor-pointer"
                      >
                        <span
                          aria-hidden="true"
                          className={cn(
                            'inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[var(--radius-xs)] border transition-[background-color,border-color] duration-150',
                            checked
                              ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]'
                              : 'border-[var(--border-hover)] bg-[var(--surface)]',
                          )}
                        >
                          {checked && <Check className="h-3 w-3" strokeWidth={2.2} />}
                        </span>
                        <span className="type-meta-mono truncate text-[var(--text-primary)]">
                          {rel}
                        </span>
                      </button>
                      {!isPreset && (
                        <button
                          type="button"
                          aria-label={rel}
                          onClick={() =>
                            setSyncFiles((prev) => prev.filter((item) => item !== rel))
                          }
                          className="focus-ring inline-flex h-7 w-7 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] hover:bg-[var(--selected)] hover:text-[var(--text-primary)] cursor-pointer"
                        >
                          <X className="h-3.5 w-3.5" strokeWidth={1.65} />
                        </button>
                      )}
                    </div>
                  </div>
                )
              })
            )}

            <CardDivider inset />
            <div className="space-y-1.5 p-3">
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={newFileInput}
                  onChange={(e) => {
                    setNewFileInput(e.target.value)
                    if (pathError) setPathError(null)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      handleAddSyncFile()
                    }
                  }}
                  placeholder={t('runner.settings.syncPlaceholder')}
                  className="type-meta-mono focus-ring h-9 min-w-0 flex-1 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-quaternary)] focus:border-[var(--border-hover)]"
                />
                <Button
                  variant="secondary"
                  size="md"
                  leftIcon={<Plus className="h-3.5 w-3.5" strokeWidth={1.75} />}
                  onClick={handleAddSyncFile}
                >
                  {t('runner.settings.syncAdd')}
                </Button>
              </div>
              {pathError && (
                <p className="type-meta text-[var(--danger)]">{pathError}</p>
              )}
            </div>
          </SettingCard>
        </div>

        <div className="space-y-2">
          <h3 className="type-compact-medium text-[var(--text-primary)]">
            {t('runner.settings.buildTitle')}
          </h3>
          <SettingCard className="rounded-[var(--radius-subpanel)]">
            <SettingRow
              label={t('runner.settings.autoDepsLabel')}
              description={t('runner.settings.autoDepsDesc')}
            >
              <Switch
                checked={autoInstallDeps}
                onCheckedChange={setAutoInstallDeps}
                aria-label={t('runner.settings.autoDepsLabel')}
              />
            </SettingRow>

            <CardDivider inset />

            <SettingRow
              label={t('runner.settings.sharedCacheLabel')}
              description={t('runner.settings.sharedCacheDesc')}
            >
              <Switch
                checked={useSharedCache}
                onCheckedChange={setUseSharedCache}
                aria-label={t('runner.settings.sharedCacheLabel')}
              />
            </SettingRow>
          </SettingCard>
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="runner-custom-cmd"
            className="type-compact-medium block text-[var(--text-primary)]"
          >
            {t('runner.settings.customCmdTitle')}
          </label>
          <p className="type-meta text-[var(--text-tertiary)]">
            {t('runner.settings.customCmdDesc')}
          </p>
          <input
            id="runner-custom-cmd"
            type="text"
            value={customCommand}
            onChange={(e) => setCustomCommand(e.target.value)}
            placeholder={t('runner.settings.customCmdPlaceholder')}
            spellCheck={false}
            className="type-meta-mono focus-ring h-9 w-full rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-quaternary)] focus:border-[var(--border-hover)]"
          />
        </div>
      </div>
    </Dialog>
  )
}
