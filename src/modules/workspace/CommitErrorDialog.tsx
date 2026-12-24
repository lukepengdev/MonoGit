import { useMemo, useRef, useState } from 'react'
import { Check, Copy, ShieldAlert } from 'lucide-react'
import { Button, CapsuleBadge, Dialog, Eyebrow, useToast } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { copyText, formatInvokeError, type CommitErrorPayload } from '@/lib/tauri'
import { formatCombinedCommitLogs, shouldShowBypassRetry } from './commit-error-helpers'
import { isAuthorIdentityErrorMessage } from './repo-config-helpers'

export interface CommitErrorDialogState {
  detail: CommitErrorPayload
  message: string
  isAmend: boolean
}

export interface CommitErrorDialogProps {
  state: CommitErrorDialogState | null
  retrying: boolean
  onClose: () => void
  onRetryNoVerify: (message: string, isAmend: boolean) => Promise<void>
  onOpenGlobalGitConfig?: () => void
  onOpenRepoGitConfig?: () => void
}

/**
 * 提交 / Hook 失败完整诊断日志弹窗：
 * 展示退出码与脱色后的 stdout + stderr，支持一键复制日志、按需 `--no-verify` 重试，
 * 并在检测到缺失提交身份错误时提供全局 / 仓库配置双路径快捷引导。
 */
export function CommitErrorDialog({
  state,
  retrying,
  onClose,
  onRetryNoVerify,
  onOpenGlobalGitConfig,
  onOpenRepoGitConfig,
}: CommitErrorDialogProps) {
  const { t } = useI18n()
  const { toast } = useToast()
  const closeRef = useRef<HTMLButtonElement>(null)
  const [copied, setCopied] = useState(false)

  const lastStateRef = useRef<CommitErrorDialogState | null>(null)
  if (state) {
    lastStateRef.current = state
  }
  const display = state ?? lastStateRef.current

  const combinedLog = useMemo(
    () => (display ? formatCombinedCommitLogs(display.detail) : ''),
    [display],
  )
  const canRetryBypass = shouldShowBypassRetry(display?.detail ?? null)
  const isIdentityError = useMemo(
    () =>
      Boolean(
        display &&
          isAuthorIdentityErrorMessage(`${display.detail.summary}\n${combinedLog}`),
      ),
    [combinedLog, display],
  )

  const handleCopy = async () => {
    if (!combinedLog) return
    try {
      await copyText(combinedLog)
      setCopied(true)
      toast({
        title: t('commitError.copiedToast'),
        variant: 'success',
        duration: 2200,
      })
      window.setTimeout(() => setCopied(false), 1600)
    } catch (err) {
      toast({
        title: t('error.actionFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    }
  }

  return (
    <Dialog
      open={state !== null}
      onOpenChange={(next) => {
        if (!next && !retrying) onClose()
      }}
      title={
        display?.detail.isHookError
          ? t('commitError.titleHook')
          : t('commitError.titleGeneric')
      }
      description={display?.detail.summary}
      size="lg"
      initialFocusRef={closeRef}
      footer={
        <>
          <Button
            ref={closeRef}
            variant="secondary"
            size="md"
            disabled={retrying}
            onClick={onClose}
          >
            {t('commitError.closeModify')}
          </Button>
          {isIdentityError && state && onOpenRepoGitConfig && (
            <Button
              variant="secondary"
              size="md"
              disabled={retrying}
              onClick={onOpenRepoGitConfig}
            >
              {t('commitError.configureLocalIdentity')}
            </Button>
          )}
          {isIdentityError && state && onOpenGlobalGitConfig && (
            <Button
              variant="primary"
              size="md"
              disabled={retrying}
              onClick={onOpenGlobalGitConfig}
            >
              {t('commitError.configureGlobalIdentity')}
            </Button>
          )}
          {canRetryBypass && state && (
            <Button
              variant="destructive"
              size="md"
              isLoading={retrying}
              leftIcon={<ShieldAlert className="h-3.5 w-3.5" strokeWidth={1.75} />}
              onClick={() => void onRetryNoVerify(state.message, state.isAmend)}
            >
              {t('commitError.retryNoVerify')}
            </Button>
          )}
        </>
      }
    >
      {display && (
        <div className="space-y-4">
          <div className="overflow-hidden rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)]">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3.5 py-2.5">
              <div className="flex items-center gap-2">
                <Eyebrow>{t('commitError.outputLabel')}</Eyebrow>
                {display.detail.exitCode !== null && (
                  <CapsuleBadge variant="danger" mono>
                    {t('commitError.exitCode', { code: display.detail.exitCode })}
                  </CapsuleBadge>
                )}
              </div>

              <Button
                variant="secondary"
                size="sm"
                leftIcon={
                  copied ? (
                    <Check className="h-3.5 w-3.5 text-[var(--success)]" strokeWidth={1.75} />
                  ) : (
                    <Copy className="h-3.5 w-3.5" strokeWidth={1.65} />
                  )
                }
                onClick={() => void handleCopy()}
              >
                {t('commitError.copyLog')}
              </Button>
            </div>

            <pre className="type-code max-h-[300px] overflow-auto overscroll-contain p-3.5 whitespace-pre-wrap break-words text-[var(--text-primary)]">
              {combinedLog}
            </pre>
          </div>

          <p className="type-compact text-[var(--text-secondary)]">
            {t('commitError.hint')}
          </p>
        </div>
      )}
    </Dialog>
  )
}
