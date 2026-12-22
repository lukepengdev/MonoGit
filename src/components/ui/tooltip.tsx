import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { cn } from '@/lib/utils'
import {
  TOOLTIP_OPEN_DELAY_MS,
  computeTooltipPosition,
  sharedTooltipCoordinator,
  type TooltipSide,
} from './tooltip-core'

export interface TooltipProps {
  content: string
  side?: TooltipSide
  children: ReactNode
  className?: string
  disabled?: boolean
  delayMs?: number
}

let keyboardModality = false
let modalityTrackingBound = false

function ensureKeyboardModalityTracking() {
  if (modalityTrackingBound || typeof window === 'undefined') return
  modalityTrackingBound = true

  window.addEventListener(
    'keydown',
    (event) => {
      if (
        event.key === 'Tab' ||
        event.key === 'ArrowUp' ||
        event.key === 'ArrowDown' ||
        event.key === 'ArrowLeft' ||
        event.key === 'ArrowRight' ||
        event.key === 'Home' ||
        event.key === 'End'
      ) {
        keyboardModality = true
      } else if (event.key === 'Escape') {
        keyboardModality = false
      }
    },
    true,
  )

  window.addEventListener(
    'pointerdown',
    () => {
      keyboardModality = false
    },
    true,
  )

  window.addEventListener('blur', () => {
    keyboardModality = false
  })
}

function measureAnchorRect(triggerEl: HTMLElement | null): DOMRect | null {
  if (!triggerEl) return null
  const rect = triggerEl.getBoundingClientRect()
  if (rect.width > 0 && rect.height > 0) return rect
  const childEl = triggerEl.firstElementChild
  if (childEl instanceof HTMLElement) {
    const childRect = childEl.getBoundingClientRect()
    if (childRect.width > 0 && childRect.height > 0) return childRect
  }
  return rect
}

/**
 * 轻量悬浮提示（MW-I4）：用于纯图标按钮与快捷键提示。
 * 通过 Portal 脱离局部裁切容器，支持自动翻转避让视口边缘、全局单实例协调与连续悬停即时切换。
 */
export function Tooltip({
  content,
  side = 'top',
  children,
  className,
  disabled = false,
  delayMs = TOOLTIP_OPEN_DELAY_MS,
}: TooltipProps) {
  const [open, setOpen] = useState(false)
  const [animateEnter, setAnimateEnter] = useState(true)
  const [position, setPosition] = useState<{
    top: number
    left: number
    transformOrigin: string
    ready: boolean
  }>({
    top: 0,
    left: 0,
    transformOrigin: '50% 50%',
    ready: false,
  })

  const tooltipId = useId()
  const triggerRef = useRef<HTMLSpanElement>(null)
  const tooltipRef = useRef<HTMLSpanElement>(null)
  const openTimerRef = useRef<number | null>(null)
  const suppressedUntilLeaveRef = useRef(false)
  const trimmedContent = content.trim()
  const isEnabled = !disabled && trimmedContent.length > 0

  const clearOpenTimer = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current)
      openTimerRef.current = null
    }
  }, [])

  const closeImmediately = useCallback(
    (keepWarm: boolean) => {
      clearOpenTimer()
      sharedTooltipCoordinator.deactivate(tooltipId, { keepWarm })
      setOpen(false)
      setPosition((prev) => (prev.ready ? { ...prev, ready: false } : prev))
    },
    [clearOpenTimer, tooltipId],
  )

  const openNow = useCallback(
    (shouldAnimate: boolean) => {
      clearOpenTimer()
      if (!isEnabled) return
      setAnimateEnter(shouldAnimate)
      setPosition((prev) => (prev.ready ? { ...prev, ready: false } : prev))
      sharedTooltipCoordinator.activate(tooltipId, () => {
        clearOpenTimer()
        setOpen(false)
        setPosition((prev) => (prev.ready ? { ...prev, ready: false } : prev))
      })
      setOpen(true)
    },
    [clearOpenTimer, isEnabled, tooltipId],
  )

  useEffect(() => {
    ensureKeyboardModalityTracking()
  }, [])

  useEffect(() => {
    if (!isEnabled) {
      closeImmediately(false)
    }
  }, [isEnabled, closeImmediately])

  useEffect(() => {
    return () => {
      clearOpenTimer()
      sharedTooltipCoordinator.deactivate(tooltipId, { keepWarm: false })
    }
  }, [clearOpenTimer, tooltipId])

  useLayoutEffect(() => {
    if (!open || !isEnabled) return
    const tooltipEl = tooltipRef.current
    const anchorRect = measureAnchorRect(triggerRef.current)
    if (!tooltipEl || !anchorRect || (anchorRect.width === 0 && anchorRect.height === 0)) {
      closeImmediately(false)
      return
    }

    const width = tooltipEl.offsetWidth || tooltipEl.getBoundingClientRect().width
    const height = tooltipEl.offsetHeight || tooltipEl.getBoundingClientRect().height
    if (width === 0 && height === 0) return

    const computed = computeTooltipPosition({
      anchor: {
        top: anchorRect.top,
        left: anchorRect.left,
        width: anchorRect.width,
        height: anchorRect.height,
        right: anchorRect.right,
        bottom: anchorRect.bottom,
      },
      tooltip: { width, height },
      preferredSide: side,
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
      },
    })

    setPosition({
      top: computed.top,
      left: computed.left,
      transformOrigin: computed.transformOrigin,
      ready: true,
    })
  }, [open, isEnabled, trimmedContent, side, closeImmediately])

  useEffect(() => {
    if (!open) return

    const dismiss = () => {
      sharedTooltipCoordinator.dismissActive({ resetWarm: true })
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        dismiss()
      }
    }

    window.addEventListener('scroll', dismiss, { capture: true, passive: true })
    window.addEventListener('resize', dismiss, { passive: true })
    window.addEventListener('blur', dismiss)
    window.addEventListener('keydown', handleKeyDown)

    return () => {
      window.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('resize', dismiss)
      window.removeEventListener('blur', dismiss)
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [open])

  const handlePointerEnter = (event: React.PointerEvent<HTMLSpanElement>) => {
    if (event.pointerType === 'touch' || !isEnabled || suppressedUntilLeaveRef.current) return
    clearOpenTimer()
    if (delayMs <= 0 || sharedTooltipCoordinator.isWarm()) {
      openNow(false)
      return
    }
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = null
      openNow(true)
    }, delayMs)
  }

  const handlePointerLeave = (event: React.PointerEvent<HTMLSpanElement>) => {
    if (event.pointerType === 'touch') return
    suppressedUntilLeaveRef.current = false
    clearOpenTimer()
    if (open) {
      closeImmediately(true)
    }
  }

  const handlePointerDownCapture = (event: React.PointerEvent<HTMLSpanElement>) => {
    if (event.pointerType === 'touch') return
    suppressedUntilLeaveRef.current = true
    clearOpenTimer()
    if (open) {
      closeImmediately(false)
    } else {
      sharedTooltipCoordinator.dismissActive({ resetWarm: true })
    }
  }

  const handleWheel = () => {
    clearOpenTimer()
    if (open) {
      closeImmediately(false)
    }
  }

  const handleFocus = (event: React.FocusEvent<HTMLSpanElement>) => {
    if (!isEnabled || !keyboardModality) return
    const target = event.target
    if (target instanceof HTMLElement) {
      let isFocusVisible = true
      try {
        isFocusVisible = target.matches(':focus-visible')
      } catch {
        isFocusVisible = true
      }
      if (!isFocusVisible) return
    }
    openNow(false)
  }

  const handleBlur = () => {
    clearOpenTimer()
    if (open) {
      closeImmediately(false)
    }
  }

  const tooltipNode =
    open && isEnabled ? (
      <span
        ref={tooltipRef}
        id={tooltipId}
        role="tooltip"
        style={{
          top: `${position.top}px`,
          left: `${position.left}px`,
          transformOrigin: position.transformOrigin,
          visibility: position.ready ? 'visible' : 'hidden',
        }}
        className={cn(
          'type-meta pointer-events-none fixed z-[80] w-max max-w-[260px] break-words select-none rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1 text-[var(--text-primary)] shadow-[var(--shadow-elevated)]',
          position.ready && animateEnter && 'mono-tooltip-animate',
        )}
      >
        {trimmedContent}
      </span>
    ) : null

  return (
    <>
      <span
        ref={triggerRef}
        aria-describedby={open && isEnabled ? tooltipId : undefined}
        className={cn('inline-flex', className)}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        onPointerDownCapture={handlePointerDownCapture}
        onWheel={handleWheel}
        onFocus={handleFocus}
        onBlur={handleBlur}
      >
        {children}
      </span>
      {tooltipNode && typeof document !== 'undefined'
        ? createPortal(tooltipNode, document.body)
        : tooltipNode}
    </>
  )
}
