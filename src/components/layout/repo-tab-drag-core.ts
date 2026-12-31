/**
 * 顶部仓库标签栏物理拖拽纯函数内核：
 * - 负责边界橡胶阻尼、静态槽位与滞回防抖、邻居平移量、速度采样及溢出映射；
 * - 零 React / DOM 依赖，便于独立单测与帧率敏感的 1:1 跟手更新。
 */

export interface TabDragSlot {
  id: string
  left: number
  width: number
}

export interface PointerSample {
  x: number
  t: number
}

const TAB_DRAG_HYSTERESIS_PX = 4
export const TAB_DRAG_MAX_RUBBERBAND_PX = 14
const TAB_DRAG_RUBBERBAND_CONSTANT = 0.55
export const TAB_DRAG_MAX_RELEASE_VELOCITY = 1600
const TAB_DRAG_VELOCITY_WINDOW_MS = 80
const TAB_DRAG_VELOCITY_STALE_MS = 100
export const TAB_DRAG_AUTO_SCROLL_EDGE_PX = 40
export const TAB_DRAG_AUTO_SCROLL_MAX_SPEED = 520

/**
 * 计算拖拽靠近滚动视口左右边缘时的自动滚屏速度（px/s，左负右正，二次缓入）。
 */
export function computeDragAutoScrollVelocity(
  pointerX: number,
  viewportLeft: number,
  viewportRight: number,
  options?: {
    edgePx?: number
    maxSpeed?: number
  },
): number {
  if (
    !Number.isFinite(pointerX) ||
    !Number.isFinite(viewportLeft) ||
    !Number.isFinite(viewportRight)
  ) {
    return 0
  }
  const viewportWidth = viewportRight - viewportLeft
  if (viewportWidth <= 0) return 0

  const rawEdge = options?.edgePx ?? TAB_DRAG_AUTO_SCROLL_EDGE_PX
  const edgePx = Number.isFinite(rawEdge) ? Math.max(0, Math.min(rawEdge, viewportWidth / 2)) : 0
  if (edgePx <= 0) return 0

  const rawMaxSpeed = options?.maxSpeed ?? TAB_DRAG_AUTO_SCROLL_MAX_SPEED
  const maxSpeed = Number.isFinite(rawMaxSpeed) ? Math.max(0, rawMaxSpeed) : 0
  if (maxSpeed === 0) return 0

  const leftEdge = viewportLeft + edgePx
  if (pointerX < leftEdge) {
    const ratio = Math.max(0, Math.min(1, (leftEdge - pointerX) / edgePx))
    return -maxSpeed * ratio * ratio
  }

  const rightEdge = viewportRight - edgePx
  if (pointerX > rightEdge) {
    const ratio = Math.max(0, Math.min(1, (pointerX - rightEdge) / edgePx))
    return maxSpeed * ratio * ratio
  }

  return 0
}

/**
 * Apple 渐进阻力橡胶回弹函数：越界越远越难拉动，极限渐近 maxPull。
 */
export function rubberbandOvershoot(
  overshoot: number,
  maxPull = TAB_DRAG_MAX_RUBBERBAND_PX,
  constant = TAB_DRAG_RUBBERBAND_CONSTANT,
): number {
  if (overshoot === 0 || maxPull <= 0 || constant <= 0) return 0
  return (overshoot * maxPull * constant) / (maxPull + constant * Math.abs(overshoot))
}

/**
 * 对原始水平偏移量施加轨道边界与橡胶阻尼；减弱动态模式下硬截断至合法边界。
 */
export function applyTabDragBounds(
  rawDeltaX: number,
  minDelta: number,
  maxDelta: number,
  options?: {
    reducedMotion?: boolean
    maxPull?: number
    constant?: number
  },
): number {
  if (rawDeltaX < minDelta) {
    if (options?.reducedMotion) return minDelta
    return minDelta + rubberbandOvershoot(rawDeltaX - minDelta, options?.maxPull, options?.constant)
  }
  if (rawDeltaX > maxDelta) {
    if (options?.reducedMotion) return maxDelta
    return maxDelta + rubberbandOvershoot(rawDeltaX - maxDelta, options?.maxPull, options?.constant)
  }
  return rawDeltaX
}

/**
 * 计算被拖拽标签相对自身起点的合法位移区间 [minDelta, maxDelta]。
 */
export function computeDragBounds(
  slots: readonly TabDragSlot[],
  fromIdx: number,
  gap: number,
): { minDelta: number; maxDelta: number; originLeft: number; dragWidth: number } {
  if (slots.length === 0 || fromIdx < 0 || fromIdx >= slots.length) {
    return { minDelta: 0, maxDelta: 0, originLeft: 0, dragWidth: 0 }
  }
  const trackLeft = slots[0].left
  const totalWidth =
    slots.reduce((sum, slot) => sum + slot.width, 0) + Math.max(0, slots.length - 1) * gap
  const originLeft = slots[fromIdx].left
  const dragWidth = slots[fromIdx].width
  return {
    minDelta: trackLeft - originLeft,
    maxDelta: trackLeft + totalWidth - dragWidth - originLeft,
    originLeft,
    dragWidth,
  }
}

/**
 * 预计算被拖标签落入每个目标下标 k 时的静态左边缘坐标（严格单调递增且不随交互震荡）。
 */
export function computeDragSlotLefts(
  slots: readonly TabDragSlot[],
  fromIdx: number,
  gap: number,
): number[] {
  if (slots.length === 0 || fromIdx < 0 || fromIdx >= slots.length) {
    return []
  }
  const others = slots.filter((_, idx) => idx !== fromIdx)
  const result = [slots[0].left]
  for (let k = 1; k < slots.length; k += 1) {
    result.push(result[k - 1] + others[k - 1].width + gap)
  }
  return result
}

/**
 * 基于静态槽位左边缘中点 + 滞回死区计算当前目标槽位，彻底消除变宽标签连续换位时的边界振荡。
 */
export function resolveDragTargetIndex(
  dragLeft: number,
  currentIdx: number,
  slotLefts: readonly number[],
  hysteresisPx = TAB_DRAG_HYSTERESIS_PX,
): number {
  if (slotLefts.length <= 1) return 0
  let idx = Math.max(0, Math.min(currentIdx, slotLefts.length - 1))
  const startIdx = idx

  while (idx < slotLefts.length - 1) {
    const span = slotLefts[idx + 1] - slotLefts[idx]
    const hyst = Math.min(hysteresisPx, span * 0.2)
    if (dragLeft > slotLefts[idx] + span / 2 + hyst) {
      idx += 1
    } else {
      break
    }
  }

  if (idx === startIdx) {
    while (idx > 0) {
      const span = slotLefts[idx] - slotLefts[idx - 1]
      const hyst = Math.min(hysteresisPx, span * 0.2)
      if (dragLeft < slotLefts[idx - 1] + span / 2 - hyst) {
        idx -= 1
      } else {
        break
      }
    }
  }

  return idx
}

/**
 * 计算第 itemIndex 个标签为了给 fromIdx -> currentIdx 让位所需平移的水平位移量。
 */
export function computeNeighborShiftX(
  itemIndex: number,
  fromIdx: number,
  currentIdx: number,
  dragStepWidth: number,
): number {
  if (itemIndex === fromIdx || fromIdx === currentIdx) return 0
  if (fromIdx < currentIdx && itemIndex > fromIdx && itemIndex <= currentIdx) {
    return -dragStepWidth
  }
  if (fromIdx > currentIdx && itemIndex >= currentIdx && itemIndex < fromIdx) {
    return dragStepWidth
  }
  return 0
}

/**
 * 将可见视觉下标映射到完整 openRepoIds 中的目标索引（兼容存在溢出隐藏标签的场景）。
 */
export function resolveCommitOpenIndex(
  visibleIds: readonly string[],
  openRepoIds: readonly string[],
  fromVisualIdx: number,
  targetVisualIdx: number,
): number | null {
  if (fromVisualIdx === targetVisualIdx) return null
  const anchorId = visibleIds[targetVisualIdx]
  if (!anchorId) return null
  const targetOpenIdx = openRepoIds.indexOf(anchorId)
  return targetOpenIdx >= 0 ? targetOpenIdx : null
}

/**
 * 从近期指针采样中估算松手瞬间的水平速度（px/s），用于落位弹簧的无缝速度衔接。
 */
export function samplePointerVelocity(
  samples: readonly PointerSample[],
  now: number,
  options?: {
    windowMs?: number
    staleMs?: number
    maxVelocity?: number
  },
): number {
  if (samples.length < 2) return 0
  const windowMs = options?.windowMs ?? TAB_DRAG_VELOCITY_WINDOW_MS
  const staleMs = options?.staleMs ?? TAB_DRAG_VELOCITY_STALE_MS
  const maxVelocity = Math.max(0, options?.maxVelocity ?? TAB_DRAG_MAX_RELEASE_VELOCITY)

  const last = samples[samples.length - 1]
  if (now - last.t > staleMs) return 0

  let first = samples[samples.length - 2]
  const cutoff = last.t - windowMs
  for (let i = 0; i < samples.length - 1; i += 1) {
    if (samples[i].t >= cutoff) {
      first = samples[i]
      break
    }
  }

  const dtMs = last.t - first.t
  if (dtMs < 1) return 0

  const rawVelocity = ((last.x - first.x) / dtMs) * 1000
  return Math.max(-maxVelocity, Math.min(maxVelocity, rawVelocity))
}
