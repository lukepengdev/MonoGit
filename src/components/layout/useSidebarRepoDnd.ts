import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react'
import type { RepoGroupRecord } from '@/lib/tauri'
import type { RepoDropTarget } from './repo-sidebar-core'

export type GroupDropTarget = {
  type: 'group-reorder'
  groupId: string
  position: 'before' | 'after'
}

export type AnySidebarDropTarget = RepoDropTarget | GroupDropTarget

export interface ActiveDragState {
  kind: 'repo' | 'group'
  id: string
  dropTarget: AnySidebarDropTarget | null
  autoExpandGroupId: string | null
  initialX: number
  initialY: number
}

interface InternalDragSession {
  kind: 'repo' | 'group'
  id: string
  pointerId: number
  startX: number
  startY: number
  clientX: number
  clientY: number
  active: boolean
  dropTarget: AnySidebarDropTarget | null
  autoExpandGroupId: string | null
  autoExpandTimer: number | null
  prevUserSelect: string
  rafId: number | null
}

const DRAG_THRESHOLD_PX = 5
const AUTO_EXPAND_DELAY_MS = 450
const EDGE_SCROLL_ZONE_PX = 32

function serializeTarget(target: AnySidebarDropTarget | null): string {
  return target ? JSON.stringify(target) : 'null'
}

function isPointInRect(x: number, y: number, rect: DOMRect): boolean {
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
}

export interface UseSidebarRepoDndOptions {
  groups: readonly RepoGroupRecord[]
  treeRef: RefObject<HTMLDivElement | null>
  /** 边缘自动滚动的滚动容器 */
  scrollViewportRef: RefObject<HTMLElement | null>
  /** 仓库拖放排序判定轴：网格视图按水平中线，列表视图按垂直中线 */
  repoDropAxis?: 'horizontal' | 'vertical'
  disabled?: boolean
  onBeforeDragStart?: () => void
  onAutoExpandGroup: (groupId: string) => void
  onCommitRepoDrop: (draggedRepoId: string, target: RepoDropTarget) => void
  onCommitGroupDrop: (
    draggedGroupId: string,
    targetGroupId: string,
    position: 'before' | 'after',
  ) => void
  onCancelDrag?: () => void
}

/**
 * 零依赖仓库卡片与分组 Pointer 拖拽引擎（总览台网格，仓库按卡片左右半区判定前后落位）：
 * - 5px 起拖阈值，不干扰点击切换、展开折叠与双击重命名；
 * - 拖拽仓库悬停折叠分组 450ms 自动展开；
 * - 接近滚动区上下 32px 边缘自动滚动；
 * - Esc / 失焦 / pointercancel 无损取消。
 */
export function useSidebarRepoDnd({
  groups,
  treeRef,
  scrollViewportRef,
  repoDropAxis = 'horizontal',
  disabled = false,
  onBeforeDragStart,
  onAutoExpandGroup,
  onCommitRepoDrop,
  onCommitGroupDrop,
  onCancelDrag,
}: UseSidebarRepoDndOptions) {
  const [activeDrag, setActiveDrag] = useState<ActiveDragState | null>(null)
  const ghostRef = useRef<HTMLDivElement | null>(null)
  const sessionRef = useRef<InternalDragSession | null>(null)
  const suppressClickRef = useRef(false)
  const suppressTimerRef = useRef<number | null>(null)

  const latestRef = useRef({
    groups,
    repoDropAxis,
    disabled,
    onBeforeDragStart,
    onAutoExpandGroup,
    onCommitRepoDrop,
    onCommitGroupDrop,
    onCancelDrag,
  })
  latestRef.current = {
    groups,
    repoDropAxis,
    disabled,
    onBeforeDragStart,
    onAutoExpandGroup,
    onCommitRepoDrop,
    onCommitGroupDrop,
    onCancelDrag,
  }

  const updateGhostPosition = useCallback((clientX: number, clientY: number) => {
    const ghost = ghostRef.current
    if (!ghost) return
    ghost.style.left = `${clientX + 12}px`
    ghost.style.top = `${clientY - 14}px`
  }, [])

  const hitTest = useCallback(
    (clientX: number, clientY: number, kind: 'repo' | 'group', draggedId: string): AnySidebarDropTarget | null => {
      const tree = treeRef.current
      if (!tree) return null

      if (kind === 'repo') {
        const repoNodes = tree.querySelectorAll<HTMLElement>('[data-dnd-repo-id]')
        for (const node of repoNodes) {
          const rid = node.dataset.dndRepoId
          if (!rid || rid === draggedId) continue
          const rect = node.getBoundingClientRect()
          if (isPointInRect(clientX, clientY, rect)) {
            const isBefore =
              latestRef.current.repoDropAxis === 'vertical'
                ? clientY < rect.top + rect.height / 2
                : clientX < rect.left + rect.width / 2
            return {
              type: 'repo',
              repoId: rid,
              position: isBefore ? 'before' : 'after',
            }
          }
        }

        const emptyNodes = tree.querySelectorAll<HTMLElement>('[data-dnd-empty-group-id]')
        for (const node of emptyNodes) {
          const gid = node.dataset.dndEmptyGroupId
          if (!gid) continue
          if (isPointInRect(clientX, clientY, node.getBoundingClientRect())) {
            return { type: 'group-empty', groupId: gid }
          }
        }

        const groupNodes = tree.querySelectorAll<HTMLElement>('[data-dnd-group-id]')
        for (const node of groupNodes) {
          const gid = node.dataset.dndGroupId
          if (!gid) continue
          if (isPointInRect(clientX, clientY, node.getBoundingClientRect())) {
            return { type: 'group-header', groupId: gid }
          }
        }

        const pinnedZone = tree.querySelector<HTMLElement>('[data-dnd-pinned-zone="true"]')
        if (pinnedZone && isPointInRect(clientX, clientY, pinnedZone.getBoundingClientRect())) {
          return { type: 'pinned-zone' }
        }

        const ungroupedZone = tree.querySelector<HTMLElement>('[data-dnd-ungrouped-zone="true"]')
        if (
          ungroupedZone &&
          isPointInRect(clientX, clientY, ungroupedZone.getBoundingClientRect())
        ) {
          return { type: 'ungrouped-zone' }
        }

        return null
      }

      // 分组拖拽仅命中顶级分组标题行，严禁组内嵌套
      const groupNodes = tree.querySelectorAll<HTMLElement>('[data-dnd-group-id]')
      for (const node of groupNodes) {
        const gid = node.dataset.dndGroupId
        if (!gid || gid === draggedId) continue
        const rect = node.getBoundingClientRect()
        if (isPointInRect(clientX, clientY, rect)) {
          return {
            type: 'group-reorder',
            groupId: gid,
            position: clientY < rect.top + rect.height / 2 ? 'before' : 'after',
          }
        }
      }

      return null
    },
    [treeRef],
  )

  const cleanupSession = useCallback(() => {
    const session = sessionRef.current
    if (!session) return
    if (session.autoExpandTimer !== null) {
      window.clearTimeout(session.autoExpandTimer)
    }
    if (session.rafId !== null) {
      window.cancelAnimationFrame(session.rafId)
    }
    if (session.active) {
      document.body.style.userSelect = session.prevUserSelect
    }
    sessionRef.current = null
    setActiveDrag(null)
  }, [])

  const scheduleEdgeScroll = useCallback(() => {
    const session = sessionRef.current
    if (!session || !session.active) return

    const viewport = scrollViewportRef.current
    if (viewport) {
      const rect = viewport.getBoundingClientRect()
      if (session.clientX >= rect.left && session.clientX <= rect.right) {
        if (session.clientY < rect.top + EDGE_SCROLL_ZONE_PX && session.clientY >= rect.top - 16) {
          const delta = Math.max(2, Math.round((rect.top + EDGE_SCROLL_ZONE_PX - session.clientY) / 4))
          viewport.scrollTop -= delta
        } else if (
          session.clientY > rect.bottom - EDGE_SCROLL_ZONE_PX &&
          session.clientY <= rect.bottom + 16
        ) {
          const delta = Math.max(
            2,
            Math.round((session.clientY - (rect.bottom - EDGE_SCROLL_ZONE_PX)) / 4),
          )
          viewport.scrollTop += delta
        }
      }
    }

    session.rafId = window.requestAnimationFrame(scheduleEdgeScroll)
  }, [scrollViewportRef])

  useEffect(() => {
    const handlePointerMove = (event: PointerEvent) => {
      const session = sessionRef.current
      if (!session || event.pointerId !== session.pointerId) return

      session.clientX = event.clientX
      session.clientY = event.clientY

      if (!session.active) {
        if (
          Math.hypot(event.clientX - session.startX, event.clientY - session.startY) <=
          DRAG_THRESHOLD_PX
        ) {
          return
        }
        session.active = true
        session.prevUserSelect = document.body.style.userSelect
        document.body.style.userSelect = 'none'
        latestRef.current.onBeforeDragStart?.()
        session.rafId = window.requestAnimationFrame(scheduleEdgeScroll)
        setActiveDrag({
          kind: session.kind,
          id: session.id,
          dropTarget: null,
          autoExpandGroupId: null,
          initialX: event.clientX,
          initialY: event.clientY,
        })
      }

      updateGhostPosition(event.clientX, event.clientY)

      const nextTarget = hitTest(event.clientX, event.clientY, session.kind, session.id)
      const prevTargetKey = serializeTarget(session.dropTarget)
      const nextTargetKey = serializeTarget(nextTarget)

      const hoveredCollapsedId =
        session.kind === 'repo' && nextTarget?.type === 'group-header'
          ? (latestRef.current.groups.find((g) => g.id === nextTarget.groupId)?.collapsed
              ? nextTarget.groupId
              : null)
          : null

      let autoExpandChanged = false
      if (hoveredCollapsedId !== session.autoExpandGroupId) {
        if (session.autoExpandTimer !== null) {
          window.clearTimeout(session.autoExpandTimer)
          session.autoExpandTimer = null
        }
        session.autoExpandGroupId = hoveredCollapsedId
        autoExpandChanged = true

        if (hoveredCollapsedId) {
          const targetGid = hoveredCollapsedId
          session.autoExpandTimer = window.setTimeout(() => {
            const activeSession = sessionRef.current
            if (!activeSession || activeSession.autoExpandGroupId !== targetGid) return
            activeSession.autoExpandTimer = null
            activeSession.autoExpandGroupId = null
            latestRef.current.onAutoExpandGroup(targetGid)
            setActiveDrag((prev) =>
              prev ? { ...prev, autoExpandGroupId: null } : null,
            )
          }, AUTO_EXPAND_DELAY_MS)
        }
      }

      if (prevTargetKey !== nextTargetKey || autoExpandChanged) {
        session.dropTarget = nextTarget
        setActiveDrag({
          kind: session.kind,
          id: session.id,
          dropTarget: nextTarget,
          autoExpandGroupId: session.autoExpandGroupId,
          initialX: session.clientX,
          initialY: session.clientY,
        })
      }
    }

    const markTrailingClickSuppressed = () => {
      suppressClickRef.current = true
      if (suppressTimerRef.current !== null) {
        window.clearTimeout(suppressTimerRef.current)
      }
      suppressTimerRef.current = window.setTimeout(() => {
        suppressClickRef.current = false
        suppressTimerRef.current = null
      }, 60)
    }

    const handlePointerUp = (event: PointerEvent) => {
      const session = sessionRef.current
      if (!session || event.pointerId !== session.pointerId) return
      const wasActive = session.active
      const kind = session.kind
      const id = session.id
      const dropTarget = session.dropTarget

      cleanupSession()
      if (!wasActive) return

      markTrailingClickSuppressed()
      if (!dropTarget) return

      if (kind === 'repo' && dropTarget.type !== 'group-reorder') {
        latestRef.current.onCommitRepoDrop(id, dropTarget)
      } else if (kind === 'group' && dropTarget.type === 'group-reorder') {
        latestRef.current.onCommitGroupDrop(id, dropTarget.groupId, dropTarget.position)
      }
    }

    const handlePointerCancel = (event: PointerEvent) => {
      const session = sessionRef.current
      if (!session || event.pointerId !== session.pointerId) return
      const wasActive = session.active
      cleanupSession()
      if (wasActive) {
        markTrailingClickSuppressed()
      }
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      const session = sessionRef.current
      if (!session || !session.active) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        cleanupSession()
        latestRef.current.onCancelDrag?.()
      }
    }

    const handleBlur = () => {
      const session = sessionRef.current
      if (!session) return
      cleanupSession()
    }

    window.addEventListener('pointermove', handlePointerMove)
    window.addEventListener('pointerup', handlePointerUp)
    window.addEventListener('pointercancel', handlePointerCancel)
    window.addEventListener('keydown', handleKeyDown, true)
    window.addEventListener('blur', handleBlur)

    return () => {
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('pointerup', handlePointerUp)
      window.removeEventListener('pointercancel', handlePointerCancel)
      window.removeEventListener('keydown', handleKeyDown, true)
      window.removeEventListener('blur', handleBlur)
      cleanupSession()
      if (suppressTimerRef.current !== null) {
        window.clearTimeout(suppressTimerRef.current)
      }
    }
  }, [cleanupSession, hitTest, scheduleEdgeScroll, updateGhostPosition])

  const startPointerTracking = useCallback(
    (kind: 'repo' | 'group', id: string, event: ReactPointerEvent) => {
      if (latestRef.current.disabled) return
      if (event.button !== 0) return
      const target = event.target as HTMLElement | null
      if (target?.closest('input, textarea, [data-no-drag-item="true"]')) return

      cleanupSession()
      sessionRef.current = {
        kind,
        id,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        clientX: event.clientX,
        clientY: event.clientY,
        active: false,
        dropTarget: null,
        autoExpandGroupId: null,
        autoExpandTimer: null,
        prevUserSelect: '',
        rafId: null,
      }
    },
    [cleanupSession],
  )

  const consumeSuppressedClick = useCallback((): boolean => {
    if (!suppressClickRef.current) return false
    suppressClickRef.current = false
    if (suppressTimerRef.current !== null) {
      window.clearTimeout(suppressTimerRef.current)
      suppressTimerRef.current = null
    }
    return true
  }, [])

  return {
    activeDrag,
    ghostRef,
    startPointerTracking,
    consumeSuppressedClick,
  }
}
