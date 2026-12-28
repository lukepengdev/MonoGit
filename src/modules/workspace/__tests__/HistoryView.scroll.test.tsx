import { act, type ChangeEvent } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n'
import type { BranchInfo, CommitSummary } from '@/lib/tauri'
import {
  HistoryView,
  type HistoryScrollRequest,
  type HistoryViewProps,
} from '../HistoryView'

const scrollToIndexMock = vi.fn()
const measureMock = vi.fn()
let lastTimelineCount = 0

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: (opts: {
    count: number
    getItemKey?: (index: number) => unknown
  }) => {
    if (opts.getItemKey) {
      lastTimelineCount = opts.count
      return {
        getVirtualItems: () => [],
        getTotalSize: () => opts.count * 40,
        scrollToIndex: scrollToIndexMock,
        measure: measureMock,
      }
    }
    return {
      getVirtualItems: () => [],
      getTotalSize: () => opts.count * 34,
      scrollToIndex: vi.fn(),
    }
  },
}))

interface MinimalDomHandle {
  rafQueue: Map<number, FrameRequestCallback>
  flushRaf: () => void
  dispatchWindowKeyDown: (init: { key: string; metaKey?: boolean; ctrlKey?: boolean }) => void
  teardown: () => void
}

function installMinimalDom(): MinimalDomHandle {
  let nextRafId = 1
  const rafQueue = new Map<number, FrameRequestCallback>()
  const windowListeners = new Map<string, Set<(event: unknown) => void>>()
  const prevGlobals = {
    window: Reflect.get(globalThis, 'window'),
    document: Reflect.get(globalThis, 'document'),
    navigator: Reflect.get(globalThis, 'navigator'),
    HTMLElement: Reflect.get(globalThis, 'HTMLElement'),
    HTMLIFrameElement: Reflect.get(globalThis, 'HTMLIFrameElement'),
    SVGElement: Reflect.get(globalThis, 'SVGElement'),
    Element: Reflect.get(globalThis, 'Element'),
    Node: Reflect.get(globalThis, 'Node'),
    IS_REACT_ACT_ENVIRONMENT: Reflect.get(globalThis, 'IS_REACT_ACT_ENVIRONMENT'),
  }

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

    appendChild<T extends MockNode>(child: T): T {
      if (child.parentNode) {
        child.parentNode.removeChild(child)
      }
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

    insertBefore<T extends MockNode>(child: T, refNode: MockNode | null): T {
      if (!refNode) return this.appendChild(child)
      if (child.parentNode) {
        child.parentNode.removeChild(child)
      }
      const idx = this.childNodes.indexOf(refNode)
      child.parentNode = this
      if (idx >= 0) {
        this.childNodes.splice(idx, 0, child)
      } else {
        this.childNodes.push(child)
      }
      return child
    }

    addEventListener(): void {}
    removeEventListener(): void {}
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
    style: Record<string, string> = {}
    attributes = new Map<string, string>()
    scrollTop = 0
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

    setAttribute(name: string, val: string): void {
      this.attributes.set(name, String(val))
    }

    setAttributeNS(_ns: string | null, name: string, val: string): void {
      this.attributes.set(name, String(val))
    }

    getAttribute(name: string): string | null {
      return this.attributes.get(name) ?? null
    }

    removeAttribute(name: string): void {
      this.attributes.delete(name)
    }

    hasAttribute(name: string): boolean {
      return this.attributes.has(name)
    }

    focus(): void {}
    blur(): void {}
    closest(): MockElement | null {
      return null
    }

    getBoundingClientRect() {
      return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 }
    }

    querySelectorAll(tag: string): MockElement[] {
      const upper = tag.toUpperCase()
      const matches: MockElement[] = []
      const visit = (node: MockNode) => {
        for (const child of node.childNodes) {
          if (child instanceof MockElement) {
            if (child.tagName === upper || child.tagName === tag) {
              matches.push(child)
            }
            visit(child)
          }
        }
      }
      visit(this)
      return matches
    }

    querySelector(tag: string): MockElement | null {
      return this.querySelectorAll(tag)[0] ?? null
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
      this.activeElement = this.body
      this.appendChild(this.documentElement)
      this.documentElement.appendChild(this.body)
    }

    createElement(tag: string): MockElement {
      return new MockElement(tag, 'http://www.w3.org/1999/xhtml', this)
    }

    createElementNS(ns: string, tag: string): MockElement {
      return new MockElement(tag, ns || 'http://www.w3.org/1999/xhtml', this)
    }

    createTextNode(text: string): MockNode {
      const node = new MockNode(3, '#text', this)
      node.nodeValue = String(text)
      return node
    }

    createComment(text: string): MockNode {
      const node = new MockNode(8, '#comment', this)
      node.nodeValue = String(text)
      return node
    }
  }

  const doc = new MockDocument()
  const win: Record<string, unknown> = {
    document: doc,
    navigator: { language: 'zh-CN', languages: ['zh-CN'] },
    HTMLElement: MockElement,
    HTMLIFrameElement: MockIFrameElement,
    SVGElement: MockElement,
    Element: MockElement,
    Node: MockNode,
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: (type: string, cb: (event: unknown) => void) => {
      let set = windowListeners.get(type)
      if (!set) {
        set = new Set()
        windowListeners.set(type, set)
      }
      set.add(cb)
    },
    removeEventListener: (type: string, cb: (event: unknown) => void) => {
      windowListeners.get(type)?.delete(cb)
    },
    dispatchEvent: () => true,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: (cb: FrameRequestCallback): number => {
      const id = nextRafId++
      rafQueue.set(id, cb)
      return id
    },
    cancelAnimationFrame: (id: number): void => {
      rafQueue.delete(id)
    },
  }
  doc.defaultView = win

  Object.defineProperty(globalThis, 'window', { value: win, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'document', { value: doc, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'navigator', {
    value: win.navigator,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, 'HTMLElement', {
    value: MockElement,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, 'HTMLIFrameElement', {
    value: MockIFrameElement,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, 'SVGElement', {
    value: MockElement,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, 'Element', {
    value: MockElement,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, 'Node', {
    value: MockNode,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
    writable: true,
  })

  return {
    rafQueue,
    flushRaf: () => {
      const entries = Array.from(rafQueue.entries())
      rafQueue.clear()
      for (const [, cb] of entries) {
        cb(16)
      }
    },
    dispatchWindowKeyDown: (init) => {
      const event = {
        key: init.key,
        metaKey: Boolean(init.metaKey),
        ctrlKey: Boolean(init.ctrlKey),
        altKey: false,
        shiftKey: false,
        isComposing: false,
        defaultPrevented: false,
        target: doc.body,
        preventDefault() {
          this.defaultPrevented = true
        },
      }
      for (const listener of windowListeners.get('keydown') ?? []) {
        listener(event)
      }
    },
    teardown: () => {
      for (const [key, val] of Object.entries(prevGlobals)) {
        if (val === undefined) {
          Reflect.deleteProperty(globalThis, key)
        } else {
          Object.defineProperty(globalThis, key, {
            value: val,
            configurable: true,
            writable: true,
          })
        }
      }
    },
  }
}

function makeCommit(
  hash: string,
  subject: string,
  refs: CommitSummary['refs'] = [],
  overrides: Partial<CommitSummary> = {},
): CommitSummary {
  return {
    hash,
    shortHash: hash.slice(0, 7),
    parents: [],
    authorName: 'DeveloperDawn',
    authorEmail: 'dawn@monogit.dev',
    authoredAt: 1760000000,
    subject,
    body: '',
    refs,
    ...overrides,
  }
}

const COMMITS: CommitSummary[] = [
  makeCommit('1111111111111111111111111111111111111111', 'chore: head commit', [
    { name: 'main', kind: 'head' },
  ]),
  makeCommit('2222222222222222222222222222222222222222', 'feat: second commit'),
  makeCommit(
    '3333333333333333333333333333333333333333',
    'fix: target branch commit',
    [{ name: 'feat/target', kind: 'local' }],
    { authorName: 'Alice', authorEmail: 'alice@example.org' },
  ),
  makeCommit('4444444444444444444444444444444444444444', 'docs: fourth commit'),
]

const BRANCHES: BranchInfo[] = [
  {
    name: 'main',
    isCurrent: true,
    isRemote: false,
    remoteName: null,
    isMerged: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    commitHash: '1111111',
    commitSubject: 'chore: head commit',
    worktreePath: null,
    worktreeAgent: null,
  },
  {
    name: 'feat/target',
    isCurrent: false,
    isRemote: false,
    remoteName: null,
    isMerged: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    commitHash: '3333333',
    commitSubject: 'fix: target branch commit',
    worktreePath: null,
    worktreeAgent: null,
  },
]

function buildProps(overrides: Partial<HistoryViewProps> = {}): HistoryViewProps {
  return {
    branches: BRANCHES,
    currentBranch: 'main',
    isDetached: false,
    commits: COMMITS,
    hasMore: false,
    loading: false,
    loadingMore: false,
    mutating: false,
    historyCurrentOnly: false,
    selectedCommit: COMMITS[0],
    commitFiles: [],
    loadingCommitFiles: false,
    onHistoryScopeChange: () => {},
    onRefresh: () => {},
    onLoadMore: () => {},
    onSelectCommit: () => {},
    onOpenReview: () => {},
    onRequestMergeCommit: () => {},
    onRequestCreateBranchFromCommit: () => {},
    onOpenCommitMenu: () => {},
    onOpenBranchMenu: () => {},
    onCopyHash: () => {},
    onCopyEmail: () => {},
    ...overrides,
  }
}

function getReactElementProps<T = Record<string, unknown>>(el: HTMLElement): T {
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'))
  if (!key) {
    throw new Error('React internal props not found on element')
  }
  return Reflect.get(el, key) as T
}

function getReactInputProps(input: HTMLInputElement): {
  value?: string
  onChange?: (event: ChangeEvent<HTMLInputElement>) => void
} {
  return getReactElementProps(input)
}

describe('HistoryView virtualizer scroll behavior', () => {
  let dom: MinimalDomHandle
  let container: HTMLDivElement
  let root: Root | null = null

  beforeEach(() => {
    scrollToIndexMock.mockReset()
    measureMock.mockReset()
    lastTimelineCount = 0
    dom = installMinimalDom()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    if (root) {
      const currentRoot = root
      root = null
      act(() => {
        currentRoot.unmount()
      })
    }
    dom.teardown()
  })

  function renderView(props: HistoryViewProps) {
    act(() => {
      root!.render(
        <I18nProvider>
          <HistoryView {...props} />
        </I18nProvider>,
      )
    })
  }

  it('scrolls virtualizer to target commit index (align: center) and calls onScrollRequestHandled(seq)', () => {
    const onHandled = vi.fn()
    const scrollRequest: HistoryScrollRequest = {
      commitHash: COMMITS[2].hash,
      seq: 1,
    }

    renderView(
      buildProps({
        selectedCommit: COMMITS[2],
        scrollRequest,
        onScrollRequestHandled: onHandled,
      }),
    )

    // COMMITS share the "earlier" bucket so index 0 is the day-header row -> COMMITS[2] sits at index 3
    expect(scrollToIndexMock).toHaveBeenCalledTimes(1)
    expect(scrollToIndexMock).toHaveBeenLastCalledWith(3, { align: 'center' })
    expect(onHandled).toHaveBeenCalledTimes(1)
    expect(onHandled).toHaveBeenCalledWith(1)

    // Follow-up requestAnimationFrame re-centers accurately after layout
    act(() => {
      dom.flushRaf()
    })
    expect(scrollToIndexMock).toHaveBeenCalledTimes(2)
    expect(scrollToIndexMock).toHaveBeenNthCalledWith(2, 3, { align: 'center' })

    // Re-rendering with the same seq does not scroll or handle a second time
    renderView(
      buildProps({
        selectedCommit: COMMITS[2],
        scrollRequest,
        onScrollRequestHandled: onHandled,
        mutating: true,
      }),
    )
    expect(scrollToIndexMock).toHaveBeenCalledTimes(2)
    expect(onHandled).toHaveBeenCalledTimes(1)
  })

  it('scrolls again when a subsequent scrollRequest arrives with a higher seq (including same commit hash)', () => {
    const onHandled = vi.fn()

    renderView(
      buildProps({
        selectedCommit: COMMITS[2],
        scrollRequest: { commitHash: COMMITS[2].hash, seq: 1 },
        onScrollRequestHandled: onHandled,
      }),
    )
    act(() => {
      dom.flushRaf()
    })
    scrollToIndexMock.mockClear()
    onHandled.mockClear()

    // Re-focusing the exact same branch/commit hash with seq: 2 after manual scroll
    renderView(
      buildProps({
        selectedCommit: COMMITS[2],
        scrollRequest: { commitHash: COMMITS[2].hash, seq: 2 },
        onScrollRequestHandled: onHandled,
      }),
    )

    expect(scrollToIndexMock).toHaveBeenCalledWith(3, { align: 'center' })
    expect(onHandled).toHaveBeenCalledTimes(1)
    expect(onHandled).toHaveBeenCalledWith(2)
  })

  it('clears an active search query hiding the target commit and scrolls once unfiltered', () => {
    const onHandled = vi.fn()

    renderView(
      buildProps({
        selectedCommit: COMMITS[0],
        scrollRequest: null,
        onScrollRequestHandled: onHandled,
      }),
    )

    const input = container.querySelector('input') as HTMLInputElement | null
    expect(input).not.toBeNull()

    // Filter down to only COMMITS[0] ("head commit"), hiding COMMITS[2]
    act(() => {
      const inputProps = getReactInputProps(input!)
      inputProps.onChange?.({
        target: { value: 'head commit' },
      } as ChangeEvent<HTMLInputElement>)
    })
    expect(getReactInputProps(input!).value).toBe('head commit')
    scrollToIndexMock.mockClear()

    // Dispatch scrollRequest targeting COMMITS[2] which is currently filtered out
    renderView(
      buildProps({
        selectedCommit: COMMITS[2],
        scrollRequest: { commitHash: COMMITS[2].hash, seq: 5 },
        onScrollRequestHandled: onHandled,
      }),
    )

    expect(getReactInputProps(input!).value).toBe('')
    expect(scrollToIndexMock).toHaveBeenCalledWith(3, { align: 'center' })
    expect(onHandled).toHaveBeenCalledTimes(1)
    expect(onHandled).toHaveBeenCalledWith(5)
  })

  it('scrolls to selectedCommit at index > 0 on initial mount when no scrollRequest is pending', () => {
    renderView(
      buildProps({
        selectedCommit: COMMITS[3],
        scrollRequest: null,
      }),
    )

    // Day-header at index 0 pushes COMMITS[3] to virtual index 4
    expect(scrollToIndexMock).toHaveBeenCalledTimes(1)
    expect(scrollToIndexMock).toHaveBeenCalledWith(4, { align: 'center' })
  })

  it('waits while loadingMore when target commit is not yet loaded, then scrolls once loaded', () => {
    const onHandled = vi.fn()
    const deepCommit = makeCommit(
      '9999999999999999999999999999999999999999',
      'feat: deep paginated branch commit',
      [{ name: 'feat/deep', kind: 'local' }],
    )
    const scrollRequest: HistoryScrollRequest = {
      commitHash: deepCommit.hash,
      seq: 8,
    }

    renderView(
      buildProps({
        commits: COMMITS,
        loadingMore: true,
        scrollRequest,
        onScrollRequestHandled: onHandled,
      }),
    )

    expect(scrollToIndexMock).not.toHaveBeenCalled()
    expect(onHandled).not.toHaveBeenCalled()

    renderView(
      buildProps({
        commits: [...COMMITS, deepCommit],
        selectedCommit: deepCommit,
        loadingMore: false,
        scrollRequest,
        onScrollRequestHandled: onHandled,
      }),
    )

    // Day-header at index 0 pushes commits[4] to virtual index 5
    expect(scrollToIndexMock).toHaveBeenCalledWith(5, { align: 'center' })
    expect(onHandled).toHaveBeenCalledTimes(1)
    expect(onHandled).toHaveBeenCalledWith(8)
  })

  it('accounts for multiple day-header rows across today, yesterday, and earlier buckets', () => {
    const now = new Date()
    const todaySec = Math.floor(
      new Date(now.getFullYear(), now.getMonth(), now.getDate(), 10, 0, 0).getTime() / 1000,
    )
    const yesterdaySec = Math.floor(
      new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 15, 0, 0).getTime() / 1000,
    )
    const earlierSec = Math.floor(
      new Date(now.getFullYear(), now.getMonth(), now.getDate() - 4, 12, 0, 0).getTime() / 1000,
    )

    const multiDayCommits: CommitSummary[] = [
      { ...makeCommit('a'.repeat(40), 'feat: today commit'), authoredAt: todaySec },
      { ...makeCommit('b'.repeat(40), 'fix: yesterday commit'), authoredAt: yesterdaySec },
      { ...makeCommit('c'.repeat(40), 'chore: earlier commit'), authoredAt: earlierSec },
    ]
    const onHandled = vi.fn()

    // Items: [0: today-header, 1: a, 2: yesterday-header, 3: b, 4: earlier-header, 5: c]
    renderView(
      buildProps({
        commits: multiDayCommits,
        selectedCommit: multiDayCommits[2],
        scrollRequest: { commitHash: multiDayCommits[2].hash, seq: 11 },
        onScrollRequestHandled: onHandled,
      }),
    )

    expect(scrollToIndexMock).toHaveBeenCalledWith(5, { align: 'center' })
    expect(onHandled).toHaveBeenCalledWith(11)
  })

  it('preserves timeline scrollTop across review round-trip and scrolls when commit changes while hidden', () => {
    renderView(
      buildProps({
        selectedCommit: COMMITS[0],
        isVisible: true,
      }),
    )

    const scrollEl = Array.from(container.querySelectorAll('div')).find(
      (el) => typeof getReactElementProps(el).onScroll === 'function',
    ) as HTMLDivElement | undefined
    expect(scrollEl).toBeDefined()

    // 1. User scrolls timeline, enters dedicated review (isVisible=false), WebKit zeroes scrollTop
    scrollEl!.scrollTop = 320
    act(() => {
      const handler = getReactElementProps<{
        onScroll?: (event: { currentTarget: HTMLDivElement }) => void
      }>(scrollEl!).onScroll
      handler?.({ currentTarget: scrollEl! })
    })
    scrollToIndexMock.mockClear()

    renderView(
      buildProps({
        selectedCommit: COMMITS[0],
        isVisible: false,
      }),
    )
    scrollEl!.scrollTop = 0

    // 2. Return to timeline with same commit -> restores saved scrollTop without jumping
    renderView(
      buildProps({
        selectedCommit: COMMITS[0],
        isVisible: true,
      }),
    )
    expect(measureMock).toHaveBeenCalled()
    expect(scrollToIndexMock).not.toHaveBeenCalled()
    expect(scrollEl!.scrollTop).toBe(320)

    act(() => {
      dom.flushRaf()
    })
    expect(scrollEl!.scrollTop).toBe(320)

    // 3. Enter review again, switch commit via J/K while hidden, return -> scrolls to new commit
    renderView(
      buildProps({
        selectedCommit: COMMITS[0],
        isVisible: false,
      }),
    )
    renderView(
      buildProps({
        selectedCommit: COMMITS[3],
        isVisible: true,
      }),
    )
    expect(scrollToIndexMock).toHaveBeenCalledWith(4, { align: 'center' })
  })

  it('opens single-file dedicated review on Enter key when shortcuts are enabled', () => {
    const onOpenReview = vi.fn()

    renderView(
      buildProps({
        selectedCommit: COMMITS[1],
        shortcutsEnabled: true,
        onOpenReview,
      }),
    )

    act(() => {
      dom.dispatchWindowKeyDown({ key: 'Enter' })
    })

    expect(onOpenReview).toHaveBeenCalledTimes(1)
    expect(onOpenReview).toHaveBeenCalledWith('single', 0)
  })

  it('displays author email in the inspector, supports copying it, and filters commits by authorEmail', () => {
    const onCopyEmail = vi.fn()

    renderView(
      buildProps({
        selectedCommit: COMMITS[2],
        onCopyEmail,
      }),
    )

    // Unfiltered: 1 day-header + 4 commits
    expect(lastTimelineCount).toBe(5)

    const buttons = Array.from(container.querySelectorAll('button')) as HTMLButtonElement[]
    const emailBtn = buttons.find((btn) =>
      (btn.textContent ?? '').includes('alice@example.org'),
    )
    expect(emailBtn).toBeDefined()
    const emailBtnClass = emailBtn!.getAttribute('class') ?? ''
    const tooltipWrapClass =
      (emailBtn!.parentNode as HTMLElement | null)?.getAttribute('class') ?? ''
    expect(emailBtnClass).toContain('min-w-0')
    expect(emailBtnClass).toContain('max-w-full')
    expect(emailBtnClass).not.toContain('-ml-1')
    expect(tooltipWrapClass).toContain('-ml-1')
    expect(tooltipWrapClass).toContain('max-w-[calc(100%+0.25rem)]')

    act(() => {
      const propsKey = Object.keys(emailBtn!).find((k) => k.startsWith('__reactProps$'))
      const props = propsKey ? (Reflect.get(emailBtn!, propsKey) as { onClick?: () => void }) : {}
      props.onClick?.()
    })
    expect(onCopyEmail).toHaveBeenCalledTimes(1)
    expect(onCopyEmail).toHaveBeenCalledWith('alice@example.org')

    const input = container.querySelector('input') as HTMLInputElement | null
    expect(input).not.toBeNull()

    act(() => {
      getReactInputProps(input!).onChange?.({
        target: { value: 'alice@example.org' },
      } as ChangeEvent<HTMLInputElement>)
    })

    // Filtered mode removes day headers -> only 1 matching commit row remains
    expect(lastTimelineCount).toBe(1)
  })

  it('renders commit shortHash once in aligned 44px inspector header and fills inspector action buttons across the card width', () => {
    const classTokens = (el: HTMLElement | null) =>
      (el?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean)

    renderView(
      buildProps({
        selectedCommit: COMMITS[0],
        onRequestCreateTagFromCommit: () => {},
      }),
    )

    const buttons = Array.from(container.querySelectorAll('button')) as HTMLButtonElement[]
    const hashButtons = buttons.filter((btn) =>
      (btn.textContent ?? '').includes(COMMITS[0].shortHash),
    )
    expect(hashButtons).toHaveLength(1)
    const hashHeader = hashButtons[0].parentNode?.parentNode?.parentNode as HTMLElement | null
    expect(classTokens(hashHeader)).toContain('h-[44px]')

    const branchBtn = buttons.find((btn) => (btn.textContent ?? '').includes('新建分支'))
    const tagBtn = buttons.find((btn) => (btn.textContent ?? '').includes('标签'))
    const mergeBtn = buttons.find((btn) => (btn.textContent ?? '').includes('合并'))
    expect(branchBtn).toBeDefined()
    expect(tagBtn).toBeDefined()
    expect(mergeBtn).toBeDefined()

    const actionBar = branchBtn!.parentNode as HTMLElement | null
    const moreBtn = buttons.find(
      (btn) =>
        btn.getAttribute('aria-haspopup') === 'menu' &&
        (btn.parentNode as HTMLElement | null)?.parentNode === actionBar,
    )
    expect(moreBtn).toBeDefined()

    expect(classTokens(actionBar)).toContain('flex-wrap')
    expect(classTokens(branchBtn!)).toEqual(expect.arrayContaining(['flex-auto', 'px-2']))
    expect(classTokens(tagBtn!)).toEqual(expect.arrayContaining(['flex-auto', 'px-2']))
    expect(classTokens(mergeBtn!)).toEqual(expect.arrayContaining(['w-full', 'px-2']))
    expect(classTokens(mergeBtn!.parentNode as HTMLElement | null)).toContain('flex-auto')
    expect(classTokens(moreBtn!)).not.toContain('ml-auto')
    expect(classTokens(moreBtn!.parentNode as HTMLElement | null)).toEqual(
      expect.arrayContaining(['ml-auto', 'shrink-0']),
    )

    renderView(
      buildProps({
        selectedCommit: COMMITS[1],
        onRequestCreateTagFromCommit: () => {},
      }),
    )

    const buttonsNoRefs = Array.from(container.querySelectorAll('button')) as HTMLButtonElement[]
    const hashButtonsNoRefs = buttonsNoRefs.filter((btn) =>
      (btn.textContent ?? '').includes(COMMITS[1].shortHash),
    )
    expect(hashButtonsNoRefs).toHaveLength(1)
  })

  it('displays removable dateYmd filter pill and clears dateYmd when clicked', () => {
    const onSearchFiltersChange = vi.fn()

    renderView(
      buildProps({
        searchFilters: {
          query: '',
          mode: 'all',
          timeRange: 'all',
          hideMerges: false,
          dateYmd: '2026-12-24',
        },
        onSearchFiltersChange,
      }),
    )

    expect(container.textContent).toContain('日期 2026-12-24')

    const clearDateBtn = (Array.from(container.querySelectorAll('button')) as HTMLButtonElement[]).find(
      (btn) => btn.getAttribute('aria-label') === '清除日期筛选',
    )
    expect(clearDateBtn).toBeDefined()

    act(() => {
      const props = getReactElementProps<{ onClick?: () => void }>(clearDateBtn!)
      props.onClick?.()
    })

    expect(onSearchFiltersChange).toHaveBeenCalledWith({
      query: '',
      mode: 'all',
      timeRange: 'all',
      hideMerges: false,
      dateYmd: null,
    })
  })
})
