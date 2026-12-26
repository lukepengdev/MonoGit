import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react'
import {
  POPOVER_SIDE_OFFSET,
  POPOVER_VIEWPORT_MARGIN,
  computePopoverPosition,
  isAnchorInViewport,
  type PopoverAlign,
  type PopoverPositionResult,
  type PopoverSide,
} from './popover-core'

export interface UseFloatingPopoverOptions {
  open: boolean
  onClose: (restoreFocus: boolean) => void
  triggerRef: RefObject<HTMLElement | null>
  panelRef: RefObject<HTMLElement | null>
  align?: PopoverAlign
  preferredSide?: PopoverSide
  sideOffset?: number
  viewportMargin?: number
  preferredWidth?: number
  estimatedHeight?: number
  matchAnchorWidth?: boolean
  shouldIgnoreOutsideMouseDown?: (target: Node) => boolean
}

function isSamePosition(
  a: PopoverPositionResult | null,
  b: PopoverPositionResult,
): boolean {
  if (!a) return false
  return (
    a.top === b.top &&
    a.left === b.left &&
    a.width === b.width &&
    a.maxWidth === b.maxWidth &&
    a.maxHeight === b.maxHeight &&
    a.side === b.side &&
    a.transformOrigin === b.transformOrigin
  )
}

/**
 * 通用 Portaled Popover / Select 视口定位与交互 Hook：
 * - 摆脱局部 overflow-hidden 裁切，统一计算 fixed 坐标与左右边界夹紧；
 * - 底部空间不足时自动上翻并限幅 maxHeight；
 * - 退场阶段保留最后坐标，避免 AnimatePresence 退出动画跳闪。
 */
export function useFloatingPopover({
  open,
  onClose,
  triggerRef,
  panelRef,
  align = 'start',
  preferredSide = 'bottom',
  sideOffset = POPOVER_SIDE_OFFSET,
  viewportMargin = POPOVER_VIEWPORT_MARGIN,
  preferredWidth,
  estimatedHeight = 260,
  matchAnchorWidth = false,
  shouldIgnoreOutsideMouseDown,
}: UseFloatingPopoverOptions): PopoverPositionResult | null {
  const [position, setPosition] = useState<PopoverPositionResult | null>(null)
  const shouldIgnoreOutsideMouseDownRef = useRef(shouldIgnoreOutsideMouseDown)
  shouldIgnoreOutsideMouseDownRef.current = shouldIgnoreOutsideMouseDown

  const updatePosition = useCallback(() => {
    const triggerEl = triggerRef.current
    if (!triggerEl || typeof window === 'undefined') return

    const anchorRect = triggerEl.getBoundingClientRect()
    if (anchorRect.width === 0 && anchorRect.height === 0) return

    const viewport = {
      width: window.innerWidth,
      height: window.innerHeight,
    }

    if (!isAnchorInViewport(anchorRect, viewport)) {
      onClose(false)
      return
    }

    const panelEl = panelRef.current
    const floatingWidth =
      panelEl?.offsetWidth || preferredWidth || anchorRect.width || 320
    const floatingHeight = panelEl?.offsetHeight || estimatedHeight

    const next = computePopoverPosition({
      anchor: {
        top: anchorRect.top,
        left: anchorRect.left,
        width: anchorRect.width,
        height: anchorRect.height,
        right: anchorRect.right,
        bottom: anchorRect.bottom,
      },
      floating: {
        width: floatingWidth,
        height: floatingHeight,
      },
      viewport,
      align,
      preferredSide,
      sideOffset,
      viewportMargin,
      matchAnchorWidth,
    })

    setPosition((prev) => (isSamePosition(prev, next) ? prev : next))
  }, [
    align,
    estimatedHeight,
    matchAnchorWidth,
    onClose,
    panelRef,
    preferredSide,
    preferredWidth,
    sideOffset,
    triggerRef,
    viewportMargin,
  ])

  useLayoutEffect(() => {
    if (!open) return
    updatePosition()

    const panelEl = panelRef.current
    if (!panelEl || typeof ResizeObserver === 'undefined') return

    const observer = new ResizeObserver(() => {
      updatePosition()
    })
    observer.observe(panelEl)
    return () => {
      observer.disconnect()
    }
  }, [open, panelRef, updatePosition])

  useEffect(() => {
    if (!open) return

    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (
        triggerRef.current?.contains(target) ||
        panelRef.current?.contains(target) ||
        shouldIgnoreOutsideMouseDownRef.current?.(target)
      ) {
        return
      }
      onClose(false)
    }

    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose(true)
      }
    }

    const handleScroll = (event: Event) => {
      const target = event.target as Node | null
      if (target && panelRef.current?.contains(target)) {
        return
      }
      updatePosition()
    }

    const handleResize = () => {
      updatePosition()
    }

    document.addEventListener('mousedown', handleMouseDown)
    document.addEventListener('keydown', handleKeyDown)
    window.addEventListener('scroll', handleScroll, {
      capture: true,
      passive: true,
    })
    window.addEventListener('resize', handleResize, { passive: true })

    return () => {
      document.removeEventListener('mousedown', handleMouseDown)
      document.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('scroll', handleScroll, true)
      window.removeEventListener('resize', handleResize)
    }
  }, [open, onClose, panelRef, triggerRef, updatePosition])

  return position
}

export type { PopoverAlign, PopoverPositionResult, PopoverSide } from './popover-core'
