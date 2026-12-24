import { describe, expect, it } from 'vitest'
import type { RepoGitConfig } from '@/lib/tauri'
import {
  buildUpdateConfigRequest,
  extractFormValuesForScope,
  isConfigFormDirty,
  looksLikeValidEmail,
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
    expect(buildUpdateConfigRequest('local', localInitial, localInitial)).toBeNull()

    const edited = { ...localInitial, userEmail: '', userName: 'Local Name' }
    expect(isConfigFormDirty(localInitial, edited)).toBe(true)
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
})
