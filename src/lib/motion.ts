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

  easeSoft: {
    duration: 0.24,
    ease: [0.22, 1, 0.36, 1],
  } as Transition,

  reduced: {
    duration: 0,
  } as Transition,
} as const
