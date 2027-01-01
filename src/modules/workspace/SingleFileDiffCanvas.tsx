import { useEffect, useMemo, useRef, type MutableRefObject, type ReactNode } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import type { DiffHunk, FileDiff } from '@/lib/tauri'
import { codeRowHeight, useTheme } from '@/lib/theme'
import { cn } from '@/lib/utils'
import type { DiffContextSourceSpec } from './diff-context-expand'
import { DiffFindBar } from './DiffFindBar'
import { buildSplitRows, buildUnifiedRows, type SplitCell, type SplitRow, type UnifiedRow } from './diff-helpers'
import {
  ContextExpandRow,
  HunkHeaderText,
  SplitLineRow,
  UnifiedLineRow,
  useSyncedCodeScroll,
  type DiffLineSelectionControl,
} from './diff-rows'
import type { DiffViewMode } from './DiffViewerPane'
import { useDiffContextExpand, useDiffFindController } from './useDiffEnhancements'

export interface SingleFileDiffCanvasProps {
  repoPath: string
  diff: FileDiff | null
  diffMode: DiffViewMode
  wordWrap: boolean
  language: string | null
  /** useDiffContextExpand 的重置键（工作区 Diff 须通过 workingContextKey(...) 包装） */
  contextResetKey: string
  /** 上下文按需展开缓存键与数据源 */
  contextFileKey: string
  contextSource: DiffContextSourceSpec | null
  /** 变更时将纵向滚动条重置回顶部（组件内部自动一并响应 diffMode） */
  scrollResetKey: string
  /** useSyncedCodeScroll 重置键与横向同步组键 */
  syncScrollResetKey: string
  codeScrollKey: string
  /** 是否允许响应查找快捷键（应仅在当前单文件文本 Diff 可见且有效时为 true） */
  shortcutsEnabled: boolean
  /** 覆盖默认页内查找控制器重置键（默认使用 contextResetKey） */
  findResetKey?: string
  /** 外部顶栏点击查找按钮触发（每次递增 seq） */
  findRequest?: { seq: number } | null
  /** 同步查找条展开状态（仅在可查找且开启时为 true） */
  onFindOpenChange?: (open: boolean) => void
  /** 供外层 Esc 优先级链关闭当前开启的查找条 */
  closeFindRef?: MutableRefObject<(() => boolean) | null>
  /** Hunk 标题行预估高度（只读视图 32，工作区可交互 Hunk 34） */
  hunkHeaderHeight?: number
  /** 自定义 Hunk 标题行渲染；不传则使用只读 HunkHeaderText */
  renderHunkHeader?: (hunk: DiffHunk, rowIndex: number) => ReactNode
  /** 工作区行级选择状态查询器 */
  getUnifiedLineSelection?: (
    row: Extract<UnifiedRow, { type: 'line' }>,
  ) => DiffLineSelectionControl | undefined
  getSplitLineSelection?: (
    cell: SplitCell | null,
    side: 'left' | 'right',
    row: Extract<SplitRow, { type: 'split-line' }>,
  ) => DiffLineSelectionControl | undefined
  /** Compare Unified 模式：代码单元内部横向滚动 + 外层 overflow-x-hidden */
  unifiedScrollInsideCell?: boolean
  /** 位于 Diff 主容器顶部的提示条（如 IgnoreWhitespaceLockBanner） */
  topBanner?: ReactNode
  /** 位于滚动区内部顶部的提示条（如冲突回退横幅） */
  subBanner?: ReactNode
  /** 覆盖虚拟 Diff 画布的非文本/空态/加载/冲突裁决器内容 */
  overrideContent?: ReactNode
  /** 当文本 Diff 有效但无可渲染行（rowCount === 0）时的空态 */
  emptyDiffContent?: ReactNode
}

/**
 * 单文件虚拟化 Diff 审阅画布核心：
 * 统一托管 `useDiffContextExpand`、`buildUnifiedRows`/`buildSplitRows`（直传 FileDiff 引用命中 WeakMap 缓存）、
 * `@tanstack/react-virtual`（含 wordWrap `measureElement`）、`useDiffFindController` 与横向代码同步滚动。
 */
export function SingleFileDiffCanvas({
  repoPath,
  diff,
  diffMode,
  wordWrap,
  language,
  contextResetKey,
  contextFileKey,
  contextSource,
  scrollResetKey,
  syncScrollResetKey,
  codeScrollKey,
  shortcutsEnabled,
  findResetKey,
  findRequest = null,
  onFindOpenChange,
  closeFindRef,
  hunkHeaderHeight = 32,
  renderHunkHeader,
  getUnifiedLineSelection,
  getSplitLineSelection,
  unifiedScrollInsideCell = false,
  topBanner,
  subBanner,
  overrideContent,
  emptyDiffContent,
}: SingleFileDiffCanvasProps) {
  const { codeFontSize, fontPreference } = useTheme()
  const lineHeight = codeRowHeight(codeFontSize)
  const scrollRef = useRef<HTMLDivElement>(null)

  const { getInitialScrollLeft, handleCodeScroll, handleCodeWheel } = useSyncedCodeScroll(
    scrollRef,
    syncScrollResetKey,
  )

  const { entries: expandedEntries, expandGap } = useDiffContextExpand(
    contextResetKey,
    repoPath,
  )
  const expandedContext = contextFileKey ? (expandedEntries.get(contextFileKey) ?? null) : null

  const activeTextDiff = !overrideContent && diff && !diff.isBinary && !diff.tooLarge ? diff : null

  const unifiedRows = useMemo(
    () =>
      activeTextDiff && diffMode === 'unified'
        ? buildUnifiedRows(activeTextDiff, {
            supportsContextExpand: Boolean(contextSource),
            expandedContext,
          })
        : [],
    [activeTextDiff, contextSource, diffMode, expandedContext],
  )

  const splitRows = useMemo(
    () =>
      activeTextDiff && diffMode === 'split'
        ? buildSplitRows(activeTextDiff, {
            supportsContextExpand: Boolean(contextSource),
            expandedContext,
          })
        : [],
    [activeTextDiff, contextSource, diffMode, expandedContext],
  )

  const rowCount = diffMode === 'unified' ? unifiedRows.length : splitRows.length

  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => {
      const row = diffMode === 'unified' ? unifiedRows[index] : splitRows[index]
      if (!row) return lineHeight
      if (row.type === 'hunk-header') return hunkHeaderHeight
      if (row.type === 'context-expand') return 28
      return lineHeight
    },
    overscan: 20,
  })

  useEffect(() => {
    virtualizer.measure()
  }, [virtualizer, lineHeight, fontPreference, wordWrap, diffMode, scrollResetKey, rowCount])

  const canSearchDiff = Boolean(activeTextDiff && rowCount > 0)
  const find = useDiffFindController({
    diffMode,
    unifiedRows,
    splitRows,
    resetKey: findResetKey ?? contextResetKey,
    enabled: shortcutsEnabled && canSearchDiff,
    scrollToRow: (rowIndex) => {
      virtualizer.scrollToIndex(rowIndex, { align: 'center' })
    },
  })

  const handledFindSeqRef = useRef(findRequest?.seq ?? 0)
  useEffect(() => {
    if (!findRequest || findRequest.seq === handledFindSeqRef.current) return
    handledFindSeqRef.current = findRequest.seq
    if (canSearchDiff) {
      find.openFind()
    }
  }, [canSearchDiff, find, findRequest])

  useEffect(() => {
    onFindOpenChange?.(find.open && canSearchDiff)
  }, [canSearchDiff, find.open, onFindOpenChange])

  useEffect(() => {
    return () => {
      onFindOpenChange?.(false)
    }
  }, [onFindOpenChange])

  useEffect(() => {
    if (!closeFindRef) return
    closeFindRef.current = () => {
      if (!find.open || !canSearchDiff) return false
      find.closeFind()
      return true
    }
    return () => {
      closeFindRef.current = null
    }
  }, [canSearchDiff, closeFindRef, find])

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0
    }
  }, [scrollResetKey, diffMode])

  return (
    <>
      {topBanner}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {find.open && canSearchDiff && (
          <div className="absolute right-3 top-3 z-20">
            <DiffFindBar
              query={find.query}
              caseSensitive={find.caseSensitive}
              activeIndex={find.activeIndex}
              totalMatches={find.totalMatches}
              focusToken={find.focusToken}
              onQueryChange={find.setQuery}
              onCaseSensitiveChange={find.setCaseSensitive}
              onNext={find.goNext}
              onPrev={find.goPrev}
              onClose={find.closeFind}
            />
          </div>
        )}
        {subBanner}
        {overrideContent ? (
          overrideContent
        ) : !activeTextDiff || rowCount === 0 ? (
          emptyDiffContent
        ) : (
          <div
            ref={scrollRef}
            className={cn(
              'min-h-0 flex-1 overscroll-contain',
              unifiedScrollInsideCell || wordWrap
                ? 'overflow-x-hidden overflow-y-auto'
                : 'overflow-auto',
            )}
          >
            <div
              className={cn(
                'relative',
                unifiedScrollInsideCell || wordWrap
                  ? 'w-full'
                  : diffMode === 'split'
                    ? 'w-full min-w-[640px]'
                    : 'min-w-full w-max',
              )}
              style={{ height: `${virtualizer.getTotalSize()}px` }}
            >
              {virtualizer.getVirtualItems().map((vItem) => {
                if (diffMode === 'unified') {
                  const row = unifiedRows[vItem.index]
                  if (!row) return null

                  if (row.type === 'context-expand') {
                    return (
                      <div
                        key={row.key}
                        style={{
                          position: 'absolute',
                          top: 0,
                          left: 0,
                          width: unifiedScrollInsideCell ? '100%' : undefined,
                          minWidth: unifiedScrollInsideCell ? undefined : '100%',
                          height: `${vItem.size}px`,
                          transform: `translateY(${vItem.start}px)`,
                        }}
                      >
                        <ContextExpandRow
                          gap={row.gap}
                          onExpand={(gap, direction) =>
                            void expandGap({
                              fileKey: contextFileKey,
                              source: contextSource,
                              gap,
                              direction,
                            })
                          }
                        />
                      </div>
                    )
                  }

                  if (row.type === 'hunk-header') {
                    return (
                      <div
                        key={row.key}
                        style={{
                          position: 'absolute',
                          top: 0,
                          left: 0,
                          width: unifiedScrollInsideCell ? '100%' : undefined,
                          minWidth: unifiedScrollInsideCell ? undefined : '100%',
                          height: `${vItem.size}px`,
                          transform: `translateY(${vItem.start}px)`,
                        }}
                      >
                        {renderHunkHeader ? (
                          renderHunkHeader(row.hunk, vItem.index)
                        ) : (
                          <HunkHeaderText
                            header={row.hunk.header}
                            borderTop={vItem.index > 0}
                          />
                        )}
                      </div>
                    )
                  }

                  return (
                    <div
                      key={row.key}
                      ref={wordWrap ? virtualizer.measureElement : undefined}
                      data-index={wordWrap ? vItem.index : undefined}
                      onWheel={
                        unifiedScrollInsideCell && !wordWrap
                          ? (event) => handleCodeWheel(codeScrollKey, false, event)
                          : undefined
                      }
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: unifiedScrollInsideCell || wordWrap ? '100%' : undefined,
                        minWidth: unifiedScrollInsideCell ? undefined : '100%',
                        height: wordWrap ? undefined : `${vItem.size}px`,
                        minHeight: wordWrap ? `${lineHeight}px` : undefined,
                        transform: `translateY(${vItem.start}px)`,
                      }}
                    >
                      <UnifiedLineRow
                        row={row}
                        language={language}
                        wordWrap={wordWrap}
                        findHighlight={find.getUnifiedHighlight(vItem.index)}
                        lineSelection={getUnifiedLineSelection?.(row)}
                        scrollInsideCell={unifiedScrollInsideCell ? !wordWrap : undefined}
                        codeScrollKey={unifiedScrollInsideCell ? codeScrollKey : undefined}
                        initialScrollLeft={
                          unifiedScrollInsideCell ? getInitialScrollLeft(codeScrollKey) : undefined
                        }
                        onCodeScroll={unifiedScrollInsideCell ? handleCodeScroll : undefined}
                      />
                    </div>
                  )
                }

                const row = splitRows[vItem.index]
                if (!row) return null

                if (row.type === 'context-expand') {
                  return (
                    <div
                      key={row.key}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        height: `${vItem.size}px`,
                        transform: `translateY(${vItem.start}px)`,
                      }}
                    >
                      <ContextExpandRow
                        gap={row.gap}
                        onExpand={(gap, direction) =>
                          void expandGap({
                            fileKey: contextFileKey,
                            source: contextSource,
                            gap,
                            direction,
                          })
                        }
                      />
                    </div>
                  )
                }

                if (row.type === 'hunk-header') {
                  return (
                    <div
                      key={row.key}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        height: `${vItem.size}px`,
                        transform: `translateY(${vItem.start}px)`,
                      }}
                    >
                      {renderHunkHeader ? (
                        renderHunkHeader(row.hunk, vItem.index)
                      ) : (
                        <HunkHeaderText
                          header={row.hunk.header}
                          borderTop={vItem.index > 0}
                        />
                      )}
                    </div>
                  )
                }

                return (
                  <div
                    key={row.key}
                    ref={wordWrap ? virtualizer.measureElement : undefined}
                    data-index={wordWrap ? vItem.index : undefined}
                    onWheel={
                      wordWrap ? undefined : (event) => handleCodeWheel(codeScrollKey, true, event)
                    }
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      height: wordWrap ? undefined : `${vItem.size}px`,
                      minHeight: wordWrap ? `${lineHeight}px` : undefined,
                      transform: `translateY(${vItem.start}px)`,
                    }}
                  >
                    <SplitLineRow
                      row={row}
                      language={language}
                      wordWrap={wordWrap}
                      leftFindHighlight={find.getSplitHighlight(vItem.index, 'left')}
                      rightFindHighlight={find.getSplitHighlight(vItem.index, 'right')}
                      leftSelection={getSplitLineSelection?.(row.left, 'left', row)}
                      rightSelection={getSplitLineSelection?.(row.right, 'right', row)}
                      scrollInsideCell={!wordWrap}
                      codeScrollKey={codeScrollKey}
                      initialScrollLeft={getInitialScrollLeft(`${codeScrollKey}:L`)}
                      initialScrollLeftRight={getInitialScrollLeft(`${codeScrollKey}:R`)}
                      onCodeScroll={handleCodeScroll}
                    />
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </div>
    </>
  )
}
