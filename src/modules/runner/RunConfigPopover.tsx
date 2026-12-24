import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import {
  Check,
  ChevronDown,
  ExternalLink,
  FileText,
  Play,
  Power,
  RefreshCw,
  ScrollText,
  SlidersHorizontal,
  Square,
} from 'lucide-react'
import { Button, CapsuleBadge, Tooltip, useFloatingPopover } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import type {
  ProjectKind,
  RepoRunInspection,
  RunDevice,
  RunSessionSnapshot,
} from '@/lib/tauri'
import { cn } from '@/lib/utils'
import {
  projectNeedsDeviceSelection,
  resolveEffectiveDevice,
  resolveEffectiveProjectKind,
  resolveEffectiveRunProfile,
  resolveEffectiveTarget,
  type RepoRunPreference,
} from './run-config'

type PickerSection = 'kind' | 'target' | 'device'

interface PickerOption {
  value: string
  label: string
  description?: string
  statusDot?: 'success' | 'warning' | 'neutral'
}

export interface RunConfigPopoverProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  triggerRef: RefObject<HTMLElement | null>
  worktreeLabel: string
  branch: string | null
  inspection: RepoRunInspection | null
  devices: readonly RunDevice[]
  loadingDevices: boolean
  pref: RepoRunPreference
  activeSession: RunSessionSnapshot | null
  totalSessionCount: number
  shuttingDownDeviceId?: string | null
  onChangePref: (updater: (prev: RepoRunPreference) => RepoRunPreference) => void
  onRefreshDevices: (kind: ProjectKind) => void
  onRun: () => void
  onStop: (runId: string) => void
  onOpenLogs: (runId: string) => void
  onOpenLogsDrawer: () => void
  onShutdownEmulator: (kind: ProjectKind, device: RunDevice) => void
  onOpenNativeIde: () => void
  onOpenSettings: () => void
}

export function RunConfigPopover({
  open,
  onOpenChange,
  triggerRef,
  worktreeLabel,
  branch,
  inspection,
  devices,
  loadingDevices,
  pref,
  activeSession,
  totalSessionCount,
  shuttingDownDeviceId = null,
  onChangePref,
  onRefreshDevices,
  onRun,
  onStop,
  onOpenLogs,
  onOpenLogsDrawer,
  onShutdownEmulator,
  onOpenNativeIde,
  onOpenSettings,
}: RunConfigPopoverProps) {
  const { t } = useI18n()
  const reducedMotion = useReducedMotion()
  const panelRef = useRef<HTMLDivElement>(null)
  const panelId = useId()
  const [expandedPicker, setExpandedPicker] = useState<PickerSection | null>(null)

  const handleClose = useCallback(
    (restoreFocus: boolean) => {
      setExpandedPicker(null)
      onOpenChange(false)
      if (restoreFocus) {
        triggerRef.current?.focus()
      }
    },
    [onOpenChange, triggerRef],
  )

  useEffect(() => {
    if (!open) {
      setExpandedPicker(null)
    }
  }, [open])

  const position = useFloatingPopover({
    open,
    onClose: handleClose,
    triggerRef,
    panelRef,
    align: 'end',
    preferredSide: 'bottom',
    sideOffset: 8,
    preferredWidth: 356,
    estimatedHeight: 380,
  })

  const effectiveKind = resolveEffectiveProjectKind(inspection, pref)
  const effectiveProfile = resolveEffectiveRunProfile(inspection, pref)
  const effectiveTarget = resolveEffectiveTarget(effectiveProfile, pref)
  const needsDevice = projectNeedsDeviceSelection(effectiveKind)
  const effectiveDevice = useMemo(
    () => (needsDevice ? resolveEffectiveDevice(devices, pref) : null),
    [devices, needsDevice, pref],
  )

  const kindOptions: PickerOption[] = useMemo(() => {
    const items: PickerOption[] = (inspection?.profiles ?? []).map((p) => ({
      value: p.kind,
      label: p.label,
    }))
    items.push({
      value: 'custom',
      label: t('runner.popover.kindCustom'),
    })
    return items
  }, [inspection?.profiles, t])

  const targetOptions: PickerOption[] = useMemo(() => {
    return (effectiveProfile?.targets ?? []).map((target) => ({
      value: target.id,
      label: target.label,
      description: target.description ?? undefined,
    }))
  }, [effectiveProfile?.targets])

  const deviceOptions: PickerOption[] = useMemo(() => {
    return devices.map((d) => {
      const kindLabel =
        d.kind === 'physical'
          ? t('runner.popover.devicePhysical')
          : d.kind === 'avd'
            ? t('runner.popover.deviceAvd')
            : d.kind === 'hvd'
              ? t('runner.popover.deviceHvd')
              : t('runner.popover.deviceSimulator')
      const stateLabel =
        d.state === 'connected'
          ? t('runner.popover.deviceConnected')
          : d.state === 'booted'
            ? t('runner.popover.deviceBooted')
            : d.state === 'unauthorized'
              ? t('runner.popover.deviceUnauthorized')
              : d.state === 'shutdown'
                ? t('runner.popover.deviceShutdown')
                : t('runner.popover.deviceDisconnected')
      const osTag = d.osVersion ? ` · ${d.osVersion}` : ''
      const dot: PickerOption['statusDot'] =
        d.state === 'connected' || d.state === 'booted'
          ? 'success'
          : d.state === 'unauthorized'
            ? 'warning'
            : 'neutral'

      return {
        value: d.id,
        label: d.displayName,
        description: `${kindLabel} · ${stateLabel}${osTag}`,
        statusDot: dot,
      }
    })
  }, [devices, t])

  const currentKindLabel =
    kindOptions.find((o) => o.value === effectiveKind)?.label ??
    t('runner.popover.kindCustom')
  const currentTargetLabel =
    targetOptions.find((o) => o.value === effectiveTarget)?.label ??
    effectiveTarget ??
    '—'
  const currentDeviceOption = effectiveDevice
    ? deviceOptions.find((o) => o.value === effectiveDevice.id)
    : undefined

  const isRunningThisWorktree = Boolean(activeSession?.isActive)
  const slideOffset = position?.side === 'top' ? 4 : -4

  const renderInlinePicker = (
    section: PickerSection,
    options: readonly PickerOption[],
    selectedValue: string | null | undefined,
    onSelect: (option: PickerOption) => void,
    emptyText?: string,
  ) => {
    if (expandedPicker !== section) return null
    return (
      <div className="mt-1.5 max-h-[176px] overflow-y-auto overscroll-contain rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--bg)] p-1">
        {options.length === 0 ? (
          <div className="type-meta px-2.5 py-2 text-[var(--text-tertiary)]">
            {emptyText ?? '—'}
          </div>
        ) : (
          <ul role="listbox" className="space-y-0.5">
            {options.map((opt) => {
              const selected = opt.value === selectedValue
              const matchedDevice =
                section === 'device' ? devices.find((d) => d.id === opt.value) : undefined
              const canShutdownOption = Boolean(
                matchedDevice &&
                  matchedDevice.kind === 'simulator' &&
                  matchedDevice.state === 'booted',
              )

              return (
                <li key={opt.value} className="flex items-center gap-1">
                  <button
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onClick={() => {
                      onSelect(opt)
                      setExpandedPicker(null)
                    }}
                    className={cn(
                      'focus-ring flex min-w-0 flex-1 items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left transition-[background-color,color] duration-150 cursor-pointer',
                      selected
                        ? 'bg-[var(--surface-hover)] text-[var(--text-primary)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    <span className="min-w-0 flex items-center gap-2">
                      {opt.statusDot && (
                        <span
                          aria-hidden="true"
                          className={cn(
                            'h-1.5 w-1.5 shrink-0 rounded-[var(--radius-pill)]',
                            opt.statusDot === 'success'
                              ? 'bg-[var(--success)]'
                              : opt.statusDot === 'warning'
                                ? 'bg-[var(--warning)]'
                                : 'bg-[var(--text-quaternary)]',
                          )}
                        />
                      )}
                      <span className="min-w-0 flex flex-col">
                        <span className="type-compact truncate">{opt.label}</span>
                        {opt.description && (
                          <span className="type-meta truncate text-[var(--text-tertiary)]">
                            {opt.description}
                          </span>
                        )}
                      </span>
                    </span>
                    {selected && (
                      <Check
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0 text-[var(--text-primary)]"
                        strokeWidth={1.85}
                      />
                    )}
                  </button>

                  {canShutdownOption && matchedDevice && (
                    <Tooltip content={t('runner.popover.shutdownEmulator')} side="top">
                      <button
                        type="button"
                        disabled={shuttingDownDeviceId === matchedDevice.id}
                        aria-label={t('runner.popover.shutdownEmulator')}
                        onClick={() => onShutdownEmulator(effectiveKind, matchedDevice)}
                        className="focus-ring inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-sm)] text-[var(--text-tertiary)] transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--danger)] disabled:opacity-45 cursor-pointer"
                      >
                        <Power className="h-3.5 w-3.5" strokeWidth={1.65} />
                      </button>
                    </Tooltip>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </div>
    )
  }

  const popoverTree = (
    <AnimatePresence>
      {open && (
        <motion.div
          ref={panelRef}
          id={panelId}
          role="dialog"
          aria-label={t('runner.popover.ariaLabel')}
          initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: slideOffset, scale: 0.98 }}
          animate={reducedMotion ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
          exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: slideOffset, scale: 0.98 }}
          transition={
            reducedMotion ? motionTransitions.reduced : motionTransitions.springSnappy
          }
          style={{
            top: position?.top ?? 0,
            left: position?.left ?? 0,
            maxWidth: position?.maxWidth,
            maxHeight: position?.maxHeight,
            transformOrigin: position?.transformOrigin ?? '100% 0%',
            visibility: position ? 'visible' : 'hidden',
          }}
          className="fixed z-[65] flex w-[356px] flex-col overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-elevated)]"
        >
          <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3.5 py-2.5">
            <div className="min-w-0 flex-1">
              <div className="type-compact-medium truncate font-mono text-[var(--text-primary)]">
                {worktreeLabel}
              </div>
              {branch && (
                <div className="type-meta-mono truncate text-[var(--text-tertiary)]">
                  {branch}
                </div>
              )}
            </div>
            <CapsuleBadge variant="subtle" className="shrink-0">
              {currentKindLabel}
            </CapsuleBadge>
          </div>

          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-3.5">
            {kindOptions.length > 1 && (
              <div>
                <div className="type-compact-medium mb-1.5 text-[var(--text-secondary)]">
                  {t('runner.popover.kindLabel')}
                </div>
                <button
                  type="button"
                  onClick={() =>
                    setExpandedPicker((cur) => (cur === 'kind' ? null : 'kind'))
                  }
                  aria-expanded={expandedPicker === 'kind'}
                  className="type-compact focus-ring flex h-9 w-full items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 text-left text-[var(--text-primary)] transition-[border-color] duration-150 hover:border-[var(--border-hover)] cursor-pointer"
                >
                  <span className="truncate">{currentKindLabel}</span>
                  <ChevronDown
                    aria-hidden="true"
                    className={cn(
                      'h-4 w-4 shrink-0 text-[var(--text-tertiary)] transition-transform duration-150',
                      expandedPicker === 'kind' && 'rotate-180',
                    )}
                    strokeWidth={1.65}
                  />
                </button>
                {renderInlinePicker('kind', kindOptions, effectiveKind, (opt) => {
                  const nextKind = opt.value as ProjectKind
                  onChangePref((prev) => ({
                    ...prev,
                    projectKind: nextKind,
                  }))
                  if (projectNeedsDeviceSelection(nextKind)) {
                    onRefreshDevices(nextKind)
                  }
                })}
              </div>
            )}

            {effectiveKind === 'custom' ? (
              <div>
                <div className="type-compact-medium mb-1.5 text-[var(--text-secondary)]">
                  {t('runner.popover.customCommandPreview')}
                </div>
                <div className="type-meta-mono rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 py-2 text-[var(--text-secondary)] [overflow-wrap:anywhere]">
                  {pref.customCommand?.trim() || t('runner.popover.noCustomCommand')}
                </div>
              </div>
            ) : (
              targetOptions.length > 0 && (
                <div>
                  <div className="type-compact-medium mb-1.5 text-[var(--text-secondary)]">
                    {t('runner.popover.targetLabel')}
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedPicker((cur) => (cur === 'target' ? null : 'target'))
                    }
                    aria-expanded={expandedPicker === 'target'}
                    className="type-compact focus-ring flex h-9 w-full items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 text-left text-[var(--text-primary)] transition-[border-color] duration-150 hover:border-[var(--border-hover)] cursor-pointer"
                  >
                    <span className="truncate font-mono">{currentTargetLabel}</span>
                    <ChevronDown
                      aria-hidden="true"
                      className={cn(
                        'h-4 w-4 shrink-0 text-[var(--text-tertiary)] transition-transform duration-150',
                        expandedPicker === 'target' && 'rotate-180',
                      )}
                      strokeWidth={1.65}
                    />
                  </button>
                  {renderInlinePicker('target', targetOptions, effectiveTarget, (opt) => {
                    onChangePref((prev) => ({
                      ...prev,
                      projectKind: effectiveKind,
                      targetName: opt.value,
                    }))
                  })}
                </div>
              )
            )}

            {needsDevice && (
              <div>
                <div className="type-compact-medium mb-1.5 flex items-center justify-between text-[var(--text-secondary)]">
                  <span>{t('runner.popover.deviceLabel')}</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedPicker((cur) => (cur === 'device' ? null : 'device'))
                    }
                    aria-expanded={expandedPicker === 'device'}
                    className="type-compact focus-ring flex h-9 min-w-0 flex-1 items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 text-left transition-[border-color] duration-150 hover:border-[var(--border-hover)] cursor-pointer"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      {currentDeviceOption?.statusDot && (
                        <span
                          aria-hidden="true"
                          className={cn(
                            'h-1.5 w-1.5 shrink-0 rounded-[var(--radius-pill)]',
                            currentDeviceOption.statusDot === 'success'
                              ? 'bg-[var(--success)]'
                              : currentDeviceOption.statusDot === 'warning'
                                ? 'bg-[var(--warning)]'
                                : 'bg-[var(--text-quaternary)]',
                          )}
                        />
                      )}
                      <span
                        className={cn(
                          'truncate',
                          currentDeviceOption
                            ? 'text-[var(--text-primary)]'
                            : 'text-[var(--text-quaternary)]',
                        )}
                      >
                        {currentDeviceOption?.label ?? t('runner.popover.noDevices')}
                      </span>
                    </span>
                    <ChevronDown
                      aria-hidden="true"
                      className={cn(
                        'h-4 w-4 shrink-0 text-[var(--text-tertiary)] transition-transform duration-150',
                        expandedPicker === 'device' && 'rotate-180',
                      )}
                      strokeWidth={1.65}
                    />
                  </button>

                  <Tooltip content={t('runner.popover.refreshDevices')} side="top">
                    <Button
                      variant="secondary"
                      size="icon"
                      isLoading={loadingDevices}
                      aria-label={t('runner.popover.refreshDevices')}
                      onClick={() => onRefreshDevices(effectiveKind)}
                    >
                      <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.65} />
                    </Button>
                  </Tooltip>

                  {effectiveDevice &&
                    effectiveDevice.kind === 'simulator' &&
                    effectiveDevice.state === 'booted' && (
                      <Tooltip content={t('runner.popover.shutdownEmulator')} side="top">
                        <Button
                          variant="secondary"
                          size="icon"
                          isLoading={shuttingDownDeviceId === effectiveDevice.id}
                          aria-label={t('runner.popover.shutdownEmulator')}
                          onClick={() => onShutdownEmulator(effectiveKind, effectiveDevice)}
                        >
                          <Power className="h-3.5 w-3.5" strokeWidth={1.65} />
                        </Button>
                      </Tooltip>
                    )}
                </div>
                {renderInlinePicker(
                  'device',
                  deviceOptions,
                  effectiveDevice?.id,
                  (opt) => {
                    const matched = devices.find((d) => d.id === opt.value)
                    onChangePref((prev) => ({
                      ...prev,
                      projectKind: effectiveKind,
                      deviceId: opt.value,
                      deviceHardwareUdid: matched?.hardwareUdid ?? undefined,
                      deviceKind: matched?.kind,
                      deviceLabel: matched?.displayName,
                      deviceEmulatorName: matched?.emulatorName ?? undefined,
                    }))
                  },
                  t('runner.popover.noDevices'),
                )}
              </div>
            )}

            {effectiveProfile?.signingReady === false && effectiveDevice?.kind === 'physical' && (
              <p className="type-meta rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3 py-2 text-[var(--text-primary)]">
                {t('runner.popover.signingMissingHint')}
              </p>
            )}

            <div className="flex items-center gap-2 pt-0.5">
              {isRunningThisWorktree && activeSession ? (
                <>
                  <Button
                    variant="secondary"
                    size="md"
                    leftIcon={<FileText className="h-3.5 w-3.5" strokeWidth={1.65} />}
                    onClick={() => {
                      onOpenChange(false)
                      onOpenLogs(activeSession.runId)
                    }}
                    className="flex-1"
                  >
                    {t('runner.popover.viewLogs')}
                  </Button>
                  <Button
                    variant="destructive"
                    size="md"
                    leftIcon={<Square className="h-3.5 w-3.5" strokeWidth={1.75} />}
                    onClick={() => onStop(activeSession.runId)}
                  >
                    {t('runner.popover.stopRun')}
                  </Button>
                </>
              ) : (
                <Button
                  variant="primary"
                  size="md"
                  disabled={effectiveKind === 'custom' && !pref.customCommand?.trim()}
                  leftIcon={<Play className="h-3.5 w-3.5" strokeWidth={1.75} />}
                  onClick={() => {
                    onOpenChange(false)
                    onRun()
                  }}
                  className="w-full"
                >
                  {t('runner.popover.runNow')}
                </Button>
              )}
            </div>
          </div>

          <div className="shrink-0 space-y-0.5 border-t border-[var(--border-subtle)] p-1.5">
            <button
              type="button"
              onClick={() => {
                onOpenChange(false)
                onOpenLogsDrawer()
              }}
              className="focus-ring type-compact-medium flex h-8 w-full items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2.5 text-[var(--text-secondary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <span className="inline-flex items-center gap-2">
                <ScrollText className="h-3.5 w-3.5" strokeWidth={1.65} />
                <span>{t('runner.popover.runLogs')}</span>
              </span>
              {totalSessionCount > 0 && (
                <span className="type-badge font-mono tabular-nums text-[var(--text-tertiary)]">
                  {totalSessionCount}
                </span>
              )}
            </button>

            {inspection?.nativeIde && inspection.nativeIde.available && (
              <button
                type="button"
                onClick={() => {
                  onOpenChange(false)
                  onOpenNativeIde()
                }}
                className="focus-ring type-compact-medium flex h-8 w-full items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2.5 text-[var(--text-secondary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <span className="inline-flex items-center gap-2">
                  <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.65} />
                  <span>
                    {t('runner.worktree.openNativeIde', {
                      ide: inspection.nativeIde.name,
                    })}
                  </span>
                </span>
              </button>
            )}

            <button
              type="button"
              onClick={() => {
                onOpenChange(false)
                onOpenSettings()
              }}
              className="focus-ring type-compact-medium flex h-8 w-full items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2.5 text-[var(--text-secondary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <span className="inline-flex items-center gap-2">
                <SlidersHorizontal className="h-3.5 w-3.5" strokeWidth={1.65} />
                <span>{t('runner.popover.openSettings')}</span>
              </span>
            </button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )

  return typeof document !== 'undefined' ? createPortal(popoverTree, document.body) : popoverTree
}
