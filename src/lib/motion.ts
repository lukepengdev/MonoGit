import type { Transition } from 'framer-motion'

/**
 * Mono 2.0 桌面端动效物理曲线（Web 与桌面端指南第 2.5 节）
 * 保持临界阻尼无过冲；弱动态模式下由调用处替换为 reduced。
 */
export const motionTransitions = {
  springSnappy: {
    type: 'spring',
    stiffness: 380,
    damping: 30,
    mass: 0.5,
  } as Transition,

  springSmooth: {
    type: 'spring',
    stiffness: 240,
    damping: 28,
    mass: 0.8,
  } as Transition,

  springMorph: {
    type: 'spring',
    stiffness: 220,
    damping: 32,
    mass: 1.0,
  } as Transition,

  /** 标签拖拽排序中相邻标签让位弹簧（临界阻尼 ζ ≈ 0.97，敏捷无过冲、可随时打断折返） */
  springReorder: {
    type: 'spring',
    stiffness: 460,
    damping: 36,
    mass: 0.75,
  } as const,

  /** 标签拖拽松手落位弹簧（轻欠阻尼 ζ ≈ 0.82，配合手势初速度呈现克制细腻的着陆弹性） */
  springDragSettle: {
    type: 'spring',
    stiffness: 480,
    damping: 31,
    mass: 0.75,
  } as const,

  easeSoft: {
    duration: 0.24,
    ease: [0.22, 1, 0.36, 1],
  } as Transition,

  reduced: {
    duration: 0,
  } as Transition,
} as const
