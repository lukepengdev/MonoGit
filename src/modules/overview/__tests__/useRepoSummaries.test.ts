import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RepoStatus, RepoStatusSummary } from '@/lib/tauri'
import { OVERVIEW_SUMMARIES_STORAGE_KEY } from '../overview-helpers'

const repoStatusSummaryMock = vi.fn<(paths: string[]) => Promise<RepoStatusSummary[]>>(
  async () => [],
)

vi.mock('@/lib/tauri', () => ({
  repoStatusSummary: (paths: string[]) => repoStatusSummaryMock(paths),
}))

import { useRepoSummaries, type UseRepoSummariesOptions } from '../useRepoSummaries'

function makeSummary(path: string, patch: Partial<RepoStatusSummary> = {}): RepoStatusSummary {
  return {
    path,
    branch: 'main',
    isDetached: false,
    upstream: 'origin/main',
    ahead: 0,
    behind: 0,
    changeCount: 0,
    lastCommitAt: 1766448000,
    hasRemote: true,
    error: null,
    ...patch,
  }
}

interface TestDomHandle {
  teardown: () => void
  store: Map<string, string>
}

function installTestDom(): TestDomHandle {
  const store = new Map<string, string>()
  const windowListeners = new Map<string, Set<() => void>>()
  const prev = {
    window: Reflect.get(globalThis, 'window'),
    document: Reflect.get(globalThis, 'document'),
    localStorage: Reflect.get(globalThis, 'localStorage'),
    HTMLElement: Reflect.get(globalThis, 'HTMLElement'),
    HTMLIFrameElement: Reflect.get(globalThis, 'HTMLIFrameElement'),
    SVGElement: Reflect.get(globalThis, 'SVGElement'),
    Element: Reflect.get(globalThis, 'Element'),
    Node: Reflect.get(globalThis, 'Node'),
    IS_REACT_ACT_ENVIRONMENT: Reflect.get(globalThis, 'IS_REACT_ACT_ENVIRONMENT'),
  }

  class MiniNode {
    nodeType: number
    nodeName: string
    nodeValue: string | null = null
    ownerDocument: MiniDocument | null
    childNodes: MiniNode[] = []
    parentNode: MiniNode | null = null
    constructor(nodeType: number, nodeName: string, ownerDocument: MiniDocument | null) {
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.ownerDocument = ownerDocument
    }
    appendChild<T extends MiniNode>(child: T): T {
      child.parentNode = this
      this.childNodes.push(child)
      return child
    }
    removeChild<T extends MiniNode>(child: T): T {
      const idx = this.childNodes.indexOf(child)
      if (idx >= 0) {
        child.parentNode = null
        this.childNodes.splice(idx, 1)
      }
      return child
    }
    addEventListener() {}
    removeEventListener() {}
  }

  class MiniElement extends MiniNode {
    tagName: string
    namespaceURI = 'http://www.w3.org/1999/xhtml'
    constructor(tagName: string, ownerDocument: MiniDocument) {
      const upper = tagName.toUpperCase()
      super(1, upper, ownerDocument)
      this.tagName = upper
    }
  }

  class MiniIFrameElement extends MiniElement {}

  class MiniDocument extends MiniNode {
    body: MiniElement
    activeElement: MiniElement
    defaultView: Record<string, unknown> | null = null
    constructor() {
      super(9, '#document', null)
      this.ownerDocument = this
      this.body = new MiniElement('body', this)
      this.activeElement = this.body
      this.appendChild(this.body)
    }
    createElement(tag: string) {
      return new MiniElement(tag, this)
    }
    createTextNode(text: string) {
      const node = new MiniNode(3, '#text', this)
      node.nodeValue = String(text)
      return node
    }
  }

  const fakeDocument = new MiniDocument()
  const fakeWindow = {
    document: fakeDocument,
    HTMLElement: MiniElement,
    HTMLIFrameElement: MiniIFrameElement,
    SVGElement: MiniElement,
    Element: MiniElement,
    Node: MiniNode,
    setTimeout,
    clearTimeout,
    addEventListener: (type: string, fn: () => void) => {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set())
      windowListeners.get(type)!.add(fn)
    },
    removeEventListener: (type: string, fn: () => void) => {
      windowListeners.get(type)?.delete(fn)
    },
  }
  fakeDocument.defaultView = fakeWindow

  Object.defineProperty(globalThis, 'window', { configurable: true, value: fakeWindow })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: fakeDocument })
  Object.defineProperty(globalThis, 'Node', { configurable: true, value: MiniNode })
  Object.defineProperty(globalThis, 'Element', { configurable: true, value: MiniElement })
  Object.defineProperty(globalThis, 'HTMLElement', { configurable: true, value: MiniElement })
  Object.defineProperty(globalThis, 'HTMLIFrameElement', {
    configurable: true,
    value: MiniIFrameElement,
  })
  Object.defineProperty(globalThis, 'SVGElement', { configurable: true, value: MiniElement })
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    },
  })
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    configurable: true,
    value: true,
  })

  return {
    store,
    teardown: () => {
      for (const [key, val] of Object.entries(prev)) {
        if (val === undefined) {
          Reflect.deleteProperty(globalThis, key)
        } else {
          Object.defineProperty(globalThis, key, { configurable: true, value: val })
        }
      }
    },
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('useRepoSummaries', () => {
  let dom: TestDomHandle
  let root: Root | null = null
  let latestHook: ReturnType<typeof useRepoSummaries> | null = null
  let renderCount = 0

  function Harness(props: UseRepoSummariesOptions) {
    renderCount += 1
    latestHook = useRepoSummaries(props)
    return null
  }

  beforeEach(() => {
    repoStatusSummaryMock.mockReset()
    repoStatusSummaryMock.mockResolvedValue([])
    dom = installTestDom()
    latestHook = null
    renderCount = 0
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

  it('hydrates initial snapshot from localStorage and does not prune before hydrated=true', async () => {
    const cached = makeSummary('/repos/A', { ahead: 2, changeCount: 1 })
    dom.store.set(OVERVIEW_SUMMARIES_STORAGE_KEY, JSON.stringify({ '/repos/A': cached }))

    await act(async () => {
      const container = document.createElement('div') as unknown as HTMLElement
      root = createRoot(container)
      root.render(
        createElement(Harness, {
          allPaths: [],
          trackedPaths: [],
          overviewVisible: false,
          hydrated: false,
        }),
      )
      await flushMicrotasks()
    })

    expect(latestHook?.summaries).toEqual({ '/repos/A': cached })
    expect(repoStatusSummaryMock).not.toHaveBeenCalled()

    await act(async () => {
      root!.render(
        createElement(Harness, {
          allPaths: ['/repos/A'],
          trackedPaths: [],
          overviewVisible: false,
          hydrated: true,
        }),
      )
      await flushMicrotasks()
    })

    expect(latestHook?.summaries['/repos/A']).toEqual(cached)
  })

  it('ignores pure reorder of allPaths and avoids re-render when scan returns identical data', async () => {
    const sumA = makeSummary('/repos/A', { ahead: 1 })
    const sumB = makeSummary('/repos/B', { changeCount: 2 })
    repoStatusSummaryMock.mockResolvedValue([sumA, sumB])

    await act(async () => {
      const container = document.createElement('div') as unknown as HTMLElement
      root = createRoot(container)
      root.render(
        createElement(Harness, {
          allPaths: ['/repos/A', '/repos/B'],
          trackedPaths: [],
          overviewVisible: true,
          hydrated: true,
        }),
      )
      await flushMicrotasks()
    })

    expect(repoStatusSummaryMock).toHaveBeenCalledTimes(1)
    expect(repoStatusSummaryMock).toHaveBeenCalledWith(['/repos/A', '/repos/B'])

    const rendersBeforeReorder = renderCount
    await act(async () => {
      root!.render(
        createElement(Harness, {
          allPaths: ['/repos/B', '/repos/A'],
          trackedPaths: [],
          overviewVisible: true,
          hydrated: true,
        }),
      )
      await flushMicrotasks()
    })

    expect(repoStatusSummaryMock).toHaveBeenCalledTimes(1)
    expect(renderCount).toBe(rendersBeforeReorder + 1)

    const rendersBeforeNoopRefresh = renderCount
    await act(async () => {
      await latestHook!.refresh(['/repos/A', '/repos/B'])
      await flushMicrotasks()
    })

    expect(repoStatusSummaryMock).toHaveBeenCalledTimes(2)
    expect(renderCount).toBe(rendersBeforeNoopRefresh)
  })

  it('prevents slow stale batch response from overwriting patchFromStatus', async () => {
    let resolveSlowBatch!: (value: RepoStatusSummary[]) => void
    repoStatusSummaryMock.mockImplementationOnce(
      () =>
        new Promise<RepoStatusSummary[]>((resolve) => {
          resolveSlowBatch = resolve
        }),
    )

    await act(async () => {
      const container = document.createElement('div') as unknown as HTMLElement
      root = createRoot(container)
      root.render(
        createElement(Harness, {
          allPaths: ['/repos/A'],
          trackedPaths: ['/repos/A'],
          overviewVisible: true,
          hydrated: true,
        }),
      )
      await flushMicrotasks()
    })

    const liveStatus = {
      branch: 'main',
      isDetached: false,
      isInitialCommit: false,
      isMerging: false,
      mergeHead: null,
      mergeMessage: null,
      upstream: 'origin/main',
      ahead: 0,
      behind: 0,
      headCommit: {
        hash: 'abc',
        shortHash: 'abc',
        subject: 'push',
        body: '',
        parentCount: 1,
        isMerge: false,
        isPushed: true,
        timestamp: 1766500000,
      },
      staged: [],
      unstaged: [],
    } as RepoStatus

    await act(async () => {
      latestHook!.patchFromStatus('/repos/A', liveStatus, true)
      await flushMicrotasks()
    })

    expect(latestHook?.summaries['/repos/A']).toEqual({
      path: '/repos/A',
      branch: 'main',
      isDetached: false,
      upstream: 'origin/main',
      ahead: 0,
      behind: 0,
      changeCount: 0,
      lastCommitAt: 1766500000,
      hasRemote: true,
      error: null,
    })

    // Resolve old in-flight scan with stale ahead=3 -> must be ignored!
    await act(async () => {
      resolveSlowBatch([makeSummary('/repos/A', { ahead: 3, changeCount: 5 })])
      await flushMicrotasks()
    })

    expect(latestHook?.summaries['/repos/A']?.ahead).toBe(0)
    expect(latestHook?.summaries['/repos/A']?.changeCount).toBe(0)
    expect(dom.store.get(OVERVIEW_SUMMARIES_STORAGE_KEY)).toContain('"lastCommitAt":1766500000')
  })
})
