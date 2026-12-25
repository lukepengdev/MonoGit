import { useRef } from 'react'
import {
  AlertTriangle,
  ArrowUpCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  Loader2,
  RefreshCw,
} from 'lucide-react'
import { Button, CapsuleBadge, Dialog, Eyebrow } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import {
  openExternalUrl,
  type UpdateCheckResult,
  type UpdateDownloadProgress,
  type UpdateInstallResult,
} from '@/lib/tauri'
import {
  GITHUB_RELEASES_URL,
  formatDownloadProgressText,
  formatVersionTag,
  type UpdaterUiPhase,
} from './updater-helpers'

export interface UpdateDialogProps {
  open: boolean
  phase: UpdaterUiPhase
  checkResult: UpdateCheckResult | null
  progress: UpdateDownloadProgress | null
  installResult: UpdateInstallResult | null
  errorMessage: string | null
  onClose: () => void
  onRetryCheck: () => void
  onStartDownload: () => void
  onCancelDownload: () => void
  onInstallAndRelaunch: () => void
  onIgnoreVersion: () => void
}

export function UpdateDialog({
  open,
  phase,
  checkResult,
  progress,
  installResult,
  errorMessage,
  onClose,
  onRetryCheck,
  onStartDownload,
  onCancelDownload,
  onInstallAndRelaunch,
  onIgnoreVersion,
}: UpdateDialogProps) {
  const { t } = useI18n()
  const closeRef = useRef<HTMLButtonElement>(null)

  const currentTag = formatVersionTag(checkResult?.currentVersion)
  const latestTag = formatVersionTag(checkResult?.latestVersion)
  const releaseUrl = checkResult?.releaseUrl || GITHUB_RELEASES_URL

  const notes = checkResult?.notes
  const hasSections = Boolean(
    notes && (notes.added.length > 0 || notes.improved.length > 0 || notes.fixed.length > 0),
  )
  const isPluginMode = checkResult?.mode === 'plugin'

  const renderFooter = () => {
    if (phase === 'checking') {
      return (
        <Button ref={closeRef} variant="secondary" size="md" onClick={onClose}>
          {t('ui.closeDialog')}
        </Button>
      )
    }

    if (phase === 'available') {
      return (
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <Button
            ref={closeRef}
            variant="ghost"
            size="md"
            onClick={onIgnoreVersion}
          >
            {t('updater.dialog.ignoreVersion')}
          </Button>
          <div className="flex items-center gap-2">
            <Button variant="secondary" size="md" onClick={onClose}>
              {t('updater.dialog.later')}
            </Button>
            {checkResult?.downloadUrl ? (
              <Button
                variant="primary"
                size="md"
                leftIcon={<Download className="h-3.5 w-3.5" strokeWidth={1.65} />}
                onClick={onStartDownload}
              >
                {t('updater.dialog.downloadAction')}
              </Button>
            ) : (
              <Button
                variant="primary"
                size="md"
                leftIcon={<ExternalLink className="h-3.5 w-3.5" strokeWidth={1.65} />}
                onClick={() => void openExternalUrl(releaseUrl)}
              >
                {t('updater.dialog.openReleases')}
              </Button>
            )}
          </div>
        </div>
      )
    }

    if (phase === 'downloading') {
      return (
        <Button ref={closeRef} variant="secondary" size="md" onClick={onCancelDownload}>
          {t('updater.dialog.cancelDownload')}
        </Button>
      )
    }

    if (phase === 'ready') {
      return (
        <div className="flex w-full items-center justify-end gap-2">
          <Button ref={closeRef} variant="secondary" size="md" onClick={onClose}>
            {t('updater.dialog.later')}
          </Button>
          <Button
            variant="primary"
            size="md"
            leftIcon={<ArrowUpCircle className="h-3.5 w-3.5" strokeWidth={1.7} />}
            onClick={onInstallAndRelaunch}
          >
            {isPluginMode
              ? t('updater.dialog.relaunchNow')
              : t('updater.dialog.openInstallerNow')}
          </Button>
        </div>
      )
    }

    if (phase === 'error') {
      return (
        <div className="flex w-full items-center justify-between gap-2">
          <Button
            variant="secondary"
            size="md"
            leftIcon={<ExternalLink className="h-3.5 w-3.5" strokeWidth={1.65} />}
            onClick={() => void openExternalUrl(releaseUrl)}
          >
            {t('updater.dialog.openReleases')}
          </Button>
          <div className="flex items-center gap-2">
            <Button ref={closeRef} variant="secondary" size="md" onClick={onClose}>
              {t('ui.closeDialog')}
            </Button>
            <Button
              variant="primary"
              size="md"
              leftIcon={<RefreshCw className="h-3.5 w-3.5" strokeWidth={1.65} />}
              onClick={onRetryCheck}
            >
              {t('updater.dialog.retryCheck')}
            </Button>
          </div>
        </div>
      )
    }

    return (
      <Button ref={closeRef} variant="primary" size="md" onClick={onClose}>
        {t('ui.closeDialog')}
      </Button>
    )
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && phase !== 'downloading') onClose()
      }}
      title={t('updater.dialog.title')}
      description={
        phase === 'available'
          ? t('updater.dialog.availableDesc', { version: latestTag })
          : phase === 'downloading'
            ? t('updater.dialog.downloadingDesc', { version: latestTag })
            : phase === 'ready'
              ? t('updater.dialog.readyDesc', { version: latestTag })
              : phase === 'up-to-date'
                ? t('updater.dialog.upToDateDesc', { version: currentTag })
                : phase === 'error'
                  ? t('updater.dialog.errorDesc')
                  : t('updater.dialog.checkingDesc')
      }
      size="sm"
      initialFocusRef={closeRef}
      footer={renderFooter()}
    >
      {phase === 'checking' && (
        <div className="flex items-center gap-3 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-4 py-5">
          <Loader2
            aria-hidden="true"
            className="h-4 w-4 shrink-0 animate-spin text-[var(--text-secondary)] motion-reduce:animate-none"
            strokeWidth={1.75}
          />
          <span className="type-compact text-[var(--text-primary)]">
            {t('updater.dialog.checkingBody')}
          </span>
        </div>
      )}

      {phase === 'available' && checkResult && (
        <div className="space-y-3.5">
          <div className="flex items-center justify-between gap-3 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3.5 py-2.5">
            <span className="type-meta-mono text-[var(--text-secondary)]">
              {currentTag} → {latestTag}
            </span>
            <CapsuleBadge variant="info" mono>
              {latestTag}
            </CapsuleBadge>
          </div>

          {hasSections && notes ? (
            <div className="max-h-[240px] space-y-3 overflow-y-auto rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] p-3.5">
              {notes.added.length > 0 && (
                <div className="space-y-1">
                  <Eyebrow>{t('updater.notes.added')}</Eyebrow>
                  <ul className="space-y-1 pl-4 text-[var(--text-primary)]">
                    {notes.added.map((line, i) => (
                      <li key={i} className="type-compact list-disc">
                        {line}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {notes.improved.length > 0 && (
                <div className="space-y-1">
                  <Eyebrow>{t('updater.notes.improved')}</Eyebrow>
                  <ul className="space-y-1 pl-4 text-[var(--text-primary)]">
                    {notes.improved.map((line, i) => (
                      <li key={i} className="type-compact list-disc">
                        {line}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {notes.fixed.length > 0 && (
                <div className="space-y-1">
                  <Eyebrow>{t('updater.notes.fixed')}</Eyebrow>
                  <ul className="space-y-1 pl-4 text-[var(--text-primary)]">
                    {notes.fixed.map((line, i) => (
                      <li key={i} className="type-compact list-disc">
                        {line}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          ) : notes?.raw ? (
            <pre className="type-meta-mono max-h-[220px] overflow-y-auto whitespace-pre-wrap rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] p-3.5 text-[var(--text-secondary)]">
              {notes.raw}
            </pre>
          ) : null}
        </div>
      )}

      {phase === 'downloading' && (
        <div className="space-y-2.5 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="type-compact-medium text-[var(--text-primary)]">
              {progress?.phase === 'verifying'
                ? t('updater.dialog.verifyingLabel')
                : t('updater.dialog.downloadingLabel')}
            </span>
            <span className="type-meta-mono tabular-nums text-[var(--text-secondary)]">
              {formatDownloadProgressText(progress)}
            </span>
          </div>
          <div
            className="h-2 w-full overflow-hidden rounded-full bg-[var(--border)]"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progress?.percent ?? 0}
          >
            <div
              className="h-full rounded-full bg-[var(--accent)] transition-[width] duration-150"
              style={{ width: `${Math.min(100, Math.max(4, progress?.percent ?? 12))}%` }}
            />
          </div>
        </div>
      )}

      {phase === 'ready' && (
        <div className="space-y-2 rounded-[var(--radius-control)] border border-[var(--success-border)] bg-[var(--success-soft)] p-3.5">
          <div className="flex items-center gap-2 text-[var(--success)]">
            <CheckCircle2 aria-hidden="true" className="h-4 w-4 shrink-0" strokeWidth={1.75} />
            <Eyebrow className="text-[var(--success)]">READY TO INSTALL</Eyebrow>
          </div>
          <p className="type-compact text-[var(--text-primary)]">
            {installResult?.openedInstallerPath
              ? t('updater.dialog.installerOpened', {
                  path: installResult.openedInstallerPath,
                })
              : isPluginMode
                ? t('updater.dialog.readyPluginBody')
                : t('updater.dialog.readyDmgBody')}
          </p>
        </div>
      )}

      {phase === 'up-to-date' && (
        <div className="flex items-center gap-3 rounded-[var(--radius-control)] border border-[var(--success-border)] bg-[var(--success-soft)] px-4 py-4">
          <CheckCircle2
            aria-hidden="true"
            className="h-4 w-4 shrink-0 text-[var(--success)]"
            strokeWidth={1.75}
          />
          <div className="min-w-0 flex-1">
            <div className="type-compact-medium text-[var(--text-primary)]">
              {t('updater.dialog.upToDateTitle')}
            </div>
            <p className="type-meta mt-0.5 text-[var(--text-secondary)]">
              {t('updater.dialog.upToDateDesc', { version: currentTag })}
            </p>
          </div>
        </div>
      )}

      {phase === 'error' && (
        <div className="space-y-1.5 rounded-[var(--radius-control)] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3.5 py-3">
          <div className="flex items-center gap-2 text-[var(--danger)]">
            <AlertTriangle aria-hidden="true" className="h-4 w-4 shrink-0" strokeWidth={1.75} />
            <Eyebrow className="text-[var(--danger)]">UPDATE ERROR</Eyebrow>
          </div>
          <p className="type-compact text-[var(--text-primary)]">
            {errorMessage || t('updater.dialog.errorDesc')}
          </p>
        </div>
      )}
    </Dialog>
  )
}
