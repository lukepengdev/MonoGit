export type PopoverAlign = 'start' | 'end'
export type PopoverSide = 'bottom' | 'top' | 'right'

export interface PopoverRect {
  top: number
  left: number
  width: number
  height: number
  right?: number
  bottom?: number
}

export interface PopoverSize {
  width: number
  height: number
}

export interface PopoverPositionInput {
  anchor: PopoverRect
  floating: PopoverSize
  viewport: PopoverSize
  align?: PopoverAlign
  preferredSide?: PopoverSide
  sideOffset?: number
  viewportMargin?: number
  matchAnchorWidth?: boolean
}

export interface PopoverPositionResult {
  top: number
  left: number
  width?: number
  maxWidth: number
  maxHeight: number
  side: PopoverSide
  transformOrigin: string
}

export const POPOVER_SIDE_OFFSET = 8
export const POPOVER_VIEWPORT_MARGIN = 8
export const POPOVER_MIN_MAX_HEIGHT = 120

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min
  return Math.min(Math.max(value, min), max)
}

export function isAnchorInViewport(
  anchor: PopoverRect,
  viewport: PopoverSize,
): boolean {
  const anchorRight = anchor.right ?? anchor.left + anchor.width
  const anchorBottom = anchor.bottom ?? anchor.top + anchor.height
  return (
    anchorBottom > 0 &&
    anchor.top < viewport.height &&
    anchorRight > 0 &&
    anchor.left < viewport.width
  )
}

export function computePopoverPosition({
  anchor,
  floating,
  viewport,
  align = 'start',
  preferredSide = 'bottom',
  sideOffset = POPOVER_SIDE_OFFSET,
  viewportMargin = POPOVER_VIEWPORT_MARGIN,
  matchAnchorWidth = false,
}: PopoverPositionInput): PopoverPositionResult {
  const anchorRight = anchor.right ?? anchor.left + anchor.width
  const anchorBottom = anchor.bottom ?? anchor.top + anchor.height
  const anchorCenterX = anchor.left + anchor.width / 2

  const maxWidth = Math.max(160, viewport.width - viewportMargin * 2)
  const effectiveWidth = matchAnchorWidth
    ? Math.min(anchor.width, maxWidth)
    : Math.min(floating.width, maxWidth)

  if (preferredSide === 'right') {
    const rawLeft = anchorRight + sideOffset
    const maxLeft = Math.max(
      viewportMargin,
      viewport.width - effectiveWidth - viewportMargin,
    )
    const left = Math.round(clamp(rawLeft, viewportMargin, maxLeft))

    const maxHeight = Math.max(
      POPOVER_MIN_MAX_HEIGHT,
      Math.floor(viewport.height - viewportMargin * 2),
    )
    const renderedHeight = Math.min(floating.height, maxHeight)

    const rawTop =
      align === 'end' ? anchorBottom - renderedHeight : anchor.top
    const maxTop = Math.max(
      viewportMargin,
      viewport.height - renderedHeight - viewportMargin,
    )
    const top = Math.round(clamp(rawTop, viewportMargin, maxTop))

    const anchorCenterY = anchor.top + anchor.height / 2
    const originY = Math.round(
      clamp(anchorCenterY - top, 0, Math.max(0, renderedHeight)),
    )
    const transformOrigin = `0% ${originY}px`

    return {
      top,
      left,
      width: matchAnchorWidth ? Math.round(effectiveWidth) : undefined,
      maxWidth: Math.round(maxWidth),
      maxHeight,
      side: 'right',
      transformOrigin,
    }
  }

  const rawLeft =
    align === 'end' ? anchorRight - effectiveWidth : anchor.left
  const maxLeft = Math.max(
    viewportMargin,
    viewport.width - effectiveWidth - viewportMargin,
  )
  const left = Math.round(clamp(rawLeft, viewportMargin, maxLeft))

  const spaceBelow = viewport.height - anchorBottom - sideOffset - viewportMargin
  const spaceAbove = anchor.top - sideOffset - viewportMargin

  let side: PopoverSide = preferredSide
  if (preferredSide === 'bottom') {
    side =
      spaceBelow >= floating.height || spaceBelow >= spaceAbove
        ? 'bottom'
        : 'top'
  } else {
    side =
      spaceAbove >= floating.height || spaceAbove >= spaceBelow
        ? 'top'
        : 'bottom'
  }

  const availableSpace = side === 'bottom' ? spaceBelow : spaceAbove
  const maxHeight = Math.max(
    POPOVER_MIN_MAX_HEIGHT,
    Math.floor(availableSpace),
  )
  const renderedHeight = Math.min(floating.height, maxHeight)

  const rawTop =
    side === 'bottom'
      ? anchorBottom + sideOffset
      : anchor.top - sideOffset - renderedHeight
  const maxTop = Math.max(
    viewportMargin,
    viewport.height - renderedHeight - viewportMargin,
  )
  const top = Math.round(clamp(rawTop, viewportMargin, maxTop))

  const originX = Math.round(
    clamp(anchorCenterX - left, 0, Math.max(0, effectiveWidth)),
  )
  const transformOrigin = `${originX}px ${side === 'bottom' ? '0%' : '100%'}`

  return {
    top,
    left,
    width: matchAnchorWidth ? Math.round(effectiveWidth) : undefined,
    maxWidth: Math.round(maxWidth),
    maxHeight,
    side,
    transformOrigin,
  }
}
