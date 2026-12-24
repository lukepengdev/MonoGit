import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Button, CapsuleBadge, Dialog, Eyebrow, Switch } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import type { RepoStatus, StashEntry, StashPushMode } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { validateBranchNameClient } from './branch-helpers'

export interface CreateStashDialogRequest {
  paths?: string[]
  defaultMode?: StashPushMode
}

export interface CreateStashDialogProps {
  request: CreateStashDialogRequest | null
  branchLabel: string
  status: RepoStatus | null
  mutating: boolean
  onClose: () => void
  onSubmit: (params: {
    message: string
    includeUntracked: boolean
    mode: StashPushMode
    paths?: string[]
  }) => Promise<boolean>
}

/**
 * 新建代码储藏弹窗（支持全工作区范围选择与单文件定向储藏）。
 */
export function CreateStashDialog({
  request,
  branchLabel,
  status,
  mutating,
  onClose,
  onSubmit,
}: CreateStashDialogProps) {
  const { t } = useI18n()
  const inputRef = useRef<HTMLInputElement>(null)
  const switchLabelId = useId()
  const lastRequestRef = useRef<CreateStashDialogRequest | null>(null)
  if (request) {
    lastRequestRef.current = request
  }
  const displayRequest = request ?? lastRequestRef.current

  const [message, setMessage] = useState('')
  const [includeUntracked, setIncludeUntracked] = useState(true)
  const [mode, setMode] = useState<StashPushMode>('all')

  const targetPaths = useMemo(
    () => (displayRequest?.paths ?? []).filter((path) => path.length > 0),
    [displayRequest?.paths],
  )
  const isSingleFile = targetPaths.length > 0

  const stagedCount = status?.staged.length ?? 0
  const unstagedFiles = useMemo(() => status?.unstaged ?? [], [status?.unstaged])
  const unresolvedCount = useMemo(
    () => unstagedFiles.filter((file) => file.status === 'U').length,
    [unstagedFiles],
  )
  const untrackedCount = useMemo(
    () => unstagedFiles.filter((file) => file.status === '?').length,
    [unstagedFiles],
  )
  const trackedUnstagedCount = unstagedFiles.length - untrackedCount
  const trackedTotalCount = stagedCount + trackedUnstagedCount
  const totalChanges = stagedCount + unstagedFiles.length

  useEffect(() => {
    if (!request) return
    setMessage('')
    setIncludeUntracked(true)
    setMode(request.defaultMode ?? 'all')
    const timer = window.setTimeout(() => {
      inputRef.current?.focus()
    }, 10)
    return () => {
      window.clearTimeout(timer)
    }
  }, [request])

  const effectiveMode: StashPushMode = isSingleFile || stagedCount === 0 ? 'all' : mode
  const hasConflicts = unresolvedCount > 0
  const hasStashableTarget = isSingleFile
    ? !hasConflicts && targetPaths.length > 0
    : !hasConflicts &&
      (effectiveMode === 'staged'
        ? stagedCount > 0
        : trackedTotalCount > 0 || (includeUntracked && untrackedCount > 0))

  const canSubmit = Boolean(request) && hasStashableTarget && !mutating

  const handleSubmit = async () => {
    if (!canSubmit) return
    const ok = await onSubmit({
      message: message.trim(),
      includeUntracked: isSingleFile ? true : effectiveMode === 'staged' ? false : includeUntracked,
      mode: effectiveMode,
      paths: isSingleFile ? targetPaths : undefined,
    })
    if (ok) {
      onClose()
    }
  }

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && canSubmit) {
      event.preventDefault()
      void handleSubmit()
    }
  }

  const scopeOptions: readonly { value: StashPushMode; label: string }[] = [
    { value: 'all', label: t('stash.create.scopeAll') },
    { value: 'keep-index', label: t('stash.create.scopeKeepIndex') },
    { value: 'staged', label: t('stash.create.scopeStaged') },
  ]

  return (
    <Dialog
      open={request !== null}
      onOpenChange={(next) => {
        if (!next && !mutating) onClose()
      }}
      title={isSingleFile ? t('stash.create.singleTitle') : t('stash.create.title')}
      size="sm"
      initialFocusRef={inputRef}
      footer={
        <>
          <Button variant="secondary" size="md" disabled={mutating} onClick={onClose}>
            {t('ui.cancel')}
          </Button>
          <Button
            variant="primary"
            size="md"
            isLoading={mutating}
            disabled={!canSubmit}
            onClick={() => void handleSubmit()}
          >
            {isSingleFile ? t('stash.create.submitSingle') : t('stash.create.submit')}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {isSingleFile ? (
          <div className="flex items-center justify-between gap-3 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] px-3.5 py-2.5">
            <span className="type-compact shrink-0 text-[var(--text-tertiary)]">
              {t('stash.create.targetFileLabel')}
            </span>
            <span className="type-meta-mono min-w-0 truncate text-right text-[var(--text-primary)]">
              {targetPaths.length === 1
                ? targetPaths[0]
                : t('stash.create.targetFilesCount', { count: targetPaths.length })}
            </span>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-3 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] px-3.5 py-2.5">
            <span className="type-meta-mono min-w-0 truncate text-[var(--text-primary)]">
              {t('stash.create.summaryOnBranch', {
                branch: branchLabel || 'HEAD',
                count: totalChanges,
              })}
            </span>
          </div>
        )}

        <div className="space-y-1.5">
          <label
            htmlFor="create-stash-message"
            className="type-compact-medium block text-[var(--text-secondary)]"
          >
            {t('stash.create.messageLabel')}
          </label>
          <input
            ref={inputRef}
            id="create-stash-message"
            type="text"
            value={message}
            disabled={mutating}
            onChange={(event) => setMessage(event.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder={t('stash.create.messagePlaceholder')}
            className="type-body focus-ring h-9 w-full rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)] focus:border-[var(--border-hover)]"
          />
        </div>

        {!isSingleFile && stagedCount > 0 && (
          <div className="space-y-1.5">
            <span className="type-compact-medium block text-[var(--text-secondary)]">
              {t('stash.create.scopeLabel')}
            </span>
            <div
              role="group"
              aria-label={t('stash.create.scopeLabel')}
              className="grid grid-cols-3 gap-1 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-1"
            >
              {scopeOptions.map((option) => {
                const active = effectiveMode === option.value
                return (
                  <button
                    key={option.value}
                    type="button"
                    disabled={mutating}
                    aria-pressed={active}
                    onClick={() => setMode(option.value)}
                    className={cn(
                      'type-compact focus-ring h-7 rounded-[var(--radius-sm)] border px-2 text-center cursor-pointer transition-[color,background-color,border-color] duration-150',
                      active
                        ? 'border-[var(--border)] bg-[var(--surface)] font-medium text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                        : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    {option.label}
                  </button>
                )
              })}
            </div>
          </div>
        )}

        {!isSingleFile && effectiveMode !== 'staged' && (
          <div className="flex items-center justify-between gap-3">
            <span id={switchLabelId} className="type-compact text-[var(--text-primary)]">
              {untrackedCount > 0
                ? t('stash.create.includeUntrackedCount', { count: untrackedCount })
                : t('stash.includeUntracked')}
            </span>
            <Switch
              checked={includeUntracked}
              disabled={mutating}
              onCheckedChange={setIncludeUntracked}
              aria-labelledby={switchLabelId}
            />
          </div>
        )}

        {hasConflicts && (
          <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-2.5">
            <Eyebrow className="text-[var(--warning)]">CONFLICT</Eyebrow>
            <p className="type-compact text-[var(--text-primary)]">
              {t('stash.create.conflictsWarning')}
            </p>
          </div>
        )}
      </div>
    </Dialog>
  )
}

export interface CreateBranchFromStashDialogProps {
  entry: StashEntry | null
  existingLocalBranches: readonly string[]
  mutating: boolean
  onClose: () => void
  onSubmit: (reference: string, branchName: string) => Promise<boolean>
}

/**
 * 从指定储藏创建新分支并应用弹出的弹窗（git stash branch）。
 */
export function CreateBranchFromStashDialog({
  entry,
  existingLocalBranches,
  mutating,
  onClose,
  onSubmit,
}: CreateBranchFromStashDialogProps) {
  const { t } = useI18n()
  const inputRef = useRef<HTMLInputElement>(null)
  const lastEntryRef = useRef<StashEntry | null>(null)
  if (entry) {
    lastEntryRef.current = entry
  }
  const displayEntry = entry ?? lastEntryRef.current

  const [name, setName] = useState('')

  useEffect(() => {
    if (!entry) return
    setName('')
    const timer = window.setTimeout(() => {
      inputRef.current?.focus()
    }, 10)
    return () => {
      window.clearTimeout(timer)
    }
  }, [entry])

  const trimmed = name.trim()
  const validation = validateBranchNameClient(trimmed)
  const isDuplicate = existingLocalBranches.includes(trimmed)

  const validationText = (() => {
    if (!trimmed) return t('branch.validation.empty')
    if (!validation.valid) {
      return validation.reason === 'chars'
        ? t('branch.validation.chars')
        : t('branch.validation.syntax')
    }
    if (isDuplicate) return t('branch.validation.duplicate', { name: trimmed })
    return t('branch.validation.ok')
  })()

  const isError = trimmed.length > 0 && (!validation.valid || isDuplicate)
  const canSubmit = Boolean(entry) && validation.valid && !isDuplicate && !mutating

  const handleSubmit = async () => {
    if (!entry || !canSubmit) return
    const ok = await onSubmit(entry.reference, trimmed)
    if (ok) {
      onClose()
    }
  }

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && canSubmit) {
      event.preventDefault()
      void handleSubmit()
    }
  }

  return (
    <Dialog
      open={entry !== null}
      onOpenChange={(next) => {
        if (!next && !mutating) onClose()
      }}
      title={t('stash.branch.title')}
      size="sm"
      initialFocusRef={inputRef}
      footer={
        <>
          <Button variant="secondary" size="md" disabled={mutating} onClick={onClose}>
            {t('ui.cancel')}
          </Button>
          <Button
            variant="primary"
            size="md"
            isLoading={mutating}
            disabled={!canSubmit}
            onClick={() => void handleSubmit()}
          >
            {t('stash.branch.submit')}
          </Button>
        </>
      }
    >
      {displayEntry && (
        <div className="space-y-4">
          <dl className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)]">
            <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
              <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                {t('stash.branch.stashLabel')}
              </dt>
              <dd className="flex min-w-0 items-center gap-2 text-right">
                <CapsuleBadge variant="subtle" mono className="shrink-0">
                  {displayEntry.reference}
                </CapsuleBadge>
                <span className="type-compact min-w-0 truncate text-[var(--text-primary)]">
                  {displayEntry.message}
                </span>
              </dd>
            </div>
            {displayEntry.branch && (
              <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
                <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                  {t('stash.branch.sourceBranchLabel')}
                </dt>
                <dd className="type-meta-mono min-w-0 truncate text-right text-[var(--text-primary)]">
                  {displayEntry.branch}
                </dd>
              </div>
            )}
          </dl>

          <div className="space-y-1.5">
            <label
              htmlFor="stash-branch-name"
              className="type-compact-medium block text-[var(--text-secondary)]"
            >
              {t('stash.branch.nameLabel')}
            </label>
            <input
              ref={inputRef}
              id="stash-branch-name"
              type="text"
              value={name}
              disabled={mutating}
              onChange={(event) => setName(event.target.value)}
              onKeyDown={handleInputKeyDown}
              placeholder={t('stash.branch.namePlaceholder')}
              className="type-body focus-ring h-9 w-full rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 font-mono text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-quaternary)] focus:border-[var(--border-hover)]"
            />
            <p
              className={cn(
                'type-meta',
                isError
                  ? 'text-[var(--danger)]'
                  : trimmed.length > 0
                    ? 'text-[var(--success)]'
                    : 'text-[var(--text-tertiary)]',
              )}
            >
              {validationText}
            </p>
          </div>
        </div>
      )}
    </Dialog>
  )
}
