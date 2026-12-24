import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n'
import { ThemeProvider } from '@/lib/theme'
import type { StatusFile } from '@/lib/tauri'
import {
  DiscardConfirmDialog,
  type DiscardConfirmDialogProps,
} from '../DiscardConfirmDialog'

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
    querySelectorAll(selector: string): MockElement[] {
      const upper = selector.toUpperCase()
      const matches: MockElement[] = []
      const visit = (node: MockNode) => {
        for (const child of node.childNodes) {
          if (child instanceof MockElement) {
            if (child.tagName === upper || child.tagName === selector) {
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
        if (val === undefined) Reflect.deleteProperty(globalThis, key)
        else {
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

function makeFile(path: string, overrides: Partial<StatusFile> = {}): StatusFile {
  return {
    path,
    origPath: null,
    status: 'M',
    staged: false,
    headOid: 'h1',
    indexOid: 'i1',
    worktreeStamp: '100-50',
    ...overrides,
  }
}

function getReactProps<T = Record<string, (...args: unknown[]) => unknown>>(
  el: Element | null,
): T | null {
  if (!el) return null
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'))
  return key ? (Reflect.get(el, key) as T) : null
}

describe('DiscardConfirmDialog', () => {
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

  function renderDialog(overrides: Partial<DiscardConfirmDialogProps> = {}) {
    const props: DiscardConfirmDialogProps = {
      pendingDiscard: null,
      stagedCount: 0,
      mutating: false,
      onCancel: vi.fn(),
      onConfirm: vi.fn(async () => {}),
      ...overrides,
    }
    act(() => {
      root!.render(
        <ThemeProvider>
          <I18nProvider>
            <DiscardConfirmDialog {...props} />
          </I18nProvider>
        </ThemeProvider>,
      )
    })
  }

  it('distinguishes tracked revert vs untracked deletion for single file discard and supports stash-instead', async () => {
    const confirmSpy = vi.fn(async () => {})
    const stashSpy = vi.fn()
    const untracked = makeFile('src/ai-temp.ts', { status: '?' })

    renderDialog({
      pendingDiscard: { type: 'file', file: untracked },
      onConfirm: confirmSpy,
      onStashInstead: stashSpy,
    })

    expect(document.body.textContent).toContain('src/ai-temp.ts')
    expect(document.body.textContent).toContain('从磁盘永久删除该未跟踪文件')

    const stashBtn = Array.from(document.body.querySelectorAll('button')).find((btn) =>
      (btn.textContent ?? '').includes('改为储藏…'),
    )
    expect(stashBtn).toBeDefined()
    act(() => {
      getReactProps<{ onClick?: () => void }>(stashBtn ?? null)?.onClick?.()
    })
    expect(stashSpy).toHaveBeenCalledTimes(1)

    const deleteBtn = Array.from(document.body.querySelectorAll('button')).find((btn) =>
      (btn.textContent ?? '').trim() === '永久删除',
    )
    expect(deleteBtn).toBeDefined()
    await act(async () => {
      await getReactProps<{ onClick?: () => void }>(deleteBtn ?? null)?.onClick?.()
    })
    expect(confirmSpy).toHaveBeenCalledWith({ includeUntracked: true })
  })

  it('toggles untracked file deletion in batch all-unstaged discard and reassures staged files remain untouched', async () => {
    const confirmSpy = vi.fn(async () => {})
    const tracked = makeFile('src/edited.ts', { status: 'M' })
    const untracked = makeFile('src/new.ts', { status: '?' })

    renderDialog({
      pendingDiscard: {
        type: 'files',
        files: [tracked, untracked],
        scope: 'all-unstaged',
      },
      stagedCount: 3,
      onConfirm: confirmSpy,
    })

    expect(document.body.textContent).toContain('确认丢弃全部未暂存更改？')
    expect(document.body.textContent).toContain('已暂存区的 3 个文件不受影响，将完整保留。')
    expect(document.body.textContent).toContain('确认丢弃 (2)')

    const untrackedCheckbox = document.body.querySelector('input')
    expect(untrackedCheckbox).not.toBeNull()
    act(() => {
      getReactProps<{ onChange?: (e: { target: { checked: boolean } }) => void }>(
        untrackedCheckbox,
      )?.onChange?.({ target: { checked: false } })
    })

    expect(document.body.textContent).toContain('（已保留）')
    expect(document.body.textContent).toContain('确认丢弃 (1)')
    expect(document.body.textContent).not.toContain('src/new.ts')

    const confirmBtn = Array.from(document.body.querySelectorAll('button')).find((btn) =>
      (btn.textContent ?? '').includes('确认丢弃 (1)'),
    )
    expect(confirmBtn).toBeDefined()
    await act(async () => {
      await getReactProps<{ onClick?: () => void }>(confirmBtn ?? null)?.onClick?.()
    })
    expect(confirmSpy).toHaveBeenCalledWith({ includeUntracked: false })
  })

  it('requires explicit acknowledgement before discarding entire working tree when staged files exist', () => {
    const staged = makeFile('src/staged.ts', { staged: true, status: 'M' })
    const unstaged = makeFile('src/unstaged.ts', { staged: false, status: 'M' })

    renderDialog({
      pendingDiscard: {
        type: 'files',
        files: [staged, unstaged],
        scope: 'all-workspace',
      },
      stagedCount: 1,
    })

    expect(document.body.textContent).toContain('确认清空整个工作区？')
    const confirmBtn = Array.from(document.body.querySelectorAll('button')).find((btn) =>
      (btn.textContent ?? '').includes('确认丢弃 (2)'),
    )
    expect(confirmBtn).toBeDefined()
    expect(confirmBtn?.hasAttribute('disabled')).toBe(true)

    const ackCheckbox = document.body.querySelector('input')
    expect(ackCheckbox).not.toBeNull()
    act(() => {
      getReactProps<{ onChange?: (e: { target: { checked: boolean } }) => void }>(
        ackCheckbox,
      )?.onChange?.({ target: { checked: true } })
    })

    expect(confirmBtn?.hasAttribute('disabled')).toBe(false)
  })
})
