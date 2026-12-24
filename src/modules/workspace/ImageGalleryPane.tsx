import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ChevronDown, ChevronRight, ImageOff, Minus, Plus, RotateCcw } from 'lucide-react'
import { CapsuleBadge, EmptyState, Tooltip } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import type { StatusFile } from '@/lib/tauri'
import { useTheme, type UiFontSize } from '@/lib/theme'
import { cn } from '@/lib/utils'
import { formatFileDir } from './diff-helpers'
import {
  formatDimensionChange,
  formatImageBytes,
  formatSizeDelta,
  imageChangeBucket,
  isVectorImage,
  resolveWorkingImageSources,
  type ImageChangeBucket,
} from './image-helpers'
import {
  canvasBackgroundClass,
  useCanvasBackground,
  useImageThumbnail,
  type CanvasBackground,
  type ImageLoadState,
  type LoadedThumbnail,
} from './image-preview'
import { CanvasBackgroundSwitch, SegmentedControl } from './ImagePreviewParts'

type GalleryFilter = 'all' | ImageChangeBucket
type GalleryGroup = 'staged' | 'unstaged'

type GalleryRow =
  | { type: 'header'; key: string; group: GalleryGroup; files: StatusFile[] }
  | { type: 'cards'; key: string; files: StatusFile[] }

const MIN_CARD_WIDTH = 176
const GRID_GAP = 12
const HEADER_ROW_HEIGHT = 36
const MAX_THUMB_UPSCALE = 4
const UI_FONT_SCALE: Record<UiFontSize, number> = { small: 0.93, default: 1, large: 1.07 }

const STATUS_BADGE_CLASSES: Record<string, string> = {
  M: 'text-[var(--warning)]',
  A: 'text-[var(--success)]',
  D: 'text-[var(--danger)]',
  R: 'text-[var(--info)]',
  C: 'text-[var(--info)]',
  '?': 'text-[var(--text-tertiary)]',
}

const fileKey = (file: StatusFile) => `${file.staged ? 'staged' : 'unstaged'}:${file.path}`

export interface ImageGalleryPaneProps {
  repoPath: string
  files: readonly StatusFile[]
  activeFile: StatusFile | null
  mutating: boolean
  onOpenFile: (file: StatusFile) => void
  onStagePaths: (paths: string[]) => void
  onUnstagePaths: (paths: string[]) => void
  onRequestDiscardFile: (file: StatusFile) => void
}

/**
 * 右栏图片画廊：集中预览工作区全部图片变更，按「已暂存 / 更改」分组，
 * 行级虚拟滚动 + ≤320px 缩略图，避免大量原图同时解码。
 */
export function ImageGalleryPane({
  repoPath,
  files,
  activeFile,
  mutating,
  onOpenFile,
  onStagePaths,
  onUnstagePaths,
  onRequestDiscardFile,
}: ImageGalleryPaneProps) {
  const { t } = useI18n()
  const { uiFontSize } = useTheme()
  const [filter, setFilter] = useState<GalleryFilter>('all')
  const [collapsed, setCollapsed] = useState<Record<GalleryGroup, boolean>>({
    staged: false,
    unstaged: false,
  })
  const [background, setBackground] = useCanvasBackground()
  const [width, setWidth] = useState(0)
  const scrollRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const counts = useMemo(() => {
    const result: Record<GalleryFilter, number> = { all: files.length, added: 0, modified: 0, deleted: 0 }
    for (const file of files) result[imageChangeBucket(file.status)] += 1
    return result
  }, [files])

  const columns = Math.max(1, Math.floor((width + GRID_GAP) / (MIN_CARD_WIDTH + GRID_GAP)))
  const cardWidth = width > 0 ? (width - GRID_GAP * (columns - 1)) / columns : MIN_CARD_WIDTH
  const uiScale = UI_FONT_SCALE[uiFontSize]
  const thumbHeight = Math.max(80, Math.round((cardWidth - 14) * 0.75))
  const chromeHeight = 26 + Math.ceil(38 * uiScale)
  const cardRowHeight = Math.round(thumbHeight + chromeHeight + GRID_GAP)

  const rows = useMemo<GalleryRow[]>(() => {
    const visible = files.filter((file) => filter === 'all' || imageChangeBucket(file.status) === filter)
    const result: GalleryRow[] = []
    for (const group of ['staged', 'unstaged'] as const) {
      const groupFiles = visible.filter((file) => file.staged === (group === 'staged'))
      if (groupFiles.length === 0) continue
      result.push({ type: 'header', key: `header-${group}`, group, files: groupFiles })
      if (collapsed[group]) continue
      for (let i = 0; i < groupFiles.length; i += columns) {
        result.push({ type: 'cards', key: `${group}-${i}`, files: groupFiles.slice(i, i + columns) })
      }
    }
    return result
  }, [collapsed, columns, files, filter])

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => (rows[index]?.type === 'header' ? HEADER_ROW_HEIGHT : cardRowHeight),
    overscan: 3,
  })

  useLayoutEffect(() => {
    virtualizer.measure()
  }, [cardRowHeight, columns, virtualizer])

  const activeKey = activeFile ? fileKey(activeFile) : null

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--bg)]">
      <div className="flex h-[44px] shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4">
        <div className="flex min-w-0 items-center gap-2">
          <span className="type-compact-medium truncate text-[var(--text-primary)]">
            {t('workspace.gallery.title')}
          </span>
          <CapsuleBadge variant="subtle" mono>
            {files.length}
          </CapsuleBadge>
        </div>
        <div className="flex min-w-0 max-w-full items-center gap-2">
          <div className="max-w-full overflow-x-auto scrollbar-hidden">
            <SegmentedControl
              size="sm"
              ariaLabel={t('workspace.gallery.filterAria')}
              value={filter}
              onChange={setFilter}
              options={[
                { value: 'all', label: t('workspace.gallery.filterAll'), count: counts.all },
                { value: 'added', label: t('workspace.gallery.filterAdded'), count: counts.added },
                { value: 'modified', label: t('workspace.gallery.filterModified'), count: counts.modified },
                { value: 'deleted', label: t('workspace.gallery.filterDeleted'), count: counts.deleted },
              ]}
            />
          </div>
          <CanvasBackgroundSwitch size="sm" value={background} onChange={setBackground} />
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col p-4">
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface-raised)]">
        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3 sm:p-4">
          {rows.length === 0 ? (
            <div className="flex h-full items-center justify-center">
              <EmptyState
                variant="embedded"
                eyebrow="NO MATCH"
                title={t('workspace.gallery.noMatchTitle')}
                className="max-w-[420px]"
              />
            </div>
          ) : (
            <div className="relative w-full" style={{ height: `${virtualizer.getTotalSize()}px` }}>
              {virtualizer.getVirtualItems().map((vItem) => {
                const row = rows[vItem.index]
                if (!row) return null
                return (
                  <div
                    key={row.key}
                    className="absolute left-0 top-0 w-full"
                    style={{
                      height: `${vItem.size}px`,
                      transform: `translateY(${vItem.start}px)`,
                    }}
                  >
                    {row.type === 'header' ? (
                      <div className="flex h-9 items-center justify-between gap-1">
                        <button
                          type="button"
                          aria-expanded={!collapsed[row.group]}
                          onClick={() =>
                            setCollapsed((prev) => ({ ...prev, [row.group]: !prev[row.group] }))
                          }
                          className="focus-ring inline-flex min-w-0 items-center gap-1 rounded-[var(--radius-xs)] px-1 py-0.5 text-left text-[var(--text-secondary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                        >
                          {collapsed[row.group] ? (
                            <ChevronRight className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
                          ) : (
                            <ChevronDown className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
                          )}
                          <span className="type-compact-medium truncate">
                            {row.group === 'staged'
                              ? t('workspace.changes.stagedGroup')
                              : t('workspace.changes.unstagedGroup')}
                          </span>
                          <span className="type-meta-mono text-[var(--text-tertiary)]">{row.files.length}</span>
                        </button>
                        <button
                          type="button"
                          disabled={mutating}
                          onClick={() => {
                            const paths = row.files.map((file) => file.path)
                            if (row.group === 'staged') onUnstagePaths(paths)
                            else onStagePaths(paths)
                          }}
                          className="type-meta focus-ring shrink-0 rounded-[var(--radius-xs)] px-1.5 py-0.5 text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer"
                        >
                          {row.group === 'staged'
                            ? t('workspace.changes.unstageAll')
                            : t('workspace.changes.stageAll')}
                        </button>
                      </div>
                    ) : (
                      <div
                        className="grid"
                        style={{
                          gap: `${GRID_GAP}px`,
                          paddingBottom: `${GRID_GAP}px`,
                          gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
                        }}
                      >
                        {row.files.map((file) => (
                          <GalleryCard
                            key={fileKey(file)}
                            repoPath={repoPath}
                            file={file}
                            background={background}
                            active={activeKey === fileKey(file)}
                            mutating={mutating}
                            onOpen={() => onOpenFile(file)}
                            onStage={() => onStagePaths([file.path])}
                            onUnstage={() => onUnstagePaths([file.path])}
                            onDiscard={() => onRequestDiscardFile(file)}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>
      </div>
    </section>
  )
}

function ThumbImage({
  state,
  vector,
  className,
}: {
  state: ImageLoadState<LoadedThumbnail>
  vector: boolean
  className?: string
}) {
  if (state.status === 'error') {
    return <ImageOff aria-hidden="true" className="h-4 w-4 text-[var(--text-quaternary)]" strokeWidth={1.65} />
  }
  if (state.status !== 'ready') return null
  const { url, width, height } = state.value
  const small = Math.max(width, height) <= 64
  return (
    <img
      src={url}
      alt=""
      draggable={false}
      style={{
        maxWidth: width > 0 ? `${width * MAX_THUMB_UPSCALE}px` : undefined,
        maxHeight: height > 0 ? `${height * MAX_THUMB_UPSCALE}px` : undefined,
        imageRendering: !vector && small ? 'pixelated' : undefined,
      }}
      className={cn('h-full w-full select-none object-contain', className)}
    />
  )
}

function GalleryCard({
  repoPath,
  file,
  background,
  active,
  mutating,
  onOpen,
  onStage,
  onUnstage,
  onDiscard,
}: {
  repoPath: string
  file: StatusFile
  background: CanvasBackground
  active: boolean
  mutating: boolean
  onOpen: () => void
  onStage: () => void
  onUnstage: () => void
  onDiscard: () => void
}) {
  const { t } = useI18n()
  const sources = useMemo(() => resolveWorkingImageSources(file), [file])
  const before = useImageThumbnail(repoPath, sources?.before ?? null)
  const after = useImageThumbnail(repoPath, sources?.after ?? null)
  const { fileName } = formatFileDir(file.path)
  const vector = isVectorImage(file.path)
  const deleted = !sources?.after
  const hasBoth = Boolean(sources?.before && sources?.after)

  const sizeOf = (state: ImageLoadState<LoadedThumbnail>) =>
    state.status === 'ready' && state.value.width > 0
      ? { width: state.value.width, height: state.value.height }
      : null

  let meta = ''
  if (hasBoth && before.status === 'ready' && after.status === 'ready') {
    meta = [formatDimensionChange(sizeOf(before), sizeOf(after)), formatSizeDelta(before.value.bytes, after.value.bytes)]
      .filter(Boolean)
      .join(' · ')
  } else if (!hasBoth) {
    const single = deleted ? before : after
    if (single.status === 'ready') {
      meta = [formatDimensionChange(null, sizeOf(single)), formatImageBytes(single.value.bytes)]
        .filter(Boolean)
        .join(' · ')
    }
  }

  const bgClass = canvasBackgroundClass(background)

  return (
    <div className="group relative min-w-0">
      <button
        type="button"
        onClick={onOpen}
        aria-current={active ? 'true' : undefined}
        aria-label={file.path}
        title={file.path}
        className={cn(
          'focus-ring flex w-full flex-col rounded-[var(--radius-control)] border bg-[var(--surface)] p-1.5 text-left cursor-pointer',
          'transition-[border-color,box-shadow] duration-150',
          active
            ? 'border-[var(--text-tertiary)]'
            : 'border-[var(--border)] hover:border-[var(--border-hover)] hover:shadow-[var(--shadow-subtle)]',
        )}
      >
        <div
          className={cn(
            'relative flex aspect-[4/3] w-full items-center justify-center overflow-hidden rounded-[var(--radius-sm)]',
            bgClass,
          )}
        >
          {hasBoth ? (
            <>
              <div className="grid h-full w-full grid-cols-2">
                <div className="flex min-w-0 items-center justify-center p-2.5">
                  <ThumbImage state={before} vector={vector} />
                </div>
                <div className="flex min-w-0 items-center justify-center p-2.5">
                  <ThumbImage state={after} vector={vector} />
                </div>
              </div>
              <span aria-hidden="true" className="absolute inset-y-3 left-1/2 w-px bg-[var(--border)]" />
              <span
                aria-hidden="true"
                className="absolute left-1/2 top-1/2 flex h-5 w-5 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--text-tertiary)]"
              >
                <ChevronRight className="h-3 w-3" strokeWidth={1.75} />
              </span>
            </>
          ) : (
            <div className="flex h-full w-full items-center justify-center p-4">
              <ThumbImage
                state={deleted ? before : after}
                vector={vector}
                className={deleted ? 'opacity-40 grayscale' : undefined}
              />
            </div>
          )}
        </div>
        <div className="flex min-w-0 items-center gap-1.5 px-1 pt-2">
          <span
            className={cn(
              'type-badge w-3 shrink-0 text-center font-mono',
              STATUS_BADGE_CLASSES[file.status] ?? 'text-[var(--text-tertiary)]',
            )}
          >
            {file.status}
          </span>
          <span
            className={cn(
              'type-compact min-w-0 truncate',
              deleted ? 'text-[var(--text-quaternary)] line-through' : 'text-[var(--text-primary)]',
            )}
          >
            {fileName}
          </span>
        </div>
        <div className="type-meta-mono min-w-0 truncate px-1 pb-0.5 text-[var(--text-quaternary)]">
          {meta || '\u00a0'}
        </div>
      </button>

      <div className="absolute right-3 top-3 flex items-center gap-0.5 rounded-[var(--radius-sm)] bg-[var(--surface)] p-0.5 opacity-0 shadow-[var(--shadow-subtle)] transition-[opacity] duration-150 group-hover:opacity-100 group-focus-within:opacity-100">
        {file.staged ? (
          <Tooltip content={t('workspace.changes.unstageFile')} side="top">
            <button
              type="button"
              disabled={mutating}
              onClick={onUnstage}
              aria-label={t('workspace.changes.unstageFile')}
              className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer"
            >
              <Minus className="h-3.5 w-3.5" strokeWidth={1.75} />
            </button>
          </Tooltip>
        ) : (
          <>
            <Tooltip content={t('workspace.changes.discardFile')} side="top">
              <button
                type="button"
                disabled={mutating}
                onClick={onDiscard}
                aria-label={t('workspace.changes.discardFile')}
                className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] disabled:opacity-40 cursor-pointer"
              >
                <RotateCcw className="h-3 w-3" strokeWidth={1.75} />
              </button>
            </Tooltip>
            <Tooltip content={t('workspace.changes.stageFile')} side="top">
              <button
                type="button"
                disabled={mutating}
                onClick={onStage}
                aria-label={t('workspace.changes.stageFile')}
                className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40 cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
              </button>
            </Tooltip>
          </>
        )}
      </div>
    </div>
  )
}
