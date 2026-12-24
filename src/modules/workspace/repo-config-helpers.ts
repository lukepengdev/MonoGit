import type { RepoGitConfig, UpdateRepoGitConfigRequest } from '@/lib/tauri'

export type RepoConfigScope = 'local' | 'global'

export interface RepoConfigFormValues {
  userName: string
  userEmail: string
  pullRebase: string
  coreAutocrlf: string
  commitGpgsign: string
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

export function isConfigFormDirty(
  initial: RepoConfigFormValues,
  current: RepoConfigFormValues,
): boolean {
  return (
    initial.userName.trim() !== current.userName.trim() ||
    initial.userEmail.trim() !== current.userEmail.trim() ||
    initial.pullRebase !== current.pullRebase ||
    initial.coreAutocrlf !== current.coreAutocrlf ||
    initial.commitGpgsign !== current.commitGpgsign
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
