import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  CheckCircle2,
  ExternalLink,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import {
  Button,
  CapsuleBadge,
  CardDivider,
  ConfirmDialog,
  Dialog,
  EmptyState,
  Eyebrow,
  SettingCard,
  Tooltip,
  useToast,
} from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import {
  formatInvokeError,
  repoRemoteAdd,
  repoRemoteRemove,
  repoRemoteUpdate,
  type RemoteInfo,
  type RemoteProbeResult,
} from '@/lib/tauri'
import { cn } from '@/lib/utils'
import {
  normalizeRemoteUrlInput,
  suggestDefaultRemoteName,
  validateRemoteNameClient,
  validateRemoteUrlClient,
} from './remote-helpers'

type ViewMode = 'list' | 'add' | 'edit'

export interface RemoteConfigDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  repoPath: string | null
  repoName: string
  remotes: readonly RemoteInfo[]
  initialMode?: ViewMode
  initialRemoteName?: string | null
  onRefreshRemotes: () => Promise<void>
  onFetchRemote: (remoteName: string) => Promise<boolean>
  onProbeRemote: (
    urlOrName: string,
    repoPath?: string | null,
  ) => Promise<RemoteProbeResult | null>
  onOpenExternalUrl: (url: string) => void
}

/**
 * Mono 2.0 远程仓库配置弹窗（单层列表 ⇄ 内联增改表单，拒绝弹窗套弹窗；删除使用 ConfirmDialog）。
 */
export function RemoteConfigDialog({
  open,
  onOpenChange,
  repoPath,
  repoName,
  remotes,
  initialMode = 'list',
  initialRemoteName = null,
  onRefreshRemotes,
  onFetchRemote,
  onProbeRemote,
  onOpenExternalUrl,
}: RemoteConfigDialogProps) {
  const { t } = useI18n()
  const { toast } = useToast()
  const nameInputRef = useRef<HTMLInputElement>(null)

  const [mode, setMode] = useState<ViewMode>('list')
  const [editingOriginalName, setEditingOriginalName] = useState<string | null>(null)
  const [nameInput, setNameInput] = useState('')
  const [fetchUrlInput, setFetchUrlInput] = useState('')
  const [showSeparatePushUrl, setShowSeparatePushUrl] = useState(false)
  const [pushUrlInput, setPushUrlInput] = useState('')
  const [fetchAfterSave, setFetchAfterSave] = useState(true)

  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [testingListRemote, setTestingListRemote] = useState<string | null>(null)
  const [listProbeMap, setListProbeMap] = useState<
    Record<string, RemoteProbeResult | null>
  >({})
  const [testingForm, setTestingForm] = useState(false)
  const [formProbe, setFormProbe] = useState<RemoteProbeResult | null>(null)

  const [removeTarget, setRemoveTarget] = useState<RemoteInfo | null>(null)
  const [removing, setRemoving] = useState(false)

  const existingNames = useMemo(() => remotes.map((r) => r.name), [remotes])

  const enterAddMode = () => {
    setMode('add')
    setEditingOriginalName(null)
    setNameInput(suggestDefaultRemoteName(remotes))
    setFetchUrlInput('')
    setShowSeparatePushUrl(false)
    setPushUrlInput('')
    setFetchAfterSave(true)
    setFormError(null)
    setFormProbe(null)
  }

  const enterEditMode = (remote: RemoteInfo) => {
    setMode('edit')
    setEditingOriginalName(remote.name)
    setNameInput(remote.name)
    setFetchUrlInput(remote.fetchUrl)
    setShowSeparatePushUrl(Boolean(remote.pushUrl))
    setPushUrlInput(remote.pushUrl ?? '')
    setFetchAfterSave(false)
    setFormError(null)
    setFormProbe(null)
  }

  const wasOpenRef = useRef(false)

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false
      return
    }
    if (wasOpenRef.current) return
    wasOpenRef.current = true

    setFormError(null)
    setFormProbe(null)
    setListProbeMap({})
    setRemoveTarget(null)

    if (initialMode === 'edit' && initialRemoteName) {
      const target = remotes.find((r) => r.name === initialRemoteName)
      if (target) {
        setMode('edit')
        setEditingOriginalName(target.name)
        setNameInput(target.name)
        setFetchUrlInput(target.fetchUrl)
        setShowSeparatePushUrl(Boolean(target.pushUrl))
        setPushUrlInput(target.pushUrl ?? '')
        setFetchAfterSave(false)
        return
      }
    }

    if (initialMode === 'add') {
      setMode('add')
      setEditingOriginalName(null)
      setNameInput(suggestDefaultRemoteName(remotes))
      setFetchUrlInput('')
      setShowSeparatePushUrl(false)
      setPushUrlInput('')
      setFetchAfterSave(true)
      return
    }

    setMode('list')
    setEditingOriginalName(null)
  }, [initialMode, initialRemoteName, open, remotes])

  const nameValidation = useMemo(
    () =>
      validateRemoteNameClient(
        nameInput,
        existingNames,
        mode === 'edit' ? editingOriginalName : null,
      ),
    [editingOriginalName, existingNames, mode, nameInput],
  )

  const fetchUrlValidation = useMemo(
    () => validateRemoteUrlClient(fetchUrlInput),
    [fetchUrlInput],
  )

  const pushUrlValidation = useMemo(() => {
    if (!showSeparatePushUrl || !pushUrlInput.trim()) return { valid: true as const }
    return validateRemoteUrlClient(pushUrlInput)
  }, [pushUrlInput, showSeparatePushUrl])

  const nameErrorText = (() => {
    if (!nameInput.trim() || nameValidation.valid) return null
    switch (nameValidation.reason) {
      case 'chars':
        return t('remote.validation.nameChars')
      case 'syntax':
        return t('remote.validation.nameSyntax')
      case 'duplicate':
        return t('remote.validation.nameDuplicate', { name: nameInput.trim() })
      default:
        return t('remote.validation.nameEmpty')
    }
  })()

  const fetchUrlErrorText = (() => {
    if (!fetchUrlInput.trim() || fetchUrlValidation.valid) return null
    if (fetchUrlValidation.reason === 'unsafe') return t('remote.validation.urlUnsafe')
    if (fetchUrlValidation.reason === 'invalid') return t('remote.validation.urlInvalid')
    return t('remote.validation.urlEmpty')
  })()

  const pushUrlErrorText = (() => {
    if (!showSeparatePushUrl || !pushUrlInput.trim() || pushUrlValidation.valid) {
      return null
    }
    if (pushUrlValidation.reason === 'unsafe') return t('remote.validation.urlUnsafe')
    return t('remote.validation.urlInvalid')
  })()

  const canSaveForm =
    Boolean(repoPath) &&
    !submitting &&
    nameValidation.valid &&
    fetchUrlValidation.valid &&
    pushUrlValidation.valid

  const handleTestListRemote = async (remote: RemoteInfo) => {
    if (!repoPath || testingListRemote) return
    setTestingListRemote(remote.name)
    try {
      const result = await onProbeRemote(remote.name, repoPath)
      if (result) {
        setListProbeMap((prev) => ({ ...prev, [remote.name]: result }))
      }
    } finally {
      setTestingListRemote(null)
    }
  }

  const handleTestFormConnection = async () => {
    if (!fetchUrlValidation.valid || testingForm) return
    const targetUrl = normalizeRemoteUrlInput(fetchUrlInput)
    setTestingForm(true)
    setFormProbe(null)
    try {
      const result = await onProbeRemote(targetUrl, repoPath)
      if (result) {
        setFormProbe(result)
      }
    } finally {
      setTestingForm(false)
    }
  }

  const handleSaveForm = async () => {
    if (!repoPath || !canSaveForm) return
    const cleanName = nameInput.trim()
    const cleanFetchUrl = normalizeRemoteUrlInput(fetchUrlInput)
    const cleanPushUrl =
      showSeparatePushUrl && pushUrlInput.trim()
        ? normalizeRemoteUrlInput(pushUrlInput)
        : null

    setSubmitting(true)
    setFormError(null)
    try {
      if (mode === 'add') {
        const added = await repoRemoteAdd({
          path: repoPath,
          name: cleanName,
          url: cleanFetchUrl,
          pushUrl: cleanPushUrl,
          fetchAfter: false,
        })
        await onRefreshRemotes()
        toast({
          variant: 'success',
          title: t('remote.toast.added', { name: added.name }),
        })
        setMode('list')
        if (fetchAfterSave) {
          void onFetchRemote(added.name)
        }
      } else if (mode === 'edit' && editingOriginalName) {
        const updated = await repoRemoteUpdate({
          path: repoPath,
          oldName: editingOriginalName,
          newName: cleanName,
          fetchUrl: cleanFetchUrl,
          pushUrl: cleanPushUrl,
        })
        await onRefreshRemotes()
        toast({
          variant: 'success',
          title: t('remote.toast.updated', { name: updated.name }),
        })
        setMode('list')
      }
    } catch (err) {
      setFormError(formatInvokeError(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleConfirmRemove = async () => {
    if (!repoPath || !removeTarget || removing) return
    const name = removeTarget.name
    setRemoving(true)
    try {
      await repoRemoteRemove(repoPath, name)
      await onRefreshRemotes()
      toast({
        variant: 'success',
        title: t('remote.toast.removed', { name }),
      })
      setRemoveTarget(null)
    } catch (err) {
      toast({
        variant: 'danger',
        title: t('workspace.toast.operationFailed'),
        description: formatInvokeError(err),
      })
    } finally {
      setRemoving(false)
    }
  }

  const renderProbeHint = (probe: RemoteProbeResult) => {
    if (probe.reachable) {
      return (
        <div className="mt-2 flex items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--success-border)] bg-[var(--success-soft)] px-3 py-1.5 text-[var(--success)]">
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
          <span className="type-meta">
            {probe.defaultBranch
              ? t('remote.config.probeOkWithBranch', {
                  ms: probe.latencyMs,
                  branch: probe.defaultBranch,
                })
              : t('remote.config.probeOkEmpty', { ms: probe.latencyMs })}
          </span>
        </div>
      )
    }

    return (
      <div className="mt-2 space-y-0.5 rounded-[var(--radius-control)] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3 py-2">
        <p className="type-meta break-words text-[var(--danger)]">
          {probe.errorMessage ?? t('error.actionFailed')}
        </p>
        {probe.errorKind === 'host-key-unverified' && (
          <p className="type-meta text-[var(--text-secondary)]">
            {t('remote.error.hostKeyHint')}
          </p>
        )}
        {probe.errorKind === 'ssh-key-rejected' && (
          <p className="type-meta text-[var(--text-secondary)]">
            {t('remote.error.sshKeyHint')}
          </p>
        )}
      </div>
    )
  }

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next && (submitting || removing)) return
          onOpenChange(next)
        }}
        title={t('remote.config.title')}
        description={repoName}
        size="lg"
        initialFocusRef={mode === 'list' ? undefined : nameInputRef}
        footer={
          mode === 'list' ? (
            <>
              <Button
                variant="secondary"
                size="md"
                onClick={() => onOpenChange(false)}
              >
                {t('ui.closeDialog')}
              </Button>
              {remotes.length > 0 && (
                <Button
                  variant="primary"
                  size="md"
                  leftIcon={<Plus className="h-3.5 w-3.5" strokeWidth={1.75} />}
                  onClick={enterAddMode}
                >
                  {t('remote.config.addButton')}
                </Button>
              )}
            </>
          ) : (
            <>
              <Button
                variant="secondary"
                size="md"
                disabled={submitting}
                onClick={() => {
                  setMode('list')
                  setFormError(null)
                }}
              >
                {t('remote.config.backToList')}
              </Button>
              <Button
                variant="primary"
                size="md"
                isLoading={submitting}
                disabled={!canSaveForm}
                onClick={() => void handleSaveForm()}
              >
                {mode === 'add'
                  ? t('remote.config.saveAdd')
                  : t('remote.config.saveEdit')}
              </Button>
            </>
          )
        }
      >
        {mode === 'list' ? (
          remotes.length === 0 ? (
            <EmptyState
              variant="card"
              eyebrow="REMOTES"
              title={t('remote.config.emptyTitle')}
              description={t('remote.config.emptyDesc')}
              action={
                <Button
                  variant="primary"
                  size="md"
                  leftIcon={<Plus className="h-4 w-4" strokeWidth={1.75} />}
                  onClick={enterAddMode}
                >
                  {t('remote.config.emptyAction')}
                </Button>
              }
            />
          ) : (
            <SettingCard>
              {remotes.map((remote, index) => {
                const probe = listProbeMap[remote.name]
                const protocolText =
                  remote.protocol === 'file'
                    ? t('remote.protocol.local')
                    : remote.protocol.toUpperCase()

                return (
                  <div key={remote.name}>
                    {index > 0 && <CardDivider inset />}
                    <div className="px-5 py-3.5">
                      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="type-body-medium font-mono text-[var(--text-primary)]">
                              {remote.name}
                            </span>
                            {remote.isDefault && (
                              <CapsuleBadge variant="solid">
                                {t('shell.sidebar.remoteDefaultBadge')}
                              </CapsuleBadge>
                            )}
                            <CapsuleBadge variant="subtle" mono>
                              {protocolText}
                            </CapsuleBadge>
                            {remote.trackedBranchCount > 0 && (
                              <CapsuleBadge variant="muted" mono>
                                {t('remote.config.trackedBranches', {
                                  count: remote.trackedBranchCount,
                                })}
                              </CapsuleBadge>
                            )}
                          </div>

                          <p className="type-meta-mono break-all text-[var(--text-secondary)]">
                            {remote.fetchUrl}
                          </p>
                          {remote.pushUrl && (
                            <p className="type-meta-mono break-all text-[var(--text-tertiary)]">
                              {t('remote.config.pushUrlLabel')}: {remote.pushUrl}
                            </p>
                          )}
                        </div>

                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                          <Button
                            variant="ghost"
                            size="sm"
                            isLoading={testingListRemote === remote.name}
                            disabled={Boolean(testingListRemote)}
                            onClick={() => void handleTestListRemote(remote)}
                          >
                            {t('remote.config.testAction')}
                          </Button>
                          {remote.webUrl && (
                            <Tooltip
                              content={t('remote.config.openBrowserTooltip')}
                              side="top"
                            >
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                aria-label={t('remote.config.openBrowserTooltip')}
                                onClick={() => {
                                  if (remote.webUrl) {
                                    onOpenExternalUrl(remote.webUrl)
                                  }
                                }}
                              >
                                <ExternalLink
                                  className="h-3.5 w-3.5"
                                  strokeWidth={1.75}
                                />
                              </Button>
                            </Tooltip>
                          )}
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => enterEditMode(remote)}
                          >
                            {t('remote.config.editAction')}
                          </Button>
                          <Tooltip content={t('remote.config.removeTooltip')} side="top">
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={t('remote.config.removeTooltip')}
                              onClick={() => setRemoveTarget(remote)}
                              className="text-[var(--text-tertiary)] hover:text-[var(--danger)]"
                            >
                              <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                            </Button>
                          </Tooltip>
                        </div>
                      </div>

                      {probe && renderProbeHint(probe)}
                    </div>
                  </div>
                )
              })}
            </SettingCard>
          )
        ) : (
          <div className="space-y-4">
            <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] pb-3">
              <Button
                variant="ghost"
                size="sm"
                leftIcon={<ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.75} />}
                disabled={submitting}
                onClick={() => {
                  setMode('list')
                  setFormError(null)
                }}
              >
                {t('remote.config.backToList')}
              </Button>
              <span className="type-body-medium text-[var(--text-primary)]">
                {mode === 'add'
                  ? t('remote.config.addHeading')
                  : t('remote.config.editHeading', {
                      name: editingOriginalName ?? '',
                    })}
              </span>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="remote-config-name"
                className="type-compact-medium block text-[var(--text-secondary)]"
              >
                {t('remote.config.nameLabel')}
              </label>
              <input
                ref={nameInputRef}
                id="remote-config-name"
                type="text"
                value={nameInput}
                disabled={submitting}
                onChange={(event) => {
                  setNameInput(event.target.value)
                  setFormError(null)
                }}
                placeholder={t('remote.config.namePlaceholder')}
                className="type-body focus-ring h-9 w-full rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 font-mono text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-quaternary)] focus:border-[var(--border-hover)]"
              />
              {nameErrorText && (
                <p className="type-meta text-[var(--danger)]">{nameErrorText}</p>
              )}
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="remote-config-fetch-url"
                  className="type-compact-medium text-[var(--text-secondary)]"
                >
                  {t('remote.config.fetchUrlLabel')}
                </label>
                <button
                  type="button"
                  disabled={!fetchUrlValidation.valid || testingForm || submitting}
                  onClick={() => void handleTestFormConnection()}
                  className="focus-ring type-meta inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-xs)] px-1.5 py-0.5 text-[var(--text-secondary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <RefreshCw
                    className={cn('h-3 w-3', testingForm && 'animate-spin')}
                    strokeWidth={1.75}
                  />
                  <span>
                    {testingForm
                      ? t('remote.config.testingConnection')
                      : t('remote.config.testConnectionAction')}
                  </span>
                </button>
              </div>
              <input
                id="remote-config-fetch-url"
                type="text"
                value={fetchUrlInput}
                disabled={submitting}
                onChange={(event) => {
                  setFetchUrlInput(event.target.value)
                  setFormError(null)
                  setFormProbe(null)
                }}
                placeholder={t('remote.config.fetchUrlPlaceholder')}
                className="type-body focus-ring h-9 w-full rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 font-mono text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-quaternary)] focus:border-[var(--border-hover)]"
              />
              {fetchUrlErrorText && (
                <p className="type-meta text-[var(--danger)]">{fetchUrlErrorText}</p>
              )}
              {formProbe && renderProbeHint(formProbe)}
            </div>

            <div className="space-y-2.5">
              <label className="type-compact flex cursor-pointer items-center gap-2.5 text-[var(--text-primary)]">
                <input
                  type="checkbox"
                  checked={showSeparatePushUrl}
                  disabled={submitting}
                  onChange={(event) => setShowSeparatePushUrl(event.target.checked)}
                  className="h-4 w-4 shrink-0 cursor-pointer accent-[var(--accent)]"
                />
                <span>{t('remote.config.separatePushUrlLabel')}</span>
              </label>

              {showSeparatePushUrl && (
                <div className="space-y-1.5">
                  <label
                    htmlFor="remote-config-push-url"
                    className="type-compact-medium block text-[var(--text-secondary)]"
                  >
                    {t('remote.config.pushUrlInputLabel')}
                  </label>
                  <input
                    id="remote-config-push-url"
                    type="text"
                    value={pushUrlInput}
                    disabled={submitting}
                    onChange={(event) => {
                      setPushUrlInput(event.target.value)
                      setFormError(null)
                    }}
                    placeholder={t('remote.config.pushUrlPlaceholder')}
                    className="type-body focus-ring h-9 w-full rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 font-mono text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-quaternary)] focus:border-[var(--border-hover)]"
                  />
                  {pushUrlErrorText && (
                    <p className="type-meta text-[var(--danger)]">{pushUrlErrorText}</p>
                  )}
                </div>
              )}

              {mode === 'add' && (
                <label className="type-compact flex cursor-pointer items-center gap-2.5 text-[var(--text-primary)]">
                  <input
                    type="checkbox"
                    checked={fetchAfterSave}
                    disabled={submitting}
                    onChange={(event) => setFetchAfterSave(event.target.checked)}
                    className="h-4 w-4 shrink-0 cursor-pointer accent-[var(--accent)]"
                  />
                  <span>{t('remote.config.fetchAfterSaveLabel')}</span>
                </label>
              )}
            </div>

            {formError && (
              <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3.5 py-2.5">
                <Eyebrow className="text-[var(--danger)]">ERROR</Eyebrow>
                <p className="type-compact break-words text-[var(--text-primary)]">
                  {formError}
                </p>
              </div>
            )}
          </div>
        )}
      </Dialog>

      <ConfirmDialog
        open={removeTarget !== null}
        onOpenChange={(next) => {
          if (!next && !removing) setRemoveTarget(null)
        }}
        title={t('remote.config.removeTitle', {
          name: removeTarget?.name ?? '',
        })}
        description={
          removeTarget
            ? removeTarget.trackedBranchCount > 0
              ? `${t('remote.config.removeDesc')} ${t('remote.config.removeTrackedHint', {
                  count: removeTarget.trackedBranchCount,
                  name: removeTarget.name,
                })}`
              : t('remote.config.removeDesc')
            : ''
        }
        confirmText={t('remote.config.removeConfirm')}
        cancelText={t('ui.cancel')}
        destructive
        isLoading={removing}
        onConfirm={() => void handleConfirmRemove()}
      />
    </>
  )
}
