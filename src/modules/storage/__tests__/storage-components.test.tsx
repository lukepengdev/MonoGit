import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ToastProvider } from '@/components/ui'
import type {
  GlobalCacheScanResult,
  OverviewCacheScanResult,
  RepoCacheScanResult,
} from '@/lib/cache-api'
import { I18nProvider } from '@/lib/i18n'
import type { RepoRecord } from '@/lib/tauri'
import { OverviewStorageView } from '../OverviewStorageView'
import { RepoCacheDialog } from '../RepoCacheDialog'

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

const cacheScanRepoMock = vi.fn<
  (repoPath: string, forceRefresh?: boolean) => Promise<RepoCacheScanResult>
>()
const cacheScanOverviewMock = vi.fn<
  (repoPaths: string[], forceRefresh?: boolean) => Promise<OverviewCacheScanResult>
>()
const cacheScanGlobalMock = vi.fn<() => Promise<GlobalCacheScanResult>>()

vi.mock('@/lib/cache-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/cache-api')>()
  return {
    ...actual,
    cacheScanRepo: (repoPath: string, forceRefresh?: boolean) =>
      cacheScanRepoMock(repoPath, forceRefresh),
    cacheScanOverview: (repoPaths: string[], forceRefresh?: boolean) =>
      cacheScanOverviewMock(repoPaths, forceRefresh),
    cacheScanGlobal: () => cacheScanGlobalMock(),
  }
})

interface MinimalDomHandle {
  teardown: () => void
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
      'IS_REACT_ACT_ENVIRONMENT',
    ].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  )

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
      for (const child of this.childNodes) child.parentNode = null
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
    offsetHeight = 400
    clientHeight = 600
    scrollHeight = 600
    scrollWidth = 800
    value = ''
    type = ''
    checked = false
    disabled = false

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
      return { top: 0, left: 0, right: 200, bottom: 100, width: 200, height: 100, x: 0, y: 0 }
    }
    querySelectorAll(selector: string): MockElement[] {
      const attrMatch = selector.match(/^([a-zA-Z0-9_-]+)?\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/)
      const upper = selector.toUpperCase()
      const matches: MockElement[] = []
      const visit = (node: MockNode) => {
        for (const child of node.childNodes) {
          if (child instanceof MockElement) {
            if (attrMatch) {
              const [, rawTag, attrName, attrVal] = attrMatch
              const tagOk =
                !rawTag || child.tagName === rawTag.toUpperCase() || child.tagName === rawTag
              if (
                tagOk &&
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
    addEventListener(): void {}
    removeEventListener(): void {}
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
    addEventListener: () => {},
    removeEventListener: () => {},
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
  defineGlobal('IS_REACT_ACT_ENVIRONMENT', true)

  return {
    teardown: () => {
      for (const [key, desc] of Object.entries(prevDescriptors)) {
        if (!desc) Reflect.deleteProperty(globalThis, key)
        else Object.defineProperty(globalThis, key, desc)
      }
    },
  }
}

function invokeReactClick(target: Element): void {
  const key = Object.keys(target).find((k) => k.startsWith('__reactProps$'))
  const props = key
    ? ((target as unknown as Record<string, Record<string, unknown>>)[key] ?? {})
    : {}
  if (typeof props.onClick === 'function') {
    props.onClick({
      target,
      currentTarget: target,
      bubbles: true,
      defaultPrevented: false,
      preventDefault: () => {},
      stopPropagation: () => {},
    })
  }
}

async function flushMicrotasks() {
  await Promise.resolve()
  await Promise.resolve()
}

const SAMPLE_REPO: RepoRecord = {
  id: 'repo-1',
  name: 'MonoGit',
  path: '/Users/dev/MonoGit',
  headLabel: 'main',
  groupId: null,
  sortOrder: 0,
  pinnedAt: null,
  lastOpenedAt: Date.now(),
  createdAt: Date.now(),
}

describe('storage components regression tests', () => {
  let dom: MinimalDomHandle | null = null
  let activeRoot: Root | null = null
  let activeContainer: HTMLElement | null = null

  beforeEach(() => {
    dom = installMinimalDom()
    cacheScanRepoMock.mockReset()
    cacheScanOverviewMock.mockReset()
    cacheScanGlobalMock.mockReset()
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

  it('keeps Include Dependencies (L3) toggled in RepoCacheDialog without resetting or re-scanning', async () => {
    const scanResult: RepoCacheScanResult = {
      repoPath: SAMPLE_REPO.path,
      repoName: SAMPLE_REPO.name,
      lastCommitAt: 1_760_000_000,
      totalDiskBytes: 2_000_000,
      gitDirBytes: 100_000,
      sourceBytes: 400_000,
      buildReclaimableBytes: 500_000,
      externalReclaimableBytes: 0,
      dependencyReclaimableBytes: 1_000_000,
      totalReclaimableBytes: 1_500_000,
      totalLogicalBytes: 1_500_000,
      worktreeCount: 1,
      hasActiveRun: false,
      items: [
        {
          id: 'build-1',
          repoPath: SAMPLE_REPO.path,
          worktreePath: SAMPLE_REPO.path,
          worktreeLabel: 'main',
          isLinkedWorktree: false,
          absPath: `${SAMPLE_REPO.path}/dist`,
          displayPath: 'dist',
          ruleId: 'node-dist',
          ecosystem: 'node',
          tier: 'build-artifact',
          logicalBytes: 500_000,
          diskBytes: 500_000,
          reclaimableBytes: 500_000,
          sharedHardlinkBytes: 0,
          hasSharedHardlinks: false,
          unignoredWarning: false,
          rebuildHint: 'npm run build',
          fileCount: 20,
        },
        {
          id: 'deps-1',
          repoPath: SAMPLE_REPO.path,
          worktreePath: SAMPLE_REPO.path,
          worktreeLabel: 'main',
          isLinkedWorktree: false,
          absPath: `${SAMPLE_REPO.path}/node_modules`,
          displayPath: 'node_modules',
          ruleId: 'node-modules',
          ecosystem: 'node',
          tier: 'dependency',
          logicalBytes: 1_000_000,
          diskBytes: 1_000_000,
          reclaimableBytes: 1_000_000,
          sharedHardlinkBytes: 0,
          hasSharedHardlinks: false,
          unignoredWarning: false,
          rebuildHint: 'npm install',
          fileCount: 500,
        },
      ],
      scannedAt: Date.now(),
      elapsedMs: 12,
      error: null,
    }
    cacheScanRepoMock.mockResolvedValue(scanResult)

    const container = document.createElement('div')
    document.body.appendChild(container)
    activeContainer = container
    const root = createRoot(container)
    activeRoot = root

    await act(async () => {
      root.render(
        <I18nProvider>
          <ToastProvider>
            <RepoCacheDialog
              open
              onOpenChange={() => {}}
              repo={SAMPLE_REPO}
            />
          </ToastProvider>
        </I18nProvider>,
      )
      await flushMicrotasks()
    })

    expect(cacheScanRepoMock).toHaveBeenCalledTimes(1)
    expect(document.body.textContent).toContain('清理已选 (1)')

    const switchBtn = document.body.querySelector('button[role="switch"]')
    expect(switchBtn).not.toBeNull()
    expect(switchBtn?.getAttribute('aria-checked')).toBe('false')

    await act(async () => {
      if (switchBtn) invokeReactClick(switchBtn)
      await flushMicrotasks()
    })

    expect(cacheScanRepoMock).toHaveBeenCalledTimes(1)
    expect(switchBtn?.getAttribute('aria-checked')).toBe('true')
    expect(document.body.textContent).toContain('清理已选 (2)')

    await act(async () => {
      if (switchBtn) invokeReactClick(switchBtn)
      await flushMicrotasks()
    })

    expect(cacheScanRepoMock).toHaveBeenCalledTimes(1)
    expect(switchBtn?.getAttribute('aria-checked')).toBe('false')
    expect(document.body.textContent).toContain('清理已选 (1)')
  })

  it('formats OverviewStorageView scannedAt (Unix ms) cleanly without multiplying by 1000', async () => {
    const sampleDate = new Date(2026, 6, 15, 14, 5, 9)
    const scannedAtMs = sampleDate.getTime()

    cacheScanOverviewMock.mockResolvedValue({
      repos: [],
      orphanDerivedData: [],
      totalBuildReclaimableBytes: 0,
      totalExternalReclaimableBytes: 0,
      totalDependencyReclaimableBytes: 0,
      totalOrphanBytes: 0,
      totalGitDirBytes: 0,
      scannedAt: scannedAtMs,
      elapsedMs: 42,
      cancelled: false,
    })
    cacheScanGlobalMock.mockResolvedValue({
      items: [],
      totalBytes: 0,
      scannedAt: scannedAtMs,
      elapsedMs: 5,
    })

    const container = document.createElement('div')
    document.body.appendChild(container)
    activeContainer = container
    const root = createRoot(container)
    activeRoot = root

    await act(async () => {
      root.render(
        <I18nProvider>
          <ToastProvider>
            <OverviewStorageView repos={[SAMPLE_REPO]} />
          </ToastProvider>
        </I18nProvider>,
      )
      await flushMicrotasks()
    })

    expect(container.textContent).toContain('上次扫描 14:05:09 · 42 ms')
  })
})
