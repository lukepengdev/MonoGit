export const SCROLLBAR_HIDE_DELAY_MS = 800
export const SCROLLBAR_MIN_THUMB_HEIGHT_PX = 32

export interface ScrollbarMetricsInput {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  inset: number
  minThumbHeight?: number
}

export interface ScrollbarMetrics {
  scrollable: boolean
  maxScroll: number
  trackHeight: number
  thumbHeight: number
  maxThumbOffset: number
  thumbOffset: number
}

export interface DragScrollInput {
  startScrollTop: number
  startClientY: number
  currentClientY: number
  maxScroll: number
  maxThumbOffset: number
}

export interface TrackClickScrollInput {
  clickOffsetInTrack: number
  thumbHeight: number
  maxScroll: number
  maxThumbOffset: number
}

export interface RectBounds {
  top: number
  right: number
  bottom: number
  left: number
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function computeScrollbarMetrics({
  scrollTop,
  scrollHeight,
  clientHeight,
  inset,
  minThumbHeight = SCROLLBAR_MIN_THUMB_HEIGHT_PX,
}: ScrollbarMetricsInput): ScrollbarMetrics {
  const safeScrollTop = Number.isFinite(scrollTop) ? scrollTop : 0
  const safeScrollHeight = Number.isFinite(scrollHeight) ? Math.max(0, scrollHeight) : 0
  const safeClientHeight = Number.isFinite(clientHeight) ? Math.max(0, clientHeight) : 0
  const safeInset = Number.isFinite(inset) ? Math.max(0, inset) : 0
  const safeMinThumb = Number.isFinite(minThumbHeight)
    ? Math.max(0, minThumbHeight)
    : SCROLLBAR_MIN_THUMB_HEIGHT_PX

  const maxScroll = Math.max(0, safeScrollHeight - safeClientHeight)
  const trackHeight = Math.max(0, safeClientHeight - safeInset * 2)

  if (maxScroll <= 1 || trackHeight <= 0 || safeScrollHeight <= 0) {
    return {
      scrollable: false,
      maxScroll: 0,
      trackHeight,
      thumbHeight: 0,
      maxThumbOffset: 0,
      thumbOffset: 0,
    }
  }

  const effectiveMinThumb = Math.min(safeMinThumb, trackHeight)
  const proportionalHeight = (safeClientHeight / safeScrollHeight) * trackHeight
  const thumbHeight = Math.min(trackHeight, Math.max(effectiveMinThumb, proportionalHeight))
  const maxThumbOffset = Math.max(0, trackHeight - thumbHeight)
  const scrollRatio = clamp(safeScrollTop / maxScroll, 0, 1)
  const thumbOffset = scrollRatio * maxThumbOffset

  return {
    scrollable: true,
    maxScroll,
    trackHeight,
    thumbHeight,
    maxThumbOffset,
    thumbOffset,
  }
}

export function computeScrollTopFromDrag({
  startScrollTop,
  startClientY,
  currentClientY,
  maxScroll,
  maxThumbOffset,
}: DragScrollInput): number {
  if (
    !Number.isFinite(maxScroll) ||
    !Number.isFinite(maxThumbOffset) ||
    maxScroll <= 0 ||
    maxThumbOffset <= 0
  ) {
    return 0
  }

  const safeStartScrollTop = Number.isFinite(startScrollTop) ? startScrollTop : 0
  const safeStartY = Number.isFinite(startClientY) ? startClientY : 0
  const safeCurrentY = Number.isFinite(currentClientY) ? currentClientY : safeStartY

  const deltaY = safeCurrentY - safeStartY
  const nextScrollTop = safeStartScrollTop + (deltaY / maxThumbOffset) * maxScroll
  return clamp(nextScrollTop, 0, maxScroll)
}

export function computeScrollTopFromTrackClick({
  clickOffsetInTrack,
  thumbHeight,
  maxScroll,
  maxThumbOffset,
}: TrackClickScrollInput): number {
  if (
    !Number.isFinite(maxScroll) ||
    !Number.isFinite(maxThumbOffset) ||
    maxScroll <= 0 ||
    maxThumbOffset <= 0
  ) {
    return 0
  }

  const safeClickOffset = Number.isFinite(clickOffsetInTrack) ? clickOffsetInTrack : 0
  const safeThumbHeight = Number.isFinite(thumbHeight) ? Math.max(0, thumbHeight) : 0
  const targetThumbOffset = clamp(safeClickOffset - safeThumbHeight / 2, 0, maxThumbOffset)
  return clamp((targetThumbOffset / maxThumbOffset) * maxScroll, 0, maxScroll)
}

export function isOffsetWithinThumb(
  offsetInTrack: number,
  thumbOffset: number,
  thumbHeight: number,
): boolean {
  if (
    !Number.isFinite(offsetInTrack) ||
    !Number.isFinite(thumbOffset) ||
    !Number.isFinite(thumbHeight) ||
    thumbHeight <= 0
  ) {
    return false
  }
  return offsetInTrack >= thumbOffset && offsetInTrack <= thumbOffset + thumbHeight
}

export function isPointInsideRect(clientX: number, clientY: number, rect: RectBounds): boolean {
  if (
    !Number.isFinite(clientX) ||
    !Number.isFinite(clientY) ||
    !Number.isFinite(rect.left) ||
    !Number.isFinite(rect.right) ||
    !Number.isFinite(rect.top) ||
    !Number.isFinite(rect.bottom)
  ) {
    return false
  }
  return (
    clientX >= rect.left &&
    clientX <= rect.right &&
    clientY >= rect.top &&
    clientY <= rect.bottom
  )
}
