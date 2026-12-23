import {
  useCallback,
  useLayoutEffect,
  useRef,
  type ReactNode,
  type RefObject,
  type WheelEvent,
} from 'react'
import type { DiffLineKind } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import type { SplitCell, SplitRow, UnifiedRow, WordSegment } from './diff-helpers'
import { highlightCodeLine } from './syntax'

export interface CodeScrollSyncProps {
  /** 在固定宽度卡片内让代码单元格独立横向滚动（如历史审阅文档流），默认 false 由外层容器统一横向滚动 */
  scrollInsideCell?: boolean
  codeScrollKey?: string
  initialScrollLeft?: number
  onCodeScroll?: (key: string, el: HTMLDivElement) => void
}

/** 变更与历史共用的文件状态色映射 */
export const STATUS_BADGE_CLASSES: Record<string, string> = {
  M: 'text-[var(--warning)]',
  A: 'text-[var(--success)]',
  D: 'text-[var(--danger)]',
  R: 'text-[var(--info)]',
  C: 'text-[var(--info)]',
  U: 'text-[var(--danger)]',
  '?': 'text-[var(--text-tertiary)]',
}

/** 渲染单行代码内容，优先展示词级增删高亮，否则回退为轻量离线语法着色 */
export function renderCodeContent(
  content: string,
  kind: DiffLineKind,
  language: string | null,
  segments?: readonly WordSegment[],
) {
  if (segments && segments.some((seg) => seg.emphasized)) {
    const wordClass =
      kind === 'add'
        ? 'rounded-[var(--radius-2xs)] bg-[var(--diff-add-word)]'
        : 'rounded-[var(--radius-2xs)] bg-[var(--diff-del-word)]'
    return (
      <span className="mono-code">
        {segments.map((seg, idx) =>
          seg.emphasized ? (
            <span key={idx} className={wordClass}>
              {seg.text}
            </span>
          ) : (
            <span key={idx}>{seg.text}</span>
          ),
        )}
      </span>
    )
  }

  const highlighted = kind === 'noNewline' ? null : highlightCodeLine(content, language)
  if (highlighted !== null) {
    return (
      <span
        className="mono-code"
        dangerouslySetInnerHTML={{ __html: highlighted }}
      />
    )
  }

  return <span>{content || ' '}</span>
}

function SyncedCodeBox({
  className,
  scrollInsideCell,
  codeScrollKey,
  initialScrollLeft = 0,
  onCodeScroll,
  children,
}: CodeScrollSyncProps & {
  className: string
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const el = ref.current
    if (!scrollInsideCell || !el) return
    const target = Math.min(initialScrollLeft, Math.max(0, el.scrollWidth - el.clientWidth))
    if (Math.abs(el.scrollLeft - target) >= 1) {
      el.scrollLeft = target
    }
  }, [scrollInsideCell, codeScrollKey, initialScrollLeft])

  if (!scrollInsideCell) {
    return <div className={className}>{children}</div>
  }

  return (
    <div
      ref={ref}
      data-review-code-scroll={codeScrollKey}
      onScroll={
        codeScrollKey && onCodeScroll
          ? (event) => onCodeScroll(codeScrollKey, event.currentTarget)
          : undefined
      }
      className="type-code flex h-full min-w-0 flex-1 items-center overflow-x-auto overflow-y-hidden whitespace-pre text-[var(--text-primary)] scrollbar-hidden"
    >
      <span className="inline-block pr-4">{children}</span>
    </div>
  )
}

/**
 * 同容器内多行独立代码列的横向滚动同步 Hook：
 * 保持同文件（或分栏同侧）各虚拟行的 scrollLeft 一致，并支持在短行或行号区横向滚轮转发。
 */
export function useSyncedCodeScroll(
  containerRef: RefObject<HTMLDivElement | null>,
  resetKey: string,
) {
  const fileScrollLeftRef = useRef<Map<string, number>>(new Map())
  const expectedScrollLeftRef = useRef<WeakMap<HTMLElement, number>>(new WeakMap())

  useLayoutEffect(() => {
    fileScrollLeftRef.current.clear()
  }, [resetKey])

  const getInitialScrollLeft = useCallback(
    (key: string) => fileScrollLeftRef.current.get(key) ?? 0,
    [],
  )

  const handleCodeScroll = useCallback(
    (key: string, sourceEl: HTMLDivElement) => {
      const expected = expectedScrollLeftRef.current.get(sourceEl)
      if (expected !== undefined) {
        expectedScrollLeftRef.current.delete(sourceEl)
        if (Math.abs(sourceEl.scrollLeft - expected) <= 1) return
      }
      const nextLeft = sourceEl.scrollLeft
      fileScrollLeftRef.current.set(key, nextLeft)
      const container = containerRef.current
      if (!container) return
      const peers = container.querySelectorAll<HTMLDivElement>('[data-review-code-scroll]')
      for (const peer of peers) {
        if (peer === sourceEl || peer.dataset.reviewCodeScroll !== key) continue
        const clamped = Math.min(nextLeft, Math.max(0, peer.scrollWidth - peer.clientWidth))
        if (Math.abs(peer.scrollLeft - clamped) >= 1) {
          expectedScrollLeftRef.current.set(peer, clamped)
          peer.scrollLeft = clamped
        }
      }
    },
    [containerRef],
  )

  const handleCodeWheel = useCallback(
    (baseScrollKey: string, isSplit: boolean, event: WheelEvent<HTMLDivElement>) => {
      if (Math.abs(event.deltaX) <= Math.abs(event.deltaY) || event.deltaX === 0) return
      const target = event.target instanceof HTMLElement ? event.target : null
      const codeBox = target?.closest<HTMLDivElement>('[data-review-code-scroll]') ?? null
      if (codeBox && codeBox.scrollWidth > codeBox.clientWidth + 1) return

      let targetKey = codeBox?.dataset.reviewCodeScroll
      if (!targetKey) {
        if (isSplit) {
          const rect = event.currentTarget.getBoundingClientRect()
          const side = event.clientX < rect.left + rect.width / 2 ? 'L' : 'R'
          targetKey = `${baseScrollKey}:${side}`
        } else {
          targetKey = baseScrollKey
        }
      }

      const container = containerRef.current
      if (!container) return
      const peers = container.querySelectorAll<HTMLDivElement>('[data-review-code-scroll]')
      let maxScroll = 0
      for (const peer of peers) {
        if (peer.dataset.reviewCodeScroll !== targetKey) continue
        maxScroll = Math.max(maxScroll, peer.scrollWidth - peer.clientWidth)
      }
      if (maxScroll <= 1) return

      const currentLeft = fileScrollLeftRef.current.get(targetKey) ?? 0
      const nextLeft = Math.max(0, Math.min(maxScroll, currentLeft + event.deltaX))
      if (Math.abs(nextLeft - currentLeft) < 0.5) return

      fileScrollLeftRef.current.set(targetKey, nextLeft)
      for (const peer of peers) {
        if (peer.dataset.reviewCodeScroll !== targetKey) continue
        const clamped = Math.min(nextLeft, Math.max(0, peer.scrollWidth - peer.clientWidth))
        if (Math.abs(peer.scrollLeft - clamped) >= 1) {
          expectedScrollLeftRef.current.set(peer, clamped)
          peer.scrollLeft = clamped
        }
      }
    },
    [containerRef],
  )

  return {
    getInitialScrollLeft,
    handleCodeScroll,
    handleCodeWheel,
  }
}

function lineVisuals(kind: DiffLineKind): {
  rowBg: string
  marker: string
  markerColor: string
} {
  if (kind === 'add') {
    return {
      rowBg: 'bg-[var(--diff-add-line)]',
      marker: '+',
      markerColor: 'text-[var(--success)]',
    }
  }
  if (kind === 'delete') {
    return {
      rowBg: 'bg-[var(--diff-del-line)]',
      marker: '-',
      markerColor: 'text-[var(--danger)]',
    }
  }
  return {
    rowBg: '',
    marker: ' ',
    markerColor: 'text-[var(--text-quaternary)]',
  }
}

/** 统一视图（Unified）单行渲染 */
export function UnifiedLineRow({
  row,
  language,
  scrollInsideCell = false,
  codeScrollKey,
  initialScrollLeft,
  onCodeScroll,
}: CodeScrollSyncProps & {
  row: Extract<UnifiedRow, { type: 'line' }>
  language: string | null
}) {
  const { rowBg, marker, markerColor } = lineVisuals(row.kind)

  return (
    <div className={cn('flex h-full items-stretch', rowBg)}>
      <span className="type-meta-mono flex w-[46px] shrink-0 select-none items-center justify-end bg-[var(--surface-raised)] pr-2 text-[var(--text-quaternary)]">
        {row.oldLine ?? ''}
      </span>
      <span className="type-meta-mono flex w-[46px] shrink-0 select-none items-center justify-end border-r border-[var(--border-subtle)] bg-[var(--surface-raised)] pr-2 text-[var(--text-quaternary)]">
        {row.newLine ?? ''}
      </span>
      <span
        aria-hidden="true"
        className={cn('type-code flex w-6 shrink-0 select-none items-center justify-center', markerColor)}
      >
        {marker}
      </span>
      <SyncedCodeBox
        scrollInsideCell={scrollInsideCell}
        codeScrollKey={codeScrollKey}
        initialScrollLeft={initialScrollLeft}
        onCodeScroll={onCodeScroll}
        className="type-code flex min-w-0 flex-1 items-center whitespace-pre pr-4 text-[var(--text-primary)]"
      >
        {renderCodeContent(row.content, row.kind, language, row.segments)}
      </SyncedCodeBox>
    </div>
  )
}

/** 分栏视图（Split）单侧单元格渲染 */
export function SplitCellView({
  cell,
  language,
  scrollInsideCell = false,
  codeScrollKey,
  initialScrollLeft,
  onCodeScroll,
}: CodeScrollSyncProps & {
  cell: SplitCell | null
  language: string | null
}) {
  if (!cell) {
    return (
      <div className="flex h-full min-w-0 flex-1 items-stretch overflow-hidden bg-[var(--surface-raised)] text-[var(--text-quaternary)]">
        <span className="type-meta-mono flex w-11 shrink-0 select-none items-center justify-end self-stretch border-r border-[var(--border-subtle)] bg-[var(--surface-raised)] pr-2" />
        <span
          aria-hidden="true"
          className="type-code flex w-5 shrink-0 select-none items-center justify-center"
        >
          {' '}
        </span>
        <div className="min-w-0 flex-1" />
      </div>
    )
  }

  const { rowBg, marker, markerColor } = lineVisuals(cell.kind)

  return (
    <div className={cn('flex h-full min-w-0 flex-1 items-stretch overflow-hidden', rowBg)}>
      <span className="type-meta-mono flex w-11 shrink-0 select-none items-center justify-end self-stretch border-r border-[var(--border-subtle)] bg-[var(--surface-raised)] pr-2 text-[var(--text-quaternary)]">
        {cell.lineNumber ?? ''}
      </span>
      <span
        aria-hidden="true"
        className={cn('type-code flex w-5 shrink-0 select-none items-center justify-center', markerColor)}
      >
        {marker}
      </span>
      <SyncedCodeBox
        scrollInsideCell={scrollInsideCell}
        codeScrollKey={codeScrollKey}
        initialScrollLeft={initialScrollLeft}
        onCodeScroll={onCodeScroll}
        className="type-code flex min-w-0 flex-1 items-center whitespace-pre pr-3 text-[var(--text-primary)]"
      >
        {renderCodeContent(cell.content, cell.kind, language, cell.segments)}
      </SyncedCodeBox>
    </div>
  )
}

/** 分栏视图（Split）双侧行渲染 */
export function SplitLineRow({
  row,
  language,
  scrollInsideCell = false,
  codeScrollKey,
  initialScrollLeft = 0,
  initialScrollLeftRight = initialScrollLeft,
  onCodeScroll,
}: CodeScrollSyncProps & {
  row: Extract<SplitRow, { type: 'split-line' }>
  language: string | null
  initialScrollLeftRight?: number
}) {
  return (
    <div className="grid h-full grid-cols-2 divide-x divide-[var(--border)]">
      <SplitCellView
        cell={row.left}
        language={language}
        scrollInsideCell={scrollInsideCell}
        codeScrollKey={codeScrollKey ? `${codeScrollKey}:L` : undefined}
        initialScrollLeft={initialScrollLeft}
        onCodeScroll={onCodeScroll}
      />
      <SplitCellView
        cell={row.right}
        language={language}
        scrollInsideCell={scrollInsideCell}
        codeScrollKey={codeScrollKey ? `${codeScrollKey}:R` : undefined}
        initialScrollLeft={initialScrollLeftRight}
        onCodeScroll={onCodeScroll}
      />
    </div>
  )
}

/** 只读 Hunk 标题行（历史审阅画布复用） */
export function HunkHeaderText({
  header,
  borderTop = true,
  borderBottom = true,
}: {
  header: string
  borderTop?: boolean
  borderBottom?: boolean
}) {
  return (
    <div
      className={cn(
        'flex h-full items-center border-[var(--border-subtle)] bg-[var(--surface)] px-3',
        borderTop && 'border-t',
        borderBottom && 'border-b',
      )}
    >
      <span className="type-meta-mono min-w-0 truncate text-[var(--text-tertiary)]">
        {header}
      </span>
    </div>
  )
}
