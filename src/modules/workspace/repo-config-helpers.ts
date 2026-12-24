import type {
  ConfigValueDetail,
  RepoGitConfig,
  UpdateRepoGitConfigRequest,
} from '@/lib/tauri'

export type RepoConfigScope = 'local' | 'global'

export interface RepoConfigFormValues {
  userName: string
  userEmail: string
  pullRebase: string
  coreAutocrlf: string
  commitGpgsign: string
}

export type EditableConfigKey = keyof RepoConfigFormValues

export const CONFIG_EDITABLE_KEYS: readonly EditableConfigKey[] = [
  'userName',
  'userEmail',
  'pullRebase',
  'coreAutocrlf',
  'commitGpgsign',
]

export const EMPTY_CONFIG_FORM_VALUES: RepoConfigFormValues = {
  userName: '',
  userEmail: '',
  pullRebase: '',
  coreAutocrlf: '',
  commitGpgsign: '',
}

export const SSH_SIGNING_SETUP_COMMAND =
  'git config --global gpg.format ssh && git config --global user.signingkey ~/.ssh/id_ed25519.pub'

export interface EffectiveConfigFieldPreview {
  value: string
  source: ConfigValueDetail['source']
  globalValue: string | null
}

export function extractFormValuesForScope(
  config: RepoGitConfig,
  scope: RepoConfigScope,
): RepoConfigFormValues {
  const pick = (detail: { local: string | null; global: string | null }) =>
    (scope === 'local' ? detail.local : detail.global) ?? ''

  return {
    userName: pick(config.userName),
    userEmail: pick(config.userEmail),
    pullRebase: pick(config.pullRebase),
    coreAutocrlf: pick(config.coreAutocrlf),
    commitGpgsign: pick(config.commitGpgsign),
  }
}

export function countDirtyConfigFields(
  initial: RepoConfigFormValues,
  current: RepoConfigFormValues,
): number {
  let count = 0
  if (initial.userName.trim() !== current.userName.trim()) count += 1
  if (initial.userEmail.trim() !== current.userEmail.trim()) count += 1
  if (initial.pullRebase !== current.pullRebase) count += 1
  if (initial.coreAutocrlf !== current.coreAutocrlf) count += 1
  if (initial.commitGpgsign !== current.commitGpgsign) count += 1
  return count
}

export function isConfigFormDirty(
  initial: RepoConfigFormValues,
  current: RepoConfigFormValues,
): boolean {
  return countDirtyConfigFields(initial, current) > 0
}

export function countLocalOverrides(values: RepoConfigFormValues): number {
  let count = 0
  for (const key of CONFIG_EDITABLE_KEYS) {
    if (values[key].trim() !== '') count += 1
  }
  return count
}

export function countRepoConfigOverrides(
  config: RepoGitConfig | null | undefined,
): number {
  if (!config) return 0
  let count = 0
  for (const key of CONFIG_EDITABLE_KEYS) {
    if (config[key].local?.trim()) count += 1
  }
  return count
}

export function resolveEffectivePreview(
  config: RepoGitConfig | null | undefined,
  scope: RepoConfigScope,
  draft: RepoConfigFormValues,
): Record<EditableConfigKey, EffectiveConfigFieldPreview> {
  const resolveField = (key: EditableConfigKey): EffectiveConfigFieldPreview => {
    const detail = config?.[key]
    const rawDraft = draft[key].trim()
    const rawGlobal = detail?.global?.trim() || null

    if (scope === 'local') {
      if (rawDraft !== '') {
        return { value: rawDraft, source: 'local', globalValue: rawGlobal }
      }
      if (rawGlobal) {
        return { value: rawGlobal, source: 'global', globalValue: rawGlobal }
      }
      if (detail?.source === 'system' && detail.effective?.trim()) {
        return {
          value: detail.effective.trim(),
          source: 'system',
          globalValue: null,
        }
      }
      return { value: '', source: 'unset', globalValue: null }
    }

    if (rawDraft !== '') {
      return { value: rawDraft, source: 'global', globalValue: rawDraft }
    }
    if (detail?.source === 'system' && detail.effective?.trim()) {
      return {
        value: detail.effective.trim(),
        source: 'system',
        globalValue: null,
      }
    }
    return { value: '', source: 'unset', globalValue: null }
  }

  return {
    userName: resolveField('userName'),
    userEmail: resolveField('userEmail'),
    pullRebase: resolveField('pullRebase'),
    coreAutocrlf: resolveField('coreAutocrlf'),
    commitGpgsign: resolveField('commitGpgsign'),
  }
}

export function isSigningKeyMissingWarning(
  effectiveCommitGpgsign: string,
  config: RepoGitConfig | null | undefined,
): boolean {
  if (effectiveCommitGpgsign !== 'true') return false
  return !config?.userSigningkey.effective?.trim()
}

export function isIdentityMissing(
  effectiveName: string | null | undefined,
  effectiveEmail: string | null | undefined,
): boolean {
  return !effectiveName?.trim() || !effectiveEmail?.trim()
}

export function isAuthorIdentityErrorMessage(
  message: string | null | undefined,
): boolean {
  return /user\.name|user\.email|Author identity|Please tell me who you are/i.test(
    message ?? '',
  )
}

export function buildUpdateConfigRequest(
  scope: RepoConfigScope,
  initial: RepoConfigFormValues,
  current: RepoConfigFormValues,
): UpdateRepoGitConfigRequest | null {
  if (!isConfigFormDirty(initial, current)) {
    return null
  }
  const req: UpdateRepoGitConfigRequest = { scope }
  if (initial.userName.trim() !== current.userName.trim()) {
    req.userName = current.userName.trim()
  }
  if (initial.userEmail.trim() !== current.userEmail.trim()) {
    req.userEmail = current.userEmail.trim()
  }
  if (initial.pullRebase !== current.pullRebase) {
    req.pullRebase = current.pullRebase
  }
  if (initial.coreAutocrlf !== current.coreAutocrlf) {
    req.coreAutocrlf = current.coreAutocrlf
  }
  if (initial.commitGpgsign !== current.commitGpgsign) {
    req.commitGpgsign = current.commitGpgsign
  }
  return req
}

export function looksLikeValidEmail(email: string): boolean {
  const trimmed = email.trim()
  if (!trimmed) return true
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)
}
