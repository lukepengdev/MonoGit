import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { hasOpenDialog } from '@/components/ui'
import { useShortcuts } from '@/lib/shortcuts'
import { formatInvokeError, repoFileLinesRange } from '@/lib/tauri'
import {
  computeExpandFetchRange,
  createEmptyExpandedEntry,
  mergeExpandedLinesResult,
  setExpandedGapLoading,
  type ContextGapControl,
  type DiffContextSourceSpec,
  type ExpandedContextEntry,
} from './diff-context-expand'
import {
  searchSplitRows,
  searchUnifiedRows,
  type DiffFindMatch,
  type DiffSearchRow,
} from './diff-search'
import type { DiffViewMode } from './DiffViewerPane'
import type { DiffFindHighlightOptions } from './diff-rows'

const EMPTY_EXPANDED_MAP = new Map<string, ExpandedContextEntry>()

/** 管理多文件或单文件 Diff 的按需上下文展开缓存与异步请求取消保护 */
export function useDiffContextExpand(sessionResetKey: string, repoPath: string) {
  const [store, setStore] = useState<{
    key: string
    map: Map<string, ExpandedContextEntry>
  }>(() => ({
    key: sessionResetKey,
    map: new Map(),
  }))

  const seqRef = useRef(0)
  const storeRef = useRef(store)
  storeRef.current = store

  useEffect(() => {
    seqRef.current += 1
    setStore({ key: sessionResetKey, map: new Map() })
    return () => {
      seqRef.current += 1
    }
  }, [sessionResetKey])

  const entries = store.key === sessionResetKey ? store.map : EMPTY_EXPANDED_MAP

  const expandGap = useCallback(
    async (input: {
      fileKey: string
      source: DiffContextSourceSpec | null
      gap: ContextGapControl
      direction: 'up' | 'down' | 'all'
    }) => {
      const { fileKey, source, gap, direction } = input
      if (!repoPath || !source || gap.loading) return

      const seq = seqRef.current
      const { startLine, endLine } = computeExpandFetchRange({
        oldStart: gap.oldStart,
        oldEnd: gap.oldEnd,
        direction,
      })

      setStore((prev) => {
        const base = prev.key === sessionResetKey ? prev.map : new Map<string, ExpandedContextEntry>()
        const next = new Map(base)
        next.set(
          fileKey,
          setExpandedGapLoading(next.get(fileKey) ?? createEmptyExpandedEntry(), gap.gapId, true),
        )
        return { key: sessionResetKey, map: next }
      })

      try {
        const result = await repoFileLinesRange(
          repoPath,
          source.filePath,
          source.source,
          startLine,
          endLine,
          source.hash,
        )
        if (seqRef.current !== seq) return
        setStore((prev) => {
          const base =
            prev.key === sessionResetKey ? prev.map : new Map<string, ExpandedContextEntry>()
          const next = new Map(base)
          next.set(fileKey, mergeExpandedLinesResult(next.get(fileKey), gap.gapId, result))
          return { key: sessionResetKey, map: next }
        })
      } catch (err) {
        if (seqRef.current !== seq) return
        const msg = formatInvokeError(err)
        setStore((prev) => {
          const base =
            prev.key === sessionResetKey ? prev.map : new Map<string, ExpandedContextEntry>()
          const next = new Map(base)
          next.set(fileKey, setExpandedGapLoading(next.get(fileKey), gap.gapId, false, msg))
          return { key: sessionResetKey, map: next }
        })
      }
    },
    [repoPath, sessionResetKey],
  )

  return {
    entries,
    expandGap,
  }
}

/** 管理 Diff 页内查找条开关、⌘F 快捷键触发、命中高亮与虚拟滚动居中跳转 */
export function useDiffFindController(input: {
  diffMode: DiffViewMode
  unifiedRows: readonly DiffSearchRow[]
  splitRows: readonly DiffSearchRow[]
  resetKey: string
  enabled: boolean
  scrollToRow: (rowIndex: number) => void
}) {
  const { diffMode, unifiedRows, splitRows, resetKey, enabled, scrollToRow } = input
  const shortcuts = useShortcuts()

  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)
  const [focusToken, setFocusToken] = useState(0)

  const matches = useMemo<DiffFindMatch[]>(() => {
    if (!open || !query) return []
    return diffMode === 'unified'
      ? searchUnifiedRows(unifiedRows, query, caseSensitive)
      : searchSplitRows(splitRows, query, caseSensitive)
  }, [caseSensitive, diffMode, open, query, splitRows, unifiedRows])

  useEffect(() => {
    if (!open || !query || matches.length === 0) {
      setActiveIndex(-1)
      return
    }
    setActiveIndex(0)
    scrollToRow(matches[0].rowIndex)
  }, [caseSensitive, diffMode, open, query, resetKey, matches.length]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!enabled) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || hasOpenDialog()) return
      if (shortcuts.matches('diffFind', event)) {
        event.preventDefault()
        event.stopPropagation()
        setOpen(true)
        setFocusToken((n) => n + 1)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [enabled, shortcuts])

  useEffect(() => {
    if (!enabled || !open) return
    const handleEscapeCapture = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || hasOpenDialog()) return
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
    }
    window.addEventListener('keydown', handleEscapeCapture, true)
    return () => window.removeEventListener('keydown', handleEscapeCapture, true)
  }, [enabled, open])

  const openFind = useCallback(() => {
    setOpen(true)
    setFocusToken((n) => n + 1)
  }, [])

  const closeFind = useCallback(() => {
    setOpen(false)
  }, [])

  const goNext = useCallback(() => {
    if (matches.length === 0) return
    const nextIdx = activeIndex >= 0 ? (activeIndex + 1) % matches.length : 0
    setActiveIndex(nextIdx)
    scrollToRow(matches[nextIdx].rowIndex)
  }, [activeIndex, matches, scrollToRow])

  const goPrev = useCallback(() => {
    if (matches.length === 0) return
    const prevIdx =
      activeIndex >= 0 ? (activeIndex - 1 + matches.length) % matches.length : matches.length - 1
    setActiveIndex(prevIdx)
    scrollToRow(matches[prevIdx].rowIndex)
  }, [activeIndex, matches, scrollToRow])

  const activeMatch = activeIndex >= 0 && activeIndex < matches.length ? matches[activeIndex] : null

  const getUnifiedHighlight = useCallback(
    (rowIndex: number): DiffFindHighlightOptions | null => {
      if (!open || !query) return null
      return {
        query,
        caseSensitive,
        activeRange:
          activeMatch && activeMatch.rowIndex === rowIndex
            ? { start: activeMatch.start, end: activeMatch.end }
            : null,
      }
    },
    [activeMatch, caseSensitive, open, query],
  )

  const getSplitHighlight = useCallback(
    (rowIndex: number, side: 'left' | 'right'): DiffFindHighlightOptions | null => {
      if (!open || !query) return null
      const activeApplies =
        activeMatch &&
        activeMatch.rowIndex === rowIndex &&
        (activeMatch.side === 'both' || activeMatch.side === side)
      return {
        query,
        caseSensitive,
        activeRange: activeApplies
          ? { start: activeMatch.start, end: activeMatch.end }
          : null,
      }
    },
    [activeMatch, caseSensitive, open, query],
  )

  return {
    open,
    query,
    caseSensitive,
    activeIndex,
    totalMatches: matches.length,
    focusToken,
    setQuery,
    setCaseSensitive,
    openFind,
    closeFind,
    goNext,
    goPrev,
    getUnifiedHighlight,
    getSplitHighlight,
  }
}
