import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ToastProvider } from '@/components/ui'
import { I18nProvider } from '@/lib/i18n'
import { ShortcutsProvider } from '@/lib/shortcuts'
import type { RepoActivityHeatmap, RepoCodeStats } from '@/lib/tauri'
import { InsightsView, type InsightsViewProps } from '../InsightsView'

interface MinimalDomHandle {
  teardown: () => void
}

function installMinimalDom(): MinimalDomHandle {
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

  class MockElement extends MockNode {
    tagName: string
    namespaceURI: string
    style: Record<string, unknown> = { setProperty: () => {} }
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
    disabled = false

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
            if (child.tagName === upper || child.tagName.toLowerCase() === tag.toLowerCase()) {
              matches.push(child)
            }
            visit(child)
          }
        }
      }
      visit(this)
      return matches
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
    navigator: { language: 'zh-CN', languages: ['zh-CN'], platform: 'MacIntel' },
    HTMLElement: MockElement,
    HTMLIFrameElement: MockIFrameElement,
    SVGElement: MockElement,
    Element: MockElement,
    Node: MockNode,
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: () => ({
      matches: false,
      media: '',
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: (cb: FrameRequestCallback): number => {
      cb(16)
      return 1
    },
    cancelAnimationFrame: (): void => {},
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
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true)

  return {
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

function getReactProps<T = Record<string, unknown>>(el: unknown): T {
  const rec = el as Record<string, unknown>
  const key = Object.keys(rec).find((k) => k.startsWith('__reactProps$'))
  if (!key) {
    throw new Error('React props not found on element')
  }
  return rec[key] as T
}

const SAMPLE_STATS: RepoCodeStats = {
  headShortHash: '804cd5b',
  scannedAt: 1766900000000,
  fromCache: true,
  elapsedMs: 3,
  excludedCount: 4,
  languages: [
    {
      key: 'ts',
      name: 'TypeScript / TSX',
      category: 'code',
      files: 220,
      sloc: 95840,
      comments: 6420,
      blanks: 9957,
      totalLines: 112217,
    },
    {
      key: 'rs',
      name: 'Rust',
      category: 'code',
      files: 40,
      sloc: 35480,
      comments: 2934,
      blanks: 3328,
      totalLines: 41742,
    },
    {
      key: 'md',
      name: 'Markdown',
      category: 'configDocs',
      files: 5,
      sloc: 518,
      comments: 0,
      blanks: 138,
      totalLines: 656,
    },
  ],
  largestFiles: [
    {
      path: 'src-tauri/src/git/mod.rs',
      languageKey: 'rs',
      languageName: 'Rust',
      category: 'code',
      sloc: 11420,
      comments: 754,
      blanks: 1200,
      totalLines: 13374,
    },
    {
      path: 'docs/ARCHITECTURE.md',
      languageKey: 'md',
      languageName: 'Markdown',
      category: 'configDocs',
      sloc: 420,
      comments: 0,
      blanks: 80,
      totalLines: 500,
    },
  ],
  recent30dAdded: 14280,
  recent30dDeleted: 6120,
}

const SAMPLE_HEATMAP: RepoActivityHeatmap = {
  headShortHash: '804cd5b',
  scannedAt: 1766900000000,
  fromCache: true,
  elapsedMs: 4,
  totalCommits: 87,
  currentStreakDays: 5,
  longestStreakDays: 14,
  activeDays: 42,
  days: [
    { date: '2026-12-24', commits: 4, additions: 420, deletions: 120 },
    { date: '2026-12-28', commits: 2, additions: 90, deletions: 30 },
  ],
  hourlyCounts: Array.from({ length: 24 }, () => 0),
  detectedEmails: ['dev@monogit.app'],
}

describe('InsightsView interactions and states', () => {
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
      const current = root
      root = null
      act(() => {
        current.unmount()
      })
    }
    dom.teardown()
  })

  function renderView(overrides: Partial<InsightsViewProps> = {}) {
    act(() => {
      root!.render(
        <I18nProvider>
          <ShortcutsProvider>
            <ToastProvider>
              <InsightsView
                repoPath="/Users/dev/MonoGit"
                repoName="MonoGit"
                branchLabel="main"
                codeStats={SAMPLE_STATS}
                heatmap={SAMPLE_HEATMAP}
                loading={false}
                onRefresh={vi.fn()}
                onJumpToHistoryByDate={vi.fn()}
                onOpenFileHistory={vi.fn()}
                onOpenInEditor={vi.fn()}
                {...overrides}
              />
            </ToastProvider>
          </ShortcutsProvider>
        </I18nProvider>,
      )
    })
  }

  it('toggles scope, selects heatmap day to jump to History, and opens file history or external editor', () => {
    const onJumpToHistoryByDate = vi.fn()
    const onOpenFileHistory = vi.fn()
    const onOpenInEditor = vi.fn()

    renderView({
      onJumpToHistoryByDate,
      onOpenFileHistory,
      onOpenInEditor,
    })

    // 默认仅代码口径不包含 Markdown 与 docs/ARCHITECTURE.md
    expect(container.textContent).toContain('131,320')
    expect(container.textContent).not.toContain('docs/ARCHITECTURE.md')

    // 切换为含配置与文档
    const buttons = container.querySelectorAll('button') as unknown as HTMLButtonElement[]
    const includeConfigBtn = buttons.find((b) => b.textContent?.includes('含配置与文档'))
    expect(includeConfigBtn).toBeDefined()
    act(() => {
      getReactProps<{ onClick?: () => void }>(includeConfigBtn!).onClick?.()
    })
    expect(container.textContent).toContain('131,838')
    expect(container.textContent).toContain('docs/ARCHITECTURE.md')

    // 点击热力图活跃方格，底部出现「在历史 ⌘2 按日期查看 →」并回调 onJumpToHistoryByDate
    const rects = container.querySelectorAll('rect') as unknown as HTMLElement[]
    const dec24Rect = rects.find((r) => r.getAttribute('data-date') === '2026-12-24')
    expect(dec24Rect).toBeDefined()
    act(() => {
      getReactProps<{ onClick?: () => void }>(dec24Rect!).onClick?.()
    })
    expect(container.textContent).toContain('2026-12-24 · 4 次提交 (+420 / −120)')

    const jumpBtn = (container.querySelectorAll('button') as unknown as HTMLButtonElement[]).find(
      (b) => b.textContent?.includes('按日期查看'),
    )
    expect(jumpBtn).toBeDefined()
    act(() => {
      getReactProps<{ onClick?: () => void }>(jumpBtn!).onClick?.()
    })
    expect(onJumpToHistoryByDate).toHaveBeenCalledWith('2026-12-24')

    // 行尾快捷操作：文件历史 / 外部编辑器
    const fileHistBtn = (
      container.querySelectorAll('button') as unknown as HTMLButtonElement[]
    ).find((b) => b.textContent?.includes('文件历史'))
    const editorBtn = (
      container.querySelectorAll('button') as unknown as HTMLButtonElement[]
    ).find((b) => b.textContent?.includes('外部编辑器'))
    expect(fileHistBtn).toBeDefined()
    expect(editorBtn).toBeDefined()

    act(() => {
      getReactProps<{ onClick?: () => void }>(fileHistBtn!).onClick?.()
      getReactProps<{ onClick?: () => void }>(editorBtn!).onClick?.()
    })
    expect(onOpenFileHistory).toHaveBeenCalledWith('src-tauri/src/git/mod.rs', 'history')
    expect(onOpenInEditor).toHaveBeenCalledWith('/Users/dev/MonoGit/src-tauri/src/git/mod.rs')
  })

  it('renders loading, empty, and error states with retry callback', () => {
    const onRefresh = vi.fn()
    renderView({ codeStats: null, heatmap: null, loading: true })
    expect(container.textContent).toContain('正在扫描仓库代码体量与提交热力图')

    renderView({
      codeStats: null,
      heatmap: null,
      loading: false,
      codeStatsError: 'scan failed',
      onRefresh,
    })
    expect(container.textContent).toContain('无法读取仓库统计数据')
    const retryBtn = (
      container.querySelectorAll('button') as unknown as HTMLButtonElement[]
    ).find((b) => b.textContent?.includes('重新扫描'))
    expect(retryBtn).toBeDefined()
    act(() => {
      getReactProps<{ onClick?: () => void }>(retryBtn!).onClick?.()
    })
    expect(onRefresh).toHaveBeenCalledTimes(1)

    renderView({
      codeStats: { ...SAMPLE_STATS, languages: [], largestFiles: [] },
      heatmap: { ...SAMPLE_HEATMAP, totalCommits: 0, activeDays: 0, days: [] },
      loading: false,
    })
    expect(container.textContent).toContain('暂无可统计的代码或提交')
  })
})
