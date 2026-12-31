import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ToastProvider } from '@/components/ui'
import { I18nProvider } from '@/lib/i18n'
import { ShortcutsProvider } from '@/lib/shortcuts'
import type { GlobalDayCommitItem, OverviewGlobalInsights, RepoRecord } from '@/lib/tauri'
import {
  DEFAULT_AUTHOR_EMAIL_FILTER_PREF,
  type AuthorEmailFilterPref,
} from '../overview-insights-helpers'
import { OverviewContextMenu } from '../OverviewContextMenu'
import { OverviewInsightsView } from '../OverviewInsightsView'
import { OverviewView } from '../OverviewView'
import { ActivityHeatmap } from '@/modules/workspace/InsightsCharts'

vi.mock('framer-motion', async () => {
  const React = await import('react')
  const cache = new Map<string, React.ForwardRefExoticComponent<Record<string, unknown>>>()
  const motion = new Proxy(
    {},
    {
      get(_target, prop: string) {
        let comp = cache.get(prop)
        if (!comp) {
          comp = React.forwardRef((props: Record<string, unknown>, ref) => {
            const {
              initial: _initial,
              animate: _animate,
              exit: _exit,
              transition: _transition,
              layout: _layout,
              layoutId: _layoutId,
              whileHover: _whileHover,
              whileTap: _whileTap,
              ...rest
            } = props
            return React.createElement(prop, { ...rest, ref })
          })
          cache.set(prop, comp)
        }
        return comp
      },
    },
  )
  return {
    AnimatePresence: ({ children }: { children?: React.ReactNode }) => children ?? null,
    motion,
    useReducedMotion: () => true,
  }
})

const overviewDayCommitsMock = vi.fn<
  (
    repoPaths: readonly string[],
    dateYmd: string,
    options?: unknown,
  ) => Promise<GlobalDayCommitItem[]>
>()

vi.mock('@/lib/tauri', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/tauri')>()
  return {
    ...actual,
    overviewDayCommits: (
      repoPaths: readonly string[],
      dateYmd: string,
      options?: unknown,
    ) => overviewDayCommitsMock(repoPaths, dateYmd, options),
  }
})

type ListenerEntry = {
  listener: (event: unknown) => void
  capture: boolean
}

class MockEventTarget {
  private listeners = new Map<string, ListenerEntry[]>()

  addEventListener(
    type: string,
    listener: (event: unknown) => void,
    options?: boolean | { capture?: boolean },
  ): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
    const list = this.listeners.get(type) ?? []
    list.push({ listener, capture })
    this.listeners.set(type, list)
  }

  removeEventListener(
    type: string,
    listener: (event: unknown) => void,
    options?: boolean | { capture?: boolean },
  ): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
    const list = this.listeners.get(type)
    if (!list) return
    this.listeners.set(
      type,
      list.filter((entry) => !(entry.listener === listener && entry.capture === capture)),
    )
  }

  emit(type: string, event: unknown, capture: boolean): void {
    const list = [...(this.listeners.get(type) ?? [])]
    for (const entry of list) {
      if (entry.capture === capture) {
        entry.listener(event)
      }
    }
  }
}

interface MinimalDomHandle {
  teardown: () => void
  windowTarget: MockEventTarget
  documentTarget: MockEventTarget
}

function installMinimalDom(): MinimalDomHandle {
  const prevDescriptors = Object.fromEntries(
    [
      'window',
      'document',
      'navigator',
      'HTMLElement',
      'HTMLIFrameElement',
      'SVGElement',
      'Element',
      'Node',
      'ResizeObserver',
      'IS_REACT_ACT_ENVIRONMENT',
    ].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  )

  const windowTarget = new MockEventTarget()
  const documentTarget = new MockEventTarget()

  class MockNode {
    nodeType: number
    nodeName: string
    nodeValue: string | null = null
    parentNode: MockNode | null = null
    childNodes: MockNode[] = []
    ownerDocument: MockDocument | null = null

    constructor(nodeType: number, nodeName: string, ownerDocument: MockDocument | null) {
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.ownerDocument = ownerDocument
    }

    get firstChild(): MockNode | null {
      return this.childNodes[0] ?? null
    }
    get lastChild(): MockNode | null {
      return this.childNodes[this.childNodes.length - 1] ?? null
    }
    get nextSibling(): MockNode | null {
      if (!this.parentNode) return null
      const idx = this.parentNode.childNodes.indexOf(this)
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null
    }
    get previousSibling(): MockNode | null {
      if (!this.parentNode) return null
      const idx = this.parentNode.childNodes.indexOf(this)
      return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null
    }
    contains(target: MockNode | null): boolean {
      let cur: MockNode | null = target
      while (cur) {
        if (cur === this) return true
        cur = cur.parentNode
      }
      return false
    }
    appendChild<T extends MockNode>(child: T): T {
      if (child.parentNode) child.parentNode.removeChild(child)
      child.parentNode = this
      this.childNodes.push(child)
      return child
    }
    removeChild<T extends MockNode>(child: T): T {
      const idx = this.childNodes.indexOf(child)
      if (idx >= 0) {
        this.childNodes.splice(idx, 1)
        child.parentNode = null
      }
      return child
    }
    remove(): void {
      this.parentNode?.removeChild(this)
    }
    insertBefore<T extends MockNode>(child: T, refNode: MockNode | null): T {
      if (!refNode) return this.appendChild(child)
      if (child.parentNode) child.parentNode.removeChild(child)
      const idx = this.childNodes.indexOf(refNode)
      child.parentNode = this
      if (idx >= 0) this.childNodes.splice(idx, 0, child)
      else this.childNodes.push(child)
      return child
    }
    addEventListener(
      _type: string,
      _listener: (event: unknown) => void,
      _options?: boolean | { capture?: boolean },
    ): void {}
    removeEventListener(
      _type: string,
      _listener: (event: unknown) => void,
      _options?: boolean | { capture?: boolean },
    ): void {}
    dispatchEvent(): boolean {
      return true
    }
    get textContent(): string {
      if (this.nodeType === 3) return this.nodeValue ?? ''
      return this.childNodes.map((c) => c.textContent).join('')
    }
    set textContent(text: string) {
      if (this.nodeType === 3) {
        this.nodeValue = text
        return
      }
      for (const child of this.childNodes) {
        child.parentNode = null
      }
      this.childNodes = []
      if (text && this.ownerDocument) {
        this.appendChild(this.ownerDocument.createTextNode(text))
      }
    }
  }

  class MockElement extends MockNode {
    tagName: string
    namespaceURI: string
    style: Record<string, unknown> = {
      setProperty: () => {},
    }
    classList = {
      toggle: () => false,
      add: () => {},
      remove: () => {},
      contains: (token: string) =>
        (this.getAttribute('class') ?? '').split(/\s+/).includes(token),
    }
    attributes = new Map<string, string>()
    dataset: Record<string, string> = {}
    scrollTop = 0
    scrollLeft = 0
    clientWidth = 340
    offsetWidth = 340
    offsetHeight = 280
    clientHeight = 280
    scrollHeight = 280
    scrollWidth = 340
    value = ''
    type = ''
    checked = false
    disabled = false
    isContentEditable = false

    constructor(tagName: string, namespaceURI: string, ownerDocument: MockDocument) {
      const normalized =
        namespaceURI === 'http://www.w3.org/1999/xhtml' ? tagName.toUpperCase() : tagName
      super(1, normalized, ownerDocument)
      this.tagName = normalized
      this.namespaceURI = namespaceURI
    }

    get className(): string {
      return this.attributes.get('class') ?? ''
    }
    set className(val: string) {
      this.attributes.set('class', String(val))
    }

    setAttribute(name: string, val: string): void {
      this.attributes.set(name, String(val))
      if (name === 'disabled') this.disabled = true
      if (name === 'type') this.type = String(val)
    }
    setAttributeNS(_ns: string | null, name: string, val: string): void {
      this.attributes.set(name, String(val))
    }
    getAttribute(name: string): string | null {
      return this.attributes.get(name) ?? null
    }
    removeAttribute(name: string): void {
      this.attributes.delete(name)
      if (name === 'disabled') this.disabled = false
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name)
    }
    focus(): void {
      if (this.ownerDocument) {
        this.ownerDocument.activeElement = this
      }
    }
    blur(): void {}
    matches(): boolean {
      return false
    }
    closest(): MockElement | null {
      return null
    }
    getBoundingClientRect() {
      return {
        top: 40,
        left: 80,
        right: 240,
        bottom: 76,
        width: 160,
        height: 36,
        x: 80,
        y: 40,
      }
    }

    querySelectorAll(selector: string): MockElement[] {
      const matches: MockElement[] = []
      const tagAttrMatch = selector.match(
        /^([a-zA-Z0-9_-]+)\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/,
      )
      const attrMatch = selector.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/)
      const upper = selector.toUpperCase()
      const visit = (node: MockNode) => {
        for (const child of node.childNodes) {
          if (child instanceof MockElement) {
            if (tagAttrMatch) {
              const [, rawTag, attrName, attrVal] = tagAttrMatch
              const tagOk =
                child.tagName === rawTag.toUpperCase() || child.tagName === rawTag
              if (
                tagOk &&
                child.hasAttribute(attrName) &&
                (attrVal === undefined || child.getAttribute(attrName) === attrVal)
              ) {
                matches.push(child)
              }
            } else if (attrMatch) {
              const [, attrName, attrVal] = attrMatch
              if (
                child.hasAttribute(attrName) &&
                (attrVal === undefined || child.getAttribute(attrName) === attrVal)
              ) {
                matches.push(child)
              }
            } else if (child.tagName === upper || child.tagName === selector) {
              matches.push(child)
            }
            visit(child)
          }
        }
      }
      visit(this)
      return matches
    }

    querySelector(selector: string): MockElement | null {
      return this.querySelectorAll(selector)[0] ?? null
    }
  }

  class MockIFrameElement extends MockElement {}

  class MockDocument extends MockNode {
    documentElement: MockElement
    body: MockElement
    activeElement: MockElement
    defaultView: Record<string, unknown> | null = null

    constructor() {
      super(9, '#document', null)
      this.ownerDocument = this
      this.documentElement = new MockElement('html', 'http://www.w3.org/1999/xhtml', this)
      this.body = new MockElement('body', 'http://www.w3.org/1999/xhtml', this)
      this.documentElement.appendChild(this.body)
      this.appendChild(this.documentElement)
      this.activeElement = this.body
    }

    createElement(tag: string): MockElement {
      return new MockElement(tag, 'http://www.w3.org/1999/xhtml', this)
    }
    createElementNS(ns: string, tag: string): MockElement {
      return new MockElement(tag, ns, this)
    }
    createTextNode(text: string): MockNode {
      const node = new MockNode(3, '#text', this)
      node.nodeValue = text
      return node
    }
    createComment(text: string): MockNode {
      const node = new MockNode(8, '#comment', this)
      node.nodeValue = text
      return node
    }
    addEventListener(
      type: string,
      listener: (event: unknown) => void,
      options?: boolean | { capture?: boolean },
    ): void {
      documentTarget.addEventListener(type, listener, options)
    }
    removeEventListener(
      type: string,
      listener: (event: unknown) => void,
      options?: boolean | { capture?: boolean },
    ): void {
      documentTarget.removeEventListener(type, listener, options)
    }
    querySelectorAll(selector: string): MockElement[] {
      return this.documentElement.querySelectorAll(selector)
    }
    querySelector(selector: string): MockElement | null {
      return this.documentElement.querySelector(selector)
    }
  }

  const doc = new MockDocument()
  const storage = new Map<string, string>()

  const win: Record<string, unknown> = {
    document: doc,
    innerWidth: 1280,
    innerHeight: 800,
    navigator: { userAgent: 'Mozilla/5.0 (Macintosh)', platform: 'MacIntel', language: 'zh-CN' },
    matchMedia: () => ({
      matches: false,
      media: '',
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    }),
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, val: string) => {
        storage.set(key, String(val))
      },
      removeItem: (key: string) => {
        storage.delete(key)
      },
    },
    addEventListener: (
      type: string,
      listener: (event: unknown) => void,
      options?: boolean | { capture?: boolean },
    ) => {
      windowTarget.addEventListener(type, listener, options)
    },
    removeEventListener: (
      type: string,
      listener: (event: unknown) => void,
      options?: boolean | { capture?: boolean },
    ) => {
      windowTarget.removeEventListener(type, listener, options)
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: (cb: FrameRequestCallback) =>
      globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => globalThis.clearTimeout(id),
    HTMLElement: MockElement,
    HTMLIFrameElement: MockIFrameElement,
    SVGElement: MockElement,
    Element: MockElement,
    Node: MockNode,
  }
  doc.defaultView = win

  const defineGlobal = (key: string, value: unknown) => {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }

  defineGlobal('window', win)
  defineGlobal('document', doc)
  defineGlobal('navigator', win.navigator)
  defineGlobal('HTMLElement', MockElement)
  defineGlobal('HTMLIFrameElement', MockIFrameElement)
  defineGlobal('SVGElement', MockElement)
  defineGlobal('Element', MockElement)
  defineGlobal('Node', MockNode)
  defineGlobal('ResizeObserver', undefined)
  defineGlobal('IS_REACT_ACT_ENVIRONMENT', true)

  return {
    windowTarget,
    documentTarget,
    teardown: () => {
      for (const [key, desc] of Object.entries(prevDescriptors)) {
        if (!desc) {
          Reflect.deleteProperty(globalThis, key)
        } else {
          Object.defineProperty(globalThis, key, desc)
        }
      }
    },
  }
}

function getReactProps(node: Element): Record<string, unknown> {
  const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'))
  return key ? ((node as unknown as Record<string, Record<string, unknown>>)[key] ?? {}) : {}
}

function invokeReactEventBubble(
  target: Element,
  propName: string,
  extra: Record<string, unknown> = {},
): void {
  let stopped = false
  let prevented = false
  let cur: Node | null = target
  while (cur && !stopped) {
    if (cur instanceof Element) {
      const handler = getReactProps(cur)[propName]
      if (typeof handler === 'function') {
        if (propName === 'onClick' && (cur as HTMLButtonElement).disabled) {
          return
        }
        handler({
          target,
          currentTarget: cur,
          bubbles: true,
          defaultPrevented: prevented,
          preventDefault: () => {
            prevented = true
          },
          stopPropagation: () => {
            stopped = true
          },
          ...extra,
        })
      }
    }
    cur = cur.parentNode
  }
}

const SAMPLE_REPOS: RepoRecord[] = [
  {
    id: 'repo-1',
    name: 'MonoGit',
    path: '/Users/dev/MonoGit',
    headLabel: 'main',
    groupId: null,
    sortOrder: 0,
    pinnedAt: null,
    lastOpenedAt: 100,
    createdAt: 1,
  },
  {
    id: 'repo-2',
    name: 'CoreEngine',
    path: '/Users/dev/CoreEngine',
    headLabel: 'main',
    groupId: null,
    sortOrder: 1,
    pinnedAt: null,
    lastOpenedAt: 90,
    createdAt: 1,
  },
]

const SAMPLE_GLOBAL_INSIGHTS: OverviewGlobalInsights = {
  scannedAt: 1_760_000_000_000,
  elapsedMs: 18,
  cacheHits: 2,
  repoCount: 2,
  totalCommits: 420,
  currentStreakDays: 12,
  longestStreakDays: 31,
  todayCommits: 4,
  totalSloc: 42810,
  totalFiles: 312,
  recent30dAdded: 950,
  recent30dDeleted: 1420,
  days: [
    { date: '2026-12-20', commits: 6, additions: 120, deletions: 40 },
    { date: '2026-12-21', commits: 3, additions: 50, deletions: 80 },
  ],
  hourlyCounts: [
    0, 0, 0, 0, 0, 0, 0, 0, 4, 10, 12, 6, 4, 8, 12, 14, 9, 5, 3, 18, 45, 52, 30, 6,
  ],
  authorEmails: [
    { email: 'dawn@example.com', commits: 320, isConfigured: true },
    { email: 'work@company.com', commits: 100, isConfigured: true },
    { email: 'collab@company.com', commits: 55, isConfigured: false },
  ],
  repos: [
    {
      repoPath: '/Users/dev/MonoGit',
      primaryLanguageKey: 'typescript',
      primaryLanguageName: 'TypeScript',
      secondaryLanguageName: 'Rust',
      sloc: 30810,
      totalFiles: 220,
      recent30dAdded: 600,
      recent30dDeleted: 1100,
      recent30dNet: -500,
      error: null,
    },
    {
      repoPath: '/Users/dev/CoreEngine',
      primaryLanguageKey: 'rust',
      primaryLanguageName: 'Rust',
      secondaryLanguageName: null,
      sloc: 12000,
      totalFiles: 92,
      recent30dAdded: 350,
      recent30dDeleted: 320,
      recent30dNet: 30,
      error: null,
    },
  ],
}

async function flushMicrotasks() {
  await Promise.resolve()
  await Promise.resolve()
}

describe('OverviewInsightsView & OverviewView subview integration', () => {
  let dom: MinimalDomHandle | null = null
  let activeRoot: Root | null = null
  let activeContainer: HTMLElement | null = null

  beforeEach(() => {
    dom = installMinimalDom()
    overviewDayCommitsMock.mockReset()
  })

  afterEach(async () => {
    if (activeRoot) {
      await act(async () => {
        activeRoot?.unmount()
      })
      activeRoot = null
    }
    activeContainer?.remove()
    activeContainer = null
    dom?.teardown()
    dom = null
  })

  async function renderInsightsView(overrides?: {
    authorFilter?: AuthorEmailFilterPref
    onTimeRangeChange?: (next: '52w' | 'year') => void
    onAuthorFilterChange?: (next: AuthorEmailFilterPref) => void
    onRefresh?: () => void
    onOpenRepoInsights?: (repoId: string) => void
  }) {
    const container = document.createElement('div')
    document.body.appendChild(container)
    activeContainer = container
    const root = createRoot(container)
    activeRoot = root

    await act(async () => {
      root.render(
        <I18nProvider>
          <OverviewInsightsView
            repos={SAMPLE_REPOS}
            data={SAMPLE_GLOBAL_INSIGHTS}
            loading={false}
            error={null}
            timeRange="52w"
            onTimeRangeChange={overrides?.onTimeRangeChange ?? (() => {})}
            authorFilter={overrides?.authorFilter ?? DEFAULT_AUTHOR_EMAIL_FILTER_PREF}
            onAuthorFilterChange={overrides?.onAuthorFilterChange ?? (() => {})}
            onRefresh={overrides?.onRefresh ?? (() => {})}
            onOpenRepoInsights={overrides?.onOpenRepoInsights}
          />
        </I18nProvider>,
      )
      await flushMicrotasks()
    })
    return container
  }

  it('renders personal metrics, net slimming badge, 24h rhythm peak, and opens repo insights on row click', async () => {
    const onOpenRepoInsights = vi.fn()
    const container = await renderInsightsView({ onOpenRepoInsights })

    const text = container.textContent ?? ''
    expect(text).toContain('已命中 SQLite 缓存 · 18 ms')
    expect(text).toContain('仅我的提交 · 2 邮箱')
    expect(text).toContain('净瘦身 · 删除大于新增')
    expect(text).toContain('42.8k')
    expect(text).toContain('峰值时段 20:00–23:00')
    expect(text).toContain('MonoGit')
    expect(text).toContain('CoreEngine')

    const peakBar = container.querySelector('rect[data-hour="21"]')
    expect(peakBar?.getAttribute('data-peak')).toBe('true')
    expect(peakBar?.getAttribute('fill')).toBe('var(--chart-1)')

    const repoRow = container.querySelector(
      'tr[data-repo-insights-row="/Users/dev/MonoGit"]',
    )
    expect(repoRow).not.toBeNull()
    await act(async () => {
      if (repoRow) invokeReactEventBubble(repoRow, 'onClick')
    })
    expect(onOpenRepoInsights).toHaveBeenCalledWith('repo-1')
  })

  it('expands inline day commit list on active heatmap cell click without leaving card', async () => {
    overviewDayCommitsMock.mockResolvedValue([
      {
        repoPath: '/Users/dev/MonoGit',
        hash: 'abcdef1234567890',
        shortHash: 'abcdef1',
        subject: 'feat: global overview insights',
        authorEmail: 'dawn@example.com',
        timeHm: '21:18',
        additions: 120,
        deletions: 40,
      },
    ])

    const container = await renderInsightsView()
    const cell = container.querySelector('rect[data-date="2026-12-20"]')
    expect(cell).not.toBeNull()

    await act(async () => {
      if (cell) invokeReactEventBubble(cell, 'onClick')
      await flushMicrotasks()
    })

    expect(overviewDayCommitsMock).toHaveBeenCalledWith(
      ['/Users/dev/MonoGit', '/Users/dev/CoreEngine'],
      '2026-12-20',
      {
        authorEmails: null,
        includeAllAuthors: false,
        includeMerges: true,
      },
    )
    const dayPanel = container.querySelector('[data-day-commits-panel="2026-12-20"]')
    expect(dayPanel).not.toBeNull()
    expect(dayPanel?.textContent).toContain('MonoGit')
    expect(dayPanel?.textContent).toContain('abcdef1')
    expect(dayPanel?.textContent).toContain('feat: global overview insights')
  })

  it('opens author email filter popover, toggles options, and closes on Escape', async () => {
    const onAuthorFilterChange = vi.fn()
    const container = await renderInsightsView({ onAuthorFilterChange })

    const trigger = container.querySelector('button[aria-haspopup="dialog"]')
    expect(trigger).not.toBeNull()

    await act(async () => {
      if (trigger) invokeReactEventBubble(trigger, 'onClick')
      await flushMicrotasks()
    })

    const dialog = document.body.querySelector('div[role="dialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.textContent).toContain('dawn@example.com')
    expect(dialog?.textContent).toContain('collab@company.com')

    const checkboxes = dialog?.querySelectorAll('input[type="checkbox"]') ?? []
    expect(checkboxes.length).toBe(4)

    const labels = dialog?.querySelectorAll('label') ?? []
    expect(labels.length).toBe(4)
    for (const label of labels) {
      expect(label.className).toContain('has-[:focus-visible]:ring-2')
      expect(label.className).toContain('has-[:focus-visible]:ring-[var(--focus-ring)]')
    }

    await act(async () => {
      const includeAllInput = checkboxes[0] as HTMLInputElement
      includeAllInput.checked = true
      invokeReactEventBubble(includeAllInput, 'onChange')
    })
    expect(onAuthorFilterChange).toHaveBeenCalledWith({
      mode: 'auto',
      emails: [],
      includeAllAuthors: true,
    })

    // Esc closes the floating popover cleanly
    await act(async () => {
      dom?.documentTarget.emit(
        'keydown',
        { key: 'Escape', preventDefault: () => {}, stopPropagation: () => {} },
        false,
      )
      await flushMicrotasks()
    })
    expect(document.body.querySelector('div[role="dialog"]')).toBeNull()
  })

  it('supports switching between Repositories, Insights, and Storage in OverviewView while preserving repos view', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    activeContainer = container
    const root = createRoot(container)
    activeRoot = root

    const onOpenRepoInsights = vi.fn()
    await act(async () => {
      root.render(
        <I18nProvider>
          <ShortcutsProvider>
            <ToastProvider>
              <OverviewView
                groups={[]}
                repos={SAMPLE_REPOS}
                summaries={{}}
                openRepoIds={[]}
                focusSearchToken={0}
                fetchingAll={false}
                hydrated
                onOpenRepo={() => {}}
                onAddRepo={() => {}}
                onCloneRepo={() => {}}
                onInitRepo={() => {}}
                onConfigureRemotes={() => {}}
                onRemoveRepo={() => {}}
                onTogglePinRepo={() => {}}
                onCopyRepoPath={() => {}}
                onRevealRepoPath={() => {}}
                onCreateGroup={async () => null}
                onRenameGroup={async () => true}
                onToggleGroupCollapse={() => {}}
                onRequestDeleteGroup={() => {}}
                onReorderCommit={() => {}}
                onFetchAll={() => {}}
                globalInsights={{
                  data: SAMPLE_GLOBAL_INSIGHTS,
                  loading: false,
                  error: null,
                  timeRange: '52w',
                  onTimeRangeChange: () => {},
                  authorFilter: DEFAULT_AUTHOR_EMAIL_FILTER_PREF,
                  onAuthorFilterChange: () => {},
                  onRefresh: () => {},
                  onOpenRepoInsights,
                }}
              />
            </ToastProvider>
          </ShortcutsProvider>
        </I18nProvider>,
      )
      await flushMicrotasks()
    })

    // Defaults to repositories view
    expect(container.textContent).toContain('全部获取')
    expect(container.textContent).not.toContain('PERSONAL OVERVIEW')

    const insightsTabBtn = container.querySelector('button[data-overview-subview="insights"]')
    expect(insightsTabBtn).not.toBeNull()

    await act(async () => {
      if (insightsTabBtn) invokeReactEventBubble(insightsTabBtn, 'onClick')
      await flushMicrotasks()
    })

    expect(container.textContent).toContain('PERSONAL OVERVIEW')
    expect(container.textContent).toContain('42.8k')

    const storageTabBtn = container.querySelector('button[data-overview-subview="storage"]')
    expect(storageTabBtn).not.toBeNull()

    await act(async () => {
      if (storageTabBtn) invokeReactEventBubble(storageTabBtn, 'onClick')
      await flushMicrotasks()
    })

    expect(container.textContent).toContain('STORAGE OVERVIEW')
    expect(container.textContent).toContain('轻量存储清理概览')
    expect(container.textContent).not.toContain('GLOBAL CACHES')

    const reposTabBtn = container.querySelector('button[data-overview-subview="repos"]')
    expect(reposTabBtn).not.toBeNull()

    await act(async () => {
      if (reposTabBtn) invokeReactEventBubble(reposTabBtn, 'onClick')
      await flushMicrotasks()
    })

    expect(container.textContent).toContain('全部获取')
  })

  it('renders clean cache menu action in OverviewContextMenu and disables when repo unavailable', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    activeContainer = container
    const root = createRoot(container)
    activeRoot = root

    const onOpenRepoCache = vi.fn()
    const onClose = vi.fn()

    await act(async () => {
      root.render(
        <I18nProvider>
          <OverviewContextMenu
            menu={{
              kind: 'repo',
              repo: SAMPLE_REPOS[0],
              left: 100,
              top: 100,
              triggerEl: null,
            }}
            groups={[]}
            repos={SAMPLE_REPOS}
            summaries={{}}
            onClose={onClose}
            onAddRepo={() => {}}
            onCloneRepo={() => {}}
            onConfigureRemotes={() => {}}
            onOpenRepoCache={onOpenRepoCache}
            onRemoveRepo={() => {}}
            onTogglePinRepo={() => {}}
            onCopyRepoPath={() => {}}
            onRevealRepoPath={() => {}}
            onCreateGroup={async () => null}
            onToggleGroupCollapse={() => {}}
            onRequestDeleteGroup={() => {}}
            onReorderCommit={() => {}}
            onStartRenameGroup={() => {}}
          />
        </I18nProvider>,
      )
      await flushMicrotasks()
    })

    const cacheMenuBtn = Array.from(
      document.body.querySelectorAll('button[role="menuitem"]'),
    ).find((b) => b.textContent?.includes('清理构建缓存')) as HTMLButtonElement | undefined
    expect(cacheMenuBtn).toBeDefined()
    expect(cacheMenuBtn?.disabled).toBe(false)

    await act(async () => {
      if (cacheMenuBtn) invokeReactEventBubble(cacheMenuBtn, 'onClick')
      await flushMicrotasks()
    })
    expect(onClose).toHaveBeenCalledWith(false)
    expect(onOpenRepoCache).toHaveBeenCalledWith(SAMPLE_REPOS[0])

    // When repo is unavailable, clean cache menu item should be disabled
    await act(async () => {
      root.render(
        <I18nProvider>
          <OverviewContextMenu
            menu={{
              kind: 'repo',
              repo: SAMPLE_REPOS[0],
              left: 100,
              top: 100,
              triggerEl: null,
            }}
            groups={[]}
            repos={SAMPLE_REPOS}
            summaries={{
              [SAMPLE_REPOS[0].path]: {
                path: SAMPLE_REPOS[0].path,
                branch: null,
                isDetached: false,
                upstream: null,
                ahead: 0,
                behind: 0,
                changeCount: 0,
                hasRemote: false,
                lastCommitAt: null,
                error: 'Missing directory',
                errorKind: 'missing',
              },
            }}
            onClose={onClose}
            onAddRepo={() => {}}
            onCloneRepo={() => {}}
            onConfigureRemotes={() => {}}
            onOpenRepoCache={onOpenRepoCache}
            onRemoveRepo={() => {}}
            onTogglePinRepo={() => {}}
            onCopyRepoPath={() => {}}
            onRevealRepoPath={() => {}}
            onCreateGroup={async () => null}
            onToggleGroupCollapse={() => {}}
            onRequestDeleteGroup={() => {}}
            onReorderCommit={() => {}}
            onStartRenameGroup={() => {}}
          />
        </I18nProvider>,
      )
      await flushMicrotasks()
    })

    const disabledBtn = Array.from(
      document.body.querySelectorAll('button[role="menuitem"]'),
    ).find((b) => b.textContent?.includes('清理构建缓存')) as HTMLButtonElement | undefined
    expect(disabledBtn?.disabled).toBe(true)
  })

  it('bounds early-year heatmap canvas width proportionally while preserving full 52-week span', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    activeContainer = container
    const root = createRoot(container)
    activeRoot = root

    // Early January (10 days) should stay compact instead of stretching to >= 520px
    await act(async () => {
      root.render(
        <I18nProvider>
          <ActivityHeatmap
            days={[{ date: '2026-01-05', commits: 2, additions: 20, deletions: 5 }]}
            palette="mono"
            totalDays={10}
            referenceEndDate="2026-01-10"
          />
        </I18nProvider>,
      )
      await flushMicrotasks()
    })

    const earlyCanvas = container.querySelector('[data-heatmap-canvas="true"]') as HTMLElement | null
    expect(earlyCanvas).not.toBeNull()
    const earlyMin = Number.parseInt(String(earlyCanvas?.style.minWidth ?? '0'), 10)
    const earlyMax = Number.parseInt(String(earlyCanvas?.style.maxWidth ?? '0'), 10)
    expect(earlyMin).toBeGreaterThan(0)
    expect(earlyMin).toBeLessThan(120)
    expect(earlyMax).toBeGreaterThan(earlyMin)
    expect(earlyMax).toBeLessThan(200)

    // 52 weeks should still preserve >= 520px minWidth and full desktop maxWidth
    await act(async () => {
      root.render(
        <I18nProvider>
          <ActivityHeatmap
            days={SAMPLE_GLOBAL_INSIGHTS.days}
            palette="mono"
            totalDays={365}
            referenceEndDate="2026-12-28"
          />
        </I18nProvider>,
      )
      await flushMicrotasks()
    })

    const fullCanvas = container.querySelector('[data-heatmap-canvas="true"]') as HTMLElement | null
    const fullMin = Number.parseInt(String(fullCanvas?.style.minWidth ?? '0'), 10)
    const fullMax = Number.parseInt(String(fullCanvas?.style.maxWidth ?? '0'), 10)
    expect(fullMin).toBeGreaterThanOrEqual(520)
    expect(fullMax).toBeGreaterThan(1200)
  })
})
