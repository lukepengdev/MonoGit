import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n'
import { ThemeProvider } from '@/lib/theme'
import * as tauri from '@/lib/tauri'
import { UpdateDialog, type UpdateDialogProps } from '../UpdateDialog'
import { useAppUpdater, type AppUpdaterController } from '../useAppUpdater'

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

function getReactProps<T = Record<string, (...args: unknown[]) => unknown>>(
  el: Element | null,
): T | null {
  if (!el) return null
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'))
  return key ? (Reflect.get(el, key) as T) : null
}

const SAMPLE_RESULT: tauri.UpdateCheckResult = {
  available: true,
  currentVersion: '0.4.2',
  latestVersion: '0.4.3',
  publishedAt: null,
  releaseUrl: 'https://github.com/lukepengdev/MonoGit/releases/tag/v0.4.3',
  downloadUrl: 'https://example.com/MonoGit_0.4.3.dmg',
  assetName: 'MonoGit_0.4.3.dmg',
  assetSize: 4096,
  mode: 'github-dmg',
  notes: {
    added: ['交互式变基弹窗'],
    improved: ['Worktree 合入收口'],
    fixed: ['修复缓存计数边界'],
    raw: '',
  },
}

describe('UpdateDialog', () => {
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

  describe('useAppUpdater', () => {
    let updater: AppUpdaterController
    function Probe() {
      updater = useAppUpdater()
      return null
    }

    beforeEach(async () => {
      vi.useFakeTimers()
      Object.assign(window, { setTimeout, clearTimeout })
      vi.spyOn(tauri, 'isTauriRuntime').mockReturnValue(true)
      vi.spyOn(tauri, 'kvGet').mockResolvedValue(null)
      vi.spyOn(tauri, 'kvSet').mockResolvedValue()
      vi.spyOn(tauri, 'appCheckUpdate').mockResolvedValue(SAMPLE_RESULT)
      await act(async () => root!.render(<Probe />))
    })

    afterEach(() => {
      vi.useRealTimers()
      vi.restoreAllMocks()
    })

    it('cancels the pending startup check when disabled', async () => {
      await act(() => updater.setAutoCheckEnabled(false))
      await act(() => vi.advanceTimersByTimeAsync(3000))
      expect(tauri.appCheckUpdate).not.toHaveBeenCalled()
    })

    it.each(['up-to-date', 'error'])('shows %s when opened during a startup check', async (phase) => {
      vi.mocked(tauri.appCheckUpdate).mockImplementation(async () => {
        await new Promise(resolve => setTimeout(resolve, 100))
        if (phase === 'error') throw new Error('Offline')
        return { ...SAMPLE_RESULT, available: false }
      })
      await act(() => vi.advanceTimersByTimeAsync(3000))
      expect(updater.phase).toBe('checking')
      act(() => updater.openUpdater())
      await act(() => vi.advanceTimersByTimeAsync(100))
      expect(tauri.appCheckUpdate).toHaveBeenCalledTimes(1)
      expect(updater.phase).toBe(phase)
    })

    it('waits for the download to stop before allowing a retry', async () => {
      vi.spyOn(tauri, 'appCancelUpdateDownload').mockResolvedValue()
      vi.spyOn(tauri, 'appDownloadUpdate').mockImplementation(async () => {
        await new Promise(resolve => setTimeout(resolve, 100))
        return { phase: 'cancelled', downloadedBytes: 0, totalBytes: null, percent: null }
      })
      await act(() => vi.advanceTimersByTimeAsync(3000))
      expect(updater.showPill).toBe(true)
      act(() => { void updater.startDownload() })
      await act(() => updater.cancelDownload())
      expect(updater.phase).toBe('downloading')
      await act(() => vi.advanceTimersByTimeAsync(100))
      expect(updater.phase).toBe('available')
    })
  })

  function renderDialog(overrides: Partial<UpdateDialogProps> = {}) {
    const props: UpdateDialogProps = {
      open: true,
      phase: 'available',
      checkResult: SAMPLE_RESULT,
      progress: null,
      installResult: null,
      errorMessage: null,
      onClose: vi.fn(),
      onRetryCheck: vi.fn(),
      onStartDownload: vi.fn(),
      onCancelDownload: vi.fn(),
      onInstallAndRelaunch: vi.fn(),
      onIgnoreVersion: vi.fn(),
      ...overrides,
    }
    act(() => {
      root!.render(
        <ThemeProvider>
          <I18nProvider>
            <UpdateDialog {...props} />
          </I18nProvider>
        </ThemeProvider>,
      )
    })
  }

  it('renders available release notes sections, downloading progress, ready, up-to-date, and error states', () => {
    const onStartDownload = vi.fn()
    renderDialog({ phase: 'available', onStartDownload })
    expect(document.body.textContent).toContain('v0.4.2 → v0.4.3')
    expect(document.body.textContent).toContain('交互式变基弹窗')
    expect(document.body.textContent).toContain('Worktree 合入收口')
    const dlBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('下载更新'),
    )
    act(() => {
      getReactProps<{ onClick?: () => void }>(dlBtn ?? null)?.onClick?.()
    })
    expect(onStartDownload).toHaveBeenCalledTimes(1)

    renderDialog({
      phase: 'downloading',
      progress: {
        downloadedBytes: 2048,
        totalBytes: 4096,
        percent: 50,
        phase: 'downloading',
      },
    })
    expect(document.body.textContent).toContain('50%')

    renderDialog({ phase: 'ready' })
    expect(document.body.textContent).toContain('READY TO INSTALL')

    renderDialog({ phase: 'up-to-date', checkResult: { ...SAMPLE_RESULT, available: false } })
    expect(document.body.textContent).toContain('已是最新版本')

    const onRetryCheck = vi.fn()
    renderDialog({ phase: 'error', errorMessage: 'Network timeout', onRetryCheck })
    expect(document.body.textContent).toContain('UPDATE ERROR')
    expect(document.body.textContent).toContain('Network timeout')
  })
})
