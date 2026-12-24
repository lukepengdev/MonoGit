import { describe, expect, it } from 'vitest'
import {
  POPOVER_MIN_MAX_HEIGHT,
  computePopoverPosition,
  isAnchorInViewport,
} from '../popover-core'

describe('computePopoverPosition', () => {
  it('aligns StashPopover to end without clipping inside narrow panes', () => {
    const pos = computePopoverPosition({
      anchor: { top: 68, left: 432, width: 48, height: 32, right: 480, bottom: 100 },
      floating: { width: 340, height: 280 },
      viewport: { width: 1200, height: 800 },
      align: 'end',
    })

    expect(pos.side).toBe('bottom')
    expect(pos.left).toBe(140)
    expect(pos.top).toBe(108)
    expect(pos.width).toBeUndefined()
  })

  it('clamps end-aligned popovers to viewport left margin on narrow screens', () => {
    const pos = computePopoverPosition({
      anchor: { top: 68, left: 220, width: 40, height: 32, right: 260, bottom: 100 },
      floating: { width: 340, height: 220 },
      viewport: { width: 390, height: 844 },
      align: 'end',
    })

    expect(pos.left).toBe(8)
    expect(pos.maxWidth).toBe(374)
  })

  it('clamps start-aligned Branch/Worktree popovers against right viewport edge', () => {
    const pos = computePopoverPosition({
      anchor: { top: 14, left: 750, width: 110, height: 28, right: 860, bottom: 42 },
      floating: { width: 348, height: 300 },
      viewport: { width: 960, height: 720 },
      align: 'start',
    })

    expect(pos.left).toBe(604)
    expect(pos.side).toBe('bottom')
  })

  it('flips Select upward and matches anchor width when bottom space is tight', () => {
    const pos = computePopoverPosition({
      anchor: { top: 524, left: 400, width: 176, height: 36, right: 576, bottom: 560 },
      floating: { width: 176, height: 180 },
      viewport: { width: 1024, height: 600 },
      align: 'start',
      sideOffset: 6,
      matchAnchorWidth: true,
    })

    expect(pos.side).toBe('top')
    expect(pos.width).toBe(176)
    expect(pos.top).toBe(338)
    expect(pos.maxHeight).toBe(Math.max(POPOVER_MIN_MAX_HEIGHT, 510))
  })

  it('positions right-side popovers for collapsed sidebar rail and clamps to viewport height', () => {
    const startPos = computePopoverPosition({
      anchor: { top: 210, left: 6, width: 48, height: 40, right: 54, bottom: 250 },
      floating: { width: 320, height: 300 },
      viewport: { width: 1200, height: 800 },
      align: 'start',
      preferredSide: 'right',
      sideOffset: 8,
    })

    expect(startPos.side).toBe('right')
    expect(startPos.left).toBe(62)
    expect(startPos.top).toBe(210)
    expect(startPos.transformOrigin).toBe('0% 20px')

    const endPos = computePopoverPosition({
      anchor: { top: 690, left: 6, width: 48, height: 36, right: 54, bottom: 726 },
      floating: { width: 224, height: 180 },
      viewport: { width: 1200, height: 760 },
      align: 'end',
      preferredSide: 'right',
      sideOffset: 8,
    })

    expect(endPos.side).toBe('right')
    expect(endPos.left).toBe(62)
    expect(endPos.top).toBe(546)
    expect(endPos.transformOrigin).toBe('0% 162px')
  })
})

describe('isAnchorInViewport', () => {
  it('detects anchors inside and scrolled outside the viewport', () => {
    const viewport = { width: 1200, height: 800 }
    expect(
      isAnchorInViewport({ top: 40, left: 100, width: 120, height: 32 }, viewport),
    ).toBe(true)
    expect(
      isAnchorInViewport({ top: -40, left: 100, width: 120, height: 32 }, viewport),
    ).toBe(false)
    expect(
      isAnchorInViewport({ top: 810, left: 100, width: 120, height: 32 }, viewport),
    ).toBe(false)
    expect(
      isAnchorInViewport({ top: 40, left: 1220, width: 120, height: 32 }, viewport),
    ).toBe(false)
  })
})
