import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n'
import type { StashEntry } from '@/lib/tauri'

vi.mock('@/components/ui', async () => {
  const actual = await vi.importActual<typeof import('@/components/ui')>('@/components/ui')
  return {
    ...actual,
    Tooltip: ({ children }: { children: ReactNode }) => children,
  }
})

const capturedStashItems: ReactElement<{ children?: unknown }>[] = []

function recordIfStashItem(element: unknown) {
  if (
    isValidElement<{ children?: unknown }>(element) &&
    element.type === 'li' &&
    typeof element.key === 'string' &&
    element.key.startsWith('sb-s:')
  ) {
    capturedStashItems.push(element)
  }
  return element
}

vi.mock('react/jsx-runtime', async () => {
  const actual = await vi.importActual<typeof import('react/jsx-runtime')>('react/jsx-runtime')
  return {
    ...actual,
    jsx: (...args: Parameters<typeof actual.jsx>) => recordIfStashItem(actual.jsx(...args)),
    jsxs: (...args: Parameters<typeof actual.jsxs>) => recordIfStashItem(actual.jsxs(...args)),
  }
})

vi.mock('react/jsx-dev-runtime', async () => {
  const actual =
    await vi.importActual<typeof import('react/jsx-dev-runtime')>('react/jsx-dev-runtime')
  return {
    ...actual,
    jsxDEV: (...args: Parameters<typeof actual.jsxDEV>) => recordIfStashItem(actual.jsxDEV(...args)),
  }
})

import { Sidebar, type SidebarProps } from '../Sidebar'

function makeStash(overrides: Partial<StashEntry> = {}): StashEntry {
  return {
    index: 0,
    reference: 'stash@{0}',
    hash: 'deadbeef00000000000000000000000000000000',
    shortHash: 'deadbee',
    message: '暂存样式调整',
    branch: 'feat/stash',
    createdAt: 1766000000,
    ...overrides,
  }
}

function makeBaseSidebarProps(overrides: Partial<SidebarProps> = {}): SidebarProps {
  return {
    hasActiveRepo: true,
    activeView: 'changes',
    activeWorktreePath: '/repos/MonoGit',
    branches: [],
    stashes: [],
    hasLocalChanges: false,
    tags: [],
    isDetached: false,
    onSelectView: vi.fn(),
    ...overrides,
  }
}

interface StashButtonProps {
  onClick?: () => void
  onContextMenu?: (event: {
    preventDefault: () => void
    stopPropagation: () => void
    clientX: number
    clientY: number
    currentTarget: HTMLElement | null
  }) => void
  title?: string
}

function getStashItemButtons(keySuffix: string): ReactElement<StashButtonProps>[] {
  const targetKey = `sb-s:${keySuffix}`
  return capturedStashItems
    .filter((item) => item.key === targetKey)
    .map((item) => {
      const firstChild = Children.toArray(item.props.children as ReactElement)[0]
      if (!isValidElement<StashButtonProps>(firstChild) || firstChild.type !== 'button') {
        throw new Error(`Expected stash <button> inside <li key="${targetKey}">`)
      }
      return firstChild
    })
}

describe('Sidebar stash list rendering and interaction', () => {
  beforeEach(() => {
    capturedStashItems.length = 0
  })

  it('renders empty state and disables create button when working tree is clean', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(
          Sidebar,
          makeBaseSidebarProps({
            stashes: [],
            hasLocalChanges: false,
            onRequestCreateStash: vi.fn(),
          }),
        ),
      ),
    )

    expect(html).toContain('储藏')
    expect(html).toContain('暂无储藏记录')
    expect(html).toContain('aria-label="储藏当前更改"')
    expect(html).toContain('disabled=""')
    expect(capturedStashItems).toHaveLength(0)
  })

  it('renders stashes, triggers onInspectStash on click, and triggers onOpenStashMenu on context menu', () => {
    const entry = makeStash()
    const onInspectStash = vi.fn()
    const onOpenStashMenu = vi.fn()

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(
          Sidebar,
          makeBaseSidebarProps({
            stashes: [entry],
            hasLocalChanges: true,
            onRequestCreateStash: vi.fn(),
            onInspectStash,
            onOpenStashMenu,
          }),
        ),
      ),
    )

    expect(html).toContain('暂存样式调整')
    expect(html).toContain('feat/stash')

    const [btn] = getStashItemButtons(entry.hash)
    expect(btn).toBeDefined()
    expect(btn.props.title).toBe('stash@{0} · 暂存样式调整')

    btn.props.onClick?.()
    expect(onInspectStash).toHaveBeenCalledTimes(1)
    expect(onInspectStash).toHaveBeenCalledWith(entry)

    const preventDefault = vi.fn()
    const stopPropagation = vi.fn()
    btn.props.onContextMenu?.({
      preventDefault,
      stopPropagation,
      clientX: 90,
      clientY: 180,
      currentTarget: null,
    })
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(stopPropagation).toHaveBeenCalledTimes(1)
    expect(onOpenStashMenu).toHaveBeenCalledWith(entry, 90, 180, null)
  })
})
