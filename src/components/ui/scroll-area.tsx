import {
  useCallback,
  useEffect,
  useRef,
  type MouseEventHandler,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { cn } from '@/lib/utils'
import {
  SCROLLBAR_HIDE_DELAY_MS,
  computeScrollTopFromDrag,
  computeScrollTopFromTrackClick,
  computeScrollbarMetrics,
  isOffsetWithinThumb,
  isPointInsideRect,
  type ScrollbarMetrics,
} from './scroll-area-core'

export interface OverlayScrollAreaProps {
  as?: 'div' | 'nav'
  ariaLabel?: string
  className?: string
  viewportClassName?: string
  thumbClassName?: string
  thumbInset?: number
  autoHide?: boolean
  scrollResetKey?: string | number
  onViewportClick?: MouseEventHandler<HTMLElement>
  children: ReactNode
}

interface DragSession {
  pointerId: number
  prevUserSelect: string
  prevCursor: string
  cleanupWindowListeners: () => void
}

type EndDragReason = 'blur' | 'unmount' | 'non-scrollable' | 'reset'

/**
 * Mono 2.0 无占位悬浮细滚动指示条容器：
 * 隐藏原生滚动条以免占用布局宽度并受系统常驻设置影响；
 * 静止态保持 4px 细指示条并在停滚 800ms 后淡出，悬停轨道时平滑展开至 8px 并支持滑块拖拽与点轨跳转。
 */
export function OverlayScrollArea({
  as = 'div',
  ariaLabel,
  className,
  viewportClassName,
  thumbClassName = 'right-1',
  thumbInset = 8,
  autoHide = true,
  scrollResetKey,
  onViewportClick,
  children,
}: OverlayScrollAreaProps) {
  const safeInset = Number.isFinite(thumbInset) ? Math.max(0, thumbInset) : 8

  const viewportRef = useRef<HTMLElement | null>(null)
  const setViewportNode = useCallback((node: HTMLElement | null) => {
    viewportRef.current = node
  }, [])
  const trackRef = useRef<HTMLDivElement>(null)
  const thumbRef = useRef<HTMLSpanElement>(null)

  const hideTimerRef = useRef<number | null>(null)
  const rafRef = useRef<number | null>(null)
  const hoveredRef = useRef(false)
  const draggingRef = useRef(false)
  const dragSessionRef = useRef<DragSession | null>(null)
  const lastScrollTopRef = useRef(0)
  const lastScrollLeftRef = useRef(0)
  const prevResetKeyRef = useRef<string | number | undefined>(scrollResetKey)

  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current)
      hideTimerRef.current = null
    }
  }, [])

  const setInteractiveAttributes = useCallback((hovered: boolean, dragging: boolean) => {
    const expanded = hovered || dragging
    const targets = [trackRef.current, thumbRef.current]
    for (const target of targets) {
      if (!target) continue
      if (expanded) {
        target.dataset.expanded = 'true'
      } else {
        delete target.dataset.expanded
      }
      if (dragging) {
        target.dataset.dragging = 'true'
      } else {
        delete target.dataset.dragging
      }
    }
  }, [])

  const scheduleAutoHide = useCallback(() => {
    clearHideTimer()
    if (!autoHide || hoveredRef.current || draggingRef.current) return
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = null
      if (!autoHide || hoveredRef.current || draggingRef.current) return
      const track = trackRef.current
      if (track) {
        delete track.dataset.visible
      }
    }, SCROLLBAR_HIDE_DELAY_MS)
  }, [autoHide, clearHideTimer])

  const releaseDragSession = useCallback(() => {
    const session = dragSessionRef.current
    if (!session) return
    session.cleanupWindowListeners()
    dragSessionRef.current = null
    document.body.style.userSelect = session.prevUserSelect
    document.body.style.cursor = session.prevCursor

    const track = trackRef.current
    if (track && typeof track.hasPointerCapture === 'function') {
      try {
        if (track.hasPointerCapture(session.pointerId)) {
          track.releasePointerCapture(session.pointerId)
        }
      } catch {
        // 忽略已失效或不可用的指针捕获释放异常
      }
    }
  }, [])

  const endDrag = useCallback(
    (options?: { reason?: EndDragReason; pointerEvent?: PointerEvent }) => {
      releaseDragSession()
      draggingRef.current = false

      const reason = options?.reason
      if (reason) {
        hoveredRef.current = false
        setInteractiveAttributes(false, false)
        clearHideTimer()
        if (reason === 'non-scrollable' || reason === 'reset' || (reason === 'blur' && autoHide)) {
          const track = trackRef.current
          if (track) {
            delete track.dataset.visible
          }
        }
        return
      }

      const pointerEvent = options?.pointerEvent
      const track = trackRef.current
      const isInsideTrack =
        pointerEvent &&
        pointerEvent.type === 'pointerup' &&
        track !== null &&
        isPointInsideRect(pointerEvent.clientX, pointerEvent.clientY, track.getBoundingClientRect())

      hoveredRef.current = Boolean(isInsideTrack)
      setInteractiveAttributes(hoveredRef.current, false)

      if (hoveredRef.current) {
        clearHideTimer()
      } else {
        scheduleAutoHide()
      }
    },
    [autoHide, clearHideTimer, releaseDragSession, scheduleAutoHide, setInteractiveAttributes],
  )

  const hideThumbImmediately = useCallback(() => {
    endDrag({ reason: 'blur' })
  }, [endDrag])

  const readMetrics = useCallback(
    (element: HTMLElement): ScrollbarMetrics =>
      computeScrollbarMetrics({
        scrollTop: element.scrollTop,
        scrollHeight: element.scrollHeight,
        clientHeight: element.clientHeight,
        inset: safeInset,
      }),
    [safeInset],
  )

  const syncMetrics = useCallback(
    (reveal: boolean): ScrollbarMetrics | null => {
      const element = viewportRef.current
      const track = trackRef.current
      const thumb = thumbRef.current
      if (!element || !track || !thumb) return null

      const metrics = readMetrics(element)
      if (!metrics.scrollable) {
        delete track.dataset.scrollable
        endDrag({ reason: 'non-scrollable' })
        return metrics
      }

      track.dataset.scrollable = 'true'
      thumb.style.height = `${metrics.thumbHeight}px`
      thumb.style.transform = `translateY(${metrics.thumbOffset}px)`

      if (reveal || !autoHide) {
        track.dataset.visible = 'true'
        if (!autoHide || hoveredRef.current || draggingRef.current) {
          clearHideTimer()
        } else {
          scheduleAutoHide()
        }
      }

      return metrics
    },
    [autoHide, clearHideTimer, endDrag, readMetrics, scheduleAutoHide],
  )

  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return

    lastScrollTopRef.current = viewport.scrollTop
    lastScrollLeftRef.current = viewport.scrollLeft
    syncMetrics(false)

    const scheduleSync = () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current)
      }
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null
        syncMetrics(false)
      })
    }

    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleSync) : null
    resizeObserver?.observe(viewport)

    const mutationObserver =
      typeof MutationObserver !== 'undefined' ? new MutationObserver(scheduleSync) : null
    mutationObserver?.observe(viewport, { childList: true, subtree: true })

    viewport.addEventListener('load', scheduleSync, true)
    viewport.addEventListener('input', scheduleSync, true)
    window.addEventListener('blur', hideThumbImmediately)

    return () => {
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
      viewport.removeEventListener('load', scheduleSync, true)
      viewport.removeEventListener('input', scheduleSync, true)
      window.removeEventListener('blur', hideThumbImmediately)
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
      endDrag({ reason: 'unmount' })
    }
  }, [endDrag, hideThumbImmediately, syncMetrics])

  useEffect(() => {
    if (scrollResetKey === undefined) {
      prevResetKeyRef.current = undefined
      return
    }
    if (prevResetKeyRef.current === scrollResetKey) return
    prevResetKeyRef.current = scrollResetKey

    endDrag({ reason: 'reset' })
    if (viewportRef.current) {
      viewportRef.current.scrollTop = 0
      lastScrollTopRef.current = 0
      lastScrollLeftRef.current = viewportRef.current.scrollLeft
    }
    syncMetrics(false)
  }, [scrollResetKey, endDrag, syncMetrics])

  const handleViewportScroll = useCallback(() => {
    const viewport = viewportRef.current
    if (!viewport) return

    const nextTop = viewport.scrollTop
    const nextLeft = viewport.scrollLeft
    if (nextTop === lastScrollTopRef.current && nextLeft !== lastScrollLeftRef.current) {
      lastScrollLeftRef.current = nextLeft
      return
    }

    lastScrollTopRef.current = nextTop
    lastScrollLeftRef.current = nextLeft
    syncMetrics(!draggingRef.current)
  }, [syncMetrics])

  const handleTrackPointerEnter = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.buttons !== 0 && !draggingRef.current) return

      const metrics = syncMetrics(false)
      const track = trackRef.current
      if (!metrics || !metrics.scrollable || !track) return

      hoveredRef.current = true
      clearHideTimer()
      track.dataset.visible = 'true'
      setInteractiveAttributes(true, draggingRef.current)
    },
    [clearHideTimer, setInteractiveAttributes, syncMetrics],
  )

  const handleTrackPointerLeave = useCallback(() => {
    hoveredRef.current = false
    if (draggingRef.current) return

    setInteractiveAttributes(false, false)
    scheduleAutoHide()
  }, [scheduleAutoHide, setInteractiveAttributes])

  const handleTrackPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return

      event.preventDefault()
      event.stopPropagation()

      const viewport = viewportRef.current
      const track = trackRef.current
      const thumb = thumbRef.current
      if (!viewport || !track || !thumb) return

      const metrics = syncMetrics(false)
      if (!metrics || !metrics.scrollable) return

      const trackRect = track.getBoundingClientRect()
      const clickOffsetInTrack = event.clientY - trackRect.top
      const hitThumb =
        event.target === thumb ||
        isOffsetWithinThumb(clickOffsetInTrack, metrics.thumbOffset, metrics.thumbHeight)

      if (!hitThumb) {
        const jumpedScrollTop = computeScrollTopFromTrackClick({
          clickOffsetInTrack,
          thumbHeight: metrics.thumbHeight,
          maxScroll: metrics.maxScroll,
          maxThumbOffset: metrics.maxThumbOffset,
        })
        viewport.scrollTop = jumpedScrollTop
        lastScrollTopRef.current = viewport.scrollTop
        syncMetrics(false)
      }

      releaseDragSession()

      const pointerId = event.pointerId
      const startClientY = event.clientY
      const startScrollTop = viewport.scrollTop

      hoveredRef.current = true
      draggingRef.current = true
      clearHideTimer()
      track.dataset.visible = 'true'
      setInteractiveAttributes(true, true)

      const prevUserSelect = document.body.style.userSelect
      const prevCursor = document.body.style.cursor
      document.body.style.userSelect = 'none'
      document.body.style.cursor = 'grabbing'

      try {
        track.setPointerCapture(pointerId)
      } catch {
        // ignore pointer capture unavailability
      }

      const handleWindowPointerMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== pointerId) return
        const activeViewport = viewportRef.current
        if (!activeViewport) return

        const latestMetrics = readMetrics(activeViewport)
        if (!latestMetrics.scrollable) {
          endDrag({ reason: 'non-scrollable' })
          return
        }

        const nextScrollTop = computeScrollTopFromDrag({
          startScrollTop,
          startClientY,
          currentClientY: moveEvent.clientY,
          maxScroll: latestMetrics.maxScroll,
          maxThumbOffset: latestMetrics.maxThumbOffset,
        })
        activeViewport.scrollTop = nextScrollTop
        lastScrollTopRef.current = activeViewport.scrollTop
        syncMetrics(false)
      }

      const handleWindowPointerUp = (upEvent: PointerEvent) => {
        if (upEvent.pointerId !== pointerId) return
        endDrag({ pointerEvent: upEvent })
      }

      const handleWindowPointerCancel = (cancelEvent: PointerEvent) => {
        if (cancelEvent.pointerId !== pointerId) return
        endDrag({ pointerEvent: cancelEvent })
      }

      window.addEventListener('pointermove', handleWindowPointerMove)
      window.addEventListener('pointerup', handleWindowPointerUp)
      window.addEventListener('pointercancel', handleWindowPointerCancel)

      dragSessionRef.current = {
        pointerId,
        prevUserSelect,
        prevCursor,
        cleanupWindowListeners: () => {
          window.removeEventListener('pointermove', handleWindowPointerMove)
          window.removeEventListener('pointerup', handleWindowPointerUp)
          window.removeEventListener('pointercancel', handleWindowPointerCancel)
        },
      }
    },
    [clearHideTimer, endDrag, readMetrics, releaseDragSession, setInteractiveAttributes, syncMetrics],
  )

  const sharedViewportClass = cn(
    'scrollbar-hidden min-h-0 flex-1 overflow-y-auto overscroll-contain',
    viewportClassName,
  )

  return (
    <div className={cn('relative flex min-h-0 flex-1 flex-col', className)}>
      {as === 'nav' ? (
        <nav
          ref={setViewportNode}
          aria-label={ariaLabel}
          onScroll={handleViewportScroll}
          onClick={onViewportClick}
          className={sharedViewportClass}
        >
          {children}
        </nav>
      ) : (
        <div
          ref={setViewportNode}
          aria-label={ariaLabel}
          onScroll={handleViewportScroll}
          onClick={onViewportClick}
          className={sharedViewportClass}
        >
          {children}
        </div>
      )}

      <div
        ref={trackRef}
        aria-hidden="true"
        style={{ top: `${safeInset}px`, bottom: `${safeInset}px` }}
        onPointerEnter={handleTrackPointerEnter}
        onPointerLeave={handleTrackPointerLeave}
        onPointerDown={handleTrackPointerDown}
        onClick={(event) => event.stopPropagation()}
        className={cn(
          'pointer-events-none absolute -mr-0.5 z-20 w-3 cursor-pointer rounded-[var(--radius-pill)] bg-transparent opacity-0 select-none touch-none transition-[opacity,background-color] duration-200 motion-reduce:transition-none data-[scrollable=true]:pointer-events-auto data-[visible=true]:opacity-100 data-[expanded=true]:bg-[var(--accent-soft)] data-[dragging=true]:cursor-grabbing',
          thumbClassName,
        )}
      >
        <span
          ref={thumbRef}
          className="absolute right-0.5 top-0 block w-1 cursor-grab rounded-[var(--radius-pill)] bg-[var(--text-quaternary)] opacity-75 transition-[width,background-color,opacity] duration-150 motion-reduce:transition-none data-[expanded=true]:w-2 data-[expanded=true]:bg-[var(--text-tertiary)] data-[expanded=true]:opacity-90 data-[expanded=true]:hover:bg-[var(--text-secondary)] data-[expanded=true]:hover:opacity-100 data-[dragging=true]:w-2 data-[dragging=true]:cursor-grabbing data-[expanded=true]:data-[dragging=true]:bg-[var(--text-secondary)] data-[expanded=true]:data-[dragging=true]:opacity-100"
        />
      </div>
    </div>
  )
}
