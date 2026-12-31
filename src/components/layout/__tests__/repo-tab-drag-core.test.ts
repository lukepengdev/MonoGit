import { describe, expect, it } from 'vitest'
import {
  TAB_DRAG_AUTO_SCROLL_EDGE_PX,
  TAB_DRAG_AUTO_SCROLL_MAX_SPEED,
  TAB_DRAG_MAX_RELEASE_VELOCITY,
  TAB_DRAG_MAX_RUBBERBAND_PX,
  applyTabDragBounds,
  computeDragAutoScrollVelocity,
  computeDragBounds,
  computeDragSlotLefts,
  computeNeighborShiftX,
  resolveCommitOpenIndex,
  resolveDragTargetIndex,
  rubberbandOvershoot,
  samplePointerVelocity,
  type TabDragSlot,
} from '../repo-tab-drag-core'
import { moveRepoTab } from '../repo-tabs-core'

function makeSlots(widths: readonly number[], startLeft = 100, gap = 2): TabDragSlot[] {
  const slots: TabDragSlot[] = []
  let cursor = startLeft
  widths.forEach((width, idx) => {
    slots.push({ id: `tab-${idx}`, left: cursor, width })
    cursor += width + gap
  })
  return slots
}

describe('rubberbandOvershoot and applyTabDragBounds', () => {
  it('returns 1:1 raw delta within bounds and progressive bounded resistance outside', () => {
    expect(applyTabDragBounds(0, -100, 200)).toBe(0)
    expect(applyTabDragBounds(-100, -100, 200)).toBe(-100)
    expect(applyTabDragBounds(200, -100, 200)).toBe(200)
    expect(applyTabDragBounds(45, -100, 200)).toBe(45)

    const leftSmall = applyTabDragBounds(-110, -100, 200) - -100
    const leftLarge = applyTabDragBounds(-300, -100, 200) - -100
    const rightSmall = applyTabDragBounds(210, -100, 200) - 200
    const rightLarge = applyTabDragBounds(400, -100, 200) - 200

    expect(leftSmall).toBeCloseTo(-rightSmall, 10)
    expect(leftLarge).toBeCloseTo(-rightLarge, 10)
    expect(rubberbandOvershoot(-200)).toBe(-rubberbandOvershoot(200))
    expect(leftSmall).toBeLessThan(0)
    expect(leftLarge).toBeLessThan(leftSmall)
    expect(Math.abs(leftLarge)).toBeLessThan(TAB_DRAG_MAX_RUBBERBAND_PX)
    expect(rightLarge).toBeGreaterThan(rightSmall)
    expect(rightLarge).toBeLessThan(TAB_DRAG_MAX_RUBBERBAND_PX)
    expect(rubberbandOvershoot(0)).toBe(0)
    expect(rubberbandOvershoot(50, 0)).toBe(0)
    expect(rubberbandOvershoot(50, 14, 0)).toBe(0)
  })

  it('hard-clamps to bounds when reducedMotion is enabled', () => {
    expect(applyTabDragBounds(-180, -100, 200, { reducedMotion: true })).toBe(-100)
    expect(applyTabDragBounds(280, -100, 200, { reducedMotion: true })).toBe(200)
    expect(applyTabDragBounds(42, -100, 200, { reducedMotion: true })).toBe(42)
  })
})

describe('computeDragBounds and computeDragSlotLefts', () => {
  it('computes exact bounds and monotonically increasing slot lefts for variable-width tabs', () => {
    const slots = makeSlots([80, 140, 100], 100, 2)
    // 总宽度: 80 + 2 + 140 + 2 + 100 = 324 -> [100, 424]
    expect(computeDragBounds(slots, 1, 2)).toEqual({
      minDelta: -82, // 100 - 182
      maxDelta: 102, // (100 + 324 - 140) - 182 = 284 - 182
      originLeft: 182,
      dragWidth: 140,
    })

    // 若把 tab-1(140) 放到槽位 0/1/2，其余标签为 [80, 100]
    expect(computeDragSlotLefts(slots, 1, 2)).toEqual([
      100, // 槽位 0: 100
      182, // 槽位 1: 100 + 80 + 2
      284, // 槽位 2: 182 + 100 + 2
    ])

    expect(computeDragBounds([], 0, 2)).toEqual({
      minDelta: 0,
      maxDelta: 0,
      originLeft: 0,
      dragWidth: 0,
    })
    expect(computeDragSlotLefts(slots, 5, 2)).toEqual([])
  })
})

describe('resolveDragTargetIndex', () => {
  it('moves step-by-step and jumps across multiple tabs in a fast sweep', () => {
    const slots = makeSlots([100, 100, 100, 100], 0, 2)
    const slotLefts = computeDragSlotLefts(slots, 0, 2) // [0, 102, 204, 306]

    // 从 0 拖动未过第一个中线+滞回 (51 + 4 = 55)
    expect(resolveDragTargetIndex(54, 0, slotLefts)).toBe(0)
    expect(resolveDragTargetIndex(56, 0, slotLefts)).toBe(1)
    // 一次快速横扫直接跳到最后
    expect(resolveDragTargetIndex(270, 0, slotLefts)).toBe(3)
    // 从 3 快速向左扫回 1
    expect(resolveDragTargetIndex(90, 3, slotLefts)).toBe(1)
  })

  it('prevents oscillation around swap thresholds for mismatched tab widths', () => {
    // 场景 1: 短标签 (60px) 拖过长标签 (220px)
    const shortOverLong = makeSlots([60, 220], 0, 2)
    const shortSlots = computeDragSlotLefts(shortOverLong, 0, 2) // [0, 222]
    // 向前切换阈值 = 0 + 111 + 4 = 115
    expect(resolveDragTargetIndex(114, 0, shortSlots)).toBe(0)
    const switchedShort = resolveDragTargetIndex(116, 0, shortSlots)
    expect(switchedShort).toBe(1)
    // 切换后在 115 ± 2px 抖动不得振荡回 0（回退阈值 = 111 - 4 = 107）
    for (const jitterX of [117, 115, 113, 111, 108]) {
      expect(resolveDragTargetIndex(jitterX, switchedShort, shortSlots)).toBe(1)
    }
    expect(resolveDragTargetIndex(106, switchedShort, shortSlots)).toBe(0)

    // 场景 2: 长标签 (220px) 拖过短标签 (60px)
    const longOverShort = makeSlots([60, 220], 0, 2)
    const longSlots = computeDragSlotLefts(longOverShort, 1, 2) // [0, 62]
    // 向左切换阈值 = 0 + 31 - 4 = 27
    expect(resolveDragTargetIndex(28, 1, longSlots)).toBe(1)
    const switchedLong = resolveDragTargetIndex(26, 1, longSlots)
    expect(switchedLong).toBe(0)
    // 切换后在 27 ± 2px 抖动不得振荡回 1（向右阈值 = 31 + 4 = 35）
    for (const jitterX of [25, 27, 29, 31, 34]) {
      expect(resolveDragTargetIndex(jitterX, switchedLong, longSlots)).toBe(0)
    }
    expect(resolveDragTargetIndex(36, switchedLong, longSlots)).toBe(1)
  })
})

describe('computeNeighborShiftX geometry conservation', () => {
  it('maintains exact gap, total width, and zero overlap for every variable-width reorder pair', () => {
    const gap = 2
    const slots = makeSlots([64, 180, 92, 130, 76], 48, gap)
    const expectedTotalWidth =
      slots.reduce((sum, s) => sum + s.width, 0) + (slots.length - 1) * gap

    for (let fromIdx = 0; fromIdx < slots.length; fromIdx += 1) {
      const slotLefts = computeDragSlotLefts(slots, fromIdx, gap)
      const stepWidth = slots[fromIdx].width + gap

      for (let targetIdx = 0; targetIdx < slots.length; targetIdx += 1) {
        const placed = slots.map((slot, idx) => {
          const left =
            idx === fromIdx
              ? slotLefts[targetIdx]
              : slot.left + computeNeighborShiftX(idx, fromIdx, targetIdx, stepWidth)
          return { id: slot.id, left, right: left + slot.width }
        })
        placed.sort((a, b) => a.left - b.left)

        expect(placed[0].left).toBe(slots[0].left)
        expect(placed[placed.length - 1].right - placed[0].left).toBe(expectedTotalWidth)
        for (let k = 1; k < placed.length; k += 1) {
          expect(placed[k].left - placed[k - 1].right).toBe(gap)
        }
      }
    }
  })
})

describe('resolveCommitOpenIndex', () => {
  it('maps visual indices accurately both with and without overflowed tabs', () => {
    expect(resolveCommitOpenIndex(['a', 'b', 'c'], ['a', 'b', 'c'], 1, 1)).toBeNull()

    expect(resolveCommitOpenIndex(['a', 'b', 'c'], ['a', 'b', 'c'], 0, 2)).toBe(2)

    // 溢出场景：open = ['a', 'b', 'c', 'd']，当前激活 'd' 挤出中间项后 visible = ['a', 'd']
    const open = ['a', 'b', 'c', 'd']
    const visible = ['a', 'd']
    const dToFront = resolveCommitOpenIndex(visible, open, 1, 0)
    expect(dToFront).toBe(0)
    expect(
      moveRepoTab({ openIds: open, activeId: 'd', activeGroupId: null }, 'd', dToFront!).openIds,
    ).toEqual([
      'd',
      'a',
      'b',
      'c',
    ])

    const aAfterD = resolveCommitOpenIndex(visible, open, 0, 1)
    expect(aAfterD).toBe(3)
    expect(
      moveRepoTab({ openIds: open, activeId: 'd', activeGroupId: null }, 'a', aAfterD!).openIds,
    ).toEqual([
      'b',
      'c',
      'd',
      'a',
    ])
  })
})

describe('samplePointerVelocity', () => {
  it('computes signed velocity, clears stale samples, handles edge cases, and clamps extremes', () => {
    expect(samplePointerVelocity([], 100)).toBe(0)
    expect(samplePointerVelocity([{ x: 10, t: 50 }], 60)).toBe(0)
    expect(
      samplePointerVelocity(
        [
          { x: 0, t: 100 },
          { x: 50, t: 100 },
        ],
        100,
      ),
    ).toBe(0)

    // 匀速向右 500 px/s
    expect(
      samplePointerVelocity(
        [
          { x: 0, t: 10 },
          { x: 20, t: 50 },
          { x: 40, t: 90 },
        ],
        95,
      ),
    ).toBe(500)

    // 匀速向左 -800 px/s
    expect(
      samplePointerVelocity(
        [
          { x: 100, t: 0 },
          { x: 60, t: 50 },
        ],
        60,
      ),
    ).toBe(-800)

    // 停稳超过 100ms 归零
    expect(
      samplePointerVelocity(
        [
          { x: 0, t: 0 },
          { x: 80, t: 40 },
        ],
        150,
      ),
    ).toBe(0)

    // 超高速限幅在 ±1600 px/s
    expect(
      samplePointerVelocity(
        [
          { x: 0, t: 100 },
          { x: 300, t: 120 },
        ],
        125,
      ),
    ).toBe(TAB_DRAG_MAX_RELEASE_VELOCITY)

    expect(
      samplePointerVelocity(
        [
          { x: 300, t: 100 },
          { x: 0, t: 120 },
        ],
        125,
      ),
    ).toBe(-TAB_DRAG_MAX_RELEASE_VELOCITY)
  })
})

describe('computeDragAutoScrollVelocity', () => {
  it('returns 0 inside center deadzone or for invalid viewports', () => {
    expect(computeDragAutoScrollVelocity(250, 100, 400)).toBe(0)
    expect(computeDragAutoScrollVelocity(100 + TAB_DRAG_AUTO_SCROLL_EDGE_PX, 100, 400)).toBe(0)
    expect(computeDragAutoScrollVelocity(400 - TAB_DRAG_AUTO_SCROLL_EDGE_PX, 100, 400)).toBe(0)
    expect(computeDragAutoScrollVelocity(120, 400, 400)).toBe(0)
    expect(computeDragAutoScrollVelocity(120, 400, 200)).toBe(0)
    expect(computeDragAutoScrollVelocity(Number.NaN, 100, 400)).toBe(0)
  })

  it('accelerates quadratically near left and right edges and clamps past bounds', () => {
    expect(computeDragAutoScrollVelocity(120, 100, 400)).toBeCloseTo(
      -TAB_DRAG_AUTO_SCROLL_MAX_SPEED * 0.25,
      6,
    )
    expect(computeDragAutoScrollVelocity(100, 100, 400)).toBe(-TAB_DRAG_AUTO_SCROLL_MAX_SPEED)
    expect(computeDragAutoScrollVelocity(40, 100, 400)).toBe(-TAB_DRAG_AUTO_SCROLL_MAX_SPEED)

    expect(computeDragAutoScrollVelocity(380, 100, 400)).toBeCloseTo(
      TAB_DRAG_AUTO_SCROLL_MAX_SPEED * 0.25,
      6,
    )
    expect(computeDragAutoScrollVelocity(400, 100, 400)).toBe(TAB_DRAG_AUTO_SCROLL_MAX_SPEED)
    expect(computeDragAutoScrollVelocity(480, 100, 400)).toBe(TAB_DRAG_AUTO_SCROLL_MAX_SPEED)
  })

  it('shrinks edge width symmetrically for narrow viewports', () => {
    // 宽度 50px 时有效边缘收敛为 25px（中点 125）
    expect(computeDragAutoScrollVelocity(125, 100, 150)).toBe(0)
    expect(computeDragAutoScrollVelocity(112.5, 100, 150)).toBeCloseTo(
      -TAB_DRAG_AUTO_SCROLL_MAX_SPEED * 0.25,
      6,
    )
    expect(computeDragAutoScrollVelocity(137.5, 100, 150)).toBeCloseTo(
      TAB_DRAG_AUTO_SCROLL_MAX_SPEED * 0.25,
      6,
    )
  })
})
