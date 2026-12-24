import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react'
import { ChevronLeft, ChevronRight, ChevronsLeftRight } from 'lucide-react'
import { EmptyState, Tooltip, hasOpenDialog } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { useShortcuts } from '@/lib/shortcuts'
import type { FileBlobSource } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import {
  computeFitScale,
  formatDimensions,
  formatImageBytes,
  formatSizeDelta,
  imageFormatLabel,
  isVectorImage,
  type ImageSize,
  type ImageSource,
  type ImageSourcePair,
} from './image-helpers'
import {
  canvasBackgroundClass,
  useCanvasBackground,
  useImageBlob,
  useStoredChoice,
  type ImageLoadState,
  type LoadedImage,
} from './image-preview'
import { CanvasBackgroundSwitch, SegmentedControl } from './ImagePreviewParts'

export type ImageCompareMode = 'side' | 'swipe' | 'onion'
const IMAGE_COMPARE_MODES: readonly ImageCompareMode[] = ['side', 'swipe', 'onion']

export function useImageCompareMode() {
  return useStoredChoice<ImageCompareMode>('monogit.imageCompareMode', IMAGE_COMPARE_MODES, 'side')
}

export interface ImageNav {
  index: number
  total: number
  onStep: (delta: 1 | -1) => void
}

type ZoomMode = 'fit' | 'actual'

const CANVAS_PADDING = 24
const SOURCE_LABELS: Record<FileBlobSource, string> = {
  head: 'HEAD',
  index: 'INDEX',
  worktree: 'WORKTREE',
  commit: 'COMMIT',
  parent: 'PARENT',
  ref: 'REF',
  stash: 'STASH',
  'stash-parent': 'PARENT',
  'stash-untracked': 'UNTRACKED',
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  return ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.closest('[role="menu"]') !== null
}

export interface ImageCompareCanvasProps {
  repoPath: string
  filePath: string
  sources: ImageSourcePair
  mode: ImageCompareMode
  nav?: ImageNav | null
  onExit?: () => void
}

/**
 * 图片审阅画布：并排 / 滑动 / 叠加三种对比方式，支持画布背景、适应 / 1:1 缩放与 ← → 切换。
 * 外层容器沿用 DiffViewerPane 的 16px surface-raised 审阅容器（tokens.css 例外 #5 / #6）。
 */
export function ImageCompareCanvas({
  repoPath,
  filePath,
  sources,
  mode,
  nav,
  onExit,
}: ImageCompareCanvasProps) {
  const { t } = useI18n()
  const shortcuts = useShortcuts()
  const [background, setBackground] = useCanvasBackground()
  const [zoom, setZoom] = useState<ZoomMode>('fit')
  const [swipe, setSwipe] = useState(50)
  const [onion, setOnion] = useState(50)
  const [natural, setNatural] = useState<Record<string, ImageSize | null>>({})
  const [canvasSize, setCanvasSize] = useState({ width: 0, height: 0 })
  const canvasRef = useRef<HTMLDivElement>(null)
  const draggingRef = useRef(false)

  const before = useImageBlob(repoPath, sources.before)
  const after = useImageBlob(repoPath, sources.after)
  const hasBoth = sources.before !== null && sources.after !== null
  const effectiveMode = hasBoth ? mode : 'single'
  const vector = isVectorImage(filePath)

  useEffect(() => {
    setNatural({})
  }, [filePath])

  useEffect(() => {
    const el = canvasRef.current
    if (!el) return
    const observer = new ResizeObserver(([entry]) => {
      setCanvasSize({ width: entry.contentRect.width, height: entry.contentRect.height })
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!nav && !onExit) return
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return
      if (hasOpenDialog() || isEditableTarget(event.target)) return
      if (nav && nav.total > 1) {
        if (shortcuts.matches('imagePrev', event)) {
          event.preventDefault()
          nav.onStep(-1)
          return
        }
        if (shortcuts.matches('imageNext', event)) {
          event.preventDefault()
          nav.onStep(1)
          return
        }
      }
      if (
        onExit &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        event.key === 'Escape'
      ) {
        event.preventDefault()
        onExit()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [nav, onExit, shortcuts])

  const prevImageHint = shortcuts.format('imagePrev')
  const nextImageHint = shortcuts.format('imageNext')
  const navShortcutHint =
    prevImageHint && nextImageHint
      ? `${prevImageHint} ${nextImageHint}`
      : prevImageHint || nextImageHint
  const imageNavTooltip = navShortcutHint
    ? t('workspace.image.navTooltip', { shortcut: navShortcutHint })
    : t('workspace.image.navTooltipPlain')

  const readySize = (state: ImageLoadState<LoadedImage>): ImageSize | null =>
    state.status === 'ready' ? (natural[state.value.url] ?? null) : null
  const beforeSize = readySize(before)
  const afterSize = readySize(after)

  const stackSide = effectiveMode === 'side' && canvasSize.width > 0 && canvasSize.width < 440
  const pad = canvasSize.width > 0 && canvasSize.width < 440 ? 12 : CANVAS_PADDING

  const scale = useMemo(() => {
    if (zoom === 'actual') return 1
    const boxWidth =
      (effectiveMode === 'side' && !stackSide ? canvasSize.width / 2 : canvasSize.width) - pad * 2
    const boxHeight =
      (stackSide ? Math.max(0, canvasSize.height / 2 - 32) : canvasSize.height) - pad * 2
    return computeFitScale([beforeSize, afterSize], boxWidth, boxHeight)
  }, [afterSize, beforeSize, canvasSize, effectiveMode, pad, stackSide, zoom])

  const imageStyle = (size: ImageSize | null): CSSProperties | undefined =>
    size
      ? {
          width: `${size.width * scale}px`,
          height: `${size.height * scale}px`,
          maxWidth: 'none',
          imageRendering: !vector && scale >= 2 ? 'pixelated' : undefined,
        }
      : undefined

  const decodeFailed = (state: ImageLoadState<LoadedImage>) =>
    state.status === 'ready' && natural[state.value.url] === null

  const renderImage = (state: ImageLoadState<LoadedImage>, className?: string) => {
    if (state.status !== 'ready') return null
    const size = natural[state.value.url] ?? null
    const sized = size !== null && size.width > 0
    return (
      <img
        src={state.value.url}
        alt=""
        draggable={false}
        onLoad={(event) => {
          const { naturalWidth, naturalHeight } = event.currentTarget
          const url = state.value.url
          setNatural((prev) => ({
            ...prev,
            [url]: naturalWidth > 0 && naturalHeight > 0 ? { width: naturalWidth, height: naturalHeight } : prev[url] ?? { width: 0, height: 0 },
          }))
        }}
        onError={() => {
          const url = state.value.url
          setNatural((prev) => ({ ...prev, [url]: null }))
        }}
        style={sized ? imageStyle(size) : undefined}
        className={cn('block select-none', !sized && 'max-h-full max-w-full', className)}
      />
    )
  }

  const renderStatus = (state: ImageLoadState<LoadedImage>) => {
    // 状态提示置于中性底板上，避免在固定浅 / 深画布背景下不可读
    if (state.status === 'error' || decodeFailed(state)) {
      return (
        <div className="rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)]">
          <EmptyState
            variant="embedded"
            eyebrow="IMAGE"
            title={t('workspace.image.errorTitle')}
            description={(state.status === 'error' && state.message) || t('workspace.image.decodeFailed')}
            className="max-w-[420px] py-6"
          />
        </div>
      )
    }
    if (state.status === 'loading') {
      return (
        <span className="type-compact rounded-[var(--radius-sm)] bg-[var(--surface)] px-3 py-1.5 text-[var(--text-tertiary)]">
          {t('workspace.image.loading')}
        </span>
      )
    }
    return null
  }

  const sourceLabel = (prefix: string, source: ImageSource | null) =>
    source ? `${prefix} · ${SOURCE_LABELS[source.kind]}` : prefix

  const renderLabel = (eyebrow: string, state: ImageLoadState<LoadedImage>, size: ImageSize | null) => (
    <div className="flex min-w-0 items-center gap-2">
      <span className="type-eyebrow shrink-0 text-[var(--text-tertiary)]">{eyebrow}</span>
      {state.status === 'ready' && (
        <span className="type-meta-mono truncate text-[var(--text-quaternary)]">
          {size && size.width > 0 ? `${formatDimensions(size)} · ` : ''}
          {formatImageBytes(state.value.bytes)}
        </span>
      )}
    </div>
  )

  const updateSwipe = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.width <= 0) return
    setSwipe(Math.max(0, Math.min(100, ((event.clientX - rect.left) / rect.width) * 100)))
  }

  const handleSwipeKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      setSwipe((prev) => Math.max(0, Math.min(100, prev + (event.key === 'ArrowLeft' ? -5 : 5))))
    }
  }

  const bgClass = canvasBackgroundClass(background)
  const singleState = sources.after ? after : before
  const singleSize = sources.after ? afterSize : beforeSize
  const singleEyebrow = !sources.after
    ? sourceLabel('DELETED', sources.before)
    : sourceLabel('ADDED', sources.after)

  let strip: ReactNode
  let canvas: ReactNode
  if (effectiveMode === 'side') {
    if (stackSide) {
      strip = null
      canvas = (
        <div className="grid h-full min-h-0 grid-cols-1 grid-rows-2 divide-y divide-[var(--border-subtle)]">
          {[before, after].map((state, idx) => (
            <div key={idx === 0 ? 'before' : 'after'} className="flex min-h-0 min-w-0 flex-col">
              <div className="flex h-8 shrink-0 items-center border-b border-[var(--border-subtle)] bg-[var(--surface)] px-3">
                {renderLabel(
                  idx === 0 ? sourceLabel('BEFORE', sources.before) : sourceLabel('AFTER', sources.after),
                  state,
                  idx === 0 ? beforeSize : afterSize,
                )}
              </div>
              <div className="flex min-h-0 flex-1 overflow-auto p-3">
                <div className="m-auto flex items-center justify-center">
                  {decodeFailed(state) ? renderStatus(state) : renderImage(state) ?? renderStatus(state)}
                </div>
              </div>
            </div>
          ))}
        </div>
      )
    } else {
      strip = (
        <div className="grid grid-cols-2 divide-x divide-[var(--border-subtle)]">
          <div className="flex h-9 min-w-0 items-center px-3">
            {renderLabel(sourceLabel('BEFORE', sources.before), before, beforeSize)}
          </div>
          <div className="flex h-9 min-w-0 items-center px-3">
            {renderLabel(sourceLabel('AFTER', sources.after), after, afterSize)}
          </div>
        </div>
      )
      canvas = (
        <div className="grid h-full min-h-0 grid-cols-2">
          {[before, after].map((state, idx) => (
            <div
              key={idx === 0 ? 'before' : 'after'}
              className={cn(
                'flex min-h-0 min-w-0 overflow-auto p-6',
                idx === 1 && 'border-l border-[var(--border-subtle)]',
              )}
            >
              <div className="m-auto flex items-center justify-center">
                {decodeFailed(state) ? renderStatus(state) : renderImage(state) ?? renderStatus(state)}
              </div>
            </div>
          ))}
        </div>
      )
    }
  } else if (effectiveMode === 'swipe' || effectiveMode === 'onion') {
    const bothReady = before.status === 'ready' && after.status === 'ready' && !decodeFailed(before) && !decodeFailed(after)
    const stageWidth =
      Math.max(beforeSize?.width ?? 0, afterSize?.width ?? 0) * scale ||
      Math.max(canvasSize.width - CANVAS_PADDING * 2, 0)
    const stageHeight =
      Math.max(beforeSize?.height ?? 0, afterSize?.height ?? 0) * scale ||
      Math.max(canvasSize.height - CANVAS_PADDING * 2, 0)
    strip = (
      <div className="flex h-9 items-center justify-between gap-3 px-3">
        {renderLabel(sourceLabel('BEFORE', sources.before), before, beforeSize)}
        {renderLabel(sourceLabel('AFTER', sources.after), after, afterSize)}
      </div>
    )
    canvas = (
      <div className="flex h-full min-h-0 overflow-auto p-6">
        <div className="m-auto flex items-center justify-center">
          {!bothReady ? (
            renderStatus(before.status !== 'ready' || decodeFailed(before) ? before : after)
          ) : (
            <div
              role={effectiveMode === 'swipe' ? 'slider' : undefined}
              tabIndex={effectiveMode === 'swipe' ? 0 : undefined}
              aria-label={effectiveMode === 'swipe' ? t('workspace.image.swipeAria') : undefined}
              aria-valuemin={effectiveMode === 'swipe' ? 0 : undefined}
              aria-valuemax={effectiveMode === 'swipe' ? 100 : undefined}
              aria-valuenow={effectiveMode === 'swipe' ? Math.round(swipe) : undefined}
              onKeyDown={effectiveMode === 'swipe' ? handleSwipeKey : undefined}
              onPointerDown={(event) => {
                if (effectiveMode !== 'swipe') return
                draggingRef.current = true
                event.currentTarget.setPointerCapture(event.pointerId)
                updateSwipe(event)
              }}
              onPointerMove={(event) => {
                if (draggingRef.current) updateSwipe(event)
              }}
              onPointerUp={() => {
                draggingRef.current = false
              }}
              onPointerCancel={() => {
                draggingRef.current = false
              }}
              style={{ width: `${stageWidth}px`, height: `${stageHeight}px` }}
              className={cn(
                'focus-ring relative shrink-0 rounded-[var(--radius-2xs)]',
                effectiveMode === 'swipe' && 'cursor-ew-resize touch-none',
              )}
            >
              <div
                className="absolute inset-0 flex items-center justify-center"
                style={effectiveMode === 'swipe' ? { clipPath: `inset(0 ${100 - swipe}% 0 0)` } : undefined}
              >
                {renderImage(before)}
              </div>
              <div
                className="absolute inset-0 flex items-center justify-center"
                style={
                  effectiveMode === 'swipe'
                    ? { clipPath: `inset(0 0 0 ${swipe}%)` }
                    : { opacity: onion / 100 }
                }
              >
                {renderImage(after)}
              </div>
              {effectiveMode === 'swipe' && (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute -bottom-3 -top-3 w-0"
                  style={{ left: `${swipe}%` }}
                >
                  <div className="absolute inset-y-0 -left-[0.75px] w-[1.5px] bg-[var(--accent)]" />
                  <div className="absolute left-1/2 top-1/2 flex h-6 w-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-[var(--border-hover)] bg-[var(--surface)] text-[var(--text-secondary)] shadow-[var(--shadow-subtle)]">
                    <ChevronsLeftRight className="h-3.5 w-3.5" strokeWidth={1.75} />
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    )
  } else {
    strip = <div className="flex h-9 items-center px-3">{renderLabel(singleEyebrow, singleState, singleSize)}</div>
    canvas = (
      <div className="flex h-full min-h-0 overflow-auto p-6">
        <div className="m-auto flex items-center justify-center">
          {decodeFailed(singleState)
            ? renderStatus(singleState)
            : renderImage(singleState, !sources.after ? 'opacity-60' : undefined) ?? renderStatus(singleState)}
        </div>
      </div>
    )
  }

  const format = imageFormatLabel(filePath)
  const meta =
    before.status === 'ready' && after.status === 'ready'
      ? `${format} · ${formatImageBytes(before.value.bytes)} → ${formatImageBytes(after.value.bytes)}`
      : singleState.status === 'ready' && !hasBoth
        ? `${format} · ${formatImageBytes(singleState.value.bytes)}`
        : format
  const delta =
    before.status === 'ready' && after.status === 'ready'
      ? formatSizeDelta(before.value.bytes, after.value.bytes)
      : ''

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {strip && (
        <div className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--surface)]">{strip}</div>
      )}

      <div ref={canvasRef} className={cn('relative min-h-0 flex-1 overflow-hidden', bgClass)}>
        {canvas}
      </div>

      <div className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-t border-[var(--border-subtle)] bg-[var(--surface)] px-3 py-1">
        <div className="flex flex-wrap items-center gap-2">
          <CanvasBackgroundSwitch value={background} onChange={setBackground} />
          <SegmentedControl
            ariaLabel={t('workspace.image.zoomAria')}
            value={zoom}
            onChange={setZoom}
            options={[
              { value: 'fit', label: t('workspace.image.zoomFit') },
              { value: 'actual', label: '1:1' },
            ]}
          />
          {effectiveMode === 'onion' && (
            <label className="ml-1 flex items-center gap-2">
              <span className="type-meta text-[var(--text-tertiary)]">{t('workspace.image.onionBefore')}</span>
              <input
                type="range"
                min={0}
                max={100}
                value={onion}
                onChange={(event) => setOnion(Number(event.target.value))}
                aria-label={t('workspace.image.onionAria')}
                className="h-1 w-24 cursor-pointer accent-[var(--accent)] sm:w-32"
              />
              <span className="type-meta text-[var(--text-tertiary)]">{t('workspace.image.onionAfter')}</span>
            </label>
          )}
        </div>

        <div className="flex min-w-0 items-center gap-2">
          <span className="type-meta-mono truncate text-[var(--text-tertiary)]">
            {meta}
            {delta && <span className="ml-1.5 text-[var(--text-secondary)]">{delta}</span>}
          </span>
          {nav && nav.total > 1 && (
            <>
              <span aria-hidden="true" className="h-4 w-px shrink-0 bg-[var(--border)]" />
              <Tooltip content={imageNavTooltip} side="top">
                <div className="flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    onClick={() => nav.onStep(-1)}
                    aria-label={t('workspace.image.prev')}
                    className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" strokeWidth={1.65} />
                  </button>
                  <span className="type-meta-mono min-w-[36px] text-center tabular-nums text-[var(--text-secondary)]">
                    {nav.index + 1}/{nav.total}
                  </span>
                  <button
                    type="button"
                    onClick={() => nav.onStep(1)}
                    aria-label={t('workspace.image.next')}
                    className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <ChevronRight className="h-3.5 w-3.5" strokeWidth={1.65} />
                  </button>
                </div>
              </Tooltip>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
