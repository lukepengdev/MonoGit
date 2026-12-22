import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n'
import type { BranchInfo, RepoRecord } from '@/lib/tauri'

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
    element.key.startsWith('sb-l:')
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

function makeRepo(id = 'repo-1', name = 'MonoGit'): RepoRecord {
  return {
    id,
    path: `/repos/${name}`,
    name,
    headLabel: 'main',
    groupId: null,
    sortOrder: 0,
    pinnedAt: null,
    lastOpenedAt: 1000,
    createdAt: 1000,
  }
}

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
    groups: [],
    repos: [makeRepo()],
    activeRepoId: 'repo-1',
    activeView: 'history',
    activeWorktreePath: '/repos/MonoGit',
    branches: [],
    isDetached: false,
    onSelectRepo: vi.fn(),
    onAddRepo: vi.fn(),
    onRemoveRepo: vi.fn(),
    onTogglePinRepo: vi.fn(),
    onCopyRepoPath: vi.fn(),
    onRevealRepoPath: vi.fn(),
    onCreateGroup: vi.fn(async () => null),
    onRenameGroup: vi.fn(async () => true),
    onToggleGroupCollapse: vi.fn(),
    onRequestDeleteGroup: vi.fn(),
    onReorderCommit: vi.fn(),
    onSelectView: vi.fn(),
    settingsOpen: false,
    onOpenSettings: vi.fn(),
    ...overrides,
  }
}

function makeBaseAppShellProps(overrides: Partial<AppShellProps> = {}): AppShellProps {
  const sidebarProps = makeBaseSidebarProps()
  return {
    ...sidebarProps,
    pageTitle: 'MonoGit',
    children: null,
    ...overrides,
  }
}

interface BranchButtonProps {
  onClick?: () => void
  'aria-current'?: string
}

function getLocalBranchButtons(branchName: string): ReactElement<BranchButtonProps>[] {
  const targetKey = `sb-l:${branchName}`
  return capturedListItems
    .filter((item) => item.key === targetKey)
    .map((item) => {
      const firstChild = Children.toArray(item.props.children as ReactElement)[0]
      if (!isValidElement<BranchButtonProps>(firstChild) || firstChild.type !== 'button') {
        throw new Error(`Expected local branch <button> inside <li key="${targetKey}">`)
      }
      return firstChild
    })
}

describe('Sidebar & AppShell local branch click handling', () => {
  beforeEach(() => {
    capturedListItems.length = 0
  })

  it('invokes onFocusBranch with BranchInfo and does not invoke onSwitchBranch when clicking the active local branch via AppShell', () => {
    const activeBranch = makeBranch({
      name: 'main',
      isCurrent: true,
      commitHash: 'abc1234',
      worktreePath: '/repos/MonoGit',
    })
    const otherBranch = makeBranch({ name: 'feat/timeline', isCurrent: false })

    const onFocusBranch = vi.fn()
    const onSwitchBranch = vi.fn()
    const onSwitchWorktree = vi.fn()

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
            onSwitchBranch,
            onSwitchWorktree,
          }),
        ),
      ),
    )

    const [desktopActiveBtn] = getLocalBranchButtons('main')
    expect(desktopActiveBtn).toBeDefined()
    expect(desktopActiveBtn.props['aria-current']).toBe('true')

    desktopActiveBtn.props.onClick?.()

    expect(onFocusBranch).toHaveBeenCalledTimes(1)
    expect(onFocusBranch).toHaveBeenCalledWith(activeBranch)
    expect(onSwitchBranch).not.toHaveBeenCalled()
    expect(onSwitchWorktree).not.toHaveBeenCalled()
  })

  it('forwards onFocusBranch to both desktop and mobile SidebarContent instances and closes mobile drawer', () => {
    const activeBranch = makeBranch({ name: 'main', isCurrent: true })
    const onFocusBranch = vi.fn()
    const onSwitchBranch = vi.fn()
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
            onSwitchBranch,
          }),
        ),
      ),
    )

    const buttons = getLocalBranchButtons('main')
    expect(buttons).toHaveLength(2)

    buttons[0].props.onClick?.()
    expect(onFocusBranch).toHaveBeenCalledTimes(1)
    expect(onFocusBranch).toHaveBeenNthCalledWith(1, activeBranch)
    expect(onMobileClose).not.toHaveBeenCalled()

    buttons[1].props.onClick?.()
    expect(onFocusBranch).toHaveBeenCalledTimes(2)
    expect(onFocusBranch).toHaveBeenNthCalledWith(2, activeBranch)
    expect(onMobileClose).toHaveBeenCalledTimes(1)
    expect(onSwitchBranch).not.toHaveBeenCalled()
  })

  it('still invokes onSwitchBranch(branch.name) when clicking a non-current local branch (or when HEAD is detached)', () => {
    const activeBranch = makeBranch({ name: 'main', isCurrent: true })
    const featureBranch = makeBranch({ name: 'feat/scroll', isCurrent: false })

    const onFocusBranch = vi.fn()
    const onSwitchBranch = vi.fn()
    const onSwitchWorktree = vi.fn()

    renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(
          AppShell,
          makeBaseAppShellProps({
            branches: [activeBranch, featureBranch],
            isDetached: false,
            onFocusBranch,
            onSwitchBranch,
            onSwitchWorktree,
          }),
        ),
      ),
    )

    const [featureBtn] = getLocalBranchButtons('feat/scroll')
    featureBtn.props.onClick?.()

    expect(onSwitchBranch).toHaveBeenCalledTimes(1)
    expect(onSwitchBranch).toHaveBeenCalledWith('feat/scroll')
    expect(onFocusBranch).not.toHaveBeenCalled()
    expect(onSwitchWorktree).not.toHaveBeenCalled()

    // Detached HEAD: branch marked isCurrent in git metadata is not active (`isCur === false`)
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
            onSwitchBranch,
          }),
        ),
      ),
    )

    const [detachedMainBtn] = getLocalBranchButtons('main')
    expect(detachedMainBtn.props['aria-current']).toBeUndefined()
    detachedMainBtn.props.onClick?.()
    expect(onSwitchBranch).toHaveBeenCalledTimes(2)
    expect(onSwitchBranch).toHaveBeenLastCalledWith('main')
    expect(onFocusBranch).not.toHaveBeenCalled()
  })

  it('still invokes onSwitchWorktree(branch.worktreePath) when clicking a local branch occupied by another worktree', () => {
    const activeBranch = makeBranch({
      name: 'main',
      isCurrent: true,
      worktreePath: '/repos/MonoGit',
    })
    const worktreeBranch = makeBranch({
      name: 'agent/sidebar',
      isCurrent: false,
      worktreePath: '/repos/MonoGit-wt-sidebar',
    })

    const onFocusBranch = vi.fn()
    const onSwitchBranch = vi.fn()
    const onSwitchWorktree = vi.fn()

    renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(
          AppShell,
          makeBaseAppShellProps({
            activeWorktreePath: '/repos/MonoGit',
            branches: [activeBranch, worktreeBranch],
            onFocusBranch,
            onSwitchBranch,
            onSwitchWorktree,
          }),
        ),
      ),
    )

    const [wtBtn] = getLocalBranchButtons('agent/sidebar')
    wtBtn.props.onClick?.()

    expect(onSwitchWorktree).toHaveBeenCalledTimes(1)
    expect(onSwitchWorktree).toHaveBeenCalledWith('/repos/MonoGit-wt-sidebar')
    expect(onSwitchBranch).not.toHaveBeenCalled()
    expect(onFocusBranch).not.toHaveBeenCalled()
  })
})
