import {
  memo,
  useCallback,
  useLayoutEffect,
  useRef,
  type ReactNode,
  type RefObject,
  type WheelEvent,
} from 'react'
import { Check, ChevronDown, ChevronUp, ChevronsUpDown, Loader2 } from 'lucide-react'
import { Button, CapsuleBadge, Tooltip } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import type { DiffHunk, DiffLineKind, FileDiff, StatusFile } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import {
  CONTEXT_EXPAND_ALL_THRESHOLD,
  CONTEXT_EXPAND_STEP,
  type ContextGapControl,
} from './diff-context-expand'
import type { SplitCell, SplitRow, UnifiedRow, WordSegment } from './diff-helpers'
import type { HunkSelectionStats } from './diff-line-patch'
import { findMatchesInText, type TextMatchRange } from './diff-search'
import { highlightCodeLine } from './syntax'

export interface DiffFindHighlightOptions {
  query: string
  caseSensitive: boolean
  activeRange?: TextMatchRange | null
}

export interface DiffLineSelectionControl {
  /** 是否启用行级勾选（只读/未跟踪/冲突 Diff 保持 false，零布局变化） */
  enabled: boolean
  /** 当前行是否已勾选 */
  selected: boolean
  /** 同 Hunk 是否已有 ≥1 行选中（为 true 时同 Hunk 所有变更行常显复选框） */
  hunkHasSelection: boolean
  /** Git 写操作进行中禁用交互 */
  disabled?: boolean
  /** 单击或 Shift+单击切换当前行选中态 */
  onToggle?: (shiftKey: boolean) => void
}

export interface WorkingHunkLineSelectionBarProps {
  stats: HunkSelectionStats
  onSelectAll: () => void
  onClear: () => void
  onStageSelected?: () => void
  onUnstageSelected?: () => void
  onRequestDiscardSelected?: () => void
}

export interface WorkingHunkHeaderRowProps {
  diff: FileDiff | null
  hunk: DiffHunk
  file: Pick<StatusFile, 'path' | 'origPath' | 'status' | 'staged'>
  readOnly?: boolean
  patchLocked?: boolean
  mutating: boolean
  borderTop?: boolean
  borderBottom?: boolean
  lineSelection?: WorkingHunkLineSelectionBarProps | null
  onStageFilePath?: (path: string) => void
  onStageHunk?: (diff: FileDiff, hunk: DiffHunk) => void
  onUnstageHunk?: (diff: FileDiff, hunk: DiffHunk) => void
  onRequestDiscardFile?: (file: StatusFile) => void
  onRequestDiscardHunk?: (diff: FileDiff, hunk: DiffHunk) => void
}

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

/** 渲染单行代码内容，优先高亮查找命中，其次展示词级增删高亮与轻量离线语法着色 */
export function renderCodeContent(
  content: string,
  kind: DiffLineKind,
  language: string | null,
  segments?: readonly WordSegment[],
  findHighlight?: DiffFindHighlightOptions | null,
) {
  if (findHighlight?.query) {
    const hits = findMatchesInText(
      content,
      findHighlight.query,
      findHighlight.caseSensitive,
    )
    if (hits.length > 0) {
      const nodes: ReactNode[] = []
      let cursor = 0
      for (let i = 0; i < hits.length; i += 1) {
        const hit = hits[i]
        if (hit.start > cursor) {
          nodes.push(<span key={`t-${i}-${cursor}`}>{content.slice(cursor, hit.start)}</span>)
        }
        const isActive = Boolean(
          findHighlight.activeRange &&
            findHighlight.activeRange.start === hit.start &&
            findHighlight.activeRange.end === hit.end,
        )
        nodes.push(
          <mark
            key={`m-${i}-${hit.start}`}
            className={cn(
              'rounded-[var(--radius-2xs)] text-inherit',
              isActive
                ? 'bg-[var(--diff-find-active)] font-medium'
                : 'bg-[var(--diff-find-hit)]',
            )}
          >
            {content.slice(hit.start, hit.end)}
          </mark>,
        )
        cursor = hit.end
      }
      if (cursor < content.length) {
        nodes.push(<span key={`tail-${cursor}`}>{content.slice(cursor)}</span>)
      }
      return <span className="mono-code">{nodes}</span>
    }
  }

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

function areFindHighlightsEqual(
  a?: DiffFindHighlightOptions | null,
  b?: DiffFindHighlightOptions | null,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.query === b.query &&
    a.caseSensitive === b.caseSensitive &&
    (a.activeRange?.start ?? null) === (b.activeRange?.start ?? null) &&
    (a.activeRange?.end ?? null) === (b.activeRange?.end ?? null)
  )
}

function areLineSelectionsEqual(
  a?: DiffLineSelectionControl,
  b?: DiffLineSelectionControl,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.enabled === b.enabled &&
    a.selected === b.selected &&
    a.hunkHasSelection === b.hunkHasSelection &&
    a.disabled === b.disabled &&
    a.onToggle === b.onToggle
  )
}

const MemoCodeContent = memo(
  function MemoCodeContent({
    content,
    kind,
    language,
    segments,
    findHighlight,
  }: {
    content: string
    kind: DiffLineKind
    language: string | null
    segments?: readonly WordSegment[]
    findHighlight?: DiffFindHighlightOptions | null
  }) {
    return <>{renderCodeContent(content, kind, language, segments, findHighlight)}</>
  },
  (prev, next) =>
    prev.content === next.content &&
    prev.kind === next.kind &&
    prev.language === next.language &&
    prev.segments === next.segments &&
    areFindHighlightsEqual(prev.findHighlight, next.findHighlight),
)

function SyncedCodeBox({
  className,
  wordWrap = false,
  scrollInsideCell,
  codeScrollKey,
  initialScrollLeft = 0,
  onCodeScroll,
  children,
}: CodeScrollSyncProps & {
  className: string
  wordWrap?: boolean
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const el = ref.current
    if (!scrollInsideCell || wordWrap || !el) return
    const target = Math.min(initialScrollLeft, Math.max(0, el.scrollWidth - el.clientWidth))
    if (Math.abs(el.scrollLeft - target) >= 1) {
      el.scrollLeft = target
    }
  }, [scrollInsideCell, wordWrap, codeScrollKey, initialScrollLeft])

  if (wordWrap) {
    return (
      <div className="type-code min-w-0 flex-1 whitespace-pre-wrap break-words py-0.5 pr-4 text-[var(--text-primary)]">
        {children}
      </div>
    )
  }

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

function LineSelectCheckbox({
  checked,
  alwaysVisible,
  disabled = false,
  ariaLabel,
  groupHoverClass,
  onToggle,
}: {
  checked: boolean
  alwaysVisible: boolean
  disabled?: boolean
  ariaLabel: string
  groupHoverClass: string
  onToggle?: (shiftKey: boolean) => void
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onMouseDown={(event) => {
        if (event.shiftKey) event.preventDefault()
      }}
      onClick={(event) => {
        event.stopPropagation()
        if (!disabled) {
          onToggle?.(event.shiftKey)
        }
      }}
      className={cn(
        'focus-ring inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[var(--radius-2xs)] border transition-[opacity,background-color,border-color,color] duration-150',
        checked
          ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]'
          : 'border-[var(--border-hover)] bg-[var(--surface)] text-transparent hover:border-[var(--text-tertiary)]',
        alwaysVisible
          ? disabled
            ? 'opacity-40'
            : 'opacity-100'
          : disabled
            ? 'opacity-0'
            : cn('opacity-0 focus-visible:opacity-100', groupHoverClass),
        disabled ? 'cursor-not-allowed' : 'cursor-pointer',
      )}
    >
      <Check aria-hidden="true" className="h-2.5 w-2.5" strokeWidth={2.5} />
    </button>
  )
}

/** 上下文按需展开交互行（28px 高），支持 ↑ +20 / 展开全部 / ↓ +20 */
export function ContextExpandRow({
  gap,
  onExpand,
}: {
  gap: ContextGapControl
  onExpand: (gap: ContextGapControl, direction: 'up' | 'down' | 'all') => void
}) {
  const { t } = useI18n()
  const stepCount =
    gap.hiddenCount !== null ? Math.min(CONTEXT_EXPAND_STEP, gap.hiddenCount) : CONTEXT_EXPAND_STEP
  const canExpandAll =
    gap.hiddenCount !== null &&
    gap.hiddenCount > 0 &&
    gap.hiddenCount <= CONTEXT_EXPAND_ALL_THRESHOLD

  const btnClass =
    'type-meta focus-ring inline-flex h-5.5 cursor-pointer items-center gap-1 rounded-[var(--radius-xs)] px-2 text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50'

  return (
    <div className="flex h-7 items-center justify-between gap-2 border-y border-[var(--border-subtle)] bg-[var(--surface-raised)] px-3">
      <div className="flex items-center gap-1">
        {gap.loading ? (
          <span className="type-meta flex items-center gap-1.5 text-[var(--text-tertiary)]">
            <Loader2 className="h-3 w-3 animate-spin" strokeWidth={1.75} />
            <span>{t('diff.contextExpand.loading')}</span>
          </span>
        ) : (
          <>
            {gap.canExpandUp && (
              <button
                type="button"
                onClick={() => onExpand(gap, 'up')}
                className={btnClass}
              >
                <ChevronUp className="h-3 w-3" strokeWidth={1.75} />
                <span>{t('diff.contextExpand.up', { count: stepCount })}</span>
              </button>
            )}
            {canExpandAll && gap.hiddenCount !== null && (
              <button
                type="button"
                onClick={() => onExpand(gap, 'all')}
                className={btnClass}
              >
                <ChevronsUpDown className="h-3 w-3" strokeWidth={1.75} />
                <span>{t('diff.contextExpand.all', { count: gap.hiddenCount })}</span>
              </button>
            )}
            {gap.canExpandDown && (
              <button
                type="button"
                onClick={() => onExpand(gap, 'down')}
                className={btnClass}
              >
                <ChevronDown className="h-3 w-3" strokeWidth={1.75} />
                <span>{t('diff.contextExpand.down', { count: stepCount })}</span>
              </button>
            )}
          </>
        )}
      </div>

      {gap.error && (
        <span className="type-meta truncate text-[var(--danger)]">{gap.error}</span>
      )}
    </div>
  )
}

export type UnifiedLineRowProps = CodeScrollSyncProps & {
  row: Extract<UnifiedRow, { type: 'line' }>
  language: string | null
  lineSelection?: DiffLineSelectionControl
  wordWrap?: boolean
  findHighlight?: DiffFindHighlightOptions | null
}

/** 统一视图（Unified）单行渲染 */
export const UnifiedLineRow = memo(
  function UnifiedLineRow({
    row,
    language,
    lineSelection,
    wordWrap = false,
    findHighlight,
    scrollInsideCell = false,
    codeScrollKey,
    initialScrollLeft,
    onCodeScroll,
  }: UnifiedLineRowProps) {
  const { t } = useI18n()
  const { rowBg, marker, markerColor } = lineVisuals(row.kind)
  const selectionEnabled = Boolean(lineSelection?.enabled) && !row.isExpandedContext
  const isChangeLine = row.kind === 'add' || row.kind === 'delete'
  const isSelected = selectionEnabled && isChangeLine && Boolean(lineSelection?.selected)
  const showCheckbox =
    selectionEnabled && isChangeLine && (Boolean(lineSelection?.hunkHasSelection) || isSelected)
  const lineNumberForAria = row.kind === 'delete' ? row.oldLine : row.newLine
  const checkboxAriaLabel =
    lineNumberForAria !== null
      ? t('workspace.diff.selectLineAria', { line: lineNumberForAria })
      : t('workspace.diff.selectLineFallbackAria')
  const gutterAlign = wordWrap ? 'items-start pt-[3px]' : 'items-center'

  if (!selectionEnabled) {
    return (
      <div
        className={cn(
          'flex items-stretch',
          wordWrap ? 'min-h-full' : 'h-full',
          rowBg,
          row.isExpandedContext && 'opacity-80',
        )}
      >
        <span
          className={cn(
            'type-meta-mono flex w-[46px] shrink-0 select-none justify-end bg-[var(--surface-raised)] pr-2 text-[var(--text-quaternary)]',
            gutterAlign,
          )}
        >
          {row.oldLine ?? ''}
        </span>
        <span
          className={cn(
            'type-meta-mono flex w-[46px] shrink-0 select-none justify-end border-r border-[var(--border-subtle)] bg-[var(--surface-raised)] pr-2 text-[var(--text-quaternary)]',
            gutterAlign,
          )}
        >
          {row.newLine ?? ''}
        </span>
        <span
          aria-hidden="true"
          className={cn(
            'type-code flex w-6 shrink-0 select-none justify-center',
            gutterAlign,
            markerColor,
          )}
        >
          {marker}
        </span>
        <SyncedCodeBox
          wordWrap={wordWrap}
          scrollInsideCell={scrollInsideCell}
          codeScrollKey={codeScrollKey}
          initialScrollLeft={initialScrollLeft}
          onCodeScroll={onCodeScroll}
          className="type-code flex min-w-0 flex-1 items-center whitespace-pre pr-4 text-[var(--text-primary)]"
        >
          <MemoCodeContent
            content={row.content}
            kind={row.kind}
            language={language}
            segments={row.segments}
            findHighlight={findHighlight}
          />
        </SyncedCodeBox>
      </div>
    )
  }

  return (
    <div
      data-diff-line-selected={isSelected ? 'true' : undefined}
      className={cn(
        'group/diff-line relative flex items-stretch',
        wordWrap ? 'min-h-full' : 'h-full',
        isSelected ? 'bg-[var(--selected-strong)]' : rowBg,
      )}
    >
      {isSelected && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute bottom-0.5 left-0 top-0.5 z-10 w-[2px] rounded-r-[var(--radius-pill)] bg-[var(--accent)]"
        />
      )}
      <div
        onMouseDown={
          isChangeLine
            ? (event) => {
                if (event.shiftKey) event.preventDefault()
              }
            : undefined
        }
        onClick={
          isChangeLine && !lineSelection?.disabled
            ? (event) => lineSelection?.onToggle?.(event.shiftKey)
            : undefined
        }
        className={cn(
          'flex shrink-0 select-none items-stretch',
          isChangeLine && !lineSelection?.disabled && 'cursor-pointer',
        )}
      >
        <span
          className={cn(
            'flex w-6 shrink-0 justify-center bg-[var(--surface-raised)] pl-1',
            gutterAlign,
          )}
        >
          {isChangeLine && (
            <LineSelectCheckbox
              checked={isSelected}
              alwaysVisible={showCheckbox}
              disabled={lineSelection?.disabled}
              ariaLabel={checkboxAriaLabel}
              groupHoverClass="group-hover/diff-line:opacity-100"
              onToggle={lineSelection?.onToggle}
            />
          )}
        </span>
        <span
          className={cn(
            'type-meta-mono flex w-[42px] shrink-0 justify-end bg-[var(--surface-raised)] pr-2 text-[var(--text-quaternary)]',
            gutterAlign,
          )}
        >
          {row.oldLine ?? ''}
        </span>
        <span
          className={cn(
            'type-meta-mono flex w-[42px] shrink-0 justify-end border-r border-[var(--border-subtle)] bg-[var(--surface-raised)] pr-2 text-[var(--text-quaternary)]',
            gutterAlign,
          )}
        >
          {row.newLine ?? ''}
        </span>
        <span
          aria-hidden="true"
          className={cn(
            'type-code flex w-6 shrink-0 justify-center',
            gutterAlign,
            markerColor,
          )}
        >
          {marker}
        </span>
      </div>
      <SyncedCodeBox
        wordWrap={wordWrap}
        scrollInsideCell={scrollInsideCell}
        codeScrollKey={codeScrollKey}
        initialScrollLeft={initialScrollLeft}
        onCodeScroll={onCodeScroll}
        className="type-code flex min-w-0 flex-1 items-center whitespace-pre pr-4 text-[var(--text-primary)]"
      >
        <MemoCodeContent
          content={row.content}
          kind={row.kind}
          language={language}
          segments={row.segments}
          findHighlight={findHighlight}
        />
      </SyncedCodeBox>
    </div>
  )
},
  (prev, next) =>
    prev.row === next.row &&
    prev.language === next.language &&
    prev.wordWrap === next.wordWrap &&
    prev.scrollInsideCell === next.scrollInsideCell &&
    prev.codeScrollKey === next.codeScrollKey &&
    prev.initialScrollLeft === next.initialScrollLeft &&
    prev.onCodeScroll === next.onCodeScroll &&
    areFindHighlightsEqual(prev.findHighlight, next.findHighlight) &&
    areLineSelectionsEqual(prev.lineSelection, next.lineSelection),
)

/** 分栏视图（Split）单侧单元格渲染 */
export function SplitCellView({
  cell,
  language,
  lineSelection,
  wordWrap = false,
  findHighlight,
  isExpandedContext = false,
  scrollInsideCell = false,
  codeScrollKey,
  initialScrollLeft,
  onCodeScroll,
}: CodeScrollSyncProps & {
  cell: SplitCell | null
  language: string | null
  lineSelection?: DiffLineSelectionControl
  wordWrap?: boolean
  findHighlight?: DiffFindHighlightOptions | null
  isExpandedContext?: boolean
}) {
  const { t } = useI18n()
  const selectionEnabled = Boolean(lineSelection?.enabled) && !isExpandedContext
  const gutterAlign = wordWrap ? 'items-start pt-[3px]' : 'items-center'

  if (!cell) {
    return (
      <div className="flex h-full min-w-0 flex-1 items-stretch overflow-hidden bg-[var(--surface-raised)] text-[var(--text-quaternary)]">
        {selectionEnabled && (
          <span className="w-6 shrink-0 self-stretch bg-[var(--surface-raised)]" />
        )}
        <span
          className={cn(
            'type-meta-mono flex shrink-0 select-none items-center justify-end self-stretch border-r border-[var(--border-subtle)] bg-[var(--surface-raised)] pr-2',
            selectionEnabled ? 'w-9' : 'w-11',
          )}
        />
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
  const isChangeLine = cell.kind === 'add' || cell.kind === 'delete'
  const isSelected = selectionEnabled && isChangeLine && Boolean(lineSelection?.selected)
  const showCheckbox =
    selectionEnabled && isChangeLine && (Boolean(lineSelection?.hunkHasSelection) || isSelected)
  const checkboxAriaLabel =
    cell.lineNumber !== null
      ? t('workspace.diff.selectLineAria', { line: cell.lineNumber })
      : t('workspace.diff.selectLineFallbackAria')

  if (!selectionEnabled) {
    return (
      <div
        className={cn(
          'flex min-w-0 flex-1 items-stretch overflow-hidden',
          wordWrap ? 'min-h-full' : 'h-full',
          rowBg,
          isExpandedContext && 'opacity-80',
        )}
      >
        <span
          className={cn(
            'type-meta-mono flex w-11 shrink-0 select-none justify-end self-stretch border-r border-[var(--border-subtle)] bg-[var(--surface-raised)] pr-2 text-[var(--text-quaternary)]',
            gutterAlign,
          )}
        >
          {cell.lineNumber ?? ''}
        </span>
        <span
          aria-hidden="true"
          className={cn(
            'type-code flex w-5 shrink-0 select-none justify-center',
            gutterAlign,
            markerColor,
          )}
        >
          {marker}
        </span>
        <SyncedCodeBox
          wordWrap={wordWrap}
          scrollInsideCell={scrollInsideCell}
          codeScrollKey={codeScrollKey}
          initialScrollLeft={initialScrollLeft}
          onCodeScroll={onCodeScroll}
          className="type-code flex min-w-0 flex-1 items-center whitespace-pre pr-3 text-[var(--text-primary)]"
        >
          <MemoCodeContent
            content={cell.content}
            kind={cell.kind}
            language={language}
            segments={cell.segments}
            findHighlight={findHighlight}
          />
        </SyncedCodeBox>
      </div>
    )
  }

  return (
    <div
      data-diff-line-selected={isSelected ? 'true' : undefined}
      className={cn(
        'group/split-cell relative flex min-w-0 flex-1 items-stretch overflow-hidden',
        wordWrap ? 'min-h-full' : 'h-full',
        isSelected ? 'bg-[var(--selected-strong)]' : rowBg,
      )}
    >
      {isSelected && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute bottom-0.5 left-0 top-0.5 z-10 w-[2px] rounded-r-[var(--radius-pill)] bg-[var(--accent)]"
        />
      )}
      <div
        onMouseDown={
          isChangeLine
            ? (event) => {
                if (event.shiftKey) event.preventDefault()
              }
            : undefined
        }
        onClick={
          isChangeLine && !lineSelection?.disabled
            ? (event) => lineSelection?.onToggle?.(event.shiftKey)
            : undefined
        }
        className={cn(
          'flex shrink-0 select-none items-stretch',
          isChangeLine && !lineSelection?.disabled && 'cursor-pointer',
        )}
      >
        <span
          className={cn(
            'flex w-6 shrink-0 justify-center self-stretch bg-[var(--surface-raised)] pl-1',
            gutterAlign,
          )}
        >
          {isChangeLine && (
            <LineSelectCheckbox
              checked={isSelected}
              alwaysVisible={showCheckbox}
              disabled={lineSelection?.disabled}
              ariaLabel={checkboxAriaLabel}
              groupHoverClass="group-hover/split-cell:opacity-100"
              onToggle={lineSelection?.onToggle}
            />
          )}
        </span>
        <span
          className={cn(
            'type-meta-mono flex w-9 shrink-0 justify-end self-stretch border-r border-[var(--border-subtle)] bg-[var(--surface-raised)] pr-2 text-[var(--text-quaternary)]',
            gutterAlign,
          )}
        >
          {cell.lineNumber ?? ''}
        </span>
        <span
          aria-hidden="true"
          className={cn('type-code flex w-5 shrink-0 justify-center', gutterAlign, markerColor)}
        >
          {marker}
        </span>
      </div>
      <SyncedCodeBox
        wordWrap={wordWrap}
        scrollInsideCell={scrollInsideCell}
        codeScrollKey={codeScrollKey}
        initialScrollLeft={initialScrollLeft}
        onCodeScroll={onCodeScroll}
        className="type-code flex min-w-0 flex-1 items-center whitespace-pre pr-3 text-[var(--text-primary)]"
      >
        <MemoCodeContent
          content={cell.content}
          kind={cell.kind}
          language={language}
          segments={cell.segments}
          findHighlight={findHighlight}
        />
      </SyncedCodeBox>
    </div>
  )
}

export type SplitLineRowProps = CodeScrollSyncProps & {
  row: Extract<SplitRow, { type: 'split-line' }>
  language: string | null
  leftSelection?: DiffLineSelectionControl
  rightSelection?: DiffLineSelectionControl
  wordWrap?: boolean
  leftFindHighlight?: DiffFindHighlightOptions | null
  rightFindHighlight?: DiffFindHighlightOptions | null
  initialScrollLeftRight?: number
}

/** 分栏视图（Split）双侧行渲染 */
export const SplitLineRow = memo(
  function SplitLineRow({
    row,
    language,
    leftSelection,
    rightSelection,
    wordWrap = false,
    leftFindHighlight,
    rightFindHighlight,
    scrollInsideCell = false,
    codeScrollKey,
    initialScrollLeft = 0,
    initialScrollLeftRight = initialScrollLeft,
    onCodeScroll,
  }: SplitLineRowProps) {
    return (
      <div
        className={cn(
          'grid grid-cols-2 divide-x divide-[var(--border)]',
          wordWrap ? 'min-h-full' : 'h-full',
        )}
      >
        <SplitCellView
          cell={row.left}
          language={language}
          lineSelection={leftSelection}
          wordWrap={wordWrap}
          findHighlight={leftFindHighlight}
          isExpandedContext={row.isExpandedContext}
          scrollInsideCell={scrollInsideCell}
          codeScrollKey={codeScrollKey ? `${codeScrollKey}:L` : undefined}
          initialScrollLeft={initialScrollLeft}
          onCodeScroll={onCodeScroll}
        />
        <SplitCellView
          cell={row.right}
          language={language}
          lineSelection={rightSelection}
          wordWrap={wordWrap}
          findHighlight={rightFindHighlight}
          isExpandedContext={row.isExpandedContext}
          scrollInsideCell={scrollInsideCell}
          codeScrollKey={codeScrollKey ? `${codeScrollKey}:R` : undefined}
          initialScrollLeft={initialScrollLeftRight}
          onCodeScroll={onCodeScroll}
        />
      </div>
    )
  },
  (prev, next) =>
    prev.row === next.row &&
    prev.language === next.language &&
    prev.wordWrap === next.wordWrap &&
    prev.scrollInsideCell === next.scrollInsideCell &&
    prev.codeScrollKey === next.codeScrollKey &&
    prev.initialScrollLeft === next.initialScrollLeft &&
    prev.initialScrollLeftRight === next.initialScrollLeftRight &&
    prev.onCodeScroll === next.onCodeScroll &&
    areFindHighlightsEqual(prev.leftFindHighlight, next.leftFindHighlight) &&
    areFindHighlightsEqual(prev.rightFindHighlight, next.rightFindHighlight) &&
    areLineSelectionsEqual(prev.leftSelection, next.leftSelection) &&
    areLineSelectionsEqual(prev.rightSelection, next.rightSelection),
)

/**
 * 可交互的 34px Hunk 标题栏（工作区单文件、全幅单文件与全部文件审阅共用）：
 * - 未选行时展示原始 `@@ ... @@` 与 Hunk 级操作按钮；
 * - 选中 ≥1 行后原地切换为行级操作栏（已选胶囊 + 全选此块 + 清空 / 丢弃或暂存或取消暂存所选行）。
 */
export function WorkingHunkHeaderRow({
  diff,
  hunk,
  file,
  readOnly = false,
  patchLocked: lockedByOptions = false,
  mutating,
  borderTop = true,
  borderBottom = true,
  lineSelection = null,
  onStageFilePath,
  onStageHunk,
  onUnstageHunk,
  onRequestDiscardFile,
  onRequestDiscardHunk,
}: WorkingHunkHeaderRowProps) {
  const { t } = useI18n()
  const isConflicted = !readOnly && !file.staged && file.status === 'U'
  const patchLocked = lockedByOptions || Boolean(diff && !diff.isUntracked && !diff.fileHeader)
  const showLineActionBar =
    !readOnly &&
    !patchLocked &&
    !isConflicted &&
    Boolean(diff && !diff.isUntracked) &&
    Boolean(lineSelection && lineSelection.stats.total > 0)

  if (showLineActionBar && diff && lineSelection) {
    return (
      <div
        data-hunk-line-action-bar="true"
        className={cn(
          'flex h-[34px] items-center justify-between gap-2 border-[var(--border-subtle)] bg-[var(--surface)] px-3',
          borderTop && 'border-t',
          borderBottom && 'border-b',
        )}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <CapsuleBadge variant="info" mono className="shrink-0">
            {t('workspace.diff.linesSelectedBadge', {
              count: lineSelection.stats.total,
              additions: lineSelection.stats.additions,
              deletions: lineSelection.stats.deletions,
            })}
          </CapsuleBadge>
          <Button
            variant="ghost"
            size="sm"
            disabled={mutating || lineSelection.stats.allSelected}
            className="h-6 shrink-0 px-2 type-meta"
            onClick={lineSelection.onSelectAll}
          >
            {t('workspace.diff.linesSelectAllHunk')}
          </Button>
          <Tooltip content={t('workspace.diff.linesClearTooltip')} side="bottom">
            <Button
              variant="ghost"
              size="sm"
              disabled={mutating}
              className="h-6 shrink-0 px-2 type-meta text-[var(--text-tertiary)]"
              onClick={lineSelection.onClear}
            >
              {t('workspace.diff.linesClear')}
            </Button>
          </Tooltip>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {diff.staged ? (
            <Button
              variant="primary"
              size="sm"
              disabled={mutating}
              className="h-6 px-2.5 type-meta font-medium"
              onClick={lineSelection.onUnstageSelected}
            >
              {t('workspace.diff.linesUnstage')}
            </Button>
          ) : (
            <>
              <Button
                variant="destructive"
                size="sm"
                disabled={mutating}
                className="h-6 px-2 type-meta font-medium"
                onClick={lineSelection.onRequestDiscardSelected}
              >
                {t('workspace.diff.linesDiscard')}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={mutating}
                className="h-6 px-2.5 type-meta font-medium"
                onClick={lineSelection.onStageSelected}
              >
                {t('workspace.diff.linesStage')}
              </Button>
            </>
          )}
        </div>
      </div>
    )
  }

  return (
    <div
      className={cn(
        'flex h-[34px] items-center justify-between gap-3 border-[var(--border-subtle)] bg-[var(--surface)] px-3',
        borderTop && 'border-t',
        borderBottom && 'border-b',
      )}
    >
      <span className="type-meta-mono min-w-0 truncate text-[var(--text-tertiary)]">
        {hunk.header}
      </span>

      {!readOnly && !isConflicted && diff && (
        <div className="flex shrink-0 items-center gap-1.5">
          {diff.isUntracked ? (
            <>
              <Button
                variant="ghost"
                size="sm"
                disabled={mutating}
                className="h-6 px-2 type-meta hover:bg-[var(--danger-soft)] hover:text-[var(--danger)]"
                onClick={() => onRequestDiscardFile?.(file as StatusFile)}
              >
                {t('workspace.diff.discard')}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={mutating}
                className="h-6 px-2 type-meta"
                onClick={() => onStageFilePath?.(diff.path)}
              >
                {t('workspace.diff.stage')}
              </Button>
            </>
          ) : diff.staged ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={mutating || patchLocked}
              className="h-6 px-2 type-meta"
              onClick={() => onUnstageHunk?.(diff, hunk)}
            >
              {t('workspace.diff.hunkUnstage')}
            </Button>
          ) : (
            <>
              <Button
                variant="ghost"
                size="sm"
                disabled={mutating || patchLocked}
                className="h-6 px-2 type-meta hover:bg-[var(--danger-soft)] hover:text-[var(--danger)]"
                onClick={() => onRequestDiscardHunk?.(diff, hunk)}
              >
                {t('workspace.diff.hunkDiscard')}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={mutating || patchLocked}
                className="h-6 px-2 type-meta"
                onClick={() => onStageHunk?.(diff, hunk)}
              >
                {t('workspace.diff.hunkStage')}
              </Button>
            </>
          )}
        </div>
      )}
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
