import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n'
import { ThemeProvider } from '@/lib/theme'
import type { BranchInfo, WorktreeInfo } from '@/lib/tauri'
import { WorktreesView, type WorktreesViewProps } from '../WorktreesView'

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
    matches(): boolean {
      return false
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
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
    writable: true,
  })

  return {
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

function getReactElementProps<T = Record<string, unknown>>(el: HTMLElement): T {
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'))
  if (!key) {
    throw new Error('React internal props not found on element')
  }
  return Reflect.get(el, key) as T
}

function makeWorktree(overrides: Partial<WorktreeInfo> = {}): WorktreeInfo {
  return {
    path: '/repos/MonoGit',
    rawPath: '/repos/MonoGit',
    name: 'MonoGit',
    agent: 'main',
    head: '1111111111111111111111111111111111111111',
    shortHead: '1111111',
    branch: 'main',
    isMain: true,
    isDetached: false,
    isBare: false,
    isLocked: false,
    lockReason: null,
    isPrunable: false,
    pruneReason: null,
    exists: true,
    changeCount: 0,
    isDirty: false,
    ...overrides,
  }
}

const SAMPLE_BRANCHES: BranchInfo[] = [
  {
    name: 'main',
    isRemote: false,
    remoteName: null,
    isCurrent: true,
    isMerged: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    commitHash: '1111111',
    commitSubject: 'init',
    worktreePath: '/repos/MonoGit',
    worktreeAgent: 'main',
  },
]

describe('WorktreesView', () => {
  let dom: MinimalDomHandle
  let container: HTMLDivElement
  let root: Root | null = null

  beforeEach(() => {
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

  function renderView(props: WorktreesViewProps) {
    act(() => {
      root!.render(
        <ThemeProvider>
          <I18nProvider>
            <WorktreesView {...props} />
          </I18nProvider>
        </ThemeProvider>,
      )
    })
  }

  function clickButton(btn: HTMLButtonElement | undefined) {
    expect(btn).toBeDefined()
    act(() => {
      const props = getReactElementProps<{ onClick?: (event?: unknown) => void }>(btn!)
      props.onClick?.({ stopPropagation: () => {} })
    })
  }

  it('renders dedicated uncommitted changes review buttons for valid worktrees while omitting missing and bare entries', () => {
    const mainClean = makeWorktree()
    const agentDirty = makeWorktree({
      path: '/repos/.gemini/antigravity/worktrees/MonoGit/feat-review',
      rawPath: '/repos/.gemini/antigravity/worktrees/MonoGit/feat-review',
      name: 'feat-review',
      agent: 'antigravity',
      branch: 'feat/review',
      isMain: false,
      isDirty: true,
      changeCount: 4,
    })
    const missingWt = makeWorktree({
      path: '/repos/MonoGit-worktrees/stale',
      rawPath: '/repos/MonoGit-worktrees/stale',
      name: 'stale',
      agent: 'linked',
      branch: 'feat/stale',
      isMain: false,
      exists: false,
      isPrunable: true,
    })
    const bareWt = makeWorktree({
      path: '/repos/MonoGit.git',
      rawPath: '/repos/MonoGit.git',
      name: 'MonoGit.git',
      agent: 'linked',
      branch: null,
      isMain: false,
      isBare: true,
    })

    const onSelectWorktree = vi.fn()
    const onCompareWorktree = vi.fn()
    const onReviewWorktreeChanges = vi.fn()

    renderView({
      mainRepoPath: mainClean.path,
      activeWorktreePath: mainClean.path,
      worktrees: [mainClean, agentDirty, missingWt, bareWt],
      branches: SAMPLE_BRANCHES,
      loading: false,
      mutating: false,
      onRefresh: vi.fn(),
      onSelectWorktree,
      onCreateWorktree: vi.fn(async () => true),
      onRequestRemoveWorktree: vi.fn(),
      onPruneWorktrees: vi.fn(async () => {}),
      onCopyPath: vi.fn(),
      onRevealPath: vi.fn(),
      onCompareWorktree,
      onReviewWorktreeChanges,
    })

    const buttons = Array.from(container.querySelectorAll('button')) as HTMLButtonElement[]
    const reviewButtons = buttons.filter(
      (btn) => btn.getAttribute('aria-label') === '全幅审阅未提交变更',
    )
    // Main clean + agent dirty get review buttons; missing and bare do not
    expect(reviewButtons).toHaveLength(2)
    expect(reviewButtons[0].getAttribute('class') ?? '').toContain('opacity-0')
    expect(reviewButtons[1].getAttribute('class') ?? '').toContain('opacity-100')

    // Clicking review button triggers only onReviewWorktreeChanges(agentDirty), without switching active worktree
    clickButton(reviewButtons[1])
    expect(onReviewWorktreeChanges).toHaveBeenCalledTimes(1)
    expect(onReviewWorktreeChanges).toHaveBeenCalledWith(agentDirty)
    expect(onSelectWorktree).not.toHaveBeenCalled()
    expect(onCompareWorktree).not.toHaveBeenCalled()

    // Compare main branch and switch buttons remain functional alongside review button
    const compareButtons = buttons.filter(
      (btn) => btn.getAttribute('aria-label') === '对比主分支改动',
    )
    expect(compareButtons).toHaveLength(1)
    clickButton(compareButtons[0])
    expect(onCompareWorktree).toHaveBeenCalledTimes(1)
    expect(onCompareWorktree).toHaveBeenCalledWith(agentDirty)

    const switchButtons = buttons.filter(
      (btn) => (btn.textContent ?? '').trim() === '切换查看',
    )
    expect(switchButtons).toHaveLength(1)
    clickButton(switchButtons[0])
    expect(onSelectWorktree).toHaveBeenCalledTimes(1)
    expect(onSelectWorktree).toHaveBeenCalledWith(agentDirty.path)
  })
})
