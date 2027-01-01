import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { hasOpenDialog } from '@/components/ui'
import { useShortcuts } from '@/lib/shortcuts'
import { codeRowHeight, useTheme } from '@/lib/theme'
import { isEditableTarget } from '@/lib/utils'
import { activeFileIndexAt, resolveReviewFileStep } from './commit-review-helpers'
import type { DiffViewMode } from './DiffViewerPane'

export interface UseAllFilesReviewOverlayOptions<
  TFile,
  TRow extends { key: string },
  TIdentity extends string | number,
> {
  sessionKey: string
  diffMode: DiffViewMode
  wordWrap: boolean
  isVisible: boolean
  files: readonly TFile[]
  getFileIdentity: (file: TFile, index: number) => TIdentity
  isFileExpanded: (file: TFile) => boolean
  onExpandFile: (file: TFile, fileIndex: number) => void
  rows: readonly TRow[]
  fileHeaderIndexes: readonly number[]
  fileEndIndexes: readonly number[]
  estimateRowSize: (index: number, lineHeight: number) => number
  headerMeasureKey?: unknown
  fileHeaderHeight?: number
  defaultSummaryHeaderHeight?: number
}

/**
 * 「全部文件」连续文档流审阅视图协调 Hook（ChangesReviewPane / CommitReviewPane 共用）：
 * 统一托管顶部摘要高与滚动条宽测量、ResizeObserver、ref 直写 `style.transform` 零重渲染吸顶头同步、
 * 滚动锚点记录与 `useLayoutEffect` 补偿、折叠回顶守卫及 `⌥↑↓` 文件步进快捷键。
 */
export function useAllFilesReviewOverlay<
  TFile,
  TRow extends { key: string },
  TIdentity extends string | number,
>({
  sessionKey,
  diffMode,
  wordWrap,
  isVisible,
  files,
  getFileIdentity,
  isFileExpanded,
  onExpandFile,
  rows,
  fileHeaderIndexes,
  fileEndIndexes,
  estimateRowSize,
  headerMeasureKey,
  fileHeaderHeight = 44,
  defaultSummaryHeaderHeight = 120,
}: UseAllFilesReviewOverlayOptions<TFile, TRow, TIdentity>) {
  const shortcuts = useShortcuts()
  const { uiFontSize, codeFontSize, fontPreference } = useTheme()
  const lineHeight = codeRowHeight(codeFontSize)

  const isFileExpandedRef = useRef(isFileExpanded)
  isFileExpandedRef.current = isFileExpanded
  const onExpandFileRef = useRef(onExpandFile)
  onExpandFileRef.current = onExpandFile
  const estimateRowSizeRef = useRef(estimateRowSize)
  estimateRowSizeRef.current = estimateRowSize

  const paneRootRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const headerRef = useRef<HTMLDivElement>(null)
  const pinnedHeaderRef = useRef<HTMLDivElement>(null)

  const pendingJumpIdentityRef = useRef<TIdentity | null>(null)
  const lockedActiveRef = useRef<{ identity: TIdentity; scrollTop: number } | null>(null)
  const focusHeaderRafRef = useRef<number | null>(null)
  const suppressAnchorRef = useRef(false)
  const anchorRef = useRef<{
    sessionKey: string
    diffMode: DiffViewMode
    identity: TIdentity
    fileStart: number
  } | null>(null)
  const syncOverlayRef = useRef<() => void>(() => {})

  const [headerHeight, setHeaderHeight] = useState(0)
  const [scrollbarWidth, setScrollbarWidth] = useState(0)
  const [overlay, setOverlay] = useState<{
    activeFileIndex: number
    pinnedFileIndex: number | null
  }>({
    activeFileIndex: -1,
    pinnedFileIndex: null,
  })

  const identities = useMemo(
    () => files.map((file, index) => getFileIdentity(file, index)),
    [files, getFileIdentity],
  )
  const indexByIdentity = useMemo(() => {
    const map = new Map<TIdentity, number>()
    identities.forEach((id, idx) => {
      map.set(id, idx)
    })
    return map
  }, [identities])

  const virtualizer = useVirtualizer({
    count: rows.length,
    scrollMargin: headerHeight,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => rows[index]?.key ?? index,
    estimateSize: (index) => estimateRowSizeRef.current(index, lineHeight),
    overscan: 16,
  })

  const virtualItems = virtualizer.getVirtualItems()
  const totalListSize = virtualizer.getTotalSize()

  useLayoutEffect(() => {
    virtualizer.measure()
    virtualizer.getTotalSize()
  }, [virtualizer, codeFontSize, fontPreference, diffMode, wordWrap, rows.length])

  useLayoutEffect(() => {
    pendingJumpIdentityRef.current = null
    lockedActiveRef.current = null
    suppressAnchorRef.current = false
    anchorRef.current = null
    if (focusHeaderRafRef.current !== null) {
      window.cancelAnimationFrame(focusHeaderRafRef.current)
      focusHeaderRafRef.current = null
    }
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0
    }
    setOverlay({ activeFileIndex: -1, pinnedFileIndex: null })
  }, [sessionKey])

  useEffect(
    () => () => {
      if (focusHeaderRafRef.current !== null) {
        window.cancelAnimationFrame(focusHeaderRafRef.current)
        focusHeaderRafRef.current = null
      }
    },
    [],
  )

  const measureHeaderAndScrollbar = useCallback(() => {
    const headerEl = headerRef.current
    const scroller = scrollRef.current
    if (headerEl) {
      const nextHeight = headerEl.offsetHeight
      setHeaderHeight((prev) => (prev === nextHeight ? prev : nextHeight))
    }
    if (scroller) {
      const nextScrollbar = Math.max(0, scroller.offsetWidth - scroller.clientWidth)
      setScrollbarWidth((prev) => (prev === nextScrollbar ? prev : nextScrollbar))
    }
  }, [])

  useLayoutEffect(() => {
    measureHeaderAndScrollbar()
  }, [
    measureHeaderAndScrollbar,
    files.length,
    uiFontSize,
    diffMode,
    rows.length,
    headerMeasureKey,
  ])

  useEffect(() => {
    const headerEl = headerRef.current
    const scroller = scrollRef.current
    if (!headerEl && !scroller) return
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      measureHeaderAndScrollbar()
      syncOverlayRef.current()
    })
    if (headerEl) observer.observe(headerEl)
    if (scroller) observer.observe(scroller)
    return () => observer.disconnect()
  }, [measureHeaderAndScrollbar])

  const recordAnchor = useCallback(() => {
    const scroller = scrollRef.current
    if (!scroller || scroller.scrollTop <= 0 || fileHeaderIndexes.length === 0) {
      anchorRef.current = null
      return
    }
    virtualizer.getTotalSize()
    const cache = virtualizer.measurementsCache
    const stickyTop = scroller.scrollTop
    let anchorFile = 0
    for (let i = 0; i < fileHeaderIndexes.length; i += 1) {
      const start = cache[fileHeaderIndexes[i]]?.start ?? 0
      if (start <= stickyTop) {
        anchorFile = i
      } else {
        break
      }
    }
    const identity = identities[anchorFile]
    if (identity === undefined) {
      anchorRef.current = null
      return
    }
    const rowIndex = fileHeaderIndexes[anchorFile]
    const fileStart = rowIndex !== undefined ? (cache[rowIndex]?.start ?? 0) : 0
    anchorRef.current = {
      sessionKey,
      diffMode,
      identity,
      fileStart,
    }
  }, [diffMode, fileHeaderIndexes, identities, sessionKey, virtualizer])

  const syncOverlayFromScroll = useCallback(() => {
    const scroller = scrollRef.current
    if (!scroller) return
    virtualizer.getTotalSize()
    const cache = virtualizer.measurementsCache
    const scrollTop = scroller.scrollTop
    const summaryEnd = headerHeight || (cache[0]?.start ?? defaultSummaryHeaderHeight)

    const stickyTop = scrollTop
    let nextActiveFileIndex = -1
    const lockedId = lockedActiveRef.current?.identity ?? null
    const lockedIdx = lockedId !== null ? (indexByIdentity.get(lockedId) ?? -1) : -1
    if (lockedIdx >= 0) {
      nextActiveFileIndex = lockedIdx
    } else if (fileHeaderIndexes.length > 0) {
      const atBottom =
        scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 8
      if (atBottom) {
        nextActiveFileIndex = fileHeaderIndexes.length - 1
      } else {
        const firstFileStart = cache[fileHeaderIndexes[0]]?.start ?? summaryEnd
        if (stickyTop + 24 >= firstFileStart) {
          let candidateRowIdx = fileHeaderIndexes[0]
          for (let i = 0; i < fileHeaderIndexes.length; i += 1) {
            const rowIdx = fileHeaderIndexes[i]
            const start = cache[rowIdx]?.start ?? 0
            if (start <= stickyTop + 16) {
              candidateRowIdx = rowIdx
            } else {
              break
            }
          }
          nextActiveFileIndex = activeFileIndexAt(fileHeaderIndexes, candidateRowIdx)
        }
      }
    }

    let nextPinnedFileIndex: number | null = null
    let pinnedTransformY = 0
    if (fileHeaderIndexes.length > 0) {
      let candidateFile = -1
      for (let i = 0; i < fileHeaderIndexes.length; i += 1) {
        const start = cache[fileHeaderIndexes[i]]?.start ?? 0
        if (start <= stickyTop) {
          candidateFile = i
        } else {
          break
        }
      }
      if (candidateFile >= 0) {
        const file = files[candidateFile]
        const start = cache[fileHeaderIndexes[candidateFile]]?.start ?? 0
        const endIdx = fileEndIndexes[candidateFile] ?? fileHeaderIndexes[candidateFile]
        const endBottom = cache[endIdx]?.end ?? start + fileHeaderHeight
        if (file && isFileExpandedRef.current(file) && stickyTop < endBottom) {
          nextPinnedFileIndex = candidateFile
          const delta = endBottom - fileHeaderHeight - stickyTop
          pinnedTransformY = delta < 0 ? Math.max(-fileHeaderHeight, delta) : 0
        }
      }
    }

    if (pinnedHeaderRef.current) {
      pinnedHeaderRef.current.style.transform = `translateY(${pinnedTransformY}px)`
    }

    setOverlay((prev) =>
      prev.activeFileIndex === nextActiveFileIndex &&
      prev.pinnedFileIndex === nextPinnedFileIndex
        ? prev
        : {
            activeFileIndex: nextActiveFileIndex,
            pinnedFileIndex: nextPinnedFileIndex,
          },
    )
  }, [
    defaultSummaryHeaderHeight,
    fileEndIndexes,
    fileHeaderHeight,
    fileHeaderIndexes,
    files,
    headerHeight,
    indexByIdentity,
    virtualizer,
  ])

  syncOverlayRef.current = syncOverlayFromScroll

  useLayoutEffect(() => {
    const scroller = scrollRef.current
    virtualizer.getTotalSize()
    const cache = virtualizer.measurementsCache

    const pendingId = pendingJumpIdentityRef.current
    if (pendingId !== null) {
      const targetIndex = indexByIdentity.get(pendingId)
      const rowIndex = targetIndex !== undefined ? fileHeaderIndexes[targetIndex] : undefined
      const start = rowIndex !== undefined ? cache[rowIndex]?.start : undefined
      if (start !== undefined) {
        pendingJumpIdentityRef.current = null
        suppressAnchorRef.current = false
        virtualizer.scrollToOffset(Math.max(0, start))
        lockedActiveRef.current = {
          identity: pendingId,
          scrollTop: scroller?.scrollTop ?? Math.max(0, start),
        }
        syncOverlayFromScroll()
        recordAnchor()
        return
      }
      if (targetIndex === undefined) {
        pendingJumpIdentityRef.current = null
      }
    }

    const anchor = anchorRef.current
    if (
      !suppressAnchorRef.current &&
      scroller &&
      scroller.scrollTop > 0 &&
      anchor &&
      anchor.sessionKey === sessionKey &&
      anchor.diffMode === diffMode
    ) {
      const anchorIndex = indexByIdentity.get(anchor.identity)
      const rowIndex = anchorIndex !== undefined ? fileHeaderIndexes[anchorIndex] : undefined
      const nextStart = rowIndex !== undefined ? cache[rowIndex]?.start : undefined
      if (nextStart !== undefined && Math.abs(nextStart - anchor.fileStart) >= 1) {
        const delta = nextStart - anchor.fileStart
        virtualizer.scrollToOffset(Math.max(0, scroller.scrollTop + delta))
        if (lockedActiveRef.current) {
          lockedActiveRef.current.scrollTop = scroller.scrollTop
        }
      }
    }

    suppressAnchorRef.current = false
    syncOverlayFromScroll()
    recordAnchor()
  }, [
    diffMode,
    fileHeaderIndexes,
    headerHeight,
    indexByIdentity,
    lineHeight,
    overlay.pinnedFileIndex,
    recordAnchor,
    rows,
    sessionKey,
    syncOverlayFromScroll,
    virtualizer,
  ])

  const handleScroll = useCallback(() => {
    const scroller = scrollRef.current
    if (
      lockedActiveRef.current &&
      scroller &&
      Math.abs(scroller.scrollTop - lockedActiveRef.current.scrollTop) > 2
    ) {
      lockedActiveRef.current = null
    }
    syncOverlayFromScroll()
    recordAnchor()
  }, [recordAnchor, syncOverlayFromScroll])

  const focusFileHeaderToggle = useCallback((fileIndex: number) => {
    if (focusHeaderRafRef.current !== null) {
      window.cancelAnimationFrame(focusHeaderRafRef.current)
    }
    focusHeaderRafRef.current = window.requestAnimationFrame(() => {
      focusHeaderRafRef.current = null
      const target = paneRootRef.current?.querySelector<HTMLElement>(
        `[data-review-file-toggle="${fileIndex}"]`,
      )
      target?.focus({ preventScroll: true })
    })
  }, [])

  const blurFileHeaderToggleIfFocused = useCallback(() => {
    const active = document.activeElement
    if (
      active instanceof HTMLElement &&
      paneRootRef.current?.contains(active) &&
      active.matches('[data-review-file-toggle]')
    ) {
      active.blur()
    }
  }, [])

  const scrollToFileStart = useCallback(
    (fileIndex: number) => {
      const identity = identities[fileIndex]
      const rowIndex = fileHeaderIndexes[fileIndex]
      if (identity === undefined || rowIndex === undefined) return
      virtualizer.getTotalSize()
      const start = virtualizer.measurementsCache[rowIndex]?.start
      if (start !== undefined) {
        virtualizer.scrollToOffset(Math.max(0, start))
      } else {
        virtualizer.scrollToIndex(rowIndex, { align: 'start' })
      }
      lockedActiveRef.current = {
        identity,
        scrollTop: scrollRef.current?.scrollTop ?? Math.max(0, start ?? 0),
      }
      syncOverlayFromScroll()
      recordAnchor()
    },
    [fileHeaderIndexes, identities, recordAnchor, syncOverlayFromScroll, virtualizer],
  )

  const handleJumpToTop = useCallback(() => {
    pendingJumpIdentityRef.current = null
    lockedActiveRef.current = null
    suppressAnchorRef.current = true
    virtualizer.scrollToOffset(0)
    syncOverlayFromScroll()
  }, [syncOverlayFromScroll, virtualizer])

  const handleJumpToFile = useCallback(
    (fileIndex: number) => {
      const file = files[fileIndex]
      const identity = identities[fileIndex]
      if (!file || identity === undefined) return
      suppressAnchorRef.current = true
      if (!isFileExpandedRef.current(file)) {
        pendingJumpIdentityRef.current = identity
        onExpandFileRef.current(file, fileIndex)
        return
      }
      pendingJumpIdentityRef.current = null
      scrollToFileStart(fileIndex)
    },
    [files, identities, scrollToFileStart],
  )

  const collapseScrollGuard = useCallback(
    (fileIndex: number) => {
      if (!scrollRef.current) return
      virtualizer.getTotalSize()
      const rowIndex = fileHeaderIndexes[fileIndex]
      const start =
        rowIndex !== undefined ? (virtualizer.measurementsCache[rowIndex]?.start ?? 0) : 0
      if (start < scrollRef.current.scrollTop) {
        virtualizer.scrollToOffset(Math.max(0, start))
      }
    },
    [fileHeaderIndexes, virtualizer],
  )

  const suppressNextAnchor = useCallback(() => {
    suppressAnchorRef.current = true
  }, [])

  const clearLockedActive = useCallback(() => {
    lockedActiveRef.current = null
  }, [])

  // ⌥↑ / ⌥↓（或自定义文件跳转快捷键）跳转上/下一个文件
  useEffect(() => {
    if (!isVisible) return

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return
      if (hasOpenDialog() || isEditableTarget(event.target)) return
      const delta = shortcuts.matches('reviewNextFile', event)
        ? 1
        : shortcuts.matches('reviewPrevFile', event)
          ? -1
          : 0
      if (delta === 0) return
      if (fileHeaderIndexes.length === 0) return

      const scroller = scrollRef.current
      if (!scroller) return
      virtualizer.getTotalSize()
      const cache = virtualizer.measurementsCache
      const fileStarts = fileHeaderIndexes.map((rowIdx) => cache[rowIdx]?.start ?? 0)
      const lockedIdentity = lockedActiveRef.current?.identity ?? null
      const lockedIndex =
        lockedIdentity !== null ? (indexByIdentity.get(lockedIdentity) ?? null) : null
      const target = resolveReviewFileStep({
        fileStarts,
        scrollTop: scroller.scrollTop,
        lockedFileIndex: lockedIndex,
        delta,
      })

      if (!target) return
      event.preventDefault()
      if (target.kind === 'top') {
        handleJumpToTop()
        blurFileHeaderToggleIfFocused()
        return
      }
      scrollToFileStart(target.fileIndex)
      focusFileHeaderToggle(target.fileIndex)
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [
    blurFileHeaderToggleIfFocused,
    fileHeaderIndexes,
    focusFileHeaderToggle,
    handleJumpToTop,
    indexByIdentity,
    isVisible,
    scrollToFileStart,
    shortcuts,
    virtualizer,
  ])

  return {
    lineHeight,
    paneRootRef,
    scrollRef,
    headerRef,
    pinnedHeaderRef,
    headerHeight,
    scrollbarWidth,
    virtualizer,
    virtualItems,
    totalListSize,
    activeFileIndex: overlay.activeFileIndex,
    pinnedFileIndex: overlay.pinnedFileIndex,
    handleScroll,
    handleJumpToTop,
    handleJumpToFile,
    collapseScrollGuard,
    suppressNextAnchor,
    clearLockedActive,
    resolveJumpTargetIndex: (identity: TIdentity) => indexByIdentity.get(identity),
  }
}
