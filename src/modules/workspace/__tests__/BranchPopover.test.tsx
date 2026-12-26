import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerOpenDialog } from '@/components/ui'
import { I18nProvider } from '@/lib/i18n'
import { ThemeProvider } from '@/lib/theme'
import type { BranchInfo } from '@/lib/tauri'
import { BranchPopover, type ActiveBranchMenuInfo } from '../BranchPopover'
import { GitContextMenu, type GitContextMenuState } from '../GitContextMenu'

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
      contains: (token: string) => (this.getAttribute('class') ?? '').split(/\s+/).includes(token),
    }
    attributes = new Map<string, string>()
    dataset: Record<string, string> = {}
    scrollTop = 0
    scrollLeft = 0
    clientWidth = 348
    offsetWidth = 348
    offsetHeight = 260
    clientHeight = 260
    scrollHeight = 260
    scrollWidth = 348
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
      return { top: 40, left: 40, right: 140, bottom: 72, width: 100, height: 32, x: 40, y: 40 }
    }

    querySelectorAll(selector: string): MockElement[] {
      const matches: MockElement[] = []
      const roleNotDisabled = selector === '[role="menuitem"]:not([disabled])'
      const attrMatch = selector.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/)
      const upper = selector.toUpperCase()
      const visit = (node: MockNode) => {
        for (const child of node.childNodes) {
          if (child instanceof MockElement) {
            if (roleNotDisabled) {
              if (child.getAttribute('role') === 'menuitem' && !child.disabled) {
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

function dispatchPointerClick(
  dom: MinimalDomHandle,
  target: Element,
  button = 0,
): void {
  const pointerEvent = {
    type: 'pointerdown',
    target,
    button,
    pointerType: 'mouse',
    preventDefault: () => {},
    stopPropagation: () => {},
  }
  dom.windowTarget.emit('pointerdown', pointerEvent, true)
  dom.documentTarget.emit('pointerdown', pointerEvent, true)
  dom.documentTarget.emit('pointerdown', pointerEvent, false)
  dom.windowTarget.emit('pointerdown', pointerEvent, false)

  const mouseEvent = {
    type: 'mousedown',
    target,
    button,
    preventDefault: () => {},
    stopPropagation: () => {},
  }
  dom.windowTarget.emit('mousedown', mouseEvent, true)
  dom.documentTarget.emit('mousedown', mouseEvent, true)
  dom.documentTarget.emit('mousedown', mouseEvent, false)
  dom.windowTarget.emit('mousedown', mouseEvent, false)

  const pointerUpEvent = {
    type: 'pointerup',
    target,
    button,
    pointerType: 'mouse',
    preventDefault: () => {},
    stopPropagation: () => {},
  }
  dom.windowTarget.emit('pointerup', pointerUpEvent, true)
  dom.documentTarget.emit('pointerup', pointerUpEvent, true)

  if (button === 0) {
    invokeReactEventBubble(target, 'onClick', { button: 0, clientX: 120, clientY: 80 })
  }
}

function dispatchContextMenu(dom: MinimalDomHandle, target: Element): void {
  const pointerEvent = {
    type: 'pointerdown',
    target,
    button: 2,
    pointerType: 'mouse',
    preventDefault: () => {},
    stopPropagation: () => {},
  }
  dom.windowTarget.emit('pointerdown', pointerEvent, true)
  dom.documentTarget.emit('pointerdown', pointerEvent, true)

  const mouseEvent = {
    type: 'mousedown',
    target,
    button: 2,
    preventDefault: () => {},
    stopPropagation: () => {},
  }
  dom.documentTarget.emit('mousedown', mouseEvent, false)

  invokeReactEventBubble(target, 'onContextMenu', { button: 2, clientX: 140, clientY: 96 })
}

function dispatchEscapeKey(dom: MinimalDomHandle): void {
  let stopped = false
  let prevented = false
  const event = {
    key: 'Escape',
    get defaultPrevented() {
      return prevented
    },
    preventDefault: () => {
      prevented = true
    },
    stopPropagation: () => {
      stopped = true
    },
  }
  dom.windowTarget.emit('keydown', event, true)
  if (stopped) return
  dom.documentTarget.emit('keydown', event, true)
  if (stopped) return
  dom.documentTarget.emit('keydown', event, false)
  if (stopped) return
  dom.windowTarget.emit('keydown', event, false)
}

const SAMPLE_BRANCHES: BranchInfo[] = [
  {
    name: 'main',
    isCurrent: true,
    isRemote: false,
    remoteName: null,
    isMerged: true,
    upstream: 'origin/main',
    ahead: 0,
    behind: 0,
    commitHash: '8576abb',
    commitSubject: 'chore: init',
    worktreePath: '/repos/demo',
    worktreeAgent: null,
  },
  {
    name: 'feat/demo',
    isCurrent: false,
    isRemote: false,
    remoteName: null,
    isMerged: false,
    upstream: null,
    ahead: 1,
    behind: 0,
    commitHash: '1234567',
    commitSubject: 'feat: demo',
    worktreePath: null,
    worktreeAgent: null,
  },
]

function Harness({
  onCopyBranchName = () => {},
}: {
  onCopyBranchName?: (name: string) => void
}) {
  const [menu, setMenu] = useState<GitContextMenuState | null>(null)
  const activeBranchMenu: ActiveBranchMenuInfo | null =
    menu?.kind === 'branch'
      ? {
          isRemote: menu.branch.isRemote,
          name: menu.branch.name,
          triggerEl: menu.triggerEl,
        }
      : null

  return (
    <ThemeProvider>
      <I18nProvider>
        <div id="outside-area">outside</div>
        <BranchPopover
          branchLabel="main"
          activeWorktreePath="/repos/demo"
          branches={SAMPLE_BRANCHES}
          loading={false}
          mutating={false}
          activeBranchMenu={activeBranchMenu}
          onRequestSwitchBranch={() => {}}
          onCreateBranch={async () => true}
          onRequestCreateBranch={() => {}}
          onRequestCheckoutRemote={() => {}}
          onOpenBranchMenu={(branch, left, top, triggerEl, onAction) => {
            setMenu({
              kind: 'branch',
              branch,
              left,
              top,
              triggerEl,
              onAction,
            })
          }}
        />
        <GitContextMenu
          menu={menu}
          branches={SAMPLE_BRANCHES}
          currentBranch="main"
          isDetached={false}
          activeWorktreePath="/repos/demo"
          headAncestors={new Set()}
          mutating={false}
          onClose={(restoreFocus) => {
            const trigger = menu?.triggerEl
            setMenu(null)
            if (restoreFocus) {
              trigger?.focus()
            }
          }}
          onRequestSwitchBranch={() => {}}
          onRequestMerge={() => {}}
          onRequestCreateBranch={() => {}}
          onRequestRenameBranch={() => {}}
          onRequestDeleteBranch={() => {}}
          onRequestCheckoutRemote={() => {}}
          onPushBranch={() => {}}
          onCopyBranchName={onCopyBranchName}
          onCheckoutCommit={() => {}}
          onCopyHash={() => {}}
          onCopySubject={() => {}}
        />
      </I18nProvider>
    </ThemeProvider>
  )
}

function getBranchDialog(): Element | undefined {
  return Array.from(document.body.querySelectorAll('[role="dialog"]')).find(
    (el) => el.getAttribute('aria-label') === '切换或创建分支',
  )
}

function getContextMenu(): Element | null {
  return document.body.querySelector('[data-git-context-menu="true"]')
}

async function flushTimers(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
}

describe('BranchPopover layout & nested context menu interaction', () => {
  let dom: MinimalDomHandle
  let container: HTMLDivElement
  let root: Root | null = null

  beforeEach(() => {
    dom = installMinimalDom()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount()
      })
      root = null
    }
    dom.teardown()
  })

  it('positions the more-actions Tooltip wrapper centered vertically instead of putting bare absolute on the button', async () => {
    await act(async () => {
      root!.render(<Harness />)
    })

    const trigger = container.querySelector('[aria-label="切换或创建分支"]')!
    await act(async () => {
      dispatchPointerClick(dom, trigger)
    })

    const dialog = getBranchDialog()
    expect(dialog).toBeDefined()

    const moreBtn = dialog!.querySelector('[aria-label="main 更多操作"]')!
    expect(moreBtn).not.toBeNull()
    const btnClasses = (moreBtn.getAttribute('class') ?? '').split(/\s+/)
    expect(btnClasses).not.toContain('absolute')

    const tooltipWrapper = moreBtn.parentNode as Element
    expect(tooltipWrapper).not.toBeNull()
    const wrapperClasses = (tooltipWrapper.getAttribute('class') ?? '').split(/\s+/)
    expect(wrapperClasses).toContain('absolute')
    expect(wrapperClasses).toContain('right-1')
    expect(wrapperClasses).toContain('top-1/2')
    expect(wrapperClasses).toContain('-translate-y-1/2')
  })

  it('keeps the branch popover open when opening the context menu via the more button or right-click, and supports layered dismiss', async () => {
    await act(async () => {
      root!.render(<Harness />)
    })

    const trigger = container.querySelector('[aria-label="切换或创建分支"]')!
    await act(async () => {
      dispatchPointerClick(dom, trigger)
    })

    const dialog = getBranchDialog()!
    expect(dialog).toBeDefined()

    // 1. Open via more-actions button -> popover remains open
    const moreBtn = dialog.querySelector('[aria-label="main 更多操作"]')!
    await act(async () => {
      dispatchPointerClick(dom, moreBtn)
    })

    expect(getBranchDialog()).toBeDefined()
    expect(getContextMenu()).not.toBeNull()
    expect(moreBtn.getAttribute('aria-expanded')).toBe('true')

    // 2. Clicking inside menu header or disabled menuitem keeps both menu and popover open
    const menuEl = getContextMenu()!
    const disabledSwitchItem = Array.from(menuEl.querySelectorAll('[role="menuitem"]')).find(
      (btn) => (btn.textContent ?? '').includes('切换至此分支'),
    )!
    expect(disabledSwitchItem).toBeDefined()
    expect((disabledSwitchItem as HTMLButtonElement).disabled).toBe(true)

    await act(async () => {
      dispatchPointerClick(dom, disabledSwitchItem)
    })
    expect(getContextMenu()).not.toBeNull()
    expect(getBranchDialog()).toBeDefined()

    // 3. Slow press on the same more-actions button (pointerdown -> 30ms -> pointerup -> click)
    //    must still toggle the menu closed without reopening, keeping popover open
    await act(async () => {
      const pointerDown = {
        type: 'pointerdown',
        target: moreBtn,
        button: 0,
        pointerType: 'mouse',
        preventDefault: () => {},
        stopPropagation: () => {},
      }
      dom.windowTarget.emit('pointerdown', pointerDown, true)
      dom.documentTarget.emit('pointerdown', pointerDown, true)
      dom.documentTarget.emit(
        'mousedown',
        {
          type: 'mousedown',
          target: moreBtn,
          button: 0,
          preventDefault: () => {},
          stopPropagation: () => {},
        },
        false,
      )
    })
    await flushTimers()
    await act(async () => {
      dom.windowTarget.emit(
        'pointerup',
        {
          type: 'pointerup',
          target: moreBtn,
          button: 0,
          pointerType: 'mouse',
          preventDefault: () => {},
          stopPropagation: () => {},
        },
        true,
      )
      invokeReactEventBubble(moreBtn, 'onClick', { button: 0, clientX: 120, clientY: 80 })
    })
    await flushTimers()
    expect(getContextMenu()).toBeNull()
    expect(getBranchDialog()).toBeDefined()

    // 3b. Re-open on main, then click feat/demo's more-actions button -> switches menu directly, popover stays open
    await act(async () => {
      dispatchPointerClick(dom, moreBtn)
    })
    expect(getContextMenu()?.textContent).toContain('main')

    const featMoreBtn = getBranchDialog()!.querySelector('[aria-label="feat/demo 更多操作"]')!
    await act(async () => {
      dispatchPointerClick(dom, featMoreBtn)
    })
    expect(getBranchDialog()).toBeDefined()
    expect(getContextMenu()?.textContent).toContain('feat/demo')
    expect(featMoreBtn.getAttribute('aria-expanded')).toBe('true')

    // 4. Right-clicking a branch row opens the context menu while keeping the popover open
    const featRowBtn = Array.from(getBranchDialog()!.querySelectorAll('button')).find((btn) =>
      (btn.textContent ?? '').includes('feat/demo'),
    )!
    expect(featRowBtn).toBeDefined()

    await act(async () => {
      dispatchContextMenu(dom, featRowBtn)
    })
    expect(getContextMenu()).not.toBeNull()
    expect(getBranchDialog()).toBeDefined()

    // 5. First Escape closes only the context menu and restores focus to the row button; popover stays open
    await act(async () => {
      dispatchEscapeKey(dom)
    })
    expect(getContextMenu()).toBeNull()
    expect(getBranchDialog()).toBeDefined()
    expect(document.activeElement).toBe(featRowBtn)

    // 5b. Second Escape closes the popover and restores focus to the popover trigger
    await act(async () => {
      dispatchEscapeKey(dom)
    })
    expect(getBranchDialog()).toBeUndefined()
    expect(document.activeElement).toBe(trigger)

    // 6. Re-open popover & menu, click outside once -> closes only the menu; second outside click closes popover
    await act(async () => {
      dispatchPointerClick(dom, trigger)
    })
    const featRowBtn2 = Array.from(getBranchDialog()!.querySelectorAll('button')).find((btn) =>
      (btn.textContent ?? '').includes('feat/demo'),
    )!
    await act(async () => {
      dispatchContextMenu(dom, featRowBtn2)
    })
    expect(getContextMenu()).not.toBeNull()

    const outsideArea = container.querySelector('[id="outside-area"]')!
    await act(async () => {
      dispatchPointerClick(dom, outsideArea)
    })
    await flushTimers()
    expect(getContextMenu()).toBeNull()
    expect(getBranchDialog()).toBeDefined()

    await act(async () => {
      dispatchPointerClick(dom, outsideArea)
    })
    expect(getBranchDialog()).toBeUndefined()
  })

  it('closes both menu and popover after executing an enabled menu action, and auto-closes when a dialog opens', async () => {
    const onCopyBranchName = vi.fn()

    await act(async () => {
      root!.render(<Harness onCopyBranchName={onCopyBranchName} />)
    })

    const trigger = container.querySelector('[aria-label="切换或创建分支"]')!
    await act(async () => {
      dispatchPointerClick(dom, trigger)
    })

    const moreBtn = getBranchDialog()!.querySelector('[aria-label="main 更多操作"]')!
    await act(async () => {
      dispatchPointerClick(dom, moreBtn)
    })

    const copyItem = Array.from(getContextMenu()!.querySelectorAll('[role="menuitem"]')).find(
      (btn) => (btn.textContent ?? '').includes('复制分支名'),
    )!
    expect(copyItem).toBeDefined()

    await act(async () => {
      dispatchPointerClick(dom, copyItem)
    })

    expect(onCopyBranchName).toHaveBeenCalledWith('main')
    expect(getContextMenu()).toBeNull()
    expect(getBranchDialog()).toBeUndefined()

    // Re-open popover and register an external Dialog -> popover closes automatically so it never overlaps z-50 dialogs
    await act(async () => {
      dispatchPointerClick(dom, trigger)
    })
    expect(getBranchDialog()).toBeDefined()

    let unregisterDialog: (() => void) | undefined
    await act(async () => {
      unregisterDialog = registerOpenDialog('test-dialog')
    })
    expect(getBranchDialog()).toBeUndefined()
    if (unregisterDialog) {
      unregisterDialog()
    }
  })
})
