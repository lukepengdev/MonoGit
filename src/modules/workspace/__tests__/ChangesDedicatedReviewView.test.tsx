import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n'
import { ThemeProvider } from '@/lib/theme'
import {
  repoCommitDiffFile,
  repoCompareDiffFile,
  repoCompareSummary,
  repoDiffFile,
  repoFileLinesRange,
  repoStashDiffFile,
  type FileDiff,
  type RepoStatus,
  type StatusFile,
} from '@/lib/tauri'
import { useCommitFileDiffs } from '../useCommitFileDiffs'
import { useCompareFileDiffs } from '../useCompareFileDiffs'
import { useStashFileDiffs } from '../useStashFileDiffs'
import { useWorkingTreeFileDiffs } from '../useWorkingTreeFileDiffs'
import { CompareDedicatedReviewView } from '../CompareDedicatedReviewView'
import { DiffViewerPane } from '../DiffViewerPane'
import { StashDedicatedReviewView } from '../StashDedicatedReviewView'
import {
  ChangesDedicatedReviewView,
  type ChangesDedicatedReviewViewProps,
} from '../ChangesDedicatedReviewView'
import { changeFileKey } from '../changes-review-helpers'

vi.mock('@/lib/tauri', async () => {
  const actual = await vi.importActual<typeof import('@/lib/tauri')>('@/lib/tauri')
  return {
    ...actual,
    repoCommitDiffFile: vi.fn(),
    repoCompareDiffFile: vi.fn(),
    repoCompareSummary: vi.fn(),
    repoFileLinesRange: vi.fn(),
    repoStashDiffFile: vi.fn(),
    repoDiffFile: vi.fn(async (_repoPath: string, path: string, staged: boolean, isUntracked: boolean) => ({
      path,
      origPath: null,
      staged,
      isUntracked,
      isBinary: false,
      tooLarge: false,
      byteSize: 64,
      additions: 1,
      deletions: 0,
      fileHeader: `diff --git a/${path} b/${path}\n`,
      hunks: [],
    })),
  }
})

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: (opts: {
    count: number
    getItemKey?: (index: number) => unknown
  }) => ({
    getVirtualItems: () =>
      Array.from({ length: opts.count }, (_, index) => ({
        index,
        key: opts.getItemKey ? opts.getItemKey(index) : index,
        start: index * 34,
        size: 34,
        end: (index + 1) * 34,
      })),
    getTotalSize: () => opts.count * 34,
    scrollToIndex: vi.fn(),
    scrollToOffset: vi.fn(),
    measure: vi.fn(),
    measureElement: vi.fn(),
    measurementsCache: Array.from({ length: opts.count }, (_, index) => ({
      start: index * 34,
      end: (index + 1) * 34,
      size: 34,
    })),
  }),
}))

interface MinimalDomHandle {
  dispatchWindowKeyDown: (init: { key: string; metaKey?: boolean; ctrlKey?: boolean }) => void
  teardown: () => void
}

function installMinimalDom(): MinimalDomHandle {
  const windowListeners = new Map<string, Set<(event: unknown) => void>>()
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
    dispatchWindowKeyDown: (init) => {
      const event = {
        key: init.key,
        metaKey: Boolean(init.metaKey),
        ctrlKey: Boolean(init.ctrlKey),
        altKey: false,
        shiftKey: false,
        isComposing: false,
        defaultPrevented: false,
        target: doc.body,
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

function getReactElementProps<T = Record<string, unknown>>(el: HTMLElement): T {
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'))
  if (!key) {
    throw new Error('React internal props not found on element')
  }
  return Reflect.get(el, key) as T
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

function makeDiff(path: string, overrides: Partial<FileDiff> = {}): FileDiff {
  return {
    path,
    origPath: null,
    staged: false,
    isUntracked: false,
    isBinary: false,
    tooLarge: false,
    byteSize: 256,
    additions: 1,
    deletions: 1,
    fileHeader: `diff --git a/${path} b/${path}\n`,
    hunks: [
      {
        id: 'hunk-0',
        header: '@@ -1,2 +1,2 @@',
        oldStart: 1,
        oldLines: 2,
        newStart: 1,
        newLines: 2,
        rawPatch: '@@ -1,2 +1,2 @@\n a\n-b\n+c\n',
        lines: [
          { kind: 'context', oldLine: 1, newLine: 1, content: 'a' },
          { kind: 'delete', oldLine: 2, newLine: null, content: 'b' },
          { kind: 'add', oldLine: null, newLine: 2, content: 'c' },
        ],
      },
    ],
    ...overrides,
  }
}

function makeStatus(overrides: Partial<RepoStatus> = {}): RepoStatus {
  return {
    branch: 'feat/dedicated-review',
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

describe('Dedicated review file loading', () => {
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

  it('limits concurrent diffs, deduplicates requests and isolates retries and stale responses', async () => {
    let files!: ReturnType<typeof useCommitFileDiffs>
    function Harness({ hash }: { hash: string }) {
      files = useCommitFileDiffs('/repo', hash, true)
      return null
    }
    const pending = new Map<string, (diff: FileDiff) => void>()
    const request = vi.mocked(repoCommitDiffFile).mockImplementation(
      (_repo, hash, path) => new Promise((resolve) => { pending.set(hash + path, resolve) }),
    )
    act(() => root!.render(<Harness hash="old" />))
    act(() => {
      files.ensureLoaded(['a', 'a', 'b', 'c', 'd'])
      files.ensureLoaded(['a', 'd'])
      files.retryFile('b')
    })
    expect(request.mock.calls.map((args) => args[2])).toEqual(['a', 'b', 'c'])
    expect(files.diffs.get('d')?.status).toBe('loading')
    await act(async () => pending.get('olda')!(makeDiff('a')))
    expect(request).toHaveBeenLastCalledWith('/repo', 'old', 'd', true)
    expect(files.diffs.get('a')?.status).toBe('ready')

    act(() => root!.render(<Harness hash="new" />))
    expect(files.diffs.size).toBe(0)
    request.mockRejectedValueOnce(new Error('read failed'))
    await act(async () => files.ensureLoaded(['b']))
    expect(files.diffs.get('b')?.status).toBe('error')
    await act(async () => pending.get('oldb')!(makeDiff('b')))
    expect(files.diffs.get('b')?.status).toBe('error')
    request.mockResolvedValueOnce(makeDiff('b'))
    await act(async () => files.retryFile('b'))
    expect(files.diffs.get('b')?.status).toBe('ready')
  })

  it('preserves rename sources and separate tracked and untracked stash keys', async () => {
    let compare!: ReturnType<typeof useCompareFileDiffs>
    let stash!: ReturnType<typeof useStashFileDiffs>
    function Harness() {
      compare = useCompareFileDiffs('/repo', 'base', 'head', 'two-dot', true, new Map([['a', 'old']]))
      stash = useStashFileDiffs('/repo', 'hash', 'stash@{2}')
      return null
    }
    vi.mocked(repoCompareDiffFile).mockResolvedValue(makeDiff('a'))
    vi.mocked(repoStashDiffFile).mockResolvedValue(makeDiff('a'))
    act(() => root!.render(<Harness />))
    const file = { path: 'a', origPath: 'old', status: 'R', additions: 1, deletions: 1 }
    await act(async () => {
      compare.ensureLoaded(['a'])
      stash.ensureLoaded([{ ...file, isUntracked: false }, { ...file, isUntracked: true }])
    })
    expect(repoCompareDiffFile).toHaveBeenCalledWith('/repo', 'base', 'head', 'a', 'two-dot', 'old', true)
    expect(repoStashDiffFile).toHaveBeenCalledWith('/repo', 'stash@{2}', 'a', false, 'old', false)
    expect(Array.from(stash.diffs.keys())).toEqual(['t:a', 'u:a'])
  })

  it('ignores in-flight and queued stash requests after the same object is renumbered', async () => {
    let stash!: ReturnType<typeof useStashFileDiffs>
    function Harness({ reference }: { reference: string }) {
      stash = useStashFileDiffs('/repo', 'hash', reference)
      return null
    }
    const files = ['a', 'b', 'c', 'd'].map((path) => ({
      path, origPath: null, status: 'M', additions: 1, deletions: 1, isUntracked: false,
    }))
    let finish!: (diff: FileDiff) => void
    const request = vi.mocked(repoStashDiffFile).mockClear()
    request.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    request.mockImplementationOnce(() => new Promise(() => {}))
    request.mockImplementationOnce(() => new Promise(() => {}))
    act(() => root!.render(<Harness reference="stash@{0}" />))
    act(() => stash.ensureLoaded(files))
    act(() => root!.render(<Harness reference="stash@{1}" />))
    const fresh = makeDiff('a')
    request.mockResolvedValueOnce(fresh)
    await act(async () => stash.ensureLoaded([files[0]]))
    await act(async () => finish(makeDiff('a', { additions: 99 })))
    expect(request).toHaveBeenLastCalledWith('/repo', 'stash@{1}', 'a', false, null, false)
    expect(stash.diffs.get('t:a')).toEqual({ status: 'ready', diff: fresh })
    expect(stash.diffs.has('t:d')).toBe(false)
  })

  function renderView(props: ChangesDedicatedReviewViewProps) {
    act(() => {
      root!.render(
        <ThemeProvider>
          <I18nProvider>
            <ChangesDedicatedReviewView {...props} />
          </I18nProvider>
        </ThemeProvider>,
      )
    })
  }

  function buildProps(
    overrides: Partial<ChangesDedicatedReviewViewProps> = {},
  ): ChangesDedicatedReviewViewProps {
    const unstagedFile = makeStatusFile('src/app.ts')
    const stagedFile = makeStatusFile('src/staged.ts', { staged: true })
    return {
      repoPath: '/repos/MonoGit',
      branchLabel: 'feat/dedicated-review',
      status: makeStatus({ staged: [stagedFile], unstaged: [unstagedFile] }),
      loadingStatus: false,
      mutating: false,
      diffMode: 'unified',
      mode: 'single',
      scope: 'all',
      activeFileKey: changeFileKey(unstagedFile),
      seedDiff: { file: unstagedFile, diff: makeDiff('src/app.ts') },
      isVisible: true,
      onModeChange: vi.fn(),
      onScopeChange: vi.fn(),
      onActiveFileKeyChange: vi.fn(),
      onDiffModeChange: vi.fn(),
      onRefreshStatus: vi.fn(),
      onClose: vi.fn(),
      onStagePaths: vi.fn(),
      onUnstagePaths: vi.fn(),
      onRequestDiscardFile: vi.fn(),
      onStageHunk: vi.fn(),
      onUnstageHunk: vi.fn(),
      onRequestDiscardHunk: vi.fn(),
      onResolveConflict: vi.fn(),
      onCopyPath: vi.fn(),
      onRevealPath: vi.fn(),
      ...overrides,
    }
  }

  function clickButton(btn: HTMLButtonElement | undefined) {
    expect(btn).toBeDefined()
    act(() => {
      const props = getReactElementProps<{ onClick?: (event?: unknown) => void }>(btn!)
      props.onClick?.({ stopPropagation: () => {} })
    })
  }

  it('loads each visible working-tree file once when all-file review mounts', async () => {
    const request = vi.mocked(repoDiffFile).mockClear()
    const props = buildProps({ mode: 'all', seedDiff: null })
    renderView(props)
    await act(async () => { await Promise.resolve() })
    renderView({ ...props, ignoreWhitespace: true })
    await act(async () => { await Promise.resolve() })
    expect(request.mock.calls.map((args) => [args[1], args[4]])).toEqual([
      ['src/staged.ts', false], ['src/app.ts', false],
      ['src/staged.ts', true], ['src/app.ts', true],
    ])
  })

  it.each(['single', 'all', 'pane'] as const)('invalidates only stale expanded context in %s review', async (mode) => {
    const active = makeStatusFile('a.txt')
    const other = makeStatusFile('b.txt')
    const diff = makeDiff(active.path)
    const render = (file: StatusFile) => {
      if (mode === 'pane') {
        act(() => root!.render(
          <ThemeProvider>
            <I18nProvider>
              <DiffViewerPane
                repoPath="/repo" selectedFile={file} diff={diff} loading={false}
                mutating={false} diffMode="unified" onDiffModeChange={vi.fn()}
                onCopyPath={vi.fn()} onRevealPath={vi.fn()}
              />
            </I18nProvider>
          </ThemeProvider>,
        ))
        return
      }
      renderView(buildProps({
        mode,
        status: makeStatus({ unstaged: mode === 'all' ? [file, other] : [file] }),
        activeFileKey: changeFileKey(file),
        seedDiff: { file, diff },
      }))
    }
    if (mode === 'all') vi.mocked(repoDiffFile).mockResolvedValueOnce(makeDiff(other.path))
    vi.mocked(repoFileLinesRange).mockImplementation(async (_repo, path) => ({
      startLine: 3, endLine: 3, totalLines: 3, lines: [`original-${path}`],
    }))
    render(active)
    await act(async () => { await Promise.resolve() })
    const buttons = Array.from(container.querySelectorAll('button')).filter((button) =>
      button.textContent?.includes('向下展开'),
    )
    for (const button of buttons) clickButton(button)
    await act(async () => { await Promise.resolve() })
    expect(container.textContent).toContain('original-a.txt')
    render({ ...active, worktreeStamp: '200-64' })
    expect(container.textContent).toContain('original-a.txt')
    render({ ...active, indexOid: 'idx-2' })
    expect(container.textContent).not.toContain('original-a.txt')
    if (mode === 'all') expect(container.textContent).toContain('original-b.txt')
  })

  it('discards context from an old stash reference after renumbering', async () => {
    const file = { path: 'stash.txt', origPath: null, status: 'M', additions: 1, deletions: 1, isUntracked: false }
    vi.mocked(repoStashDiffFile).mockResolvedValue(makeDiff(file.path))
    let finish!: (result: Awaited<ReturnType<typeof repoFileLinesRange>>) => void
    vi.mocked(repoFileLinesRange).mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    const render = (index: number) => {
      const entry = {
        index, reference: `stash@{${index}}`, hash: 'same', shortHash: 'same',
        branch: 'main', message: 'selected', createdAt: 100,
      }
      root!.render(
        <ThemeProvider>
          <I18nProvider>
            <StashDedicatedReviewView
              repoPath="/repo" entry={entry} stashes={[entry]} stashFiles={[file]}
              loadingStashFiles={false} diffMode="unified" fileIndex={0} isVisible mutating={false}
              onFileIndexChange={vi.fn()} onDiffModeChange={vi.fn()} onSelectStash={vi.fn()}
              onClose={vi.fn()} onApply={vi.fn()} onPop={vi.fn()} onRequestCreateBranch={vi.fn()}
              onRequestDrop={vi.fn()} onRequestRestoreFile={vi.fn()} onCopyPath={vi.fn()} onRevealPath={vi.fn()}
            />
          </I18nProvider>
        </ThemeProvider>,
      )
    }
    await act(async () => render(0))
    clickButton(Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('向下展开'),
    ))
    await act(async () => render(1))
    await act(async () => finish({ startLine: 3, endLine: 3, totalLines: 3, lines: ['other stash'] }))
    expect(container.textContent).not.toContain('other stash')
  })

  it('ignores stale errors when a file leaves and re-enters the index unchanged', async () => {
    let review!: ReturnType<typeof useWorkingTreeFileDiffs>
    function Harness({ files }: { files: StatusFile[] }) {
      review = useWorkingTreeFileDiffs('/repo', files)
      return null
    }
    const file = makeStatusFile('a', { staged: true })
    const fresh = makeDiff('a', { staged: true })
    let fail!: (reason: Error) => void
    const request = vi.mocked(repoDiffFile).mockClear()
    request.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject }))
    request.mockResolvedValueOnce(fresh)
    act(() => root!.render(<Harness files={[file]} />))
    act(() => {
      review.ensureLoaded([file, file])
      review.retryFile(file)
    })
    act(() => root!.render(<Harness files={[]} />))
    act(() => root!.render(<Harness files={[file]} />))
    await act(async () => review.ensureLoaded([file]))
    await act(async () => fail(new Error('file was unstaged')))
    expect(request).toHaveBeenCalledTimes(2)
    expect(review.diffs.get(changeFileKey(file))).toEqual({ status: 'ready', diff: fresh })
  })

  it('waits for the matching compare summary before requesting a renamed file', async () => {
    vi.mocked(repoCompareSummary).mockImplementation(async (_repo, baseRef, headRef) => ({
      baseRef, headRef, mode: 'two-dot' as const,
      baseShortHash: '1234567', headShortHash: 'abcdef0',
      mergeBaseHash: null, mergeBaseShortHash: null,
      commits: [], commitsTruncated: false,
      files: [{ path: 'a', origPath: headRef + '.old', status: 'R', additions: 1, deletions: 1 }],
    }))
    const request = vi.mocked(repoCompareDiffFile).mockClear().mockResolvedValue(makeDiff('a'))
    const render = (headRef: string) => root!.render(
      <ThemeProvider>
        <I18nProvider>
          <CompareDedicatedReviewView
            repoPath="/repo" baseRef="base" headRef={headRef} mode="three-dot"
            displayMode="single" branches={[]} currentBranchLabel="base"
            isDetached={false} mutating={false} diffMode="unified"
            ignoreWhitespace={false} wordWrap={false} isVisible
            onRefsChange={vi.fn()} onDisplayModeChange={vi.fn()} onDiffModeChange={vi.fn()}
            onIgnoreWhitespaceChange={vi.fn()} onWordWrapChange={vi.fn()} onClose={vi.fn()}
            onInspectCommit={vi.fn()} onCopyPath={vi.fn()} onRevealPath={vi.fn()}
          />
        </I18nProvider>
      </ThemeProvider>,
    )
    await act(async () => render('one'))
    await act(async () => render('two'))
    expect(request.mock.calls.map((args) => [args[2], args[5]])).toEqual([
      ['one', 'one.old'],
      ['two', 'two.old'],
    ])
  })

  it('renders header controls, switches scopes, closes on Escape, and toggles rail with Cmd+B', () => {
    const onScopeChange = vi.fn()
    const onClose = vi.fn()

    renderView(buildProps({ onScopeChange, onClose }))

    expect(container.textContent).toContain('返回变更')
    expect(container.textContent).toContain('feat/dedicated-review')
    expect(container.textContent).toContain('已暂存 1 · 更改 1')
    expect(container.querySelectorAll('aside')).toHaveLength(1)

    const buttons = Array.from(container.querySelectorAll('button')) as HTMLButtonElement[]
    const stagedScopeBtn = buttons.find((btn) => (btn.textContent ?? '').includes('已暂存1'))
    const unstagedScopeBtn = buttons.find((btn) => (btn.textContent ?? '').includes('更改1'))
    clickButton(stagedScopeBtn)
    clickButton(unstagedScopeBtn)

    expect(onScopeChange).toHaveBeenNthCalledWith(1, 'staged')
    expect(onScopeChange).toHaveBeenNthCalledWith(2, 'unstaged')

    act(() => {
      dom.dispatchWindowKeyDown({ key: 'b', metaKey: true })
    })
    expect(container.querySelectorAll('aside')).toHaveLength(0)

    act(() => {
      dom.dispatchWindowKeyDown({ key: 'b', metaKey: true })
    })
    expect(container.querySelectorAll('aside')).toHaveLength(1)

    act(() => {
      dom.dispatchWindowKeyDown({ key: 'Escape' })
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('keeps a lossy preview readable and allows staging only as a whole file', () => {
    const file = makeStatusFile('legacy.txt')
    const onStagePaths = vi.fn()
    renderView(buildProps({
      activeFileKey: changeFileKey(file),
      status: makeStatus({ unstaged: [file] }),
      seedDiff: { file, diff: makeDiff(file.path, { fileHeader: '' }) },
      onStagePaths,
    }))
    const buttons = Array.from(container.querySelectorAll('button'))
    const hunk = buttons.find((btn) => btn.textContent?.trim() === '暂存 Hunk')
    expect(hunk).toBeDefined()
    expect(getReactElementProps(hunk!).disabled).toBe(true)
    clickButton(buttons.find((btn) => btn.textContent?.trim() === '暂存'))
    expect(onStagePaths).toHaveBeenCalledWith([file.path])
  })

  it('triggers file, hunk, and conflict actions in single-file review mode', () => {
    const unstagedFile = makeStatusFile('src/app.ts')
    const conflictFile = makeStatusFile('src/conflict.ts', { status: 'U' })
    const onStagePaths = vi.fn()
    const onRequestDiscardFile = vi.fn()
    const onStageHunk = vi.fn()
    const onResolveConflict = vi.fn()

    renderView(
      buildProps({
        status: makeStatus({ unstaged: [unstagedFile] }),
        activeFileKey: changeFileKey(unstagedFile),
        seedDiff: { file: unstagedFile, diff: makeDiff('src/app.ts') },
        onStagePaths,
        onRequestDiscardFile,
        onStageHunk,
        onResolveConflict,
      }),
    )

    const buttons = Array.from(container.querySelectorAll('button')) as HTMLButtonElement[]
    clickButton(buttons.find((btn) => (btn.textContent ?? '').trim() === '暂存'))
    clickButton(buttons.find((btn) => (btn.textContent ?? '').trim() === '丢弃'))
    clickButton(buttons.find((btn) => (btn.textContent ?? '').trim() === '暂存 Hunk'))

    expect(onStagePaths).toHaveBeenCalledWith(['src/app.ts'])
    expect(onRequestDiscardFile).toHaveBeenCalledWith(unstagedFile)
    expect(onStageHunk).toHaveBeenCalledTimes(1)

    renderView(
      buildProps({
        status: makeStatus({ unstaged: [conflictFile] }),
        activeFileKey: changeFileKey(conflictFile),
        seedDiff: { file: conflictFile, diff: makeDiff('src/conflict.ts', { hunks: [] }) },
        onResolveConflict,
      }),
    )

    const conflictButtons = Array.from(container.querySelectorAll('button')) as HTMLButtonElement[]
    clickButton(conflictButtons.find((btn) => (btn.textContent ?? '').includes('采用当前分支')))
    expect(onResolveConflict).toHaveBeenCalledWith('src/conflict.ts', 'ours')
  })

  it('offers contextual recovery button when selected filter scope is empty', () => {
    const onScopeChange = vi.fn()
    const stagedFile = makeStatusFile('src/staged.ts', { staged: true })

    renderView(
      buildProps({
        status: makeStatus({ staged: [stagedFile], unstaged: [] }),
        scope: 'unstaged',
        activeFileKey: null,
        seedDiff: null,
        onScopeChange,
      }),
    )

    expect(container.textContent).toContain('当前筛选下没有变更')
    const buttons = Array.from(container.querySelectorAll('button')) as HTMLButtonElement[]
    clickButton(buttons.find((btn) => (btn.textContent ?? '').trim() === '查看已暂存'))
    expect(onScopeChange).toHaveBeenCalledWith('staged')
  })

  it('ignores stale seedDiff when status updates worktreeStamp and fetches fresh diff', async () => {
    const mockedRepoDiffFile = vi.mocked(repoDiffFile)
    mockedRepoDiffFile.mockClear()

    const initialFile = makeStatusFile('src/app.ts', { worktreeStamp: '100-50' })
    const initialDiff = makeDiff('src/app.ts')

    renderView(
      buildProps({
        status: makeStatus({ unstaged: [initialFile] }),
        activeFileKey: changeFileKey(initialFile),
        seedDiff: { file: initialFile, diff: initialDiff },
      }),
    )

    expect(mockedRepoDiffFile).not.toHaveBeenCalled()

    const updatedFile = makeStatusFile('src/app.ts', { worktreeStamp: '200-64' })
    renderView(
      buildProps({
        status: makeStatus({ unstaged: [updatedFile] }),
        activeFileKey: changeFileKey(updatedFile),
        seedDiff: { file: initialFile, diff: initialDiff },
      }),
    )

    await act(async () => {
      await Promise.resolve()
    })

    expect(mockedRepoDiffFile).toHaveBeenCalledWith(
      '/repos/MonoGit',
      'src/app.ts',
      false,
      false,
      false,
    )
  })

  it('displays StatusFile line stats immediately in header, drawer, group headers, and single bar before diff loads and updates by scope', () => {
    const mockedRepoDiffFile = vi.mocked(repoDiffFile)
    const prevImpl = mockedRepoDiffFile.getMockImplementation()
    mockedRepoDiffFile.mockImplementation(() => new Promise(() => {}))

    try {
      const stagedFile = makeStatusFile('src/staged.ts', {
        staged: true,
        additions: 12,
        deletions: 4,
      })
      const unstagedFile = makeStatusFile('src/app.ts', {
        staged: false,
        additions: 5,
        deletions: 2,
      })

      const baseProps = buildProps({
        status: makeStatus({ staged: [stagedFile], unstaged: [unstagedFile] }),
        activeFileKey: changeFileKey(unstagedFile),
        seedDiff: null,
        scope: 'all',
      })
      renderView(baseProps)

      const headerEl = container.querySelector('header')
      const asideEl = container.querySelector('aside')
      expect(headerEl?.textContent).toContain('+17')
      expect(headerEl?.textContent).toContain('−6')
      expect(asideEl?.textContent).toContain('+17')
      expect(asideEl?.textContent).toContain('−6')
      expect(asideEl?.textContent).toContain('+12')
      expect(asideEl?.textContent).toContain('−4')
      expect(asideEl?.textContent).toContain('+5')
      expect(asideEl?.textContent).toContain('−2')
      expect(container.textContent).toContain('+5')
      expect(container.textContent).toContain('−2')

      // 切换范围为「已暂存」，抽屉汇总与文件列表立即切换为仅已暂存统计，顶栏仍显示仓库总计
      renderView({
        ...baseProps,
        scope: 'staged',
        activeFileKey: changeFileKey(stagedFile),
      })

      const stagedHeaderEl = container.querySelector('header')
      const stagedAsideEl = container.querySelector('aside')
      expect(stagedHeaderEl?.textContent).toContain('+17')
      expect(stagedHeaderEl?.textContent).toContain('−6')
      expect(stagedAsideEl?.textContent).toContain('+12')
      expect(stagedAsideEl?.textContent).toContain('−4')
      expect(stagedAsideEl?.textContent).not.toContain('+17')
      expect(stagedAsideEl?.textContent).not.toContain('+5')
    } finally {
      if (prevImpl) {
        mockedRepoDiffFile.mockImplementation(prevImpl)
      } else {
        mockedRepoDiffFile.mockReset()
      }
    }
  })

  it('supports line-level selection, Shift range select, Esc clearing before close, Split independence, and blocks untracked/conflict files', () => {
    const unstagedFile = makeStatusFile('src/sync.ts')
    const stagedFile = makeStatusFile('src/staged.ts', { staged: true })
    const untrackedFile = makeStatusFile('src/new.ts', { status: '?' })
    const conflictFile = makeStatusFile('src/conflict.ts', { status: 'U' })

    const richDiff = makeDiff('src/sync.ts', {
      additions: 3,
      deletions: 1,
      fileHeader: 'diff --git a/src/sync.ts b/src/sync.ts\n--- a/src/sync.ts\n+++ b/src/sync.ts\n',
      hunks: [
        {
          id: 'hunk-0',
          header: '@@ -1,3 +1,5 @@ fn sync',
          oldStart: 1,
          oldLines: 3,
          newStart: 1,
          newLines: 5,
          rawPatch:
            '@@ -1,3 +1,5 @@ fn sync\n keep1\n-oldLine\n+newLine\n+debugLine\n keep2\n+tailLine\n',
          lines: [
            { kind: 'context', oldLine: 1, newLine: 1, content: 'keep1' },
            { kind: 'delete', oldLine: 2, newLine: null, content: 'oldLine' },
            { kind: 'add', oldLine: null, newLine: 2, content: 'newLine' },
            { kind: 'add', oldLine: null, newLine: 3, content: 'debugLine' },
            { kind: 'context', oldLine: 3, newLine: 4, content: 'keep2' },
            { kind: 'add', oldLine: null, newLine: 5, content: 'tailLine' },
          ],
        },
      ],
    })

    const onStageLines = vi.fn()
    const onUnstageLines = vi.fn()
    const onRequestDiscardLines = vi.fn()
    const onClose = vi.fn()

    const clickWithShift = (btn: HTMLButtonElement | undefined, shiftKey = false) => {
      expect(btn).toBeDefined()
      act(() => {
        const props = getReactElementProps<{
          onClick?: (event: { stopPropagation: () => void; shiftKey: boolean }) => void
        }>(btn!)
        props.onClick?.({ stopPropagation: () => {}, shiftKey })
      })
    }

    const getCheckboxes = () =>
      (Array.from(container.querySelectorAll('button')) as HTMLButtonElement[]).filter(
        (btn) => btn.getAttribute('role') === 'checkbox',
      )

    // 1. Unified single-file: single click + Shift range select -> stage & discard -> Esc clears selection before closing
    renderView(
      buildProps({
        status: makeStatus({ unstaged: [unstagedFile] }),
        activeFileKey: changeFileKey(unstagedFile),
        seedDiff: { file: unstagedFile, diff: richDiff },
        diffMode: 'unified',
        onStageLines,
        onUnstageLines,
        onRequestDiscardLines,
        onClose,
      }),
    )

    const checkboxes = getCheckboxes()
    expect(checkboxes).toHaveLength(4)

    clickWithShift(checkboxes[0], false) // delete oldLine
    clickWithShift(checkboxes[2], true) // Shift+click add debugLine -> selects 3 lines (+2 / −1)

    expect(container.textContent).toContain('已选 3 行 (+2 / −1)')
    expect(container.textContent).toContain('全选此块')
    expect(container.textContent).toContain('清空')
    expect(container.textContent).toContain('丢弃所选行')
    expect(container.textContent).toContain('暂存所选行')

    const actionButtons = Array.from(container.querySelectorAll('button')) as HTMLButtonElement[]
    clickButton(actionButtons.find((btn) => (btn.textContent ?? '').trim() === '暂存所选行'))
    expect(onStageLines).toHaveBeenCalledTimes(1)
    expect(onStageLines.mock.calls[0][0]).toMatchObject({
      path: 'src/sync.ts',
      action: 'stage',
      selectedCount: 3,
      additions: 2,
      deletions: 1,
    })

    clickButton(actionButtons.find((btn) => (btn.textContent ?? '').trim() === '丢弃所选行'))
    expect(onRequestDiscardLines).toHaveBeenCalledTimes(1)
    expect(onRequestDiscardLines.mock.calls[0][0]).toMatchObject({
      path: 'src/sync.ts',
      action: 'discard',
      selectedCount: 3,
    })

    // First Esc clears line selection instead of closing dedicated review
    act(() => {
      dom.dispatchWindowKeyDown({ key: 'Escape' })
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(container.textContent).not.toContain('已选 3 行')

    // Second Esc closes dedicated review when no lines remain selected
    act(() => {
      dom.dispatchWindowKeyDown({ key: 'Escape' })
    })
    expect(onClose).toHaveBeenCalledTimes(1)

    // 2. Split view: left delete and right add are independently selectable
    renderView(
      buildProps({
        status: makeStatus({ unstaged: [unstagedFile] }),
        activeFileKey: changeFileKey(unstagedFile),
        seedDiff: { file: unstagedFile, diff: richDiff },
        diffMode: 'split',
        onStageLines,
      }),
    )
    const splitCheckboxes = getCheckboxes()
    expect(splitCheckboxes).toHaveLength(4)
    // Click only the right-side '+newLine' checkbox (index 1 in paired delete/add row)
    clickWithShift(splitCheckboxes[1], false)
    expect(container.textContent).toContain('已选 1 行 (+1 / −0)')
    const splitButtons = Array.from(container.querySelectorAll('button')) as HTMLButtonElement[]
    clickButton(splitButtons.find((btn) => (btn.textContent ?? '').trim() === '暂存所选行'))
    expect(onStageLines).toHaveBeenCalledTimes(2)
    expect(onStageLines.mock.calls[1][0]).toMatchObject({
      action: 'stage',
      selectedCount: 1,
      additions: 1,
      deletions: 0,
    })

    // 3. Staged file: shows unstage selected action (no discard button)
    const stagedDiff = makeDiff('src/staged.ts', {
      staged: true,
      fileHeader: 'diff --git a/src/staged.ts b/src/staged.ts\n--- a/src/staged.ts\n+++ b/src/staged.ts\n',
    })
    renderView(
      buildProps({
        status: makeStatus({ staged: [stagedFile], unstaged: [] }),
        activeFileKey: changeFileKey(stagedFile),
        seedDiff: { file: stagedFile, diff: stagedDiff },
        diffMode: 'unified',
        onUnstageLines,
      }),
    )
    const stagedCheckboxes = getCheckboxes()
    expect(stagedCheckboxes).toHaveLength(2)
    clickWithShift(stagedCheckboxes[1], false)
    expect(container.textContent).toContain('取消暂存所选行')
    expect(container.textContent).not.toContain('丢弃所选行')
    const stagedBtns = Array.from(container.querySelectorAll('button')) as HTMLButtonElement[]
    clickButton(stagedBtns.find((btn) => (btn.textContent ?? '').trim() === '取消暂存所选行'))
    expect(onUnstageLines).toHaveBeenCalledTimes(1)
    expect(onUnstageLines.mock.calls[0][0]).toMatchObject({
      path: 'src/staged.ts',
      action: 'unstage',
      selectedCount: 1,
      additions: 1,
      deletions: 0,
    })

    // 4. All-files continuous review mode: line selection works and Esc clears before closing
    onClose.mockClear()
    renderView(
      buildProps({
        mode: 'all',
        status: makeStatus({ unstaged: [unstagedFile] }),
        activeFileKey: changeFileKey(unstagedFile),
        seedDiff: { file: unstagedFile, diff: richDiff },
        diffMode: 'unified',
        onStageLines,
        onClose,
      }),
    )
    const allModeCheckboxes = getCheckboxes()
    expect(allModeCheckboxes).toHaveLength(4)
    clickWithShift(allModeCheckboxes[0], false)
    expect(container.textContent).toContain('已选 1 行 (+0 / −1)')
    act(() => {
      dom.dispatchWindowKeyDown({ key: 'Escape' })
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(container.textContent).not.toContain('已选 1 行')
    act(() => {
      dom.dispatchWindowKeyDown({ key: 'Escape' })
    })
    expect(onClose).toHaveBeenCalledTimes(1)

    // 5. Untracked (?) and conflicted (U) files do NOT enable line selection
    renderView(
      buildProps({
        mode: 'single',
        status: makeStatus({ unstaged: [untrackedFile] }),
        activeFileKey: changeFileKey(untrackedFile),
        seedDiff: {
          file: untrackedFile,
          diff: makeDiff('src/new.ts', { isUntracked: true, fileHeader: '' }),
        },
      }),
    )
    expect(getCheckboxes()).toHaveLength(0)

    renderView(
      buildProps({
        mode: 'single',
        status: makeStatus({ unstaged: [conflictFile] }),
        activeFileKey: changeFileKey(conflictFile),
        seedDiff: { file: conflictFile, diff: makeDiff('src/conflict.ts') },
      }),
    )
    expect(getCheckboxes()).toHaveLength(0)
  })

  it('renders custom worktree label and backLabel across header and empty states without flashing CLEAN while loading', () => {
    // 1. While loadingStatus is true and status is null in mode='all', show loading indicator rather than CLEAN empty state
    renderView(
      buildProps({
        repoPath: '/repos/.gemini/antigravity/worktrees/MonoGit/feat-agent',
        branchLabel: 'feat/agent',
        worktreeLabel: 'feat-agent',
        backLabel: '返回工作树',
        mode: 'all',
        status: null,
        loadingStatus: true,
        activeFileKey: null,
        seedDiff: null,
      }),
    )
    expect(container.textContent).toContain('返回工作树')
    expect(container.textContent).toContain('feat-agent')
    expect(container.textContent).toContain('feat/agent')
    expect(container.textContent).toContain('正在读取变更…')
    expect(container.textContent).not.toContain('工作区干净')

    // 2. Clean worktree after load uses custom backLabel in EmptyState action as well
    const onClose = vi.fn()
    renderView(
      buildProps({
        repoPath: '/repos/.gemini/antigravity/worktrees/MonoGit/feat-agent',
        branchLabel: 'feat/agent',
        worktreeLabel: 'feat-agent',
        backLabel: '返回工作树',
        mode: 'all',
        status: makeStatus({ branch: 'feat/agent', staged: [], unstaged: [] }),
        loadingStatus: false,
        activeFileKey: null,
        seedDiff: null,
        onClose,
      }),
    )
    expect(container.textContent).toContain('工作区干净')
    const backButtons = (Array.from(container.querySelectorAll('button')) as HTMLButtonElement[]).filter(
      (btn) => (btn.textContent ?? '').includes('返回工作树'),
    )
    expect(backButtons.length).toBeGreaterThanOrEqual(2)
    clickButton(backButtons[backButtons.length - 1])
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
