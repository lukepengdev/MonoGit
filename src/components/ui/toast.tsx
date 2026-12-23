import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import { X } from 'lucide-react'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { motionTransitions } from '@/lib/motion'
import { Tooltip } from './tooltip'

export type ToastVariant = 'neutral' | 'success' | 'warning' | 'info' | 'danger'

export interface ToastAction {
  label: string
  onClick: () => void
}

export interface ToastOptions {
  title: string
  description?: string
  variant?: ToastVariant
  duration?: number
  action?: ToastAction
}

interface ToastItem extends ToastOptions {
  id: number
  variant: ToastVariant
  duration: number
}

const dotClasses: Record<ToastVariant, string> = {
  neutral: 'bg-[var(--text-tertiary)]',
  success: 'bg-[var(--success)]',
  warning: 'bg-[var(--warning)]',
  info: 'bg-[var(--info)]',
  danger: 'bg-[var(--danger)]',
}

const ToastContext = createContext<{ toast: (options: ToastOptions) => void } | null>(null)

let nextToastId = 0

/**
 * Mono 2.0 轻提示系统（MW-L4 / 第 5 节）：
 * 固定右下不遮挡主操作，surface + 1px border + shadow-elevated，语义圆点标识，悬停暂停自动关闭；
 * 无补充说明且非报错的短反馈自动收紧为 36px 轻量胶囊，报错与详尽提示保留多行卡片与关闭按钮。
 */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([])

  const dismiss = useCallback((id: number) => {
    setToasts((prev) => prev.filter((item) => item.id !== id))
  }, [])

  const toast = useCallback((options: ToastOptions) => {
    const id = ++nextToastId
    const item: ToastItem = {
      id,
      title: options.title,
      description: options.description,
      variant: options.variant ?? 'neutral',
      duration: options.duration ?? 4000,
      action: options.action,
    }
    setToasts((prev) => [...prev.slice(-3), item])
  }, [])

  const value = useMemo(() => ({ toast }), [toast])

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div
        aria-live="polite"
        aria-atomic="false"
        className="pointer-events-none fixed bottom-4 left-4 right-4 z-[70] flex flex-col items-end gap-2 sm:bottom-5 sm:left-auto sm:right-5"
      >
        <AnimatePresence>
          {toasts.map((item) => (
            <ToastCard key={item.id} item={item} onDismiss={dismiss} />
          ))}
        </AnimatePresence>
      </div>
    </ToastContext.Provider>
  )
}

function ToastCard({
  item,
  onDismiss,
}: {
  item: ToastItem
  onDismiss: (id: number) => void
}) {
  const { t } = useI18n()
  const [paused, setPaused] = useState(false)
  const reducedMotion = useReducedMotion()
  const isCompact = !item.description && !item.action && item.variant !== 'danger'

  useEffect(() => {
    if (paused) return
    const timer = window.setTimeout(() => onDismiss(item.id), item.duration)
    return () => window.clearTimeout(timer)
  }, [paused, item.id, item.duration, onDismiss])

  return (
    <motion.div
      layout={!reducedMotion}
      initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 12, scale: 0.97 }}
      animate={reducedMotion ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
      exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.97 }}
      transition={reducedMotion ? motionTransitions.reduced : motionTransitions.easeSoft}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      role={item.variant === 'danger' ? 'alert' : 'status'}
      className={cn(
        'pointer-events-auto border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-elevated)]',
        isCompact
          ? 'inline-flex h-9 max-w-full items-center gap-2 rounded-[var(--radius-pill)] px-3.5 sm:max-w-[380px]'
          : 'flex w-full max-w-full items-start gap-2.5 rounded-[var(--radius-subpanel)] px-3.5 py-2.5 sm:min-w-[240px] sm:max-w-[360px]',
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          'h-1.5 w-1.5 shrink-0 rounded-[var(--radius-pill)]',
          !isCompact && 'mt-[7px]',
          dotClasses[item.variant],
        )}
      />

      {isCompact ? (
        <p className="type-compact-medium min-w-0 truncate text-[var(--text-primary)]">
          {item.title}
        </p>
      ) : (
        <>
          <div className="min-w-0 flex-1">
            <p className="type-compact-medium text-[var(--text-primary)]">{item.title}</p>
            {item.description && (
              <p className="type-meta mt-0.5 whitespace-pre-line break-words text-[var(--text-secondary)]">
                {item.description}
              </p>
            )}
            {item.action && (
              <div className="mt-2">
                <button
                  type="button"
                  onClick={() => {
                    const act = item.action
                    onDismiss(item.id)
                    act?.onClick()
                  }}
                  className="focus-ring type-meta inline-flex h-7 cursor-pointer items-center rounded-[var(--radius-xs)] border border-[var(--border-hover)] bg-[var(--surface-raised)] px-2.5 font-medium text-[var(--text-primary)] transition-[background-color,border-color] duration-150 hover:bg-[var(--surface-hover)]"
                >
                  {item.action.label}
                </button>
              </div>
            )}
          </div>

          <Tooltip content={t('ui.closeToast')} side="left">
            <button
              type="button"
              onClick={() => onDismiss(item.id)}
              aria-label={t('ui.closeToast')}
              className="focus-ring -mr-1 -mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-sm)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <X className="h-3.5 w-3.5" strokeWidth={1.65} />
            </button>
          </Tooltip>
        </>
      )}
    </motion.div>
  )
}

export function useToast() {
  const ctx = useContext(ToastContext)
  if (!ctx) throw new Error('useToast must be used within ToastProvider')
  return ctx
}
