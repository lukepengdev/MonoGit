import { useCallback, useEffect, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { FileText } from 'lucide-react'
import { Kbd } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { useShortcuts } from '@/lib/shortcuts'
import { cn } from '@/lib/utils'
import { formatCommitFileDisplay, isBinaryCommitFile } from './commit-review-helpers'
import { STATUS_BADGE_CLASSES } from './diff-rows'
import { imageFormatLabel, isImagePath } from './image-helpers'

const COMPACT_BAR_THRESHOLD = 40
const VIRTUAL_ROW_HEIGHT = 30
const LEAVE_CLOSE_DELAY_MS = 120

export interface ReviewOutlineFile {
  key?: string
  path: string
  origPath: string | null
  status: string
  additions: number | null
  deletions: number | null
  isBinary?: boolean
}

export interface ReviewOutlineProps {
  files: readonly ReviewOutlineFile[]
  activeFileIndex: number
  topLabel?: string
  showCommitShortcut?: boolean
  onJumpToTop: () => void
  onJumpToFile: (fileIndex: number) => void
}

function OutlineFileStat({ file }: { file: ReviewOutlineFile }) {
  if (isImagePath(file.path)) {
    return (
      <span className="type-badge shrink-0 font-mono text-[var(--text-tertiary)]">
        {imageFormatLabel(file.path)}
      </span>
    )
  }
  const isBinary = file.isBinary !== undefined ? file.isBinary : isBinaryCommitFile(file)
  if (isBinary) {
    return (
      <span className="type-badge shrink-0 font-mono text-[var(--text-tertiary)]">BIN</span>
    )
  }
  if (file.additions === null && file.deletions === null) {
    return null
  }
  return (
    <span className="type-badge flex shrink-0 items-center gap-1 font-mono tabular-nums">
      <span className="text-[var(--success)]">+{file.additions ?? 0}</span>
      <span className="text-[var(--danger)]">-{file.deletions ?? 0}</span>
    </span>
  )
}

function OutlineFileRow({
  file,
  active,
  tabIndex,
  onClick,
}: {
  file: ReviewOutlineFile
  active: boolean
  tabIndex?: number
  onClick: () => void
}) {
  const { fileName, fullPath } = formatCommitFileDisplay(file)
  const statusColor = STATUS_BADGE_CLASSES[file.status] ?? 'text-[var(--text-tertiary)]'

  return (
    <button
      type="button"
      title={fullPath}
      tabIndex={tabIndex}
      onClick={onClick}
      aria-current={active ? 'true' : undefined}
      className={cn(
        'focus-ring relative flex h-[30px] w-full items-center gap-2 rounded-[var(--radius-sm)] px-2 text-left cursor-pointer transition-[color,background-color] duration-150',
        active
          ? 'bg-[var(--selected-strong)] font-medium text-[var(--text-primary)] before:absolute before:left-0.5 before:top-1.5 before:bottom-1.5 before:w-0.5 before:rounded-full before:bg-[var(--accent)]'
          : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
      )}
    >
      <span className={cn('type-badge w-3 shrink-0 text-center font-mono', statusColor)}>
        {file.status}
      </span>
      <span className="type-compact min-w-0 flex-1 truncate">{fileName}</span>
      <OutlineFileStat file={file} />
    </button>
  )
}

function VirtualOutlineFileList({
  files,
  activeFileIndex,
  onJumpToFile,
}: {
  files: readonly ReviewOutlineFile[]
  activeFileIndex: number
  onJumpToFile: (fileIndex: number) => void
}) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const virtualizer = useVirtualizer({
    count: files.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => VIRTUAL_ROW_HEIGHT,
    overscan: 8,
  })
  const listHeight = Math.min(360, files.length * VIRTUAL_ROW_HEIGHT)

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollRef}
        style={{ height: `${listHeight}px` }}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain pr-0.5"
      >
        <div className="relative w-full" style={{ height: `${virtualizer.getTotalSize()}px` }}>
          {virtualizer.getVirtualItems().map((vItem) => {
            const file = files[vItem.index]
            if (!file) return null
            return (
              <div
                key={file.key ?? `${file.status}:${file.path}`}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  height: `${vItem.size}px`,
                  transform: `translateY(${vItem.start}px)`,
                }}
              >
                <OutlineFileRow
                  file={file}
                  active={activeFileIndex === vItem.index}
                  onClick={() => onJumpToFile(vItem.index)}
                />
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

/**
 * 历史/工作区审阅右侧 28px 迷你大纲细条：
 * - 顶部短横线对应顶部摘要，下方竖条长度按文件改动量缩放并随滚动高亮当前文件
 * - 悬停或键盘聚焦时平滑展开 260px 文件跳转浮层，支持 Esc 关闭与视口高度自适应
 */
export function ReviewOutline({
  files,
  activeFileIndex,
  topLabel,
  showCommitShortcut = true,
  onJumpToTop,
  onJumpToFile,
}: ReviewOutlineProps) {
  const { t } = useI18n()
  const resolvedTopLabel = topLabel ?? t('review.outline.message')
  const shortcuts = useShortcuts()
  const [open, setOpen] = useState(false)
  const closeTimerRef = useRef<number | null>(null)
  const useCompactBars = files.length > COMPACT_BAR_THRESHOLD

  const prevFileTokens = shortcuts.formatTokens('reviewPrevFile')
  const nextFileTokens = shortcuts.formatTokens('reviewNextFile')
  const nextCommitTokens = shortcuts.formatTokens('historyNextCommit')
  const prevCommitTokens = shortcuts.formatTokens('historyPrevCommit')

  const mergedFileTokens = (() => {
    if (prevFileTokens.length === 0 && nextFileTokens.length === 0) return null
    if (
      prevFileTokens.length > 1 &&
      prevFileTokens.length === nextFileTokens.length &&
      prevFileTokens.slice(0, -1).every((tok, idx) => tok === nextFileTokens[idx])
    ) {
      return [...prevFileTokens, nextFileTokens[nextFileTokens.length - 1]]
    }
    return null
  })()

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  useEffect(() => () => clearCloseTimer(), [clearCloseTimer])

  const handleMouseEnter = () => {
    clearCloseTimer()
    setOpen(true)
  }

  const handleMouseLeave = () => {
    clearCloseTimer()
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null
      setOpen(false)
    }, LEAVE_CLOSE_DELAY_MS)
  }

  return (
    <aside
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onFocus={() => {
        clearCloseTimer()
        setOpen(true)
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          clearCloseTimer()
          setOpen(false)
        }
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open) {
          event.stopPropagation()
          clearCloseTimer()
          setOpen(false)
          if (
            document.activeElement instanceof HTMLElement &&
            event.currentTarget.contains(document.activeElement)
          ) {
            document.activeElement.blur()
          }
        }
      }}
      className="relative flex w-7 shrink-0 flex-col items-center border-l border-[var(--border-subtle)] bg-[var(--bg)] py-6"
    >
      <button
        type="button"
        onClick={onJumpToTop}
        aria-label={resolvedTopLabel}
        className="focus-ring mb-2 flex h-4 w-5 shrink-0 items-center justify-center rounded-[var(--radius-2xs)] cursor-pointer"
      >
        <span
          className={cn(
            'block h-0.5 w-3 rounded-[var(--radius-pill)] transition-[background-color] duration-150',
            activeFileIndex === -1 ? 'bg-[var(--accent)]' : 'bg-[var(--text-quaternary)]',
          )}
        />
      </button>

      <div className="scrollbar-hidden flex min-h-0 flex-1 flex-col items-center gap-0.5 overflow-y-auto">
        {files.map((file, idx) => {
          const active = activeFileIndex === idx
          const totalChanged = (file.additions ?? 0) + (file.deletions ?? 0)
          const barHeight = useCompactBars
            ? 6
            : Math.round(Math.min(72, Math.max(14, totalChanged * 1.6)))
          return (
            <button
              key={file.key ?? `${file.status}:${file.path}`}
              type="button"
              onClick={() => onJumpToFile(idx)}
              aria-label={file.path}
              className="focus-ring flex w-4 shrink-0 items-center justify-center rounded-[var(--radius-2xs)] py-0.5 cursor-pointer"
            >
              <span
                style={{ height: `${barHeight}px` }}
                className={cn(
                  'block rounded-[var(--radius-pill)] transition-[background-color] duration-150',
                  useCompactBars ? 'w-1.5' : 'w-1',
                  active ? 'bg-[var(--accent)]' : 'bg-[var(--border-hover)]',
                )}
              />
            </button>
          )
        })}
      </div>

      <div
        aria-hidden={!open}
        className={cn(
          'absolute right-5 top-4 z-30 flex max-h-[calc(100%-32px)] w-[260px] max-w-[calc(100vw-44px)] flex-col rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)] p-2 shadow-[var(--shadow-elevated)]',
          'transition-[opacity,transform] duration-150 motion-reduce:transition-none motion-reduce:translate-x-0',
          open
            ? 'pointer-events-auto translate-x-0 opacity-100'
            : 'pointer-events-none translate-x-1.5 opacity-0',
        )}
      >
        <button
          type="button"
          tabIndex={open ? undefined : -1}
          onClick={() => onJumpToTop()}
          className={cn(
            'focus-ring relative flex h-[30px] w-full shrink-0 items-center gap-2 rounded-[var(--radius-sm)] px-2 text-left cursor-pointer transition-[color,background-color] duration-150',
            activeFileIndex === -1
              ? 'bg-[var(--selected-strong)] font-medium text-[var(--text-primary)] before:absolute before:left-0.5 before:top-1.5 before:bottom-1.5 before:w-0.5 before:rounded-full before:bg-[var(--accent)]'
              : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
          )}
        >
          <FileText
            aria-hidden="true"
            className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
            strokeWidth={1.65}
          />
          <span className="type-compact truncate">{resolvedTopLabel}</span>
        </button>

        {files.length > 0 && (
          <>
            <div className="type-meta mb-1 mt-2 flex shrink-0 items-center justify-between px-2 text-[var(--text-quaternary)]">
              <span>{t('review.outline.files')}</span>
              <span className="font-mono tabular-nums">{files.length}</span>
            </div>

            {files.length > COMPACT_BAR_THRESHOLD ? (
              open && (
                <VirtualOutlineFileList
                  files={files}
                  activeFileIndex={activeFileIndex}
                  onJumpToFile={onJumpToFile}
                />
              )
            ) : (
              <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain">
                {files.map((file, idx) => (
                  <OutlineFileRow
                    key={file.key ?? `${file.status}:${file.path}`}
                    file={file}
                    active={activeFileIndex === idx}
                    tabIndex={open ? undefined : -1}
                    onClick={() => onJumpToFile(idx)}
                  />
                ))}
              </div>
            )}
          </>
        )}

        {(prevFileTokens.length > 0 ||
          nextFileTokens.length > 0 ||
          (showCommitShortcut &&
            (nextCommitTokens.length > 0 || prevCommitTokens.length > 0))) && (
          <div className="mt-1.5 shrink-0 space-y-1.5 border-t border-[var(--border-subtle)] px-2 pt-2">
            {(prevFileTokens.length > 0 || nextFileTokens.length > 0) && (
              <div className="type-meta flex flex-wrap items-center gap-1 text-[var(--text-quaternary)]">
                {mergedFileTokens ? (
                  mergedFileTokens.map((tok, idx) => <Kbd key={idx}>{tok}</Kbd>)
                ) : (
                  <>
                    {prevFileTokens.map((tok, idx) => (
                      <Kbd key={`pf-${idx}`}>{tok}</Kbd>
                    ))}
                    {prevFileTokens.length > 0 && nextFileTokens.length > 0 && (
                      <span aria-hidden="true">/</span>
                    )}
                    {nextFileTokens.map((tok, idx) => (
                      <Kbd key={`nf-${idx}`}>{tok}</Kbd>
                    ))}
                  </>
                )}
                <span>{t('review.shortcut.files')}</span>
              </div>
            )}
            {showCommitShortcut &&
              (nextCommitTokens.length > 0 || prevCommitTokens.length > 0) && (
              <div className="type-meta flex flex-wrap items-center gap-1 text-[var(--text-quaternary)]">
                {nextCommitTokens.map((tok, idx) => (
                  <Kbd key={`nc-${idx}`}>{tok}</Kbd>
                ))}
                {nextCommitTokens.length > 0 &&
                  prevCommitTokens.length > 0 &&
                  (nextCommitTokens.length > 1 || prevCommitTokens.length > 1) && (
                    <span aria-hidden="true">/</span>
                  )}
                {prevCommitTokens.map((tok, idx) => (
                  <Kbd key={`pc-${idx}`}>{tok}</Kbd>
                ))}
                <span>{t('review.shortcut.commits')}</span>
              </div>
            )}
          </div>
        )}
      </div>
    </aside>
  )
}
