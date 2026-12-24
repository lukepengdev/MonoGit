import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n'
import type { BranchInfo } from '@/lib/tauri'

vi.mock('@/components/ui', async () => {
  const actual = await vi.importActual<typeof import('@/components/ui')>('@/components/ui')
  return {
    ...actual,
    Tooltip: ({ children }: { children: ReactNode }) => children,
  }
})

const capturedListItems: ReactElement<{ children?: unknown }>[] = []

function recordIfLocalBranchItem(element: unknown) {
  if (
    isValidElement<{ children?: unknown }>(element) &&
    element.type === 'li' &&
    typeof element.key === 'string' &&
    (element.key.startsWith('sb-l:') || element.key.startsWith('sb-r:'))
  ) {
    capturedListItems.push(element)
  }
  return element
}

vi.mock('react/jsx-runtime', async () => {
  const actual = await vi.importActual<typeof import('react/jsx-runtime')>('react/jsx-runtime')
  return {
    ...actual,
    jsx: (...args: Parameters<typeof actual.jsx>) => recordIfLocalBranchItem(actual.jsx(...args)),
    jsxs: (...args: Parameters<typeof actual.jsxs>) =>
      recordIfLocalBranchItem(actual.jsxs(...args)),
  }
})

vi.mock('react/jsx-dev-runtime', async () => {
  const actual =
    await vi.importActual<typeof import('react/jsx-dev-runtime')>('react/jsx-dev-runtime')
  return {
    ...actual,
    jsxDEV: (...args: Parameters<typeof actual.jsxDEV>) =>
      recordIfLocalBranchItem(actual.jsxDEV(...args)),
  }
})

import { AppShell, type AppShellProps } from '../AppShell'
import { Sidebar, type SidebarProps } from '../Sidebar'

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

function makeBaseSidebarProps(overrides: Partial<SidebarProps> = {}): SidebarProps {
  return {
    hasActiveRepo: true,
    activeView: 'history',
    activeWorktreePath: '/repos/MonoGit',
    branches: [],
    isDetached: false,
    onSelectView: vi.fn(),
    ...overrides,
  }
}

function makeBaseAppShellProps(
  sidebarOverrides: Partial<AppShellProps['sidebar']> = {},
  overrides: Partial<AppShellProps> = {},
): AppShellProps {
  return {
    tabStrip: {
      repos: [],
      openRepoIds: [],
      activeRepoTabId: null,
      summaries: {},
      settingsOpen: false,
      onSelectOverview: vi.fn(),
      onSelectRepo: vi.fn(),
      onCloseRepo: vi.fn(),
      onCloseOtherRepos: vi.fn(),
      onMoveRepo: vi.fn(),
      onNewTab: vi.fn(),
      onOpenSettings: vi.fn(),
      onRevealRepoPath: vi.fn(),
      onCopyRepoPath: vi.fn(),
    },
    showOverview: false,
    overview: null,
    sidebar: makeBaseSidebarProps(sidebarOverrides),
    pageTitle: 'MonoGit',
    children: null,
    ...overrides,
  }
}

interface BranchButtonProps {
  onClick?: (event: { detail: number }) => void
  onDoubleClick?: (event: { preventDefault: () => void }) => void
  'aria-current'?: string
  className?: string
  title?: string
}

function getBranchButtons(prefix: 'sb-l:' | 'sb-r:', branchName: string): ReactElement<BranchButtonProps>[] {
  const targetKey = `${prefix}${branchName}`
  return capturedListItems
    .filter((item) => item.key === targetKey)
    .map((item) => {
      const firstChild = Children.toArray(item.props.children as ReactElement)[0]
      if (!isValidElement<BranchButtonProps>(firstChild) || firstChild.type !== 'button') {
        throw new Error(`Expected branch <button> inside <li key="${targetKey}">`)
      }
      return firstChild
    })
}

describe('Sidebar & AppShell branch click & double-click handling', () => {
  beforeEach(() => {
    capturedListItems.length = 0
  })

  it('invokes onFocusBranch with BranchInfo and does not request switch when clicking the active local branch via AppShell', () => {
    const activeBranch = makeBranch({
      name: 'main',
      isCurrent: true,
      commitHash: 'abc1234',
      worktreePath: '/repos/MonoGit',
    })
    const otherBranch = makeBranch({ name: 'feat/timeline', isCurrent: false })

    const onFocusBranch = vi.fn()
    const onRequestSwitchBranch = vi.fn()

    renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(
          AppShell,
          makeBaseAppShellProps({
            branches: [activeBranch, otherBranch],
            isDetached: false,
            onFocusBranch,
            onRequestSwitchBranch,
          }),
        ),
      ),
    )

    const [desktopActiveBtn] = getBranchButtons('sb-l:', 'main')
    expect(desktopActiveBtn).toBeDefined()
    expect(desktopActiveBtn.props['aria-current']).toBe('true')

    desktopActiveBtn.props.onClick?.({ detail: 1 })

    expect(onFocusBranch).toHaveBeenCalledTimes(1)
    expect(onFocusBranch).toHaveBeenCalledWith(activeBranch)
    expect(onRequestSwitchBranch).not.toHaveBeenCalled()

    // Double-clicking the already-current branch is a no-op
    desktopActiveBtn.props.onDoubleClick?.({ preventDefault: vi.fn() })
    expect(onRequestSwitchBranch).not.toHaveBeenCalled()
  })

  it('forwards onFocusBranch to both desktop and mobile SidebarContent instances and closes mobile drawer', () => {
    const activeBranch = makeBranch({ name: 'main', isCurrent: true })
    const onFocusBranch = vi.fn()
    const onRequestSwitchBranch = vi.fn()
    const onMobileClose = vi.fn()

    renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(
          Sidebar,
          makeBaseSidebarProps({
            branches: [activeBranch],
            isDetached: false,
            mobileOpen: true,
            onMobileClose,
            onFocusBranch,
            onRequestSwitchBranch,
          }),
        ),
      ),
    )

    const buttons = getBranchButtons('sb-l:', 'main')
    expect(buttons).toHaveLength(2)

    buttons[0].props.onClick?.({ detail: 1 })
    expect(onFocusBranch).toHaveBeenCalledTimes(1)
    expect(onFocusBranch).toHaveBeenNthCalledWith(1, activeBranch)
    expect(onMobileClose).not.toHaveBeenCalled()

    buttons[1].props.onClick?.({ detail: 1 })
    expect(onFocusBranch).toHaveBeenCalledTimes(2)
    expect(onFocusBranch).toHaveBeenNthCalledWith(2, activeBranch)
    expect(onMobileClose).toHaveBeenCalledTimes(1)
    expect(onRequestSwitchBranch).not.toHaveBeenCalled()
  })

  it('single-click inspects non-current/WT/detached branches read-only, while double-click requests branch switch confirmation', () => {
    const activeBranch = makeBranch({
      name: 'main',
      isCurrent: true,
      worktreePath: '/repos/MonoGit',
    })
    const featureBranch = makeBranch({ name: 'feat/scroll', isCurrent: false })
    const worktreeBranch = makeBranch({
      name: 'agent/sidebar',
      isCurrent: false,
      worktreePath: '/repos/MonoGit-wt-sidebar',
    })

    const onFocusBranch = vi.fn()
    const onRequestSwitchBranch = vi.fn()

    renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(
          AppShell,
          makeBaseAppShellProps({
            activeWorktreePath: '/repos/MonoGit',
            branches: [activeBranch, featureBranch, worktreeBranch],
            isDetached: false,
            focusedBranchKey: 'l:feat/scroll',
            onFocusBranch,
            onRequestSwitchBranch,
          }),
        ),
      ),
    )

    const [featureBtn] = getBranchButtons('sb-l:', 'feat/scroll')
    expect(featureBtn.props.className).toContain('bg-[var(--selected)]')

    // Single-click is read-only focus
    featureBtn.props.onClick?.({ detail: 1 })
    expect(onFocusBranch).toHaveBeenCalledTimes(1)
    expect(onFocusBranch).toHaveBeenCalledWith(featureBranch)
    expect(onRequestSwitchBranch).not.toHaveBeenCalled()

    // Second click of a double-click (detail === 2) does not re-run onFocusBranch
    featureBtn.props.onClick?.({ detail: 2 })
    expect(onFocusBranch).toHaveBeenCalledTimes(1)

    // Double-click triggers switch confirmation request
    featureBtn.props.onDoubleClick?.({ preventDefault: vi.fn() })
    expect(onRequestSwitchBranch).toHaveBeenCalledTimes(1)
    expect(onRequestSwitchBranch).toHaveBeenCalledWith(featureBranch)

    // WT-occupied branch also focuses on single-click and requests switch confirmation on double-click
    const [wtBtn] = getBranchButtons('sb-l:', 'agent/sidebar')
    wtBtn.props.onClick?.({ detail: 1 })
    expect(onFocusBranch).toHaveBeenCalledTimes(2)
    expect(onFocusBranch).toHaveBeenLastCalledWith(worktreeBranch)
    expect(onRequestSwitchBranch).toHaveBeenCalledTimes(1)

    wtBtn.props.onDoubleClick?.({ preventDefault: vi.fn() })
    expect(onRequestSwitchBranch).toHaveBeenCalledTimes(2)
    expect(onRequestSwitchBranch).toHaveBeenLastCalledWith(worktreeBranch)

    // Detached HEAD: branch marked isCurrent in git metadata is not active (`isCur === false`), so double-click requests switch
    capturedListItems.length = 0
    renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(
          Sidebar,
          makeBaseSidebarProps({
            branches: [activeBranch],
            isDetached: true,
            onFocusBranch,
            onRequestSwitchBranch,
          }),
        ),
      ),
    )

    const [detachedMainBtn] = getBranchButtons('sb-l:', 'main')
    expect(detachedMainBtn.props['aria-current']).toBeUndefined()
    detachedMainBtn.props.onClick?.({ detail: 1 })
    expect(onFocusBranch).toHaveBeenCalledTimes(3)
    expect(onRequestSwitchBranch).toHaveBeenCalledTimes(2)

    detachedMainBtn.props.onDoubleClick?.({ preventDefault: vi.fn() })
    expect(onRequestSwitchBranch).toHaveBeenCalledTimes(3)
    expect(onRequestSwitchBranch).toHaveBeenLastCalledWith(activeBranch)
  })

  it('single-click inspects remote branches read-only and double-click requests remote checkout dialog', () => {
    const remoteBranch = makeBranch({
      name: 'origin/feat/remote',
      isRemote: true,
      remoteName: 'origin',
    })
    const onFocusBranch = vi.fn()
    const onRequestCheckoutRemote = vi.fn()
    const onRequestSwitchBranch = vi.fn()

    renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(
          Sidebar,
          makeBaseSidebarProps({
            branches: [remoteBranch],
            focusedBranchKey: 'r:origin/feat/remote',
            onFocusBranch,
            onRequestCheckoutRemote,
            onRequestSwitchBranch,
          }),
        ),
      ),
    )

    const [remoteBtn] = getBranchButtons('sb-r:', 'origin/feat/remote')
    expect(remoteBtn).toBeDefined()
    expect(remoteBtn.props.className).toContain('bg-[var(--selected)]')

    remoteBtn.props.onClick?.({ detail: 1 })
    expect(onFocusBranch).toHaveBeenCalledTimes(1)
    expect(onFocusBranch).toHaveBeenCalledWith(remoteBranch)
    expect(onRequestCheckoutRemote).not.toHaveBeenCalled()
    expect(onRequestSwitchBranch).not.toHaveBeenCalled()

    remoteBtn.props.onClick?.({ detail: 2 })
    expect(onFocusBranch).toHaveBeenCalledTimes(1)

    remoteBtn.props.onDoubleClick?.({ preventDefault: vi.fn() })
    expect(onRequestCheckoutRemote).toHaveBeenCalledTimes(1)
    expect(onRequestCheckoutRemote).toHaveBeenCalledWith(remoteBranch)
  })

  it('renders single-level segmented switcher when both local and remote branches exist', () => {
    const localBranch = makeBranch({ name: 'main', isCurrent: true })
    const remoteBranch = makeBranch({
      name: 'origin/main',
      isRemote: true,
      remoteName: 'origin',
    })

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(
          Sidebar,
          makeBaseSidebarProps({
            branches: [localBranch, remoteBranch],
          }),
        ),
      ),
    )

    expect(html).toContain('role="group"')
    expect(html).toContain('aria-label="切换本地或远程分支"')
    expect(html).toContain('aria-pressed="true"')
    expect(html).toContain('aria-pressed="false"')
    expect(html).toContain('>本地<')
    expect(html).toContain('>远程<')
    expect(html).toContain('>main<')
    expect(html).not.toContain('origin/main')
  })
})
