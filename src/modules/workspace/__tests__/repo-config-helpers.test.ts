import { describe, expect, it } from 'vitest'
import type { RepoGitConfig } from '@/lib/tauri'
import {
  buildUpdateConfigRequest,
  countDirtyConfigFields,
  countLocalOverrides,
  countRepoConfigOverrides,
  EMPTY_CONFIG_FORM_VALUES,
  extractFormValuesForScope,
  isAuthorIdentityErrorMessage,
  isConfigFormDirty,
  isIdentityMissing,
  isSigningKeyMissingWarning,
  looksLikeValidEmail,
  resolveEffectivePreview,
} from '../repo-config-helpers'

const SAMPLE_CONFIG: RepoGitConfig = {
  userName: {
    local: null,
    global: 'Dawn Global',
    effective: 'Dawn Global',
    source: 'global',
  },
  userEmail: {
    local: 'work@company.com',
    global: 'dawn@opensource.org',
    effective: 'work@company.com',
    source: 'local',
  },
  pullRebase: {
    local: 'true',
    global: 'false',
    effective: 'true',
    source: 'local',
  },
  coreAutocrlf: {
    local: null,
    global: 'input',
    effective: 'input',
    source: 'global',
  },
  commitGpgsign: {
    local: null,
    global: null,
    effective: null,
    source: 'unset',
  },
  gpgFormat: {
    local: null,
    global: 'ssh',
    effective: 'ssh',
    source: 'global',
  },
  userSigningkey: {
    local: null,
    global: '~/.ssh/id_ed25519.pub',
    effective: '~/.ssh/id_ed25519.pub',
    source: 'global',
  },
}

describe('repo config helpers', () => {
  it('extracts form values per scope and computes minimal incremental updates', () => {
    const localInitial = extractFormValuesForScope(SAMPLE_CONFIG, 'local')
    expect(localInitial).toEqual({
      userName: '',
      userEmail: 'work@company.com',
      pullRebase: 'true',
      coreAutocrlf: '',
      commitGpgsign: '',
    })

    expect(isConfigFormDirty(localInitial, localInitial)).toBe(false)
    expect(countDirtyConfigFields(localInitial, localInitial)).toBe(0)
    expect(buildUpdateConfigRequest('local', localInitial, localInitial)).toBeNull()

    const edited = { ...localInitial, userEmail: '', userName: 'Local Name' }
    expect(isConfigFormDirty(localInitial, edited)).toBe(true)
    expect(countDirtyConfigFields(localInitial, edited)).toBe(2)
    expect(buildUpdateConfigRequest('local', localInitial, edited)).toEqual({
      scope: 'local',
      userName: 'Local Name',
      userEmail: '',
    })

    const globalInitial = extractFormValuesForScope(SAMPLE_CONFIG, 'global')
    expect(globalInitial.userName).toBe('Dawn Global')
    expect(globalInitial.coreAutocrlf).toBe('input')
  })

  it('validates email gently while allowing blank values', () => {
    expect(looksLikeValidEmail('')).toBe(true)
    expect(looksLikeValidEmail('dawn@monogit.dev')).toBe(true)
    expect(looksLikeValidEmail('not-an-email')).toBe(false)
  })

  it('counts overrides and resolves live effective preview across local and global scopes', () => {
    expect(countRepoConfigOverrides(SAMPLE_CONFIG)).toBe(2)
    expect(countRepoConfigOverrides(null)).toBe(0)

    const localInitial = extractFormValuesForScope(SAMPLE_CONFIG, 'local')
    expect(countLocalOverrides(localInitial)).toBe(2)
    expect(countLocalOverrides(EMPTY_CONFIG_FORM_VALUES)).toBe(0)

    // Clearing local userEmail immediately falls back to global value in live preview
    const previewClearedEmail = resolveEffectivePreview(SAMPLE_CONFIG, 'local', {
      ...localInitial,
      userEmail: '',
      userName: 'Work Name',
    })
    expect(previewClearedEmail.userName).toEqual({
      value: 'Work Name',
      source: 'local',
      globalValue: 'Dawn Global',
    })
    expect(previewClearedEmail.userEmail).toEqual({
      value: 'dawn@opensource.org',
      source: 'global',
      globalValue: 'dawn@opensource.org',
    })
    expect(previewClearedEmail.commitGpgsign).toEqual({
      value: '',
      source: 'unset',
      globalValue: null,
    })

    // Global scope edits reflect directly as global source or unset when cleared
    const globalPreview = resolveEffectivePreview(SAMPLE_CONFIG, 'global', {
      ...EMPTY_CONFIG_FORM_VALUES,
      userName: 'Global Updated',
    })
    expect(globalPreview.userName).toEqual({
      value: 'Global Updated',
      source: 'global',
      globalValue: 'Global Updated',
    })
    expect(globalPreview.userEmail).toEqual({
      value: '',
      source: 'unset',
      globalValue: null,
    })
  })

  it('detects missing signing key warnings, missing identity, and Git identity errors', () => {
    expect(isSigningKeyMissingWarning('false', SAMPLE_CONFIG)).toBe(false)
    expect(isSigningKeyMissingWarning('true', SAMPLE_CONFIG)).toBe(false)

    const configWithoutKey: RepoGitConfig = {
      ...SAMPLE_CONFIG,
      userSigningkey: { local: null, global: null, effective: null, source: 'unset' },
    }
    expect(isSigningKeyMissingWarning('true', configWithoutKey)).toBe(true)
    expect(isSigningKeyMissingWarning('false', configWithoutKey)).toBe(false)

    expect(isIdentityMissing('Dawn', 'dawn@example.com')).toBe(false)
    expect(isIdentityMissing('', 'dawn@example.com')).toBe(true)
    expect(isIdentityMissing('Dawn', null)).toBe(true)

    expect(
      isAuthorIdentityErrorMessage('*** Please tell me who you are.\nfatal: unable to auto-detect'),
    ).toBe(true)
    expect(isAuthorIdentityErrorMessage('Author identity unknown')).toBe(true)
    expect(isAuthorIdentityErrorMessage('Run git config --global user.email')).toBe(true)
    expect(isAuthorIdentityErrorMessage('pre-commit eslint failed')).toBe(false)
  })
})
