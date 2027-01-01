import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n'
import type { BranchInfo, RemoteInfo, RepoGitConfig, StashEntry, TagInfo } from '@/lib/tauri'
import {
  SIDEBAR_DEFAULT_VISIBLE_TAGS,
  SIDEBAR_TAG_FILTER_THRESHOLD,
  parseSidebarCollapsed,
  resolveBranchSectionState,
  resolveTagSectionState,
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

  it('resolves sidebar tag folding and filter visibility across count thresholds', () => {
    const makeTags = (count: number) =>
      Array.from({ length: count }, (_, idx) =>
        makeTag({
          name: `v1.0.${count - idx}`,
          shortHash: `abc10${idx.toString().padStart(2, '0')}`,
          message: idx === 0 ? 'Latest release' : `Release ${count - idx}`,
        }),
      )

    expect(SIDEBAR_DEFAULT_VISIBLE_TAGS).toBe(5)
    expect(SIDEBAR_TAG_FILTER_THRESHOLD).toBe(10)

    // <= 5 个标签：全量展示且不显示展开/收起按钮与筛选框
    const fiveTags = makeTags(5)
    expect(resolveTagSectionState([], false, 'v1')).toEqual({
      visibleTags: [],
      canToggleExpand: false,
      isExpanded: false,
      showFilter: false,
    })
    const fiveCollapsed = resolveTagSectionState(fiveTags, false, '')
    expect(fiveCollapsed.visibleTags.map((t) => t.name)).toEqual(fiveTags.map((t) => t.name))
    expect(fiveCollapsed).toMatchObject({
      canToggleExpand: false,
      isExpanded: false,
      showFilter: false,
    })
    // 标签删减至 <= 5 时，即使曾处于展开/筛选态也安全回落
    const fiveFallback = resolveTagSectionState(fiveTags, true, 'Latest')
    expect(fiveFallback.visibleTags.map((t) => t.name)).toEqual(fiveTags.map((t) => t.name))
    expect(fiveFallback).toMatchObject({
      canToggleExpand: false,
      isExpanded: false,
      showFilter: false,
    })

    // 6–10 个标签：默认折叠只展示前 5 个且忽略残留筛选词；展开后全量展示但不显示筛选框
    const eightTags = makeTags(8)
    const eightCollapsed = resolveTagSectionState(eightTags, false, 'v1.0.1')
    expect(eightCollapsed.visibleTags.map((t) => t.name)).toEqual(
      eightTags.slice(0, 5).map((t) => t.name),
    )
    expect(eightCollapsed).toMatchObject({
      canToggleExpand: true,
      isExpanded: false,
      showFilter: false,
    })
    const eightExpanded = resolveTagSectionState(eightTags, true, 'v1.0.1')
    expect(eightExpanded.visibleTags.map((t) => t.name)).toEqual(eightTags.map((t) => t.name))
    expect(eightExpanded).toMatchObject({
      canToggleExpand: true,
      isExpanded: true,
      showFilter: false,
    })

    // > 10 个标签：默认折叠只展示前 5 个且隐藏筛选框；展开后显示筛选框并支持过滤（含部分与零命中）
    const twelveTags = makeTags(12)
    const twelveCollapsed = resolveTagSectionState(twelveTags, false, 'Latest')
    expect(twelveCollapsed.visibleTags.map((t) => t.name)).toEqual(
      twelveTags.slice(0, 5).map((t) => t.name),
    )
    expect(twelveCollapsed).toMatchObject({
      canToggleExpand: true,
      isExpanded: false,
      showFilter: false,
    })
    const twelveExpandedFiltered = resolveTagSectionState(twelveTags, true, 'Latest')
    expect(twelveExpandedFiltered.visibleTags.map((t) => t.name)).toEqual(['v1.0.12'])
    expect(twelveExpandedFiltered).toMatchObject({
      canToggleExpand: true,
      isExpanded: true,
      showFilter: true,
    })
    const twelveExpandedEmpty = resolveTagSectionState(twelveTags, true, 'no-such-tag')
    expect(twelveExpandedEmpty.visibleTags).toEqual([])
    expect(twelveExpandedEmpty).toMatchObject({
      canToggleExpand: true,
      isExpanded: true,
      showFilter: true,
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
