import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n'
import { ThemeProvider } from '@/lib/theme'
import type { FileDiff, StatusFile } from '@/lib/tauri'
import { DiffViewerPane, type DiffViewerPaneProps } from '../DiffViewerPane'

vi.mock('framer-motion', async () => {
  const actual = await vi.importActual<typeof import('framer-motion')>('framer-motion')
  return {
    ...actual,
    AnimatePresence: ({ children }: { children: ReactNode }) => children,
    useReducedMotion: () => true,
  }
})

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: (opts: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: opts.count }, (_, index) => ({
        index,
        key: index,
        start: index * 22,
        size: 22,
        end: (index + 1) * 22,
      })),
    getTotalSize: () => opts.count * 22,
    scrollToIndex: vi.fn(),
    scrollToOffset: vi.fn(),
    measure: vi.fn(),
    measureElement: vi.fn(),
    measurementsCache: Array.from({ length: opts.count }, (_, index) => ({
      start: index * 22,
      end: (index + 1) * 22,
      size: 22,
    })),
  }),
}))

interface MinimalDomHandle {
  dispatchWindowKeyDown: (init: { key: string }) => void
  teardown: () => void
}

function installMinimalDom(): MinimalDomHandle {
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

    contains(target: MockNode | null): boolean {
      let cur: MockNode | null = target
      while (cur) {
        if (cur === this) return true
        cur = cur.parentNode
      }
      return false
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

  function matchSingleSelector(el: MockElement, selector: string): boolean {
    const trimmed = selector.trim()
    if (!trimmed) return false
    const notDisabled = trimmed.includes(':not([disabled])')
    const base = trimmed.replace(':not([disabled])', '').trim()
    if (notDisabled && el.disabled) return false

    const roleMatch = base.match(/^\[role="([^"]+)"\]$/)
    if (roleMatch) {
      return el.getAttribute('role') === roleMatch[1]
    }
    if (base.startsWith('.')) {
      return el.className.split(/\s+/).includes(base.slice(1))
    }
    return el.tagName === base.toUpperCase() || el.tagName === base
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
      contains: () => false,
    }
    attributes = new Map<string, string>()
    dataset: Record<string, string> = {}
    scrollTop = 0
    scrollLeft = 0
    clientWidth = 800
    offsetWidth = 800
    offsetHeight = 120
    clientHeight = 600
    scrollHeight = 600
    scrollWidth = 800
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

    get children(): MockElement[] {
      return this.childNodes.filter((c): c is MockElement => c instanceof MockElement)
    }

    get className(): string {
      return this.attributes.get('class') ?? ''
    }

    set className(value: string) {
      this.attributes.set('class', value)
    }

    setAttribute(name: string, val: string): void {
      this.attributes.set(name, String(val))
      if (name === 'disabled') {
        this.disabled = true
      }
    }

    setAttributeNS(_ns: string | null, name: string, val: string): void {
      this.attributes.set(name, String(val))
    }

    getAttribute(name: string): string | null {
      return this.attributes.get(name) ?? null
    }

    removeAttribute(name: string): void {
      this.attributes.delete(name)
      if (name === 'disabled') {
        this.disabled = false
      }
    }

    hasAttribute(name: string): boolean {
      return this.attributes.has(name)
    }

    getAttributeNames(): string[] {
      return Array.from(this.attributes.keys())
    }

    focus(): void {
      if (this.ownerDocument) {
        this.ownerDocument.activeElement = this
      }
    }

    blur(): void {}

    closest(selector: string): MockElement | null {
      let cur: MockNode | null = this
      while (cur) {
        if (cur instanceof MockElement && matchSingleSelector(cur, selector)) {
          return cur
        }
        cur = cur.parentNode
      }
      return null
    }

    matches(selector: string): boolean {
      return selector.split(',').some((part) => matchSingleSelector(this, part))
    }

    getBoundingClientRect() {
      return {
        top: 80,
        left: 700,
        right: 728,
        bottom: 108,
        width: 28,
        height: 28,
        x: 700,
        y: 80,
      }
    }

    querySelectorAll(selector: string): MockElement[] {
      const parts = selector.split(',')
      const result: MockElement[] = []
      const visit = (node: MockNode) => {
        for (const child of node.childNodes) {
          if (child instanceof MockElement) {
            if (parts.some((part) => matchSingleSelector(child, part))) {
              result.push(child)
            }
            visit(child)
          }
        }
      }
      visit(this)
      return result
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

    querySelectorAll(selector: string): MockElement[] {
      return this.documentElement.querySelectorAll(selector)
    }

    querySelector(selector: string): MockElement | null {
      return this.documentElement.querySelector(selector)
    }
  }

  const doc = new MockDocument()
  const win: Record<string, unknown> = {
    document: doc,
    navigator: { language: 'zh-CN', languages: ['zh-CN'], platform: 'MacIntel' },
    HTMLElement: MockElement,
    HTMLIFrameElement: MockIFrameElement,
    SVGElement: MockElement,
    Element: MockElement,
    Node: MockNode,
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: () => ({
      fontFamily: 'JetBrains Mono',
      fontSize: '13px',
    }),
    matchMedia: (query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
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
      return Number(globalThis.setTimeout(() => cb(performance.now()), 0))
    },
    cancelAnimationFrame: (id: number): void => {
      globalThis.clearTimeout(id)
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
    dispatchWindowKeyDown: (init) => {
      const event = {
        key: init.key,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true
        },
        stopPropagation() {},
      }
      for (const listener of windowListeners.get('keydown') ?? []) {
        listener(event)
      }
    },
    teardown: () => {
      for (const [key, value] of Object.entries(prevGlobals)) {
        if (value === undefined) {
          Reflect.deleteProperty(globalThis, key)
        } else {
          Object.defineProperty(globalThis, key, {
            value,
            configurable: true,
            writable: true,
          })
        }
      }
    },
  }
}

function makeFile(path: string, overrides: Partial<StatusFile> = {}): StatusFile {
  return {
    path,
    origPath: null,
    status: 'M',
    staged: false,
    additions: 5,
    deletions: 2,
    worktreeStamp: '100-32',
    headOid: 'head-1',
    indexOid: 'idx-1',
    ...overrides,
  }
}

function makeDiff(path: string, overrides: Partial<FileDiff> = {}): FileDiff {
  return {
    path,
    origPath: null,
    staged: false,
    isUntracked: false,
    isBinary: false,
    tooLarge: false,
    byteSize: 128,
    additions: 2,
    deletions: 1,
    fileHeader: `diff --git a/${path} b/${path}\n`,
    hunks: [
      {
        id: 'hunk-0',
        header: '@@ -1,2 +1,3 @@',
        oldStart: 1,
        oldLines: 2,
        newStart: 1,
        newLines: 3,
        rawPatch: '@@ -1,2 +1,3 @@\n ctx\n-old\n+new\n',
        lines: [
          { kind: 'context', oldLine: 1, newLine: 1, content: 'ctx' },
          { kind: 'delete', oldLine: 2, newLine: null, content: 'old' },
          { kind: 'add', oldLine: null, newLine: 2, content: 'new' },
        ],
      },
    ],
    ...overrides,
  }
}

function clickButton(button: Element | undefined | null): void {
  expect(button).toBeTruthy()
  const reactPropsKey = Object.keys(button as object).find((k) => k.startsWith('__reactProps$'))
  const onClick = reactPropsKey
    ? (button as unknown as Record<string, { onClick?: (event: unknown) => void }>)[reactPropsKey]
        ?.onClick
    : undefined
  expect(typeof onClick).toBe('function')
  act(() => {
    onClick?.({
      stopPropagation() {},
      preventDefault() {},
      shiftKey: false,
      currentTarget: button,
      target: button,
    })
  })
}

describe('DiffViewerPane compact header & merged menu', () => {
  let dom: MinimalDomHandle
  let container: HTMLElement
  let root: Root | null = null

  beforeEach(() => {
    dom = installMinimalDom()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    if (root) {
      act(() => root?.unmount())
      root = null
    }
    dom.teardown()
  })

  function renderPane(overrides: Partial<DiffViewerPaneProps> = {}) {
    const selectedFile =
      overrides.selectedFile === undefined
        ? makeFile('src/modules/workspace/DiscardConfirmDialog.tsx')
        : overrides.selectedFile
    const diff =
      overrides.diff === undefined
        ? selectedFile
          ? makeDiff(selectedFile.path)
          : null
        : overrides.diff
    const props: DiffViewerPaneProps = {
      repoPath: '/repo',
      selectedFile,
      diff,
      loading: false,
      mutating: false,
      diffMode: 'unified',
      onDiffModeChange: vi.fn(),
      onIgnoreWhitespaceChange: vi.fn(),
      onWordWrapChange: vi.fn(),
      onOpenInEditor: vi.fn(),
      onOpenFileHistory: vi.fn(),
      onCopyFileDiff: vi.fn(),
      onCopyPath: vi.fn(),
      onRevealPath: vi.fn(),
      onOpenDedicatedReview: vi.fn(),
      ...overrides,
    }
    act(() => {
      root?.render(
        <ThemeProvider>
          <I18nProvider>
            <DiffViewerPane {...props} />
          </I18nProvider>
        </ThemeProvider>,
      )
    })
    return props
  }

  it('splits directory and file name in the header and copies full path on click', () => {
    const onCopyPath = vi.fn()
    renderPane({ onCopyPath })

    const copyBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.getAttribute('aria-label')?.startsWith('复制文件路径：'),
    )
    expect(copyBtn).toBeTruthy()
    expect(copyBtn?.className).not.toContain('-mx-')
    const spans = copyBtn?.querySelectorAll('span') ?? []
    expect(spans[0]?.textContent).toBe('src/modules/workspace/')
    expect(spans[0]?.className).toContain('min-w-0')
    expect(spans[0]?.className).toContain('truncate')
    expect(spans[1]?.textContent).toBe('DiscardConfirmDialog.tsx')
    expect(spans[1]?.className).toContain('shrink-0')
    expect(spans[1]?.className).toContain('whitespace-nowrap')

    clickButton(copyBtn)
    expect(onCopyPath).toHaveBeenCalledWith(
      '/repo/src/modules/workspace/DiscardConfirmDialog.tsx',
    )

    renderPane({
      selectedFile: makeFile('README.md'),
      diff: makeDiff('README.md'),
      onCopyPath,
    })
    const rootCopyBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.getAttribute('aria-label')?.startsWith('复制文件路径：'),
    )
    const rootSpans = Array.from(rootCopyBtn?.querySelectorAll('span') ?? [])
    expect(rootSpans[0]?.textContent).toBe('README.md')
    expect(rootSpans[0]?.className).toContain('min-w-0')
    expect(rootSpans[0]?.className).toContain('truncate')
  })

  it('switches between unified and split via the compact view toggle button', () => {
    const onDiffModeChange = vi.fn()
    renderPane({ diffMode: 'unified', onDiffModeChange })

    const toggleBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.getAttribute('aria-label') === '切换为分栏视图',
    )
    expect(toggleBtn?.textContent).toContain('统一')
    clickButton(toggleBtn)
    expect(onDiffModeChange).toHaveBeenCalledWith('split')
  })

  it('merges display options and external editor into the more menu without standalone header buttons', async () => {
    const onIgnoreWhitespaceChange = vi.fn()
    const onWordWrapChange = vi.fn()
    const onOpenInEditor = vi.fn()
    renderPane({
      ignoreWhitespace: false,
      wordWrap: false,
      onIgnoreWhitespaceChange,
      onWordWrapChange,
      onOpenInEditor,
    })

    const headerButtons = Array.from(container.querySelectorAll('button'))
    expect(
      headerButtons.find((btn) => btn.getAttribute('aria-label') === 'Diff 显示选项'),
    ).toBeUndefined()
    expect(
      headerButtons.find((btn) => btn.getAttribute('aria-label')?.includes('打开')),
    ).toBeUndefined()

    const moreBtn = headerButtons.find(
      (btn) => btn.getAttribute('aria-label') === '更多文件操作',
    )
    clickButton(moreBtn)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })

    const menu = document.body.querySelector('[role="menu"]')
    expect(menu).toBeTruthy()
    const checkboxes = Array.from(menu?.querySelectorAll('[role="menuitemcheckbox"]') ?? [])
    const menuItems = Array.from(menu?.querySelectorAll('[role="menuitem"]') ?? [])
    expect(checkboxes).toHaveLength(2)
    expect(checkboxes[0]?.textContent).toContain('忽略空白差异 (-w)')
    expect(checkboxes[1]?.textContent).toContain('自动软换行')
    expect(menuItems.some((item) => item.textContent?.includes('打开'))).toBe(true)
    expect(menuItems.some((item) => item.textContent?.includes('查看单文件历史'))).toBe(true)
    expect(menuItems.some((item) => item.textContent?.includes('逐行追溯 Blame'))).toBe(true)
    expect(menuItems.some((item) => item.textContent?.includes('复制文件 Diff'))).toBe(true)
    expect(menuItems.some((item) => item.textContent?.includes('复制路径'))).toBe(true)
    expect(menuItems.some((item) => item.textContent?.includes('在访达中显示'))).toBe(true)

    // Clicking checkbox options triggers handler while keeping menu open
    clickButton(checkboxes[0])
    expect(onIgnoreWhitespaceChange).toHaveBeenCalledWith(true)
    expect(document.body.querySelector('[role="menu"]')).toBeTruthy()

    clickButton(checkboxes[1])
    expect(onWordWrapChange).toHaveBeenCalledWith(true)
    expect(document.body.querySelector('[role="menu"]')).toBeTruthy()

    // Arrow key navigation traverses both menuitemcheckbox and menuitem
    const focusables = Array.from(
      menu?.querySelectorAll(
        '[role="menuitem"]:not([disabled]), [role="menuitemcheckbox"]:not([disabled])',
      ) ?? [],
    )
    expect(document.activeElement).toBe(focusables[0])
    act(() => {
      dom.dispatchWindowKeyDown({ key: 'ArrowDown' })
    })
    expect(document.activeElement).toBe(focusables[1])
    act(() => {
      dom.dispatchWindowKeyDown({ key: 'ArrowDown' })
    })
    expect(document.activeElement).toBe(focusables[2])

    // Clicking open-in-editor triggers handler and closes menu
    const editorMenuItem = menuItems.find((item) => item.textContent?.includes('打开'))
    clickButton(editorMenuItem)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(onOpenInEditor).toHaveBeenCalledWith(
      '/repo/src/modules/workspace/DiscardConfirmDialog.tsx',
    )
    expect(moreBtn?.getAttribute('aria-expanded')).toBe('false')
    expect(document.body.querySelector('[role="menu"]')).toBeNull()
  })

  it('shows active indicator dot on the more button when -w or wordWrap is enabled', () => {
    renderPane({ ignoreWhitespace: true, wordWrap: false })
    const moreBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.getAttribute('aria-label') === '更多文件操作',
    )
    const dot = Array.from(moreBtn?.querySelectorAll('span') ?? []).find((s) =>
      s.className.includes('bg-[var(--accent)]'),
    )
    expect(dot).toBeTruthy()
  })

  it('renders clean more menu without leading or duplicate dividers when no file is selected', async () => {
    renderPane({ selectedFile: null, diff: null, isCleanWorkspace: true })
    const moreBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.getAttribute('aria-label') === '更多文件操作',
    )
    clickButton(moreBtn)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })

    const menu = document.body.querySelector('[role="menu"]')
    expect(menu).toBeTruthy()
    expect(menu?.querySelectorAll('[role="menuitemcheckbox"]')).toHaveLength(0)
    expect(menu?.querySelectorAll('[role="menuitem"]')).toHaveLength(2)
    const dividers = Array.from(menu?.querySelectorAll('div') ?? []).filter((d) =>
      d.className.includes('border-t'),
    )
    expect(dividers).toHaveLength(0)
  })
})
