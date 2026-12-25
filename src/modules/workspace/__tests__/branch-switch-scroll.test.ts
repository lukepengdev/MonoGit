import { act, createElement, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AutoFetchUpdatedEvent,
  BranchInfo,
  CommitFileChange,
  CommitResult,
  CommitLogPage,
  CommitSummary,
  FileDiff,
  RepoChangedEvent,
  RepoGitConfig,
  RepoRecord,
  RepoStatus,
  RepoStatusSummary,
  RemoteInfo,
  StashEntry,
  StashFileChange,
  SyncResult,
  TagInfo,
  WorktreeInfo,
} from '@/lib/tauri'
import { BatchPushDialog } from '@/modules/overview/BatchPushDialog'
import { GitContextMenu } from '../GitContextMenu'
import { ChangesDedicatedReviewView } from '../ChangesDedicatedReviewView'
import { StashDedicatedReviewView } from '../StashDedicatedReviewView'
import { COMMIT_DRAFTS_KV_KEY, COMMIT_DRAFTS_STORAGE_KEY } from '../commit-drafts'
import { SyncConfirmDialog } from '../SyncConfirmDialog'
import { MergeDialog } from '../MergeDialog'
import { WorkspaceView } from '../WorkspaceView'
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
      measure: vi.fn(),
      scrollToIndex: scrollToIndexMock,
    }
  },
}))

vi.mock('../ChangesListPane', () => ({ ChangesListPane: () => null }))
vi.mock('../ChangesDedicatedReviewView', () => ({ ChangesDedicatedReviewView: vi.fn(() => null) }))
vi.mock('../StashDedicatedReviewView', () => ({ StashDedicatedReviewView: vi.fn(() => null) }))
vi.mock('../WorkspaceView', { spy: true })
vi.mock('@/modules/overview/BatchPushDialog', { spy: true })
vi.mock('../GitContextMenu', { spy: true })
vi.mock('../MergeDialog', () => ({ MergeDialog: vi.fn(() => null) }))

vi.mock('../DiffViewerPane', () => ({
  DiffViewerPane: () => null,
}))

vi.mock('../SyncConfirmDialog', () => ({
  SyncConfirmDialog: vi.fn(() => null),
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
  repoDiffFile: vi.fn<() => Promise<FileDiff>>(),
  repoCommit: vi.fn<() => Promise<CommitResult>>(),
  repoCommitAmend: vi.fn<() => Promise<CommitResult>>(),
  repoStatusSummary: vi.fn<(paths: string[]) => Promise<RepoStatusSummary[]>>(async () => []),
  repoFetch: vi.fn<() => Promise<SyncResult>>(),
  repoPull: vi.fn<() => Promise<SyncResult>>(),
  repoPush: vi.fn<() => Promise<SyncResult>>(),
  repoBranches: vi.fn<(path: string) => Promise<BranchInfo[]>>(async () => []),
  repoTags: vi.fn<(path: string) => Promise<TagInfo[]>>(async () => []),
  repoCreateTag: vi.fn(async () => {}),
  repoDeleteTag: vi.fn(async () => {}),
  repoPushTag: vi.fn(async () => ({ action: 'push-tag', summary: '' })),
  repoPushTags: vi.fn(async () => ({ action: 'push-tags', summary: '' })),
  repoDeleteRemoteTag: vi.fn(async () => ({ action: 'delete-remote-tag', summary: '' })),
  repoCommitDetail: vi.fn(async () => null),
  repoGitConfigGet: vi.fn<(path: string) => Promise<RepoGitConfig>>(async () => ({
    userName: { local: null, global: 'Dawn', effective: 'Dawn', source: 'global' },
    userEmail: { local: null, global: 'dawn@monogit.dev', effective: 'dawn@monogit.dev', source: 'global' },
    pullRebase: { local: null, global: null, effective: null, source: 'unset' },
    coreAutocrlf: { local: null, global: null, effective: null, source: 'unset' },
    commitGpgsign: { local: null, global: null, effective: null, source: 'unset' },
    gpgFormat: { local: null, global: null, effective: null, source: 'unset' },
    userSigningkey: { local: null, global: null, effective: null, source: 'unset' },
  })),
  repoRemotes: vi.fn<(path: string) => Promise<RemoteInfo[]>>(async () => []),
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
  copyText: vi.fn(async (_text: string) => {}),
  readClipboardText: vi.fn(async () => null),
  parseRemoteInvokeError: (err: unknown) => ({ kind: null, message: String(err) }),
  repoStashList: vi.fn<(path: string) => Promise<StashEntry[]>>(async () => []),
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
  repoStashFiles: vi.fn<() => Promise<StashFileChange[]>>(async () => []),
  repoStashDiffFile: vi.fn(async () => null),
  repoStashRestoreFile: vi.fn(async () => {}),
  repoWorktrees: vi.fn<(path: string) => Promise<WorktreeInfo[]>>(async () => []),
  repoLogPage: vi.fn<
    (path: string, skip?: number, limit?: number, currentOnly?: boolean) => Promise<CommitLogPage>
  >(),
  repoCommitFiles: vi.fn<() => Promise<CommitFileChange[]>>(async () => []),
  repoCheckout: vi.fn<(path: string, branch: string) => Promise<void>>(async () => {}),
  repoCheckoutRemoteBranch: vi.fn(async (_path: string, _remote: string, local?: string) => local ?? 'feat'),
  repoCreateBranch: vi.fn(async () => {}),
  repoCheckoutCommit: vi.fn(async (_path: string, hash: string) => hash.slice(0, 7)),
  repoWatchStart: vi.fn(async () => {}),
  repoWatchStop: vi.fn(async () => {}),
  repoAutoFetchSetTargets: vi.fn(async () => {}),
  repoAutoFetchSetPaused: vi.fn(async () => {}),
  onRepoChanged: vi.fn<(handler: (payload: RepoChangedEvent) => void) => Promise<() => void>>(
    async () => () => {},
  ),
  onAutoFetchUpdated: vi.fn<
    (handler: (payload: AutoFetchUpdatedEvent) => void) => Promise<() => void>
  >(async () => () => {}),
  kvGet: vi.fn<(key: string) => Promise<{ value: string; isRaw: boolean } | null>>(async () => null),
  kvSet: vi.fn(async () => {}),
  setAppLocale: vi.fn(async () => {}),
  setTraySettingsAccelerator: vi.fn(async () => {}),
  onOpenSettings: vi.fn(async () => () => {}),
  onFlushDrafts: vi.fn<(_handler: () => void) => Promise<() => void>>(async () => () => {}),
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
  openInNativeIde: vi.fn(async () => null),
  runInspectProject: vi.fn(async (mainRepoPath: string, worktreePath: string) => ({
    mainRepoPath,
    worktreePath,
    profiles: [],
    primaryKind: null,
    nativeIde: null,
    suggestedSyncFiles: [],
  })),
  runListDevices: vi.fn(async () => []),
  runStart: vi.fn(async () => {
    throw new Error('mock')
  }),
  runStop: vi.fn(async () => false),
  runListSessions: vi.fn(async () => []),
  runGetLogs: vi.fn(async () => null),
  runRemoveSession: vi.fn(async () => true),
  runClearSessions: vi.fn(async () => 0),
  runStopDeviceApp: vi.fn(async () => {}),
  runShutdownEmulator: vi.fn(async () => {}),
  runSyncWorktreeFiles: vi.fn(async () => ({
    copied: [],
    skippedExisting: [],
    missingInMain: [],
  })),
  runCacheStats: vi.fn(async () => ({
    rootPath: '',
    totalBytes: 0,
    spmBytes: 0,
    derivedDataBytes: 0,
    cargoBytes: 0,
    derivedDataEntries: 0,
  })),
  runCacheClear: vi.fn(async () => 0),
  onRunEvent: vi.fn(async () => () => {}),
  onWebviewDragDrop: vi.fn(async () => () => {}),
  onCliOpenPaths: vi.fn(async () => () => {}),
  takePendingCliPaths: vi.fn(async () => []),
  repoClassifyPaths: vi.fn(async () => ({
    newRepos: [],
    existingRepos: [],
    nonGitDirs: [],
    ignoredFiles: [],
  })),
  repoImportBatch: vi.fn(async () => ({
    importedRepos: [],
    createdGroups: [],
    skippedExistingCount: 0,
    failed: [],
  })),
  cliToolStatus: vi.fn(async () => ({
    installed: false,
    installPath: null,
    managedByMonogit: false,
    inPath: false,
    appExecutable: '',
    recommendedPath: '/usr/local/bin/monogit',
    userFallbackPath: '~/.local/bin/monogit',
    pathExportHint: null,
  })),
  cliToolInstall: vi.fn(async () => ({
    status: {
      installed: true,
      installPath: '/usr/local/bin/monogit',
      managedByMonogit: true,
      inPath: true,
      appExecutable: '',
      recommendedPath: '/usr/local/bin/monogit',
      userFallbackPath: '~/.local/bin/monogit',
      pathExportHint: null,
    },
    permissionDenied: false,
    message: '',
  })),
  cliToolUninstall: vi.fn(async () => ({
    installed: false,
    installPath: null,
    managedByMonogit: false,
    inPath: false,
    appExecutable: '',
    recommendedPath: '/usr/local/bin/monogit',
    userFallbackPath: '~/.local/bin/monogit',
    pathExportHint: null,
  })),
  onUpdateProgress: vi.fn(async () => () => {}),
  onOpenUpdater: vi.fn(async () => () => {}),
  appCheckUpdate: vi.fn(async () => ({
    available: false,
    currentVersion: '0.4.2',
    latestVersion: '0.4.2',
    publishedAt: null,
    releaseUrl: 'https://github.com/lukepengdev/MonoGit/releases',
    downloadUrl: null,
    assetName: null,
    assetSize: null,
    mode: 'github-dmg',
    notes: { added: [], improved: [], fixed: [], raw: '' },
  })),
  appDownloadUpdate: vi.fn(async () => ({
    downloadedBytes: 0,
    totalBytes: null,
    percent: null,
    phase: 'ready',
  })),
  appCancelUpdateDownload: vi.fn(async () => {}),
  appInstallAndRelaunch: vi.fn(async () => ({
    mode: 'github-dmg',
    relaunched: false,
    openedInstallerPath: null,
  })),
  repoInteractiveRebase: vi.fn(async () => ({
    action: 'interactive-rebase',
    summary: '',
    hasConflicts: false,
    conflictedFiles: [],
    pendingCommit: false,
  })),
  repoWorktreeLock: vi.fn(async () => {}),
  repoWorktreeUnlock: vi.fn(async () => {}),
  repoWorktreeMergeAndCleanup: vi.fn(async () => ({
    mergeResult: {
      action: 'merge',
      summary: '',
      hasConflicts: false,
      conflictedFiles: [],
      pendingCommit: false,
    },
    mainBranch: 'main',
    sourceBranch: 'feat',
    worktreeRemoved: false,
    branchDeleted: false,
    branchDeleteError: null,
    freedCacheBytes: 0,
  })),
}))

vi.mock('@/lib/tauri', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/tauri')>()
  return {
    ...actual,
    ...tauriMocks,
  }
})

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

function makeStash(): StashEntry {
  return {
    reference: 'stash@{0}',
    index: 0,
    hash: makeHash(1),
    shortHash: '0000001',
    branch: 'main',
    message: 'selected',
    createdAt: 100,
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
    tauriMocks.onRepoChanged.mockImplementation(async () => () => {})
    tauriMocks.onAutoFetchUpdated.mockImplementation(async () => () => {})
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

  function workspace() {
    return vi.mocked(WorkspaceView).mock.lastCall![0]
  }

  async function switchRepo() {
    const second = { ...makeRepo(), id: 'repo-2', path: '/repos/Second', name: 'Second' }
    tauriMocks.openDirectoryDialog.mockResolvedValueOnce(second.path)
    tauriMocks.repoAdd.mockResolvedValueOnce(second)
    await act(async () => dom.dispatchWindowKeyDown({ key: 'o', metaKey: true }))
    expect(workspace().effectiveRepoPath).toBe(second.path)
  }

  async function renderFirstRepo() {
    tauriMocks.isTauriRuntime.mockReturnValue(true)
    tauriMocks.repoList.mockResolvedValue([makeRepo()])
    tauriMocks.repoLogPage.mockResolvedValue({ commits: [], hasMore: false, nextSkip: 0 })
    tauriMocks.repoStatus.mockImplementation(async (path) =>
      makeStatus(path === makeRepo().path ? 'first-branch' : 'second-branch'),
    )
    await act(async () => root!.render(createElement(App)))
  }

  it('does not overwrite drafts before startup has read SQLite, including strict effect cleanup', async () => {
    const repo = makeRepo()
    const saved = JSON.stringify({ [repo.path]: { text: 'draft from SQLite', updatedAt: 20 } })
    let finish!: (entry: { value: string; isRaw: boolean }) => void
    const pending = new Promise<{ value: string; isRaw: boolean }>((resolve) => { finish = resolve })
    tauriMocks.isTauriRuntime.mockReturnValue(true)
    tauriMocks.repoList.mockResolvedValue([repo])
    tauriMocks.repoLogPage.mockResolvedValue({ commits: [], hasMore: false, nextSkip: 0 })
    tauriMocks.repoStatus.mockResolvedValue(makeStatus('main'))
    tauriMocks.kvGet.mockImplementation(async (key) => key === COMMIT_DRAFTS_KV_KEY ? pending : null)
    await act(async () => root!.render(createElement(StrictMode, null, createElement(App))))
    const flush = tauriMocks.onFlushDrafts.mock.lastCall![0]
    act(flush)
    expect(tauriMocks.kvSet).not.toHaveBeenCalledWith(COMMIT_DRAFTS_KV_KEY, '{}', true)
    expect(localStorage.getItem(COMMIT_DRAFTS_STORAGE_KEY)).toBeNull()
    await act(async () => finish({ value: saved, isRaw: true }))
    expect(workspace().initialCommitDraft).toBe('draft from SQLite')
    expect(localStorage.getItem(COMMIT_DRAFTS_STORAGE_KEY)).toBe(saved)
    act(flush)
    expect(tauriMocks.kvSet).toHaveBeenCalledWith(COMMIT_DRAFTS_KV_KEY, saved, true)
  })

  it('keeps edits locally if startup cannot read the saved drafts', async () => {
    tauriMocks.kvGet.mockImplementation(async (key) => {
      if (key === COMMIT_DRAFTS_KV_KEY) throw new Error('database busy')
      return null
    })
    await renderFirstRepo()
    const path = makeRepo().path
    act(() => workspace().onCommitDraftChange!(path, 'new draft'))
    act(tauriMocks.onFlushDrafts.mock.lastCall![0])
    const saved = JSON.parse(localStorage.getItem(COMMIT_DRAFTS_STORAGE_KEY)!)
    expect(saved[path].text).toBe('new draft')
    expect(tauriMocks.kvSet).not.toHaveBeenCalledWith(COMMIT_DRAFTS_KV_KEY, expect.anything(), true)
  })

  it('never renders the previous stash files under a newly selected stash', async () => {
    const first = makeStash()
    const second = { ...first, reference: 'stash@{1}', index: 1, hash: makeHash(2) }
    const file = { path: 'first.txt', origPath: null, status: 'M', additions: 1, deletions: 0, isUntracked: false }
    tauriMocks.repoStashList.mockResolvedValueOnce([first, second])
    tauriMocks.repoStashFiles.mockResolvedValueOnce([file]).mockResolvedValueOnce([])
    await renderFirstRepo()
    await act(async () => workspace().onInspectLatestStash())
    const review = vi.mocked(StashDedicatedReviewView)
    expect(review.mock.lastCall![0].stashFiles).toEqual([file])
    await act(async () => review.mock.lastCall![0].onSelectStash(second))
    const renders = review.mock.calls.filter(([props]) => props.entry.hash === second.hash)
    expect(renders.length).toBeGreaterThan(0)
    for (const [props] of renders) expect(props.stashFiles).toEqual([])
  })

  it('does not retain the previous main worktree while the next repository loads', async () => {
    tauriMocks.repoWorktrees
      .mockResolvedValueOnce([makeWorktree()])
      .mockReturnValueOnce(new Promise(() => {}))
    await renderFirstRepo()
    expect(workspace().mainRepoPath).toBe(makeRepo().path)
    await switchRepo()
    expect(workspace().mainRepoPath).toBe('/repos/Second')
    expect(workspace().worktrees).toEqual([])
  })

  it('passes the confirmed branch when a batch push leaves the queue', async () => {
    await renderFirstRepo()
    const repo = makeRepo()
    tauriMocks.repoRemotes.mockResolvedValueOnce([{
      name: 'origin', fetchUrl: '/tmp/remote', pushUrl: null, protocol: 'file',
      host: null, webUrl: null, isDefault: true, trackedBranchCount: 1,
    }])
    tauriMocks.repoPush.mockResolvedValueOnce({ action: 'push', summary: 'ok' })
    const { onPushRepo } = vi.mocked(BatchPushDialog).mock.lastCall![0]
    await onPushRepo(repo, {
      repo, kind: 'ready', configuredRemotes: [], hasLocalChanges: false,
      summary: {
        path: repo.path, branch: 'confirmed', isDetached: false, upstream: 'origin/confirmed',
        ahead: 1, behind: 0, changeCount: 0, lastCommitAt: 1, hasRemote: true, error: null,
      },
    })
    expect(tauriMocks.repoPush).toHaveBeenCalledWith(repo.path, {
      expectedBranch: 'confirmed', auth: null,
    })
  })

  it('copies full values and places the branch menu inside the viewport', async () => {
    await renderFirstRepo()
    const hash = makeHash(77)
    const branch = makeBranch({ name: 'topic' })
    const trigger = document.createElement('button')
    await act(async () => {
      workspace().onCopyHash(hash)
      workspace().onCopyPath(' src/中文.txt')
      workspace().onOpenBranchMenu(branch, window.innerWidth, 0, trigger)
    })
    const props = vi.mocked(GitContextMenu).mock.lastCall![0]
    expect(props.menu).toEqual({
      kind: 'branch', branch, left: window.innerWidth - 268 - 8, top: 8, triggerEl: trigger,
    })
    await act(async () => props.onCopyBranchName(branch.name))
    expect(tauriMocks.copyText.mock.calls).toEqual([[hash], [' src/中文.txt'], ['topic']])
  })

  it.each(['fetch', 'pull', 'push'] as const)(
    'keeps the active repository when a previous %s finishes',
    async (action) => {
      await renderFirstRepo()
      const command = { fetch: tauriMocks.repoFetch, pull: tauriMocks.repoPull, push: tauriMocks.repoPush }[action]
      let finish!: (result: SyncResult) => void
      command.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
      const { onConfirm } = vi.mocked(SyncConfirmDialog).mock.lastCall![0]
      act(() => onConfirm(action, undefined, false, action === 'push' ? ['origin'] : undefined))
      expect(command).toHaveBeenCalledTimes(1)
      await switchRepo()
      expect(workspace().status?.branch).toBe('second-branch')
      await act(async () => finish({ action, summary: 'done' }))
      expect(workspace().status?.branch).toBe('second-branch')
      expect(tauriMocks.repoLogPage).toHaveBeenCalledTimes(2)
      expect(tauriMocks.repoBranches).toHaveBeenCalledTimes(2)
    },
  )

  it('does not reuse a previous diff while the whitespace setting is being refreshed', async () => {
    const status = makeStatus('main')
    status.unstaged = [{ path: 'app.ts', origPath: null, status: 'M', staged: false }]
    tauriMocks.repoStatus.mockResolvedValueOnce(status)
    tauriMocks.repoDiffFile
      .mockResolvedValueOnce({ path: 'app.ts', staged: false } as FileDiff)
      .mockReturnValueOnce(new Promise(() => {}))
    await renderFirstRepo()
    expect(workspace().activeDiff?.path).toBe('app.ts')
    act(() => workspace().onDiffIgnoreWhitespaceChange!(true))
    expect(workspace().loadingDiff).toBe(true)
    act(() => workspace().onOpenChangesReview!('single'))
    expect(vi.mocked(ChangesDedicatedReviewView).mock.lastCall![0].seedDiff).toBeNull()
  })

  it('sends the selected remote branch to merge even when its short name is also local', async () => {
    const remote = makeBranch({ name: 'origin/topic', isRemote: true, remoteName: 'origin' })
    tauriMocks.repoBranches.mockResolvedValueOnce([makeBranch({ name: remote.name }), remote])
    await renderFirstRepo()
    act(() => workspace().onOpenBranchMenu(remote, 50, 50, null))
    const merge = findButtonByText(document.body, '合并到')
    expect(merge).not.toBeNull()
    act(() => clickButton(merge!))
    expect(vi.mocked(MergeDialog).mock.lastCall![0].initialTarget).toMatchObject({
      kind: 'branch', ref: 'refs/remotes/origin/topic', displayName: 'origin/topic',
    })
  })

  it('keeps a local branch named refs/tags/demo distinct from the tag in the merge menu', async () => {
    const local = makeBranch({ name: 'refs/tags/demo' })
    tauriMocks.repoBranches.mockResolvedValueOnce([local])
    await renderFirstRepo()
    act(() => workspace().onOpenBranchMenu(local, 50, 50, null))
    const merge = findButtonByText(document.body, '合并到')
    expect(merge).not.toBeNull()
    act(() => clickButton(merge!))
    expect(vi.mocked(MergeDialog).mock.lastCall![0].initialTarget).toMatchObject({
      kind: 'branch', ref: 'refs/heads/refs/tags/demo', displayName: 'refs/tags/demo',
    })
  })

  it('keeps a whitespace-only filename when stashing a selected file', async () => {
    await renderFirstRepo()
    await act(async () => workspace().onRequestStashPaths!([' ']))
    const dialog = findDialogByTitle('储藏指定文件')
    expect(dialog).not.toBeNull()
    await act(async () => clickButton(findButtonByText(dialog!, '储藏此文件')!))
    expect(tauriMocks.repoStashPush).toHaveBeenCalledWith(
      makeRepo().path,
      expect.objectContaining({ paths: [' '] }),
    )
  })

  it('drops the confirmed stash when its reference still matches', async () => {
    const selected = makeStash()
    tauriMocks.repoStashList.mockResolvedValueOnce([selected]).mockResolvedValueOnce([selected])
    await renderFirstRepo()
    const { onRequestDropStash } = vi.mocked(GitContextMenu).mock.lastCall![0]
    act(() => onRequestDropStash!(selected))
    await act(async () => workspace().onConfirmDropStash())
    expect(tauriMocks.repoStashDrop).toHaveBeenCalledWith(makeRepo().path, selected.reference)
    expect(workspace().pendingDropStash).toBeNull()
    expect(workspace().stashes).toEqual([])
  })

  it('never drops a different stash that reused the confirmed reference', async () => {
    const selected = makeStash()
    tauriMocks.repoStashList.mockResolvedValueOnce([selected])
    await renderFirstRepo()
    const { onRequestDropStash } = vi.mocked(GitContextMenu).mock.lastCall![0]
    act(() => onRequestDropStash!(selected))
    expect(workspace().pendingDropStash?.hash).toBe(selected.hash)
    tauriMocks.repoStashList.mockResolvedValueOnce([{ ...selected, hash: makeHash(2) }])
    await act(async () => workspace().onConfirmDropStash())
    expect(tauriMocks.repoStashDrop).not.toHaveBeenCalled()
  })

  it('does not switch the open review to a replacement at the same stash index', async () => {
    const selected = makeStash()
    tauriMocks.repoStashList.mockResolvedValueOnce([selected])
    await renderFirstRepo()
    await act(async () => workspace().onInspectLatestStash())
    expect(tauriMocks.repoStashFiles).toHaveBeenCalledTimes(1)
    tauriMocks.repoStashList.mockResolvedValueOnce([{ ...selected, hash: makeHash(2) }])
    const notify = tauriMocks.onRepoChanged.mock.calls[0][0]
    await act(async () => notify({ path: makeRepo().path, kind: 'modify' }))
    expect(tauriMocks.repoStashFiles).toHaveBeenCalledTimes(1)
  })

  it('invalidates diffs, commit files and pending pagination when switching repositories', async () => {
    tauriMocks.isTauriRuntime.mockReturnValue(true)
    tauriMocks.repoList.mockResolvedValue([makeRepo()])
    const status = makeStatus('old')
    status.unstaged = [{ path: 'old.txt', origPath: null, status: 'M', staged: false }]
    tauriMocks.repoStatus.mockResolvedValueOnce(status).mockReturnValueOnce(new Promise(() => {}))
    let finishDiff!: (diff: FileDiff) => void
    let finishFiles!: (files: CommitFileChange[]) => void
    tauriMocks.repoDiffFile.mockReturnValueOnce(new Promise((resolve) => { finishDiff = resolve }))
    tauriMocks.repoCommitFiles.mockReturnValueOnce(new Promise((resolve) => { finishFiles = resolve }))
    tauriMocks.repoLogPage
      .mockResolvedValueOnce({
        commits: [makeCommit(makeHash(1), 'old commit', [{ name: 'old', kind: 'head' }])],
        hasMore: true,
        nextSkip: 1,
      })
      .mockReturnValueOnce(new Promise(() => {}))
      .mockResolvedValueOnce({ commits: [], hasMore: false, nextSkip: 0 })
    await act(async () => root!.render(createElement(App)))
    act(() => workspace().onLoadMoreHistory())
    expect(workspace()).toMatchObject({
      loadingDiff: true,
      loadingCommitFiles: true,
      loadingMoreHistory: true,
    })
    await switchRepo()
    expect(workspace()).toMatchObject({
      loadingDiff: false,
      loadingCommitFiles: false,
      loadingMoreHistory: false,
    })
    await act(async () => {
      finishDiff({ path: 'old.txt' } as FileDiff)
      finishFiles([{ path: 'old.txt', origPath: null, status: 'M', additions: 1, deletions: 1 }])
    })
    expect(workspace().activeDiff).toBeNull()
    expect(workspace().commitFiles).toEqual([])
    expect(workspace().loadingMoreHistory).toBe(false)
  })

  it('finishes the initial loading state when a watcher refresh overtakes it', async () => {
    let finish!: (status: RepoStatus) => void
    tauriMocks.isTauriRuntime.mockReturnValue(true)
    tauriMocks.repoList.mockResolvedValue([makeRepo()])
    tauriMocks.repoLogPage.mockResolvedValue({ commits: [], hasMore: false, nextSkip: 0 })
    tauriMocks.repoStatus
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
      .mockResolvedValue(makeStatus('fresh'))
    await act(async () => root!.render(createElement(App)))
    expect(workspace().loadingStatus).toBe(true)

    const notify = tauriMocks.onRepoChanged.mock.calls[0][0]
    await act(async () => notify({ path: makeRepo().path, kind: 'modify' }))
    await act(async () => finish(makeStatus('old')))
    expect(workspace().status?.branch).toBe('fresh')
    expect(workspace().loadingStatus).toBe(false)
  })

  it.each([false, true])('keeps the active repo after a delayed commit (amend=%s)', async (amend) => {
    tauriMocks.isTauriRuntime.mockReturnValue(true)
    const first = makeRepo()
    tauriMocks.repoList.mockResolvedValue([first])
    tauriMocks.repoLogPage.mockResolvedValue({ commits: [], hasMore: false, nextSkip: 0 })
    tauriMocks.repoStatus.mockImplementation(async (path) =>
      makeStatus(path === first.path ? 'first-branch' : 'second-branch'),
    )
    let finish!: (result: CommitResult) => void
    const command = amend ? tauriMocks.repoCommitAmend : tauriMocks.repoCommit
    command.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    await act(async () => root!.render(createElement(App)))
    const submit = amend ? workspace().onAmendCommit! : workspace().onCommit
    let pending!: Promise<boolean>
    act(() => { pending = submit('test commit') })
    expect(command).toHaveBeenCalledWith(first.path, 'test commit', false)

    await switchRepo()
    expect(workspace().status?.branch).toBe('second-branch')

    await act(async () => {
      finish({ hash: makeHash(1), branch: 'first-branch' })
      await pending
    })
    expect(workspace().status?.branch).toBe('second-branch')
    expect(tauriMocks.repoLogPage).toHaveBeenCalledTimes(2)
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

  it('skips history and ref reloads for scoped worktree-only watcher events', async () => {
    let repoChangedListener: ((payload: RepoChangedEvent) => void) | null = null
    tauriMocks.isTauriRuntime.mockReturnValue(true)
    tauriMocks.onRepoChanged.mockImplementation(async (cb) => {
      repoChangedListener = cb
      return () => {
        repoChangedListener = null
      }
    })

    const headHash = makeHash(1)
    tauriMocks.repoList.mockResolvedValue([makeRepo()])
    tauriMocks.repoStatus.mockResolvedValue(makeStatus('main'))
    tauriMocks.repoBranches.mockResolvedValue([
      makeBranch({ name: 'main', isCurrent: true, commitHash: headHash.slice(-7) }),
    ])
    tauriMocks.repoWorktrees.mockResolvedValue([])
    tauriMocks.repoLogPage.mockResolvedValue({
      commits: [makeCommit(headHash, 'init', [{ name: 'main', kind: 'head' }])],
      hasMore: false,
      nextSkip: 1,
    })

    await act(async () => {
      root!.render(createElement(App))
      await flushAsync()
    })
    await act(async () => {
      dom.dispatchWindowKeyDown({ key: '2', metaKey: true })
      await flushAsync()
    })

    tauriMocks.repoStatus.mockClear()
    tauriMocks.repoLogPage.mockClear()
    tauriMocks.repoBranches.mockClear()
    tauriMocks.repoTags.mockClear()
    tauriMocks.repoRemotes.mockClear()
    tauriMocks.repoStashList.mockClear()
    tauriMocks.repoWorktrees.mockClear()

    await act(async () => {
      repoChangedListener!({
        path: '/repos/MonoGit',
        kind: 'fs',
        scopes: ['worktree'],
      })
      await flushAsync()
    })

    expect(tauriMocks.repoStatus).toHaveBeenCalledTimes(1)
    expect(tauriMocks.repoLogPage).not.toHaveBeenCalled()
    expect(tauriMocks.repoBranches).not.toHaveBeenCalled()
    expect(tauriMocks.repoTags).not.toHaveBeenCalled()
    expect(tauriMocks.repoRemotes).not.toHaveBeenCalled()
    expect(tauriMocks.repoStashList).not.toHaveBeenCalled()
    expect(tauriMocks.repoWorktrees).not.toHaveBeenCalled()
  })

  it('marks history dirty on scoped refs events while on changes view and refreshes immediately when switching to history', async () => {
    let repoChangedListener: ((payload: RepoChangedEvent) => void) | null = null
    tauriMocks.isTauriRuntime.mockReturnValue(true)
    tauriMocks.onRepoChanged.mockImplementation(async (cb) => {
      repoChangedListener = cb
      return () => {
        repoChangedListener = null
      }
    })

    const initialHash = makeHash(1)
    const externalCommitHash = makeHash(2)
    let commitsPayload = [makeCommit(initialHash, 'init', [{ name: 'main', kind: 'head' }])]

    tauriMocks.repoList.mockResolvedValue([makeRepo()])
    tauriMocks.repoStatus.mockResolvedValue(makeStatus('main'))
    tauriMocks.repoBranches.mockResolvedValue([
      makeBranch({ name: 'main', isCurrent: true, commitHash: initialHash.slice(-7) }),
    ])
    tauriMocks.repoWorktrees.mockResolvedValue([])
    tauriMocks.repoLogPage.mockImplementation(async () => ({
      commits: commitsPayload,
      hasMore: false,
      nextSkip: commitsPayload.length,
    }))

    await act(async () => {
      root!.render(createElement(App))
      await flushAsync()
    })

    expect(workspace().activeView).toBe('changes')
    tauriMocks.repoLogPage.mockClear()
    tauriMocks.repoStatus.mockClear()
    tauriMocks.repoBranches.mockClear()

    // External commit arrives while user is still on Changes view
    commitsPayload = [
      makeCommit(externalCommitHash, 'feat: external commit', [{ name: 'main', kind: 'head' }]),
      makeCommit(initialHash, 'init'),
    ]
    await act(async () => {
      repoChangedListener!({
        path: '/repos/MonoGit',
        kind: 'fs',
        scopes: ['refs'],
      })
      await flushAsync()
    })

    expect(tauriMocks.repoStatus).toHaveBeenCalledTimes(1)
    expect(tauriMocks.repoBranches).toHaveBeenCalledTimes(1)
    expect(tauriMocks.repoLogPage).not.toHaveBeenCalled()

    // Switching to History view catches up immediately without waiting for another event
    await act(async () => {
      dom.dispatchWindowKeyDown({ key: '2', metaKey: true })
      await flushAsync()
    })

    expect(tauriMocks.repoLogPage).toHaveBeenCalledTimes(1)
    expect(workspace().commits[0]?.hash).toBe(externalCommitHash)
  })

  it('refreshes active repository refs, history, and summaries on onAutoFetchUpdated', async () => {
    let autoFetchListener: ((payload: AutoFetchUpdatedEvent) => void) | null = null
    tauriMocks.isTauriRuntime.mockReturnValue(true)
    tauriMocks.onAutoFetchUpdated.mockImplementation(async (cb) => {
      autoFetchListener = cb
      return () => {
        autoFetchListener = null
      }
    })

    const headHash = makeHash(1)
    tauriMocks.repoList.mockResolvedValue([makeRepo()])
    tauriMocks.repoStatus.mockResolvedValue(makeStatus('main'))
    tauriMocks.repoBranches.mockResolvedValue([
      makeBranch({ name: 'main', isCurrent: true, commitHash: headHash.slice(-7) }),
    ])
    tauriMocks.repoWorktrees.mockResolvedValue([])
    tauriMocks.repoLogPage.mockResolvedValue({
      commits: [makeCommit(headHash, 'init', [{ name: 'main', kind: 'head' }])],
      hasMore: false,
      nextSkip: 1,
    })

    await act(async () => {
      root!.render(createElement(App))
      await flushAsync()
    })
    await act(async () => {
      dom.dispatchWindowKeyDown({ key: '2', metaKey: true })
      await flushAsync()
    })

    tauriMocks.repoStatus.mockClear()
    tauriMocks.repoBranches.mockClear()
    tauriMocks.repoTags.mockClear()
    tauriMocks.repoRemotes.mockClear()
    tauriMocks.repoLogPage.mockClear()
    tauriMocks.repoStatusSummary.mockClear()

    expect(autoFetchListener).not.toBeNull()
    await act(async () => {
      autoFetchListener!({
        changedPaths: ['/repos/MonoGit'],
        fetchedCount: 1,
      })
      await flushAsync()
    })

    expect(tauriMocks.repoStatusSummary).toHaveBeenCalledWith(['/repos/MonoGit'])
    expect(tauriMocks.repoStatus).toHaveBeenCalledTimes(1)
    expect(tauriMocks.repoBranches).toHaveBeenCalledTimes(1)
    expect(tauriMocks.repoTags).toHaveBeenCalledTimes(1)
    expect(tauriMocks.repoRemotes).toHaveBeenCalledTimes(1)
    expect(tauriMocks.repoLogPage).toHaveBeenCalledTimes(1)
  })

  it('preserves cached ahead badge, sidebar data, and status synchronously when switching back between tabs while revalidation is pending', async () => {
    const repoA: RepoRecord = { ...makeRepo(), id: 'repo-a', path: '/repos/Alpha', name: 'Alpha' }
    const repoB: RepoRecord = { ...makeRepo(), id: 'repo-b', path: '/repos/Beta', name: 'Beta' }
    const commitA = makeCommit(makeHash(1), 'feat: unpushed A', [{ name: 'main', kind: 'head' }])
    const commitB = makeCommit(makeHash(2), 'chore: clean B', [{ name: 'main', kind: 'head' }])

    tauriMocks.isTauriRuntime.mockReturnValue(true)
    tauriMocks.repoList.mockResolvedValue([repoA, repoB])
    tauriMocks.kvGet.mockImplementation(async (key) =>
      key === 'workspace.openTabs'
        ? {
            value: JSON.stringify({ openIds: ['repo-a', 'repo-b'], activeId: 'repo-a' }),
            isRaw: true,
          }
        : null,
    )
    tauriMocks.repoStatus.mockImplementation(async (path) => ({
      ...makeStatus('main'),
      upstream: path === repoA.path ? 'origin/main' : null,
      ahead: path === repoA.path ? 3 : 0,
      headCommit: {
        hash: path === repoA.path ? commitA.hash : commitB.hash,
        shortHash: path === repoA.path ? commitA.shortHash : commitB.shortHash,
        subject: path === repoA.path ? commitA.subject : commitB.subject,
        body: '',
        parentCount: 0,
        isMerge: false,
        isPushed: path !== repoA.path,
      },
    }))
    tauriMocks.repoBranches.mockImplementation(async (path) => [
      makeBranch({ name: path === repoA.path ? 'main' : 'beta-main', isCurrent: true }),
    ])
    tauriMocks.repoTags.mockImplementation(async (path) =>
      path === repoA.path
        ? [
            {
              name: 'v1.0.0',
              commitHash: commitA.hash,
              shortHash: commitA.shortHash,
              isAnnotated: false,
              message: '',
              taggerName: 'Dawn',
              createdAt: 100,
            },
          ]
        : [],
    )
    tauriMocks.repoRemotes.mockImplementation(async (path) =>
      path === repoA.path
        ? [
            {
              name: 'origin',
              fetchUrl: 'https://github.com/org/alpha.git',
              pushUrl: null,
              protocol: 'https',
              host: 'github.com',
              webUrl: 'https://github.com/org/alpha',
              isDefault: true,
              trackedBranchCount: 1,
            },
          ]
        : [],
    )
    tauriMocks.repoStashList.mockImplementation(async (path) =>
      path === repoA.path ? [makeStash()] : [],
    )
    tauriMocks.repoLogPage.mockImplementation(async (path) => ({
      commits: [path === repoA.path ? commitA : commitB],
      hasMore: false,
      nextSkip: 1,
    }))

    await act(async () => {
      root!.render(createElement(App))
      await flushAsync()
    })

    expect(workspace().effectiveRepoPath).toBe(repoA.path)
    const pushBtnInitial = container.querySelector('[aria-label="推送"]')
    expect(pushBtnInitial?.textContent).toContain('↑3')

    const tabButtons = () =>
      Array.from(container.querySelectorAll('button')).filter(
        (btn) => btn.getAttribute('role') === 'tab',
      )
    const betaTab = tabButtons().find((btn) => (btn.textContent ?? '').includes('Beta'))
    expect(betaTab).toBeDefined()

    // Warm up Beta
    await act(async () => {
      clickButton(betaTab!)
      await flushAsync()
    })
    expect(workspace().effectiveRepoPath).toBe(repoB.path)
    expect(container.querySelector('[aria-label="推送"]')?.textContent).not.toContain('↑')

    // Switch back to Alpha while all Alpha revalidation IPCs remain unresolved
    let resolvePendingStatus!: (s: RepoStatus) => void
    tauriMocks.repoStatus.mockImplementationOnce(
      () => new Promise((resolve) => { resolvePendingStatus = resolve }),
    )
    tauriMocks.repoBranches.mockImplementationOnce(() => new Promise(() => {}))
    tauriMocks.repoTags.mockImplementationOnce(() => new Promise(() => {}))
    tauriMocks.repoRemotes.mockImplementationOnce(() => new Promise(() => {}))
    tauriMocks.repoStashList.mockImplementationOnce(() => new Promise(() => {}))
    tauriMocks.repoGitConfigGet.mockImplementationOnce(() => new Promise(() => {}))
    tauriMocks.repoLogPage.mockImplementationOnce(() => new Promise(() => {}))

    vi.mocked(WorkspaceView).mockClear()

    const alphaTab = tabButtons().find((btn) => (btn.textContent ?? '').includes('Alpha'))
    expect(alphaTab).toBeDefined()

    await act(async () => {
      clickButton(alphaTab!)
      await Promise.resolve()
    })

    // Zero cross-repo intermediate frames: every WorkspaceView render for Alpha sees Alpha's cached snapshot
    const workspaceCalls = vi.mocked(WorkspaceView).mock.calls
    expect(workspaceCalls.length).toBeGreaterThan(0)
    for (const [props] of workspaceCalls) {
      expect(props.effectiveRepoPath).toBe(repoA.path)
      expect(props.status?.ahead).toBe(3)
      expect(props.loadingStatus).toBe(false)
      expect(props.branches.map((b) => b.name)).toEqual(['main'])
      expect((props.tags ?? []).map((t) => t.name)).toEqual(['v1.0.0'])
      expect((props.remotes ?? []).map((r) => r.name)).toEqual(['origin'])
      expect(props.stashes).toHaveLength(1)
    }

    // TopBar push badge & Sidebar never flash empty or loading while revalidation is pending
    const pushBtnWhilePending = container.querySelector('[aria-label="推送"]')
    expect(pushBtnWhilePending?.textContent).toContain('↑3')
    const sidebarText = container.querySelector('aside')?.textContent ?? ''
    expect(sidebarText).not.toContain('暂无分支')
    expect(sidebarText).not.toContain('正在读取 Git 配置')
    expect(sidebarText).toContain('v1.0.0')
    expect(sidebarText).toContain('origin')

    // Clean up pending status promise
    await act(async () => {
      resolvePendingStatus({
        ...makeStatus('main'),
        upstream: 'origin/main',
        ahead: 3,
      })
      await flushAsync()
    })
  })

  it('uses cached summary ahead/behind badges and suppresses false empty-branch flash on cold first-time tab switch', async () => {
    const repoA: RepoRecord = { ...makeRepo(), id: 'repo-a', path: '/repos/Alpha', name: 'Alpha' }
    const repoB: RepoRecord = { ...makeRepo(), id: 'repo-b', path: '/repos/Beta', name: 'Beta' }

    tauriMocks.isTauriRuntime.mockReturnValue(true)
    tauriMocks.repoList.mockResolvedValue([repoA, repoB])
    tauriMocks.kvGet.mockImplementation(async (key) =>
      key === 'workspace.openTabs'
        ? {
            value: JSON.stringify({ openIds: ['repo-a', 'repo-b'], activeId: 'repo-a' }),
            isRaw: true,
          }
        : null,
    )
    tauriMocks.repoStatusSummary.mockResolvedValue([
      {
        path: repoB.path,
        branch: 'main',
        isDetached: false,
        upstream: 'origin/main',
        ahead: 2,
        behind: 1,
        changeCount: 0,
        lastCommitAt: 1760000000,
        hasRemote: true,
        error: null,
      },
    ])
    tauriMocks.repoStatus.mockImplementation(async (path) => {
      if (path === repoB.path) {
        return new Promise(() => {})
      }
      return makeStatus('main')
    })
    tauriMocks.repoBranches.mockImplementation(async (path) => {
      if (path === repoB.path) {
        return new Promise(() => {})
      }
      return [makeBranch({ name: 'main', isCurrent: true })]
    })
    tauriMocks.repoLogPage.mockResolvedValue({ commits: [], hasMore: false, nextSkip: 0 })

    await act(async () => {
      root!.render(createElement(App))
      await flushAsync()
    })

    const betaTab = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.getAttribute('role') === 'tab' && (btn.textContent ?? '').includes('Beta'),
    )
    expect(betaTab).toBeDefined()

    await act(async () => {
      clickButton(betaTab!)
      await Promise.resolve()
    })

    const pushBtn = container.querySelector('[aria-label="推送"]')
    const pullBtn = container.querySelector('[aria-label="拉取"]')
    expect(pushBtn?.textContent).toContain('↑2')
    expect(pullBtn?.textContent).toContain('↓1')
    const sidebarText = container.querySelector('aside')?.textContent ?? ''
    expect(sidebarText).not.toContain('暂无分支')
    expect(workspace().summaryChangeCount).toBe(0)
  })

  it('keeps two clean/empty repositories stable without resetting status, branches, or git config when switching back and forth', async () => {
    const repoA: RepoRecord = { ...makeRepo(), id: 'repo-a', path: '/repos/EmptyA', name: 'EmptyA' }
    const repoB: RepoRecord = { ...makeRepo(), id: 'repo-b', path: '/repos/EmptyB', name: 'EmptyB' }

    tauriMocks.isTauriRuntime.mockReturnValue(true)
    tauriMocks.repoList.mockResolvedValue([repoA, repoB])
    tauriMocks.kvGet.mockImplementation(async (key) =>
      key === 'workspace.openTabs'
        ? {
            value: JSON.stringify({ openIds: ['repo-a', 'repo-b'], activeId: 'repo-a' }),
            isRaw: true,
          }
        : null,
    )
    tauriMocks.repoStatus.mockImplementation(async () => makeStatus('main'))
    tauriMocks.repoBranches.mockImplementation(async () => [
      makeBranch({ name: 'main', isCurrent: true }),
    ])
    tauriMocks.repoLogPage.mockResolvedValue({ commits: [], hasMore: false, nextSkip: 0 })

    await act(async () => {
      root!.render(createElement(App))
      await flushAsync()
    })

    const clickTabByName = async (name: string) => {
      const btn = Array.from(container.querySelectorAll('button')).find(
        (el) => el.getAttribute('role') === 'tab' && (el.textContent ?? '').includes(name),
      )
      expect(btn).toBeDefined()
      await act(async () => {
        clickButton(btn!)
        await flushAsync()
      })
    }

    // Warm up EmptyB
    await clickTabByName('EmptyB')
    expect(workspace().effectiveRepoPath).toBe(repoB.path)

    // Switch back and forth with spy cleared; every render must keep non-null status & branches without loading flash
    vi.mocked(WorkspaceView).mockClear()
    await clickTabByName('EmptyA')
    await clickTabByName('EmptyB')
    await clickTabByName('EmptyA')

    for (const [props] of vi.mocked(WorkspaceView).mock.calls) {
      expect(props.status).not.toBeNull()
      expect(props.loadingStatus).toBe(false)
      expect(props.branches.length).toBeGreaterThan(0)
    }
    expect(container.querySelector('aside')?.textContent ?? '').not.toContain('正在读取 Git 配置')
  })
})
