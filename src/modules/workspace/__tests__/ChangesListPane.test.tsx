import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n'
import { ThemeProvider } from '@/lib/theme'
import type { RepoStatus, StatusFile } from '@/lib/tauri'
import { ChangesListPane, type ChangesListPaneProps } from '../ChangesListPane'

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: (opts: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: opts.count }, (_, index) => ({
        index,
        key: index,
        start: index * 32,
        size: 32,
        end: (index + 1) * 32,
      })),
    getTotalSize: () => opts.count * 32,
    scrollToIndex: vi.fn(),
    scrollToOffset: vi.fn(),
    measure: vi.fn(),
    measureElement: vi.fn(),
    measurementsCache: Array.from({ length: opts.count }, (_, index) => ({
      start: index * 32,
      end: (index + 1) * 32,
      size: 32,
    })),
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
    clientWidth = 320
    offsetWidth = 320
    offsetHeight = 600
    clientHeight = 600
    scrollHeight = 600
    scrollWidth = 320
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

    // Mock scrollHeight/boundingRect for popover anchoring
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

function makeStatusFile(path: string, overrides: Partial<StatusFile> = {}): StatusFile {
  return {
    path,
    origPath: null,
    status: 'M',
    staged: false,
    headOid: 'head-1',
    indexOid: 'idx-1',
    worktreeStamp: '100-50',
    ...overrides,
  }
}

function makeStatus(overrides: Partial<RepoStatus> = {}): RepoStatus {
  return {
    branch: 'main',
    isDetached: false,
    isInitialCommit: false,
    isMerging: false,
    mergeHead: null,
    mergeMessage: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    ...overrides,
  }
}

describe('ChangesListPane', () => {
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

  function renderPane(overrides: Partial<ChangesListPaneProps> = {}) {
    const props: ChangesListPaneProps = {
      repoPath: '/repos/MonoGit',
      branchLabel: 'main',
      status: makeStatus(),
      loading: false,
      mutating: false,
      committing: false,
      selectedFile: null,
      imageCount: 0,
      galleryOpen: false,
      onToggleGallery: vi.fn(),
      onSelectFile: vi.fn(),
      onRefresh: vi.fn(),
      onStagePaths: vi.fn(),
      onUnstagePaths: vi.fn(),
      onCommit: vi.fn(async () => true),
      ...overrides,
    }
    act(() => {
      root!.render(
        <ThemeProvider>
          <I18nProvider>
            <ChangesListPane {...props} />
          </I18nProvider>
        </ThemeProvider>,
      )
    })
  }

  function findSummaryBar() {
    const spans = Array.from(container.querySelectorAll('span')) as HTMLElement[]
    return spans.find((el) => {
      const label = el.getAttribute('aria-label') ?? ''
      return label.includes('新增') || label.includes('additions')
    })
  }

  it('omits summary bar and zero count badge when workspace is clean', () => {
    renderPane({ status: makeStatus({ staged: [], unstaged: [] }) })
    expect(findSummaryBar()).toBeUndefined()
    const zeroCountBadges = Array.from(container.querySelectorAll('span')).filter(
      (el) => el.textContent?.trim() === '0',
    )
    expect(zeroCountBadges).toHaveLength(0)
    expect(container.textContent).toContain('暂无未提交变更')
  })

  it('renders total summary in compact header while keeping rows free of per-file stats', () => {
    renderPane({
      status: makeStatus({
        unstaged: [
          makeStatusFile('src/a.ts', { additions: 5, deletions: 2 }),
          makeStatusFile('src/b.ts', { additions: 4, deletions: 1 }),
        ],
      }),
    })

    expect(container.textContent).toContain('变更')
    const summaryBar = findSummaryBar()
    expect(summaryBar).toBeDefined()
    expect(summaryBar?.textContent).toContain('+9')
    expect(summaryBar?.textContent).toContain('−3')

    const groupButtons = Array.from(container.querySelectorAll('button')).filter((btn) =>
      (btn.textContent ?? '').includes('未暂存'),
    )
    expect(groupButtons).toHaveLength(1)
    expect(groupButtons[0].textContent).not.toContain('+9')
    expect(groupButtons[0].textContent).not.toContain('−3')

    // 仅总计模式：文件行不渲染各自 +5/-2 数字
    expect(container.textContent).not.toContain('+5')
    expect(container.textContent).not.toContain('−2')
    expect(container.textContent).not.toContain('+4')
    expect(container.textContent).not.toContain('−1')
  })

  it('renders independent staged card and combined total summary with group breakdown aria without per-row stats', () => {
    renderPane({
      status: makeStatus({
        staged: [
          makeStatusFile('src/staged.ts', { staged: true, additions: 10, deletions: 2 }),
        ],
        unstaged: [
          makeStatusFile('src/unstaged.ts', { additions: 5, deletions: 3 }),
          makeStatusFile('assets/font.woff2', { additions: null, deletions: null }),
        ],
      }),
    })

    const summaryBar = findSummaryBar()
    expect(summaryBar).toBeDefined()
    expect(summaryBar?.textContent).toContain('+15')
    expect(summaryBar?.textContent).toContain('−5')
    expect(summaryBar?.getAttribute('aria-label')).toContain('+10/−2')
    expect(summaryBar?.getAttribute('aria-label')).toContain('+5/−3')

    const stagedCard = Array.from(container.querySelectorAll('div')).find(
      (div) => div.getAttribute('data-staged-card') === 'true',
    )
    expect(stagedCard).toBeDefined()

    const buttons = Array.from(container.querySelectorAll('button'))
    const stagedGroupBtn = buttons.find((btn) => (btn.textContent ?? '').includes('已暂存'))
    const unstagedGroupBtn = buttons.find((btn) => (btn.textContent ?? '').includes('未暂存'))
    expect(stagedGroupBtn).toBeDefined()
    expect(unstagedGroupBtn).toBeDefined()
    expect(stagedGroupBtn?.textContent).not.toContain('+10')
    expect(unstagedGroupBtn?.textContent).not.toContain('+5')

    const binaryRowBtn = buttons.find((btn) => (btn.textContent ?? '').includes('font.woff2'))
    expect(binaryRowBtn).toBeDefined()
    expect(binaryRowBtn?.textContent).not.toContain('+0')
    expect(binaryRowBtn?.textContent).not.toContain('−0')
  })

  it('keeps clean workspace free of persistent last-commit bar while exposing header workspace-actions trigger', () => {
    renderPane({
      status: makeStatus({
        headCommit: {
          hash: '1111111111111111111111111111111111111111',
          shortHash: '1111111',
          subject: 'feat: latest local',
          body: '',
          parentCount: 1,
          isMerge: false,
          isPushed: false,
        },
      }),
      onAmendCommit: vi.fn(async () => true),
      onRequestUndoLastCommit: vi.fn(),
    })

    // 干净工作区不常驻展示上次提交文案与提交输入框
    expect(container.textContent).not.toContain('feat: latest local')
    const menuTrigger = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.getAttribute('aria-label') === '更多工作区操作',
    )
    expect(menuTrigger).toBeDefined()
  })

  it('renders unified cherry-pick and revert in-progress banners with matching abort and complete actions', () => {
    const abortSpy = vi.fn()
    renderPane({
      status: makeStatus({
        inProgressOp: {
          kind: 'cherry-pick',
          head: 'abc1234567',
          message: 'feat: picked feature',
        },
        unstaged: [makeStatusFile('src/conflict.ts', { status: 'U' })],
      }),
      onRequestAbortOperation: abortSpy,
    })

    expect(container.textContent).toContain('CHERRY-PICK IN PROGRESS')
    expect(container.textContent).toContain('abc1234')
    expect(container.textContent).toContain('仍有冲突文件未解决')
    const abortBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      (btn.textContent ?? '').includes('中止拣选'),
    )
    expect(abortBtn).toBeDefined()

    renderPane({
      status: makeStatus({
        inProgressOp: {
          kind: 'revert',
          head: 'def5678901',
          message: 'Revert "feat: bad"',
        },
        staged: [makeStatusFile('src/fixed.ts', { staged: true })],
      }),
      onRequestAbortOperation: abortSpy,
    })

    expect(container.textContent).toContain('REVERT IN PROGRESS')
    expect(container.textContent).toContain('完成还原提交')
    expect(container.textContent).toContain('中止还原')
  })

  it('renders REBASE IN PROGRESS banner with step badge, locks continue on conflicts, unlocks when resolved, and hides commit box', () => {
    const abortSpy = vi.fn()
    const skipSpy = vi.fn()
    const continueSpy = vi.fn()
    const rebaseOp = {
      kind: 'rebase' as const,
      head: 'c4d9e1a123456',
      message: 'feat: optimize sync confirm',
      rebaseProgress: {
        currentStep: 2,
        totalSteps: 3,
        onto: '8a3f21c000000',
        branchName: 'feat/rebase',
        currentCommit: 'c4d9e1a123456',
        currentSubject: 'feat: optimize sync confirm',
      },
    }

    // 1. With unresolved conflict: Continue button disabled, normal commit textarea hidden
    renderPane({
      status: makeStatus({
        inProgressOp: rebaseOp,
        unstaged: [makeStatusFile('src/conflict.ts', { status: 'U' })],
      }),
      onRequestAbortOperation: abortSpy,
      onRequestSkipRebase: skipSpy,
      onContinueRebase: continueSpy,
    })

    expect(container.textContent).toContain('REBASE IN PROGRESS')
    expect(container.textContent).toContain('2 / 3')
    expect(container.textContent).toContain('c4d9e1a · feat: optimize sync confirm')
    expect(container.querySelector('textarea')).toBeNull()

    const continueBtnLocked = Array.from(container.querySelectorAll('button')).find((btn) =>
      (btn.textContent ?? '').includes('继续变基'),
    )
    expect(continueBtnLocked?.hasAttribute('disabled')).toBe(true)
    expect(continueBtnLocked?.getAttribute('aria-disabled')).toBe('true')

    const skipBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      (btn.textContent ?? '').includes('跳过此提交'),
    )
    expect(skipBtn).toBeDefined()
    expect(skipBtn?.hasAttribute('disabled')).toBe(false)

    const abortBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => (btn.textContent ?? '').trim() === '中止',
    )
    expect(abortBtn).toBeDefined()
    expect(abortBtn?.hasAttribute('disabled')).toBe(false)

    // 2. After conflict is resolved (staged only): Continue button unlocks and commit textarea stays hidden
    renderPane({
      status: makeStatus({
        inProgressOp: rebaseOp,
        staged: [makeStatusFile('src/conflict.ts', { staged: true })],
        unstaged: [],
      }),
      onRequestAbortOperation: abortSpy,
      onRequestSkipRebase: skipSpy,
      onContinueRebase: continueSpy,
    })

    expect(container.querySelector('textarea')).toBeNull()
    expect(container.textContent).toContain('当前步骤冲突已清除')
    const continueBtnUnlocked = Array.from(container.querySelectorAll('button')).find((btn) =>
      (btn.textContent ?? '').includes('继续变基'),
    )
    expect(continueBtnUnlocked?.hasAttribute('disabled')).toBe(false)
    expect(continueBtnUnlocked?.getAttribute('aria-disabled')).toBeNull()
  })

  function getReactProps<T = Record<string, (...args: unknown[]) => unknown>>(
    el: Element | null,
  ): T | null {
    if (!el) return null
    const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'))
    return key ? (Reflect.get(el, key) as T) : null
  }

  it('filters files with search query, shows matched/total badge, and renders compressed directory tree with safe dir actions', () => {
    const stageSpy = vi.fn()
    const openDirMenuSpy = vi.fn()
    const toggleViewSpy = vi.fn()

    renderPane({
      viewMode: 'tree',
      onViewModeChange: toggleViewSpy,
      onStagePaths: stageSpy,
      onOpenDirMenu: openDirMenuSpy,
      status: makeStatus({
        unstaged: [
          makeStatusFile('src/deep/nested/a.ts'),
          makeStatusFile('src/deep/nested/b.ts'),
          makeStatusFile('src/deep/nested/conflict.ts', { status: 'U' }),
        ],
      }),
    })

    // Compressed folder 'src/deep/nested' renders alongside directory stage & more-actions buttons
    expect(container.textContent).toContain('src/deep/nested')

    const findButtonByAria = (label: string) =>
      Array.from(container.querySelectorAll('button')).find(
        (btn) => btn.getAttribute('aria-label') === label,
      ) ?? null

    expect(findButtonByAria('丢弃目录')).toBeNull()

    const stageDirBtn = findButtonByAria('暂存目录')
    expect(stageDirBtn).not.toBeNull()
    act(() => {
      getReactProps<{ onClick?: (e: { stopPropagation: () => void }) => void }>(
        stageDirBtn,
      )?.onClick?.({ stopPropagation: () => {} })
    })
    // Conflict file is excluded from directory stage
    expect(stageSpy).toHaveBeenCalledWith(['src/deep/nested/a.ts', 'src/deep/nested/b.ts'])

    const moreDirBtn = findButtonByAria('更多目录操作')
    expect(moreDirBtn).not.toBeNull()
    act(() => {
      getReactProps<{
        onClick?: (e: { stopPropagation: () => void; currentTarget: HTMLButtonElement }) => void
      }>(moreDirBtn)?.onClick?.({
        stopPropagation: () => {},
        currentTarget: moreDirBtn as HTMLButtonElement,
      })
    })
    expect(openDirMenuSpy).toHaveBeenCalledTimes(1)
    expect(openDirMenuSpy.mock.calls[0]?.[0].files.map((f: StatusFile) => f.path)).toEqual([
      'src/deep/nested/a.ts',
      'src/deep/nested/b.ts',
      'src/deep/nested/conflict.ts',
    ])

    // Filter input updates matched/total ratio in header badge
    const searchInput = container.querySelector('input')
    expect(searchInput).not.toBeNull()
    act(() => {
      getReactProps<{ onChange?: (e: { target: { value: string } }) => void }>(
        searchInput,
      )?.onChange?.({ target: { value: 'a.ts' } })
    })
    expect(container.textContent).toContain('1/3')
    expect(container.textContent).not.toContain('b.ts')

    // Toggle flat mode callback
    const flatToggle = findButtonByAria('切换至平铺列表')
    expect(flatToggle).not.toBeNull()
    act(() => {
      getReactProps<{ onClick?: () => void }>(flatToggle)?.onClick?.()
    })
    expect(toggleViewSpy).toHaveBeenCalledWith('flat')
  })

  it('reveals multi-select batch bar at >= 2 selected items and clears cleanly', () => {
    const stageSpy = vi.fn()
    const stashPathsSpy = vi.fn()
    const selectFileSpy = vi.fn()
    const fileA = makeStatusFile('src/a.ts')
    const fileB = makeStatusFile('src/b.ts')

    renderPane({
      selectedFile: fileA,
      onSelectFile: selectFileSpy,
      onStagePaths: stageSpy,
      onRequestStashPaths: stashPathsSpy,
      status: makeStatus({
        unstaged: [fileA, fileB],
      }),
    })

    // Single selection does not show batch bar
    expect(container.textContent).not.toContain('已选')

    const findButtonByAria = (label: string) =>
      Array.from(container.querySelectorAll('button')).find(
        (btn) => btn.getAttribute('aria-label') === label,
      ) ?? null

    const buttons = Array.from(container.querySelectorAll('button'))
    const fileBButton = buttons.find((btn) => (btn.textContent ?? '').includes('b.ts'))
    expect(fileBButton).toBeDefined()

    // Cmd/Ctrl + Click second item enters multi-select mode
    act(() => {
      getReactProps<{
        onClick?: (e: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }) => void
      }>(fileBButton ?? null)?.onClick?.({
        metaKey: true,
        ctrlKey: false,
        shiftKey: false,
      })
    })

    expect(container.textContent).toContain('已选 2 项')

    const batchStageBtn = findButtonByAria('暂存')
    expect(batchStageBtn).not.toBeNull()
    act(() => {
      getReactProps<{ onClick?: () => void }>(batchStageBtn)?.onClick?.()
    })
    expect(stageSpy).toHaveBeenCalledWith(['src/a.ts', 'src/b.ts'])

    const clearBtn = findButtonByAria('清除')
    expect(clearBtn).not.toBeNull()
    act(() => {
      getReactProps<{ onClick?: () => void }>(clearBtn)?.onClick?.()
    })
    expect(container.textContent).not.toContain('已选 2 项')
  })

  it('tracks initialDraft, calls onCommitDraftChange, and clears draft on normal commit', async () => {
    const draftChangeSpy = vi.fn()
    const commitSpy = vi.fn(async () => true)

    renderPane({
      repoPath: '/repos/MonoGit/wt-a',
      initialDraft: 'wip: saved draft',
      onCommitDraftChange: draftChangeSpy,
      onCommit: commitSpy,
      status: makeStatus({
        staged: [makeStatusFile('src/staged.ts', { staged: true })],
      }),
    })

    const textarea = container.querySelector('textarea')
    expect(textarea).not.toBeNull()
    expect((textarea as unknown as { value: string }).value).toBe('wip: saved draft')

    act(() => {
      getReactProps<{ onChange?: (e: { target: { value: string } }) => void }>(
        textarea,
      )?.onChange?.({ target: { value: 'feat: refined commit' } })
    })
    expect(draftChangeSpy).toHaveBeenCalledWith('/repos/MonoGit/wt-a', 'feat: refined commit')

    const commitBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      (btn.textContent ?? '').includes('提交到'),
    )
    expect(commitBtn).toBeDefined()
    await act(async () => {
      await getReactProps<{ onClick?: () => Promise<void> }>(commitBtn ?? null)?.onClick?.()
    })
    expect(commitSpy).toHaveBeenCalledWith('feat: refined commit')
    expect(draftChangeSpy).toHaveBeenCalledWith('/repos/MonoGit/wt-a', '')
  })

  it('keeps the new worktree draft when a previous commit finishes', async () => {
    let finish!: (ok: boolean) => void
    const pending = new Promise<boolean>((resolve) => { finish = resolve })
    renderPane({
      repoPath: '/repos/a',
      initialDraft: 'first commit',
      onCommit: () => pending,
      status: makeStatus({ staged: [makeStatusFile('src/a.ts', { staged: true })] }),
    })
    const button = Array.from(container.querySelectorAll('button')).find((btn) =>
      (btn.textContent ?? '').includes('提交到'),
    )
    expect(button).toBeDefined()
    act(() => getReactProps<{ onClick: () => void }>(button!)!.onClick())
    renderPane({ repoPath: '/repos/b', initialDraft: 'second draft' })
    expect(container.querySelector('textarea')?.value).toBe('second draft')
    await act(async () => finish(true))
    expect(container.querySelector('textarea')?.value).toBe('second draft')
  })

  it('excludes conflict files from filtered stage-all and disables it when only conflicts match', () => {
    const stageSpy = vi.fn()
    renderPane({
      onStagePaths: stageSpy,
      status: makeStatus({
        unstaged: [
          makeStatusFile('src/a.ts'),
          makeStatusFile('src/conflict.ts', { status: 'U' }),
        ],
      }),
    })

    const searchInput = container.querySelector('input')
    expect(searchInput).not.toBeNull()

    // 1. Filter matches both modified and conflicted file: stage-all stages only non-conflict paths
    act(() => {
      getReactProps<{ onChange?: (e: { target: { value: string } }) => void }>(
        searchInput,
      )?.onChange?.({ target: { value: 'src/' } })
    })
    const stageAllBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => (btn.textContent ?? '').trim() === '全部暂存',
    )
    expect(stageAllBtn).toBeDefined()
    expect(stageAllBtn?.hasAttribute('disabled')).toBe(false)
    act(() => {
      getReactProps<{ onClick?: () => void }>(stageAllBtn ?? null)?.onClick?.()
    })
    expect(stageSpy).toHaveBeenCalledWith(['src/a.ts'])

    // 2. Filter matches only conflict file: stage-all is disabled and never triggers git add -A ([])
    stageSpy.mockClear()
    act(() => {
      getReactProps<{ onChange?: (e: { target: { value: string } }) => void }>(
        searchInput,
      )?.onChange?.({ target: { value: 'conflict' } })
    })
    const disabledStageAllBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => (btn.textContent ?? '').trim() === '全部暂存',
    )
    expect(disabledStageAllBtn).toBeDefined()
    expect(disabledStageAllBtn?.hasAttribute('disabled')).toBe(true)
    act(() => {
      getReactProps<{ onClick?: () => void }>(disabledStageAllBtn ?? null)?.onClick?.()
    })
    expect(stageSpy).not.toHaveBeenCalled()
  })

  it('uses safe stage + more-menu row actions without exposed discard icon', () => {
    const openFileMenuSpy = vi.fn()
    const fileA = makeStatusFile('src/a.ts')
    renderPane({
      onOpenFileMenu: openFileMenuSpy,
      status: makeStatus({ unstaged: [fileA] }),
    })

    const findButtonByAria = (label: string) =>
      Array.from(container.querySelectorAll('button')).find(
        (btn) => btn.getAttribute('aria-label') === label,
      ) ?? null

    expect(findButtonByAria('丢弃更改')).toBeNull()
    expect(findButtonByAria('暂存文件')).not.toBeNull()
    const moreBtn = findButtonByAria('更多文件操作')
    expect(moreBtn).not.toBeNull()
    act(() => {
      getReactProps<{
        onClick?: (e: { stopPropagation: () => void; currentTarget: HTMLButtonElement }) => void
      }>(moreBtn)?.onClick?.({
        stopPropagation: () => {},
        currentTarget: moreBtn as HTMLButtonElement,
      })
    })
    expect(openFileMenuSpy).toHaveBeenCalledTimes(1)
    expect(openFileMenuSpy.mock.calls[0]?.[0]).toEqual(fileA)
  })

  it('opens unstaged group menu and triggers all-unstaged and filtered discard requests', () => {
    const discardFilesSpy = vi.fn()
    const fileA = makeStatusFile('src/a.ts')
    const fileB = makeStatusFile('src/b.ts')
    const fileConflict = makeStatusFile('src/conflict.ts', { status: 'U' })

    renderPane({
      onRequestDiscardFiles: discardFilesSpy,
      status: makeStatus({
        staged: [makeStatusFile('src/staged.ts', { staged: true })],
        unstaged: [fileA, fileB, fileConflict],
      }),
    })

    const groupMenuBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.getAttribute('aria-label') === '未暂存批量操作',
    )
    expect(groupMenuBtn).toBeDefined()
    act(() => {
      getReactProps<{ onClick?: () => void }>(groupMenuBtn ?? null)?.onClick?.()
    })

    const discardAllBtn = Array.from(document.body.querySelectorAll('button')).find((btn) =>
      (btn.textContent ?? '').includes('丢弃全部未暂存 (2)…'),
    )
    expect(discardAllBtn).toBeDefined()
    act(() => {
      getReactProps<{ onClick?: () => void }>(discardAllBtn ?? null)?.onClick?.()
    })
    expect(discardFilesSpy).toHaveBeenCalledWith([fileA, fileB], undefined, 'all-unstaged')

    // With search filter active, discards only matching non-conflict unstaged files
    discardFilesSpy.mockClear()
    const searchInput = container.querySelector('input')
    act(() => {
      getReactProps<{ onChange?: (e: { target: { value: string } }) => void }>(
        searchInput,
      )?.onChange?.({ target: { value: 'a.ts' } })
    })
    act(() => {
      getReactProps<{ onClick?: () => void }>(groupMenuBtn ?? null)?.onClick?.()
    })
    const discardFilteredBtn = Array.from(document.body.querySelectorAll('button')).find((btn) =>
      (btn.textContent ?? '').includes('丢弃筛选结果 (1)…'),
    )
    expect(discardFilteredBtn).toBeDefined()
    act(() => {
      getReactProps<{ onClick?: () => void }>(discardFilteredBtn ?? null)?.onClick?.()
    })
    expect(discardFilesSpy).toHaveBeenCalledWith([fileA], '当前筛选范围', 'all-unstaged')
  })

  it('exposes review-all, all-unstaged discard, and full-workspace discard inside workspace more menu', () => {
    const openReviewSpy = vi.fn()
    const discardFilesSpy = vi.fn()
    const stagedFile = makeStatusFile('src/staged.ts', { staged: true })
    const unstagedFile = makeStatusFile('src/unstaged.ts')

    renderPane({
      onOpenReview: openReviewSpy,
      onRequestDiscardFiles: discardFilesSpy,
      status: makeStatus({
        staged: [stagedFile],
        unstaged: [unstagedFile],
      }),
    })

    // Standalone review icon button removed from header
    const standaloneReviewBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.getAttribute('aria-label') === '审阅全部',
    )
    expect(standaloneReviewBtn).toBeUndefined()

    const workspaceMenuBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.getAttribute('aria-label') === '更多工作区操作',
    )
    expect(workspaceMenuBtn).toBeDefined()

    // Open menu -> Review All
    act(() => {
      getReactProps<{ onClick?: () => void }>(workspaceMenuBtn ?? null)?.onClick?.()
    })
    const reviewMenuItem = Array.from(document.body.querySelectorAll('button')).find((btn) =>
      (btn.textContent ?? '').includes('进入全幅变更审阅'),
    )
    expect(reviewMenuItem).toBeDefined()
    act(() => {
      getReactProps<{ onClick?: () => void }>(reviewMenuItem ?? null)?.onClick?.()
    })
    expect(openReviewSpy).toHaveBeenCalledWith('all')

    // Reopen menu -> Discard entire working tree
    act(() => {
      getReactProps<{ onClick?: () => void }>(workspaceMenuBtn ?? null)?.onClick?.()
    })
    const discardAllWsItem = Array.from(document.body.querySelectorAll('button')).find((btn) =>
      (btn.textContent ?? '').includes('清空整个工作区（含已暂存）…'),
    )
    expect(discardAllWsItem).toBeDefined()
    act(() => {
      getReactProps<{ onClick?: () => void }>(discardAllWsItem ?? null)?.onClick?.()
    })
    expect(discardFilesSpy).toHaveBeenCalledWith(
      [stagedFile, unstagedFile],
      undefined,
      'all-workspace',
    )
  })

  it('renders only file name without inline directory path in flat mode while preserving full path tooltip', () => {
    const nestedFile = makeStatusFile('ExpenseTracke/App/AppFeature+AchievementCeremony.swift', {
      additions: 1,
      deletions: 1,
    })

    renderPane({
      viewMode: 'flat',
      status: makeStatus({
        unstaged: [nestedFile],
      }),
    })

    const fileBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      (btn.textContent ?? '').includes('AppFeature+AchievementCeremony.swift'),
    )
    expect(fileBtn).toBeDefined()
    expect(fileBtn?.textContent).not.toContain('ExpenseTracke/App')
    expect(fileBtn?.getAttribute('title')).toBe(
      'ExpenseTracke/App/AppFeature+AchievementCeremony.swift · +1 −1',
    )
  })
})
