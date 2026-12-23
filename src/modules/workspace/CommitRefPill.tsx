import type { MouseEvent } from 'react'
import { Cloud, GitBranch, Tag } from 'lucide-react'
import type { CommitRef } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { refPillClasses } from './commit-graph'

export interface CommitRefPillProps {
  refItem: CommitRef
  title?: string
  maxWidthClass?: string
  className?: string
  interactive?: boolean
  onContextMenu?: (event: MouseEvent<HTMLSpanElement>) => void
}

/** 历史时间轴、检查器与专职审阅共用的单色引用胶囊：HEAD 实黑、本地白底描边、Tag 淡灰底、远程细描边。 */
export function CommitRefPill({
  refItem,
  title,
  maxWidthClass = 'max-w-[140px]',
  className,
  interactive = false,
  onContextMenu,
}: CommitRefPillProps) {
  return (
    <span
      onContextMenu={onContextMenu}
      title={title ?? refItem.name}
      className={cn(
        'type-badge inline-flex h-5 shrink-0 items-center gap-1 rounded-[var(--radius-pill)] border px-[7px] font-mono',
        interactive &&
          'cursor-context-menu transition-[border-color] duration-150 hover:border-[var(--border-hover)]',
        refPillClasses(refItem.kind),
        maxWidthClass,
        className,
      )}
    >
      {refItem.kind === 'head' && (
        <GitBranch aria-hidden="true" className="h-3 w-3 shrink-0" strokeWidth={1.75} />
      )}
      {refItem.kind === 'tag' && (
        <Tag aria-hidden="true" className="h-3 w-3 shrink-0" strokeWidth={1.75} />
      )}
      {refItem.kind === 'remote' && (
        <Cloud aria-hidden="true" className="h-3 w-3 shrink-0" strokeWidth={1.75} />
      )}
      <span className="truncate">{refItem.name}</span>
    </span>
  )
}
