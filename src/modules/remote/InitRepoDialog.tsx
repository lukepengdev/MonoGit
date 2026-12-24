import { useEffect, useMemo, useRef, useState } from 'react'
import { FolderGit2, FolderOpen } from 'lucide-react'
import {
  Button,
  CapsuleBadge,
  Dialog,
  Eyebrow,
  Select,
  Switch,
  type CapsuleBadgeVariant,
  type SelectOption,
} from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import {
  formatInvokeError,
  openDirectoryDialog,
  repoInit,
  repoInitCheckPath,
  type GitignoreTemplateId,
  type InitPathCheck,
  type RepoGroupRecord,
  type RepoRecord,
} from '@/lib/tauri'
import { cn } from '@/lib/utils'
import {
  DEFAULT_INIT_BRANCHES,
  GITIGNORE_TEMPLATE_IDS,
  buildInitPreviewSummary,
  canSubmitInitRepo,
  validateInitBranchName,
} from '@/modules/workspace/init-ignore-helpers'
import { isAuthorIdentityErrorMessage } from '@/modules/workspace/repo-config-helpers'

const UNGROUPED_GROUP_VALUE = '__UNGROUPED__'

type BranchPreset = 'main' | 'master' | 'custom'

export interface InitRepoDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  groups: readonly RepoGroupRecord[]
  initialPath?: string | null
  initialGroupId?: string | null
  openTabAfterInit?: boolean
  fromNonGitFallback?: boolean
  onInitialized: (repo: RepoRecord, openImmediately: boolean) => void
  onOpenExistingRepo: (repoId: string) => void
  onAddExistingRepo: (path: string, groupId: string | null, openTab: boolean) => Promise<void>
  onOpenGlobalGitConfig?: () => void
}

const TEMPLATE_LABEL_KEYS: Record<
  GitignoreTemplateId,
  | 'initRepo.template.none'
  | 'initRepo.template.node'
  | 'initRepo.template.rust'
  | 'initRepo.template.python'
  | 'initRepo.template.swift'
  | 'initRepo.template.macos'
> = {
  none: 'initRepo.template.none',
  node: 'initRepo.template.node',
  rust: 'initRepo.template.rust',
  python: 'initRepo.template.python',
  swift: 'initRepo.template.swift',
  macos: 'initRepo.template.macos',
}

/**
 * Mono 2.0 初始化新 Git 仓库弹窗（M06）：
 * - 支持目录选择与实时预检（空目录 / 既有文件数 / 已含 .git 拦截并引导直加）；
 * - 当「添加本地仓库」选中非 Git 目录时平滑携路径唤起并展示 `NOT A GIT REPOSITORY` 提示；
 * - 支持默认分支、内置 .gitignore 模板、初始 README.md 与初始提交选项。
 */
export function InitRepoDialog({
  open,
  onOpenChange,
  groups,
  initialPath = null,
  initialGroupId = null,
  openTabAfterInit = true,
  fromNonGitFallback = false,
  onInitialized,
  onOpenExistingRepo,
  onAddExistingRepo,
  onOpenGlobalGitConfig,
}: InitRepoDialogProps) {
  const { t } = useI18n()
  const pathInputRef = useRef<HTMLInputElement>(null)
  const customBranchInputRef = useRef<HTMLInputElement>(null)
  const checkSeqRef = useRef(0)

  const [dirPath, setDirPath] = useState('')
  const [pathCheck, setPathCheck] = useState<InitPathCheck | null>(null)
  const [checkingPath, setCheckingPath] = useState(false)
  const [branchPreset, setBranchPreset] = useState<BranchPreset>('main')
  const [customBranch, setCustomBranch] = useState('')
  const [template, setTemplate] = useState<GitignoreTemplateId>('none')
  const [selectedGroupId, setSelectedGroupId] = useState(UNGROUPED_GROUP_VALUE)
  const [createReadme, setCreateReadme] = useState(true)
  const [initialCommit, setInitialCommit] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [addingExisting, setAddingExisting] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setDirPath(initialPath?.trim() ?? '')
    setPathCheck(null)
    setCheckingPath(Boolean(initialPath?.trim()))
    setBranchPreset('main')
    setCustomBranch('')
    setTemplate('none')
    setSelectedGroupId(initialGroupId?.trim() ? initialGroupId : UNGROUPED_GROUP_VALUE)
    setCreateReadme(true)
    setInitialCommit(true)
    setSubmitting(false)
    setAddingExisting(false)
    setErrorMessage(null)
  }, [initialGroupId, initialPath, open])

  // 目录路径实时防抖预检
  useEffect(() => {
    if (!open) return
    const trimmed = dirPath.trim()
    if (!trimmed) {
      checkSeqRef.current += 1
      setPathCheck(null)
      setCheckingPath(false)
      return
    }

    const seq = ++checkSeqRef.current
    setCheckingPath(true)
    const delay = trimmed === (initialPath?.trim() ?? '') ? 0 : 180
    const timer = window.setTimeout(() => {
      void repoInitCheckPath(trimmed)
        .then((res) => {
          if (checkSeqRef.current === seq) {
            setPathCheck(res)
          }
        })
        .catch(() => {
          if (checkSeqRef.current === seq) {
            setPathCheck(null)
          }
        })
        .finally(() => {
          if (checkSeqRef.current === seq) {
            setCheckingPath(false)
          }
        })
    }, delay)

    return () => {
      window.clearTimeout(timer)
    }
  }, [dirPath, initialPath, open])

  const effectiveBranch = branchPreset === 'custom' ? customBranch : branchPreset
  const branchValidation = useMemo(
    () => validateInitBranchName(effectiveBranch),
    [effectiveBranch],
  )

  const templateOptions = useMemo<SelectOption[]>(
    () =>
      GITIGNORE_TEMPLATE_IDS.map((id) => ({
        value: id,
        label: t(TEMPLATE_LABEL_KEYS[id]),
      })),
    [t],
  )

  const groupOptions = useMemo<SelectOption[]>(
    () => [
      { value: UNGROUPED_GROUP_VALUE, label: t('remote.clone.ungroupedOption') },
      ...groups.map((g) => ({ value: g.id, label: g.name })),
    ],
    [groups, t],
  )

  const isAlreadyGit = pathCheck?.status === 'already-git'

  const canSubmit = canSubmitInitRepo({
    path: dirPath,
    pathCheck,
    checkingPath,
    branchName: effectiveBranch,
    submitting: submitting || addingExisting,
  })

  const statusBadge = useMemo<{ variant: CapsuleBadgeVariant; text: string } | null>(() => {
    if (!pathCheck) return null
    switch (pathCheck.status) {
      case 'empty':
        return { variant: 'success', text: t('initRepo.status.empty') }
      case 'existing-files':
        return {
          variant: 'info',
          text: t('initRepo.status.existingFiles', { count: pathCheck.fileCount }),
        }
      case 'already-git':
        return { variant: 'danger', text: t('initRepo.status.alreadyGit') }
      case 'not-found':
        return { variant: 'warning', text: t('initRepo.status.notFound') }
      case 'not-a-dir':
        return { variant: 'danger', text: t('initRepo.status.notADir') }
      default:
        return { variant: 'danger', text: t('initRepo.status.invalid') }
    }
  }, [pathCheck, t])

  const previewSummary = useMemo(
    () =>
      buildInitPreviewSummary({
        branchName: effectiveBranch,
        template,
        templateLabel: t(TEMPLATE_LABEL_KEYS[template]),
        createReadme,
        hasExistingGitignore: Boolean(pathCheck?.hasGitignore),
        hasExistingReadme: Boolean(pathCheck?.hasReadme),
        appendTag: t('initRepo.appendTag'),
      }),
    [
      createReadme,
      effectiveBranch,
      pathCheck?.hasGitignore,
      pathCheck?.hasReadme,
      t,
      template,
    ],
  )

  const handlePickDir = async () => {
    const picked = await openDirectoryDialog(t('initRepo.pickDirTitle'))
    if (picked) {
      setDirPath(picked)
      setErrorMessage(null)
    }
  }

  const handleSubmit = async () => {
    if (!canSubmit) return
    setSubmitting(true)
    setErrorMessage(null)
    try {
      const created = await repoInit({
        path: pathCheck?.path || dirPath.trim(),
        defaultBranch: effectiveBranch.trim(),
        gitignoreTemplate: template,
        createReadme,
        initialCommit,
        groupId: selectedGroupId === UNGROUPED_GROUP_VALUE ? null : selectedGroupId,
      })
      onOpenChange(false)
      onInitialized(created, openTabAfterInit)
    } catch (err) {
      setErrorMessage(formatInvokeError(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleAddOrOpenExisting = async () => {
    if (!pathCheck || pathCheck.status !== 'already-git') return
    if (pathCheck.existingRepoId) {
      onOpenChange(false)
      onOpenExistingRepo(pathCheck.existingRepoId)
      return
    }
    setAddingExisting(true)
    setErrorMessage(null)
    try {
      await onAddExistingRepo(
        pathCheck.path || dirPath.trim(),
        selectedGroupId === UNGROUPED_GROUP_VALUE ? null : selectedGroupId,
        openTabAfterInit,
      )
      onOpenChange(false)
    } catch (err) {
      setErrorMessage(formatInvokeError(err))
    } finally {
      setAddingExisting(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && (submitting || addingExisting)) return
        onOpenChange(next)
      }}
      title={t('initRepo.title')}
      description={t('initRepo.description')}
      size="md"
      initialFocusRef={pathInputRef}
      footer={
        <>
          <Button
            variant="secondary"
            size="md"
            disabled={submitting || addingExisting}
            onClick={() => onOpenChange(false)}
          >
            {t('ui.cancel')}
          </Button>
          <Button
            variant="primary"
            size="md"
            isLoading={submitting}
            disabled={!canSubmit}
            leftIcon={<FolderGit2 className="h-3.5 w-3.5" strokeWidth={1.75} />}
            onClick={() => void handleSubmit()}
          >
            {openTabAfterInit ? t('initRepo.submit') : t('initRepo.submitAddOnly')}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {fromNonGitFallback &&
          !isAlreadyGit &&
          dirPath.trim() === (initialPath?.trim() ?? '') && (
          <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--info-border)] bg-[var(--info-soft)] px-3.5 py-2.5">
            <Eyebrow className="text-[var(--info)]">NOT A GIT REPOSITORY</Eyebrow>
            <p className="type-compact text-[var(--text-primary)]">
              {t('initRepo.fallbackNotice')}
            </p>
          </div>
        )}

        {/* 目标目录与实时目录状态 */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="init-repo-path"
              className="type-compact-medium text-[var(--text-secondary)]"
            >
              {t('initRepo.pathLabel')}
            </label>
            {statusBadge && (
              <CapsuleBadge variant={statusBadge.variant} mono={pathCheck?.status === 'existing-files'}>
                {statusBadge.text}
              </CapsuleBadge>
            )}
          </div>
          <div className="flex items-center gap-2">
            <input
              ref={pathInputRef}
              id="init-repo-path"
              type="text"
              value={dirPath}
              onChange={(event) => {
                setDirPath(event.target.value)
                setErrorMessage(null)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && canSubmit) {
                  event.preventDefault()
                  void handleSubmit()
                }
              }}
              placeholder={t('initRepo.pathPlaceholder')}
              spellCheck={false}
              autoComplete="off"
              className="type-body focus-ring h-9 min-w-0 flex-1 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 font-mono text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-quaternary)] transition-[border-color] duration-150 focus:border-[var(--border-hover)]"
            />
            <Button
              type="button"
              variant="secondary"
              size="md"
              disabled={submitting || addingExisting}
              leftIcon={<FolderOpen className="h-3.5 w-3.5" strokeWidth={1.75} />}
              onClick={() => void handlePickDir()}
              className="shrink-0"
            >
              {t('initRepo.pickDirButton')}
            </Button>
          </div>
        </div>

        {isAlreadyGit ? (
          <div className="flex flex-col gap-2.5 rounded-[var(--radius-control)] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 space-y-0.5">
              <Eyebrow className="text-[var(--danger)]">ALREADY A GIT REPOSITORY</Eyebrow>
              <p className="type-compact text-[var(--text-primary)]">
                {t('initRepo.alreadyGitNotice')}
              </p>
            </div>
            <Button
              type="button"
              variant="primary"
              size="sm"
              isLoading={addingExisting}
              onClick={() => void handleAddOrOpenExisting()}
              className="shrink-0 self-start sm:self-center"
            >
              {pathCheck?.existingRepoId
                ? t('initRepo.openExistingAction')
                : t('initRepo.addExistingAction')}
            </Button>
          </div>
        ) : (
          <>
            {/* 默认分支与 .gitignore 预设模板 */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <span className="type-compact-medium block text-[var(--text-secondary)]">
                  {t('initRepo.branchLabel')}
                </span>
                <div
                  role="group"
                  aria-label={t('initRepo.branchLabel')}
                  className="grid h-9 grid-cols-3 gap-0.5 rounded-[var(--radius-pill)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-[3px]"
                >
                  {DEFAULT_INIT_BRANCHES.map((branch) => {
                    const active = branchPreset === branch
                    return (
                      <button
                        key={branch}
                        type="button"
                        aria-pressed={active}
                        onClick={() => {
                          setBranchPreset(branch)
                          setErrorMessage(null)
                        }}
                        className={cn(
                          'focus-ring type-meta-mono flex h-full cursor-pointer items-center justify-center rounded-[var(--radius-pill)] border px-2 transition-[color,background-color,border-color] duration-150',
                          active
                            ? 'border-[var(--border-hover)] bg-[var(--surface)] font-medium text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                            : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                        )}
                      >
                        {branch}
                      </button>
                    )
                  })}
                  <button
                    type="button"
                    aria-pressed={branchPreset === 'custom'}
                    onClick={() => {
                      setBranchPreset('custom')
                      setErrorMessage(null)
                      window.setTimeout(() => customBranchInputRef.current?.focus(), 0)
                    }}
                    className={cn(
                      'focus-ring type-meta flex h-full cursor-pointer items-center justify-center rounded-[var(--radius-pill)] border px-2 transition-[color,background-color,border-color] duration-150',
                      branchPreset === 'custom'
                        ? 'border-[var(--border-hover)] bg-[var(--surface)] font-medium text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                        : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    {t('initRepo.branchCustom')}
                  </button>
                </div>
              </div>

              <div className="space-y-1.5">
                <span className="type-compact-medium block text-[var(--text-secondary)]">
                  {t('initRepo.templateLabel')}
                </span>
                <Select
                  options={templateOptions}
                  value={template}
                  ariaLabel={t('initRepo.templateLabel')}
                  disabled={submitting}
                  onChange={(val) => setTemplate(val as GitignoreTemplateId)}
                />
              </div>
            </div>

            {branchPreset === 'custom' && (
              <div className="space-y-1">
                <input
                  ref={customBranchInputRef}
                  type="text"
                  value={customBranch}
                  aria-label={t('initRepo.branchCustomPlaceholder')}
                  placeholder={t('initRepo.branchCustomPlaceholder')}
                  onChange={(event) => {
                    setCustomBranch(event.target.value)
                    setErrorMessage(null)
                  }}
                  spellCheck={false}
                  autoComplete="off"
                  className="type-body focus-ring h-9 w-full rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 font-mono text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-quaternary)] transition-[border-color] duration-150 focus:border-[var(--border-hover)]"
                />
                {customBranch.trim().length > 0 && !branchValidation.valid && (
                  <p className="type-meta text-[var(--danger)]">{t('initRepo.branchInvalid')}</p>
                )}
              </div>
            )}

            {groups.length > 0 && (
              <div className="space-y-1.5">
                <span className="type-compact-medium block text-[var(--text-secondary)]">
                  {t('initRepo.groupLabel')}
                </span>
                <Select
                  options={groupOptions}
                  value={selectedGroupId}
                  ariaLabel={t('initRepo.groupLabel')}
                  disabled={submitting}
                  onChange={setSelectedGroupId}
                />
              </div>
            )}

            {/* 初始文件与初始提交开关 + 生成项预览 */}
            <div className="space-y-3 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-3.5">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <span className="type-compact text-[var(--text-primary)]">
                    {t('initRepo.createReadmeLabel')}
                  </span>
                  {pathCheck?.hasReadme && createReadme && (
                    <p className="type-meta text-[var(--text-tertiary)]">
                      {t('initRepo.readmeExistsHint')}
                    </p>
                  )}
                </div>
                <Switch
                  checked={createReadme}
                  aria-label={t('initRepo.createReadmeLabel')}
                  disabled={submitting}
                  onCheckedChange={setCreateReadme}
                />
              </div>

              <div className="flex items-center justify-between gap-3">
                <span className="type-compact text-[var(--text-primary)]">
                  {t('initRepo.initialCommitLabel')}
                </span>
                <Switch
                  checked={initialCommit}
                  aria-label={t('initRepo.initialCommitLabel')}
                  disabled={submitting}
                  onCheckedChange={setInitialCommit}
                />
              </div>

              <div className="type-meta-mono border-t border-[var(--border-subtle)] pt-2.5 text-[var(--text-tertiary)] [overflow-wrap:anywhere]">
                <span>{t('initRepo.previewPrefix')}</span>
                <span className="text-[var(--text-secondary)]">{previewSummary}</span>
              </div>
            </div>
          </>
        )}

        {errorMessage && (
          <div className="space-y-2 rounded-[var(--radius-control)] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3.5 py-2.5">
            <Eyebrow className="text-[var(--danger)]">ERROR</Eyebrow>
            <p className="type-compact text-[var(--text-primary)]">{errorMessage}</p>
            {onOpenGlobalGitConfig && isAuthorIdentityErrorMessage(errorMessage) && (
              <div>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setErrorMessage(null)
                    onOpenGlobalGitConfig()
                  }}
                >
                  {t('repoConfig.openGlobalFromInit')}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>
    </Dialog>
  )
}
