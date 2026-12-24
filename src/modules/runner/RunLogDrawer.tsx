import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import {
  Copy,
  ExternalLink,
  Globe,
  Play,
  Square,
  Trash2,
  X,
} from 'lucide-react'
import {
  Button,
  CapsuleBadge,
  Tooltip,
  isTopMostDialog,
  registerOpenDialog,
} from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import {
  openExternalUrl,
  type NativeIdeInfo,
  type RunLogLine,
  type RunPhase,
  type RunSessionSnapshot,
} from '@/lib/tauri'
import { cn } from '@/lib/utils'

export interface RunLogDrawerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  sessions: readonly RunSessionSnapshot[]
  activeRunId: string | null
  onSelectRunId: (runId: string) => void
  logsById: Record<string, RunLogLine[] | undefined>
  nativeIdeByWorktree: Record<string, NativeIdeInfo | null | undefined>
  onStop: (runId: string) => void
  onRerun: (session: RunSessionSnapshot) => void
  onClearLogs: (runId: string) => void
  onCopyErrorForAi: (session: RunSessionSnapshot, logs: readonly RunLogLine[]) => void
  onOpenNativeIde: (worktreePath: string) => void
}

function phaseBadgeVariant(
  phase: RunPhase,
): 'subtle' | 'info' | 'success' | 'warning' | 'danger' {
  switch (phase) {
    case 'succeeded':
      return 'success'
    case 'failed':
      return 'danger'
    case 'stopped':
      return 'warning'
    case 'running':
      return 'info'
    default:
      return 'subtle'
  }
}

function formatElapsed(startedAtMs: number, endedAtMs: number | null, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor(((endedAtMs ?? nowMs) - startedAtMs) / 1000))
  const mins = Math.floor(diffSec / 60)
  const secs = diffSec % 60
  return mins > 0
    ? `${mins}m ${String(secs).padStart(2, '0')}s`
    : `${secs}s`
}

export function RunLogDrawer({
  open,
  onOpenChange,
  sessions,
  activeRunId,
  onSelectRunId,
  logsById,
  nativeIdeByWorktree,
  onStop,
  onRerun,
  onClearLogs,
  onCopyErrorForAi,
  onOpenNativeIde,
}: RunLogDrawerProps) {
  const { t } = useI18n()
  const reducedMotion = useReducedMotion()
  const dialogId = useId()
  const panelRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const [pinnedToBottom, setPinnedToBottom] = useState(true)
  const [nowMs, setNowMs] = useState(() => Date.now())

  const activeSession = useMemo(() => {
    if (sessions.length === 0) return null
    return sessions.find((s) => s.runId === activeRunId) ?? sessions[0] ?? null
  }, [activeRunId, sessions])

  const logs = useMemo(
    () => (activeSession ? logsById[activeSession.runId] ?? [] : []),
    [activeSession, logsById],
  )

  useEffect(() => {
    if (!open) return
    return registerOpenDialog(dialogId)
  }, [dialogId, open])

  useEffect(() => {
    if (!open) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && isTopMostDialog(dialogId)) {
        event.preventDefault()
        event.stopPropagation()
        onOpenChange(false)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [dialogId, onOpenChange, open])

  useEffect(() => {
    if (!open || !activeSession?.isActive) return
    const id = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [activeSession?.isActive, open])

  useEffect(() => {
    if (!open || !pinnedToBottom) return
    const el = scrollRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [logs.length, open, pinnedToBottom])

  const nativeIde = activeSession
    ? nativeIdeByWorktree[activeSession.worktreePath] ?? null
    : null

  const drawerTransition = reducedMotion
    ? motionTransitions.reduced
    : motionTransitions.easeSoft

  const drawerTree = (
    <AnimatePresence>
      {open && (
        <div className="fixed inset-0 z-[70] flex justify-end">
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={drawerTransition}
            onClick={() => onOpenChange(false)}
            className="fixed inset-0 bg-[var(--overlay-backdrop)] backdrop-blur-[6px]"
          />

          <motion.div
            ref={panelRef}
            role="dialog"
            aria-modal="true"
            aria-label={t('runner.drawer.title')}
            initial={reducedMotion ? { opacity: 0 } : { opacity: 0, x: 24 }}
            animate={reducedMotion ? { opacity: 1 } : { opacity: 1, x: 0 }}
            exit={reducedMotion ? { opacity: 0 } : { opacity: 0, x: 24 }}
            transition={drawerTransition}
            className="relative z-10 flex h-full w-full max-w-[520px] flex-col border-l border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-elevated)] outline-none"
          >
            {sessions.length > 1 && (
              <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-[var(--border-subtle)] bg-[var(--bg)] px-4 py-2">
                {sessions.slice(0, 6).map((sess) => {
                  const selected = sess.runId === activeSession?.runId
                  return (
                    <button
                      key={sess.runId}
                      type="button"
                      onClick={() => onSelectRunId(sess.runId)}
                      className={cn(
                        'focus-ring inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[var(--radius-pill)] border px-2.5 type-meta transition-[background-color,border-color,color] duration-150 cursor-pointer',
                        selected
                          ? 'border-[var(--border-hover)] bg-[var(--surface)] font-medium text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                          : 'border-[var(--border-subtle)] bg-[var(--surface-raised)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                      )}
                    >
                      {sess.isActive && (
                        <span
                          aria-hidden="true"
                          className="h-1.5 w-1.5 rounded-[var(--radius-pill)] bg-[var(--info)]"
                        />
                      )}
                      <span className="max-w-[140px] truncate font-mono">
                        {sess.worktreeLabel}
                      </span>
                    </button>
                  )
                })}
              </div>
            )}

            <div className="flex shrink-0 items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-3.5">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="type-panel-title truncate text-[var(--text-primary)]">
                    {activeSession?.worktreeLabel ?? t('runner.drawer.title')}
                  </h2>
                  {activeSession && (
                    <CapsuleBadge
                      variant={phaseBadgeVariant(activeSession.phase)}
                      dot={activeSession.isActive}
                    >
                      {t(`runner.phase.${activeSession.phase}`)}
                    </CapsuleBadge>
                  )}
                  {activeSession && (
                    <span className="type-meta-mono tabular-nums text-[var(--text-tertiary)]">
                      {formatElapsed(activeSession.startedAtMs, activeSession.endedAtMs, nowMs)}
                    </span>
                  )}
                </div>

                {activeSession && (
                  <div className="type-meta flex flex-wrap items-center gap-1.5 text-[var(--text-tertiary)]">
                    {activeSession.branch && (
                      <span className="font-mono text-[var(--text-secondary)]">
                        {activeSession.branch}
                      </span>
                    )}
                    {activeSession.targetName && (
                      <>
                        {activeSession.branch && <span aria-hidden="true">·</span>}
                        <span className="font-mono">{activeSession.targetName}</span>
                      </>
                    )}
                    {activeSession.deviceLabel && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{activeSession.deviceLabel}</span>
                      </>
                    )}
                  </div>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {activeSession?.detectedUrl && (
                  <Button
                    variant="secondary"
                    size="sm"
                    leftIcon={<Globe className="h-3.5 w-3.5" strokeWidth={1.65} />}
                    onClick={() => void openExternalUrl(activeSession.detectedUrl!)}
                  >
                    {t('runner.drawer.openBrowser')}
                  </Button>
                )}

                {activeSession?.isActive ? (
                  <Button
                    variant="destructive"
                    size="sm"
                    leftIcon={<Square className="h-3.5 w-3.5" strokeWidth={1.75} />}
                    onClick={() => onStop(activeSession.runId)}
                  >
                    {t('runner.drawer.stop')}
                  </Button>
                ) : (
                  activeSession && (
                    <Tooltip content={t('runner.drawer.rerun')} side="bottom">
                      <Button
                        variant="secondary"
                        size="icon-sm"
                        aria-label={t('runner.drawer.rerun')}
                        onClick={() => onRerun(activeSession)}
                      >
                        <Play className="h-3.5 w-3.5" strokeWidth={1.75} />
                      </Button>
                    </Tooltip>
                  )
                )}

                {activeSession && logs.length > 0 && (
                  <Tooltip content={t('runner.drawer.clear')} side="bottom">
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t('runner.drawer.clear')}
                      onClick={() => onClearLogs(activeSession.runId)}
                    >
                      <Trash2 className="h-3.5 w-3.5" strokeWidth={1.65} />
                    </Button>
                  </Tooltip>
                )}

                <Tooltip content={t('runner.drawer.close')} side="bottom">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t('runner.drawer.close')}
                    onClick={() => onOpenChange(false)}
                  >
                    <X className="h-4 w-4" strokeWidth={1.75} />
                  </Button>
                </Tooltip>
              </div>
            </div>

            <div className="flex min-h-0 flex-1 flex-col p-4">
              <div
                ref={scrollRef}
                onScroll={() => {
                  const el = scrollRef.current
                  if (!el) return
                  const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 36
                  setPinnedToBottom(nearBottom)
                }}
                className="min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface-raised)] p-3 font-mono"
              >
                {logs.length === 0 ? (
                  <div className="type-compact flex h-full items-center justify-center font-sans text-[var(--text-tertiary)]">
                    {t('runner.drawer.empty')}
                  </div>
                ) : (
                  <div className="space-y-0.5">
                    {logs.map((line) => (
                      <div
                        key={line.seq}
                        className={cn(
                          'type-code whitespace-pre-wrap break-all select-text',
                          line.level === 'error'
                            ? 'text-[var(--danger)]'
                            : line.level === 'warn'
                              ? 'text-[var(--warning)]'
                              : line.stream === 'system'
                                ? 'text-[var(--text-tertiary)]'
                                : 'text-[var(--text-primary)]',
                        )}
                      >
                        {line.text}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {activeSession?.phase === 'failed' && (
              <div className="shrink-0 border-t border-[var(--border-subtle)] px-4 py-3.5">
                <div className="space-y-2.5 rounded-[var(--radius-control)] border border-[var(--danger-border)] bg-[var(--danger-soft)] p-3">
                  <div className="space-y-1">
                    {activeSession.errorMessage && (
                      <p className="type-compact-medium text-[var(--text-primary)]">
                        {activeSession.errorMessage}
                      </p>
                    )}
                    {activeSession.errorHint && (
                      <p className="type-meta text-[var(--text-secondary)]">
                        {activeSession.errorHint}
                      </p>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="primary"
                      size="sm"
                      leftIcon={<Copy className="h-3.5 w-3.5" strokeWidth={1.65} />}
                      onClick={() => onCopyErrorForAi(activeSession, logs)}
                    >
                      {t('runner.drawer.copyForAi')}
                    </Button>
                    {nativeIde && nativeIde.available && (
                      <Button
                        variant="secondary"
                        size="sm"
                        leftIcon={<ExternalLink className="h-3.5 w-3.5" strokeWidth={1.65} />}
                        onClick={() => onOpenNativeIde(activeSession.worktreePath)}
                      >
                        {t('runner.worktree.openNativeIde', { ide: nativeIde.name })}
                      </Button>
                    )}
                  </div>
                </div>
              </div>
            )}
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  )

  return typeof document !== 'undefined' ? createPortal(drawerTree, document.body) : drawerTree
}
