import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Button, Dialog, Select, Textarea, type SelectOption } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import type { BranchInfo, TagInfo } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { validateTagNameClient } from './tag-helpers'

const HEAD_OPTION_VALUE = '__HEAD__'

export interface CreateTagDialogRequest {
  initialName?: string
  target?: string
  targetLabel?: string
}

export interface CreateTagDialogProps {
  request: CreateTagDialogRequest | null
  tags: readonly TagInfo[]
  branches: readonly BranchInfo[]
  currentBranchLabel: string
  mutating: boolean
  onClose: () => void
  onSubmit: (params: {
    name: string
    target?: string
    message?: string
    pushAfter: boolean
  }) => Promise<boolean>
}

export function CreateTagDialog({
  request,
  tags,
  branches,
  currentBranchLabel,
  mutating,
  onClose,
  onSubmit,
}: CreateTagDialogProps) {
  const { t } = useI18n()
  const inputRef = useRef<HTMLInputElement>(null)
  const [name, setName] = useState('')
  const [target, setTarget] = useState(HEAD_OPTION_VALUE)
  const [message, setMessage] = useState('')
  const [pushAfter, setPushAfter] = useState(false)

  useEffect(() => {
    if (!request) return
    setName(request.initialName ?? '')
    setTarget(request.target?.trim() || HEAD_OPTION_VALUE)
    setMessage('')
    setPushAfter(false)
  }, [request])

  const targetOptions = useMemo<SelectOption[]>(() => {
    const options: SelectOption[] = [
      {
        value: HEAD_OPTION_VALUE,
        label: t('branch.create.startHeadOption', { label: currentBranchLabel || 'HEAD' }),
      },
    ]
    const seen = new Set<string>([HEAD_OPTION_VALUE])

    if (request?.target && !seen.has(request.target)) {
      const matchedBranch = branches.find((b) => !b.isRemote && b.name === request.target)
      if (!matchedBranch) {
        seen.add(request.target)
        options.push({
          value: request.target,
          label: request.targetLabel ?? request.target,
        })
      }
    }

    for (const branch of branches) {
      if (branch.isRemote || seen.has(branch.name)) continue
      seen.add(branch.name)
      options.push({
        value: branch.name,
        label: t('branch.create.startLocalOption', { name: branch.name }),
        description: branch.commitHash
          ? `${branch.commitHash} ${branch.commitSubject}`.trim()
          : undefined,
      })
    }

    return options
  }, [branches, currentBranchLabel, request?.target, request?.targetLabel, t])

  const trimmed = name.trim()
  const validation = validateTagNameClient(trimmed)
  const isDuplicate = tags.some((tag) => tag.name === trimmed)

  const validationText = (() => {
    if (!trimmed) return t('tag.validation.empty')
    if (!validation.valid) {
      return validation.reason === 'chars'
        ? t('tag.validation.chars')
        : t('tag.validation.syntax')
    }
    if (isDuplicate) return t('tag.validation.duplicate', { name: trimmed })
    return t('tag.validation.ok')
  })()

  const isError = trimmed.length > 0 && (!validation.valid || isDuplicate)
  const canSubmit = validation.valid && !isDuplicate && !mutating

  const handleSubmit = async () => {
    if (!canSubmit || !request) return
    const trimmedMessage = message.trim()
    const ok = await onSubmit({
      name: trimmed,
      target: target === HEAD_OPTION_VALUE ? undefined : target,
      message: trimmedMessage || undefined,
      pushAfter,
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

  return (
    <Dialog
      open={request !== null}
      onOpenChange={(next) => {
        if (!next && !mutating) onClose()
      }}
      title={t('tag.create.title')}
      size="md"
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
            {t('tag.create.submit')}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="space-y-1.5">
          <label
            htmlFor="create-tag-name"
            className="type-compact-medium block text-[var(--text-secondary)]"
          >
            {t('tag.create.nameLabel')}
          </label>
          <input
            ref={inputRef}
            id="create-tag-name"
            type="text"
            value={name}
            disabled={mutating}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder={t('tag.create.namePlaceholder')}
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

        <div className="space-y-1.5">
          <label className="type-compact-medium block text-[var(--text-secondary)]">
            {t('tag.create.targetLabel')}
          </label>
          <Select
            options={targetOptions}
            value={target}
            disabled={mutating}
            ariaLabel={t('tag.create.targetLabel')}
            onChange={setTarget}
          />
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="create-tag-message"
            className="type-compact-medium block text-[var(--text-secondary)]"
          >
            {t('tag.create.messageLabel')}
          </label>
          <Textarea
            id="create-tag-message"
            rows={3}
            value={message}
            disabled={mutating}
            onChange={(event) => setMessage(event.target.value)}
            placeholder={t('tag.create.messagePlaceholder')}
            className="min-h-[76px]"
          />
        </div>

        <label className="type-compact flex cursor-pointer items-center gap-2.5 text-[var(--text-primary)]">
          <input
            type="checkbox"
            checked={pushAfter}
            disabled={mutating}
            onChange={(event) => setPushAfter(event.target.checked)}
            className="focus-ring h-4 w-4 rounded-[var(--radius-2xs)] accent-[var(--accent)]"
          />
          <span>{t('tag.create.pushAfter')}</span>
        </label>
      </div>
    </Dialog>
  )
}

export interface DeleteTagDialogProps {
  tag: TagInfo | null
  mutating: boolean
  onClose: () => void
  onSubmit: (tag: TagInfo, deleteRemote: boolean) => Promise<boolean>
}

export function DeleteTagDialog({
  tag,
  mutating,
  onClose,
  onSubmit,
}: DeleteTagDialogProps) {
  const { t } = useI18n()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const lastTagRef = useRef<TagInfo | null>(null)
  if (tag) {
    lastTagRef.current = tag
  }
  const displayTag = tag ?? lastTagRef.current
  const [deleteRemote, setDeleteRemote] = useState(false)

  useEffect(() => {
    setDeleteRemote(false)
  }, [tag])

  return (
    <Dialog
      open={tag !== null}
      onOpenChange={(next) => {
        if (!next && !mutating) onClose()
      }}
      title={t('tag.delete.title')}
      size="sm"
      initialFocusRef={cancelRef}
      footer={
        <>
          <Button
            ref={cancelRef}
            variant="secondary"
            size="md"
            disabled={mutating}
            onClick={onClose}
          >
            {t('ui.cancel')}
          </Button>
          <Button
            variant="destructive"
            size="md"
            isLoading={mutating}
            disabled={!tag || mutating}
            onClick={() => {
              if (!tag) return
              void onSubmit(tag, deleteRemote).then((ok) => {
                if (ok) onClose()
              })
            }}
          >
            {deleteRemote ? t('tag.delete.confirmBoth') : t('tag.delete.confirmLocal')}
          </Button>
        </>
      }
    >
      {displayTag && (
        <div className="space-y-3.5">
          <p className="type-body text-[var(--text-secondary)]">
            {t('tag.delete.desc', {
              name: displayTag.name,
              hash: displayTag.shortHash || 'HEAD',
            })}
          </p>

          <label className="type-compact flex cursor-pointer items-center gap-2.5 text-[var(--text-primary)]">
            <input
              type="checkbox"
              checked={deleteRemote}
              disabled={mutating}
              onChange={(event) => setDeleteRemote(event.target.checked)}
              className="focus-ring h-4 w-4 rounded-[var(--radius-2xs)] accent-[var(--accent)]"
            />
            <span>{t('tag.delete.alsoDeleteRemote')}</span>
          </label>
        </div>
      )}
    </Dialog>
  )
}
