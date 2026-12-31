import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ToastProvider } from '@/components/ui'
import type {
  CacheCleanResult,
  CacheCleanTarget,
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
const cacheCleanItemsMock = vi.fn<
  (targets: CacheCleanTarget[], jobId?: string) => Promise<CacheCleanResult>
>()
const repoWorktreePruneMock = vi.fn<(path: string) => Promise<void>>()

vi.mock('@/lib/cache-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/cache-api')>()
  return {
    ...actual,
    cacheScanRepo: (repoPath: string, forceRefresh?: boolean) =>
      cacheScanRepoMock(repoPath, forceRefresh),
    cacheScanOverview: (repoPaths: string[], forceRefresh?: boolean) =>
      cacheScanOverviewMock(repoPaths, forceRefresh),
    cacheCleanItems: (targets: CacheCleanTarget[], jobId?: string) =>
      cacheCleanItemsMock(targets, jobId),
  }
})

vi.mock('@/lib/tauri', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/tauri')>()
  return {
    ...actual,
    repoWorktreePrune: (path: string) => repoWorktreePruneMock(path),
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
    cacheCleanItemsMock.mockReset()
    repoWorktreePruneMock.mockReset()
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
      prunableWorktrees: [],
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
      orphanRunnerCaches: [],
      prunableWorktrees: [],
      totalBuildReclaimableBytes: 0,
      totalExternalReclaimableBytes: 0,
      totalDependencyReclaimableBytes: 0,
      totalOrphanBytes: 0,
      totalGitDirBytes: 0,
      scannedAt: scannedAtMs,
      elapsedMs: 42,
      cancelled: false,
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
    expect(container.textContent).toContain('所有项目都很干净')
  })

  it('hides non-cleanable and dependency-only repos and removes global cache UI', async () => {
    const repoClean: RepoRecord = { ...SAMPLE_REPO, id: 'repo-clean', name: 'CleanRepo', path: '/Users/dev/CleanRepo' }
    const repoDepsOnly: RepoRecord = { ...SAMPLE_REPO, id: 'repo-deps', name: 'DepsOnlyRepo', path: '/Users/dev/DepsOnlyRepo' }
    const repoBuild: RepoRecord = { ...SAMPLE_REPO, id: 'repo-build', name: 'BuildRepo', path: '/Users/dev/BuildRepo' }

    cacheScanOverviewMock.mockResolvedValue({
      repos: [
        {
          repoPath: repoClean.path,
          repoName: repoClean.name,
          lastCommitAt: 1_760_000_000,
          totalDiskBytes: 500_000,
          gitDirBytes: 100_000,
          sourceBytes: 400_000,
          buildReclaimableBytes: 0,
          externalReclaimableBytes: 0,
          dependencyReclaimableBytes: 0,
          totalReclaimableBytes: 0,
          totalLogicalBytes: 0,
          worktreeCount: 1,
          hasActiveRun: false,
          items: [],
          prunableWorktrees: [],
          scannedAt: Date.now(),
          elapsedMs: 5,
          error: null,
        },
        {
          repoPath: repoDepsOnly.path,
          repoName: repoDepsOnly.name,
          lastCommitAt: 1_750_000_000,
          totalDiskBytes: 3_000_000,
          gitDirBytes: 100_000,
          sourceBytes: 400_000,
          buildReclaimableBytes: 0,
          externalReclaimableBytes: 0,
          dependencyReclaimableBytes: 2_500_000,
          totalReclaimableBytes: 2_500_000,
          totalLogicalBytes: 2_500_000,
          worktreeCount: 1,
          hasActiveRun: false,
          items: [
            {
              id: 'nm',
              repoPath: repoDepsOnly.path,
              worktreePath: repoDepsOnly.path,
              worktreeLabel: 'main',
              isLinkedWorktree: false,
              absPath: `${repoDepsOnly.path}/node_modules`,
              displayPath: 'node_modules',
              ruleId: 'node-modules',
              ecosystem: 'node',
              tier: 'dependency',
              logicalBytes: 2_500_000,
              diskBytes: 2_500_000,
              reclaimableBytes: 2_500_000,
              sharedHardlinkBytes: 0,
              hasSharedHardlinks: false,
              unignoredWarning: false,
              rebuildHint: 'npm install',
              fileCount: 300,
            },
          ],
          prunableWorktrees: [],
          scannedAt: Date.now(),
          elapsedMs: 8,
          error: null,
        },
        {
          repoPath: repoBuild.path,
          repoName: repoBuild.name,
          lastCommitAt: 1_750_000_000,
          totalDiskBytes: 2_000_000,
          gitDirBytes: 100_000,
          sourceBytes: 400_000,
          buildReclaimableBytes: 1_048_576,
          externalReclaimableBytes: 0,
          dependencyReclaimableBytes: 500_000,
          totalReclaimableBytes: 1_548_576,
          totalLogicalBytes: 1_548_576,
          worktreeCount: 1,
          hasActiveRun: false,
          items: [
            {
              id: 'target',
              repoPath: repoBuild.path,
              worktreePath: repoBuild.path,
              worktreeLabel: 'main',
              isLinkedWorktree: false,
              absPath: `${repoBuild.path}/target`,
              displayPath: 'target',
              ruleId: 'rust-target',
              ecosystem: 'rust',
              tier: 'build-artifact',
              logicalBytes: 1_048_576,
              diskBytes: 1_048_576,
              reclaimableBytes: 1_048_576,
              sharedHardlinkBytes: 0,
              hasSharedHardlinks: false,
              unignoredWarning: false,
              rebuildHint: 'cargo build',
              fileCount: 50,
            },
          ],
          prunableWorktrees: [],
          scannedAt: Date.now(),
          elapsedMs: 10,
          error: null,
        },
      ],
      orphanDerivedData: [],
      orphanRunnerCaches: [],
      prunableWorktrees: [],
      totalBuildReclaimableBytes: 1_048_576,
      totalExternalReclaimableBytes: 0,
      totalDependencyReclaimableBytes: 3_000_000,
      totalOrphanBytes: 0,
      totalGitDirBytes: 300_000,
      scannedAt: Date.now(),
      elapsedMs: 25,
      cancelled: false,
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
            <OverviewStorageView repos={[repoClean, repoDepsOnly, repoBuild]} />
          </ToastProvider>
        </I18nProvider>,
      )
      await flushMicrotasks()
    })

    const text = container.textContent ?? ''
    expect(text).toContain('BuildRepo')
    expect(text).not.toContain('CleanRepo')
    expect(text).not.toContain('DepsOnlyRepo')
    expect(text).toContain('已扫描 3 个仓库 · 1 个可清理')
    expect(text).not.toContain('全局工具链共享缓存')
    expect(text).not.toContain('L1')
    expect(text).not.toContain('L2')
    expect(text).not.toContain('L3')
    expect(text).not.toContain('深度清理')
  })

  it('renders unified stale worktrees & orphan caches panel without empty project list and executes cleanup', async () => {
    const staleRepo: RepoRecord = { ...SAMPLE_REPO, id: 'repo-stale', name: 'StaleRepo', path: '/Users/dev/StaleRepo' }
    const orphanDdPath = '/Users/dev/Library/Developer/Xcode/DerivedData/GoneApp-abc'
    const orphanRunnerPath = '/Users/dev/Library/Application Support/MonoGit/run-cache/cargo/gone-123'

    const overviewPayload: OverviewCacheScanResult = {
      repos: [
        {
          repoPath: staleRepo.path,
          repoName: staleRepo.name,
          lastCommitAt: 1_760_000_000,
          totalDiskBytes: 200_000,
          gitDirBytes: 50_000,
          sourceBytes: 150_000,
          buildReclaimableBytes: 0,
          externalReclaimableBytes: 0,
          dependencyReclaimableBytes: 0,
          totalReclaimableBytes: 0,
          totalLogicalBytes: 0,
          worktreeCount: 1,
          hasActiveRun: false,
          items: [],
          prunableWorktrees: [
            {
              id: 'prunable-wt::/Users/dev/StaleRepo::/Users/dev/.codex/worktrees/dead123/StaleRepo',
              repoPath: staleRepo.path,
              repoName: staleRepo.name,
              worktreePath: '/Users/dev/.codex/worktrees/dead123/StaleRepo',
              worktreeLabel: 'dead123',
              branch: 'feat/dead',
              agent: 'codex',
              pruneReason: 'gitdir file points to non-existent location',
            },
          ],
          scannedAt: Date.now(),
          elapsedMs: 10,
          error: null,
        },
      ],
      orphanDerivedData: [
        {
          id: `orphan-derived-data::${orphanDdPath}`,
          absPath: orphanDdPath,
          dirName: 'GoneApp-abc',
          workspacePath: '/Users/dev/GoneApp/GoneApp.xcodeproj',
          diskBytes: 1_048_576,
          reclaimableBytes: 1_048_576,
          fileCount: 40,
          lastModifiedAt: 1_750_000_000,
        },
      ],
      orphanRunnerCaches: [
        {
          id: `orphan-runner-cache::${orphanRunnerPath}`,
          absPath: orphanRunnerPath,
          dirName: 'gone-123',
          category: 'cargo',
          diskBytes: 524_288,
          reclaimableBytes: 524_288,
          fileCount: 15,
          lastModifiedAt: 1_750_000_000,
        },
      ],
      prunableWorktrees: [
        {
          id: 'prunable-wt::/Users/dev/StaleRepo::/Users/dev/.codex/worktrees/dead123/StaleRepo',
          repoPath: staleRepo.path,
          repoName: staleRepo.name,
          worktreePath: '/Users/dev/.codex/worktrees/dead123/StaleRepo',
          worktreeLabel: 'dead123',
          branch: 'feat/dead',
          agent: 'codex',
          pruneReason: 'gitdir file points to non-existent location',
        },
      ],
      totalBuildReclaimableBytes: 0,
      totalExternalReclaimableBytes: 0,
      totalDependencyReclaimableBytes: 0,
      totalOrphanBytes: 1_572_864,
      totalGitDirBytes: 50_000,
      scannedAt: Date.now(),
      elapsedMs: 14,
      cancelled: false,
    }

    cacheScanOverviewMock.mockResolvedValue(overviewPayload)
    repoWorktreePruneMock.mockResolvedValue(undefined)
    cacheCleanItemsMock.mockResolvedValue({
      succeededCount: 2,
      failedCount: 0,
      freedBytes: 1_572_864,
      outcomes: [],
    })

    const onCacheCleaned = vi.fn()
    const container = document.createElement('div')
    document.body.appendChild(container)
    activeContainer = container
    const root = createRoot(container)
    activeRoot = root

    await act(async () => {
      root.render(
        <I18nProvider>
          <ToastProvider>
            <OverviewStorageView repos={[staleRepo]} onCacheCleaned={onCacheCleaned} />
          </ToastProvider>
        </I18nProvider>,
      )
      await flushMicrotasks()
    })

    const text = container.textContent ?? ''
    expect(text).toContain('失效工作树与孤儿缓存')
    expect(text).toContain('dead123')
    expect(text).toContain('GoneApp-abc')
    expect(text).toContain('gone-123')
    expect(text).not.toContain('项目编译缓存')

    const cleanAllBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('清理全部'),
    )
    expect(cleanAllBtn).toBeDefined()

    await act(async () => {
      if (cleanAllBtn) invokeReactClick(cleanAllBtn)
      await flushMicrotasks()
    })

    const confirmBtn = Array.from(document.body.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('确认清理'),
    )
    expect(confirmBtn).toBeDefined()

    await act(async () => {
      if (confirmBtn) invokeReactClick(confirmBtn)
      await flushMicrotasks()
    })

    expect(repoWorktreePruneMock).toHaveBeenCalledWith(staleRepo.path)
    expect(cacheCleanItemsMock).toHaveBeenCalledWith(
      [
        {
          absPath: orphanDdPath,
          repoPath: null,
          worktreePath: null,
          tier: 'external-attributed',
        },
        {
          absPath: orphanRunnerPath,
          repoPath: null,
          worktreePath: null,
          tier: 'external-attributed',
        },
      ],
      expect.any(String),
    )
    expect(onCacheCleaned).toHaveBeenCalledWith([staleRepo.path])
  })
})
