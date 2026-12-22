import { describe, expect, it } from 'vitest'
import {
  SCROLLBAR_MIN_THUMB_HEIGHT_PX,
  computeScrollTopFromDrag,
  computeScrollTopFromTrackClick,
  computeScrollbarMetrics,
  isOffsetWithinThumb,
  isPointInsideRect,
} from '../scroll-area-core'

describe('computeScrollbarMetrics', () => {
  it('returns non-scrollable metrics when content fits or maxScroll <= 1', () => {
    expect(
      computeScrollbarMetrics({
        scrollTop: 0,
        scrollHeight: 400,
        clientHeight: 400,
        inset: 8,
      }),
    ).toEqual({
      scrollable: false,
      maxScroll: 0,
      trackHeight: 384,
      thumbHeight: 0,
      maxThumbOffset: 0,
      thumbOffset: 0,
    })
  })

  it('enforces minimum thumb height on very long scroll areas', () => {
    const metrics = computeScrollbarMetrics({
      scrollTop: 0,
      scrollHeight: 20000,
      clientHeight: 400,
      inset: 10,
    })

    expect(metrics.scrollable).toBe(true)
    expect(metrics.trackHeight).toBe(380)
    expect(metrics.thumbHeight).toBe(SCROLLBAR_MIN_THUMB_HEIGHT_PX)
    expect(metrics.maxThumbOffset).toBe(380 - SCROLLBAR_MIN_THUMB_HEIGHT_PX)
  })
})

describe('computeScrollTopFromDrag & track click', () => {
  it('maps drag delta and track clicks accurately', () => {
    expect(
      computeScrollTopFromDrag({
        startScrollTop: 150,
        startClientY: 100,
        currentClientY: 157,
        maxScroll: 600,
        maxThumbOffset: 228,
      }),
    ).toBeCloseTo(300)

    expect(
      computeScrollTopFromTrackClick({
        clickOffsetInTrack: 150,
        thumbHeight: 100,
        maxScroll: 800,
        maxThumbOffset: 200,
      }),
    ).toBeCloseTo(400)
  })

  it('checks thumb & rect bounds inclusively', () => {
    expect(isOffsetWithinThumb(45, 20, 40)).toBe(true)
    expect(isOffsetWithinThumb(19.9, 20, 40)).toBe(false)
    expect(isPointInsideRect(106, 150, { left: 100, right: 112, top: 20, bottom: 300 })).toBe(true)
    expect(isPointInsideRect(99, 150, { left: 100, right: 112, top: 20, bottom: 300 })).toBe(false)
  })
})
