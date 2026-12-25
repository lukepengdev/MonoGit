import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import {
  ArrowLeft,
  Check,
  Copy,
  CornerUpLeft,
  ExternalLink,
  FolderOpen,
  GitCommitHorizontal,
  History,
  RotateCcw,
  UserCheck,
  X,
} from 'lucide-react'
import {
  Button,
  ConfirmDialog,
  EmptyState,
  Kbd,
  Tooltip,
  hasOpenDialog,
  useToast,
} from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import { useShortcuts } from '@/lib/shortcuts'
import {
  formatInvokeError,
  repoCommitDetail,
  repoCommitDiffFile,
  repoFileAtCommit,
  repoFileBlame,
  repoFileHistory,
  repoRestoreFileFromCommit,
  type FileBlameResult,
  type FileDiff,
  type FileHistoryEntry,
  type FileSnapshotResult,
} from '@/lib/tauri'
import { codeRowHeight, useTheme } from '@/lib/theme'
import { cn } from '@/lib/utils'
import {
  blameAgeTierColorVar,
  buildBlameRows,
  popBlameTraceFrame,
  pushBlameTraceFrame,
  resolveParentTraceTarget,
  type BlameAgeTier,
  type BlameRow,
  type BlameTraceFrame,
} from './blame-helpers'
import { formatCompactCommitDate, formatRelativeTime } from './commit-graph'
import { buildSplitRows, buildUnifiedRows } from './diff-helpers'
import {
  HunkHeaderText,
  SplitLineRow,
  STATUS_BADGE_CLASSES,
  UnifiedLineRow,
  renderCodeContent,
  useSyncedCodeScroll,
} from './diff-rows'
import type { DiffViewMode } from './DiffViewerPane'
import {
  formatFileByteSize,
  formatFileHistoryPath,
  splitSnapshotLines,
  stepFileHistoryIndex,
  type FileHistoryDisplayMode,
  type FileHistoryRightMode,
} from './file-history-helpers'
import { detectLanguage } from './syntax'

const FILE_HISTORY_PAGE_SIZE = 100
const BLAME_LEGEND_TIERS: readonly BlameAgeTier[] = [0, 1, 2, 3]
const MAX_DIFF_CACHE_ENTRIES = 16
const MAX_SNAPSHOT_CACHE_ENTRIES = 6

function setBoundedMapEntry<K, V>(
  prev: Map<K, V>,
  key: K,
  value: V,
  maxSize: number,
): Map<K, V> {
  const next = new Map(prev)
  next.delete(key)
  next.set(key, value)
  while (next.size > maxSize) {
    const oldestKey = next.keys().next().value
    if (oldestKey === undefined) break
    next.delete(oldestKey)
  }
  return next
}

export interface FileHistoryDedicatedViewProps {
  repoPath: string
  filePath: string
  initialMode: FileHistoryDisplayMode
  initialRev?: string | null
  diffMode: DiffViewMode
  isVisible: boolean
  mutating?: boolean
  refreshToken?: number
  onDiffModeChange: (mode: DiffViewMode) => void
  onClose: () => void
  onInspectCommit: (hash: string) => void
  onFileRestored?: () => void
  onCopyHash: (hash: string) => void
  onCopyPath: (path: string) => void
  onRevealPath: (path: string) => void
}

type DiffCacheEntry =
  | { status: 'loading' }
  | { status: 'ready'; diff: FileDiff }
  | { status: 'error'; message: string }

type SnapshotCacheEntry =
  | { status: 'loading' }
  | { status: 'ready'; snapshot: FileSnapshotResult }
  | { status: 'error'; message: string }

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  return (
    ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) ||
    target.closest('[role="menu"]') !== null
  )
}

/**
 * 单文件历史（--follow 重命名轨迹）与逐行追溯（Blame）全幅专职审阅视图：
 * - 覆盖左侧栏与主内容顶栏，仅保留顶部 44px 仓库标签栏，顶栏一键互切「历史变更 | 逐行追溯 Blame」；
 * - 历史变更模式：左 320px 虚拟滚动文件演进时间轴 + 右栏「本次变更 Diff / 当时完整快照」与恢复确认；
 * - Blame 模式：虚拟滚动代码行 + 248px 同提交合并注释槽 + 3px 纯中性灰度热力年龄条 + 提交气泡与 Parent 穿透追溯栈。
 */
export function FileHistoryDedicatedView({
  repoPath,
  filePath,
  initialMode,
  initialRev = null,
  diffMode,
  isVisible,
  mutating = false,
  refreshToken = 0,
  onDiffModeChange,
  onClose,
  onInspectCommit,
  onFileRestored,
  onCopyHash,
  onCopyPath,
  onRevealPath,
}: FileHistoryDedicatedViewProps) {
  const { locale, t } = useI18n()
  const { toast } = useToast()
  const shortcuts = useShortcuts()
  const { codeFontSize } = useTheme()
  const reducedMotion = useReducedMotion()
  const lineHeight = codeRowHeight(codeFontSize)
  const blameRowHeight = Math.max(lineHeight, 24)

  const [displayMode, setDisplayMode] = useState<FileHistoryDisplayMode>(initialMode)
  const [rightMode, setRightMode] = useState<FileHistoryRightMode>('diff')

  // 单文件历史分页状态
  const [entries, setEntries] = useState<FileHistoryEntry[]>([])
  const [pinnedEntry, setPinnedEntry] = useState<FileHistoryEntry | null>(null)
  const [hasMore, setHasMore] = useState(false)
  const [nextSkip, setNextSkip] = useState(0)
  const [loadingHistory, setLoadingHistory] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [historyError, setHistoryError] = useState<string | null>(null)
  const [selectedHash, setSelectedHash] = useState<string | null>(null)

  // Diff 与快照按提交缓存
  const [diffCache, setDiffCache] = useState<Map<string, DiffCacheEntry>>(() => new Map())
  const [snapshotCache, setSnapshotCache] = useState<Map<string, SnapshotCacheEntry>>(
    () => new Map(),
  )
  const [pendingRestore, setPendingRestore] = useState<FileHistoryEntry | null>(null)
  const [restoring, setRestoring] = useState(false)
  const [copiedHashKey, setCopiedHashKey] = useState<string | null>(null)

  // Blame 追溯栈与状态
  const [traceStack, setTraceStack] = useState<BlameTraceFrame[]>(() => [
    {
      filePath,
      rev: initialRev,
      label: initialRev ? initialRev.slice(0, 7) : 'HEAD',
    },
  ])
  const [blameResult, setBlameResult] = useState<FileBlameResult | null>(null)
  const [loadingBlame, setLoadingBlame] = useState(false)
  const [blameError, setBlameError] = useState<string | null>(null)
  const [activeBlameCommitHash, setActiveBlameCommitHash] = useState<string | null>(null)

  const historyReqSeqRef = useRef(0)
  const blameReqSeqRef = useRef(0)
  const copyTimerRef = useRef<number | null>(null)
  const diffCacheRef = useRef<Map<string, DiffCacheEntry>>(diffCache)
  diffCacheRef.current = diffCache
  const snapshotCacheRef = useRef<Map<string, SnapshotCacheEntry>>(snapshotCache)
  snapshotCacheRef.current = snapshotCache
  const pinnedEntryHashRef = useRef<string | null>(pinnedEntry?.hash ?? null)
  pinnedEntryHashRef.current = pinnedEntry?.hash ?? null
  const contextKey = `${repoPath}\0${filePath}`
  const contextKeyRef = useRef(contextKey)
  contextKeyRef.current = contextKey
  const historyLoadedContextRef = useRef<string | null>(null)
  const hasEntriesRef = useRef(false)
  hasEntriesRef.current = entries.length > 0
  const prevRefreshTokenRef = useRef(refreshToken)

  const timelineScrollRef = useRef<HTMLDivElement>(null)
  const diffScrollRef = useRef<HTMLDivElement>(null)
  const snapshotScrollRef = useRef<HTMLDivElement>(null)
  const blameScrollRef = useRef<HTMLDivElement>(null)

  // 文件或初始模式变化时重置上下文
  useEffect(() => {
    historyReqSeqRef.current += 1
    blameReqSeqRef.current += 1
    historyLoadedContextRef.current = null
    setDisplayMode(initialMode)
    setRightMode('diff')
    setEntries([])
    setPinnedEntry(null)
    setHasMore(false)
    setNextSkip(0)
    setHistoryError(null)
    setSelectedHash(null)
    const emptyDiff = new Map<string, DiffCacheEntry>()
    const emptySnap = new Map<string, SnapshotCacheEntry>()
    diffCacheRef.current = emptyDiff
    snapshotCacheRef.current = emptySnap
    setDiffCache(emptyDiff)
    setSnapshotCache(emptySnap)
    setPendingRestore(null)
    setTraceStack([
      {
        filePath,
        rev: initialRev,
        label: initialRev ? initialRev.slice(0, 7) : 'HEAD',
      },
    ])
    setBlameResult(null)
    setBlameError(null)
    setActiveBlameCommitHash(null)
  }, [filePath, initialMode, initialRev, repoPath])

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    },
    [],
  )

  const triggerCopyHash = useCallback(
    (hash: string, key: string) => {
      onCopyHash(hash)
      setCopiedHashKey(key)
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null
        setCopiedHashKey(null)
      }, 1400)
    },
    [onCopyHash],
  )

  // 加载首页单文件历史
  const loadInitialHistory = useCallback(async (silent = false) => {
    const seq = ++historyReqSeqRef.current
    const targetContext = `${repoPath}\0${filePath}`
    historyLoadedContextRef.current = targetContext
    if (!silent) {
      setLoadingHistory(true)
      setHistoryError(null)
    }
    try {
      const page = await repoFileHistory(repoPath, filePath, 0, FILE_HISTORY_PAGE_SIZE)
      if (historyReqSeqRef.current !== seq || contextKeyRef.current !== targetContext) return
      setEntries(page.entries)
      setHasMore(page.hasMore)
      setNextSkip(page.nextSkip)
      setSelectedHash((prev) => {
        if (prev && page.entries.some((item) => item.hash === prev)) return prev
        if (prev && pinnedEntryHashRef.current === prev) return prev
        return page.entries[0]?.hash ?? null
      })
    } catch (err) {
      if (historyReqSeqRef.current !== seq || contextKeyRef.current !== targetContext) return
      if (!silent) {
        setHistoryError(formatInvokeError(err))
      }
    } finally {
      if (historyReqSeqRef.current === seq) {
        setLoadingHistory(false)
      }
    }
  }, [filePath, repoPath])

  useEffect(() => {
    if (displayMode !== 'history') return
    if (historyLoadedContextRef.current === contextKey) return
    void loadInitialHistory()
  }, [contextKey, displayMode, loadInitialHistory])

  const loadMoreHistory = useCallback(async () => {
    if (!hasMore || loadingMore || loadingHistory) return
    const seq = historyReqSeqRef.current
    setLoadingMore(true)
    try {
      const page = await repoFileHistory(repoPath, filePath, nextSkip, FILE_HISTORY_PAGE_SIZE)
      if (historyReqSeqRef.current !== seq) return
      setEntries((prev) => {
        const seen = new Set(prev.map((item) => item.hash))
        const added = page.entries.filter((item) => !seen.has(item.hash))
        return [...prev, ...added]
      })
      setHasMore(page.hasMore)
      setNextSkip(page.nextSkip)
    } catch (err) {
      if (historyReqSeqRef.current === seq) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      }
    } finally {
      setLoadingMore(false)
    }
  }, [filePath, hasMore, loadingHistory, loadingMore, nextSkip, repoPath, t, toast])

  // 合并常规时间轴与从 Blame 跳转过来的远古提交（若未落入当前页）
  const displayedEntries = useMemo(() => {
    if (!pinnedEntry) return entries
    if (entries.some((item) => item.hash === pinnedEntry.hash)) {
      return entries
    }
    return [pinnedEntry, ...entries]
  }, [entries, pinnedEntry])

  const selectedIndex = useMemo(() => {
    if (displayedEntries.length === 0) return -1
    if (!selectedHash) return 0
    const idx = displayedEntries.findIndex((item) => item.hash === selectedHash)
    return idx >= 0 ? idx : 0
  }, [displayedEntries, selectedHash])

  const selectedEntry = selectedIndex >= 0 ? displayedEntries[selectedIndex] : null

  // 加载当前选中提交的 Diff（仅在未缓存或显式重试时请求，避免错误态循环触发）
  const loadEntryDiff = useCallback(
    async (entry: FileHistoryEntry, force = false) => {
      const cacheKey = `${entry.hash}:${entry.pathAtCommit}`
      if (!force && diffCacheRef.current.has(cacheKey)) {
        return
      }
      const targetContext = contextKeyRef.current
      setDiffCache((prev) => {
        const next = setBoundedMapEntry(
          prev,
          cacheKey,
          { status: 'loading' },
          MAX_DIFF_CACHE_ENTRIES,
        )
        diffCacheRef.current = next
        return next
      })
      try {
        const diff = await repoCommitDiffFile(repoPath, entry.hash, entry.pathAtCommit)
        if (contextKeyRef.current !== targetContext) return
        setDiffCache((prev) => {
          const next = setBoundedMapEntry(
            prev,
            cacheKey,
            { status: 'ready', diff },
            MAX_DIFF_CACHE_ENTRIES,
          )
          diffCacheRef.current = next
          return next
        })
      } catch (err) {
        if (contextKeyRef.current !== targetContext) return
        setDiffCache((prev) => {
          const next = setBoundedMapEntry(
            prev,
            cacheKey,
            { status: 'error', message: formatInvokeError(err) },
            MAX_DIFF_CACHE_ENTRIES,
          )
          diffCacheRef.current = next
          return next
        })
      }
    },
    [repoPath],
  )

  // 加载当前选中提交的文件快照（仅在未缓存或显式重试时请求）
  const loadEntrySnapshot = useCallback(
    async (entry: FileHistoryEntry, force = false) => {
      const cacheKey = `${entry.hash}:${entry.pathAtCommit}`
      if (!force && snapshotCacheRef.current.has(cacheKey)) {
        return
      }
      const targetContext = contextKeyRef.current
      setSnapshotCache((prev) => {
        const next = setBoundedMapEntry(
          prev,
          cacheKey,
          { status: 'loading' },
          MAX_SNAPSHOT_CACHE_ENTRIES,
        )
        snapshotCacheRef.current = next
        return next
      })
      try {
        const snapshot = await repoFileAtCommit(repoPath, entry.hash, entry.pathAtCommit)
        if (contextKeyRef.current !== targetContext) return
        setSnapshotCache((prev) => {
          const next = setBoundedMapEntry(
            prev,
            cacheKey,
            { status: 'ready', snapshot },
            MAX_SNAPSHOT_CACHE_ENTRIES,
          )
          snapshotCacheRef.current = next
          return next
        })
      } catch (err) {
        if (contextKeyRef.current !== targetContext) return
        setSnapshotCache((prev) => {
          const next = setBoundedMapEntry(
            prev,
            cacheKey,
            { status: 'error', message: formatInvokeError(err) },
            MAX_SNAPSHOT_CACHE_ENTRIES,
          )
          snapshotCacheRef.current = next
          return next
        })
      }
    },
    [repoPath],
  )

  useEffect(() => {
    if (displayMode !== 'history' || !selectedEntry) return
    if (rightMode === 'diff') {
      void loadEntryDiff(selectedEntry)
    } else {
      void loadEntrySnapshot(selectedEntry)
    }
  }, [displayMode, loadEntryDiff, loadEntrySnapshot, rightMode, selectedEntry])

  // 当前 Blame 追溯帧
  const currentBlameFrame = traceStack[traceStack.length - 1] ?? {
    filePath,
    rev: null,
    label: 'HEAD',
  }
  const previousBlameFrame = traceStack.length > 1 ? traceStack[traceStack.length - 2] : null

  const loadBlameForFrame = useCallback(
    async (frame: BlameTraceFrame, silent = false) => {
      const seq = ++blameReqSeqRef.current
      if (!silent) {
        setLoadingBlame(true)
        setBlameError(null)
        setActiveBlameCommitHash(null)
      }
      try {
        const result = await repoFileBlame(repoPath, frame.filePath, frame.rev)
        if (blameReqSeqRef.current !== seq) return
        setBlameResult(result)
      } catch (err) {
        if (blameReqSeqRef.current !== seq) return
        if (!silent) {
          setBlameResult(null)
          setBlameError(formatInvokeError(err))
        }
      } finally {
        if (blameReqSeqRef.current === seq) {
          setLoadingBlame(false)
        }
      }
    },
    [repoPath],
  )

  useEffect(() => {
    if (displayMode !== 'blame') return
    void loadBlameForFrame(currentBlameFrame)
  }, [currentBlameFrame, displayMode, loadBlameForFrame])

  useEffect(() => {
    if (refreshToken === prevRefreshTokenRef.current) return
    prevRefreshTokenRef.current = refreshToken
    if (displayMode === 'history') {
      void loadInitialHistory(hasEntriesRef.current)
    } else {
      historyLoadedContextRef.current = null
      if (displayMode === 'blame' && currentBlameFrame.rev === null) {
        void loadBlameForFrame(currentBlameFrame, true)
      }
    }
  }, [currentBlameFrame, displayMode, loadBlameForFrame, loadInitialHistory, refreshToken])

  const blameRows = useMemo(
    () => (blameResult ? buildBlameRows(blameResult.lines) : []),
    [blameResult],
  )

  const activeBlameRow = useMemo<BlameRow | null>(() => {
    if (!activeBlameCommitHash) return null
    return blameRows.find((row) => row.commitHash === activeBlameCommitHash) ?? null
  }, [activeBlameCommitHash, blameRows])

  const activeParentTarget = useMemo(
    () =>
      activeBlameRow
        ? resolveParentTraceTarget(activeBlameRow, currentBlameFrame.filePath)
        : null,
    [activeBlameRow, currentBlameFrame.filePath],
  )

  // 从 Blame 气泡点击「查看此提交 Diff」
  const handleViewDiffFromBlame = useCallback(
    async (row: BlameRow) => {
      if (row.isUncommitted) return
      const existing = displayedEntries.find((item) => item.hash === row.commitHash)
      if (existing) {
        setSelectedHash(existing.hash)
        setRightMode('diff')
        setDisplayMode('history')
        return
      }
      // 远古提交不在首屏分页时，合成或拉取详情并置顶审阅
      let detail = null
      try {
        detail = await repoCommitDetail(repoPath, row.commitHash)
      } catch {
        detail = null
      }
      const synthetic: FileHistoryEntry = {
        hash: detail?.hash ?? row.commitHash,
        shortHash: detail?.shortHash ?? row.shortHash,
        parents: detail?.parents ?? (row.previousCommit ? [row.previousCommit] : []),
        authorName: detail?.authorName ?? row.author,
        authorEmail: detail?.authorEmail ?? row.authorEmail,
        authoredAt: detail?.authoredAt ?? row.authoredAt,
        subject: detail?.subject ?? row.summary,
        body: detail?.body ?? '',
        refs: detail?.refs ?? [],
        pathAtCommit: currentBlameFrame.filePath,
        origPath:
          row.previousFilename && row.previousFilename !== currentBlameFrame.filePath
            ? row.previousFilename
            : null,
        status:
          row.previousFilename && row.previousFilename !== currentBlameFrame.filePath ? 'R' : 'M',
        additions: null,
        deletions: null,
      }
      setPinnedEntry(synthetic)
      setSelectedHash(synthetic.hash)
      setRightMode('diff')
      setDisplayMode('history')
    },
    [currentBlameFrame.filePath, displayedEntries, repoPath],
  )

  const handleConfirmRestore = useCallback(async () => {
    if (!pendingRestore) return
    const target = pendingRestore
    setRestoring(true)
    try {
      await repoRestoreFileFromCommit(repoPath, target.hash, target.pathAtCommit)
      setPendingRestore(null)
      onFileRestored?.()
      toast({
        title: t('fileHistory.restoreSuccess', {
          path: target.pathAtCommit,
          hash: target.shortHash,
        }),
        variant: 'success',
      })
    } catch (err) {
      toast({
        title: t('workspace.toast.operationFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    } finally {
      setRestoring(false)
    }
  }, [onFileRestored, pendingRestore, repoPath, t, toast])

  // 左侧时间轴虚拟滚动
  const timelineCount = displayedEntries.length + (hasMore ? 1 : 0)
  const timelineVirtualizer = useVirtualizer({
    count: timelineCount,
    getScrollElement: () => timelineScrollRef.current,
    estimateSize: (index) => {
      if (index >= displayedEntries.length) return 44
      const item = displayedEntries[index]
      if (!item) return 76
      return formatFileHistoryPath(item).renamedFrom ? 94 : 76
    },
    overscan: 10,
  })

  const timelineVirtualItems = timelineVirtualizer.getVirtualItems()
  const lastTimelineIdx =
    timelineVirtualItems.length > 0
      ? timelineVirtualItems[timelineVirtualItems.length - 1].index
      : -1

  useEffect(() => {
    if (
      displayMode === 'history' &&
      hasMore &&
      !loadingHistory &&
      !loadingMore &&
      lastTimelineIdx >= displayedEntries.length - 4
    ) {
      void loadMoreHistory()
    }
  }, [
    displayMode,
    displayedEntries.length,
    hasMore,
    lastTimelineIdx,
    loadMoreHistory,
    loadingHistory,
    loadingMore,
  ])

  // 右侧 Diff 虚拟滚动数据
  const selectedCacheKey = selectedEntry
    ? `${selectedEntry.hash}:${selectedEntry.pathAtCommit}`
    : null
  const activeDiffState = selectedCacheKey ? diffCache.get(selectedCacheKey) : undefined
  const activeDiff =
    activeDiffState?.status === 'ready' &&
    !activeDiffState.diff.isBinary &&
    !activeDiffState.diff.tooLarge
      ? activeDiffState.diff
      : null

  const activeSnapshotState = selectedCacheKey ? snapshotCache.get(selectedCacheKey) : undefined
  const snapshotLines = useMemo(
    () =>
      activeSnapshotState?.status === 'ready' &&
      !activeSnapshotState.snapshot.isBinary &&
      !activeSnapshotState.snapshot.tooLarge &&
      !activeSnapshotState.snapshot.notFound
        ? splitSnapshotLines(activeSnapshotState.snapshot.content)
        : [],
    [activeSnapshotState],
  )

  const historyLanguage = useMemo(
    () => detectLanguage(selectedEntry?.pathAtCommit ?? filePath),
    [filePath, selectedEntry?.pathAtCommit],
  )
  const blameLanguage = useMemo(
    () => detectLanguage(currentBlameFrame.filePath),
    [currentBlameFrame.filePath],
  )

  const unifiedRows = useMemo(
    () => (activeDiff && diffMode === 'unified' ? buildUnifiedRows(activeDiff) : []),
    [activeDiff, diffMode],
  )
  const splitRows = useMemo(
    () => (activeDiff && diffMode === 'split' ? buildSplitRows(activeDiff) : []),
    [activeDiff, diffMode],
  )
  const diffRowCount = diffMode === 'unified' ? unifiedRows.length : splitRows.length

  const diffVirtualizer = useVirtualizer({
    count: diffRowCount,
    getScrollElement: () => diffScrollRef.current,
    estimateSize: (index) => {
      const row = diffMode === 'unified' ? unifiedRows[index] : splitRows[index]
      return row?.type === 'hunk-header' ? 32 : lineHeight
    },
    overscan: 20,
  })

  const snapshotVirtualizer = useVirtualizer({
    count: snapshotLines.length,
    getScrollElement: () => snapshotScrollRef.current,
    estimateSize: () => lineHeight,
    overscan: 24,
  })

  const blameVirtualizer = useVirtualizer({
    count: blameRows.length,
    getScrollElement: () => blameScrollRef.current,
    estimateSize: () => blameRowHeight,
    overscan: 24,
  })

  useEffect(() => {
    diffVirtualizer.measure()
    snapshotVirtualizer.measure()
    blameVirtualizer.measure()
  }, [blameRowHeight, blameVirtualizer, diffVirtualizer, lineHeight, snapshotVirtualizer])

  useEffect(() => {
    if (diffScrollRef.current) diffScrollRef.current.scrollTop = 0
    if (snapshotScrollRef.current) snapshotScrollRef.current.scrollTop = 0
  }, [diffMode, rightMode, selectedCacheKey])

  const diffSplitScrollKey = `file-hist:${selectedCacheKey ?? ''}:${diffMode}`
  const {
    getInitialScrollLeft: getDiffScrollLeft,
    handleCodeScroll: handleDiffCodeScroll,
    handleCodeWheel: handleDiffCodeWheel,
  } = useSyncedCodeScroll(diffScrollRef, diffSplitScrollKey)

  const blameScrollKey = `file-blame:${currentBlameFrame.filePath}:${currentBlameFrame.rev ?? 'HEAD'}`
  const {
    getInitialScrollLeft: getBlameScrollLeft,
    handleCodeScroll: handleBlameCodeScroll,
    handleCodeWheel: handleBlameCodeWheel,
  } = useSyncedCodeScroll(blameScrollRef, blameScrollKey)

  // 键盘导航：Esc 关闭气泡或退出专职视图；J/K 与 ↑↓ 在历史时间轴切换提交
  useEffect(() => {
    if (!isVisible) return

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || hasOpenDialog()) return

      if (event.key === 'Escape') {
        event.preventDefault()
        if (displayMode === 'blame' && activeBlameCommitHash) {
          setActiveBlameCommitHash(null)
          return
        }
        onClose()
        return
      }

      if (displayMode !== 'history' || isEditableTarget(event.target)) return
      if (displayedEntries.length === 0) return

      const isPlainArrow =
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        (event.key === 'ArrowDown' || event.key === 'ArrowUp')
      const isNext =
        shortcuts.matches('historyNextCommit', event) ||
        (isPlainArrow && event.key === 'ArrowDown')
      const isPrev =
        !isNext &&
        (shortcuts.matches('historyPrevCommit', event) ||
          (isPlainArrow && event.key === 'ArrowUp'))
      if (!isNext && !isPrev) return

      event.preventDefault()
      const nextIdx = stepFileHistoryIndex(selectedIndex, isNext ? 1 : -1, displayedEntries.length)
      const nextEntry = displayedEntries[nextIdx]
      if (nextEntry && nextEntry.hash !== selectedEntry?.hash) {
        setSelectedHash(nextEntry.hash)
        timelineVirtualizer.scrollToIndex(nextIdx, { align: 'auto' })
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [
    activeBlameCommitHash,
    displayMode,
    displayedEntries,
    isVisible,
    onClose,
    selectedEntry?.hash,
    selectedIndex,
    shortcuts,
    timelineVirtualizer,
  ])

  const headerFilePath = displayMode === 'blame' ? currentBlameFrame.filePath : filePath
  const absoluteFilePath = `${repoPath}/${headerFilePath}`
  const selectedPathInfo = selectedEntry ? formatFileHistoryPath(selectedEntry) : null

  return (
    <motion.section
      initial={reducedMotion ? false : { opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={
        reducedMotion
          ? motionTransitions.reduced
          : { duration: 0.18, ease: [0.22, 1, 0.36, 1] }
      }
      className="flex min-h-0 flex-1 flex-col bg-[var(--bg)]"
    >
      {/* 48px 专职顶栏（覆盖侧栏与主顶栏，仅保留顶部 44px 标签栏） */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-[var(--border)] bg-[var(--bg)] px-4">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <Button
            variant="secondary"
            size="sm"
            onClick={onClose}
            leftIcon={<ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.65} />}
            className="h-7 shrink-0 px-2.5 type-meta font-medium"
          >
            <span>{t('fileHistory.back')}</span>
            <Kbd className="h-[18px] min-w-[18px] px-1 py-0 leading-none">Esc</Kbd>
          </Button>

          <span aria-hidden="true" className="h-4 w-px shrink-0 bg-[var(--border)]" />

          <span
            title={headerFilePath}
            className="type-compact-medium min-w-0 truncate font-mono text-[var(--text-primary)]"
          >
            {headerFilePath}
          </span>

          <span className="type-badge hidden shrink-0 rounded-[var(--radius-pill)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] px-2 py-0.5 text-[var(--text-secondary)] lg:inline-flex">
            {t('fileHistory.followBadge')}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {/* 历史变更 | 逐行追溯 Blame 分段互切 */}
          <div
            role="group"
            aria-label={t('fileHistory.modeAria')}
            className="inline-flex h-7 items-center gap-0.5 rounded-[var(--radius-pill)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-0.5"
          >
            {(
              [
                { value: 'history', label: t('fileHistory.modeHistory'), icon: History },
                { value: 'blame', label: t('fileHistory.modeBlame'), icon: UserCheck },
              ] as const
            ).map((opt) => {
              const active = displayMode === opt.value
              const Icon = opt.icon
              return (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setDisplayMode(opt.value)}
                  className={cn(
                    'type-meta focus-ring inline-flex h-[22px] items-center gap-1.5 rounded-[var(--radius-pill)] border px-2.5 cursor-pointer transition-[color,background-color,border-color] duration-150',
                    active
                      ? 'border-[var(--border-hover)] bg-[var(--surface)] font-medium text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                      : 'border-transparent text-[var(--text-tertiary)] hover:text-[var(--text-primary)]',
                  )}
                >
                  <Icon aria-hidden="true" className="h-3 w-3 shrink-0" strokeWidth={1.65} />
                  <span>{opt.label}</span>
                </button>
              )
            })}
          </div>

          {/* 历史 Diff 时提供 统一 | 分栏 切换 */}
          {displayMode === 'history' && rightMode === 'diff' && (
            <div
              role="group"
              aria-label={t('workspace.diff.viewModeAria')}
              className="inline-flex h-7 items-center gap-0.5 rounded-[var(--radius-pill)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-0.5"
            >
              {(['unified', 'split'] as const).map((modeOption) => {
                const active = diffMode === modeOption
                return (
                  <button
                    key={modeOption}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onDiffModeChange(modeOption)}
                    className={cn(
                      'type-meta focus-ring inline-flex h-[22px] items-center rounded-[var(--radius-pill)] border px-2.5 cursor-pointer transition-[color,background-color,border-color] duration-150',
                      active
                        ? 'border-[var(--border-hover)] bg-[var(--surface)] font-medium text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                        : 'border-transparent text-[var(--text-tertiary)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    {modeOption === 'unified'
                      ? t('workspace.diff.unified')
                      : t('workspace.diff.split')}
                  </button>
                )
              })}
            </div>
          )}

          <Tooltip content={t('topbar.copyPath')} side="bottom">
            <Button
              variant="secondary"
              size="icon-sm"
              className="h-7 w-7"
              aria-label={t('topbar.copyPath')}
              onClick={() => onCopyPath(absoluteFilePath)}
            >
              <Copy className="h-3.5 w-3.5" strokeWidth={1.65} />
            </Button>
          </Tooltip>

          <Tooltip content={t('topbar.revealInFinder')} side="bottom">
            <Button
              variant="secondary"
              size="icon-sm"
              className="h-7 w-7"
              aria-label={t('topbar.revealInFinder')}
              onClick={() => onRevealPath(absoluteFilePath)}
            >
              <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.65} />
            </Button>
          </Tooltip>
        </div>
      </header>

      {/* 主体：历史变更模式 或 逐行追溯 Blame 模式 */}
      {displayMode === 'history' ? (
        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          {/* 左 320px 虚拟滚动单文件提交时间轴 */}
          <aside className="flex h-[240px] w-full shrink-0 flex-col border-b border-[var(--border-subtle)] bg-[var(--bg)] md:h-auto md:w-[320px] md:border-b-0 md:border-r">
            <div className="flex h-9 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-3.5">
              <span className="type-meta tabular-nums text-[var(--text-tertiary)]">
                {loadingHistory && displayedEntries.length === 0
                  ? t('fileHistory.loadingTimeline')
                  : hasMore
                    ? t('fileHistory.timelineCountMore', { count: displayedEntries.length })
                    : t('fileHistory.timelineCount', { count: displayedEntries.length })}
              </span>
              <span className="type-meta text-[var(--text-quaternary)]">
                {t('workspace.history.navHintSwitch')}
              </span>
            </div>

            <div
              ref={timelineScrollRef}
              className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2"
            >
              {loadingHistory && displayedEntries.length === 0 ? (
                <div className="flex h-full items-center justify-center p-4">
                  <span className="type-compact text-[var(--text-tertiary)]">
                    {t('fileHistory.loadingTimeline')}
                  </span>
                </div>
              ) : historyError ? (
                <div className="flex h-full items-center justify-center p-4">
                  <EmptyState
                    variant="embedded"
                    eyebrow="ERROR"
                    title={t('review.loadFailed')}
                    description={historyError}
                    action={
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => void loadInitialHistory()}
                      >
                        {t('review.retry')}
                      </Button>
                    }
                  />
                </div>
              ) : displayedEntries.length === 0 ? (
                <div className="flex h-full items-center justify-center p-4">
                  <EmptyState
                    variant="embedded"
                    eyebrow="FILE HISTORY"
                    title={t('fileHistory.emptyTitle')}
                    description={t('fileHistory.emptyDesc')}
                  />
                </div>
              ) : (
                <div
                  className="relative w-full"
                  style={{ height: `${timelineVirtualizer.getTotalSize()}px` }}
                >
                  {timelineVirtualItems.map((vItem) => {
                    if (vItem.index >= displayedEntries.length) {
                      return (
                        <div
                          key="file-history-load-more"
                          style={{
                            position: 'absolute',
                            top: 0,
                            left: 0,
                            width: '100%',
                            height: `${vItem.size}px`,
                            transform: `translateY(${vItem.start}px)`,
                          }}
                          className="flex items-center justify-center px-2"
                        >
                          <Button
                            variant="secondary"
                            size="sm"
                            isLoading={loadingMore}
                            onClick={() => void loadMoreHistory()}
                          >
                            {t('fileHistory.loadMore')}
                          </Button>
                        </div>
                      )
                    }

                    const entry = displayedEntries[vItem.index]
                    if (!entry) return null
                    const isSelected = selectedEntry?.hash === entry.hash
                    const statusColor =
                      STATUS_BADGE_CLASSES[entry.status] ?? 'text-[var(--text-tertiary)]'
                    const { renamedFrom } = formatFileHistoryPath(entry)
                    const hasStats = entry.additions !== null || entry.deletions !== null

                    return (
                      <div
                        key={entry.hash}
                        ref={timelineVirtualizer.measureElement}
                        data-index={vItem.index}
                        style={{
                          position: 'absolute',
                          top: 0,
                          left: 0,
                          width: '100%',
                          transform: `translateY(${vItem.start}px)`,
                        }}
                        className="pb-1"
                      >
                        <button
                          type="button"
                          aria-current={isSelected ? 'true' : undefined}
                          onClick={() => setSelectedHash(entry.hash)}
                          className={cn(
                            'focus-ring relative flex w-full flex-col gap-1 rounded-[var(--radius-sm)] px-2.5 py-2 text-left cursor-pointer transition-[color,background-color] duration-150',
                            isSelected
                              ? 'bg-[var(--selected-strong)] text-[var(--text-primary)] before:absolute before:left-0 before:top-2 before:bottom-2 before:w-0.5 before:rounded-full before:bg-[var(--accent)]'
                              : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                          )}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="flex min-w-0 items-center gap-1.5">
                              <span
                                className={cn(
                                  'type-badge w-3.5 shrink-0 text-center font-mono font-semibold',
                                  statusColor,
                                )}
                              >
                                {entry.status}
                              </span>
                              <span className="type-meta-mono font-medium text-[var(--text-primary)]">
                                {entry.shortHash}
                              </span>
                            </span>
                            <span className="type-meta shrink-0 tabular-nums text-[var(--text-quaternary)]">
                              {formatRelativeTime(entry.authoredAt, locale)}
                            </span>
                          </div>

                          <div
                            className={cn(
                              'type-compact line-clamp-2 leading-snug text-[var(--text-primary)]',
                              isSelected && 'font-medium',
                            )}
                          >
                            {entry.subject}
                          </div>

                          {renamedFrom && (
                            <div
                              title={renamedFrom}
                              className="type-meta-mono truncate text-[var(--info)]"
                            >
                              {t('fileHistory.renamedFrom', { path: renamedFrom })}
                            </div>
                          )}

                          <div className="flex items-center justify-between gap-2 pt-0.5">
                            <span className="type-meta min-w-0 truncate text-[var(--text-tertiary)]">
                              {entry.authorName}
                            </span>
                            {hasStats && (
                              <span className="type-meta-mono flex shrink-0 items-center gap-1 tabular-nums">
                                <span className="text-[var(--success)]">
                                  +{entry.additions ?? 0}
                                </span>
                                <span className="text-[var(--danger)]">
                                  −{entry.deletions ?? 0}
                                </span>
                              </span>
                            )}
                          </div>
                        </button>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </aside>

          {/* 右侧：本次变更 Diff / 当时完整快照 */}
          <section className="flex min-h-0 min-w-0 flex-1 flex-col p-4">
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface-raised)]">
              {selectedEntry ? (
                <>
                  {/* 44px 右栏顶条 */}
                  <div className="flex min-h-[44px] shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface)] px-4 py-1.5">
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                      <Tooltip content={t('workspace.history.copyHash')} side="bottom">
                        <button
                          type="button"
                          aria-label={t('workspace.history.copyHash')}
                          onClick={() => triggerCopyHash(selectedEntry.hash, 'history-bar')}
                          className="focus-ring type-meta-mono inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] px-2 py-0.5 text-[var(--text-primary)] transition-[background-color,border-color] duration-150 hover:border-[var(--border-hover)] cursor-pointer"
                        >
                          <span>{selectedEntry.shortHash}</span>
                          {copiedHashKey === 'history-bar' ? (
                            <Check className="h-3 w-3 text-[var(--success)]" strokeWidth={1.75} />
                          ) : (
                            <Copy className="h-3 w-3 text-[var(--text-tertiary)]" strokeWidth={1.65} />
                          )}
                        </button>
                      </Tooltip>

                      <span className="type-meta truncate text-[var(--text-secondary)]">
                        {selectedEntry.authorName}
                      </span>
                      <span aria-hidden="true" className="text-[var(--text-quaternary)]">
                        ·
                      </span>
                      <span className="type-meta-mono tabular-nums text-[var(--text-tertiary)]">
                        {formatCompactCommitDate(selectedEntry.authoredAt)}
                      </span>
                      {(selectedEntry.additions !== null || selectedEntry.deletions !== null) && (
                        <span className="type-meta-mono flex items-center gap-1 tabular-nums">
                          <span className="text-[var(--success)]">
                            +{selectedEntry.additions ?? 0}
                          </span>
                          <span className="text-[var(--danger)]">
                            −{selectedEntry.deletions ?? 0}
                          </span>
                        </span>
                      )}
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      {/* 本次变更 Diff | 当时完整快照 */}
                      <div
                        role="group"
                        aria-label={t('fileHistory.rightModeAria')}
                        className="inline-flex h-7 items-center gap-0.5 rounded-[var(--radius-pill)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-0.5"
                      >
                        {(
                          [
                            { value: 'diff', label: t('fileHistory.rightModeDiff') },
                            { value: 'snapshot', label: t('fileHistory.rightModeSnapshot') },
                          ] as const
                        ).map((opt) => {
                          const active = rightMode === opt.value
                          return (
                            <button
                              key={opt.value}
                              type="button"
                              aria-pressed={active}
                              onClick={() => setRightMode(opt.value)}
                              className={cn(
                                'type-meta focus-ring inline-flex h-[22px] items-center rounded-[var(--radius-pill)] border px-2.5 cursor-pointer transition-[color,background-color,border-color] duration-150',
                                active
                                  ? 'border-[var(--border-hover)] bg-[var(--surface)] font-medium text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                                  : 'border-transparent text-[var(--text-tertiary)] hover:text-[var(--text-primary)]',
                              )}
                            >
                              {opt.label}
                            </button>
                          )
                        })}
                      </div>

                      <Button
                        variant="secondary"
                        size="sm"
                        className="h-7 px-2.5 type-meta"
                        leftIcon={<ExternalLink className="h-3 w-3" strokeWidth={1.65} />}
                        onClick={() => onInspectCommit(selectedEntry.hash)}
                      >
                        {t('fileHistory.inspectCommitAction')}
                      </Button>

                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={selectedEntry.status === 'D' || mutating || restoring}
                        className="h-7 px-2.5 type-meta"
                        leftIcon={<RotateCcw className="h-3 w-3" strokeWidth={1.65} />}
                        onClick={() => setPendingRestore(selectedEntry)}
                      >
                        {t('fileHistory.restoreAction')}
                      </Button>
                    </div>
                  </div>

                  {selectedPathInfo?.renamedFrom && (
                    <div className="shrink-0 border-b border-[var(--info-border)] bg-[var(--info-soft)] px-4 py-1.5 type-meta-mono text-[var(--info)]">
                      {t('fileHistory.renameBanner', {
                        from: selectedPathInfo.renamedFrom,
                        to: selectedPathInfo.currentPath,
                      })}
                    </div>
                  )}

                  {/* 右栏主内容：Diff 或 Snapshot */}
                  {rightMode === 'diff' ? (
                    !activeDiffState || activeDiffState.status === 'loading' ? (
                      <div className="flex flex-1 items-center justify-center p-6">
                        <span className="type-compact text-[var(--text-tertiary)]">
                          {t('review.loading')}
                        </span>
                      </div>
                    ) : activeDiffState.status === 'error' ? (
                      <div className="flex flex-1 items-center justify-center p-6">
                        <EmptyState
                          variant="embedded"
                          eyebrow="ERROR"
                          title={t('review.loadFailed')}
                          description={activeDiffState.message}
                          action={
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => void loadEntryDiff(selectedEntry, true)}
                            >
                              {t('review.retry')}
                            </Button>
                          }
                          className="max-w-[440px]"
                        />
                      </div>
                    ) : activeDiffState.diff.isBinary ? (
                      <div className="flex flex-1 items-center justify-center p-6">
                        <EmptyState
                          variant="embedded"
                          eyebrow="BINARY"
                          title={t('workspace.diff.binaryTitle')}
                          description={t('workspace.diff.binaryDesc')}
                          className="max-w-[440px]"
                        />
                      </div>
                    ) : activeDiffState.diff.tooLarge ? (
                      <div className="flex flex-1 items-center justify-center p-6">
                        <EmptyState
                          variant="embedded"
                          eyebrow="LARGE DIFF"
                          title={t('workspace.diff.tooLargeTitle', {
                            size: formatFileByteSize(activeDiffState.diff.byteSize),
                          })}
                          description={t('workspace.diff.tooLargeDesc')}
                          className="max-w-[460px]"
                        />
                      </div>
                    ) : diffRowCount === 0 ? (
                      <div className="flex flex-1 items-center justify-center p-6">
                        <EmptyState
                          variant="embedded"
                          eyebrow="NO DIFF"
                          title={t('workspace.diff.emptyTitle')}
                          description={t('workspace.diff.emptyDesc')}
                          className="max-w-[440px]"
                        />
                      </div>
                    ) : (
                      <div
                        ref={diffScrollRef}
                        className="min-h-0 flex-1 overflow-auto overscroll-contain"
                      >
                        <div
                          className={cn(
                            'relative',
                            diffMode === 'split' ? 'w-full min-w-[640px]' : 'min-w-full w-max',
                          )}
                          style={{ height: `${diffVirtualizer.getTotalSize()}px` }}
                        >
                          {diffVirtualizer.getVirtualItems().map((vItem) => {
                            if (diffMode === 'unified') {
                              const row = unifiedRows[vItem.index]
                              if (!row) return null
                              if (row.type === 'hunk-header') {
                                return (
                                  <div
                                    key={row.key}
                                    style={{
                                      position: 'absolute',
                                      top: 0,
                                      left: 0,
                                      minWidth: '100%',
                                      height: `${vItem.size}px`,
                                      transform: `translateY(${vItem.start}px)`,
                                    }}
                                  >
                                    <HunkHeaderText
                                      header={row.hunk.header}
                                      borderTop={vItem.index > 0}
                                    />
                                  </div>
                                )
                              }
                              if (row.type !== 'line') return null
                              return (
                                <div
                                  key={row.key}
                                  style={{
                                    position: 'absolute',
                                    top: 0,
                                    left: 0,
                                    minWidth: '100%',
                                    height: `${vItem.size}px`,
                                    transform: `translateY(${vItem.start}px)`,
                                  }}
                                >
                                  <UnifiedLineRow row={row} language={historyLanguage} />
                                </div>
                              )
                            }

                            const row = splitRows[vItem.index]
                            if (!row) return null
                            if (row.type === 'hunk-header') {
                              return (
                                <div
                                  key={row.key}
                                  style={{
                                    position: 'absolute',
                                    top: 0,
                                    left: 0,
                                    width: '100%',
                                    height: `${vItem.size}px`,
                                    transform: `translateY(${vItem.start}px)`,
                                  }}
                                >
                                  <HunkHeaderText
                                    header={row.hunk.header}
                                    borderTop={vItem.index > 0}
                                  />
                                </div>
                              )
                            }
                            if (row.type !== 'split-line') return null
                            return (
                              <div
                                key={row.key}
                                onWheel={(event) =>
                                  handleDiffCodeWheel(diffSplitScrollKey, true, event)
                                }
                                style={{
                                  position: 'absolute',
                                  top: 0,
                                  left: 0,
                                  width: '100%',
                                  height: `${vItem.size}px`,
                                  transform: `translateY(${vItem.start}px)`,
                                }}
                              >
                                <SplitLineRow
                                  row={row}
                                  language={historyLanguage}
                                  scrollInsideCell
                                  codeScrollKey={diffSplitScrollKey}
                                  initialScrollLeft={getDiffScrollLeft(`${diffSplitScrollKey}:L`)}
                                  initialScrollLeftRight={getDiffScrollLeft(
                                    `${diffSplitScrollKey}:R`,
                                  )}
                                  onCodeScroll={handleDiffCodeScroll}
                                />
                              </div>
                            )
                          })}
                        </div>
                      </div>
                    )
                  ) : !activeSnapshotState || activeSnapshotState.status === 'loading' ? (
                    <div className="flex flex-1 items-center justify-center p-6">
                      <span className="type-compact text-[var(--text-tertiary)]">
                        {t('fileHistory.snapshotLoading')}
                      </span>
                    </div>
                  ) : activeSnapshotState.status === 'error' ? (
                    <div className="flex flex-1 items-center justify-center p-6">
                      <EmptyState
                        variant="embedded"
                        eyebrow="ERROR"
                        title={t('review.loadFailed')}
                        description={activeSnapshotState.message}
                        action={
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => void loadEntrySnapshot(selectedEntry, true)}
                          >
                            {t('review.retry')}
                          </Button>
                        }
                        className="max-w-[440px]"
                      />
                    </div>
                  ) : activeSnapshotState.snapshot.notFound ? (
                    <div className="flex flex-1 items-center justify-center p-6">
                      <EmptyState
                        variant="embedded"
                        eyebrow="NOT FOUND"
                        title={t('fileHistory.snapshotNotFoundTitle')}
                        description={t('fileHistory.snapshotNotFoundDesc')}
                        className="max-w-[440px]"
                      />
                    </div>
                  ) : activeSnapshotState.snapshot.isBinary ? (
                    <div className="flex flex-1 items-center justify-center p-6">
                      <EmptyState
                        variant="embedded"
                        eyebrow="BINARY"
                        title={t('fileHistory.snapshotBinaryTitle')}
                        description={t('fileHistory.snapshotBinaryDesc')}
                        className="max-w-[440px]"
                      />
                    </div>
                  ) : activeSnapshotState.snapshot.tooLarge ? (
                    <div className="flex flex-1 items-center justify-center p-6">
                      <EmptyState
                        variant="embedded"
                        eyebrow="LARGE FILE"
                        title={t('fileHistory.snapshotTooLargeTitle', {
                          size: formatFileByteSize(activeSnapshotState.snapshot.byteSize),
                        })}
                        description={t('fileHistory.snapshotTooLargeDesc')}
                        className="max-w-[460px]"
                      />
                    </div>
                  ) : snapshotLines.length === 0 ? (
                    <div className="flex flex-1 items-center justify-center p-6">
                      <EmptyState
                        variant="embedded"
                        eyebrow="SNAPSHOT"
                        title={t('fileHistory.snapshotEmpty')}
                        className="max-w-[400px]"
                      />
                    </div>
                  ) : (
                    <div
                      ref={snapshotScrollRef}
                      className="min-h-0 flex-1 overflow-auto overscroll-contain"
                    >
                      <div
                        className="relative min-w-full w-max"
                        style={{ height: `${snapshotVirtualizer.getTotalSize()}px` }}
                      >
                        {snapshotVirtualizer.getVirtualItems().map((vItem) => {
                          const content = snapshotLines[vItem.index] ?? ''
                          return (
                            <div
                              key={vItem.index}
                              style={{
                                position: 'absolute',
                                top: 0,
                                left: 0,
                                minWidth: '100%',
                                height: `${vItem.size}px`,
                                transform: `translateY(${vItem.start}px)`,
                              }}
                              className="flex items-stretch"
                            >
                              <span className="type-meta-mono flex w-12 shrink-0 select-none items-center justify-end border-r border-[var(--border-subtle)] bg-[var(--surface-raised)] pr-3 tabular-nums text-[var(--text-quaternary)]">
                                {vItem.index + 1}
                              </span>
                              <div className="type-code flex min-w-0 flex-1 items-center whitespace-pre px-4 text-[var(--text-primary)]">
                                {renderCodeContent(content, 'context', historyLanguage)}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  )}
                </>
              ) : (
                <div className="flex flex-1 items-center justify-center p-6">
                  <EmptyState
                    variant="embedded"
                    eyebrow="FILE HISTORY"
                    title={t('fileHistory.emptyTitle')}
                    description={t('fileHistory.emptyDesc')}
                    className="max-w-[420px]"
                  />
                </div>
              )}
            </div>
          </section>
        </div>
      ) : (
        /* Blame 逐行追溯全幅模式 */
        <div className="relative flex min-h-0 flex-1 flex-col p-4">
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface-raised)]">
            {/* 36px Blame 顶部状态条（追溯栈回退 + 单色灰度年龄图例） */}
            <div className="flex min-h-9 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface)] px-3 py-1">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                {previousBlameFrame && (
                  <>
                    <Button
                      variant="secondary"
                      size="sm"
                      className="h-6 px-2 type-meta"
                      leftIcon={<CornerUpLeft className="h-3 w-3" strokeWidth={1.65} />}
                      onClick={() => setTraceStack((prev) => popBlameTraceFrame(prev))}
                    >
                      {t('fileHistory.blameTraceBack', { label: previousBlameFrame.label })}
                    </Button>
                    {traceStack.length > 2 && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-6 px-2 type-meta"
                        onClick={() =>
                          setTraceStack([
                            {
                              filePath,
                              rev: initialRev,
                              label: initialRev ? initialRev.slice(0, 7) : 'HEAD',
                            },
                          ])
                        }
                      >
                        {t('fileHistory.blameTraceLatest')}
                      </Button>
                    )}
                    <span className="type-badge rounded-[var(--radius-pill)] border border-[var(--border)] bg-[var(--surface-raised)] px-2 py-0.5 font-mono text-[var(--text-secondary)]">
                      @{currentBlameFrame.label}
                    </span>
                    <span className="type-meta text-[var(--text-quaternary)]">
                      {t('fileHistory.blameTraceDepth', { depth: traceStack.length - 1 })}
                    </span>
                  </>
                )}

                {!loadingBlame && blameRows.length > 0 && (
                  <span className="type-meta-mono tabular-nums text-[var(--text-tertiary)]">
                    {t('fileHistory.blameLineCount', { count: blameRows.length })}
                  </span>
                )}

                <span className="hidden type-meta text-[var(--text-quaternary)] lg:inline">
                  {t('fileHistory.blameHint')}
                </span>
              </div>

              {/* 纯中性灰度年龄图例（近深远浅） */}
              <div className="flex shrink-0 items-center gap-1.5 type-meta text-[var(--text-tertiary)]">
                <span>{t('fileHistory.blameAgeLegendNear')}</span>
                <span aria-hidden="true" className="inline-flex items-center gap-0.5">
                  {BLAME_LEGEND_TIERS.map((tier) => (
                    <span
                      key={tier}
                      className="h-2.5 w-2 rounded-[2px]"
                      style={{ backgroundColor: blameAgeTierColorVar(tier) }}
                    />
                  ))}
                </span>
                <span>{t('fileHistory.blameAgeLegendFar')}</span>
              </div>
            </div>

            {loadingBlame ? (
              <div className="flex flex-1 items-center justify-center p-6">
                <span className="type-compact text-[var(--text-tertiary)]">
                  {t('fileHistory.blameLoading')}
                </span>
              </div>
            ) : blameError ? (
              <div className="flex flex-1 items-center justify-center p-6">
                <EmptyState
                  variant="embedded"
                  eyebrow="ERROR"
                  title={t('review.loadFailed')}
                  description={blameError}
                  action={
                    <div className="flex items-center gap-2">
                      {previousBlameFrame && (
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => setTraceStack((prev) => popBlameTraceFrame(prev))}
                        >
                          {t('fileHistory.blameTraceBack', { label: previousBlameFrame.label })}
                        </Button>
                      )}
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => void loadBlameForFrame(currentBlameFrame)}
                      >
                        {t('review.retry')}
                      </Button>
                    </div>
                  }
                  className="max-w-[460px]"
                />
              </div>
            ) : blameResult?.isBinary ? (
              <div className="flex flex-1 items-center justify-center p-6">
                <EmptyState
                  variant="embedded"
                  eyebrow="BINARY"
                  title={t('fileHistory.blameBinaryTitle')}
                  description={t('fileHistory.blameBinaryDesc')}
                  className="max-w-[440px]"
                />
              </div>
            ) : blameResult?.tooLarge ? (
              <div className="flex flex-1 items-center justify-center p-6">
                <EmptyState
                  variant="embedded"
                  eyebrow="LARGE FILE"
                  title={t('fileHistory.blameTooLargeTitle', {
                    size: formatFileByteSize(blameResult.byteSize),
                  })}
                  description={t('fileHistory.blameTooLargeDesc')}
                  className="max-w-[460px]"
                />
              </div>
            ) : blameRows.length === 0 ? (
              <div className="flex flex-1 items-center justify-center p-6">
                <EmptyState
                  variant="embedded"
                  eyebrow="BLAME"
                  title={t('fileHistory.blameEmptyTitle')}
                  description={t('fileHistory.blameEmptyDesc')}
                  className="max-w-[440px]"
                />
              </div>
            ) : (
              <div
                ref={blameScrollRef}
                onWheel={(event) => handleBlameCodeWheel(blameScrollKey, false, event)}
                className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain"
              >
                <div
                  className="relative w-full"
                  style={{ height: `${blameVirtualizer.getTotalSize()}px` }}
                >
                  {blameVirtualizer.getVirtualItems().map((vItem) => {
                    const row = blameRows[vItem.index]
                    if (!row) return null
                    const isHighlighted = activeBlameCommitHash === row.commitHash
                    const showTopDivider = row.isGroupStart && vItem.index > 0

                    return (
                      <div
                        key={row.lineNumber}
                        onClick={() =>
                          setActiveBlameCommitHash((prev) =>
                            prev === row.commitHash ? null : row.commitHash,
                          )
                        }
                        style={{
                          position: 'absolute',
                          top: 0,
                          left: 0,
                          width: '100%',
                          height: `${vItem.size}px`,
                          transform: `translateY(${vItem.start}px)`,
                        }}
                        className={cn(
                          'flex items-stretch cursor-pointer transition-[background-color] duration-150',
                          showTopDivider && 'border-t border-[var(--border-subtle)]',
                          isHighlighted
                            ? 'bg-[var(--selected-strong)]'
                            : 'hover:bg-[var(--surface-hover)]',
                        )}
                      >
                        {/* 左侧 248px Blame 注释槽 + 3px 纯中性灰度热力年龄条 */}
                        <div className="flex w-[248px] shrink-0 select-none items-stretch border-r border-[var(--border-subtle)] bg-[var(--surface)]">
                          <span
                            aria-hidden="true"
                            className="w-[3px] shrink-0 self-stretch"
                            style={{ backgroundColor: row.ageColorVar }}
                          />
                          {row.isGroupStart ? (
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation()
                                setActiveBlameCommitHash((prev) =>
                                  prev === row.commitHash ? null : row.commitHash,
                                )
                              }}
                              title={
                                row.isUncommitted
                                  ? t('fileHistory.blameUncommittedSummary')
                                  : `${row.shortHash} · ${row.author} · ${row.summary}`
                              }
                              className="focus-ring flex min-w-0 flex-1 items-center justify-between gap-2 px-2 text-left cursor-pointer"
                            >
                              <span
                                className={cn(
                                  'type-meta-mono shrink-0',
                                  row.isUncommitted
                                    ? 'text-[var(--text-tertiary)]'
                                    : 'font-medium text-[var(--text-primary)]',
                                )}
                              >
                                {row.isUncommitted
                                  ? t('fileHistory.blameUncommitted')
                                  : row.shortHash}
                              </span>
                              <span className="type-meta min-w-0 flex-1 truncate text-[var(--text-secondary)]">
                                {row.isUncommitted ? '' : row.author}
                              </span>
                              <span className="type-meta shrink-0 tabular-nums text-[var(--text-tertiary)]">
                                {row.isUncommitted
                                  ? ''
                                  : formatRelativeTime(row.authoredAt, locale)}
                              </span>
                            </button>
                          ) : (
                            <div className="flex-1" />
                          )}
                        </div>

                        {/* 行号槽 */}
                        <span className="type-meta-mono flex w-11 shrink-0 select-none items-center justify-end border-r border-[var(--border-subtle)] bg-[var(--surface-raised)] pr-2 tabular-nums text-[var(--text-quaternary)]">
                          {row.lineNumber}
                        </span>

                        {/* 同步横向滚动代码单元格 */}
                        <BlameCodeCell
                          content={row.content}
                          language={blameLanguage}
                          codeScrollKey={blameScrollKey}
                          initialScrollLeft={getBlameScrollLeft(blameScrollKey)}
                          onCodeScroll={handleBlameCodeScroll}
                        />
                      </div>
                    )
                  })}
                </div>
              </div>
            )}
          </div>

          {/* 浮层提交信息气泡（点击任意 Blame 块弹出，Esc 或 × 关闭） */}
          <AnimatePresence>
            {activeBlameRow && (
              <motion.div
                role="dialog"
                aria-label={activeBlameRow.shortHash}
                initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.98 }}
                animate={reducedMotion ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
                exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 6, scale: 0.98 }}
                transition={
                  reducedMotion ? motionTransitions.reduced : motionTransitions.easeSoft
                }
                className="absolute right-8 bottom-8 z-20 w-[372px] max-w-[calc(100%-4rem)] rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)] p-4 shadow-[var(--shadow-elevated)]"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="type-meta-mono inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] px-2 py-0.5 font-medium text-[var(--text-primary)]">
                      <GitCommitHorizontal className="h-3 w-3 text-[var(--text-tertiary)]" strokeWidth={1.65} />
                      {activeBlameRow.isUncommitted
                        ? t('fileHistory.blameUncommitted')
                        : activeBlameRow.shortHash}
                    </span>
                    {!activeBlameRow.isUncommitted && (
                      <span className="type-meta-mono tabular-nums text-[var(--text-tertiary)]">
                        {formatCompactCommitDate(activeBlameRow.authoredAt)}
                      </span>
                    )}
                  </div>

                  <Tooltip content={t('fileHistory.blamePopoverClose')} side="left">
                    <button
                      type="button"
                      aria-label={t('fileHistory.blamePopoverClose')}
                      onClick={() => setActiveBlameCommitHash(null)}
                      className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      <X className="h-3.5 w-3.5" strokeWidth={1.75} />
                    </button>
                  </Tooltip>
                </div>

                <p className="type-body-medium mt-2 text-[var(--text-primary)] [overflow-wrap:anywhere]">
                  {activeBlameRow.isUncommitted
                    ? t('fileHistory.blameUncommittedSummary')
                    : activeBlameRow.summary}
                </p>

                {!activeBlameRow.isUncommitted && (
                  <p className="type-meta-mono mt-1.5 truncate text-[var(--text-tertiary)]">
                    {activeBlameRow.author}
                    {activeBlameRow.authorEmail ? ` <${activeBlameRow.authorEmail}>` : ''}
                  </p>
                )}

                {!activeBlameRow.isUncommitted && (
                  <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-[var(--border-subtle)] pt-3">
                    <Button
                      variant="secondary"
                      size="sm"
                      className="h-7 px-2.5 type-meta"
                      onClick={() => void handleViewDiffFromBlame(activeBlameRow)}
                    >
                      {t('fileHistory.blameViewDiffAction')}
                    </Button>

                    <Tooltip
                      content={
                        activeParentTarget ? '' : t('fileHistory.blameNoParentTooltip')
                      }
                      side="top"
                    >
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={!activeParentTarget}
                        className="h-7 px-2.5 type-meta"
                        onClick={() => {
                          if (!activeParentTarget) return
                          setTraceStack((prev) =>
                            pushBlameTraceFrame(prev, {
                              filePath: activeParentTarget.filePath,
                              rev: activeParentTarget.rev,
                              label: activeParentTarget.label,
                              fromCommitShortHash: activeBlameRow.shortHash,
                            }),
                          )
                          setActiveBlameCommitHash(null)
                        }}
                      >
                        {t('fileHistory.blameTraceParentAction')}
                      </Button>
                    </Tooltip>

                    <Button
                      variant="secondary"
                      size="sm"
                      className="h-7 px-2.5 type-meta"
                      leftIcon={
                        copiedHashKey === 'blame-popover' ? (
                          <Check className="h-3 w-3 text-[var(--success)]" strokeWidth={1.75} />
                        ) : (
                          <Copy className="h-3 w-3" strokeWidth={1.65} />
                        )
                      }
                      onClick={() =>
                        triggerCopyHash(activeBlameRow.commitHash, 'blame-popover')
                      }
                    >
                      {t('fileHistory.blameCopyHashAction')}
                    </Button>
                  </div>
                )}
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      )}

      {/* 恢复历史文件版本二次确认弹窗（默认焦点落在取消按钮） */}
      <ConfirmDialog
        open={pendingRestore !== null}
        onOpenChange={(open) => {
          if (!open && !restoring) setPendingRestore(null)
        }}
        title={t('fileHistory.restoreConfirmTitle')}
        description={
          pendingRestore
            ? t('fileHistory.restoreConfirmDesc', {
                hash: pendingRestore.shortHash,
                subject: pendingRestore.subject,
                path: pendingRestore.pathAtCommit,
              })
            : ''
        }
        confirmText={t('fileHistory.restoreConfirmButton')}
        destructive
        isLoading={restoring}
        onConfirm={handleConfirmRestore}
      />
    </motion.section>
  )
}

function BlameCodeCell({
  content,
  language,
  codeScrollKey,
  initialScrollLeft,
  onCodeScroll,
}: {
  content: string
  language: string | null
  codeScrollKey: string
  initialScrollLeft: number
  onCodeScroll: (key: string, el: HTMLDivElement) => void
}) {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const target = Math.min(initialScrollLeft, Math.max(0, el.scrollWidth - el.clientWidth))
    if (Math.abs(el.scrollLeft - target) >= 1) {
      el.scrollLeft = target
    }
  }, [codeScrollKey, initialScrollLeft])

  return (
    <div
      ref={ref}
      data-review-code-scroll={codeScrollKey}
      onScroll={(event) => onCodeScroll(codeScrollKey, event.currentTarget)}
      className="type-code flex h-full min-w-0 flex-1 items-center overflow-x-auto overflow-y-hidden whitespace-pre px-3 text-[var(--text-primary)] scrollbar-hidden"
    >
      <span className="inline-block pr-4">
        {renderCodeContent(content, 'context', language)}
      </span>
    </div>
  )
}
