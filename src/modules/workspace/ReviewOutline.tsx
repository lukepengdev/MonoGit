import { useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { FileText } from 'lucide-react'
import { Kbd } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import type { CommitFileChange } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { formatCommitFileDisplay, isBinaryCommitFile } from './commit-review-helpers'
import { STATUS_BADGE_CLASSES } from './diff-rows'
import { imageFormatLabel, isImagePath } from './image-helpers'

const COMPACT_BAR_THRESHOLD = 40
const VIRTUAL_ROW_HEIGHT = 30

export interface ReviewOutlineProps {
  files: readonly CommitFileChange[]
  activeFileIndex: number
  onJumpToTop: () => void
  onJumpToFile: (fileIndex: number) => void
}

function OutlineFileStat({ file }: { file: CommitFileChange }) {
  if (isImagePath(file.path)) {
    return (
      <span className="type-badge shrink-0 font-mono text-[var(--text-tertiary)]">
        {imageFormatLabel(file.path)}
      </span>
    )
  }
  if (isBinaryCommitFile(file)) {
    return (
      <span className="type-badge shrink-0 font-mono text-[var(--text-tertiary)]">BIN</span>
    )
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
  onClick,
}: {
  file: CommitFileChange
  active: boolean
  onClick: () => void
}) {
  const { fileName, fullPath } = formatCommitFileDisplay(file)
  const statusColor = STATUS_BADGE_CLASSES[file.status] ?? 'text-[var(--text-tertiary)]'

  return (
    <button
      type="button"
      title={fullPath}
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
  files: readonly CommitFileChange[]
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

  return (
    <div
      ref={scrollRef}
      className="h-[360px] overflow-y-auto overscroll-contain pr-0.5"
    >
      <div className="relative w-full" style={{ height: `${virtualizer.getTotalSize()}px` }}>
        {virtualizer.getVirtualItems().map((vItem) => {
          const file = files[vItem.index]
          if (!file) return null
          return (
            <div
              key={`${file.status}:${file.path}`}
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
  )
}

/**
 * 历史审阅右侧 28px 迷你大纲细条：
 * - 顶部短横线对应提交说明，下方竖条长度按文件改动量缩放并随滚动高亮当前文件
 * - 悬停或键盘聚焦时展开 260px 文件跳转浮层
 */
export function ReviewOutline({
  files,
  activeFileIndex,
  onJumpToTop,
  onJumpToFile,
}: ReviewOutlineProps) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const useCompactBars = files.length > COMPACT_BAR_THRESHOLD

  return (
    <aside
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setOpen(false)
        }
      }}
      className="relative flex w-7 shrink-0 flex-col items-center border-l border-[var(--border-subtle)] bg-[var(--bg)] py-6"
    >
      <button
        type="button"
        onClick={onJumpToTop}
        aria-label={t('review.outline.message')}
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
              key={`${file.status}:${file.path}`}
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

      {open && (
        <div className="absolute right-5 top-4 z-30 w-[260px] rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)] p-2 shadow-[var(--shadow-elevated)]">
          <div className="type-meta mb-1 px-2 text-[var(--text-quaternary)]">
            {t('review.outline.commit')}
          </div>
          <button
            type="button"
            onClick={() => onJumpToTop()}
            className={cn(
              'focus-ring relative flex h-[30px] w-full items-center gap-2 rounded-[var(--radius-sm)] px-2 text-left cursor-pointer transition-[color,background-color] duration-150',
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
            <span className="type-compact truncate">{t('review.outline.message')}</span>
          </button>

          {files.length > 0 && (
            <>
              <div className="type-meta mb-1 mt-2.5 flex items-center justify-between px-2 text-[var(--text-quaternary)]">
                <span>{t('review.outline.files')}</span>
                <span className="font-mono tabular-nums">{files.length}</span>
              </div>

              {files.length > COMPACT_BAR_THRESHOLD ? (
                <VirtualOutlineFileList
                  files={files}
                  activeFileIndex={activeFileIndex}
                  onJumpToFile={onJumpToFile}
                />
              ) : (
                <div className="max-h-[420px] space-y-0.5 overflow-y-auto overscroll-contain">
                  {files.map((file, idx) => (
                    <OutlineFileRow
                      key={`${file.status}:${file.path}`}
                      file={file}
                      active={activeFileIndex === idx}
                      onClick={() => onJumpToFile(idx)}
                    />
                  ))}
                </div>
              )}
            </>
          )}

          <div className="mt-1.5 space-y-1.5 border-t border-[var(--border-subtle)] px-2 pt-2">
            <div className="type-meta flex items-center gap-1.5 whitespace-nowrap text-[var(--text-quaternary)]">
              <Kbd>⌥</Kbd>
              <Kbd>↑</Kbd>
              <Kbd>↓</Kbd>
              <span>{t('review.shortcut.files')}</span>
            </div>
            <div className="type-meta flex items-center gap-1.5 whitespace-nowrap text-[var(--text-quaternary)]">
              <Kbd>J</Kbd>
              <Kbd>K</Kbd>
              <span>{t('review.shortcut.commits')}</span>
            </div>
          </div>
        </div>
      )}
    </aside>
  )
}
