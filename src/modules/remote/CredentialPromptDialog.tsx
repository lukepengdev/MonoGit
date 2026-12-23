import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Eye, EyeOff, KeyRound } from 'lucide-react'
import { Button, CapsuleBadge, Dialog, Eyebrow } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import type { RemoteAuthInput } from '@/lib/tauri'

export interface CredentialPromptRequest {
  host: string
  reason?: string | null
  suggestedUsername?: string
}

export interface CredentialPromptDialogProps {
  request: CredentialPromptRequest | null
  onCancel: () => void
  onSubmit: (auth: RemoteAuthInput) => void
}

/**
 * Mono 2.0 HTTPS 私有仓库一次性凭据弹窗（方案 2A）：
 * 凭据仅在内存短暂驻留并通过零持久化环境变量注入本次 Git 子进程；
 * 仅当用户主动勾选后才交由 `git credential approve` 存入系统钥匙串。
 */
export function CredentialPromptDialog({
  request,
  onCancel,
  onSubmit,
}: CredentialPromptDialogProps) {
  const { t } = useI18n()
  const usernameRef = useRef<HTMLInputElement>(null)
  const secretRef = useRef<HTMLInputElement>(null)

  const [username, setUsername] = useState('')
  const [secret, setSecret] = useState('')
  const [showSecret, setShowSecret] = useState(false)
  const [saveToKeychain, setSaveToKeychain] = useState(true)

  useEffect(() => {
    if (request) {
      setUsername(request.suggestedUsername ?? '')
      setSecret('')
      setShowSecret(false)
      setSaveToKeychain(true)
    } else {
      setSecret('')
      setShowSecret(false)
    }
  }, [request])

  const canSubmit = secret.length > 0

  const handleClose = () => {
    setSecret('')
    setShowSecret(false)
    onCancel()
  }

  const handleSubmit = (event?: FormEvent) => {
    event?.preventDefault()
    if (!canSubmit) return
    const payload: RemoteAuthInput = {
      username: username.trim(),
      secret,
      saveToKeychain,
    }
    setSecret('')
    setShowSecret(false)
    onSubmit(payload)
  }

  return (
    <Dialog
      open={request !== null}
      onOpenChange={(next) => {
        if (!next) handleClose()
      }}
      title={t('remote.auth.title')}
      description={t('remote.auth.desc')}
      size="sm"
      initialFocusRef={request?.suggestedUsername ? secretRef : usernameRef}
      footer={
        <>
          <Button variant="secondary" size="md" onClick={handleClose}>
            {t('ui.cancel')}
          </Button>
          <Button
            type="submit"
            form="remote-credential-form"
            variant="primary"
            size="md"
            disabled={!canSubmit}
            leftIcon={<KeyRound className="h-3.5 w-3.5" strokeWidth={1.75} />}
          >
            {t('remote.auth.submit')}
          </Button>
        </>
      }
    >
      <form id="remote-credential-form" onSubmit={handleSubmit} className="space-y-4">
        <div className="flex min-h-[44px] items-center justify-between gap-3 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3.5 py-2">
          <span className="type-compact-medium text-[var(--text-secondary)]">
            {t('remote.auth.hostLabel')}
          </span>
          <CapsuleBadge variant="subtle" mono>
            {request?.host || 'https'}
          </CapsuleBadge>
        </div>

        {request?.reason && (
          <div className="space-y-1 rounded-[var(--radius-control)] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3.5 py-2.5">
            <Eyebrow className="text-[var(--danger)]">AUTH</Eyebrow>
            <p className="type-meta break-words text-[var(--text-primary)]">
              {request.reason}
            </p>
          </div>
        )}

        <div className="space-y-1.5">
          <label
            htmlFor="remote-auth-username"
            className="type-compact-medium block text-[var(--text-secondary)]"
          >
            {t('remote.auth.usernameLabel')}
          </label>
          <input
            ref={usernameRef}
            id="remote-auth-username"
            type="text"
            value={username}
            autoComplete="username"
            onChange={(event) => setUsername(event.target.value)}
            placeholder={t('remote.auth.usernamePlaceholder')}
            className="type-body focus-ring h-9 w-full rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 font-mono text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-quaternary)] focus:border-[var(--border-hover)]"
          />
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="remote-auth-secret"
            className="type-compact-medium block text-[var(--text-secondary)]"
          >
            {t('remote.auth.secretLabel')}
          </label>
          <div className="relative flex items-center">
            <input
              ref={secretRef}
              id="remote-auth-secret"
              type={showSecret ? 'text' : 'password'}
              value={secret}
              autoComplete="current-password"
              onChange={(event) => setSecret(event.target.value)}
              placeholder={t('remote.auth.secretPlaceholder')}
              className="type-body focus-ring h-9 w-full rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] pl-3 pr-10 font-mono text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-quaternary)] focus:border-[var(--border-hover)]"
            />
            <button
              type="button"
              onClick={() => setShowSecret((prev) => !prev)}
              aria-label={
                showSecret
                  ? t('remote.auth.hideSecretAria')
                  : t('remote.auth.showSecretAria')
              }
              className="focus-ring absolute right-1.5 inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
            >
              {showSecret ? (
                <EyeOff className="h-3.5 w-3.5" strokeWidth={1.75} />
              ) : (
                <Eye className="h-3.5 w-3.5" strokeWidth={1.75} />
              )}
            </button>
          </div>
        </div>

        <label className="type-compact flex cursor-pointer items-center gap-2.5 text-[var(--text-primary)]">
          <input
            type="checkbox"
            checked={saveToKeychain}
            onChange={(event) => setSaveToKeychain(event.target.checked)}
            className="h-4 w-4 shrink-0 cursor-pointer accent-[var(--accent)]"
          />
          <span>{t('remote.auth.saveKeychainLabel')}</span>
        </label>

        <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3.5 py-2.5">
          <Eyebrow>NOTE</Eyebrow>
          <p className="type-meta text-[var(--text-tertiary)]">
            {t('remote.auth.securityNote')}
          </p>
        </div>
      </form>
    </Dialog>
  )
}
