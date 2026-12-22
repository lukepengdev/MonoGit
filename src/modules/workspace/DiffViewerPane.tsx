import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { Archive, ChevronLeft, Copy, FolderOpen, GitCommitHorizontal } from 'lucide-react'
import { Button, CapsuleBadge, EmptyState, Tooltip } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import type { DiffHunk, FileDiff, StatusFile } from '@/lib/tauri'
import { codeRowHeight, useTheme } from '@/lib/theme'
import { cn } from '@/lib/utils'
import {
  buildSplitRows,
  buildUnifiedRows,
  type SplitCell,
  type WordSegment,
} from './diff-helpers'
import { detectLanguage, highlightCodeLine } from './syntax'
import { isVectorImage, type ImageSourcePair } from './image-helpers'
import { ImageCompareCanvas, useImageCompareMode, type ImageNav } from './ImageCompareCanvas'
import { SegmentedControl } from './ImagePreviewParts'

export type DiffViewMode = 'unified' | 'split'

export type DiffFileDescriptor = Pick<StatusFile, 'path' | 'origPath' | 'status' | 'staged'>

export interface DiffViewerPaneProps {
  repoPath: string
  contextKey?: string
  readOnly?: boolean
  selectedFile: DiffFileDescriptor | null
  diff: FileDiff | null
  loading: boolean
  mutating: boolean
  diffMode: DiffViewMode
  isCleanWorkspace?: boolean
  cleanBranchLabel?: string
  cleanHeadShortHash?: string | null
  cleanStashCount?: number
  onDiffModeChange: (mode: DiffViewMode) => void
  onOpenHistory?: () => void
  onOpenStashes?: () => void
  onStageFile?: (path: string) => void
  onUnstageFile?: (path: string) => void
  onRequestDiscardFile?: (file: StatusFile) => void
  onStageHunk?: (diff: FileDiff, hunk: DiffHunk) => void
  onUnstageHunk?: (diff: FileDiff, hunk: DiffHunk) => void
  onRequestDiscardHunk?: (diff: FileDiff, hunk: DiffHunk) => void
  onCopyPath: (path: string) => void
  onRevealPath: (path: string) => void
  /** 选中文件为图片时的前后版本来源，存在时以图片画布替代文本 Diff */
  imageSources?: ImageSourcePair | null
  imageNav?: ImageNav | null
  onBackToGallery?: () => void
}

function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

function renderMonoSegment(template: string, token: string, value: string): ReactNode {
  const idx = template.indexOf(token)
  if (idx === -1) return template
  return (
    <>
      {template.slice(0, idx)}
      <span className="font-mono text-[var(--text-secondary)]">{value}</span>
      {template.slice(idx + token.length)}
    </>
  )
}

function renderCodeContent(
  content: string,
  kind: 'context' | 'add' | 'delete' | 'noNewline',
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

function SplitCellView({
  cell,
  language,
}: {
  cell: SplitCell | null
  language: string | null
}) {
  if (!cell) {
    return (
      <div className="flex min-w-0 flex-1 items-center bg-[var(--surface-raised)] px-2 text-[var(--text-quaternary)]">
        <span className="type-meta-mono w-10 shrink-0 select-none pr-2 text-right" />
        <span className="type-code select-none"> </span>
      </div>
    )
  }

  const rowBg =
    cell.kind === 'add'
      ? 'bg-[var(--diff-add-line)]'
      : cell.kind === 'delete'
        ? 'bg-[var(--diff-del-line)]'
        : ''
  const marker =
    cell.kind === 'add' ? '+' : cell.kind === 'delete' ? '-' : ' '
  const markerColor =
    cell.kind === 'add'
      ? 'text-[var(--success)]'
      : cell.kind === 'delete'
        ? 'text-[var(--danger)]'
        : 'text-[var(--text-quaternary)]'

  return (
    <div className={cn('flex min-w-0 flex-1 items-center', rowBg)}>
      <span className="type-meta-mono flex w-11 shrink-0 select-none items-center justify-end self-stretch border-r border-[var(--border-subtle)] bg-[var(--surface-raised)] pr-2 text-[var(--text-quaternary)]">
        {cell.lineNumber ?? ''}
      </span>
      <span
        aria-hidden="true"
        className={cn('type-code w-5 shrink-0 select-none text-center', markerColor)}
      >
        {marker}
      </span>
      <div className="type-code min-w-0 flex-1 whitespace-pre pr-3 text-[var(--text-primary)]">
        {renderCodeContent(cell.content, cell.kind, language, cell.segments)}
      </div>
    </div>
  )
}

/**
 * 右栏 Diff 审阅画布：
 * 默认统一视图（Unified），支持一键切换分栏视图（Split）与文件/Hunk 级操作，内置虚拟滚动与词级高亮。
 */
export function DiffViewerPane({
  repoPath,
  contextKey,
  readOnly = false,
  selectedFile,
  diff,
  loading,
  mutating,
  diffMode,
  isCleanWorkspace = false,
  cleanBranchLabel,
  cleanHeadShortHash,
  cleanStashCount = 0,
  onDiffModeChange,
  onOpenHistory,
  onOpenStashes,
  onStageFile,
  onUnstageFile,
  onRequestDiscardFile,
  onStageHunk,
  onUnstageHunk,
  onRequestDiscardHunk,
  onCopyPath,
  onRevealPath,
  imageSources = null,
  imageNav = null,
  onBackToGallery,
}: DiffViewerPaneProps) {
  const { t } = useI18n()
  const { codeFontSize } = useTheme()
  const lineHeight = codeRowHeight(codeFontSize)
  const scrollRef = useRef<HTMLDivElement>(null)
  const [compareMode, setCompareMode] = useImageCompareMode()
  const [svgShowSource, setSvgShowSource] = useState(false)
  const isSvg = selectedFile ? isVectorImage(selectedFile.path) : false
  const showImage = Boolean(selectedFile && imageSources && !(isSvg && svgShowSource))
  const canCompareImages = Boolean(imageSources?.before && imageSources?.after)

  const language = useMemo(
    () => (diff ? detectLanguage(diff.path) : selectedFile ? detectLanguage(selectedFile.path) : null),
    [diff, selectedFile],
  )

  const unifiedRows = useMemo(
    () => (diff && diffMode === 'unified' ? buildUnifiedRows(diff) : []),
    [diff, diffMode],
  )

  const splitRows = useMemo(
    () => (diff && diffMode === 'split' ? buildSplitRows(diff) : []),
    [diff, diffMode],
  )

  const rowCount = diffMode === 'unified' ? unifiedRows.length : splitRows.length

  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => {
      const row = diffMode === 'unified' ? unifiedRows[index] : splitRows[index]
      return row?.type === 'hunk-header' ? 34 : lineHeight
    },
    overscan: 20,
  })

  useEffect(() => {
    virtualizer.measure()
  }, [virtualizer, lineHeight])

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0
    }
  }, [contextKey, diff?.path, diff?.staged, diffMode])

  const displayPath = useMemo(() => {
    if (!selectedFile) return ''
    const orig = diff?.origPath ?? selectedFile.origPath
    if (orig && orig !== selectedFile.path) {
      return `${orig} → ${selectedFile.path}`
    }
    return selectedFile.path
  }, [selectedFile, diff?.origPath])

  const fullFilePath = selectedFile ? `${repoPath}/${selectedFile.path}` : repoPath

  const cleanDescription = useMemo<ReactNode>(() => {
    if (readOnly || !isCleanWorkspace) return null
    const segments: ReactNode[] = []
    if (cleanBranchLabel) {
      segments.push(
        <span key="branch">
          {renderMonoSegment(t('workspace.changes.cleanOnBranch', { branch: '{branch}' }), '{branch}', cleanBranchLabel)}
        </span>,
      )
    }
    if (cleanHeadShortHash) {
      segments.push(
        <span key="commit">
          {renderMonoSegment(t('workspace.changes.cleanLatestCommit', { hash: '{hash}' }), '{hash}', cleanHeadShortHash)}
        </span>,
      )
    }
    if (cleanStashCount > 0) {
      segments.push(
        <span key="stash">
          {t('workspace.changes.cleanStashHint', { count: cleanStashCount })}
        </span>,
      )
    }
    if (segments.length === 0) {
      return t('workspace.changes.cleanDesc')
    }
    return segments.reduce<ReactNode[]>((acc, item, idx) => {
      if (idx > 0) {
        acc.push(
          <span key={`sep-${idx}`} aria-hidden="true" className="mx-1.5 text-[var(--text-quaternary)]">
            ·
          </span>,
        )
      }
      acc.push(item)
      return acc
    }, [])
  }, [readOnly, isCleanWorkspace, cleanBranchLabel, cleanHeadShortHash, cleanStashCount, t])

  const renderHunkRow = (hunk: DiffHunk) => (
    <div className="flex h-[34px] items-center justify-between gap-3 border-y border-[var(--border-subtle)] bg-[var(--surface)] px-3">
      <span className="type-meta-mono min-w-0 truncate text-[var(--text-tertiary)]">
        {hunk.header}
      </span>

      {!readOnly && diff && (
        <div className="flex shrink-0 items-center gap-1.5">
          {diff.isUntracked ? (
            <>
              <Button
                variant="ghost"
                size="sm"
                disabled={mutating}
                className="h-6 px-2 type-meta hover:bg-[var(--danger-soft)] hover:text-[var(--danger)]"
                onClick={() => selectedFile && onRequestDiscardFile?.(selectedFile)}
              >
                {t('workspace.diff.discard')}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={mutating}
                className="h-6 px-2 type-meta"
                onClick={() => onStageFile?.(diff.path)}
              >
                {t('workspace.diff.stage')}
              </Button>
            </>
          ) : diff.staged ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={mutating}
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
                disabled={mutating}
                className="h-6 px-2 type-meta hover:bg-[var(--danger-soft)] hover:text-[var(--danger)]"
                onClick={() => onRequestDiscardHunk?.(diff, hunk)}
              >
                {t('workspace.diff.hunkDiscard')}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={mutating}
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

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--bg)] p-4 sm:p-5">
      {/* 文件头工具栏 */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 px-1">
        {selectedFile ? (
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {onBackToGallery && (
              <>
                <Tooltip content={t('workspace.gallery.backTooltip')} side="bottom">
                  <button
                    type="button"
                    onClick={onBackToGallery}
                    className="type-meta focus-ring inline-flex h-7 shrink-0 items-center gap-0.5 rounded-[var(--radius-sm)] pl-1 pr-2 text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" strokeWidth={1.65} />
                    {t('workspace.gallery.back')}
                  </button>
                </Tooltip>
                <span aria-hidden="true" className="h-4 w-px shrink-0 bg-[var(--border)]" />
              </>
            )}
            <span className="type-code min-w-0 truncate text-[var(--text-primary)]">
              {displayPath}
            </span>

            {!readOnly && selectedFile.staged && (
              <CapsuleBadge variant="success">{t('workspace.diff.stagedBadge')}</CapsuleBadge>
            )}
            {!readOnly && selectedFile.status === '?' && (
              <CapsuleBadge variant="subtle">{t('workspace.diff.untrackedBadge')}</CapsuleBadge>
            )}

            {diff && !diff.isBinary && !diff.tooLarge && !showImage && (
              <span className="type-meta-mono flex shrink-0 items-center gap-1.5 tabular-nums">
                <span className="text-[var(--success)]">+{diff.additions}</span>
                <span className="text-[var(--danger)]">-{diff.deletions}</span>
              </span>
            )}
          </div>
        ) : (
          <span className="type-meta-mono truncate text-[var(--text-tertiary)]">
            {repoPath}
          </span>
        )}

        <div className="flex shrink-0 items-center gap-2">
          {!readOnly && selectedFile && (
            <div className="flex items-center gap-1.5">
              {selectedFile.staged ? (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={mutating}
                  onClick={() => onUnstageFile?.(selectedFile.path)}
                >
                  {t('workspace.diff.unstage')}
                </Button>
              ) : (
                <>
                  <Button
                    variant="destructive"
                    size="sm"
                    disabled={mutating}
                    className="border-[var(--border)]"
                    onClick={() => onRequestDiscardFile?.(selectedFile)}
                  >
                    {t('workspace.diff.discard')}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={mutating}
                    onClick={() => onStageFile?.(selectedFile.path)}
                  >
                    {t('workspace.diff.stage')}
                  </Button>
                </>
              )}
            </div>
          )}

          {/* 图片：SVG 预览 / 源码切换与并排 / 滑动 / 叠加对比模式 */}
          {selectedFile && imageSources && isSvg && (
            <SegmentedControl
              ariaLabel={t('workspace.image.svgAria')}
              value={svgShowSource ? 'source' : 'preview'}
              onChange={(next) => setSvgShowSource(next === 'source')}
              options={[
                { value: 'preview', label: t('workspace.image.preview') },
                { value: 'source', label: t('workspace.image.source') },
              ]}
            />
          )}
          {showImage && canCompareImages && (
            <SegmentedControl
              ariaLabel={t('workspace.image.compareAria')}
              value={compareMode}
              onChange={setCompareMode}
              options={[
                { value: 'side', label: t('workspace.image.modeSide') },
                { value: 'swipe', label: t('workspace.image.modeSwipe') },
                { value: 'onion', label: t('workspace.image.modeOnion') },
              ]}
            />
          )}

          {/* Unified / Split 胶囊分段开关（仅选中文本文件时展示） */}
          {selectedFile && !showImage && (
            <div
              role="group"
              aria-label={t('workspace.diff.viewModeAria')}
              className="inline-flex h-8 items-center gap-0.5 rounded-[var(--radius-pill)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-0.5"
            >
              {(['unified', 'split'] as const).map((modeOption) => {
                const active = diffMode === modeOption
                return (
                  <button
                    key={modeOption}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onDiffModeChange(modeOption)}
                    className={cn(
                      'type-meta focus-ring inline-flex h-6 items-center justify-center rounded-[var(--radius-pill)] px-2.5 cursor-pointer',
                      'transition-[color,background-color,border-color] duration-150',
                      active
                        ? 'border border-[var(--border-hover)] bg-[var(--surface)] font-medium text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                        : 'border border-transparent text-[var(--text-tertiary)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    {modeOption === 'unified'
                      ? t('workspace.diff.unified')
                      : t('workspace.diff.split')}
                  </button>
                )
              })}
            </div>
          )}

          <Tooltip content={t('topbar.copyPath')} side="bottom">
            <Button
              variant="secondary"
              size="icon-sm"
              aria-label={t('topbar.copyPath')}
              onClick={() => onCopyPath(fullFilePath)}
            >
              <Copy className="h-3.5 w-3.5" strokeWidth={1.65} />
            </Button>
          </Tooltip>
          <Tooltip content={t('topbar.revealInFinder')} side="bottom">
            <Button
              variant="secondary"
              size="icon-sm"
              aria-label={t('topbar.revealInFinder')}
              onClick={() => onRevealPath(fullFilePath)}
            >
              <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.65} />
            </Button>
          </Tooltip>
        </div>
      </div>

      {/* Diff 审阅主容器（16px 圆角 + surface-raised + 1px border） */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface-raised)]">
        {!selectedFile ? (
          <div className="flex flex-1 items-center justify-center p-6">
            {!readOnly && isCleanWorkspace ? (
              <EmptyState
                variant="embedded"
                eyebrow="CLEAN"
                title={t('workspace.changes.cleanTitle')}
                description={cleanDescription}
                action={
                  (onOpenHistory || (cleanStashCount > 0 && onOpenStashes)) && (
                    <>
                      {onOpenHistory && (
                        <Button
                          variant="secondary"
                          size="sm"
                          leftIcon={
                            <GitCommitHorizontal className="h-3.5 w-3.5" strokeWidth={1.65} />
                          }
                          onClick={onOpenHistory}
                        >
                          {t('workspace.changes.viewHistoryAction')}
                        </Button>
                      )}
                      {cleanStashCount > 0 && onOpenStashes && (
                        <Button
                          variant="secondary"
                          size="sm"
                          leftIcon={<Archive className="h-3.5 w-3.5" strokeWidth={1.65} />}
                          onClick={onOpenStashes}
                        >
                          {t('workspace.changes.openStashesAction', { count: cleanStashCount })}
                        </Button>
                      )}
                    </>
                  )
                }
                className="max-w-[460px]"
              />
            ) : (
              <EmptyState
                variant="embedded"
                eyebrow="DIFF INSPECTOR"
                title={t('workspace.diff.selectTitle')}
                description={t('workspace.diff.selectDesc')}
                className="max-w-[440px]"
              />
            )}
          </div>
        ) : showImage && imageSources ? (
          <ImageCompareCanvas
            repoPath={repoPath}
            filePath={selectedFile.path}
            sources={imageSources}
            mode={compareMode}
            nav={imageNav}
            onExit={onBackToGallery}
          />
        ) : loading && (!diff || diff.path !== selectedFile.path || diff.staged !== selectedFile.staged) ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <span className="type-compact text-[var(--text-tertiary)]">
              {t('workspace.diff.loading')}
            </span>
          </div>
        ) : diff?.isBinary ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <EmptyState
              variant="embedded"
              eyebrow="BINARY"
              title={t('workspace.diff.binaryTitle')}
              description={t('workspace.diff.binaryDesc')}
              className="max-w-[440px]"
            />
          </div>
        ) : diff?.tooLarge ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <EmptyState
              variant="embedded"
              eyebrow="LARGE DIFF"
              title={t('workspace.diff.tooLargeTitle', { size: formatByteSize(diff.byteSize) })}
              description={t('workspace.diff.tooLargeDesc')}
              className="max-w-[460px]"
            />
          </div>
        ) : rowCount === 0 ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <EmptyState
              variant="embedded"
              eyebrow="NO DIFF"
              title={t('workspace.diff.emptyTitle')}
              description={t('workspace.diff.emptyDesc')}
              className="max-w-[440px]"
            />
          </div>
        ) : (
          <div ref={scrollRef} className="min-h-0 flex-1 overflow-auto overscroll-contain">
            <div
              className="relative min-w-full w-max"
              style={{ height: `${virtualizer.getTotalSize()}px` }}
            >
              {virtualizer.getVirtualItems().map((vItem) => {
                if (diffMode === 'unified') {
                  const row = unifiedRows[vItem.index]
                  if (!row) return null

                  if (row.type === 'hunk-header') {
                    return (
                      <div
                        key={row.key}
                        style={{
                          position: 'absolute',
                          top: 0,
                          left: 0,
                          minWidth: '100%',
                          height: `${vItem.size}px`,
                          transform: `translateY(${vItem.start}px)`,
                        }}
                      >
                        {renderHunkRow(row.hunk)}
                      </div>
                    )
                  }

                  const rowBg =
                    row.kind === 'add'
                      ? 'bg-[var(--diff-add-line)]'
                      : row.kind === 'delete'
                        ? 'bg-[var(--diff-del-line)]'
                        : ''
                  const marker =
                    row.kind === 'add' ? '+' : row.kind === 'delete' ? '-' : ' '
                  const markerColor =
                    row.kind === 'add'
                      ? 'text-[var(--success)]'
                      : row.kind === 'delete'
                        ? 'text-[var(--danger)]'
                        : 'text-[var(--text-quaternary)]'

                  return (
                    <div
                      key={row.key}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        minWidth: '100%',
                        height: `${vItem.size}px`,
                        transform: `translateY(${vItem.start}px)`,
                      }}
                      className={cn('flex items-stretch', rowBg)}
                    >
                      <span className="type-meta-mono flex w-12 shrink-0 select-none items-center justify-end bg-[var(--surface-raised)] pr-2 text-[var(--text-quaternary)]">
                        {row.oldLine ?? ''}
                      </span>
                      <span className="type-meta-mono flex w-12 shrink-0 select-none items-center justify-end border-r border-[var(--border-subtle)] bg-[var(--surface-raised)] pr-2 text-[var(--text-quaternary)]">
                        {row.newLine ?? ''}
                      </span>
                      <span
                        aria-hidden="true"
                        className={cn('type-code flex w-6 shrink-0 select-none items-center justify-center', markerColor)}
                      >
                        {marker}
                      </span>
                      <div className="type-code flex min-w-0 flex-1 items-center whitespace-pre pr-4 text-[var(--text-primary)]">
                        {renderCodeContent(row.content, row.kind, language, row.segments)}
                      </div>
                    </div>
                  )
                }

                const row = splitRows[vItem.index]
                if (!row) return null

                if (row.type === 'hunk-header') {
                  return (
                    <div
                      key={row.key}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        minWidth: '100%',
                        height: `${vItem.size}px`,
                        transform: `translateY(${vItem.start}px)`,
                      }}
                    >
                      {renderHunkRow(row.hunk)}
                    </div>
                  )
                }

                return (
                  <div
                    key={row.key}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      minWidth: '100%',
                      height: `${vItem.size}px`,
                      transform: `translateY(${vItem.start}px)`,
                    }}
                    className="flex items-stretch divide-x divide-[var(--border-subtle)]"
                  >
                    <SplitCellView cell={row.left} language={language} />
                    <SplitCellView cell={row.right} language={language} />
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </div>
    </section>
  )
}
