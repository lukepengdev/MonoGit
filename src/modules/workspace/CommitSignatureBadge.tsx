import { Shield, ShieldAlert, ShieldCheck } from 'lucide-react'
import { CapsuleBadge, Tooltip, type CapsuleBadgeVariant } from '@/components/ui'
import { useI18n } from '@/lib/i18n'

export interface CommitSignatureBadgeProps {
  signatureStatus?: string | null
  signatureSigner?: string | null
  signatureKey?: string | null
}

function resolveSignatureMeta(status: string): {
  variant: CapsuleBadgeVariant
  labelKey:
    | 'signature.good'
    | 'signature.untrusted'
    | 'signature.bad'
    | 'signature.expired'
    | 'signature.expiredKey'
    | 'signature.revoked'
    | 'signature.noKey'
  icon: typeof ShieldCheck
} | null {
  switch (status) {
    case 'good':
      return { variant: 'success', labelKey: 'signature.good', icon: ShieldCheck }
    case 'untrusted':
      return { variant: 'subtle', labelKey: 'signature.untrusted', icon: Shield }
    case 'bad':
      return { variant: 'danger', labelKey: 'signature.bad', icon: ShieldAlert }
    case 'expired':
      return { variant: 'warning', labelKey: 'signature.expired', icon: ShieldAlert }
    case 'expired-key':
      return { variant: 'warning', labelKey: 'signature.expiredKey', icon: ShieldAlert }
    case 'revoked':
      return { variant: 'danger', labelKey: 'signature.revoked', icon: ShieldAlert }
    case 'no-key':
      return { variant: 'subtle', labelKey: 'signature.noKey', icon: Shield }
    default:
      return null
  }
}

/**
 * 提交 GPG / SSH 签名状态徽章：仅在提交包含签名时渲染，未签名提交保持留白。
 */
export function CommitSignatureBadge({
  signatureStatus,
  signatureSigner,
  signatureKey,
}: CommitSignatureBadgeProps) {
  const { t } = useI18n()
  if (!signatureStatus) return null

  const meta = resolveSignatureMeta(signatureStatus)
  if (!meta) return null

  const Icon = meta.icon
  const label = t(meta.labelKey)
  const tooltipText = signatureSigner
    ? t('signature.tooltipWithSigner', { status: label, signer: signatureSigner })
    : signatureKey
      ? t('signature.tooltipWithKey', { status: label, key: signatureKey })
      : label

  return (
    <Tooltip content={tooltipText} side="bottom">
      <span className="inline-flex">
        <CapsuleBadge variant={meta.variant}>
          <span className="inline-flex items-center gap-1">
            <Icon aria-hidden="true" className="h-3 w-3 shrink-0" strokeWidth={1.75} />
            <span>{label}</span>
          </span>
        </CapsuleBadge>
      </span>
    </Tooltip>
  )
}
