import { describe, expect, it } from 'vitest'
import type { BranchInfo, RemoteInfo } from '@/lib/tauri'
import {
  buildBranchWebLink,
  buildCommitWebLink,
  buildPullRequestWebLink,
  detectHostingProvider,
  resolveRemoteForBranch,
  resolveRemoteForCommit,
  stripRemoteFromBranchName,
} from '../hosting-links'

function makeRemote(overrides: Partial<RemoteInfo>): RemoteInfo {
  return {
    name: 'origin',
    fetchUrl: 'https://github.com/DeveloperDawn/MonoGit.git',
    pushUrl: null,
    protocol: 'https',
    host: 'github.com',
    webUrl: 'https://github.com/DeveloperDawn/MonoGit',
    isDefault: true,
    trackedBranchCount: 1,
    ...overrides,
  }
}

describe('hosting links resolver', () => {
  it('builds commit, branch, and pull/merge request URLs across GitHub, GitLab, Gitee, and Bitbucket', () => {
    const gh = makeRemote({})
    expect(buildCommitWebLink(gh, 'a1c0ac5')?.url).toBe(
      'https://github.com/DeveloperDawn/MonoGit/commit/a1c0ac5',
    )
    expect(buildBranchWebLink(gh, 'feat/中文分支')?.url).toBe(
      'https://github.com/DeveloperDawn/MonoGit/tree/feat/%E4%B8%AD%E6%96%87%E5%88%86%E6%94%AF',
    )
    expect(buildPullRequestWebLink(gh, 'feat/phase2')).toEqual({
      url: 'https://github.com/DeveloperDawn/MonoGit/compare/feat/phase2?expand=1',
      provider: { id: 'github', label: 'GitHub' },
      isMergeRequest: false,
    })
    expect(buildPullRequestWebLink(gh, 'main')).toBeNull()

    const gl = makeRemote({
      host: 'gitlab.company.com',
      webUrl: 'https://gitlab.company.com/team/monogit',
    })
    expect(buildCommitWebLink(gl, 'a1c0ac5')?.url).toBe(
      'https://gitlab.company.com/team/monogit/-/commit/a1c0ac5',
    )
    expect(buildBranchWebLink(gl, 'feat/ui')?.url).toBe(
      'https://gitlab.company.com/team/monogit/-/tree/feat/ui',
    )
    expect(buildPullRequestWebLink(gl, 'feat/ui')?.isMergeRequest).toBe(true)

    const gitee = makeRemote({
      host: 'gitee.com',
      webUrl: 'https://gitee.com/dawn/monogit',
    })
    expect(buildPullRequestWebLink(gitee, 'feat/ui')?.url).toBe(
      'https://gitee.com/dawn/monogit/pull/new/feat/ui',
    )

    const bb = makeRemote({
      host: 'bitbucket.org',
      webUrl: 'https://bitbucket.org/dawn/monogit',
    })
    expect(buildCommitWebLink(bb, 'a1c0ac5')?.url).toBe(
      'https://bitbucket.org/dawn/monogit/commits/a1c0ac5',
    )
    expect(buildBranchWebLink(bb, 'feat/ui')?.url).toBe(
      'https://bitbucket.org/dawn/monogit/src/feat/ui',
    )
  })

  it('resolves remotes from branch upstreams, remote refs, and unknown hosts cleanly', () => {
    const origin = makeRemote({ name: 'origin', isDefault: true })
    const upstream = makeRemote({
      name: 'upstream',
      isDefault: false,
      host: 'gitlab.com',
      webUrl: 'https://gitlab.com/org/repo',
    })

    const localBranch: BranchInfo = {
      name: 'feat/sync',
      isCurrent: false,
      isRemote: false,
      remoteName: null,
      isMerged: false,
      upstream: 'upstream/feat/sync',
      ahead: 0,
      behind: 0,
      commitHash: 'abc1234',
      commitSubject: 'test',
      worktreePath: null,
      worktreeAgent: null,
    }
    expect(resolveRemoteForBranch(localBranch, [origin, upstream])?.name).toBe('upstream')

    const remoteBranch: BranchInfo = {
      ...localBranch,
      name: 'upstream/main',
      isRemote: true,
      remoteName: 'upstream',
      upstream: null,
    }
    expect(stripRemoteFromBranchName(remoteBranch, 'upstream')).toBe('main')
    expect(
      resolveRemoteForCommit(
        { refs: [{ name: 'upstream/main', kind: 'remote' }] },
        [origin, upstream],
      )?.name,
    ).toBe('upstream')

    const generic = makeRemote({
      host: 'git.internal.dev',
      webUrl: 'https://git.internal.dev/team/app',
    })
    expect(detectHostingProvider('git.internal.dev')).toEqual({
      id: 'generic',
      label: 'git.internal.dev',
    })
    expect(buildCommitWebLink(generic, 'a1c0ac5')?.url).toBe(
      'https://git.internal.dev/team/app/commit/a1c0ac5',
    )
    expect(buildPullRequestWebLink(generic, 'feat/x')).toBeNull()
  })
})
