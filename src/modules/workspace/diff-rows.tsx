import { useLayoutEffect, useRef } from 'react'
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
  children: React.ReactNode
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
      <div className="flex h-full min-w-0 flex-1 items-stretch bg-[var(--surface-raised)] text-[var(--text-quaternary)]">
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
    <div className={cn('flex h-full min-w-0 flex-1 items-stretch', rowBg)}>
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
    <div className="flex h-full items-stretch divide-x divide-[var(--border)]">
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
