import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  BranchInfo,
  CommitLogPage,
  CommitSummary,
  RepoChangedEvent,
  RepoRecord,
  RepoStatus,
  WorktreeInfo,
} from '@/lib/tauri'
import { MAX_BRANCH_LOCATE_PAGES } from '../branch-helpers'

const scrollToIndexMock = vi.fn()
let lastVirtualizerCount = 0

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: (opts: {
    count: number
    getItemKey?: (index: number) => unknown
  }) => {
    if (opts.getItemKey) {
      lastVirtualizerCount = opts.count
    }
    return {
      getVirtualItems: () => [],
      getTotalSize: () => opts.count * 40,
      scrollToIndex: scrollToIndexMock,
    }
  },
}))

vi.mock('../ChangesListPane', () => ({
  ChangesListPane: () => null,
}))

vi.mock('../DiffViewerPane', () => ({
  DiffViewerPane: () => null,
}))

vi.mock('../SyncConfirmDialog', () => ({
  SyncConfirmDialog: () => null,
}))

const tauriMocks = vi.hoisted(() => ({
  isTauriRuntime: vi.fn(() => false),
  gitEnvironment: vi.fn(async () => ({
    available: true,
    version: '2.47.0',
    path: '/usr/bin/git',
  })),
  repoGroupList: vi.fn(async () => []),
  repoList: vi.fn<() => Promise<RepoRecord[]>>(async () => []),
  repoAdd: vi.fn<(path: string, groupId?: string | null) => Promise<RepoRecord>>(),
  openDirectoryDialog: vi.fn<() => Promise<string | null>>(async () => null),
  repoStatus: vi.fn<(path: string) => Promise<RepoStatus>>(),
  repoStatusSummary: vi.fn(async () => []),
  repoBranches: vi.fn<(path: string) => Promise<BranchInfo[]>>(async () => []),
  repoTags: vi.fn(async () => []),
  repoCreateTag: vi.fn(async () => {}),
  repoDeleteTag: vi.fn(async () => {}),
  repoPushTag: vi.fn(async () => ({ action: 'push-tag', summary: '' })),
  repoPushTags: vi.fn(async () => ({ action: 'push-tags', summary: '' })),
  repoDeleteRemoteTag: vi.fn(async () => ({ action: 'delete-remote-tag', summary: '' })),
  repoCommitDetail: vi.fn(async () => null),
  repoRemotes: vi.fn(async () => []),
  repoRemoteAdd: vi.fn(),
  repoRemoteUpdate: vi.fn(),
  repoRemoteRemove: vi.fn(async () => {}),
  repoRemoteProbe: vi.fn(async () => ({
    reachable: true,
    defaultBranch: 'main',
    branches: ['main'],
    latencyMs: 10,
    errorKind: null,
    errorMessage: null,
  })),
  repoCloneCheckPath: vi.fn(async () => ({
    targetPath: '',
    status: 'available',
    existingRepoId: null,
  })),
  defaultCloneDir: vi.fn(async () => '/tmp'),
  repoCloneStart: vi.fn(async () => ({ taskId: 't1', targetPath: '' })),
  repoCloneCancel: vi.fn(async () => true),
  onCloneProgress: vi.fn(async () => () => {}),
  openExternalUrl: vi.fn(async () => {}),
  readClipboardText: vi.fn(async () => null),
  parseRemoteInvokeError: (err: unknown) => ({ kind: null, message: String(err) }),
  repoStashList: vi.fn(async () => []),
  repoStashPush: vi.fn(async () => {}),
  repoStashApply: vi.fn(async (_p: string, reference: string) => ({
    reference,
    conflicts: false,
    dropped: false,
    summary: '',
  })),
  repoStashPop: vi.fn(async (_p: string, reference: string) => ({
    reference,
    conflicts: false,
    dropped: true,
    summary: '',
  })),
  repoStashDrop: vi.fn(async () => {}),
  repoStashClear: vi.fn(async () => {}),
  repoStashBranch: vi.fn(async () => {}),
  repoStashFiles: vi.fn(async () => []),
  repoStashDiffFile: vi.fn(async () => null),
  repoStashRestoreFile: vi.fn(async () => {}),
  repoWorktrees: vi.fn<(path: string) => Promise<WorktreeInfo[]>>(async () => []),
  repoLogPage: vi.fn<
    (path: string, skip?: number, limit?: number, currentOnly?: boolean) => Promise<CommitLogPage>
  >(),
  repoCommitFiles: vi.fn(async () => []),
  repoCheckout: vi.fn<(path: string, branch: string) => Promise<void>>(async () => {}),
  repoCheckoutRemoteBranch: vi.fn(async (_path: string, _remote: string, local?: string) => local ?? 'feat'),
  repoCreateBranch: vi.fn(async () => {}),
  repoCheckoutCommit: vi.fn(async (_path: string, hash: string) => hash.slice(0, 7)),
  repoWatchStart: vi.fn(async () => {}),
  repoWatchStop: vi.fn(async () => {}),
  onRepoChanged: vi.fn<(handler: (payload: RepoChangedEvent) => void) => Promise<() => void>>(
    async () => () => {},
  ),
  kvGet: vi.fn<() => Promise<{ value: string; isRaw: boolean } | null>>(async () => null),
  kvSet: vi.fn(async () => {}),
  setAppLocale: vi.fn(async () => {}),
  setTraySettingsAccelerator: vi.fn(async () => {}),
  onOpenSettings: vi.fn(async () => () => {}),
  onFlushDrafts: vi.fn(async () => () => {}),
  repoFileLinesRange: vi.fn(async () => ({
    lines: [],
    totalLines: 0,
    startLine: 1,
    endLine: 0,
  })),
  repoCompareSummary: vi.fn(async (_path: string, baseRef: string, headRef: string) => ({
    baseRef,
    headRef,
    mode: 'three-dot',
    baseShortHash: '0000000',
    headShortHash: '0000000',
    mergeBaseHash: null,
    mergeBaseShortHash: null,
    commits: [],
    commitsTruncated: false,
    files: [],
  })),
  repoCompareDiffFile: vi.fn(async (_path: string, _base: string, _head: string, filePath: string) => ({
    path: filePath,
    origPath: null,
    staged: false,
    isUntracked: false,
    isBinary: false,
    tooLarge: false,
    byteSize: 0,
    additions: 0,
    deletions: 0,
    fileHeader: '',
    hunks: [],
  })),
  formatInvokeError: (err: unknown) => String(err),
}))

vi.mock('@/lib/tauri', () => tauriMocks)

import App from '@/App'

interface MinimalDomHandle {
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
    localStorage: Reflect.get(globalThis, 'localStorage'),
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

    get parentElement(): MockElement | null {
      return this.parentNode instanceof MockElement ? this.parentNode : null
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

    contains(target: MockNode | null): boolean {
      let cur: MockNode | null = target
      while (cur) {
        if (cur === this) return true
        cur = cur.parentNode
      }
      return false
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

  class MockStyle {
    colorScheme = ''
    private props = new Map<string, string>()
    setProperty(key: string, val: string): void {
      this.props.set(key, val)
    }
    getPropertyValue(key: string): string {
      return this.props.get(key) ?? ''
    }
    removeProperty(key: string): void {
      this.props.delete(key)
    }
  }

  class MockClassList {
    private classes = new Set<string>()
    add(...tokens: string[]): void {
      for (const t of tokens) this.classes.add(t)
    }
    remove(...tokens: string[]): void {
      for (const t of tokens) this.classes.delete(t)
    }
    toggle(token: string, force?: boolean): boolean {
      const shouldHave = force ?? !this.classes.has(token)
      if (shouldHave) this.classes.add(token)
      else this.classes.delete(token)
      return shouldHave
    }
    contains(token: string): boolean {
      return this.classes.has(token)
    }
  }

  class MockElement extends MockNode {
    tagName: string
    namespaceURI: string
    style = new MockStyle()
    classList = new MockClassList()
    dataset: Record<string, string> = {}
    attributes = new Map<string, string>()
    scrollTop = 0
    scrollLeft = 0
    scrollHeight = 0
    clientHeight = 0
    clientWidth = 0
    offsetWidth = 0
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

    get children(): MockElement[] {
      return this.childNodes.filter((n): n is MockElement => n instanceof MockElement)
    }

    focus(): void {}
    blur(): void {}
    closest(): MockElement | null {
      return null
    }

    getBoundingClientRect() {
      return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 }
    }

    querySelectorAll(selector: string): MockElement[] {
      const matches: MockElement[] = []
      const attrMatch = selector.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/)
      const upper = selector.toUpperCase()
      const visit = (node: MockNode) => {
        for (const child of node.childNodes) {
          if (child instanceof MockElement) {
            if (attrMatch) {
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

  const storageMap = new Map<string, string>()
  const storage = {
    getItem: (key: string) => storageMap.get(key) ?? null,
    setItem: (key: string, val: string) => {
      storageMap.set(key, String(val))
    },
    removeItem: (key: string) => {
      storageMap.delete(key)
    },
    clear: () => {
      storageMap.clear()
    },
  }

  const doc = new MockDocument()
  const win: Record<string, unknown> = {
    document: doc,
    navigator: { language: 'zh-CN', languages: ['zh-CN'], platform: 'MacIntel', userAgent: 'Mac' },
    localStorage: storage,
    HTMLElement: MockElement,
    HTMLIFrameElement: MockIFrameElement,
    SVGElement: MockElement,
    Element: MockElement,
    Node: MockNode,
    innerWidth: 1440,
    innerHeight: 900,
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
  Object.defineProperty(globalThis, 'localStorage', {
    value: storage,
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
        defaultPrevented: false,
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

function makeHash(index: number): string {
  return index.toString(16).padStart(40, 'a')
}

function makeCommit(
  hash: string,
  subject: string,
  refs: CommitSummary['refs'] = [],
): CommitSummary {
  return {
    hash,
    shortHash: hash.slice(-7),
    parents: [],
    authorName: 'DeveloperDawn',
    authorEmail: 'dawn@monogit.dev',
    authoredAt: 1760000000,
    subject,
    body: '',
    refs,
  }
}

function makeRepo(): RepoRecord {
  return {
    id: 'repo-1',
    path: '/repos/MonoGit',
    name: 'MonoGit',
    headLabel: 'main',
    groupId: null,
    sortOrder: 0,
    pinnedAt: null,
    lastOpenedAt: 1000,
    createdAt: 1000,
  }
}

function makeStatus(branch: string, isDetached = false): RepoStatus {
  return {
    branch,
    isDetached,
    isInitialCommit: false,
    isMerging: false,
    mergeHead: null,
    mergeMessage: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
  }
}

function makeBranch(overrides: Partial<BranchInfo> = {}): BranchInfo {
  return {
    name: 'main',
    isCurrent: false,
    isRemote: false,
    remoteName: null,
    isMerged: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    commitHash: 'aaaa001',
    commitSubject: 'commit',
    worktreePath: null,
    worktreeAgent: null,
    ...overrides,
  }
}

function makeWorktree(overrides: Partial<WorktreeInfo> = {}): WorktreeInfo {
  return {
    path: '/repos/MonoGit',
    rawPath: '/repos/MonoGit',
    name: 'MonoGit',
    agent: 'main',
    head: 'aaaa001',
    shortHead: 'aaaa001',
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

function getReactButtonProps(btn: Element): {
  onClick?: (event?: { detail?: number; stopPropagation?: () => void }) => void
  onDoubleClick?: (event?: { preventDefault?: () => void }) => void
} {
  const key = Object.keys(btn).find((k) => k.startsWith('__reactProps$'))
  if (!key) throw new Error('React props not found on button')
  return Reflect.get(btn, key) as {
    onClick?: (event?: { detail?: number; stopPropagation?: () => void }) => void
    onDoubleClick?: (event?: { preventDefault?: () => void }) => void
  }
}

function getInspectorSubject(container: HTMLElement): string | null {
  const main = container.querySelector('main')
  const inspectorAside = main?.querySelector('aside')
  return inspectorAside?.querySelector('h2')?.textContent ?? null
}

function findButtonByText(root: Element, text: string): Element | null {
  const buttons = Array.from(root.querySelectorAll('button'))
  return buttons.find((btn) => (btn.textContent ?? '').includes(text)) ?? null
}

function findDialogByTitle(titleSubstring: string): Element | null {
  const dialogs = Array.from(document.body.querySelectorAll('[role="dialog"]'))
  return (
    dialogs.find((dlg) => {
      const title = dlg.querySelector('h2')?.textContent ?? ''
      return title.includes(titleSubstring)
    }) ?? null
  )
}

function clickButton(btn: Element, detail = 1): void {
  getReactButtonProps(btn).onClick?.({
    detail,
    stopPropagation: () => {},
  })
}

function doubleClickButton(btn: Element): void {
  getReactButtonProps(btn).onDoubleClick?.({
    preventDefault: () => {},
  })
}

function findSidebarBranchButton(container: HTMLElement, branchName: string): HTMLElement {
  const aside = container.querySelector('aside')
  if (!aside) {
    throw new Error('Desktop <aside> sidebar not found')
  }
  const buttons = Array.from(aside.querySelectorAll('button'))
  const match = buttons.find((btn) => {
    const spans = Array.from(btn.querySelectorAll('span'))
    return (
      btn.getAttribute('aria-haspopup') === 'menu' &&
      !spans.some((s) => (s.textContent ?? '').trim() === 'MonoGit') &&
      spans.some((s) => (s.textContent ?? '').trim() === branchName)
    )
  })
  if (!match) {
    throw new Error(`Sidebar branch button "${branchName}" not found`)
  }
  return match
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 12; i += 1) {
    await Promise.resolve()
  }
}

describe('Branch switch -> commit timeline selection & scroll integration', () => {
  let dom: MinimalDomHandle
  let container: HTMLDivElement
  let root: Root | null = null

  beforeEach(() => {
    vi.clearAllMocks()
    lastVirtualizerCount = 0
    tauriMocks.isTauriRuntime.mockReturnValue(false)
    tauriMocks.kvGet.mockResolvedValue(null)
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

  it('single-clicks branch to inspect history read-only across pages, and double-clicks to confirm before git switch', async () => {
    let activeBranch = 'main'
    const mainHash = makeHash(2)
    const deepBranchHash = makeHash(205)

    const buildPages = (): CommitSummary[][] => {
      const page0 = Array.from({ length: 100 }, (_, i) => {
        if (i === 2) {
          return makeCommit(mainHash, 'chore: main head', [
            { name: 'main', kind: activeBranch === 'main' ? 'head' : 'local' },
          ])
        }
        return makeCommit(makeHash(1000 + i), `commit p0-${i}`)
      })
      const page1 = Array.from({ length: 100 }, (_, i) =>
        makeCommit(makeHash(2000 + i), `commit p1-${i}`),
      )
      const page2 = Array.from({ length: 50 }, (_, i) => {
        if (i === 5) {
          return makeCommit(deepBranchHash, 'feat: deep branch head', [
            { name: 'feat/deep', kind: activeBranch === 'feat/deep' ? 'head' : 'local' },
          ])
        }
        return makeCommit(makeHash(3000 + i), `commit p2-${i}`)
      })
      return [page0, page1, page2]
    }

    tauriMocks.repoList.mockResolvedValue([makeRepo()])
    tauriMocks.repoStatus.mockImplementation(async () => makeStatus(activeBranch))
    tauriMocks.repoBranches.mockImplementation(async () => [
      makeBranch({
        name: 'main',
        isCurrent: activeBranch === 'main',
        commitHash: mainHash.slice(-7),
        commitSubject: 'chore: main head',
      }),
      makeBranch({
        name: 'feat/deep',
        isCurrent: activeBranch === 'feat/deep',
        commitHash: deepBranchHash.slice(-7),
        commitSubject: 'feat: deep branch head',
      }),
    ])
    tauriMocks.repoWorktrees.mockResolvedValue([
      makeWorktree({
        head: mainHash,
        shortHead: mainHash.slice(-7),
        branch: activeBranch,
      }),
    ])
    tauriMocks.repoCheckout.mockImplementation(async (_path, branch) => {
      activeBranch = branch
    })
    tauriMocks.repoLogPage.mockImplementation(async (_path, skip = 0) => {
      const pages = buildPages()
      const pageIdx = Math.floor(skip / 100)
      const commits = pages[pageIdx] ?? []
      const hasMore = pageIdx < pages.length - 1
      return {
        commits,
        hasMore,
        nextSkip: skip + commits.length,
      }
    })

    await act(async () => {
      root!.render(createElement(App))
      await flushAsync()
    })

    // Start on Changes view, then switch to History (⌘2) -> index 3 (1 day-header + commit index 2)
    await act(async () => {
      dom.dispatchWindowKeyDown({ key: '2', metaKey: true })
      await flushAsync()
    })

    expect(container.querySelector('[data-selected-commit]')?.getAttribute('data-selected-commit')).toBe(
      mainHash,
    )
    expect(getInspectorSubject(container)).toBe('chore: main head')
    expect(scrollToIndexMock).toHaveBeenCalledWith(3, { align: 'center' })

    // Switch back to Changes view and enable `currentOnly` simulation by going to History -> Scope Current -> back to Changes
    await act(async () => {
      const currentScopeBtn = findButtonByText(container, '当前分支')
      expect(currentScopeBtn).not.toBeNull()
      clickButton(currentScopeBtn!)
      await flushAsync()
    })
    await act(async () => {
      dom.dispatchWindowKeyDown({ key: '1', metaKey: true })
      await flushAsync()
    })

    scrollToIndexMock.mockClear()
    tauriMocks.repoLogPage.mockClear()
    tauriMocks.repoCheckout.mockClear()

    // 1) Single-click `feat/deep` in left Sidebar -> switches to History, restores All scope, paginates 3 pages (virtual index 206), and does NOT call repoCheckout
    const deepBtn = findSidebarBranchButton(container, 'feat/deep')
    await act(async () => {
      clickButton(deepBtn)
      await flushAsync()
    })

    expect(tauriMocks.repoCheckout).not.toHaveBeenCalled()
    expect(tauriMocks.repoLogPage).toHaveBeenCalledTimes(3)
    expect(tauriMocks.repoLogPage).toHaveBeenNthCalledWith(1, '/repos/MonoGit', 0, 100, false)
    expect(tauriMocks.repoLogPage).toHaveBeenNthCalledWith(2, '/repos/MonoGit', 100, 100, false)
    expect(tauriMocks.repoLogPage).toHaveBeenNthCalledWith(3, '/repos/MonoGit', 200, 100, false)
    expect(getInspectorSubject(container)).toBe('feat: deep branch head')
    expect(scrollToIndexMock).toHaveBeenCalledWith(206, { align: 'center' })

    // 2) Double-click `feat/deep` -> opens SwitchBranchDialog confirmation; cancelling leaves repoCheckout uncalled
    await act(async () => {
      doubleClickButton(findSidebarBranchButton(container, 'feat/deep'))
      await flushAsync()
    })

    const dialogAfterDblClick = findDialogByTitle('feat/deep')
    expect(dialogAfterDblClick).not.toBeNull()
    expect(tauriMocks.repoCheckout).not.toHaveBeenCalled()

    const cancelBtn = findButtonByText(dialogAfterDblClick!, '取消')
    expect(cancelBtn).not.toBeNull()
    await act(async () => {
      clickButton(cancelBtn!)
      await flushAsync()
    })
    expect(tauriMocks.repoCheckout).not.toHaveBeenCalled()

    // 3) Double-click `feat/deep` again and confirm -> runs repoCheckout and scrolls to virtual index 206
    scrollToIndexMock.mockClear()
    tauriMocks.repoLogPage.mockClear()

    await act(async () => {
      doubleClickButton(findSidebarBranchButton(container, 'feat/deep'))
      await flushAsync()
    })

    const confirmDialog = findDialogByTitle('feat/deep')
    expect(confirmDialog).not.toBeNull()
    const confirmBtn = findButtonByText(confirmDialog!, '确认切换')
    expect(confirmBtn).not.toBeNull()

    await act(async () => {
      clickButton(confirmBtn!)
      await flushAsync()
    })

    expect(tauriMocks.repoCheckout).toHaveBeenCalledWith('/repos/MonoGit', 'feat/deep')
    expect(tauriMocks.repoLogPage).toHaveBeenCalledTimes(3)
    expect(container.querySelector('[data-selected-commit]')?.getAttribute('data-selected-commit')).toBe(
      deepBranchHash,
    )
    expect(getInspectorSubject(container)).toBe('feat: deep branch head')
    expect(scrollToIndexMock).toHaveBeenCalledWith(206, { align: 'center' })

    // Re-clicking ALREADY-current `feat/deep` in left Sidebar re-scrolls to virtual index 206 without checkout
    act(() => {
      dom.flushRaf()
    })
    scrollToIndexMock.mockClear()
    tauriMocks.repoCheckout.mockClear()
    tauriMocks.repoLogPage.mockClear()

    const activeDeepBtn = findSidebarBranchButton(container, 'feat/deep')
    await act(async () => {
      clickButton(activeDeepBtn)
      await flushAsync()
    })

    expect(tauriMocks.repoCheckout).not.toHaveBeenCalled()
    expect(tauriMocks.repoLogPage).not.toHaveBeenCalled()
    expect(scrollToIndexMock).toHaveBeenCalledWith(206, { align: 'center' })
  })

  it('single-clicks WT branch read-only and double-clicks WT branch to confirm before switching worktree context', async () => {
    const mainHash = makeHash(1)
    const wtHash = makeHash(4)

    tauriMocks.repoList.mockResolvedValue([makeRepo()])
    tauriMocks.repoStatus.mockImplementation(async (path) =>
      makeStatus(path === '/repos/MonoGit-wt' ? 'agent/wt' : 'main'),
    )
    tauriMocks.repoBranches.mockImplementation(async (path) => [
      makeBranch({
        name: 'main',
        isCurrent: path === '/repos/MonoGit',
        commitHash: mainHash.slice(-7),
        worktreePath: '/repos/MonoGit',
      }),
      makeBranch({
        name: 'agent/wt',
        isCurrent: path === '/repos/MonoGit-wt',
        commitHash: wtHash.slice(-7),
        worktreePath: '/repos/MonoGit-wt',
      }),
    ])
    tauriMocks.repoWorktrees.mockResolvedValue([
      makeWorktree({
        head: mainHash,
        shortHead: mainHash.slice(-7),
        branch: 'main',
      }),
      makeWorktree({
        path: '/repos/MonoGit-wt',
        rawPath: '/repos/MonoGit-wt',
        name: 'MonoGit-wt',
        agent: 'codex',
        head: wtHash,
        shortHead: wtHash.slice(-7),
        branch: 'agent/wt',
        isMain: false,
      }),
    ])
    tauriMocks.repoLogPage.mockImplementation(async (path) => ({
      commits: [
        makeCommit(makeHash(10), 'feat: ahead'),
        makeCommit(mainHash, 'chore: main', [
          { name: 'main', kind: path === '/repos/MonoGit' ? 'head' : 'local' },
        ]),
        makeCommit(makeHash(11), 'docs: note'),
        makeCommit(makeHash(12), 'refactor: clean'),
        makeCommit(wtHash, 'feat: wt head', [
          { name: 'agent/wt', kind: path === '/repos/MonoGit-wt' ? 'head' : 'local' },
        ]),
      ],
      hasMore: false,
      nextSkip: 5,
    }))

    await act(async () => {
      root!.render(createElement(App))
      await flushAsync()
    })

    await act(async () => {
      dom.dispatchWindowKeyDown({ key: '2', metaKey: true })
      await flushAsync()
    })
    act(() => {
      dom.flushRaf()
    })
    scrollToIndexMock.mockClear()

    // Single-click WT branch -> inspects commit read-only without switching active worktree
    const wtBranchBtn = findSidebarBranchButton(container, 'agent/wt')
    await act(async () => {
      clickButton(wtBranchBtn)
      await flushAsync()
    })

    expect(tauriMocks.repoCheckout).not.toHaveBeenCalled()
    expect(tauriMocks.repoStatus).toHaveBeenCalledTimes(1)
    expect(tauriMocks.repoStatus).toHaveBeenCalledWith('/repos/MonoGit')
    expect(getInspectorSubject(container)).toBe('feat: wt head')
    expect(scrollToIndexMock).toHaveBeenCalledWith(5, { align: 'center' })

    // Double-click WT branch -> opens SwitchBranchDialog (worktree variant), confirms -> switches activeWorktreePath
    await act(async () => {
      doubleClickButton(findSidebarBranchButton(container, 'agent/wt'))
      await flushAsync()
    })

    const wtDialog = findDialogByTitle('agent/wt')
    expect(wtDialog).not.toBeNull()
    const confirmWtBtn = findButtonByText(wtDialog!, '切换工作树')
    expect(confirmWtBtn).not.toBeNull()

    await act(async () => {
      clickButton(confirmWtBtn!)
      await flushAsync()
    })

    expect(tauriMocks.repoCheckout).not.toHaveBeenCalled()
    expect(tauriMocks.repoStatus).toHaveBeenLastCalledWith('/repos/MonoGit-wt')
    expect(getInspectorSubject(container)).toBe('feat: wt head')
  })

  it('requires confirmation dialog when switching branch from TopBar BranchPopover', async () => {
    let activeBranch = 'main'
    const mainHash = makeHash(1)
    const featHash = makeHash(2)

    tauriMocks.repoList.mockResolvedValue([makeRepo()])
    tauriMocks.repoStatus.mockImplementation(async () => makeStatus(activeBranch))
    tauriMocks.repoBranches.mockImplementation(async () => [
      makeBranch({
        name: 'main',
        isCurrent: activeBranch === 'main',
        commitHash: mainHash.slice(-7),
      }),
      makeBranch({
        name: 'feat/popover',
        isCurrent: activeBranch === 'feat/popover',
        commitHash: featHash.slice(-7),
        commitSubject: 'feat: popover commit',
      }),
    ])
    tauriMocks.repoWorktrees.mockResolvedValue([])
    tauriMocks.repoCheckout.mockImplementation(async (_path, branch) => {
      activeBranch = branch
    })
    tauriMocks.repoLogPage.mockImplementation(async () => ({
      commits: [
        makeCommit(mainHash, 'chore: main', [
          { name: 'main', kind: activeBranch === 'main' ? 'head' : 'local' },
        ]),
        makeCommit(featHash, 'feat: popover commit', [
          { name: 'feat/popover', kind: activeBranch === 'feat/popover' ? 'head' : 'local' },
        ]),
      ],
      hasMore: false,
      nextSkip: 2,
    }))

    await act(async () => {
      root!.render(createElement(App))
      await flushAsync()
    })

    const popoverTrigger = container.querySelector('[aria-label="切换或创建分支"]')
    expect(popoverTrigger).not.toBeNull()

    await act(async () => {
      clickButton(popoverTrigger!)
      await flushAsync()
    })

    const popoverDialog = Array.from(document.body.querySelectorAll('[role="dialog"]')).find(
      (dlg) => dlg.getAttribute('aria-label') === '切换或创建分支',
    )
    expect(popoverDialog).toBeDefined()
    const targetOption = findButtonByText(popoverDialog!, 'feat/popover')
    expect(targetOption).not.toBeNull()

    await act(async () => {
      clickButton(targetOption!)
      await flushAsync()
    })

    expect(tauriMocks.repoCheckout).not.toHaveBeenCalled()
    const confirmDialog = findDialogByTitle('feat/popover')
    expect(confirmDialog).not.toBeNull()

    const confirmBtn = findButtonByText(confirmDialog!, '确认切换')
    expect(confirmBtn).not.toBeNull()

    await act(async () => {
      clickButton(confirmBtn!)
      await flushAsync()
    })

    expect(tauriMocks.repoCheckout).toHaveBeenCalledWith('/repos/MonoGit', 'feat/popover')
  })

  it('keeps user on Overview when adding a repository from Overview, while opening a tab when added via ⌘O inside a workspace', async () => {
    const existingRepo = makeRepo()
    const addedFromOverview: RepoRecord = {
      ...makeRepo(),
      id: 'repo-2',
      path: '/repos/OverviewAdded',
      name: 'OverviewAdded',
      headLabel: 'main',
    }
    const addedFromWorkspace: RepoRecord = {
      ...makeRepo(),
      id: 'repo-3',
      path: '/repos/WorkspaceAdded',
      name: 'WorkspaceAdded',
      headLabel: 'main',
    }

    tauriMocks.isTauriRuntime.mockReturnValue(true)
    tauriMocks.kvGet.mockResolvedValue({
      value: JSON.stringify({ openIds: ['repo-1'], activeId: null }),
      isRaw: true,
    })
    tauriMocks.repoList.mockResolvedValue([existingRepo])
    tauriMocks.repoStatus.mockResolvedValue(makeStatus('main'))
    tauriMocks.repoBranches.mockResolvedValue([makeBranch({ name: 'main', isCurrent: true })])
    tauriMocks.repoWorktrees.mockResolvedValue([])
    tauriMocks.repoLogPage.mockResolvedValue({ commits: [], hasMore: false, nextSkip: 0 })

    await act(async () => {
      root!.render(createElement(App))
      await flushAsync()
    })

    // Add repo from Overview -> stays on Overview, renders new card, does NOT open tab
    tauriMocks.openDirectoryDialog.mockResolvedValueOnce('/repos/OverviewAdded')
    tauriMocks.repoAdd.mockResolvedValueOnce(addedFromOverview)
    tauriMocks.repoStatusSummary.mockClear()

    const addInOverviewBtn = findButtonByText(container, '添加仓库')
    expect(addInOverviewBtn).not.toBeNull()

    await act(async () => {
      clickButton(addInOverviewBtn!)
      await flushAsync()
    })

    const addLocalMenuItem = findButtonByText(document.body, '添加本地仓库…')
    expect(addLocalMenuItem).not.toBeNull()

    await act(async () => {
      clickButton(addLocalMenuItem!)
      await flushAsync()
    })

    expect(tauriMocks.repoAdd).toHaveBeenCalledWith('/repos/OverviewAdded', null)
    const overviewBtn = findButtonByText(container, '总览')
    expect(overviewBtn?.getAttribute('aria-selected')).toBe('true')
    expect(findButtonByText(container, 'OverviewAdded')).not.toBeNull()
    expect(tauriMocks.repoStatusSummary).toHaveBeenCalledWith([
      '/repos/OverviewAdded',
      '/repos/MonoGit',
    ])

    // Open `MonoGit` tab -> now inside workspace; ⌘O adds `WorkspaceAdded` and DOES open its tab
    const existingCard = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.getAttribute('data-dnd-repo-id') === 'repo-1',
    )
    expect(existingCard).toBeDefined()
    await act(async () => {
      clickButton(existingCard!)
      await flushAsync()
    })

    tauriMocks.openDirectoryDialog.mockResolvedValueOnce('/repos/WorkspaceAdded')
    tauriMocks.repoAdd.mockResolvedValueOnce(addedFromWorkspace)

    await act(async () => {
      dom.dispatchWindowKeyDown({ key: 'o', metaKey: true })
      await flushAsync()
    })

    expect(tauriMocks.repoAdd).toHaveBeenCalledWith('/repos/WorkspaceAdded', null)
    const workspaceAddedTab = Array.from(container.querySelectorAll('button')).find(
      (btn) =>
        btn.getAttribute('role') === 'tab' &&
        btn.getAttribute('aria-selected') === 'true' &&
        (btn.textContent ?? '').includes('WorkspaceAdded'),
    )
    expect(workspaceAddedTab).toBeDefined()
  })

  it('caps auto-pagination at MAX_BRANCH_LOCATE_PAGES and never hijacks scroll on silent watcher refreshes', async () => {
    let repoChangedListener: ((payload: RepoChangedEvent) => void) | null = null
    tauriMocks.isTauriRuntime.mockReturnValue(true)
    tauriMocks.onRepoChanged.mockImplementation(async (cb) => {
      repoChangedListener = cb
      return () => {
        repoChangedListener = null
      }
    })

    const headHash = makeHash(3)
    tauriMocks.repoList.mockResolvedValue([makeRepo()])
    tauriMocks.repoStatus.mockResolvedValue(makeStatus('main'))
    tauriMocks.repoBranches.mockResolvedValue([
      makeBranch({ name: 'main', isCurrent: true, commitHash: headHash.slice(-7) }),
      makeBranch({ name: 'feat/beyond-cap', isCurrent: false, commitHash: 'fffffff' }),
    ])
    tauriMocks.repoWorktrees.mockResolvedValue([])
    tauriMocks.repoLogPage.mockImplementation(async (_path, skip = 0) => ({
      commits: Array.from({ length: 100 }, (_, i) =>
        skip === 0 && i === 3
          ? makeCommit(headHash, 'chore: main', [{ name: 'main', kind: 'head' }])
          : makeCommit(makeHash(5000 + skip + i), `commit ${skip + i}`),
      ),
      hasMore: true,
      nextSkip: skip + 100,
    }))

    await act(async () => {
      root!.render(createElement(App))
      await flushAsync()
    })

    await act(async () => {
      dom.dispatchWindowKeyDown({ key: '2', metaKey: true })
      await flushAsync()
    })
    act(() => {
      dom.flushRaf()
    })
    scrollToIndexMock.mockClear()
    tauriMocks.repoLogPage.mockClear()

    // 1) Silent watcher refresh on active repo must NOT call scrollToIndex
    expect(repoChangedListener).not.toBeNull()
    await act(async () => {
      repoChangedListener!({ path: '/repos/MonoGit', kind: 'modify' })
      await flushAsync()
    })
    act(() => {
      dom.flushRaf()
    })
    expect(tauriMocks.repoLogPage).toHaveBeenCalledTimes(1)
    expect(scrollToIndexMock).not.toHaveBeenCalled()

    // 2) Focusing a branch beyond 1000 commits stops strictly at MAX_BRANCH_LOCATE_PAGES (10 pages)
    tauriMocks.repoLogPage.mockClear()
    const beyondCapBtn = findSidebarBranchButton(container, 'feat/beyond-cap')
    await act(async () => {
      clickButton(beyondCapBtn)
      await flushAsync()
    })

    expect(tauriMocks.repoLogPage).toHaveBeenCalledTimes(MAX_BRANCH_LOCATE_PAGES)
    // Falls back gracefully to HEAD (commit index 3 -> virtual index 4 with day-header) and scrolls there
    expect(scrollToIndexMock).toHaveBeenCalledWith(4, { align: 'center' })
  })

  it('preserves multi-page history depth and selected branch commit without yanking scroll on post-checkout onRepoChanged event', async () => {
    let activeBranch = 'main'
    let repoChangedListener: ((payload: RepoChangedEvent) => void) | null = null
    const mainHash = makeHash(2)
    const deepBranchHash = makeHash(205)

    tauriMocks.isTauriRuntime.mockReturnValue(true)
    tauriMocks.onRepoChanged.mockImplementation(async (cb) => {
      repoChangedListener = cb
      return () => {
        repoChangedListener = null
      }
    })

    const buildPages = (): CommitSummary[][] => {
      const page0 = Array.from({ length: 100 }, (_, i) =>
        i === 2
          ? makeCommit(mainHash, 'chore: main head', [
              { name: 'main', kind: activeBranch === 'main' ? 'head' : 'local' },
            ])
          : makeCommit(makeHash(1000 + i), `commit p0-${i}`),
      )
      const page1 = Array.from({ length: 100 }, (_, i) =>
        makeCommit(makeHash(2000 + i), `commit p1-${i}`),
      )
      const page2 = Array.from({ length: 50 }, (_, i) =>
        i === 5
          ? makeCommit(deepBranchHash, 'feat: deep branch head', [
              { name: 'feat/deep', kind: activeBranch === 'feat/deep' ? 'head' : 'local' },
            ])
          : makeCommit(makeHash(3000 + i), `commit p2-${i}`),
      )
      return [page0, page1, page2]
    }

    tauriMocks.repoList.mockResolvedValue([makeRepo()])
    tauriMocks.repoStatus.mockImplementation(async () => makeStatus(activeBranch))
    tauriMocks.repoBranches.mockImplementation(async () => [
      makeBranch({
        name: 'main',
        isCurrent: activeBranch === 'main',
        commitHash: mainHash.slice(-7),
      }),
      makeBranch({
        name: 'feat/deep',
        isCurrent: activeBranch === 'feat/deep',
        commitHash: deepBranchHash.slice(-7),
      }),
    ])
    tauriMocks.repoWorktrees.mockResolvedValue([])
    tauriMocks.repoCheckout.mockImplementation(async (_path, branch) => {
      activeBranch = branch
    })
    tauriMocks.repoLogPage.mockImplementation(async (_path, skip = 0) => {
      const pages = buildPages()
      const pageIdx = Math.floor(skip / 100)
      const commits = pages[pageIdx] ?? []
      const hasMore = pageIdx < pages.length - 1
      return {
        commits,
        hasMore,
        nextSkip: skip + commits.length,
      }
    })

    await act(async () => {
      root!.render(createElement(App))
      await flushAsync()
    })

    await act(async () => {
      dom.dispatchWindowKeyDown({ key: '2', metaKey: true })
      await flushAsync()
    })

    // Double-click `feat/deep` and confirm switch -> loads 3 pages (index 205, 250 commits + 1 day-header = 251 items)
    await act(async () => {
      doubleClickButton(findSidebarBranchButton(container, 'feat/deep'))
      await flushAsync()
    })
    const confirmDialog = findDialogByTitle('feat/deep')
    expect(confirmDialog).not.toBeNull()
    await act(async () => {
      clickButton(findButtonByText(confirmDialog!, '确认切换')!)
      await flushAsync()
    })
    act(() => {
      dom.flushRaf()
    })

    expect(container.querySelector('[data-selected-commit]')?.getAttribute('data-selected-commit')).toBe(
      deepBranchHash,
    )
    expect(getInspectorSubject(container)).toBe('feat: deep branch head')
    expect(lastVirtualizerCount).toBe(251)

    scrollToIndexMock.mockClear()
    tauriMocks.repoLogPage.mockClear()
    tauriMocks.repoCommitFiles.mockClear()

    // Simulate Tauri RepoWatcher debounced `monogit://repo-changed` 400ms after checkout
    expect(repoChangedListener).not.toBeNull()
    await act(async () => {
      repoChangedListener!({ path: '/repos/MonoGit', kind: 'modify' })
      await flushAsync()
    })
    act(() => {
      dom.flushRaf()
    })

    // Preserves all 3 pages (250 commits + 1 day-header = 251), keeps `feat/deep` selected, and does NOT hijack scroll
    expect(tauriMocks.repoLogPage).toHaveBeenCalledTimes(3)
    expect(tauriMocks.repoLogPage).toHaveBeenNthCalledWith(1, '/repos/MonoGit', 0, 100, false)
    expect(tauriMocks.repoLogPage).toHaveBeenNthCalledWith(2, '/repos/MonoGit', 100, 100, false)
    expect(tauriMocks.repoLogPage).toHaveBeenNthCalledWith(3, '/repos/MonoGit', 200, 100, false)
    expect(lastVirtualizerCount).toBe(251)
    expect(container.querySelector('[data-selected-commit]')?.getAttribute('data-selected-commit')).toBe(
      deepBranchHash,
    )
    expect(getInspectorSubject(container)).toBe('feat: deep branch head')
    expect(tauriMocks.repoCommitFiles).not.toHaveBeenCalled()
    expect(scrollToIndexMock).not.toHaveBeenCalled()
  })
})
