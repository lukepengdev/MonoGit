import { useEffect, useRef, useState } from 'react'
import { RotateCcw, X } from 'lucide-react'
import {
  Button,
  CardDivider,
  ConfirmDialog,
  Kbd,
  SectionHeader,
  SettingCard,
  Tooltip,
  useToast,
} from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import {
  SHORTCUT_DEFINITIONS,
  SHORTCUT_DEFINITION_MAP,
  SHORTCUT_GROUPS,
  findShortcutConflicts,
  normalizeKeyboardEvent,
  useShortcuts,
  validateShortcutBinding,
  type ShortcutBinding,
  type ShortcutId,
  type ShortcutValidationError,
} from '@/lib/shortcuts'
import { cn } from '@/lib/utils'

interface ConflictState {
  id: ShortcutId
  pending: ShortcutBinding
  conflicts: ShortcutId[]
}

interface ValidationErrorState {
  id: ShortcutId
  kind: ShortcutValidationError
}

export interface ShortcutsSectionProps {
  open: boolean
}

/**
 * 设置弹窗 › 快捷键分类（Mono 2.0 规范）：
 * 分组展示全部 20 项快捷键，支持点选录制、保留键拦截、作用域冲突提示与替换、单条/全部恢复默认。
 */
export function ShortcutsSection({ open }: ShortcutsSectionProps) {
  const { t } = useI18n()
  const { toast } = useToast()
  const {
    bindings,
    isMac,
    setRecording,
    hasCustomBindings,
    isModified,
    setBinding,
    resetBinding,
    resetAll,
    formatTokens,
  } = useShortcuts()

  const [editingId, setEditingId] = useState<ShortcutId | null>(null)
  const [errorState, setErrorState] = useState<ValidationErrorState | null>(null)
  const [conflictState, setConflictState] = useState<ConflictState | null>(null)
  const [confirmResetAllOpen, setConfirmResetAllOpen] = useState(false)

  const activeRowRef = useRef<HTMLDivElement | null>(null)
  const triggerRefs = useRef<Partial<Record<ShortcutId, HTMLButtonElement | null>>>({})

  useEffect(() => {
    if (!open) {
      setEditingId(null)
      setErrorState(null)
      setConflictState(null)
      setConfirmResetAllOpen(false)
      setRecording(false)
      return
    }
    setRecording(editingId !== null)
  }, [editingId, open, setRecording])

  useEffect(() => {
    return () => {
      setRecording(false)
    }
  }, [setRecording])

  useEffect(() => {
    if (!open || !editingId) return

    const handleKeyDown = (event: KeyboardEvent) => {
      event.preventDefault()
      event.stopPropagation()

      if (
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        event.key === 'Escape'
      ) {
        const currentId = editingId
        setEditingId(null)
        setErrorState(null)
        setConflictState(null)
        window.setTimeout(() => triggerRefs.current[currentId]?.focus(), 0)
        return
      }

      const candidate = normalizeKeyboardEvent(event, isMac)
      if (!candidate) return

      setErrorState(null)
      setConflictState(null)

      const validationError = validateShortcutBinding(editingId, candidate)
      if (validationError) {
        setErrorState({ id: editingId, kind: validationError })
        return
      }

      const conflicts = findShortcutConflicts(editingId, candidate, bindings, isMac)
      if (conflicts.length > 0) {
        setConflictState({
          id: editingId,
          pending: candidate,
          conflicts,
        })
        setEditingId(null)
        return
      }

      const committedId = editingId
      setBinding(committedId, candidate)
      setEditingId(null)
      window.setTimeout(() => triggerRefs.current[committedId]?.focus(), 0)
    }

    const handlePointerDown = (event: PointerEvent) => {
      if (activeRowRef.current && activeRowRef.current.contains(event.target as Node)) {
        return
      }
      setEditingId(null)
      setErrorState(null)
    }

    window.addEventListener('keydown', handleKeyDown, true)
    document.addEventListener('pointerdown', handlePointerDown, true)
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true)
      document.removeEventListener('pointerdown', handlePointerDown, true)
    }
  }, [bindings, editingId, isMac, open, setBinding])

  const startEditing = (id: ShortcutId) => {
    setErrorState(null)
    setConflictState(null)
    setEditingId(id)
  }

  const cancelEditing = (id: ShortcutId) => {
    setEditingId(null)
    setErrorState(null)
    window.setTimeout(() => triggerRefs.current[id]?.focus(), 0)
  }

  const handleConfirmResetAll = () => {
    setEditingId(null)
    setErrorState(null)
    setConflictState(null)
    resetAll()
    setConfirmResetAllOpen(false)
    toast({
      title: t('settings.shortcuts.resetAllDone'),
      variant: 'success',
      duration: 2200,
    })
  }

  return (
    <>
      <div className="flex-1 space-y-5 overflow-y-auto px-4 py-5 sm:px-6">
        {SHORTCUT_GROUPS.map((group, groupIdx) => {
          const items = SHORTCUT_DEFINITIONS.filter((def) => def.group === group.id)
          return (
            <div key={group.id}>
              <SectionHeader
                eyebrow={group.eyebrow}
                title={t(group.titleKey)}
                action={
                  groupIdx === 0 && hasCustomBindings ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      leftIcon={<RotateCcw className="h-3.5 w-3.5" strokeWidth={1.65} />}
                      onClick={() => {
                        setEditingId(null)
                        setErrorState(null)
                        setConflictState(null)
                        setConfirmResetAllOpen(true)
                      }}
                    >
                      {t('settings.shortcuts.resetAll')}
                    </Button>
                  ) : undefined
                }
              />

              <SettingCard className="rounded-[var(--radius-subpanel)]">
                {items.map((def, itemIdx) => {
                  const isEditing = editingId === def.id
                  const tokens = formatTokens(def.id)
                  const bound = bindings[def.id] !== null
                  const modified = isModified(def.id)
                  const rowError = errorState?.id === def.id ? errorState.kind : null
                  const rowConflict = conflictState?.id === def.id ? conflictState : null
                  const conflictNames = rowConflict
                    ? rowConflict.conflicts
                        .map((cid) => t(SHORTCUT_DEFINITION_MAP[cid].labelKey))
                        .join(' / ')
                    : ''

                  return (
                    <div
                      key={def.id}
                      ref={isEditing || rowConflict ? activeRowRef : undefined}
                    >
                      {itemIdx > 0 && <CardDivider inset />}

                      <div className="px-5 py-3">
                        <div className="flex min-h-[32px] flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                          <span className="type-body min-w-0 flex-1 text-[var(--text-primary)]">
                            {t(def.labelKey)}
                          </span>

                          <div className="flex shrink-0 items-center gap-1.5">
                            {isEditing ? (
                              <>
                                <button
                                  ref={(el) => {
                                    triggerRefs.current[def.id] = el
                                  }}
                                  type="button"
                                  aria-live="polite"
                                  onClick={() => cancelEditing(def.id)}
                                  className="type-compact-medium focus-ring inline-flex h-8 min-w-[116px] cursor-pointer items-center justify-center rounded-[var(--radius-sm)] border border-[var(--accent)] bg-[var(--surface)] px-3 text-[var(--text-primary)] ring-2 ring-[var(--focus-ring)] transition-[color,background-color,border-color] duration-150"
                                >
                                  {t('settings.shortcuts.pressKeys')}
                                </button>

                                {bound && (
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => {
                                      setBinding(def.id, null)
                                      setEditingId(null)
                                      setErrorState(null)
                                      window.setTimeout(() => triggerRefs.current[def.id]?.focus(), 0)
                                    }}
                                  >
                                    {t('settings.shortcuts.clear')}
                                  </Button>
                                )}

                                <Tooltip content={t('settings.shortcuts.cancel')} side="top">
                                  <button
                                    type="button"
                                    aria-label={t('settings.shortcuts.cancel')}
                                    onClick={() => cancelEditing(def.id)}
                                    className="focus-ring inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[var(--radius-sm)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                                  >
                                    <X className="h-3.5 w-3.5" strokeWidth={1.75} />
                                  </button>
                                </Tooltip>
                              </>
                            ) : (
                              <>
                                <Tooltip content={t('settings.shortcuts.editTooltip')} side="top">
                                  <button
                                    ref={(el) => {
                                      triggerRefs.current[def.id] = el
                                    }}
                                    type="button"
                                    aria-label={`${t(def.labelKey)}: ${
                                      tokens.length > 0
                                        ? tokens.join(isMac ? '' : '+')
                                        : t('settings.shortcuts.unassigned')
                                    }`}
                                    onClick={() => startEditing(def.id)}
                                    className={cn(
                                      'focus-ring inline-flex h-8 min-w-[72px] cursor-pointer items-center justify-center gap-1 rounded-[var(--radius-sm)] border px-2.5 transition-[color,background-color,border-color] duration-150',
                                      'border-[var(--border)] bg-[var(--surface-raised)] hover:border-[var(--border-hover)] hover:bg-[var(--surface-hover)]',
                                    )}
                                  >
                                    {tokens.length > 0 ? (
                                      tokens.map((tok, idx) => (
                                        <Kbd
                                          key={`${def.id}-tok-${idx}`}
                                          className="border-transparent bg-transparent px-0.5 py-0 text-[var(--text-primary)]"
                                        >
                                          {tok}
                                        </Kbd>
                                      ))
                                    ) : (
                                      <span className="type-meta text-[var(--text-quaternary)]">
                                        {t('settings.shortcuts.unassigned')}
                                      </span>
                                    )}
                                  </button>
                                </Tooltip>

                                {modified && (
                                  <Tooltip content={t('settings.shortcuts.resetOne')} side="top">
                                    <button
                                      type="button"
                                      aria-label={`${t('settings.shortcuts.resetOne')}: ${t(def.labelKey)}`}
                                      onClick={() => {
                                        setErrorState(null)
                                        setConflictState(null)
                                        resetBinding(def.id)
                                      }}
                                      className="focus-ring inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[var(--radius-sm)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                                    >
                                      <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.65} />
                                    </button>
                                  </Tooltip>
                                )}
                              </>
                            )}
                          </div>
                        </div>

                        {rowError && (
                          <p className="type-meta mt-1.5 text-[var(--danger)]">
                            {rowError === 'reserved'
                              ? t('settings.shortcuts.errorReserved')
                              : t('settings.shortcuts.errorModifierRequired')}
                          </p>
                        )}

                        {rowConflict && (
                          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3 py-2">
                            <span className="type-meta text-[var(--warning)]">
                              {t('settings.shortcuts.conflictHint', { action: conflictNames })}
                            </span>
                            <div className="flex items-center gap-1.5">
                              <Button
                                variant="secondary"
                                size="sm"
                                onClick={() => {
                                  setBinding(
                                    rowConflict.id,
                                    rowConflict.pending,
                                    rowConflict.conflicts,
                                  )
                                  setConflictState(null)
                                  window.setTimeout(
                                    () => triggerRefs.current[rowConflict.id]?.focus(),
                                    0,
                                  )
                                }}
                              >
                                {t('settings.shortcuts.conflictReplace')}
                              </Button>
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => {
                                  const cid = rowConflict.id
                                  setConflictState(null)
                                  window.setTimeout(() => triggerRefs.current[cid]?.focus(), 0)
                                }}
                              >
                                {t('settings.shortcuts.cancel')}
                              </Button>
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  )
                })}
              </SettingCard>
            </div>
          )
        })}
      </div>

      <ConfirmDialog
        open={confirmResetAllOpen}
        onOpenChange={setConfirmResetAllOpen}
        title={t('settings.shortcuts.resetAllConfirmTitle')}
        description={t('settings.shortcuts.resetAllConfirmDesc')}
        confirmText={t('settings.shortcuts.resetAll')}
        destructive
        onConfirm={handleConfirmResetAll}
      />
    </>
  )
}
