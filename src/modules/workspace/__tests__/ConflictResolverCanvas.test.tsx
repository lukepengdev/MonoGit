import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n'
import { t } from '@/lib/i18n/locales'
import { ThemeProvider } from '@/lib/theme'
import type { ConflictFileData } from '@/lib/tauri'
import { ConflictResolverCanvas } from '../ConflictResolverCanvas'

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: (opts: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: opts.count }, (_, index) => ({
        index,
        key: index,
        start: index * 20,
        size: 20,
        end: (index + 1) * 20,
      })),
    getTotalSize: () => opts.count * 20,
    measure: vi.fn(),
  }),
}))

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
      return this.childNodes.map((child) => child.textContent).join('')
    }
    set textContent(value: string) {
      this.childNodes = []
      if (value) {
        const text = new MockNode(3, '#text', this.ownerDocument)
        text.nodeValue = value
        this.appendChild(text)
      }
    }
  }

  class MockElement extends MockNode {
    tagName: string
    attributes = new Map<string, string>()
    style: Record<string, unknown> = { setProperty: () => {} }
    classList = {
      toggle: () => {},
      add: () => {},
      remove: () => {},
    }
    className = ''
    disabled = false

    constructor(tagName: string, ownerDocument: MockDocument | null) {
      super(1, tagName.toUpperCase(), ownerDocument)
      this.tagName = tagName.toUpperCase()
    }

    get innerHTML(): string {
      return this.textContent
    }
    set innerHTML(value: string) {
      this.textContent = value
    }

    setAttribute(name: string, value: string): void {
      this.attributes.set(name, String(value))
      if (name === 'disabled') this.disabled = true
    }
    removeAttribute(name: string): void {
      this.attributes.delete(name)
      if (name === 'disabled') this.disabled = false
    }
    getAttribute(name: string): string | null {
      return this.attributes.get(name) ?? null
    }
    focus(): void {}
    scrollIntoView(): void {}
    getBoundingClientRect() {
      return { top: 0, left: 0, bottom: 32, right: 120, width: 120, height: 32 }
    }
    querySelectorAll(selector: string): MockElement[] {
      const target = selector.toUpperCase()
      const results: MockElement[] = []
      const walk = (node: MockNode) => {
        for (const child of node.childNodes) {
          if (child instanceof MockElement) {
            if (child.tagName === target) results.push(child)
            walk(child)
          }
        }
      }
      walk(this)
      return results
    }
  }

  class MockDocument extends MockNode {
    documentElement: MockElement
    body: MockElement
    head: MockElement
    activeElement: MockElement | null = null
    defaultView: unknown = null

    constructor() {
      super(9, '#document', null)
      this.ownerDocument = this
      this.documentElement = new MockElement('html', this)
      this.head = new MockElement('head', this)
      this.body = new MockElement('body', this)
      this.documentElement.appendChild(this.head)
      this.documentElement.appendChild(this.body)
      this.appendChild(this.documentElement)
    }

    createElement(tag: string): MockElement {
      return new MockElement(tag, this)
    }
    createElementNS(_ns: string, tag: string): MockElement {
      return new MockElement(tag, this)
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
  }

  const doc = new MockDocument()
  const win = {
    document: doc,
    navigator: { language: 'zh-CN', languages: ['zh-CN'], platform: 'MacIntel' },
    HTMLElement: MockElement,
    HTMLIFrameElement: MockElement,
    SVGElement: MockElement,
    Element: MockElement,
    Node: MockNode,
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(0), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    innerWidth: 1280,
    innerHeight: 800,
  }
  doc.defaultView = win

  Reflect.set(globalThis, 'window', win)
  Reflect.set(globalThis, 'document', doc)
  Reflect.set(globalThis, 'navigator', win.navigator)
  Reflect.set(globalThis, 'HTMLElement', MockElement)
  Reflect.set(globalThis, 'HTMLIFrameElement', MockElement)
  Reflect.set(globalThis, 'SVGElement', MockElement)
  Reflect.set(globalThis, 'Element', MockElement)
  Reflect.set(globalThis, 'Node', MockNode)
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true)

  return {
    teardown: () => {
      for (const [key, value] of Object.entries(prevGlobals)) {
        if (value === undefined) Reflect.deleteProperty(globalThis, key)
        else Reflect.set(globalThis, key, value)
      }
    },
  }
}

function getReactProps<T extends Record<string, unknown>>(el: unknown): T | null {
  if (!el || typeof el !== 'object') return null
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'))
  return key ? ((el as Record<string, unknown>)[key] as T) : null
}

function makeConflictData(oursFirstLine = 'const a = 1'): ConflictFileData {
  return {
    path: 'src/demo.ts',
    exists: true,
    isBinary: false,
    tooLarge: false,
    byteSize: 200,
    lineEnding: '\n',
    trailingNewline: true,
    hasConflictMarkers: true,
    hasMalformedMarkers: false,
    conflictCount: 2,
    totalLines: 12,
    oursLabel: 'HEAD',
    theirsLabel: 'feat/x',
    segments: [
      { kind: 'context', startLine: 1, endLine: 1, lines: ['// header'] },
      {
        kind: 'conflict',
        id: 1,
        startLine: 2,
        endLine: 6,
        oursLabel: 'HEAD',
        baseLabel: null,
        theirsLabel: 'feat/x',
        oursLines: [oursFirstLine],
        baseLines: null,
        theirsLines: ['const a = 2'],
      },
      { kind: 'context', startLine: 7, endLine: 7, lines: ['// middle'] },
      {
        kind: 'conflict',
        id: 2,
        startLine: 8,
        endLine: 12,
        oursLabel: 'HEAD',
        baseLabel: null,
        theirsLabel: 'feat/x',
        oursLines: ['const b = 1'],
        baseLines: null,
        theirsLines: ['const b = 2'],
      },
    ],
  }
}

describe('ConflictResolverCanvas', () => {
  let dom: MinimalDomHandle
  let container: HTMLElement
  let root: Root

  beforeEach(() => {
    dom = installMinimalDom()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    dom.teardown()
  })

  function clickButtonByText(text: string): void {
    const buttons = Array.from(container.querySelectorAll('button')) as HTMLButtonElement[]
    const target = buttons.find((btn) => (btn.textContent ?? '').includes(text))
    expect(target, `button containing "${text}"`).toBeDefined()
    act(() => {
      const props = getReactProps<{ onClick?: (ev: { stopPropagation: () => void }) => void }>(
        target,
      )
      props?.onClick?.({ stopPropagation: () => {} })
    })
  }

  it('preserves user decisions across identical-content re-renders and resets only when content changes', async () => {
    const onSaveResolved = vi.fn(async () => {})
    const onMarkResolved = vi.fn()
    const onOpenInEditor = vi.fn()
    const onOpenInTerminal = vi.fn()

    const renderWith = (conflictData: ConflictFileData, externalEditDetected = false) => {
      act(() => {
        root.render(
          <ThemeProvider>
            <I18nProvider>
              <ConflictResolverCanvas
                repoPath="/tmp/repo"
                filePath="src/demo.ts"
                conflictData={conflictData}
                externalEditDetected={externalEditDetected}
                mutating={false}
                onSaveResolved={onSaveResolved}
                onMarkResolved={onMarkResolved}
                onOpenInEditor={onOpenInEditor}
                onOpenInTerminal={onOpenInTerminal}
              />
            </I18nProvider>
          </ThemeProvider>,
        )
      })
    }

    const initialData = makeConflictData('const a = 1')
    renderWith(initialData)
    expect(container.textContent).toContain(
      t('workspace.conflict.resolvedProgress', { resolved: 0, total: 2 }),
    )

    // 裁决第 1 块：保留我方
    clickButtonByText(t('workspace.conflict.keepOurs'))
    expect(container.textContent).toContain(
      t('workspace.conflict.resolvedProgress', { resolved: 1, total: 2 }),
    )
    expect(container.textContent).toContain(t('workspace.conflict.chosenOurs'))

    // 模拟 400ms watcher 触发重读：全新 conflictData 与 blocks 引用，但内容完全一致
    renderWith(structuredClone(initialData))
    expect(container.textContent).toContain(
      t('workspace.conflict.resolvedProgress', { resolved: 1, total: 2 }),
    )
    expect(container.textContent).toContain(t('workspace.conflict.chosenOurs'))

    // 若磁盘文件内容发生实质变化（即使行长完全相同），应重置裁决
    renderWith(makeConflictData('const a = 9'))
    expect(container.textContent).toContain(
      t('workspace.conflict.resolvedProgress', { resolved: 0, total: 2 }),
    )

    // 全选对方并保存
    clickButtonByText(t('workspace.conflict.selectAllTheirs'))
    expect(container.textContent).toContain(
      t('workspace.conflict.resolvedProgress', { resolved: 2, total: 2 }),
    )
    await act(async () => {
      clickButtonByText(t('workspace.conflict.saveAndMarkResolved'))
    })
    expect(onSaveResolved).toHaveBeenCalledWith(
      'src/demo.ts',
      '// header\nconst a = 2\n// middle\nconst b = 2\n',
    )
  })
})
