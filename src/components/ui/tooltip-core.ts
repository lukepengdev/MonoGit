export type TooltipSide = 'top' | 'bottom' | 'left' | 'right'

export interface TooltipRect {
  top: number
  left: number
  width: number
  height: number
  right?: number
  bottom?: number
}

export interface TooltipSize {
  width: number
  height: number
}

export interface TooltipPositionInput {
  anchor: TooltipRect
  tooltip: TooltipSize
  preferredSide: TooltipSide
  viewport: TooltipSize
  sideOffset?: number
  viewportMargin?: number
}

export interface TooltipPositionResult {
  top: number
  left: number
  side: TooltipSide
  transformOrigin: string
}

export const TOOLTIP_SIDE_OFFSET = 6
export const TOOLTIP_VIEWPORT_MARGIN = 8
export const TOOLTIP_OPEN_DELAY_MS = 380
export const TOOLTIP_SKIP_DELAY_WINDOW_MS = 350

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min
  return Math.min(Math.max(value, min), max)
}

function resolveSide(
  preferredSide: TooltipSide,
  spaces: Record<TooltipSide, number>,
  tooltip: TooltipSize,
  sideOffset: number,
): TooltipSide {
  const fits = (side: TooltipSide): boolean => {
    const needed =
      (side === 'top' || side === 'bottom' ? tooltip.height : tooltip.width) + sideOffset
    return spaces[side] >= needed
  }

  if (fits(preferredSide)) return preferredSide

  if (preferredSide === 'top' || preferredSide === 'bottom') {
    const opposite: TooltipSide = preferredSide === 'top' ? 'bottom' : 'top'
    if (fits(opposite)) return opposite
    return spaces.bottom >= spaces.top ? 'bottom' : 'top'
  }

  const opposite: TooltipSide = preferredSide === 'left' ? 'right' : 'left'
  if (fits(opposite)) return opposite

  if (fits('top') || fits('bottom')) {
    return spaces.top >= spaces.bottom ? 'top' : 'bottom'
  }

  return spaces.bottom >= spaces.top ? 'bottom' : 'top'
}

export function computeTooltipPosition({
  anchor,
  tooltip,
  preferredSide,
  viewport,
  sideOffset = TOOLTIP_SIDE_OFFSET,
  viewportMargin = TOOLTIP_VIEWPORT_MARGIN,
}: TooltipPositionInput): TooltipPositionResult {
  const anchorRight = anchor.right ?? anchor.left + anchor.width
  const anchorBottom = anchor.bottom ?? anchor.top + anchor.height
  const anchorCenterX = anchor.left + anchor.width / 2
  const anchorCenterY = anchor.top + anchor.height / 2

  const spaces: Record<TooltipSide, number> = {
    top: anchor.top - viewportMargin,
    bottom: viewport.height - anchorBottom - viewportMargin,
    left: anchor.left - viewportMargin,
    right: viewport.width - anchorRight - viewportMargin,
  }

  const side = resolveSide(preferredSide, spaces, tooltip, sideOffset)

  let rawLeft = 0
  let rawTop = 0

  if (side === 'top') {
    rawLeft = anchorCenterX - tooltip.width / 2
    rawTop = anchor.top - tooltip.height - sideOffset
  } else if (side === 'bottom') {
    rawLeft = anchorCenterX - tooltip.width / 2
    rawTop = anchorBottom + sideOffset
  } else if (side === 'left') {
    rawLeft = anchor.left - tooltip.width - sideOffset
    rawTop = anchorCenterY - tooltip.height / 2
  } else {
    rawLeft = anchorRight + sideOffset
    rawTop = anchorCenterY - tooltip.height / 2
  }

  const maxLeft = Math.max(viewportMargin, viewport.width - tooltip.width - viewportMargin)
  const maxTop = Math.max(viewportMargin, viewport.height - tooltip.height - viewportMargin)

  const left = Math.round(clamp(rawLeft, viewportMargin, maxLeft))
  const top = Math.round(clamp(rawTop, viewportMargin, maxTop))

  const originX = Math.round(clamp(anchorCenterX - left, 0, Math.max(0, tooltip.width)))
  const originY = Math.round(clamp(anchorCenterY - top, 0, Math.max(0, tooltip.height)))

  let transformOrigin = '50% 50%'
  if (side === 'top') {
    transformOrigin = `${originX}px 100%`
  } else if (side === 'bottom') {
    transformOrigin = `${originX}px 0%`
  } else if (side === 'left') {
    transformOrigin = `100% ${originY}px`
  } else {
    transformOrigin = `0% ${originY}px`
  }

  return {
    top,
    left,
    side,
    transformOrigin,
  }
}

export interface TooltipCoordinator {
  isWarm: (now?: number) => boolean
  activate: (id: string, closeSelf: () => void) => void
  deactivate: (id: string, options?: { keepWarm?: boolean }, now?: number) => void
  dismissActive: (options?: { resetWarm?: boolean }) => void
  getActiveId: () => string | null
}

export function createTooltipCoordinator(
  skipDelayWindowMs: number = TOOLTIP_SKIP_DELAY_WINDOW_MS,
): TooltipCoordinator {
  let activeId: string | null = null
  let activeClose: (() => void) | null = null
  let lastClosedAt: number | null = null

  const isWarm = (now: number = Date.now()): boolean => {
    if (activeId !== null) return true
    if (lastClosedAt === null) return false
    return now - lastClosedAt < skipDelayWindowMs
  }

  const activate = (id: string, closeSelf: () => void) => {
    if (activeId !== null && activeId !== id) {
      const prevClose = activeClose
      activeId = null
      activeClose = null
      prevClose?.()
    }
    activeId = id
    activeClose = closeSelf
  }

  const deactivate = (
    id: string,
    options?: { keepWarm?: boolean },
    now: number = Date.now(),
  ) => {
    if (activeId !== id) return
    activeId = null
    activeClose = null
    lastClosedAt = options?.keepWarm === false ? null : now
  }

  const dismissActive = (options?: { resetWarm?: boolean }) => {
    const prevClose = activeClose
    activeId = null
    activeClose = null
    if (options?.resetWarm) {
      lastClosedAt = null
    }
    prevClose?.()
  }

  return {
    isWarm,
    activate,
    deactivate,
    dismissActive,
    getActiveId: () => activeId,
  }
}

export const sharedTooltipCoordinator = createTooltipCoordinator()
