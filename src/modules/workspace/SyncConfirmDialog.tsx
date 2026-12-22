import { useRef } from 'react'
import { Button, Dialog, Eyebrow } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import {
  buildSyncConfirmContent,
  type SyncAction,
  type SyncConfirmContent,
  type SyncContext,
} from './sync-helpers'

export interface SyncConfirmDialogProps {
  action: SyncAction | null
  context: SyncContext | null
  onCancel: () => void
  onConfirm: (action: SyncAction) => void
}

/**
 * 顶栏 获取 / 拉取 / 推送 二次确认弹窗（MW-L3 / MW-L4）：
 * 默认焦点落在「取消」按钮以防止误回车触发远端操作；展示目标分支、流向、提交差异与必要警告。
 */
export function SyncConfirmDialog({
  action,
  context,
  onCancel,
  onConfirm,
}: SyncConfirmDialogProps) {
  const { t } = useI18n()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const lastContentRef = useRef<SyncConfirmContent | null>(null)

  const currentContent =
    action && context ? buildSyncConfirmContent(action, context, t) : null
  if (currentContent) {
    lastContentRef.current = currentContent
  }
  const content = currentContent ?? lastContentRef.current
  const open = action !== null && context !== null

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel()
      }}
      title={content?.title ?? ''}
      size="sm"
      initialFocusRef={cancelRef}
      footer={
        <>
          <Button
            ref={cancelRef}
            variant="secondary"
            size="md"
            onClick={onCancel}
          >
            {t('ui.cancel')}
          </Button>
          <Button
            variant="primary"
            size="md"
            onClick={() => {
              if (action) onConfirm(action)
            }}
          >
            {content?.confirmLabel ?? t('ui.confirm')}
          </Button>
        </>
      }
    >
      {content && (
        <div className="space-y-3">
          <dl className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)]">
            {content.rows.map((row) => (
              <div
                key={row.label}
                className="flex items-start justify-between gap-4 px-3.5 py-2.5"
              >
                <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                  {row.label}
                </dt>
                <dd
                  className={cn(
                    'min-w-0 break-words text-right text-[var(--text-primary)]',
                    row.mono ? 'type-meta-mono tabular-nums' : 'type-compact-medium',
                  )}
                >
                  {row.value}
                </dd>
              </div>
            ))}
          </dl>

          {content.warning && (
            <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-2.5">
              <Eyebrow className="text-[var(--warning)]">NOTE</Eyebrow>
              <p className="type-compact text-[var(--text-primary)]">{content.warning}</p>
            </div>
          )}
        </div>
      )}
    </Dialog>
  )
}
