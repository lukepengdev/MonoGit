import { useEffect, useMemo, useState } from 'react'
import {
  ArrowRightLeft,
  Copy,
  FolderOpen,
  FolderPlus,
  FolderTree,
  GitBranch,
  Lock,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import {
  Button,
  CapsuleBadge,
  Dialog,
  EmptyState,
  Select,
  Tooltip,
  type SelectOption,
} from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import {
  isTauriRuntime,
  openDirectoryDialog,
  type BranchInfo,
  type WorktreeAddMode,
  type WorktreeAgent,
  type WorktreeInfo,
} from '@/lib/tauri'
import { sanitizeWorktreeSlug, suggestWorktreePath } from './worktree-helpers'

export interface WorktreesViewProps {
  mainRepoPath: string
  activeWorktreePath: string
  worktrees: readonly WorktreeInfo[]
  branches: readonly BranchInfo[]
  loading: boolean
  mutating: boolean
  onRefresh: () => void
  onSelectWorktree: (worktreePath: string) => void
  onCreateWorktree: (params: {
    targetPath: string
    mode: WorktreeAddMode
    branchName?: string
  }) => Promise<boolean>
  onRequestRemoveWorktree: (wt: WorktreeInfo) => void
  onPruneWorktrees: () => Promise<void>
  onCopyPath: (path: string) => void
  onRevealPath: (path: string) => void
}

function agentBadgeKey(agent: WorktreeAgent) {
  return `worktree.agent.${agent}` as const
}

interface CreateWorktreeDialogProps {
  open: boolean
  mainRepoPath: string
  branches: readonly BranchInfo[]
  mutating: boolean
  onOpenChange: (open: boolean) => void
  onCreate: (params: {
    targetPath: string
    mode: WorktreeAddMode
    branchName?: string
  }) => Promise<boolean>
}

function CreateWorktreeDialog({
  open,
  mainRepoPath,
  branches,
  mutating,
  onOpenChange,
  onCreate,
}: CreateWorktreeDialogProps) {
  const { t } = useI18n()
  const [mode, setMode] = useState<WorktreeAddMode>('new-branch')
  const [newBranchName, setNewBranchName] = useState('')
  const [existingBranch, setExistingBranch] = useState('')
  const [targetPath, setTargetPath] = useState('')
  const [pathManuallyEdited, setPathManuallyEdited] = useState(false)

  const unoccupiedBranches = useMemo(
    () => branches.filter((b) => !b.worktreePath),
    [branches],
  )

  useEffect(() => {
    if (!open) return
    setMode('new-branch')
    setNewBranchName('')
    setExistingBranch(unoccupiedBranches[0]?.name ?? '')
    setTargetPath(suggestWorktreePath(mainRepoPath, 'feat-worktree'))
    setPathManuallyEdited(false)
  }, [open, mainRepoPath, unoccupiedBranches])

  useEffect(() => {
    if (!open || pathManuallyEdited) return
    const seed =
      mode === 'new-branch'
        ? newBranchName || 'feat-worktree'
        : mode === 'existing-branch'
          ? existingBranch || 'branch-wt'
          : 'detached-wt'
    setTargetPath(suggestWorktreePath(mainRepoPath, seed))
  }, [open, pathManuallyEdited, mode, newBranchName, existingBranch, mainRepoPath])

  const modeOptions: readonly SelectOption[] = useMemo(
    () => [
      { value: 'new-branch', label: t('worktree.create.modeNewBranch') },
      { value: 'existing-branch', label: t('worktree.create.modeExistingBranch') },
      { value: 'detach', label: t('worktree.create.modeDetach') },
    ],
    [t],
  )

  const existingOptions: readonly SelectOption[] = useMemo(
    () =>
      unoccupiedBranches.map((b) => ({
        value: b.name,
        label: b.name,
        description: b.commitHash || undefined,
      })),
    [unoccupiedBranches],
  )

  const handlePickBaseFolder = async () => {
    if (!isTauriRuntime()) return
    const picked = await openDirectoryDialog()
    if (!picked) return
    const seed =
      mode === 'new-branch'
        ? newBranchName || 'worktree'
        : mode === 'existing-branch'
          ? existingBranch || 'worktree'
          : 'detached-wt'
    const cleanBase = picked.replace(/[/\\]+$/, '')
    const slug = sanitizeWorktreeSlug(seed)
    setTargetPath(`${cleanBase}/${slug}`)
    setPathManuallyEdited(true)
  }

  const branchValue =
    mode === 'new-branch'
      ? newBranchName.trim()
      : mode === 'existing-branch'
        ? existingBranch.trim()
        : undefined

  const canSubmit =
    targetPath.trim().length > 0 &&
    !mutating &&
    (mode === 'detach' || Boolean(branchValue))

  const handleSubmit = async () => {
    if (!canSubmit) return
    const ok = await onCreate({
      targetPath: targetPath.trim(),
      mode,
      branchName: branchValue,
    })
    if (ok) {
      onOpenChange(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!mutating) onOpenChange(next)
      }}
      title={t('worktree.create.title')}
      size="md"
      footer={
        <>
          <Button
            variant="secondary"
            size="md"
            disabled={mutating}
            onClick={() => onOpenChange(false)}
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
            {t('worktree.create.submit')}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="space-y-1.5">
          <label className="type-compact-medium block text-[var(--text-secondary)]">
            {t('worktree.create.modeLabel')}
          </label>
          <Select
            options={modeOptions}
            value={mode}
            disabled={mutating}
            ariaLabel={t('worktree.create.modeLabel')}
            onChange={(val) => setMode(val as WorktreeAddMode)}
          />
        </div>

        {mode === 'new-branch' && (
          <div className="space-y-1.5">
            <label
              htmlFor="wt-new-branch"
              className="type-compact-medium block text-[var(--text-secondary)]"
            >
              {t('worktree.create.branchLabel')}
            </label>
            <input
              id="wt-new-branch"
              type="text"
              value={newBranchName}
              disabled={mutating}
              onChange={(event) => setNewBranchName(event.target.value)}
              placeholder={t('worktree.create.branchPlaceholder')}
              className="type-body focus-ring h-9 w-full rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 font-mono text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-quaternary)] focus:border-[var(--border-hover)]"
            />
          </div>
        )}

        {mode === 'existing-branch' && (
          <div className="space-y-1.5">
            <label className="type-compact-medium block text-[var(--text-secondary)]">
              {t('worktree.create.branchLabel')}
            </label>
            {existingOptions.length === 0 ? (
              <p className="type-compact rounded-[var(--radius-control)] border border-dashed border-[var(--border)] bg-[var(--surface-raised)] px-3 py-2.5 text-[var(--text-tertiary)]">
                {t('worktree.create.noAvailableBranches')}
              </p>
            ) : (
              <Select
                options={existingOptions}
                value={existingBranch}
                placeholder={t('worktree.create.existingPlaceholder')}
                disabled={mutating}
                ariaLabel={t('worktree.create.branchLabel')}
                onChange={setExistingBranch}
              />
            )}
          </div>
        )}

        <div className="space-y-1.5">
          <label
            htmlFor="wt-target-path"
            className="type-compact-medium block text-[var(--text-secondary)]"
          >
            {t('worktree.create.pathLabel')}
          </label>
          <div className="flex items-center gap-2">
            <input
              id="wt-target-path"
              type="text"
              value={targetPath}
              disabled={mutating}
              onChange={(event) => {
                setTargetPath(event.target.value)
                setPathManuallyEdited(true)
              }}
              placeholder={t('worktree.create.pathPlaceholder')}
              className="type-compact focus-ring h-9 min-w-0 flex-1 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 font-mono text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-quaternary)] focus:border-[var(--border-hover)]"
            />
            {isTauriRuntime() && (
              <Tooltip content={t('worktree.create.pickFolderTooltip')} side="top">
                <Button
                  variant="secondary"
                  size="icon"
                  disabled={mutating}
                  aria-label={t('worktree.create.pickFolderTooltip')}
                  onClick={() => void handlePickBaseFolder()}
                >
                  <FolderPlus className="h-4 w-4" strokeWidth={1.65} />
                </Button>
              </Tooltip>
            )}
          </div>
        </div>
      </div>
    </Dialog>
  )
}

/**
 * Worktree 管理视图（⌘3）：
 * 统一发现主工作树及 Codex / Antigravity / Claude / Cursor 等外部 Agent 创建的工作树，
 * 支持上下文一键切换、新建（自动规避分支占用冲突）、安全移除与失效目录清理。
 */
export function WorktreesView({
  mainRepoPath,
  activeWorktreePath,
  worktrees,
  branches,
  loading,
  mutating,
  onRefresh,
  onSelectWorktree,
  onCreateWorktree,
  onRequestRemoveWorktree,
  onPruneWorktrees,
  onCopyPath,
  onRevealPath,
}: WorktreesViewProps) {
  const { t } = useI18n()
  const [createOpen, setCreateOpen] = useState(false)

  const hasPrunable = useMemo(
    () => worktrees.some((wt) => wt.isPrunable || !wt.exists),
    [worktrees],
  )

  return (
    <section className="flex min-h-0 flex-1 flex-col bg-[var(--bg)]">
      {/* 列表画布 */}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain">
        {loading && worktrees.length === 0 ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <span className="type-compact text-[var(--text-tertiary)]">
              {t('worktree.loading')}
            </span>
          </div>
        ) : (
          <div className="flex w-full flex-1 flex-col gap-4 p-5 sm:p-6">
            {/* 画布顶部操作行 */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2">
                <h2 className="type-panel-title truncate text-[var(--text-primary)]">
                  {t('worktree.title')}
                </h2>
                <span className="type-meta-mono text-[var(--text-quaternary)]">
                  {worktrees.length}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {hasPrunable && (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={mutating}
                    onClick={() => void onPruneWorktrees()}
                  >
                    {t('worktree.pruneButton')}
                  </Button>
                )}

                <Tooltip content={t('worktree.refreshTooltip')} side="bottom">
                  <Button
                    variant="secondary"
                    size="icon-sm"
                    isLoading={loading}
                    aria-label={t('worktree.refreshTooltip')}
                    onClick={onRefresh}
                  >
                    <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.65} />
                  </Button>
                </Tooltip>

                <Button
                  variant="secondary"
                  size="sm"
                  leftIcon={<Plus className="h-3.5 w-3.5" strokeWidth={1.75} />}
                  onClick={() => setCreateOpen(true)}
                >
                  {t('worktree.createButton')}
                </Button>
              </div>
            </div>

            {/* 统一工作树列表面板 */}
            <div className="overflow-hidden rounded-[var(--radius-card)] border border-[var(--border)] bg-[var(--surface)] divide-y divide-[var(--border-subtle)]">
              {worktrees.map((wt) => {
                const isActive = wt.path === activeWorktreePath
                const canSwitch = wt.exists && !wt.isBare && !isActive
                const canRemove = !wt.isMain && !wt.isLocked

                return (
                  <div
                    key={wt.path}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 transition-[background-color] duration-150 hover:bg-[var(--surface-hover)] sm:px-5"
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-3">
                      <FolderTree
                        aria-hidden="true"
                        className="mt-0.5 h-4 w-4 shrink-0 text-[var(--text-tertiary)]"
                        strokeWidth={1.65}
                      />

                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="type-compact-medium font-mono text-[var(--text-primary)] [overflow-wrap:anywhere]">
                            {wt.name}
                          </span>

                          <CapsuleBadge variant={wt.isMain ? 'outlined' : 'subtle'}>
                            {t(agentBadgeKey(wt.agent))}
                          </CapsuleBadge>

                          {isActive && (
                            <CapsuleBadge variant="success" dot>
                              {t('worktree.activeBadge')}
                            </CapsuleBadge>
                          )}
                        </div>

                        <div className="type-meta flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[var(--text-tertiary)]">
                          {wt.branch ? (
                            <span className="type-meta-mono inline-flex items-center gap-1 text-[var(--text-secondary)]">
                              <GitBranch aria-hidden="true" className="h-3 w-3 shrink-0" strokeWidth={1.7} />
                              <span className="[overflow-wrap:anywhere]">{wt.branch}</span>
                            </span>
                          ) : (
                            <span className="type-meta-mono inline-flex items-center gap-1 text-[var(--warning)]">
                              {t('worktree.detachedBadge')} @ {wt.shortHead}
                            </span>
                          )}

                          {wt.isPrunable || !wt.exists ? (
                            <span className="text-[var(--danger)]">{t('worktree.prunableBadge')}</span>
                          ) : wt.isLocked ? (
                            <span className="inline-flex items-center gap-1 text-[var(--warning)]">
                              <Lock aria-hidden="true" className="h-3 w-3 shrink-0" strokeWidth={1.7} />
                              <span>{t('worktree.lockedBadge')}</span>
                            </span>
                          ) : wt.isDirty ? (
                            <span className="type-meta-mono inline-flex items-center gap-1.5 text-[var(--text-secondary)]">
                              <span
                                aria-hidden="true"
                                className="h-1.5 w-1.5 rounded-[var(--radius-pill)] bg-[var(--warning)]"
                              />
                              {t('worktree.dirtyBadge', { count: wt.changeCount })}
                            </span>
                          ) : (
                            <span className="text-[var(--text-tertiary)]">
                              {t('worktree.cleanBadge')}
                            </span>
                          )}
                        </div>

                        <div className="type-meta-mono text-[var(--text-quaternary)] [overflow-wrap:anywhere]">
                          {wt.path}
                        </div>
                      </div>
                    </div>

                    <div className="flex max-w-full flex-wrap items-center gap-1.5">
                      {canSwitch && (
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={mutating}
                          leftIcon={
                            <ArrowRightLeft className="h-3.5 w-3.5" strokeWidth={1.65} />
                          }
                          onClick={() => onSelectWorktree(wt.path)}
                        >
                          {t('worktree.switchAction')}
                        </Button>
                      )}

                      <Tooltip content={t('topbar.copyPath')} side="top">
                        <Button
                          variant="secondary"
                          size="icon-sm"
                          aria-label={t('topbar.copyPath')}
                          onClick={() => onCopyPath(wt.path)}
                        >
                          <Copy className="h-3.5 w-3.5" strokeWidth={1.65} />
                        </Button>
                      </Tooltip>

                      {wt.exists && (
                        <Tooltip content={t('topbar.revealInFinder')} side="top">
                          <Button
                            variant="secondary"
                            size="icon-sm"
                            aria-label={t('topbar.revealInFinder')}
                            onClick={() => onRevealPath(wt.path)}
                          >
                            <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.65} />
                          </Button>
                        </Tooltip>
                      )}

                      {canRemove && (
                        <Button
                          variant="destructive"
                          size="sm"
                          disabled={mutating}
                          leftIcon={<Trash2 className="h-3.5 w-3.5" strokeWidth={1.65} />}
                          onClick={() => onRequestRemoveWorktree(wt)}
                        >
                          {t('worktree.removeAction')}
                        </Button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>

            {worktrees.length <= 1 && (
              <EmptyState
                className="min-h-[240px] flex-1"
                eyebrow="MULTI-AGENT WORKTREES"
                title={t('worktree.emptyTitle')}
                description={t('worktree.emptyDesc')}
                action={
                  <Button
                    variant="secondary"
                    size="sm"
                    leftIcon={<Plus className="h-3.5 w-3.5" strokeWidth={1.75} />}
                    onClick={() => setCreateOpen(true)}
                  >
                    {t('worktree.createButton')}
                  </Button>
                }
              />
            )}
          </div>
        )}
      </div>

      <CreateWorktreeDialog
        open={createOpen}
        mainRepoPath={mainRepoPath}
        branches={branches}
        mutating={mutating}
        onOpenChange={setCreateOpen}
        onCreate={onCreateWorktree}
      />
    </section>
  )
}
