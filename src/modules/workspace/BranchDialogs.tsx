import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Button, Dialog, Eyebrow, Select, type SelectOption } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import type { BranchInfo, MergeStrategy } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { deriveLocalNameFromRemote, validateBranchNameClient } from './branch-helpers'

const HEAD_OPTION_VALUE = '__HEAD__'

export interface CreateBranchDialogRequest {
  initialName?: string
  startPoint?: string
  startPointLabel?: string
  trackingRemoteBranch?: string | null
}

export interface MergeRequestTarget {
  kind: 'branch' | 'commit'
  ref: string
  displayName: string
  shortHash?: string
}

export interface CreateBranchDialogProps {
  request: CreateBranchDialogRequest | null
  branches: readonly BranchInfo[]
  currentBranchLabel: string
  mutating: boolean
  onClose: () => void
  onSubmit: (params: {
    name: string
    startPoint?: string
    checkout: boolean
    trackingRemoteBranch?: string | null
  }) => Promise<boolean>
}

export function CreateBranchDialog({
  request,
  branches,
  currentBranchLabel,
  mutating,
  onClose,
  onSubmit,
}: CreateBranchDialogProps) {
  const { t } = useI18n()
  const inputRef = useRef<HTMLInputElement>(null)
  const [name, setName] = useState('')
  const [startPoint, setStartPoint] = useState(HEAD_OPTION_VALUE)
  const [switchAfter, setSwitchAfter] = useState(true)

  const isTrackingRemote = Boolean(request?.trackingRemoteBranch)

  useEffect(() => {
    if (!request) return
    if (request.trackingRemoteBranch) {
      const remoteObj = branches.find(
        (b) => b.isRemote && b.name === request.trackingRemoteBranch,
      )
      setName(
        request.initialName ??
          deriveLocalNameFromRemote(request.trackingRemoteBranch, remoteObj?.remoteName),
      )
      setStartPoint(request.trackingRemoteBranch)
      setSwitchAfter(true)
    } else {
      setName(request.initialName ?? '')
      setStartPoint(request.startPoint?.trim() || HEAD_OPTION_VALUE)
      setSwitchAfter(true)
    }
  }, [branches, request])

  const startOptions = useMemo<SelectOption[]>(() => {
    const options: SelectOption[] = [
      {
        value: HEAD_OPTION_VALUE,
        label: t('branch.create.startHeadOption', { label: currentBranchLabel || 'HEAD' }),
      },
    ]
    const seen = new Set<string>([HEAD_OPTION_VALUE])

    if (request?.startPoint && !seen.has(request.startPoint)) {
      const matchedBranch = branches.find((b) => b.name === request.startPoint)
      if (!matchedBranch) {
        seen.add(request.startPoint)
        options.push({
          value: request.startPoint,
          label: request.startPointLabel ?? request.startPoint,
        })
      }
    }

    for (const branch of branches) {
      if (seen.has(branch.name)) continue
      seen.add(branch.name)
      options.push({
        value: branch.name,
        label: branch.isRemote
          ? t('branch.create.startRemoteOption', { name: branch.name })
          : t('branch.create.startLocalOption', { name: branch.name }),
        description: branch.commitHash ? `${branch.commitHash} ${branch.commitSubject}`.trim() : undefined,
      })
    }

    return options
  }, [branches, currentBranchLabel, request?.startPoint, request?.startPointLabel, t])

  const trimmed = name.trim()
  const validation = validateBranchNameClient(trimmed)
  const isDuplicate = branches.some((b) => !b.isRemote && b.name === trimmed)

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
  const canSubmit = validation.valid && !isDuplicate && !mutating

  const handleSubmit = async () => {
    if (!canSubmit || !request) return
    const ok = await onSubmit({
      name: trimmed,
      startPoint: startPoint === HEAD_OPTION_VALUE ? undefined : startPoint,
      checkout: isTrackingRemote ? true : switchAfter,
      trackingRemoteBranch: request.trackingRemoteBranch,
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
      title={
        isTrackingRemote
          ? t('branch.create.checkoutRemoteTitle')
          : t('branch.create.title')
      }
      size="md"
      initialFocusRef={inputRef}
      footer={
        <>
          <Button
            variant="secondary"
            size="md"
            disabled={mutating}
            onClick={onClose}
          >
            {t('ui.cancel')}
          </Button>
          <Button
            variant="primary"
            size="md"
            isLoading={mutating}
            disabled={!canSubmit}
            onClick={() => void handleSubmit()}
          >
            {isTrackingRemote
              ? t('branch.create.checkoutSubmit')
              : t('branch.create.submit')}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="space-y-1.5">
          <label
            htmlFor="create-branch-name"
            className="type-compact-medium block text-[var(--text-secondary)]"
          >
            {t('branch.create.nameLabel')}
          </label>
          <input
            ref={inputRef}
            id="create-branch-name"
            type="text"
            value={name}
            disabled={mutating}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder={t('branch.create.namePlaceholder')}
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

        {isTrackingRemote && request?.trackingRemoteBranch ? (
          <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--info-border)] bg-[var(--info-soft)] px-3.5 py-2.5">
            <Eyebrow className="text-[var(--info)]">TRACKING</Eyebrow>
            <p className="type-compact text-[var(--text-primary)]">
              {t('branch.create.trackingHint', {
                remote: request.trackingRemoteBranch,
              })}
            </p>
          </div>
        ) : (
          <>
            <div className="space-y-1.5">
              <label className="type-compact-medium block text-[var(--text-secondary)]">
                {t('branch.create.startPointLabel')}
              </label>
              <Select
                options={startOptions}
                value={startPoint}
                disabled={mutating}
                ariaLabel={t('branch.create.startPointLabel')}
                onChange={setStartPoint}
              />
            </div>

            <label className="type-compact flex cursor-pointer items-center gap-2.5 text-[var(--text-primary)]">
              <input
                type="checkbox"
                checked={switchAfter}
                disabled={mutating}
                onChange={(event) => setSwitchAfter(event.target.checked)}
                className="focus-ring h-4 w-4 rounded-[var(--radius-2xs)] accent-[var(--accent)]"
              />
              <span>{t('branch.create.switchAfter')}</span>
            </label>
          </>
        )}
      </div>
    </Dialog>
  )
}

export interface RenameBranchDialogProps {
  branch: BranchInfo | null
  branches: readonly BranchInfo[]
  mutating: boolean
  onClose: () => void
  onSubmit: (oldName: string, newName: string) => Promise<boolean>
}

export function RenameBranchDialog({
  branch,
  branches,
  mutating,
  onClose,
  onSubmit,
}: RenameBranchDialogProps) {
  const { t } = useI18n()
  const inputRef = useRef<HTMLInputElement>(null)
  const lastBranchRef = useRef<BranchInfo | null>(null)
  if (branch) {
    lastBranchRef.current = branch
  }
  const displayBranch = branch ?? lastBranchRef.current

  const [newName, setNewName] = useState('')

  useEffect(() => {
    if (!branch) return
    setNewName(branch.name)
    const timer = window.setTimeout(() => {
      inputRef.current?.select()
    }, 10)
    return () => window.clearTimeout(timer)
  }, [branch])

  const trimmed = newName.trim()
  const validation = validateBranchNameClient(trimmed)
  const isSame = Boolean(branch && trimmed === branch.name)
  const isDuplicate = Boolean(
    branch && trimmed !== branch.name && branches.some((b) => !b.isRemote && b.name === trimmed),
  )

  const validationText = (() => {
    if (!trimmed) return t('branch.validation.empty')
    if (isSame) return t('branch.validation.sameName')
    if (!validation.valid) {
      return validation.reason === 'chars'
        ? t('branch.validation.chars')
        : t('branch.validation.syntax')
    }
    if (isDuplicate) return t('branch.validation.duplicate', { name: trimmed })
    return t('branch.validation.ok')
  })()

  const isError = trimmed.length > 0 && !isSame && (!validation.valid || isDuplicate)
  const canSubmit = Boolean(branch) && validation.valid && !isSame && !isDuplicate && !mutating

  const handleSubmit = async () => {
    if (!branch || !canSubmit) return
    const ok = await onSubmit(branch.name, trimmed)
    if (ok) {
      onClose()
    }
  }

  return (
    <Dialog
      open={branch !== null}
      onOpenChange={(next) => {
        if (!next && !mutating) onClose()
      }}
      title={displayBranch ? t('branch.rename.title', { name: displayBranch.name }) : ''}
      size="sm"
      initialFocusRef={inputRef}
      footer={
        <>
          <Button
            variant="secondary"
            size="md"
            disabled={mutating}
            onClick={onClose}
          >
            {t('ui.cancel')}
          </Button>
          <Button
            variant="primary"
            size="md"
            isLoading={mutating}
            disabled={!canSubmit}
            onClick={() => void handleSubmit()}
          >
            {t('branch.rename.submit')}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="space-y-1.5">
          <label
            htmlFor="rename-branch-input"
            className="type-compact-medium block text-[var(--text-secondary)]"
          >
            {t('branch.rename.newNameLabel')}
          </label>
          <input
            ref={inputRef}
            id="rename-branch-input"
            type="text"
            value={newName}
            disabled={mutating}
            onChange={(event) => setNewName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && canSubmit) {
                event.preventDefault()
                void handleSubmit()
              }
            }}
            className="type-body focus-ring h-9 w-full rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 font-mono text-[var(--text-primary)] focus:border-[var(--border-hover)]"
          />
          <p
            className={cn(
              'type-meta',
              isError
                ? 'text-[var(--danger)]'
                : canSubmit
                  ? 'text-[var(--success)]'
                  : 'text-[var(--text-tertiary)]',
            )}
          >
            {validationText}
          </p>
        </div>

        {displayBranch?.upstream && (
          <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--info-border)] bg-[var(--info-soft)] px-3.5 py-2.5">
            <Eyebrow className="text-[var(--info)]">UPSTREAM</Eyebrow>
            <p className="type-compact text-[var(--text-primary)]">
              {t('branch.rename.upstreamWarning', { upstream: displayBranch.upstream })}
            </p>
          </div>
        )}
      </div>
    </Dialog>
  )
}

export interface DeleteBranchDialogProps {
  branch: BranchInfo | null
  mutating: boolean
  onClose: () => void
  onSubmit: (branch: BranchInfo, force: boolean) => Promise<boolean>
}

export function DeleteBranchDialog({
  branch,
  mutating,
  onClose,
  onSubmit,
}: DeleteBranchDialogProps) {
  const { t } = useI18n()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const lastBranchRef = useRef<BranchInfo | null>(null)
  if (branch) {
    lastBranchRef.current = branch
  }
  const displayBranch = branch ?? lastBranchRef.current
  const [forceChecked, setForceChecked] = useState(false)

  useEffect(() => {
    setForceChecked(false)
  }, [branch])

  const isRemote = Boolean(displayBranch?.isRemote)
  const needsForce = Boolean(displayBranch && !displayBranch.isRemote && !displayBranch.isMerged)
  const canConfirm = Boolean(branch) && !mutating && (!needsForce || forceChecked)

  const confirmText = isRemote
    ? t('branch.delete.confirmRemote')
    : needsForce
      ? t('branch.delete.confirmForce')
      : t('branch.delete.confirmLocal')

  return (
    <Dialog
      open={branch !== null}
      onOpenChange={(next) => {
        if (!next && !mutating) onClose()
      }}
      title={isRemote ? t('branch.delete.remoteTitle') : t('branch.delete.localTitle')}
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
            disabled={!canConfirm}
            onClick={() => {
              if (!branch) return
              void onSubmit(branch, needsForce ? forceChecked : false).then((ok) => {
                if (ok) onClose()
              })
            }}
          >
            {confirmText}
          </Button>
        </>
      }
    >
      {displayBranch && (
        <div className="space-y-3.5">
          <p className="type-body text-[var(--text-secondary)]">
            {displayBranch.isRemote
              ? t('branch.delete.remoteDesc', { name: displayBranch.name })
              : t('branch.delete.localDesc', {
                  name: displayBranch.name,
                  hash: displayBranch.commitHash || 'HEAD',
                })}
          </p>

          {!displayBranch.isRemote && displayBranch.isMerged && (
            <div className="rounded-[var(--radius-control)] border border-[var(--success-border)] bg-[var(--success-soft)] px-3.5 py-2.5">
              <p className="type-compact text-[var(--success)]">
                {t('branch.delete.mergedHint')}
              </p>
            </div>
          )}

          {needsForce && (
            <div className="space-y-2 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-3">
              <Eyebrow className="text-[var(--warning)]">UNMERGED</Eyebrow>
              <p className="type-compact text-[var(--text-primary)]">
                {t('branch.delete.unmergedWarning')}
              </p>
              <label className="type-compact-medium flex cursor-pointer items-center gap-2 pt-0.5 text-[var(--danger)]">
                <input
                  type="checkbox"
                  checked={forceChecked}
                  disabled={mutating}
                  onChange={(event) => setForceChecked(event.target.checked)}
                  className="focus-ring h-4 w-4 rounded-[var(--radius-2xs)] accent-[var(--danger)]"
                />
                <span>{t('branch.delete.forceLabel')}</span>
              </label>
            </div>
          )}
        </div>
      )}
    </Dialog>
  )
}

export interface MergeDialogProps {
  target: MergeRequestTarget | null
  targetBranchLabel: string
  isDetached: boolean
  dirtyCount: number
  mutating: boolean
  onClose: () => void
  onSubmit: (target: MergeRequestTarget, strategy: MergeStrategy) => Promise<boolean>
}

/**
 * 合并确认与策略选择弹窗（已确认决策 2）：
 * 复用 SyncConfirmDialog 的摘要表格 + 4 档合并策略单选 + 脏工作区/分离头预警。
 */
export function MergeDialog({
  target,
  targetBranchLabel,
  isDetached,
  dirtyCount,
  mutating,
  onClose,
  onSubmit,
}: MergeDialogProps) {
  const { t } = useI18n()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const lastTargetRef = useRef<MergeRequestTarget | null>(null)
  if (target) {
    lastTargetRef.current = target
  }
  const displayTarget = target ?? lastTargetRef.current
  const [strategy, setStrategy] = useState<MergeStrategy>('default')

  useEffect(() => {
    if (target) {
      setStrategy('default')
    }
  }, [target])

  const strategies: readonly {
    id: MergeStrategy
    title: string
    description: string
  }[] = [
    {
      id: 'default',
      title: t('branch.merge.strategyDefault'),
      description: t('branch.merge.strategyDefaultDesc'),
    },
    {
      id: 'no-ff',
      title: t('branch.merge.strategyNoFf'),
      description: t('branch.merge.strategyNoFfDesc'),
    },
    {
      id: 'ff-only',
      title: t('branch.merge.strategyFfOnly'),
      description: t('branch.merge.strategyFfOnlyDesc'),
    },
    {
      id: 'squash',
      title: t('branch.merge.strategySquash'),
      description: t('branch.merge.strategySquashDesc'),
    },
  ]

  const sourceValue = displayTarget
    ? displayTarget.shortHash && displayTarget.kind === 'branch'
      ? `${displayTarget.displayName} (${displayTarget.shortHash})`
      : displayTarget.displayName
    : ''

  const warningText = isDetached
    ? t('branch.merge.detachedWarning')
    : dirtyCount > 0
      ? t('branch.merge.dirtyWarning', { count: dirtyCount })
      : null

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(next) => {
        if (!next && !mutating) onClose()
      }}
      title={
        displayTarget
          ? displayTarget.kind === 'commit'
            ? t('branch.merge.commitTitle', { hash: displayTarget.displayName })
            : t('branch.merge.branchTitle', { name: displayTarget.displayName })
          : ''
      }
      size="md"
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
            variant="primary"
            size="md"
            isLoading={mutating}
            disabled={!target || isDetached}
            onClick={() => {
              if (!target) return
              void onSubmit(target, strategy).then((ok) => {
                if (ok) onClose()
              })
            }}
          >
            {t('branch.mergeConfirmAction')}
          </Button>
        </>
      }
    >
      {displayTarget && (
        <div className="space-y-4">
          <dl className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)]">
            <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
              <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                {t('branch.merge.sourceLabel')}
              </dt>
              <dd className="type-meta-mono min-w-0 break-words text-right text-[var(--text-primary)]">
                {sourceValue}
              </dd>
            </div>
            <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
              <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                {t('branch.merge.targetLabel')}
              </dt>
              <dd className="type-meta-mono min-w-0 break-words text-right text-[var(--text-primary)]">
                {targetBranchLabel}
              </dd>
            </div>
            <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
              <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                {t('branch.merge.workspaceLabel')}
              </dt>
              <dd
                className={cn(
                  'type-compact-medium min-w-0 text-right',
                  dirtyCount > 0 ? 'text-[var(--warning)]' : 'text-[var(--success)]',
                )}
              >
                {dirtyCount > 0
                  ? t('branch.merge.workspaceDirty', { count: dirtyCount })
                  : t('branch.merge.workspaceClean')}
              </dd>
            </div>
          </dl>

          <div className="space-y-2">
            <span className="type-compact-medium block text-[var(--text-secondary)]">
              {t('branch.merge.strategyLabel')}
            </span>
            <div role="radiogroup" aria-label={t('branch.merge.strategyLabel')} className="space-y-1.5">
              {strategies.map((item) => {
                const selected = strategy === item.id
                return (
                  <label
                    key={item.id}
                    className={cn(
                      'flex cursor-pointer items-start gap-2.5 rounded-[var(--radius-control)] border px-3 py-2.5 transition-[background-color,border-color] duration-150',
                      selected
                        ? 'border-[var(--border-hover)] bg-[var(--surface-hover)]'
                        : 'border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-hover)]',
                    )}
                  >
                    <input
                      type="radio"
                      name="merge-strategy"
                      value={item.id}
                      checked={selected}
                      disabled={mutating}
                      onChange={() => setStrategy(item.id)}
                      className="focus-ring mt-0.5 h-4 w-4 shrink-0 accent-[var(--accent)]"
                    />
                    <span className="min-w-0">
                      <span className="type-compact-medium block text-[var(--text-primary)]">
                        {item.title}
                      </span>
                      <span className="type-meta block text-[var(--text-tertiary)]">
                        {item.description}
                      </span>
                    </span>
                  </label>
                )
              })}
            </div>
          </div>

          {warningText && (
            <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-2.5">
              <Eyebrow className="text-[var(--warning)]">NOTE</Eyebrow>
              <p className="type-compact text-[var(--text-primary)]">{warningText}</p>
            </div>
          )}
        </div>
      )}
    </Dialog>
  )
}

export type SwitchBranchDialogRequest =
  | { kind: 'checkout'; branch: BranchInfo }
  | { kind: 'worktree'; branch: BranchInfo; worktreePath: string }

export interface SwitchBranchDialogProps {
  request: SwitchBranchDialogRequest | null
  currentBranchLabel: string
  isDetached: boolean
  dirtyCount: number
  isMerging: boolean
  mutating: boolean
  onClose: () => void
  onConfirm: (request: SwitchBranchDialogRequest) => Promise<boolean>
}

/**
 * 切换本地分支或跳转对应 Worktree 的二次确认弹窗（MW-L3）：
 * 默认焦点落在取消按钮，明确告知本地磁盘文件或工作树上下文的切换影响。
 */
export function SwitchBranchDialog({
  request,
  currentBranchLabel,
  isDetached,
  dirtyCount,
  isMerging,
  mutating,
  onClose,
  onConfirm,
}: SwitchBranchDialogProps) {
  const { t } = useI18n()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const lastRequestRef = useRef<SwitchBranchDialogRequest | null>(null)
  if (request) {
    lastRequestRef.current = request
  }
  const displayRequest = request ?? lastRequestRef.current
  const isWorktree = displayRequest?.kind === 'worktree'
  const targetBranch = displayRequest?.branch

  const currentDisplay = isDetached
    ? `${currentBranchLabel || 'HEAD'} (${t('branch.detachedLabel')})`
    : currentBranchLabel || 'HEAD'

  const targetDisplay = targetBranch
    ? targetBranch.commitHash
      ? `${targetBranch.name} (${targetBranch.commitHash})`
      : targetBranch.name
    : ''

  const warningText = isMerging
    ? t('branch.switch.mergingWarning')
    : dirtyCount > 0
      ? t('branch.switch.dirtyWarning', { count: dirtyCount })
      : null

  return (
    <Dialog
      open={request !== null}
      onOpenChange={(next) => {
        if (!next && !mutating) onClose()
      }}
      title={
        displayRequest
          ? isWorktree
            ? t('branch.switch.worktreeTitle', { name: displayRequest.branch.name })
            : t('branch.switch.title', { name: displayRequest.branch.name })
          : ''
      }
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
            variant="primary"
            size="md"
            isLoading={mutating}
            disabled={!request}
            onClick={() => {
              if (!request) return
              void onConfirm(request).then((ok) => {
                if (ok) onClose()
              })
            }}
          >
            {isWorktree
              ? t('branch.switch.confirmWorktreeAction')
              : t('branch.switch.confirmAction')}
          </Button>
        </>
      }
    >
      {displayRequest && targetBranch && (
        <div className="space-y-3.5">
          {displayRequest.kind === 'worktree' ? (
            <>
              <dl className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)]">
                <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
                  <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                    {t('branch.switch.targetLabel')}
                  </dt>
                  <dd className="type-meta-mono min-w-0 break-words text-right text-[var(--text-primary)]">
                    {targetDisplay}
                  </dd>
                </div>
                <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
                  <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                    {t('branch.switch.worktreePathLabel')}
                  </dt>
                  <dd className="type-meta-mono min-w-0 break-all text-right text-[var(--text-primary)]">
                    {displayRequest.worktreePath}
                  </dd>
                </div>
              </dl>

              <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--info-border)] bg-[var(--info-soft)] px-3.5 py-2.5">
                <Eyebrow className="text-[var(--info)]">WORKTREE</Eyebrow>
                <p className="type-compact text-[var(--text-primary)]">
                  {t('branch.switch.worktreeNote')}
                </p>
              </div>
            </>
          ) : (
            <>
              <dl className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)]">
                <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
                  <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                    {t('branch.switch.currentLabel')}
                  </dt>
                  <dd className="type-meta-mono min-w-0 break-words text-right text-[var(--text-primary)]">
                    {currentDisplay}
                  </dd>
                </div>
                <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
                  <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                    {t('branch.switch.targetLabel')}
                  </dt>
                  <dd className="type-meta-mono min-w-0 break-words text-right text-[var(--text-primary)]">
                    {targetDisplay}
                  </dd>
                </div>
                {targetBranch.commitSubject && (
                  <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
                    <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                      {t('branch.switch.latestCommitLabel')}
                    </dt>
                    <dd className="type-compact min-w-0 break-words text-right text-[var(--text-secondary)]">
                      {targetBranch.commitSubject}
                    </dd>
                  </div>
                )}
                <div className="flex items-start justify-between gap-4 px-3.5 py-2.5">
                  <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
                    {t('branch.merge.workspaceLabel')}
                  </dt>
                  <dd
                    className={cn(
                      'type-compact-medium min-w-0 text-right',
                      dirtyCount > 0 ? 'text-[var(--warning)]' : 'text-[var(--success)]',
                    )}
                  >
                    {dirtyCount > 0
                      ? t('branch.merge.workspaceDirty', { count: dirtyCount })
                      : t('branch.merge.workspaceClean')}
                  </dd>
                </div>
              </dl>

              <p className="type-compact text-[var(--text-secondary)]">
                {t('branch.switch.diskNote')}
              </p>

              {warningText && (
                <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-2.5">
                  <Eyebrow className="text-[var(--warning)]">NOTE</Eyebrow>
                  <p className="type-compact text-[var(--text-primary)]">{warningText}</p>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </Dialog>
  )
}
