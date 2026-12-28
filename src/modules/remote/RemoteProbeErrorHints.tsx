import { useI18n } from '@/lib/i18n'
import type { RemoteErrorKind } from '@/lib/tauri'

export interface RemoteProbeErrorHintsProps {
  errorKind: RemoteErrorKind | null | undefined
}

/**
 * 远程仓库探测/克隆失败时的 SSH 诊断提示（主机指纹未信任 / 私钥鉴权被拒）。
 */
export function RemoteProbeErrorHints({ errorKind }: RemoteProbeErrorHintsProps) {
  const { t } = useI18n()

  if (errorKind === 'host-key-unverified') {
    return (
      <p className="type-meta text-[var(--text-secondary)]">
        {t('remote.error.hostKeyHint')}
      </p>
    )
  }

  if (errorKind === 'ssh-key-rejected') {
    return (
      <p className="type-meta text-[var(--text-secondary)]">
        {t('remote.error.sshKeyHint')}
      </p>
    )
  }

  return null
}
