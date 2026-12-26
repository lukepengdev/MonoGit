import { useEffect, useId, useLayoutEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import { X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import { Button } from './button'
import { Tooltip } from './tooltip'

const openDialogStack: string[] = []
const dialogOpenListeners = new Set<() => void>()

/** 订阅任意居中弹窗/抽屉打开事件，用于浮层自动避让收起 */
export function subscribeDialogOpen(listener: () => void): () => void {
  dialogOpenListeners.add(listener)
  return () => {
    dialogOpenListeners.delete(listener)
  }
}

/** 注册当前打开的弹窗 ID 至全局栈，返回清理函数 */
export function registerOpenDialog(id: string): () => void {
  if (!openDialogStack.includes(id)) {
    openDialogStack.push(id)
    for (const listener of dialogOpenListeners) {
      listener()
    }
  }
  return () => {
    const index = openDialogStack.lastIndexOf(id)
    if (index !== -1) {
      openDialogStack.splice(index, 1)
    }
  }
}

/** 判断指定弹窗 ID 是否位于当前弹层栈顶 */
export function isTopMostDialog(id: string): boolean {
  return (
    openDialogStack.length > 0 &&
    openDialogStack[openDialogStack.length - 1] === id
  )
}

/** 当前是否存在任意已打开的居中弹窗（用于后台工作区全局快捷键防穿透） */
export function hasOpenDialog(): boolean {
  return openDialogStack.length > 0
}

export type DialogSize = 'sm' | 'md' | 'lg' | 'xl'

const sizeClasses: Record<DialogSize, string> = {
  sm: 'max-w-[440px]',
  md: 'max-w-[480px]',
  lg: 'max-w-[640px]',
  xl: 'max-w-[800px]',
}

export interface DialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description?: string
  size?: DialogSize
  footer?: ReactNode
  children: ReactNode
  className?: string
  initialFocusRef?: React.RefObject<HTMLElement | null>
}

/**
 * Mono 2.0 居中弹窗（MW-L3 / MW-M2 / MW-I3）：
 * - 实心 surface + 1px border + 24px 圆角 + shadow-elevated，无 layoutId
 * - 固定头尾，仅中间内容区垂直滚动
 * - Esc / 遮罩关闭，打开锁定焦点，关闭时焦点返回触发元素
 */
export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  size = 'md',
  footer,
  children,
  className,
  initialFocusRef,
}: DialogProps) {
  const { t } = useI18n()
  const reducedMotion = useReducedMotion()
  const titleId = useId()
  const descriptionId = useId()
  const panelRef = useRef<HTMLDivElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  const stackIndex = openDialogStack.indexOf(titleId)
  const isNested =
    openDialogStack.some((id) => id !== titleId) && (stackIndex === -1 || stackIndex > 0)

  useLayoutEffect(() => {
    if (!open) return
    return registerOpenDialog(titleId)
  }, [open, titleId])

  useEffect(() => {
    if (!open) return
    previousFocusRef.current = document.activeElement as HTMLElement | null
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    const focusTimer = window.setTimeout(() => {
      if (initialFocusRef?.current) {
        initialFocusRef.current.focus()
      } else {
        panelRef.current?.focus()
      }
    }, 0)

    return () => {
      window.clearTimeout(focusTimer)
      document.body.style.overflow = prevOverflow
      previousFocusRef.current?.focus()
    }
  }, [open, initialFocusRef])

  useEffect(() => {
    if (!open) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isTopMostDialog(titleId)) return
      if (event.key === 'Escape') {
        if (event.defaultPrevented) return
        event.preventDefault()
        onOpenChange(false)
        return
      }
      if (event.key === 'Tab' && panelRef.current) {
        const focusable = panelRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        )
        if (focusable.length === 0) return
        const first = focusable[0]
        const last = focusable[focusable.length - 1]
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault()
          first.focus()
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [open, onOpenChange, titleId])

  const transition = reducedMotion ? motionTransitions.reduced : motionTransitions.easeSoft

  const dialogTree = (
    <AnimatePresence>
      {open && (
        <div
          className={cn(
            'fixed inset-0 flex items-center justify-center p-4 sm:p-6',
            isNested ? 'z-[60]' : 'z-50',
          )}
        >
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={transition}
            onClick={() => onOpenChange(false)}
            className="fixed inset-0 bg-[var(--overlay-backdrop)] backdrop-blur-[6px]"
          />

          <motion.div
            ref={panelRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            aria-describedby={description ? descriptionId : undefined}
            tabIndex={-1}
            initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.97 }}
            animate={reducedMotion ? { opacity: 1 } : { opacity: 1, scale: 1 }}
            exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.97 }}
            transition={transition}
            className={cn(
              'relative z-10 flex max-h-[85vh] w-full flex-col overflow-hidden rounded-[var(--radius-dialog)] border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-elevated)] outline-none',
              sizeClasses[size],
              className,
            )}
          >
            <div className="flex items-start justify-between gap-4 border-b border-[var(--border-subtle)] px-4 py-3.5 sm:px-6 sm:py-4">
              <div className="min-w-0">
                <h2 id={titleId} className="type-dialog-title text-[var(--text-primary)]">
                  {title}
                </h2>
                {description && (
                  <p
                    id={descriptionId}
                    className="type-compact mt-1 text-[var(--text-tertiary)]"
                  >
                    {description}
                  </p>
                )}
              </div>
              <Tooltip content={t('ui.closeDialog')} side="left">
                <button
                  type="button"
                  onClick={() => onOpenChange(false)}
                  aria-label={t('ui.closeDialog')}
                  className="focus-ring inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius-sm)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <X className="h-4 w-4" strokeWidth={1.65} />
                </button>
              </Tooltip>
            </div>

            <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">{children}</div>

            {footer && (
              <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border-subtle)] px-4 py-3.5 sm:px-6 sm:py-4">
                {footer}
              </div>
            )}
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  )

  return typeof document !== 'undefined' ? createPortal(dialogTree, document.body) : dialogTree
}

export interface ConfirmDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description: string
  confirmText?: string
  cancelText?: string
  destructive?: boolean
  isLoading?: boolean
  onConfirm: () => void | Promise<void>
}

/** 破坏性操作二次确认弹窗（MW-L3：默认焦点落在取消按钮） */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmText,
  cancelText,
  destructive = true,
  isLoading = false,
  onConfirm,
}: ConfirmDialogProps) {
  const { t } = useI18n()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const resolvedConfirmText = confirmText ?? t('ui.confirm')
  const resolvedCancelText = cancelText ?? t('ui.cancel')

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      size="sm"
      initialFocusRef={cancelRef}
      footer={
        <>
          <Button
            ref={cancelRef}
            variant="secondary"
            size="md"
            disabled={isLoading}
            onClick={() => onOpenChange(false)}
          >
            {resolvedCancelText}
          </Button>
          <Button
            variant={destructive ? 'destructive' : 'primary'}
            size="md"
            isLoading={isLoading}
            onClick={() => {
              void onConfirm()
            }}
          >
            {resolvedConfirmText}
          </Button>
        </>
      }
    >
      <p className="type-body text-[var(--text-secondary)]">{description}</p>
    </Dialog>
  )
}
