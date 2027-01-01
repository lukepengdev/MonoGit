import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n'
import type { TagInfo } from '@/lib/tauri'

vi.mock('@/components/ui', async () => {
  const actual = await vi.importActual<typeof import('@/components/ui')>('@/components/ui')
  return {
    ...actual,
    Tooltip: ({ children }: { children: ReactNode }) => children,
  }
})

const capturedTagItems: ReactElement<{ children?: unknown }>[] = []

function recordIfTagItem(element: unknown) {
  if (
    isValidElement<{ children?: unknown }>(element) &&
    element.type === 'li' &&
    typeof element.key === 'string' &&
    element.key.startsWith('sb-t:')
  ) {
    capturedTagItems.push(element)
  }
  return element
}

vi.mock('react/jsx-runtime', async () => {
  const actual = await vi.importActual<typeof import('react/jsx-runtime')>('react/jsx-runtime')
  return {
    ...actual,
    jsx: (...args: Parameters<typeof actual.jsx>) => recordIfTagItem(actual.jsx(...args)),
    jsxs: (...args: Parameters<typeof actual.jsxs>) => recordIfTagItem(actual.jsxs(...args)),
  }
})

vi.mock('react/jsx-dev-runtime', async () => {
  const actual =
    await vi.importActual<typeof import('react/jsx-dev-runtime')>('react/jsx-dev-runtime')
  return {
    ...actual,
    jsxDEV: (...args: Parameters<typeof actual.jsxDEV>) => recordIfTagItem(actual.jsxDEV(...args)),
  }
})

import { Sidebar, type SidebarProps } from '../Sidebar'

function makeTag(overrides: Partial<TagInfo> = {}): TagInfo {
  return {
    name: 'v1.0.0',
    commitHash: 'abc1234000000000000000000000000000000000',
    shortHash: 'abc1234',
    isAnnotated: true,
    message: 'Release 1.0',
    taggerName: 'DeveloperDawn',
    createdAt: 1766000000,
    ...overrides,
  }
}

function makeBaseSidebarProps(overrides: Partial<SidebarProps> = {}): SidebarProps {
  return {
    hasActiveRepo: true,
    activeView: 'history',
    activeWorktreePath: '/repos/MonoGit',
    branches: [],
    tags: [],
    isDetached: false,
    onSelectView: vi.fn(),
    ...overrides,
  }
}

interface TagButtonProps {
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

function getTagItemButtons(tagName: string): ReactElement<TagButtonProps>[] {
  const targetKey = `sb-t:${tagName}`
  return capturedTagItems
    .filter((item) => item.key === targetKey)
    .map((item) => {
      const firstChild = Children.toArray(item.props.children as ReactElement)[0]
      if (!isValidElement<TagButtonProps>(firstChild) || firstChild.type !== 'button') {
        throw new Error(`Expected tag <button> inside <li key="${targetKey}">`)
      }
      return firstChild
    })
}

describe('Sidebar tag list rendering and interaction', () => {
  beforeEach(() => {
    capturedTagItems.length = 0
  })

  it('hides tags section when repository has no tags', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(Sidebar, makeBaseSidebarProps({ tags: [] })),
      ),
    )

    expect(html).not.toContain('标签')
    expect(html).not.toContain('暂无标签')
    expect(capturedTagItems).toHaveLength(0)
  })

  it('renders tags, triggers onFocusTag on click, and triggers onOpenTagMenu on context menu', () => {
    const v1 = makeTag({ name: 'v1.0.0', shortHash: 'abc1234', message: 'GA release' })
    const onFocusTag = vi.fn()
    const onOpenTagMenu = vi.fn()

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(
          Sidebar,
          makeBaseSidebarProps({
            tags: [v1],
            onFocusTag,
            onOpenTagMenu,
          }),
        ),
      ),
    )

    expect(html).toContain('v1.0.0')
    expect(html).toContain('abc1234')

    const [btn] = getTagItemButtons('v1.0.0')
    expect(btn).toBeDefined()
    expect(btn.props.title).toBe('v1.0.0 (abc1234)\nGA release')

    btn.props.onClick?.()
    expect(onFocusTag).toHaveBeenCalledTimes(1)
    expect(onFocusTag).toHaveBeenCalledWith(v1)

    const preventDefault = vi.fn()
    const stopPropagation = vi.fn()
    btn.props.onContextMenu?.({
      preventDefault,
      stopPropagation,
      clientX: 120,
      clientY: 240,
      currentTarget: null,
    })
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(stopPropagation).toHaveBeenCalledTimes(1)
    expect(onOpenTagMenu).toHaveBeenCalledWith(v1, 120, 240, null)
  })

  it('renders all 5 tags without expand toggle or filter input when count is 5', () => {
    const tags = Array.from({ length: 5 }, (_, idx) =>
      makeTag({ name: `v0.${5 - idx}.0`, shortHash: `hash00${idx}` }),
    )

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(Sidebar, makeBaseSidebarProps({ tags })),
      ),
    )

    expect(capturedTagItems).toHaveLength(5)
    for (const tag of tags) {
      expect(html).toContain(tag.name)
    }
    expect(html).not.toContain('显示全部')
    expect(html).not.toContain('筛选标签…')
  })

  it('shows only first 5 tags by default and hides filter input when count is 8', () => {
    const tags = Array.from({ length: 8 }, (_, idx) =>
      makeTag({ name: `v0.${8 - idx}.0`, shortHash: `hash00${idx}` }),
    )

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(Sidebar, makeBaseSidebarProps({ tags })),
      ),
    )

    expect(capturedTagItems).toHaveLength(5)
    for (const tag of tags.slice(0, 5)) {
      expect(html).toContain(tag.name)
    }
    for (const tag of tags.slice(5)) {
      expect(html).not.toContain(tag.name)
    }
    expect(html).toContain('显示全部 8 个标签')
    expect(html).toContain('aria-expanded="false"')
    expect(html).not.toContain('筛选标签…')
  })

  it('shows only first 5 tags and hides filter input in default collapsed state when count is 12', () => {
    const tags = Array.from({ length: 12 }, (_, idx) =>
      makeTag({ name: `v1.${12 - idx}.0`, shortHash: `hash0${idx.toString().padStart(2, '0')}` }),
    )

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(Sidebar, makeBaseSidebarProps({ tags })),
      ),
    )

    expect(capturedTagItems).toHaveLength(5)
    for (const tag of tags.slice(0, 5)) {
      expect(html).toContain(tag.name)
    }
    for (const tag of tags.slice(5)) {
      expect(html).not.toContain(tag.name)
    }
    expect(html).toContain('显示全部 12 个标签')
    expect(html).toContain('aria-expanded="false"')
    expect(html).not.toContain('筛选标签…')
  })
})
