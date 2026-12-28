import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n'
import type { BranchInfo, RemoteInfo, RepoGitConfig, StashEntry, TagInfo } from '@/lib/tauri'
import {
  parseSidebarCollapsed,
  resolveBranchSectionState,
  splitRemoteBranchDisplay,
} from '../sidebar-prefs'
import { Sidebar, type SidebarProps } from '../Sidebar'

vi.mock('@/components/ui', async () => {
  const actual = await vi.importActual<typeof import('@/components/ui')>('@/components/ui')
  return {
    ...actual,
    Tooltip: ({ children }: { children: ReactNode }) => children,
  }
})

function makeBranch(overrides: Partial<BranchInfo> = {}): BranchInfo {
  return {
    name: 'main',
    isCurrent: false,
    isRemote: false,
    remoteName: null,
    isMerged: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    commitHash: '1111111',
    commitSubject: 'initial commit',
    worktreePath: null,
    worktreeAgent: null,
    ...overrides,
  }
}

function makeStash(overrides: Partial<StashEntry> = {}): StashEntry {
  return {
    index: 0,
    reference: 'stash@{0}',
    hash: 'deadbeef00000000000000000000000000000000',
    shortHash: 'deadbee',
    message: '暂存调试',
    branch: 'main',
    createdAt: 1766000000,
    ...overrides,
  }
}

function makeTag(overrides: Partial<TagInfo> = {}): TagInfo {
  return {
    name: 'v1.0.0',
    commitHash: 'abc1234000000000000000000000000000000000',
    shortHash: 'abc1234',
    isAnnotated: true,
    message: 'Release',
    taggerName: 'DeveloperDawn',
    createdAt: 1766000000,
    ...overrides,
  }
}

function makeRemote(overrides: Partial<RemoteInfo> = {}): RemoteInfo {
  return {
    name: 'origin',
    fetchUrl: 'https://github.com/DeveloperDawn/MonoGit.git',
    pushUrl: 'https://github.com/DeveloperDawn/MonoGit.git',
    protocol: 'https',
    host: 'github.com',
    webUrl: 'https://github.com/DeveloperDawn/MonoGit',
    isDefault: true,
    trackedBranchCount: 2,
    ...overrides,
  }
}

function makeRepoConfig(overrides: Partial<RepoGitConfig> = {}): RepoGitConfig {
  return {
    userName: { effective: null, source: 'unset', local: null, global: null },
    userEmail: { effective: null, source: 'unset', local: null, global: null },
    pullRebase: { effective: null, source: 'unset', local: null, global: null },
    coreAutocrlf: { effective: null, source: 'unset', local: null, global: null },
    commitGpgsign: { effective: null, source: 'unset', local: null, global: null },
    userSigningkey: { effective: null, source: 'unset', local: null, global: null },
    gpgFormat: { effective: null, source: 'unset', local: null, global: null },
    ...overrides,
  }
}

function baseProps(overrides: Partial<SidebarProps> = {}): SidebarProps {
  return {
    hasActiveRepo: true,
    activeView: 'changes',
    repoName: 'MonoGit',
    changeCount: 0,
    worktreeCount: 1,
    branches: [],
    stashes: [],
    tags: [],
    remotes: [],
    onSelectView: vi.fn(),
    ...overrides,
  }
}

describe('sidebar-prefs helpers', () => {
  it('parses persisted sidebar collapsed state safely', () => {
    expect(parseSidebarCollapsed('1')).toBe(true)
    expect(parseSidebarCollapsed('true')).toBe(true)
    expect(parseSidebarCollapsed('0')).toBe(false)
    expect(parseSidebarCollapsed('false')).toBe(false)
    expect(parseSidebarCollapsed(null)).toBe(false)
  })

  it('resolves flattened branch section mode and switcher visibility', () => {
    expect(resolveBranchSectionState(0, 0, 'local')).toEqual({
      mode: 'empty',
      showSwitcher: false,
    })
    expect(resolveBranchSectionState(3, 0, 'remote')).toEqual({
      mode: 'local',
      showSwitcher: false,
    })
    expect(resolveBranchSectionState(0, 2, 'local')).toEqual({
      mode: 'remote',
      showSwitcher: false,
    })
    expect(resolveBranchSectionState(3, 2, 'local')).toEqual({
      mode: 'local',
      showSwitcher: true,
    })
    expect(resolveBranchSectionState(3, 2, 'remote')).toEqual({
      mode: 'remote',
      showSwitcher: true,
    })
  })

  it('splits remote branch prefix cleanly for low-noise display', () => {
    expect(splitRemoteBranchDisplay('origin/feat/sidebar', 'origin')).toEqual({
      prefix: 'origin/',
      shortName: 'feat/sidebar',
    })
    expect(splitRemoteBranchDisplay('upstream/main', null)).toEqual({
      prefix: 'upstream/',
      shortName: 'main',
    })
    expect(splitRemoteBranchDisplay('main', null)).toEqual({
      prefix: null,
      shortName: 'main',
    })
  })
})

describe('Sidebar zero-hiding, flat branches, and collapsed rail', () => {
  it('hides zero-count sections and renders non-expandable empty branches notice', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(
          Sidebar,
          baseProps({
            changeCount: 0,
            worktreeCount: 1,
            branches: [],
            stashes: [],
            tags: [],
            remotes: [],
            onRequestCreateBranch: vi.fn(),
            onOpenRepoGitConfig: vi.fn(),
            repoGitConfig: makeRepoConfig(),
          }),
        ),
      ),
    )

    expect(html).toContain('>工作区<')
    expect(html).toContain('统计')
    expect(html).toContain('暂无分支')
    expect(html).not.toContain('>储藏<')
    expect(html).not.toContain('>标签<')
    expect(html).not.toContain('>远端<')
    expect(html).not.toContain('aria-expanded="true"')
    expect(html).toContain('aria-label="新建分支、储藏、标签或远端"')
    expect(html).toContain('仓库 Git 配置')
    expect(html).toContain('未配置身份')
  })

  it('renders 60px collapsed rail with high-frequency items, branch popover trigger, and config warning', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(
          Sidebar,
          baseProps({
            collapsed: true,
            changeCount: 5,
            worktreeCount: 2,
            branches: [makeBranch({ name: 'main', isCurrent: true })],
            stashes: [makeStash()],
            tags: [makeTag()],
            remotes: [makeRemote()],
            repoGitConfig: makeRepoConfig(),
            onToggleCollapse: vi.fn(),
            onRequestSwitchBranch: vi.fn(),
            onRequestCreateBranch: vi.fn(),
            onRequestCheckoutRemote: vi.fn(),
            onOpenBranchMenu: vi.fn(),
            onOpenRepoGitConfig: vi.fn(),
          }),
        ),
      ),
    )

    expect(html).toContain('w-[var(--sidebar-rail-width)]')
    expect(html).toContain('bg-[var(--warning)]')
    expect(html).toContain('变更')
    expect(html).toContain('历史')
    expect(html).toContain('工作树')
    expect(html).toContain('统计')
    expect(html).toContain('分支')
    expect(html).toContain('aria-haspopup="dialog"')
    expect(html).toContain('储藏')
    expect(html).toContain('配置')
    expect(html).not.toContain('v1.0.0')
    expect(html).not.toContain('origin')
  })

  it('marks collapsed rail branch button aria-disabled without popover when repo has no branches', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(
          Sidebar,
          baseProps({
            collapsed: true,
            branches: [],
            onToggleCollapse: vi.fn(),
            onRequestSwitchBranch: vi.fn(),
            onRequestCreateBranch: vi.fn(),
            onRequestCheckoutRemote: vi.fn(),
            onOpenBranchMenu: vi.fn(),
          }),
        ),
      ),
    )

    expect(html).toContain('aria-disabled="true"')
    expect(html).toContain('aria-label="暂无分支，点击底部 + 新建"')
    expect(html).not.toContain('aria-haspopup="dialog"')
  })

  it('suppresses false empty-branch notice and disabled rail styling while loadingBranches is true', () => {
    const expandedLoadingHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(
          Sidebar,
          baseProps({
            branches: [],
            loadingBranches: true,
          }),
        ),
      ),
    )
    expect(expandedLoadingHtml).not.toContain('暂无分支')
    expect(expandedLoadingHtml).toContain('>分支<')

    const railLoadingHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(
          Sidebar,
          baseProps({
            collapsed: true,
            branches: [],
            loadingBranches: true,
          }),
        ),
      ),
    )
    expect(railLoadingHtml).not.toContain('aria-disabled="true"')
    expect(railLoadingHtml).not.toContain('暂无分支，点击底部 + 新建')
    expect(railLoadingHtml).toContain('分支')
  })
})
