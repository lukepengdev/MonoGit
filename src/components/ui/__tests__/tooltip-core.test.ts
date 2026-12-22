import { describe, expect, it, vi } from 'vitest'
import {
  TOOLTIP_SIDE_OFFSET,
  computeTooltipPosition,
  createTooltipCoordinator,
} from '../tooltip-core'

describe('computeTooltipPosition', () => {
  const viewport = { width: 1000, height: 800 }
  const tooltip = { width: 100, height: 30 }

  it('centers tooltip on preferred side and flips at viewport edges', () => {
    const anchor = { top: 200, left: 400, width: 40, height: 20 }
    const topRes = computeTooltipPosition({ anchor, tooltip, preferredSide: 'top', viewport })
    expect(topRes.side).toBe('top')
    expect(topRes.top).toBe(200 - 30 - TOOLTIP_SIDE_OFFSET)

    const nearTop = computeTooltipPosition({
      anchor: { top: 10, left: 400, width: 40, height: 20 },
      tooltip,
      preferredSide: 'top',
      viewport,
    })
    expect(nearTop.side).toBe('bottom')
  })
})

describe('createTooltipCoordinator', () => {
  it('enforces a single active tooltip and keeps warm state within window', () => {
    const coordinator = createTooltipCoordinator(350)
    const closeA = vi.fn()
    const closeB = vi.fn()

    coordinator.activate('tip-a', closeA)
    coordinator.activate('tip-b', closeB)
    expect(closeA).toHaveBeenCalledTimes(1)
    expect(coordinator.getActiveId()).toBe('tip-b')

    coordinator.deactivate('tip-b', { keepWarm: true }, 1200)
    expect(coordinator.isWarm(1400)).toBe(true)
    expect(coordinator.isWarm(1550)).toBe(false)
  })
})
