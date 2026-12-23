import { describe, expect, it } from 'vitest'
import {
  extractRemoteHostForAuth,
  formatCompactRemoteTarget,
  looksLikeGitRemoteUrl,
  normalizeRemoteUrlInput,
  parseRemoteUrl,
  suggestDefaultRemoteName,
  validateFolderNameClient,
  validateRemoteNameClient,
  validateRemoteUrlClient,
} from '../remote-helpers'

describe('remote-helpers', () => {
  it('normalizes pasted git clone commands and parses HTTPS/SSH/SCP/local URLs', () => {
    expect(
      normalizeRemoteUrlInput('  git clone https://github.com/DeveloperDawn/MonoGit.git  '),
    ).toBe('https://github.com/DeveloperDawn/MonoGit.git')
    expect(
      normalizeRemoteUrlInput('git clone --depth 1 "git@github.com:org/app.git"'),
    ).toBe('git@github.com:org/app.git')

    expect(parseRemoteUrl('https://tok@github.com/DeveloperDawn/MonoGit.git')).toEqual({
      normalized: 'https://tok@github.com/DeveloperDawn/MonoGit.git',
      protocol: 'https',
      host: 'github.com',
      repoName: 'MonoGit',
      webUrl: 'https://github.com/DeveloperDawn/MonoGit',
      displayTarget: 'github.com/DeveloperDawn/MonoGit',
    })

    expect(parseRemoteUrl('git@github.com:DeveloperDawn/MonoGit.git')).toEqual({
      normalized: 'git@github.com:DeveloperDawn/MonoGit.git',
      protocol: 'ssh',
      host: 'github.com',
      repoName: 'MonoGit',
      webUrl: 'https://github.com/DeveloperDawn/MonoGit',
      displayTarget: 'github.com/DeveloperDawn/MonoGit',
    })

    expect(parseRemoteUrl('ssh://git@gitlab.corp.local:2222/team/web-app.git')).toEqual({
      normalized: 'ssh://git@gitlab.corp.local:2222/team/web-app.git',
      protocol: 'ssh',
      host: 'gitlab.corp.local',
      repoName: 'web-app',
      webUrl: 'https://gitlab.corp.local/team/web-app',
      displayTarget: 'gitlab.corp.local/team/web-app',
    })

    expect(parseRemoteUrl('git@work-alias:team/app.git')).toEqual({
      normalized: 'git@work-alias:team/app.git',
      protocol: 'ssh',
      host: 'work-alias',
      repoName: 'app',
      webUrl: null,
      displayTarget: 'work-alias/team/app',
    })

    expect(parseRemoteUrl('/Users/dev/bare/my-repo.git')).toEqual({
      normalized: '/Users/dev/bare/my-repo.git',
      protocol: 'file',
      host: null,
      repoName: 'my-repo',
      webUrl: null,
      displayTarget: '/Users/dev/bare/my-repo.git',
    })
  })

  it('detects git URLs safely for clipboard autofill', () => {
    expect(looksLikeGitRemoteUrl('https://github.com/DeveloperDawn/MonoGit.git')).toBe(true)
    expect(looksLikeGitRemoteUrl('git@github.com:DeveloperDawn/MonoGit.git')).toBe(true)
    expect(looksLikeGitRemoteUrl('git clone https://github.com/a/b')).toBe(true)
    expect(looksLikeGitRemoteUrl('ssh://git@host.local:2222/repo.git')).toBe(true)

    expect(looksLikeGitRemoteUrl('just some normal copied text')).toBe(false)
    expect(looksLikeGitRemoteUrl('https://github.com/a/b\nsecond line')).toBe(false)
    expect(looksLikeGitRemoteUrl('ext::sh -c evil')).toBe(false)
    expect(looksLikeGitRemoteUrl('/Users/dev/local')).toBe(false)
  })

  it('validates remote names, remote URLs, and clone folder names', () => {
    expect(validateRemoteNameClient('origin', [])).toEqual({ valid: true })
    expect(validateRemoteNameClient('origin', ['origin'])).toEqual({
      valid: false,
      reason: 'duplicate',
    })
    expect(validateRemoteNameClient('origin', ['origin'], 'origin')).toEqual({ valid: true })
    expect(validateRemoteNameClient('-bad', [])).toEqual({ valid: false, reason: 'syntax' })
    expect(validateRemoteNameClient('bad name', [])).toEqual({ valid: false, reason: 'chars' })

    expect(validateRemoteUrlClient('--upload-pack=evil')).toEqual({
      valid: false,
      reason: 'unsafe',
    })
    expect(validateRemoteUrlClient('ext::sh -c id')).toEqual({
      valid: false,
      reason: 'unsafe',
    })
    expect(validateRemoteUrlClient('https://')).toEqual({ valid: false, reason: 'invalid' })
    expect(validateRemoteUrlClient('https://github.com/a/b.git')).toEqual({ valid: true })

    expect(validateFolderNameClient('MonoGit')).toEqual({ valid: true })
    expect(validateFolderNameClient('..')).toEqual({ valid: false, reason: 'invalid' })
    expect(validateFolderNameClient('a/b')).toEqual({ valid: false, reason: 'invalid' })
  })

  it('suggests default remote names and formats compact display targets', () => {
    expect(suggestDefaultRemoteName([])).toBe('origin')
    expect(suggestDefaultRemoteName([{ name: 'origin' }])).toBe('upstream')
    expect(suggestDefaultRemoteName([{ name: 'origin' }, { name: 'upstream' }])).toBe('')

    expect(
      formatCompactRemoteTarget({
        fetchUrl: 'git@github.com:DeveloperDawn/MonoGit.git',
        host: 'github.com',
      }),
    ).toBe('github.com/DeveloperDawn/MonoGit')
    expect(extractRemoteHostForAuth('https://gitlab.example.com/team/repo.git')).toBe(
      'gitlab.example.com',
    )
  })
})
