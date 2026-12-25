import { useRef } from 'react'
import { Copy, FolderSearch, RefreshCw, Trash2 } from 'lucide-react'
import { Button, Dialog, Eyebrow, Tooltip } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import type { RepoRecord } from '@/lib/tauri'
import type { RepoUnavailableReason } from './overview-helpers'

export interface RepoMissingDialogState {
  repo: RepoRecord
  reason: RepoUnavailableReason
  openAfterResolve: boolean
  errorMessage?: string | null
}

export interface RepoMissingDialogProps {
  state: RepoMissingDialogState | null
  relocating: boolean
  retrying: boolean
  removing: boolean
  onClose: () => void
  onRelocate: (repo: RepoRecord) => void | Promise<void>
  onRetry: (repo: RepoRecord) => void | Promise<void>
  onRemove: (repo: RepoRecord) => void | Promise<void>
  onCopyPath: (path: string) => void
}

/**
 * 仓库路径失效处理弹窗（总览台 / 命令面板点击失效仓库时弹出）：
 * 展示原目录路径与失效原因，提供「变更文件夹…」「重新检测」与「移除书签」闭环。
 */
export function RepoMissingDialog({
  state,
  relocating,
  retrying,
  removing,
  onClose,
  onRelocate,
  onRetry,
  onRemove,
  onCopyPath,
}: RepoMissingDialogProps) {
  const { t } = useI18n()
  const relocateButtonRef = useRef<HTMLButtonElement>(null)
  const lastStateRef = useRef<RepoMissingDialogState | null>(null)
  if (state) {
    lastStateRef.current = state
  }
  const display = state ?? lastStateRef.current
  const busy = relocating || retrying || removing

  if (!display) return null

  const isNotGit = display.reason === 'not-git'

  return (
    <Dialog
      open={state !== null}
      onOpenChange={(open) => {
        if (!open && !busy) onClose()
      }}
      size="md"
      title={t(
        isNotGit ? 'repoMissing.titleNotGit' : 'repoMissing.titleMissing',
        { name: display.repo.name },
      )}
      description={t(
        isNotGit ? 'repoMissing.descNotGit' : 'repoMissing.descMissing',
      )}
      initialFocusRef={relocateButtonRef}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <Button
            variant="destructive"
            size="md"
            isLoading={removing}
            disabled={busy && !removing}
            leftIcon={<Trash2 className="h-4 w-4" strokeWidth={1.65} />}
            onClick={() => void onRemove(display.repo)}
          >
            {t('repoMissing.removeAction')}
          </Button>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="md"
              isLoading={retrying}
              disabled={busy && !retrying}
              leftIcon={<RefreshCw className="h-4 w-4" strokeWidth={1.65} />}
              onClick={() => void onRetry(display.repo)}
            >
              {t('repoMissing.retryAction')}
            </Button>
            <Button
              ref={relocateButtonRef}
              variant="primary"
              size="md"
              isLoading={relocating}
              disabled={busy && !relocating}
              leftIcon={<FolderSearch className="h-4 w-4" strokeWidth={1.65} />}
              onClick={() => void onRelocate(display.repo)}
            >
              {t('repoMissing.relocateAction')}
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-3">
        <div className="flex items-center gap-2 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 py-2.5">
          <span className="type-code min-w-0 flex-1 [overflow-wrap:anywhere] text-[var(--text-secondary)]">
            {display.repo.path}
          </span>
          <Tooltip content={t('topbar.copyPath')} side="left">
            <button
              type="button"
              aria-label={t('topbar.copyPath')}
              onClick={() => onCopyPath(display.repo.path)}
              className="focus-ring inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
            >
              <Copy className="h-3.5 w-3.5" strokeWidth={1.65} />
            </button>
          </Tooltip>
        </div>

        {display.errorMessage && (
          <div
            role="alert"
            className="space-y-1 rounded-[var(--radius-control)] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3.5 py-2.5"
          >
            <Eyebrow className="text-[var(--danger)]">ERROR</Eyebrow>
            <p className="type-compact [overflow-wrap:anywhere] text-[var(--text-primary)]">
              {display.errorMessage}
            </p>
          </div>
        )}
      </div>
    </Dialog>
  )
}
