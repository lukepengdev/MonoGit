import { useEffect, useMemo, useState } from 'react'
import {
  Check,
  Code2,
  Copy,
  ExternalLink,
  FolderOpen,
  FolderPlus,
  FolderTree,
  GitBranch,
  GitCompareArrows,
  GitMerge,
  Loader2,
  Lock,
  Maximize2,
  Play,
  Plus,
  RefreshCw,
  ScrollText,
  Square,
  Terminal,
  Trash2,
  Unlock,
} from 'lucide-react'
import {
  Button,
  Dialog,
  Select,
  Tooltip,
  type SelectOption,
} from '@/components/ui'
import {
  resolvePreferredEditor,
  resolvePreferredTerminal,
  useExternalTools,
} from '@/lib/external-tools'
import { useI18n } from '@/lib/i18n'
import { appendShortcutHint, useShortcuts } from '@/lib/shortcuts'
import {
  isTauriRuntime,
  openDirectoryDialog,
  type BranchInfo,
  type NativeIdeInfo,
  type RunSessionSnapshot,
  type WorktreeAddMode,
  type WorktreeAgent,
  type WorktreeInfo,
} from '@/lib/tauri'
import { cn } from '@/lib/utils'
import {
  WORKTREE_FILTERS,
  canLockOrUnlockWorktree,
  canMergeWorktreeToMain,
  canReviewWorktreeChanges,
  countWorktreeFilters,
  filterWorktrees,
  sanitizeWorktreeSlug,
  splitWorktreePath,
  suggestWorktreePath,
  type WorktreeFilter,
} from './worktree-helpers'

const FILTER_LABEL_KEYS = {
  all: 'worktree.filter.all',
  agent: 'worktree.filter.agent',
  dirty: 'worktree.filter.dirty',
} as const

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
  onRequestMergeWorktree?: (wt: WorktreeInfo) => void
  onRequestLockWorktree?: (wt: WorktreeInfo) => void
  onUnlockWorktree?: (wt: WorktreeInfo) => void
  onPruneWorktrees: () => Promise<void>
  onCopyPath: (path: string) => void
  onRevealPath: (path: string) => void
  onOpenInEditor?: (path: string) => void
  onOpenInTerminal?: (path: string) => void
  onCompareWorktree?: (wt: WorktreeInfo) => void
  onReviewWorktreeChanges?: (wt: WorktreeInfo) => void
  nativeIde?: NativeIdeInfo | null
  runSessionsByWorktree?: Record<string, RunSessionSnapshot | undefined>
  hasActiveRun?: boolean
  onRunWorktree?: (wt: WorktreeInfo) => void
  onStopWorktreeRun?: (runId: string) => void
  onOpenWorktreeRunLogs?: (runId: string) => void
  onOpenRunLogsDrawer?: () => void
  onOpenInNativeIde?: (path: string) => void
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
  onRequestMergeWorktree,
  onRequestLockWorktree,
  onUnlockWorktree,
  onPruneWorktrees,
  onCopyPath,
  onRevealPath,
  onOpenInEditor,
  onOpenInTerminal,
  onCompareWorktree,
  onReviewWorktreeChanges,
  nativeIde = null,
  runSessionsByWorktree,
  hasActiveRun = false,
  onRunWorktree,
  onStopWorktreeRun,
  onOpenWorktreeRunLogs,
  onOpenRunLogsDrawer,
  onOpenInNativeIde,
}: WorktreesViewProps) {
  const { locale, t } = useI18n()
  const { detected, editorPref, terminalPref } = useExternalTools()
  const preferredEditor = useMemo(
    () =>
      resolvePreferredEditor(
        detected.editors,
        editorPref,
        t('settings.externalTools.customOption'),
        t('settings.externalTools.systemDefault'),
      ),
    [detected.editors, editorPref, t],
  )
  const preferredTerminal = useMemo(
    () => resolvePreferredTerminal(detected.terminals, terminalPref),
    [detected.terminals, terminalPref],
  )
  const shortcuts = useShortcuts()
  const refreshTooltip = appendShortcutHint(
    t('worktree.refreshTooltip'),
    shortcuts.format('refresh'),
    locale,
  )
  const [createOpen, setCreateOpen] = useState(false)
  const [filter, setFilter] = useState<WorktreeFilter>('all')

  const hasPrunable = useMemo(
    () => worktrees.some((wt) => wt.isPrunable || !wt.exists),
    [worktrees],
  )
  const filterCounts = useMemo(() => countWorktreeFilters(worktrees), [worktrees])
  const visibleWorktrees = useMemo(
    () => filterWorktrees(worktrees, filter),
    [filter, worktrees],
  )
  const mainWorktree = useMemo(
    () => worktrees.find((item) => item.isMain) ?? null,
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
          <div className="flex w-full flex-1 flex-col gap-4 p-4">
            {/* 无重复大标题；顶部行左侧筛选分段 + 右侧统一描边按钮 */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div
                role="group"
                aria-label={t('worktree.filterAria')}
                className="inline-flex h-9 items-center gap-0.5 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-[3px]"
              >
                {WORKTREE_FILTERS.map((key) => {
                  const active = filter === key
                  return (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setFilter(key)}
                      className={cn(
                        'focus-ring inline-flex h-7 items-center gap-1.5 rounded-[var(--radius-sm)] border px-2.5 cursor-pointer',
                        'transition-[color,background-color,border-color] duration-150',
                        active
                          ? 'type-compact-medium border-[var(--border)] bg-[var(--surface)] text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                          : 'type-compact border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                      )}
                    >
                      <span>{t(FILTER_LABEL_KEYS[key])}</span>
                      <span className="type-badge font-mono tabular-nums text-[var(--text-quaternary)]">
                        {filterCounts[key]}
                      </span>
                    </button>
                  )
                })}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {hasPrunable && (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={mutating}
                    leftIcon={<Trash2 className="h-3.5 w-3.5" strokeWidth={1.65} />}
                    onClick={() => void onPruneWorktrees()}
                  >
                    {t('worktree.pruneButton')}
                  </Button>
                )}

                {onOpenRunLogsDrawer && (
                  <Tooltip content={t('runner.topBar.logsTooltip')} side="bottom">
                    <Button
                      variant="secondary"
                      size="icon-sm"
                      aria-label={t('runner.topBar.logsTooltip')}
                      onClick={onOpenRunLogsDrawer}
                      className="relative"
                    >
                      <ScrollText className="h-3.5 w-3.5" strokeWidth={1.65} />
                      {hasActiveRun && (
                        <span
                          aria-hidden="true"
                          className="absolute right-1 top-1 h-1.5 w-1.5 rounded-[var(--radius-pill)] bg-[var(--info)]"
                        />
                      )}
                    </Button>
                  </Tooltip>
                )}

                <Tooltip content={refreshTooltip} side="bottom">
                  <Button
                    variant="secondary"
                    size="icon-sm"
                    isLoading={loading}
                    aria-label={refreshTooltip}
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

            {/* 方案 B 面板：16px surface-raised + 1px border；最右 84px 固定主操作/状态列 */}
            <div className="overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface-raised)] divide-y divide-[var(--border)]">
              {visibleWorktrees.length === 0 ? (
                <div className="type-compact py-12 text-center text-[var(--text-tertiary)]">
                  {t('worktree.noMatches')}
                </div>
              ) : (
                visibleWorktrees.map((wt) => {
                  const isActive = wt.path === activeWorktreePath
                  const isMissing = wt.isPrunable || !wt.exists
                  const hasChanges = wt.isDirty || wt.changeCount > 0
                  const canReview = canReviewWorktreeChanges(wt) && Boolean(onReviewWorktreeChanges)
                  const canSwitch = wt.exists && !wt.isBare && !isActive
                  const canRemove = !wt.isMain
                  const canMerge =
                    Boolean(onRequestMergeWorktree) &&
                    canMergeWorktreeToMain(wt, mainWorktree)
                  const canLockToggle =
                    canLockOrUnlockWorktree(wt) &&
                    Boolean(wt.isLocked ? onUnlockWorktree : onRequestLockWorktree)
                  const runSession = runSessionsByWorktree?.[wt.path]
                  const canRunThisWorktree =
                    !isMissing && !wt.isBare && Boolean(onRunWorktree || onStopWorktreeRun)
                  const showNativeIdeButton =
                    !isMissing &&
                    Boolean(onOpenInNativeIde) &&
                    Boolean(nativeIde && nativeIde.available && nativeIde.id !== preferredEditor.toolId)
                  const { parent, name } = splitWorktreePath(wt.path)

                  const statusNode = isMissing ? null : wt.isLocked ? (
                    <span className="inline-flex items-center gap-1 text-[var(--warning)]">
                      <Lock aria-hidden="true" className="h-3 w-3 shrink-0" strokeWidth={1.7} />
                      <span>{t('worktree.lockedBadge')}</span>
                    </span>
                  ) : wt.isDirty || wt.changeCount > 0 ? (
                    <span className="type-meta-mono inline-flex items-center gap-1.5 text-[var(--text-secondary)]">
                      <span
                        aria-hidden="true"
                        className="h-1.5 w-1.5 shrink-0 rounded-[var(--radius-pill)] bg-[var(--warning)]"
                      />
                      <span>{t('worktree.dirtyBadge', { count: wt.changeCount })}</span>
                    </span>
                  ) : (
                    <span className="text-[var(--text-tertiary)]">{t('worktree.cleanBadge')}</span>
                  )

                  return (
                    <div
                      key={wt.path}
                      className={cn(
                        'group relative flex flex-wrap items-center gap-3.5 px-[18px] py-[13px] transition-[background-color] duration-150 hover:bg-[var(--surface-hover)] sm:flex-nowrap',
                        isActive &&
                          'before:absolute before:left-0 before:top-3 before:bottom-3 before:w-0.5 before:rounded-full before:bg-[var(--accent)]',
                      )}
                    >
                      <FolderTree
                        aria-hidden="true"
                        className="h-4 w-4 shrink-0 text-[var(--text-tertiary)]"
                        strokeWidth={1.65}
                      />

                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="type-compact font-mono [overflow-wrap:anywhere]">
                            {parent && <span className="text-[var(--text-tertiary)]">{parent}</span>}
                            <span className="font-medium text-[var(--text-primary)]">{name}</span>
                          </span>

                          {!wt.isMain && (
                            <span className="type-badge inline-flex h-[18px] shrink-0 items-center rounded-[var(--radius-pill)] border border-[var(--border)] bg-[var(--surface)] px-1.5 font-mono font-normal text-[var(--text-tertiary)]">
                              {t(agentBadgeKey(wt.agent))}
                            </span>
                          )}
                        </div>

                        <div className="type-meta mt-1 flex flex-wrap items-center gap-2 text-[var(--text-tertiary)]">
                          {wt.branch ? (
                            <span className="type-meta-mono inline-flex items-center gap-1.5 text-[var(--text-secondary)]">
                              <GitBranch
                                aria-hidden="true"
                                className="h-3 w-3 shrink-0 text-[var(--text-tertiary)]"
                                strokeWidth={1.7}
                              />
                              <span className="[overflow-wrap:anywhere]">{wt.branch}</span>
                            </span>
                          ) : (
                            <span className="type-meta-mono inline-flex items-center gap-1.5 text-[var(--warning)]">
                              <GitBranch
                                aria-hidden="true"
                                className="h-3 w-3 shrink-0"
                                strokeWidth={1.7}
                              />
                              <span>
                                {t('worktree.detachedBadge')} @ {wt.shortHead}
                              </span>
                            </span>
                          )}

                          {statusNode && (
                            <>
                              <span aria-hidden="true" className="text-[var(--text-quaternary)]">
                                ·
                              </span>
                              {statusNode}
                            </>
                          )}

                          {!wt.isMain &&
                            !isMissing &&
                            !wt.isBare &&
                            !wt.isDetached &&
                            wt.mainBranch &&
                            (wt.isMergedIntoMain || (wt.aheadOfMain ?? 0) > 0) && (
                              <>
                                <span aria-hidden="true" className="text-[var(--text-quaternary)]">
                                  ·
                                </span>
                                <span
                                  className={cn(
                                    'type-meta-mono',
                                    wt.isMergedIntoMain
                                      ? 'text-[var(--success)]'
                                      : 'text-[var(--text-secondary)]',
                                  )}
                                >
                                  {wt.isMergedIntoMain
                                    ? t('worktree.mergedIntoMainBadge', {
                                        target: wt.mainBranch,
                                      })
                                    : t('worktree.aheadBadge', {
                                        count: wt.aheadOfMain ?? 0,
                                      })}
                                </span>
                              </>
                            )}

                          {runSession && (
                            <>
                              <span aria-hidden="true" className="text-[var(--text-quaternary)]">
                                ·
                              </span>
                              <button
                                type="button"
                                onClick={() => onOpenWorktreeRunLogs?.(runSession.runId)}
                                className={cn(
                                  'focus-ring inline-flex items-center gap-1 rounded-[var(--radius-xs)] px-1.5 py-0.5 type-badge transition-[background-color,color] duration-150 cursor-pointer',
                                  runSession.phase === 'failed'
                                    ? 'bg-[var(--danger-soft)] text-[var(--danger)] hover:opacity-85'
                                    : runSession.isActive
                                      ? 'bg-[var(--info-soft)] text-[var(--info)] hover:opacity-85'
                                      : runSession.phase === 'succeeded'
                                        ? 'bg-[var(--success-soft)] text-[var(--success)] hover:opacity-85'
                                        : 'bg-[var(--surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                                )}
                              >
                                {runSession.isActive && (
                                  <Loader2
                                    aria-hidden="true"
                                    className="h-2.5 w-2.5 animate-spin motion-reduce:animate-none"
                                    strokeWidth={2}
                                  />
                                )}
                                <span>{t(`runner.phase.${runSession.phase}`)}</span>
                                {runSession.detectedUrl && (
                                  <span className="font-mono opacity-85">
                                    {runSession.detectedUrl.replace(/^https?:\/\//, '')}
                                  </span>
                                )}
                              </button>
                            </>
                          )}
                        </div>
                      </div>

                      <div className="ml-auto flex shrink-0 items-center gap-3">
                        {/* 左侧悬停图标槽（空槽占位以保证纵向对齐） */}
                        <div className="flex shrink-0 items-center gap-1 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100">
                          {canMerge ? (
                            <Tooltip content={t('worktree.mergeMainTooltip')} side="top">
                              <button
                                type="button"
                                disabled={mutating}
                                aria-label={t('worktree.mergeMainTooltip')}
                                onClick={() => onRequestMergeWorktree?.(wt)}
                                className="focus-ring inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--selected)] hover:text-[var(--text-primary)] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                              >
                                <GitMerge className="h-3.5 w-3.5" strokeWidth={1.65} />
                              </button>
                            </Tooltip>
                          ) : (
                            <span aria-hidden="true" className="h-7 w-7 shrink-0" />
                          )}

                          {canLockToggle && !wt.isLocked ? (
                            <Tooltip content={t('worktree.lockTooltip')} side="top">
                              <button
                                type="button"
                                disabled={mutating}
                                aria-label={t('worktree.lockTooltip')}
                                onClick={() => onRequestLockWorktree?.(wt)}
                                className="focus-ring inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--selected)] hover:text-[var(--text-primary)] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                              >
                                <Lock className="h-3.5 w-3.5" strokeWidth={1.65} />
                              </button>
                            </Tooltip>
                          ) : null}

                          {!wt.isMain && !isMissing && !wt.isBare && onCompareWorktree ? (
                            <Tooltip content={t('worktree.compareMainTooltip')} side="top">
                              <button
                                type="button"
                                aria-label={t('worktree.compareMainTooltip')}
                                onClick={() => onCompareWorktree(wt)}
                                className="focus-ring inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--selected)] hover:text-[var(--text-primary)] cursor-pointer"
                              >
                                <GitCompareArrows className="h-3.5 w-3.5" strokeWidth={1.65} />
                              </button>
                            </Tooltip>
                          ) : (
                            <span aria-hidden="true" className="h-7 w-7 shrink-0" />
                          )}

                          {showNativeIdeButton && nativeIde ? (
                            <Tooltip
                              content={t('runner.worktree.openNativeIde', {
                                ide: nativeIde.name,
                              })}
                              side="top"
                            >
                              <button
                                type="button"
                                aria-label={t('runner.worktree.openNativeIde', {
                                  ide: nativeIde.name,
                                })}
                                onClick={() => onOpenInNativeIde?.(wt.path)}
                                className="focus-ring inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--selected)] hover:text-[var(--text-primary)] cursor-pointer"
                              >
                                <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.65} />
                              </button>
                            </Tooltip>
                          ) : null}

                          {!isMissing && onOpenInEditor ? (
                            <Tooltip
                              content={t('externalTools.openInEditor', {
                                editor: preferredEditor.name,
                              })}
                              side="top"
                            >
                              <button
                                type="button"
                                aria-label={t('externalTools.openInEditor', {
                                  editor: preferredEditor.name,
                                })}
                                onClick={() => onOpenInEditor(wt.path)}
                                className="focus-ring inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--selected)] hover:text-[var(--text-primary)] cursor-pointer"
                              >
                                <Code2 className="h-3.5 w-3.5" strokeWidth={1.65} />
                              </button>
                            </Tooltip>
                          ) : (
                            <span aria-hidden="true" className="h-7 w-7 shrink-0" />
                          )}

                          {!isMissing && onOpenInTerminal ? (
                            <Tooltip
                              content={t('externalTools.openInTerminal', {
                                terminal: preferredTerminal.name,
                              })}
                              side="top"
                            >
                              <button
                                type="button"
                                aria-label={t('externalTools.openInTerminal', {
                                  terminal: preferredTerminal.name,
                                })}
                                onClick={() => onOpenInTerminal(wt.path)}
                                className="focus-ring inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--selected)] hover:text-[var(--text-primary)] cursor-pointer"
                              >
                                <Terminal className="h-3.5 w-3.5" strokeWidth={1.65} />
                              </button>
                            </Tooltip>
                          ) : (
                            <span aria-hidden="true" className="h-7 w-7 shrink-0" />
                          )}

                          <Tooltip content={t('topbar.copyPath')} side="top">
                            <button
                              type="button"
                              aria-label={t('topbar.copyPath')}
                              onClick={() => onCopyPath(wt.path)}
                              className="focus-ring inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--selected)] hover:text-[var(--text-primary)] cursor-pointer"
                            >
                              <Copy className="h-3.5 w-3.5" strokeWidth={1.65} />
                            </button>
                          </Tooltip>

                          {!isMissing ? (
                            <Tooltip content={t('topbar.revealInFinder')} side="top">
                              <button
                                type="button"
                                aria-label={t('topbar.revealInFinder')}
                                onClick={() => onRevealPath(wt.path)}
                                className="focus-ring inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--selected)] hover:text-[var(--text-primary)] cursor-pointer"
                              >
                                <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.65} />
                              </button>
                            </Tooltip>
                          ) : (
                            <span aria-hidden="true" className="h-7 w-7 shrink-0" />
                          )}

                          {canRemove ? (
                            <Tooltip content={t('worktree.removeTooltip')} side="top">
                              <button
                                type="button"
                                disabled={mutating}
                                aria-label={t('worktree.removeTooltip')}
                                onClick={() => onRequestRemoveWorktree(wt)}
                                className="focus-ring inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                              >
                                <Trash2 className="h-3.5 w-3.5" strokeWidth={1.65} />
                              </button>
                            </Tooltip>
                          ) : (
                            <span aria-hidden="true" className="h-7 w-7 shrink-0" />
                          )}
                        </div>

                        {/* 行内直达运行 + 全幅审阅入口 + 锁定态解锁 + 最右 84px 固定主操作/状态列 */}
                        <div className="flex shrink-0 items-center gap-2">
                          {canLockToggle && wt.isLocked && (
                            <Tooltip content={t('worktree.unlockTooltip')} side="top">
                              <button
                                type="button"
                                disabled={mutating}
                                aria-label={t('worktree.unlockTooltip')}
                                onClick={() => onUnlockWorktree?.(wt)}
                                className="focus-ring inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-xs)] border border-[var(--warning-border)] bg-[var(--warning-soft)] text-[var(--warning)] transition-[color,background-color] duration-150 hover:opacity-85 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                              >
                                <Unlock className="h-3.5 w-3.5" strokeWidth={1.7} />
                              </button>
                            </Tooltip>
                          )}
                          {canRunThisWorktree ? (
                            runSession?.isActive ? (
                              <Tooltip content={t('runner.worktree.stopTooltip')} side="top">
                                <button
                                  type="button"
                                  aria-label={t('runner.worktree.stopTooltip')}
                                  onClick={() => onStopWorktreeRun?.(runSession.runId)}
                                  className="focus-ring inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-xs)] border border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)] transition-[opacity,color,background-color,border-color] duration-150 hover:opacity-90 cursor-pointer"
                                >
                                  <Square className="h-3 w-3" strokeWidth={1.85} />
                                </button>
                              </Tooltip>
                            ) : (
                              <Tooltip content={t('runner.worktree.runTooltip')} side="top">
                                <button
                                  type="button"
                                  aria-label={t('runner.worktree.runTooltip')}
                                  onClick={() => onRunWorktree?.(wt)}
                                  className="focus-ring inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-xs)] border border-[var(--border)] bg-[var(--surface)] text-[var(--text-secondary)] opacity-0 transition-[opacity,color,background-color,border-color] duration-150 hover:border-[var(--border-hover)] hover:bg-[var(--selected)] hover:text-[var(--text-primary)] group-hover:opacity-100 group-focus-within:opacity-100 cursor-pointer"
                                >
                                  <Play className="h-3.5 w-3.5" strokeWidth={1.75} />
                                </button>
                              </Tooltip>
                            )
                          ) : (
                            <span aria-hidden="true" className="h-7 w-7 shrink-0" />
                          )}

                          {canReview ? (
                            <Tooltip content={t('worktree.reviewChangesTooltip')} side="top">
                              <button
                                type="button"
                                aria-label={t('worktree.reviewChangesTooltip')}
                                onClick={() => onReviewWorktreeChanges?.(wt)}
                                className={cn(
                                  'focus-ring inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-xs)] border cursor-pointer',
                                  'transition-[opacity,color,background-color,border-color] duration-150',
                                  hasChanges
                                    ? 'opacity-100 border-[var(--border)] bg-[var(--surface)] text-[var(--text-primary)] hover:border-[var(--border-hover)] hover:bg-[var(--selected)]'
                                    : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 border-transparent text-[var(--text-tertiary)] hover:bg-[var(--selected)] hover:text-[var(--text-primary)]',
                                )}
                              >
                                <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.65} />
                              </button>
                            </Tooltip>
                          ) : (
                            <span aria-hidden="true" className="h-7 w-7 shrink-0" />
                          )}

                          <div className="flex w-[84px] shrink-0 items-center justify-center">
                            {isActive ? (
                              <span className="type-meta inline-flex h-7 w-full items-center justify-center gap-1 font-medium text-[var(--text-primary)]">
                                <Check aria-hidden="true" className="h-3.5 w-3.5 shrink-0" strokeWidth={1.85} />
                                <span>{t('worktree.currentShort')}</span>
                              </span>
                            ) : isMissing ? (
                              <span className="type-meta inline-flex h-7 w-full items-center justify-center text-[var(--danger)]">
                                {t('worktree.prunableBadge')}
                              </span>
                            ) : wt.isBare ? (
                              <span className="type-meta inline-flex h-7 w-full items-center justify-center text-[var(--text-tertiary)]">
                                Bare
                              </span>
                            ) : canSwitch ? (
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={mutating}
                                onClick={() => onSelectWorktree(wt.path)}
                                className="h-7 w-full justify-center px-2 type-meta font-medium"
                              >
                                {t('worktree.switchAction')}
                              </Button>
                            ) : null}
                          </div>
                        </div>
                      </div>
                    </div>
                  )
                })
              )}
            </div>

            {worktrees.length <= 1 && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-subpanel)] border border-dashed border-[var(--border-hover)] px-5 py-4">
                <p className="type-compact text-[var(--text-tertiary)]">
                  {t('worktree.singleGuide')}
                </p>
                <Button
                  variant="secondary"
                  size="sm"
                  leftIcon={<Plus className="h-3.5 w-3.5" strokeWidth={1.75} />}
                  onClick={() => setCreateOpen(true)}
                  className="h-7 px-2.5 type-meta font-medium"
                >
                  {t('worktree.createButton')}
                </Button>
              </div>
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
