import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { MotionConfig } from 'framer-motion'
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  Code2,
  Download,
  FolderOpen,
  GitMerge,
  Loader2,
  Play,
  ScrollText,
  Square,
  Terminal,
} from 'lucide-react'
import { AppShell } from '@/components/layout/AppShell'
import { CommandPalette, type CommandPaletteAction } from '@/components/layout/CommandPalette'
import type { CommandPaletteMode } from '@/components/layout/command-palette-core'
import {
  SIDEBAR_COLLAPSED_KV_KEY,
  parseSidebarCollapsed,
  readInitialSidebarCollapsed,
  writeLocalSidebarCollapsed,
} from '@/components/layout/sidebar-prefs'
import type { WorkspaceViewId } from '@/components/layout/Sidebar'
import {
  moveRepoToGroup,
  sortRepoGroups,
  type SidebarReorderCommit,
} from '@/components/layout/repo-sidebar-core'
import { recordRecentRepo } from '@/components/layout/repo-switcher-core'
import {
  EMPTY_REPO_TABS,
  REPO_TABS_KV_KEY,
  activateOverviewTab,
  closeOtherRepoTabs,
  closeRepoGroupTabs,
  closeRepoTab,
  cycleRepoTab,
  getGroupMemberRepoIds,
  moveRepoTabWithinScope,
  openRepoTab,
  parseRepoTabsState,
  readInitialRepoTabs,
  reconcileRepoTabs,
  resolveScopedOpenIds,
  serializeRepoTabsState,
  switchRepoTabGroupScope,
  writeLocalRepoTabs,
  type RepoTabsState,
} from '@/components/layout/repo-tabs-core'
import {
  CapsuleBadge,
  ConfirmDialog,
  ToastProvider,
  Tooltip,
  hasOpenDialog,
  useToast,
} from '@/components/ui'
import { clampContextMenuPosition, installNativeContextMenuGuard } from '@/lib/desktop-behavior'
import {
  launchExternalEditor,
  launchExternalTerminal,
  resolvePreferredEditor,
  resolvePreferredTerminal,
  useExternalTools,
} from '@/lib/external-tools'
import { cn } from '@/lib/utils'
import { I18nProvider, useI18n, type MessageKey, type TranslationParams } from '@/lib/i18n'
import {
  copyText,
  formatInvokeError,
  gitEnvironment,
  isTauriRuntime,
  kvGet,
  kvSet,
  onAutoFetchUpdated,
  onCliOpenPaths,
  onFlushDrafts,
  onOpenSettings,
  onRepoChanged,
  onWebviewDragDrop,
  openDirectoryDialog,
  openExternalUrl,
  overviewGlobalInsights,
  parseCommitInvokeError,
  parseRemoteInvokeError,
  parseRepoInvokeError,
  repoAdd,
  repoApplyHunk,
  repoAutoFetchSetPaused,
  repoAutoFetchSetTargets,
  repoBranches,
  repoCheckout,
  repoCheckoutCommit,
  repoCheckoutRemoteBranch,
  repoCherryPick,
  repoCherryPickAbort,
  repoClassifyPaths,
  repoCodeStats,
  repoActivityHeatmap,
  repoBloatRadar,
  repoCommit,
  repoCommitAmend,
  repoCommitDetail,
  repoCommitFiles,
  repoCreateBranch,
  repoCreateTag,
  repoDeleteBranch,
  repoDeleteRemoteBranch,
  repoDeleteRemoteTag,
  repoDeleteTag,
  repoDiffFile,
  repoDiscard,
  repoExportPatch,
  repoFetch,
  repoGetRawDiff,
  repoGitConfigGet,
  repoGitignoreUndo,
  repoGroupCreate,
  repoGroupDelete,
  repoGroupList,
  repoGroupRename,
  repoGroupToggleCollapse,
  repoImportBatch,
  repoInitCheckPath,
  repoList,
  repoLogPage,
  repoLogSearch,
  repoMerge,
  repoMergeAbort,
  repoPull,
  repoPush,
  repoPushBranch,
  repoPushBranches,
  repoPushTag,
  repoPushTags,
  repoDetectPlatforms,
  repoInteractiveRebase,
  repoRebase,
  repoRebaseAbort,
  repoRebaseContinue,
  repoRebaseSkip,
  repoRemoteProbe,
  repoRemoteRemove,
  repoRemotes,
  repoRelocate,
  repoRemove,
  repoRenameBranch,
  repoReorder,
  repoReset,
  repoResolveConflict,
  repoRevert,
  repoRevertAbort,
  repoSetPinned,
  repoSetPlatform,
  repoStage,
  repoStashApply,
  repoStashBranch,
  repoStashClear,
  repoStashDrop,
  repoStashFiles,
  repoStashList,
  repoStashPop,
  repoStashPush,
  repoStashRestoreFile,
  repoStatus,
  repoSuggestRelocateDir,
  repoTags,
  repoUndoLastCommit,
  repoUnstage,
  repoWatchStart,
  repoWatchStop,
  repoWorktreeAdd,
  repoWorktreeLock,
  repoWorktreeMergeAndCleanup,
  repoWorktreePrune,
  repoWorktreeRemove,
  repoWorktreeUnlock,
  repoWorktrees,
  repoWriteResolvedFile,
  revealInFileManager,
  savePatchFileDialog,
  takePendingCliPaths,
  type BatchImportResult,
  type BranchInfo,
  type ClassifiedDropResult,
  type CommitFileChange,
  type CommitOpResult,
  type CommitLogPage,
  type CommitSummary,
  type CompareMode,
  type ConflictResolution,
  type DiffHunk,
  type DropNewRepoCandidate,
  type FileDiff,
  type GitEnvironment,
  type GitignoreAppendResult,
  type GitignoreUndoSnapshot,
  type InProgressOpKind,
  type MergeStrategy,
  type NativeIdeInfo,
  type OverviewGlobalInsights,
  type PatchApplyResult,
  type ProjectKind,
  type PullStrategy,
  type RawDiffScope,
  type RemoteAuthInput,
  type RemoteInfo,
  type RemoteProbeResult,
  type RepoActivityHeatmap,
  type RepoBloatRadar,
  type RepoCodeStats,
  type RepoGroupRecord,
  type RepoPlatformKind,
  type RepoRecord,
  type RepoStatus,
  type ResetMode,
  type RunDevice,
  type RunLogLine,
  type RunSessionSnapshot,
  type StashEntry,
  type StashFileChange,
  type StashPushMode,
  type StatusFile,
  type TagInfo,
  type WorktreeAddMode,
  type WorktreeInfo,
} from '@/lib/tauri'
import { ThemeProvider, useTheme } from '@/lib/theme'
import {
  PLATFORM_LABEL_KEYS,
  SHOW_PLATFORM_ICONS_KV_KEY,
  parseShowPlatformIcons,
  readInitialShowPlatformIcons,
  writeLocalShowPlatformIcons,
} from '@/lib/repo-platform'
import { ShortcutsProvider, appendShortcutHint, isRecordingShortcut, useShortcuts } from '@/lib/shortcuts'
import { RunConfigPopover } from '@/modules/runner/RunConfigPopover'
import { RunLogDrawer } from '@/modules/runner/RunLogDrawer'
import { RunSettingsDialog } from '@/modules/runner/RunSettingsDialog'
import {
  buildAiErrorReport,
  projectNeedsDeviceSelection,
  resolveEffectiveProjectKind,
} from '@/modules/runner/run-config'
import { useRunManager } from '@/modules/runner/useRunManager'
import { BatchPushDialog } from '@/modules/overview/BatchPushDialog'
import { DropReposOverlay } from '@/modules/overview/DropReposOverlay'
import { DropReposSummaryDialog } from '@/modules/overview/DropReposSummaryDialog'
import { ImportReposDialog } from '@/modules/overview/ImportReposDialog'
import {
  resolveDropRouteDecision,
  resolveHoveredOverviewGroupId,
} from '@/modules/overview/drop-repos-helpers'
import {
  resolveBatchPushTargetRemotes,
  type BatchPushCandidate,
  type BatchPushScope,
} from '@/modules/overview/batch-push-helpers'
import { OverviewView } from '@/modules/overview/OverviewView'
import {
  readInitialAuthorEmailFilterPref,
  readInitialOverviewTimeRange,
  resolveOverviewTimeWindowParams,
  resolveRequestAuthorEmails,
  writeAuthorEmailFilterPref,
  writeOverviewTimeRange,
  type AuthorEmailFilterPref,
  type OverviewInsightsTimeRange,
  type OverviewSubview,
} from '@/modules/overview/overview-insights-helpers'
import {
  OVERVIEW_VIEW_MODE_KV_KEY,
  areRepoSummariesEqual,
  countChangedPaths,
  getRepoUnavailableLabelKey,
  getRepoUnavailableReason,
  mergeLiveStatus,
  parseOverviewViewMode,
  readInitialOverviewViewMode,
  writeLocalOverviewViewMode,
  type OverviewViewMode,
  type RepoUnavailableReason,
} from '@/modules/overview/overview-helpers'
import {
  RepoMissingDialog,
  type RepoMissingDialogState,
} from '@/modules/overview/RepoMissingDialog'
import { RepoPlatformDialog } from '@/modules/overview/RepoPlatformDialog'
import {
  migrateCommitDraftsPath,
  migratePathRecord,
  removePathRecord,
} from '@/modules/overview/repo-relocate-helpers'
import { useRepoSummaries } from '@/modules/overview/useRepoSummaries'
import { CloneRepoDialog } from '@/modules/remote/CloneRepoDialog'
import {
  CredentialPromptDialog,
  type CredentialPromptRequest,
} from '@/modules/remote/CredentialPromptDialog'
import { InitRepoDialog } from '@/modules/remote/InitRepoDialog'
import { RemoteConfigDialog } from '@/modules/remote/RemoteConfigDialog'
import { extractRemoteHostForAuth } from '@/modules/remote/remote-helpers'
import { SettingsDialog, type SettingsSectionId } from '@/modules/settings/SettingsDialog'
import { UpdateDialog } from '@/modules/settings/UpdateDialog'
import { useAppUpdater } from '@/modules/settings/useAppUpdater'
import { RepoCacheDialog } from '@/modules/storage/RepoCacheDialog'
import {
  CreateBranchDialog,
  DeleteBranchDialog,
  MergeDialog,
  RenameBranchDialog,
  SwitchBranchDialog,
  type CreateBranchDialogRequest,
  type MergeRequestTarget,
  type SwitchBranchDialogRequest,
} from '@/modules/workspace/BranchDialogs'
import {
  CreateTagDialog,
  DeleteTagDialog,
  type CreateTagDialogRequest,
} from '@/modules/workspace/TagDialogs'
import { BranchPopover } from '@/modules/workspace/BranchPopover'
import { ApplyPatchDialog } from '@/modules/workspace/ApplyPatchDialog'
import type { ChangeDirContextTarget } from '@/modules/workspace/ChangesListPane'
import {
  partitionDiscardFiles,
  type ChangesViewMode,
} from '@/modules/workspace/changes-tree-helpers'
import {
  CHANGES_VIEW_MODE_KV_KEY,
  COMMIT_DRAFTS_KV_KEY,
  flushCommitDraftsToKv,
  getCommitDraftText,
  mergeCommitDraftMaps,
  parseChangesViewMode,
  parseCommitDraftMap,
  readInitialChangesViewMode,
  readLocalCommitDrafts,
  removeCommitDraft,
  upsertCommitDraft,
  writeLocalChangesViewMode,
  writeLocalCommitDrafts,
  type CommitDraftMap,
} from '@/modules/workspace/commit-drafts'
import { ChangesDedicatedReviewView } from '@/modules/workspace/ChangesDedicatedReviewView'
import { CommitErrorDialog, type CommitErrorDialogState } from '@/modules/workspace/CommitErrorDialog'
import { markConflictFileOpenedExternally } from '@/modules/workspace/ConflictResolverCanvas'
import {
  changeFileKey,
  type ChangesReviewDisplayMode,
  type ChangesReviewScope,
} from '@/modules/workspace/changes-review-helpers'
import type { WorkingTreeSeedDiff } from '@/modules/workspace/useWorkingTreeFileDiffs'
import {
  CherryPickDialog,
  ResetBranchDialog,
  RevertCommitDialog,
  UndoCommitDialog,
} from '@/modules/workspace/CommitActionDialogs'
import { resolveInProgressOp } from '@/modules/workspace/commit-ops-helpers'
import {
  CommitDedicatedReviewView,
  type CommitReviewDisplayMode,
} from '@/modules/workspace/CommitDedicatedReviewView'
import { CompareDedicatedReviewView } from '@/modules/workspace/CompareDedicatedReviewView'
import {
  resolveDefaultBaseBranch,
  type CompareSessionState,
} from '@/modules/workspace/compare-helpers'
import type { DiffFileDescriptor, DiffViewMode } from '@/modules/workspace/DiffViewerPane'
import { FileHistoryDedicatedView } from '@/modules/workspace/FileHistoryDedicatedView'
import {
  DEFAULT_HISTORY_SEARCH_FILTERS,
  hasActiveHistoryFilters,
  timeRangeToSinceDays,
  type FileHistoryDisplayMode,
  type HistorySearchFilters,
} from '@/modules/workspace/file-history-helpers'
import { GitContextMenu, type GitContextMenuState } from '@/modules/workspace/GitContextMenu'
import { GitignoreDialog } from '@/modules/workspace/GitignoreDialog'
import type { HistoryScrollRequest } from '@/modules/workspace/HistoryView'
import { InteractiveRebaseDialog } from '@/modules/workspace/InteractiveRebaseDialog'
import { RebaseDialog } from '@/modules/workspace/RebaseDialog'
import { ReflogDedicatedView } from '@/modules/workspace/ReflogDedicatedView'
import { RepoGitConfigDialog } from '@/modules/workspace/RepoGitConfigDialog'
import { SyncConfirmDialog } from '@/modules/workspace/SyncConfirmDialog'
import {
  computeInteractiveRebaseStats,
  formatRebaseStepBadge,
  type InteractiveRebaseRequest,
  type RebaseRequestTarget,
} from '@/modules/workspace/rebase-helpers'
import { purgeIdleImageCaches } from '@/modules/workspace/image-preview'
import { clearHighlightCache } from '@/modules/workspace/syntax'
import {
  CreateBranchFromStashDialog,
  CreateStashDialog,
  type CreateStashDialogRequest,
} from '@/modules/workspace/StashDialogs'
import { StashDedicatedReviewView } from '@/modules/workspace/StashDedicatedReviewView'
import { WorktreePopover } from '@/modules/workspace/WorktreePopover'
import {
  WorkspaceView,
  type DiscardConfirmOptions,
  type PendingDiscard,
} from '@/modules/workspace/WorkspaceView'
import type { LinePatchPayload } from '@/modules/workspace/diff-line-patch'
import {
  MAX_BRANCH_LOCATE_PAGES,
  computeCommitAncestors,
  createBranchRefResolver,
  resolveBranchTargetCommit,
  resolveHeadCommitHash,
  type BranchCommitTarget,
} from '@/modules/workspace/branch-helpers'
import {
  PULL_STRATEGY_KV_KEY,
  PUSH_REMOTES_KV_KEY,
  buildSyncTooltip,
  parsePullStrategyMap,
  parsePushRemotesMap,
  serializePullStrategyMap,
  serializePushRemotesMap,
  type SyncAction,
  type SyncConfirmOptions,
  type SyncContext,
} from '@/modules/workspace/sync-helpers'
import {
  canReviewWorktreeChanges,
  formatWorktreeShortLabel,
  resolveWorktreeReviewBranchLabel,
} from '@/modules/workspace/worktree-helpers'
import { resolveRepoRefreshPlan } from '@/modules/workspace/refresh-helpers'
import {
  getWorkspaceSnapshot,
  invalidateWorkspaceSnapshot,
  patchWorkspaceSnapshot,
  pruneWorkspaceSnapshots,
  purgeIdleWorkspaceSnapshots,
  trimBackgroundSnapshot,
  type WorkspaceSnapshot,
  type WorkspaceSnapshotMap,
} from '@/modules/workspace/workspace-snapshot-cache'

const DIFF_MODE_STORAGE_KEY = 'monogit.diffMode'
const DIFF_IGNORE_WS_STORAGE_KEY = 'monogit.diffIgnoreWhitespace'
const DIFF_IGNORE_WS_KV_KEY = 'workspace.diffIgnoreWhitespace'
const DIFF_WORD_WRAP_STORAGE_KEY = 'monogit.diffWordWrap'
const DIFF_WORD_WRAP_KV_KEY = 'workspace.diffWordWrap'
const HISTORY_PAGE_SIZE = 100

function readInitialBoolStorage(key: string): boolean {
  if (typeof window === 'undefined') return false
  try {
    const raw = localStorage.getItem(key)
    return raw === '1' || raw === 'true'
  } catch {
    return false
  }
}

function writeLocalBool(key: string, enabled: boolean) {
  try {
    localStorage.setItem(key, enabled ? '1' : '0')
  } catch {
    // 本地热备不可用时仍可通过 SQLite 保存。
  }
}

function readInitialDiffMode(): DiffViewMode {
  if (typeof window === 'undefined') return 'unified'
  try {
    return localStorage.getItem(DIFF_MODE_STORAGE_KEY) === 'split' ? 'split' : 'unified'
  } catch {
    return 'unified'
  }
}

function reconcileSelectedFile(
  nextStatus: RepoStatus,
  prev: StatusFile | null,
): StatusFile | null {
  if (prev) {
    const exactPool = prev.staged ? nextStatus.staged : nextStatus.unstaged
    const exact = exactPool.find((item) => item.path === prev.path)
    if (exact) return exact

    if (!prev.staged && prev.status === 'U') {
      const nextConflict = nextStatus.unstaged.find((item) => item.status === 'U')
      if (nextConflict) return nextConflict
    }

    if (exactPool.length > 0) {
      return exactPool[0]
    }
  }
  const firstConflict = nextStatus.unstaged.find((item) => item.status === 'U')
  return firstConflict ?? nextStatus.unstaged[0] ?? nextStatus.staged[0] ?? null
}

function menuPlacement(
  clientX: number,
  clientY: number,
  triggerEl: HTMLElement | null,
  width: number,
  height: number,
) {
  return {
    ...clampContextMenuPosition(clientX, clientY, width, height, window.innerWidth, window.innerHeight),
    triggerEl,
  }
}

/** 只接受最新请求的结果。静默刷新失败时保留上一次列表。 */
function useRepoListLoader<T>(
  read: (path: string) => Promise<T[]>,
  applyItems: (repoPath: string, items: T[], loaded: boolean) => void,
  setLoading?: (loading: boolean) => void,
) {
  const latest = useRef(0)
  return useCallback(async (repoPath: string | null, silent = false) => {
    const seq = ++latest.current
    if (!repoPath) {
      setLoading?.(false)
      return []
    }
    if (!silent) setLoading?.(true)
    try {
      const items = await read(repoPath)
      if (latest.current === seq) applyItems(repoPath, items, true)
      return items
    } catch {
      if (latest.current === seq && !silent) applyItems(repoPath, [], false)
      return []
    } finally {
      if (latest.current === seq) setLoading?.(false)
    }
  }, [read, applyItems, setLoading])
}

/** 封装 Tauri 异步事件订阅的卸载竞态取消逻辑：若卸载时尚未 resolve 则在回调到达时立即释放。 */
function mountTauriListener<T = void>(
  subscribe: (handler: (payload: T) => void) => Promise<() => void>,
  handler: (payload: T) => void,
): () => void {
  let active = true
  let unlisten: (() => void) | null = null

  void subscribe((payload) => {
    if (!active) return
    handler(payload)
  }).then((fn) => {
    if (active) {
      unlisten = fn
    } else {
      fn()
    }
  })

  return () => {
    active = false
    unlisten?.()
  }
}

function MonoGitWorkspace() {
  const { locale, t } = useI18n()
  const { toast } = useToast()
  const shortcuts = useShortcuts()
  const { setMode: setThemeMode } = useTheme()

  const [groups, setGroups] = useState<RepoGroupRecord[]>([])
  const [repos, setRepos] = useState<RepoRecord[]>([])
  const [tabs, setTabs] = useState<RepoTabsState>(() => readInitialRepoTabs() ?? EMPTY_REPO_TABS)
  const [lastActiveRepoId, setLastActiveRepoId] = useState<string | null>(() => tabs.activeId)
  if (tabs.activeId !== null && lastActiveRepoId !== tabs.activeId) {
    setLastActiveRepoId(tabs.activeId)
  } else if (
    tabs.activeId === null &&
    lastActiveRepoId !== null &&
    !tabs.openIds.includes(lastActiveRepoId)
  ) {
    setLastActiveRepoId(null)
  }
  const activeRepoId =
    tabs.activeId ??
    (lastActiveRepoId && tabs.openIds.includes(lastActiveRepoId) ? lastActiveRepoId : null)
  const [tabsHydrated, setTabsHydrated] = useState(false)
  const [focusSearchToken, setFocusSearchToken] = useState(0)
  const [fetchingAll, setFetchingAll] = useState(false)
  const [batchPushScope, setBatchPushScope] = useState<BatchPushScope | null>(null)
  const [importDialogOpen, setImportDialogOpen] = useState(false)
  const [dragDropOverlayVisible, setDragDropOverlayVisible] = useState(false)
  const [dropHoverGroupId, setDropHoverGroupId] = useState<string | null>(null)
  const [dropSummaryState, setDropSummaryState] = useState<{
    classified: ClassifiedDropResult
    targetGroupId: string | null
  } | null>(null)
  const [importingDropped, setImportingDropped] = useState(false)
  const [pendingRemoveRepo, setPendingRemoveRepo] = useState<RepoRecord | null>(null)
  const [removingRepo, setRemovingRepo] = useState(false)
  const [activeRepoUnavailable, setActiveRepoUnavailable] = useState<{
    repoId: string
    path: string
    reason: RepoUnavailableReason
    errorMessage?: string | null
  } | null>(null)
  const activeRepoUnavailableRef = useRef(activeRepoUnavailable)
  activeRepoUnavailableRef.current = activeRepoUnavailable
  const [missingRepoDialog, setMissingRepoDialog] = useState<RepoMissingDialogState | null>(null)
  const [relocatingRepo, setRelocatingRepo] = useState(false)
  const [retryingRepo, setRetryingRepo] = useState(false)
  const [repoReloadSeq, setRepoReloadSeq] = useState(0)
  const [pendingDeleteGroup, setPendingDeleteGroup] = useState<RepoGroupRecord | null>(null)
  const [deletingGroup, setDeletingGroup] = useState(false)
  const [worktreeSelection, setWorktreeSelection] = useState<{
    repoId: string
    path: string
  } | null>(null)
  const activeWorktreePath =
    worktreeSelection && activeRepoId && worktreeSelection.repoId === activeRepoId
      ? worktreeSelection.path
      : null
  const [activeView, setActiveView] = useState<WorkspaceViewId>('changes')
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(readInitialSidebarCollapsed)
  const [overviewViewMode, setOverviewViewMode] = useState<OverviewViewMode>(
    readInitialOverviewViewMode,
  )
  const [showPlatformIcons, setShowPlatformIcons] = useState<boolean>(
    readInitialShowPlatformIcons,
  )
  const [platformDialogRepoId, setPlatformDialogRepoId] = useState<string | null>(null)
  const [cacheDialogRepo, setCacheDialogRepo] = useState<RepoRecord | null>(null)
  const [diskCacheRefreshKey, setDiskCacheRefreshKey] = useState(0)
  const [savingPlatform, setSavingPlatform] = useState(false)
  const [redetectingPlatform, setRedetectingPlatform] = useState(false)
  const [overviewSubview, setOverviewSubview] = useState<OverviewSubview>('repos')
  const overviewSubviewRef = useRef<OverviewSubview>(overviewSubview)
  overviewSubviewRef.current = overviewSubview
  const [overviewTimeRange, setOverviewTimeRange] = useState<OverviewInsightsTimeRange>(
    readInitialOverviewTimeRange,
  )
  const [overviewAuthorFilter, setOverviewAuthorFilter] = useState<AuthorEmailFilterPref>(
    readInitialAuthorEmailFilterPref,
  )
  const [overviewInsightsState, setOverviewInsightsState] = useState<{
    data: OverviewGlobalInsights | null
    loading: boolean
    error: string | null
    querySignature: string | null
  }>({
    data: null,
    loading: false,
    error: null,
    querySignature: null,
  })
  const [gitEnv, setGitEnv] = useState<GitEnvironment | null>(null)
  const [checkingGit, setCheckingGit] = useState(true)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId>('general')
  const appUpdater = useAppUpdater()
  const [paletteState, setPaletteState] = useState<{
    open: boolean
    mode: CommandPaletteMode
  }>({ open: false, mode: 'all' })
  const paletteOpen = paletteState.open
  const [recentRepoIds, setRecentRepoIds] = useState<string[]>([])
  const recentRepoIdsRef = useRef(recentRepoIds)
  recentRepoIdsRef.current = recentRepoIds
  const [reflogOpen, setReflogOpen] = useState(false)
  const [reflogRefreshToken, setReflogRefreshToken] = useState(0)
  const [compareRefreshToken, setCompareRefreshToken] = useState(0)
  const [fileHistoryRefreshToken, setFileHistoryRefreshToken] = useState(0)
  const [commitReviewOrigin, setCommitReviewOrigin] = useState<'history' | 'reflog'>('history')
  const [repoConfigDialog, setRepoConfigDialog] = useState<{
    open: boolean
    repoPath: string | null
    repoName: string
  }>({ open: false, repoPath: null, repoName: '' })
  const [commitErrorState, setCommitErrorState] = useState<CommitErrorDialogState | null>(null)
  const [applyPatchOpen, setApplyPatchOpen] = useState(false)
  const runManager = useRunManager()
  const [runConfigOpen, setRunConfigOpen] = useState(false)
  const [runSettingsOpen, setRunSettingsOpen] = useState(false)
  const [stoppingAppRunId, setStoppingAppRunId] = useState<string | null>(null)
  const [shuttingDownEmulatorRunId, setShuttingDownEmulatorRunId] = useState<string | null>(null)
  const [shuttingDownDeviceId, setShuttingDownDeviceId] = useState<string | null>(null)
  const runTriggerRef = useRef<HTMLDivElement>(null)

  // 按仓库工作树路径缓存已访问工作区快照（M1/M2/M3.1），消除切标签时的清空与重渲染抖动
  const [workspaceSnapshots, setWorkspaceSnapshots] = useState<WorkspaceSnapshotMap>({})
  const workspaceSnapshotsRef = useRef<WorkspaceSnapshotMap>(workspaceSnapshots)

  const applyWorkspaceSnapshotTransform = useCallback(
    (transform: (cache: WorkspaceSnapshotMap) => WorkspaceSnapshotMap) => {
      const current = workspaceSnapshotsRef.current
      const next = transform(current)
      if (next === current) return
      workspaceSnapshotsRef.current = next
      setWorkspaceSnapshots(next)
    },
    [],
  )

  const updateWorkspaceSnapshot = useCallback(
    (repoPath: string, patch: Partial<WorkspaceSnapshot>) => {
      if (!repoPath) return
      applyWorkspaceSnapshotTransform((prev) => patchWorkspaceSnapshot(prev, repoPath, patch))
    },
    [applyWorkspaceSnapshotTransform],
  )

  const invalidateRepoSnapshot = useCallback(
    (repoPath: string | null) => {
      if (!repoPath) return
      applyWorkspaceSnapshotTransform((prev) => invalidateWorkspaceSnapshot(prev, repoPath))
    },
    [applyWorkspaceSnapshotTransform],
  )

  // 工作区加载态与视图偏好（M1）
  const [loadingStatus, setLoadingStatus] = useState(false)
  const [loadingDiff, setLoadingDiff] = useState(false)
  const [diffMode, setDiffModeState] = useState<DiffViewMode>(readInitialDiffMode)
  const [diffIgnoreWhitespace, setDiffIgnoreWhitespaceState] = useState<boolean>(() =>
    readInitialBoolStorage(DIFF_IGNORE_WS_STORAGE_KEY),
  )
  const diffIgnoreWhitespaceRef = useRef<boolean>(diffIgnoreWhitespace)
  diffIgnoreWhitespaceRef.current = diffIgnoreWhitespace
  const [diffWordWrap, setDiffWordWrapState] = useState<boolean>(() =>
    readInitialBoolStorage(DIFF_WORD_WRAP_STORAGE_KEY),
  )
  const [changesViewMode, setChangesViewModeState] = useState<ChangesViewMode>(
    readInitialChangesViewMode,
  )
  const [commitDrafts, setCommitDrafts] = useState<CommitDraftMap>(readLocalCommitDrafts)
  const commitDraftsRef = useRef<CommitDraftMap>(commitDrafts)
  commitDraftsRef.current = commitDrafts
  const draftsReadyRef = useRef(false)
  const draftLocalTimerRef = useRef<number | null>(null)
  const draftKvTimerRef = useRef<number | null>(null)
  const [mutating, setMutating] = useState(false)
  const [committing, setCommitting] = useState(false)
  const [pendingDiscard, setPendingDiscard] = useState<PendingDiscard | null>(null)

  // 分支、标签、远端同步、储藏与工作树（M2 / M3.1）
  const [loadingBranches, setLoadingBranches] = useState(false)
  const [pushRemotesByRepo, setPushRemotesByRepo] = useState<Record<string, string[]>>({})
  const [pullStrategyByRepo, setPullStrategyByRepo] = useState<Record<string, PullStrategy>>({})
  const [cloneDialogState, setCloneDialogState] = useState<{
    open: boolean
    groupId: string | null
  }>({ open: false, groupId: null })
  const [initDialogState, setInitDialogState] = useState<{
    open: boolean
    groupId: string | null
    initialPath: string | null
    openTab: boolean
    fromNonGitFallback: boolean
  }>({
    open: false,
    groupId: null,
    initialPath: null,
    openTab: true,
    fromNonGitFallback: false,
  })
  const [gitignoreTargetFile, setGitignoreTargetFile] = useState<StatusFile | null>(null)
  const [remoteConfigState, setRemoteConfigState] = useState<{
    open: boolean
    repoPath: string | null
    repoName: string
    remotes: RemoteInfo[] | null
    initialMode: 'list' | 'add' | 'edit'
    initialRemoteName: string | null
  }>({
    open: false,
    repoPath: null,
    repoName: '',
    remotes: null,
    initialMode: 'list',
    initialRemoteName: null,
  })
  const [credentialPrompt, setCredentialPrompt] = useState<CredentialPromptRequest | null>(
    null,
  )
  const [createTagRequest, setCreateTagRequest] = useState<CreateTagDialogRequest | null>(null)
  const [pendingDeleteTag, setPendingDeleteTag] = useState<TagInfo | null>(null)
  const [syncingAction, setSyncingAction] = useState<SyncAction | null>(null)
  const [pendingSyncAction, setPendingSyncAction] = useState<SyncAction | null>(null)
  const [gitContextMenu, setGitContextMenu] = useState<GitContextMenuState | null>(null)
  const [createBranchRequest, setCreateBranchRequest] = useState<CreateBranchDialogRequest | null>(null)
  const [pendingRenameBranch, setPendingRenameBranch] = useState<BranchInfo | null>(null)
  const [pendingDeleteBranch, setPendingDeleteBranch] = useState<BranchInfo | null>(null)
  const [mergeDialog, setMergeDialog] = useState<{
    open: boolean
    target: MergeRequestTarget | null
  }>({ open: false, target: null })
  const [pendingSwitchBranch, setPendingSwitchBranch] = useState<SwitchBranchDialogRequest | null>(
    null,
  )
  const [focusedBranchKey, setFocusedBranchKey] = useState<string | null>(null)
  const [pendingAbortOp, setPendingAbortOp] = useState<InProgressOpKind | null>(null)
  const lastAbortOpRef = useRef<InProgressOpKind | null>(null)
  if (pendingAbortOp) {
    lastAbortOpRef.current = pendingAbortOp
  }
  const [pendingUndoOpen, setPendingUndoOpen] = useState(false)
  const [revertDialogCommit, setRevertDialogCommit] = useState<CommitSummary | null>(null)
  const [resetDialogCommit, setResetDialogCommit] = useState<CommitSummary | null>(null)
  const [cherryPickDialogCommit, setCherryPickDialogCommit] = useState<CommitSummary | null>(
    null,
  )
  const [rebaseTarget, setRebaseTarget] = useState<RebaseRequestTarget | null>(null)
  const [interactiveRebaseRequest, setInteractiveRebaseRequest] =
    useState<InteractiveRebaseRequest | null>(null)
  const [pendingSkipRebase, setPendingSkipRebase] = useState(false)
  const [commitDraftSeed, setCommitDraftSeed] = useState<{ text: string; seq: number } | null>(
    null,
  )
  const commitDraftSeedSeqRef = useRef(0)
  const [loadingStashes, setLoadingStashes] = useState(false)
  const [createStashRequest, setCreateStashRequest] = useState<CreateStashDialogRequest | null>(
    null,
  )
  const [branchFromStashTarget, setBranchFromStashTarget] = useState<StashEntry | null>(null)
  const [pendingDropStash, setPendingDropStash] = useState<StashEntry | null>(null)
  const [pendingClearStashes, setPendingClearStashes] = useState(false)
  const [pendingRestoreStashFile, setPendingRestoreStashFile] = useState<{
    entry: StashEntry
    file: StashFileChange
  } | null>(null)
  const [stashReview, setStashReview] = useState<{
    hash: string
    reference: string
    fileIndex: number
  } | null>(null)
  const [stashFileResult, setStashFileResult] = useState<{
    key: string
    files: StashFileChange[]
  } | null>(null)
  const [loadingWorktrees, setLoadingWorktrees] = useState(false)
  const [pendingRemoveWorktree, setPendingRemoveWorktree] = useState<WorktreeInfo | null>(null)
  const [pendingMergeWorktree, setPendingMergeWorktree] = useState<WorktreeInfo | null>(null)
  const [pendingLockWorktree, setPendingLockWorktree] = useState<WorktreeInfo | null>(null)

  // 提交历史与 Commit Diff（M2）
  const [historyCurrentOnly, setHistoryCurrentOnly] = useState(false)
  const [historySearchFilters, setHistorySearchFilters] = useState<HistorySearchFilters>(
    DEFAULT_HISTORY_SEARCH_FILTERS,
  )
  const [insightsState, setInsightsState] = useState<{
    repoPath: string | null
    codeStats: RepoCodeStats | null
    heatmap: RepoActivityHeatmap | null
    radar: RepoBloatRadar | null
    loading: boolean
    codeStatsError: string | null
    heatmapError: string | null
    radarError: string | null
  }>({
    repoPath: null,
    codeStats: null,
    heatmap: null,
    radar: null,
    loading: false,
    codeStatsError: null,
    heatmapError: null,
    radarError: null,
  })
  const [loadingHistory, setLoadingHistory] = useState(false)
  const [loadingMoreHistory, setLoadingMoreHistory] = useState(false)
  const [historyScrollRequest, setHistoryScrollRequest] =
    useState<HistoryScrollRequest | null>(null)
  const [loadingCommitFiles, setLoadingCommitFiles] = useState(false)
  const [historyReview, setHistoryReview] = useState<{
    mode: CommitReviewDisplayMode
    fileIndex: number
  } | null>(null)
  const [fileHistoryView, setFileHistoryView] = useState<{
    filePath: string
    initialMode: FileHistoryDisplayMode
    initialRev: string | null
  } | null>(null)
  const [compareSession, setCompareSession] = useState<CompareSessionState | null>(null)
  const [compareBaseCommit, setCompareBaseCommit] = useState<CommitSummary | null>(null)
  const [changesReview, setChangesReview] = useState<{
    origin: 'changes' | 'worktree'
    repoPath: string
    worktreeLabel: string | null
    fallbackBranchLabel: string
    mode: ChangesReviewDisplayMode
    scope: ChangesReviewScope
    fileKey: string | null
    seedDiff: WorkingTreeSeedDiff | null
  } | null>(null)
  const changesReviewRef = useRef(changesReview)
  changesReviewRef.current = changesReview
  const hasDedicatedOverlay = Boolean(
    reflogOpen ||
      stashReview ||
      changesReview ||
      historyReview ||
      fileHistoryView ||
      compareSession,
  )
  const [detachedReviewStatus, setDetachedReviewStatus] = useState<RepoStatus | null>(null)
  const [loadingDetachedReviewStatus, setLoadingDetachedReviewStatus] = useState(false)
  const detachedReviewStatusReqSeq = useRef(0)

  const statusReqSeq = useRef(0)
  const diffReqSeq = useRef(0)
  const remotesReqSeq = useRef(0)
  const authQueueRef = useRef<
    Array<{
      host: string
      reason?: string | null
      resolve: (auth: RemoteAuthInput | null) => void
    }>
  >([])
  const activeAuthEntryRef = useRef<{
    host: string
    reason?: string | null
    resolve: (auth: RemoteAuthInput | null) => void
  } | null>(null)
  const repoGitConfigReqSeq = useRef(0)
  const historyReqSeq = useRef(0)
  const historyScrollSeqRef = useRef(0)
  const commitFilesReqSeq = useRef(0)
  const insightsReqSeq = useRef(0)
  const insightsDirtyRef = useRef(false)
  const overviewInsightsReqSeq = useRef(0)
  const overviewInsightsDirtyRef = useRef(false)

  const reviewSeedRef = useRef<WorkingTreeSeedDiff | null>(null)
  const activeViewRef = useRef<WorkspaceViewId>(activeView)
  activeViewRef.current = activeView
  const historyCurrentOnlyRef = useRef(historyCurrentOnly)
  historyCurrentOnlyRef.current = historyCurrentOnly
  const historySearchFiltersRef = useRef(historySearchFilters)
  historySearchFiltersRef.current = historySearchFilters
  const reflogOpenRef = useRef(reflogOpen)
  reflogOpenRef.current = reflogOpen
  const compareSessionRef = useRef(compareSession)
  compareSessionRef.current = compareSession
  const fileHistoryViewRef = useRef(fileHistoryView)
  fileHistoryViewRef.current = fileHistoryView
  const historyDirtyRef = useRef(false)
  const worktreesDirtyRef = useRef(false)
  const refreshHistoryRef = useRef<((repoPath: string | null, silent?: boolean) => Promise<CommitSummary | null>) | null>(null)

  const activeRepo = useMemo(
    () => repos.find((item) => item.id === activeRepoId) ?? null,
    [repos, activeRepoId],
  )
  const activeRepoRef = useRef<RepoRecord | null>(activeRepo)
  activeRepoRef.current = activeRepo
  const activeRepoBasePath = activeRepo?.path ?? null
  const activeRepoBasePathRef = useRef<string | null>(activeRepoBasePath)
  activeRepoBasePathRef.current = activeRepoBasePath
  const activeWorktreePathRef = useRef<string | null>(activeWorktreePath)
  activeWorktreePathRef.current = activeWorktreePath
  const effectiveRepoPath = activeWorktreePath ?? activeRepoBasePath
  const effectiveRepoPathRef = useRef<string | null>(effectiveRepoPath)
  effectiveRepoPathRef.current = effectiveRepoPath
  const isActiveRepoUnavailable = Boolean(
    activeRepo &&
      activeRepoUnavailable &&
      activeRepoUnavailable.repoId === activeRepo.id &&
      activeRepoUnavailable.path === activeRepo.path &&
      effectiveRepoPath === activeRepo.path,
  )

  const activeSnapshot = useMemo(
    () => getWorkspaceSnapshot(workspaceSnapshots, effectiveRepoPath),
    [workspaceSnapshots, effectiveRepoPath],
  )
  const status = activeSnapshot.status
  const selectedFile = activeSnapshot.selectedFile
  const activeDiff =
    activeSnapshot.activeDiff &&
    activeSnapshot.activeDiffIgnoreWhitespace === diffIgnoreWhitespace
      ? activeSnapshot.activeDiff
      : null
  const branches = activeSnapshot.branches
  const tags = activeSnapshot.tags
  const remotes = activeSnapshot.remotes
  const remotesLoadedPath = activeSnapshot.remotesLoaded ? effectiveRepoPath : null
  const stashes = activeSnapshot.stashes
  const worktrees = activeSnapshot.worktrees
  const activeRepoGitConfig = activeSnapshot.gitConfig
  const commits = activeSnapshot.commits
  const historyHasMore = activeSnapshot.historyHasMore
  const historyNextSkip = activeSnapshot.historyNextSkip
  const selectedCommit = activeSnapshot.selectedCommit
  const commitFiles = activeSnapshot.commitFiles

  const selectedFileRef = useRef<StatusFile | null>(null)
  selectedFileRef.current = selectedFile
  const selectedCommitRef = useRef<CommitSummary | null>(null)
  selectedCommitRef.current = selectedCommit
  const commitsRef = useRef<CommitSummary[]>(commits)
  commitsRef.current = commits

  const activeWorktree = useMemo(
    () =>
      effectiveRepoPath
        ? worktrees.find((wt) => wt.path === effectiveRepoPath) ?? null
        : null,
    [worktrees, effectiveRepoPath],
  )
  const mainWorktreePath = useMemo(
    () => worktrees.find((wt) => wt.isMain)?.path ?? activeRepoBasePath,
    [worktrees, activeRepoBasePath],
  )

  const reposRef = useRef(repos)
  reposRef.current = repos
  const pushRemotesByRepoRef = useRef(pushRemotesByRepo)
  pushRemotesByRepoRef.current = pushRemotesByRepo

  const visibleOpenIds = useMemo(
    () => resolveScopedOpenIds(tabs.openIds, repos, tabs.activeGroupId),
    [repos, tabs.activeGroupId, tabs.openIds],
  )
  const visibleOpenIdsRef = useRef(visibleOpenIds)
  visibleOpenIdsRef.current = visibleOpenIds

  const openTabForRepo = useCallback((id: string, groupIdOverride?: string | null) => {
    const resolvedGroupId =
      groupIdOverride !== undefined
        ? groupIdOverride
        : (reposRef.current.find((item) => item.id === id)?.groupId ?? null)
    setTabs((prev) => openRepoTab(prev, id, resolvedGroupId))
  }, [])

  const showOverview = tabs.activeId === null
  const showOverviewRef = useRef(showOverview)
  showOverviewRef.current = showOverview
  const pendingCliDrainedRef = useRef(false)
  const allRepoPaths = useMemo(() => repos.map((item) => item.path), [repos])
  const trackedRepoPaths = useMemo(() => {
    const pathById = new Map(repos.map((item) => [item.id, item.path]))
    return tabs.openIds
      .map((id) => pathById.get(id))
      .filter((path): path is string => path !== undefined)
  }, [repos, tabs.openIds])

  const {
    summaries,
    refresh: refreshSummaries,
    patchFromStatus: patchSummaryFromStatus,
    patchHasRemote: patchSummaryHasRemote,
    patchError: patchSummaryError,
  } = useRepoSummaries({
    allPaths: allRepoPaths,
    trackedPaths: trackedRepoPaths,
    overviewVisible: showOverview,
    hydrated: tabsHydrated,
  })

  const activeRepoSummary = activeRepo ? summaries[activeRepo.path] : undefined
  const effectiveMainSummary =
    activeRepo &&
    effectiveRepoPath === activeRepo.path &&
    activeRepoSummary &&
    !activeRepoSummary.error
      ? activeRepoSummary
      : null

  const setActiveWorktreePath = useCallback(
    (nextPath: string | null) => {
      const repoId = activeRepoRef.current?.id ?? null
      if (!nextPath || !repoId) {
        setWorktreeSelection(null)
        return
      }
      const prevPath = effectiveRepoPathRef.current
      if (prevPath && prevPath !== nextPath) {
        const prevSnap = workspaceSnapshotsRef.current[prevPath]
        const targetSnap = workspaceSnapshotsRef.current[nextPath]
        if (
          prevSnap &&
          prevSnap.worktrees.some((wt) => wt.path === nextPath) &&
          (!targetSnap || !targetSnap.worktreesLoaded)
        ) {
          updateWorkspaceSnapshot(nextPath, {
            worktrees: prevSnap.worktrees,
            worktreesLoaded: true,
          })
        }
      }
      setWorktreeSelection({ repoId, path: nextPath })
    },
    [updateWorkspaceSnapshot],
  )

  const setDiffMode = useCallback((next: DiffViewMode) => {
    setDiffModeState(next)
    try {
      localStorage.setItem(DIFF_MODE_STORAGE_KEY, next)
    } catch {
      // ignore storage errors
    }
  }, [])

  const handleChangesViewModeChange = useCallback((next: ChangesViewMode) => {
    setChangesViewModeState(next)
    writeLocalChangesViewMode(next)
    void kvSet(CHANGES_VIEW_MODE_KV_KEY, next, true).catch(() => {})
  }, [])

  const saveDraftsToKv = useCallback((drafts: CommitDraftMap) => {
    // 恢复完成前或数据库读取失败时，不用不完整的本地副本覆盖 SQLite。
    if (draftsReadyRef.current) void flushCommitDraftsToKv(drafts).catch(() => {})
  }, [])

  const flushDraftsNow = useCallback(() => {
    if (!draftsReadyRef.current && draftLocalTimerRef.current === null && draftKvTimerRef.current === null) {
      return
    }
    if (draftLocalTimerRef.current !== null) {
      window.clearTimeout(draftLocalTimerRef.current)
      draftLocalTimerRef.current = null
    }
    if (draftKvTimerRef.current !== null) {
      window.clearTimeout(draftKvTimerRef.current)
      draftKvTimerRef.current = null
    }
    const pruned = writeLocalCommitDrafts(commitDraftsRef.current)
    commitDraftsRef.current = pruned
    saveDraftsToKv(pruned)
  }, [saveDraftsToKv])

  const handleCommitDraftChange = useCallback((repoPath: string, text: string) => {
    const next = upsertCommitDraft(commitDraftsRef.current, repoPath, text)
    if (next === commitDraftsRef.current) return
    commitDraftsRef.current = next
    setCommitDrafts(next)

    if (draftLocalTimerRef.current === null) {
      draftLocalTimerRef.current = window.setTimeout(() => {
        draftLocalTimerRef.current = null
        writeLocalCommitDrafts(commitDraftsRef.current)
      }, 150)
    }

    if (draftKvTimerRef.current !== null) {
      window.clearTimeout(draftKvTimerRef.current)
    }
    draftKvTimerRef.current = window.setTimeout(() => {
      draftKvTimerRef.current = null
      saveDraftsToKv(commitDraftsRef.current)
    }, 400)
  }, [saveDraftsToKv])

  const clearCommitDraftFor = useCallback((repoPath: string) => {
    const next = removeCommitDraft(commitDraftsRef.current, repoPath)
    if (next === commitDraftsRef.current) return
    commitDraftsRef.current = next
    setCommitDrafts(next)
    writeLocalCommitDrafts(next)
    saveDraftsToKv(next)
  }, [saveDraftsToKv])

  const refreshGitEnv = useCallback(async () => {
    setCheckingGit(true)
    try {
      const env = await gitEnvironment()
      setGitEnv(env)
    } catch {
      setGitEnv(null)
    } finally {
      setCheckingGit(false)
    }
  }, [])

  useEffect(() => {
    let active = true
    const loadRepos = async () => {
      const [
        groupItems,
        list,
        storedTabs,
        storedPushRemotes,
        storedPullStrategies,
        storedDrafts,
        storedViewMode,
        storedIgnoreWs,
        storedWordWrap,
        storedSidebarCollapsed,
        storedOverviewViewMode,
        storedShowPlatformIcons,
      ] = await Promise.all([
        repoGroupList(),
        repoList(),
        kvGet(REPO_TABS_KV_KEY).catch(() => null),
        kvGet(PUSH_REMOTES_KV_KEY).catch(() => null),
        kvGet(PULL_STRATEGY_KV_KEY).catch(() => null),
        kvGet(COMMIT_DRAFTS_KV_KEY).catch(() => undefined),
        kvGet(CHANGES_VIEW_MODE_KV_KEY).catch(() => null),
        kvGet(DIFF_IGNORE_WS_KV_KEY).catch(() => null),
        kvGet(DIFF_WORD_WRAP_KV_KEY).catch(() => null),
        kvGet(SIDEBAR_COLLAPSED_KV_KEY).catch(() => null),
        kvGet(OVERVIEW_VIEW_MODE_KV_KEY).catch(() => null),
        kvGet(SHOW_PLATFORM_ICONS_KV_KEY).catch(() => null),
      ])
      if (!active) return
      setGroups(groupItems)
      setRepos(list)
      const missingPlatformIds = list.filter((item) => !item.platformAuto).map((item) => item.id)
      if (missingPlatformIds.length > 0) {
        void repoDetectPlatforms(missingPlatformIds, false)
          .then((detected) => {
            if (!active || detected.length === 0) return
            const byId = new Map(detected.map((item) => [item.id, item]))
            setRepos((prev) => prev.map((item) => byId.get(item.id) ?? item))
          })
          .catch(() => {})
      }
      setPushRemotesByRepo(parsePushRemotesMap(storedPushRemotes?.value))
      setPullStrategyByRepo(parsePullStrategyMap(storedPullStrategies?.value))
      const mergedDrafts = mergeCommitDraftMaps(
        mergeCommitDraftMaps(readLocalCommitDrafts(), commitDraftsRef.current),
        parseCommitDraftMap(storedDrafts?.value),
      )
      draftsReadyRef.current = storedDrafts !== undefined
      commitDraftsRef.current = mergedDrafts
      setCommitDrafts(mergedDrafts)
      writeLocalCommitDrafts(mergedDrafts)
      if (storedViewMode?.value) {
        const nextMode = parseChangesViewMode(storedViewMode.value)
        setChangesViewModeState(nextMode)
        writeLocalChangesViewMode(nextMode)
      }
      if (storedIgnoreWs?.value !== undefined) {
        const nextIgnoreWs = storedIgnoreWs.value === '1' || storedIgnoreWs.value === 'true'
        diffIgnoreWhitespaceRef.current = nextIgnoreWs
        setDiffIgnoreWhitespaceState(nextIgnoreWs)
        writeLocalBool(DIFF_IGNORE_WS_STORAGE_KEY, nextIgnoreWs)
      }
      if (storedWordWrap?.value !== undefined) {
        const nextWordWrap = storedWordWrap.value === '1' || storedWordWrap.value === 'true'
        setDiffWordWrapState(nextWordWrap)
        writeLocalBool(DIFF_WORD_WRAP_STORAGE_KEY, nextWordWrap)
      }
      if (storedSidebarCollapsed?.value !== undefined) {
        const nextCollapsed = parseSidebarCollapsed(storedSidebarCollapsed.value)
        setSidebarCollapsed(nextCollapsed)
        writeLocalSidebarCollapsed(nextCollapsed)
      }
      if (storedOverviewViewMode?.value) {
        const nextOverviewMode = parseOverviewViewMode(storedOverviewViewMode.value)
        setOverviewViewMode(nextOverviewMode)
        writeLocalOverviewViewMode(nextOverviewMode)
      }
      if (storedShowPlatformIcons?.value !== undefined) {
        const nextShowPlatformIcons = parseShowPlatformIcons(storedShowPlatformIcons.value)
        setShowPlatformIcons(nextShowPlatformIcons)
        writeLocalShowPlatformIcons(nextShowPlatformIcons)
      }
      setRecentRepoIds((prev) => {
        const known = new Set(list.map((item) => item.id))
        const kept = prev.filter((id) => known.has(id))
        if (kept.length > 0) return kept
        return [...list]
          .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
          .slice(0, 8)
          .map((item) => item.id)
      })
      // 首次启动无标签存档时沿用旧版行为：自动打开列表中的第一个仓库
      const nextTabs = reconcileRepoTabs(
        parseRepoTabsState(storedTabs?.value) ?? readInitialRepoTabs(),
        list.map((item) => item.id),
        list[0]?.id ?? null,
        {
          validGroupIds: groupItems.map((item) => item.id),
          repoGroupById: new Map(list.map((item) => [item.id, item.groupId])),
        },
      )
      setTabs(nextTabs)
      writeLocalRepoTabs(nextTabs)
      setTabsHydrated(true)
    }
    void loadRepos().catch(() => {})
    void refreshGitEnv()
    return () => {
      active = false
    }
  }, [refreshGitEnv])

  const loadDiffFor = useCallback(
    async (
      repoPath: string,
      file: StatusFile | null,
      ignoreWhitespaceOverride?: boolean,
      silent = false,
    ) => {
      const seq = ++diffReqSeq.current
      const ignoreWhitespace = ignoreWhitespaceOverride ?? diffIgnoreWhitespaceRef.current
      if (!file) {
        reviewSeedRef.current = null
        updateWorkspaceSnapshot(repoPath, { activeDiff: null })
        setLoadingDiff(false)
        return
      }
      const cached = workspaceSnapshotsRef.current[repoPath]
      const hasMatchingCachedDiff = Boolean(
        silent &&
          cached?.activeDiff &&
          cached.activeDiff.path === file.path &&
          cached.activeDiff.staged === file.staged &&
          cached.activeDiffIgnoreWhitespace === ignoreWhitespace,
      )
      if (!hasMatchingCachedDiff) {
        reviewSeedRef.current = null
        setLoadingDiff(true)
      } else if (cached?.activeDiff) {
        reviewSeedRef.current = {
          file,
          diff: cached.activeDiff,
          ignoreWhitespace,
        }
      }
      try {
        const diff = await repoDiffFile(
          repoPath,
          file.path,
          file.staged,
          !file.staged && file.status === '?',
          ignoreWhitespace,
        )
        if (diffReqSeq.current === seq) {
          reviewSeedRef.current = { file, diff, ignoreWhitespace }
          updateWorkspaceSnapshot(repoPath, {
            activeDiff: diff,
            activeDiffIgnoreWhitespace: ignoreWhitespace,
          })
        }
      } catch (err) {
        if (diffReqSeq.current === seq) {
          if (!silent) {
            reviewSeedRef.current = null
            updateWorkspaceSnapshot(repoPath, { activeDiff: null })
          }
          toast({
            title: t('workspace.toast.operationFailed'),
            description: formatInvokeError(err),
            variant: 'danger',
          })
        }
      } finally {
        if (diffReqSeq.current === seq) {
          setLoadingDiff(false)
        }
      }
    },
    [t, toast, updateWorkspaceSnapshot],
  )

  const handleDiffIgnoreWhitespaceChange = useCallback(
    (next: boolean) => {
      diffIgnoreWhitespaceRef.current = next
      setDiffIgnoreWhitespaceState(next)
      writeLocalBool(DIFF_IGNORE_WS_STORAGE_KEY, next)
      void kvSet(DIFF_IGNORE_WS_KV_KEY, next ? '1' : '0', true).catch(() => {})
      if (
        effectiveRepoPathRef.current &&
        selectedFileRef.current &&
        !changesReviewRef.current
      ) {
        void loadDiffFor(effectiveRepoPathRef.current, selectedFileRef.current, next)
      }
    },
    [loadDiffFor],
  )

  const handleDiffWordWrapChange = useCallback((next: boolean) => {
    setDiffWordWrapState(next)
    writeLocalBool(DIFF_WORD_WRAP_STORAGE_KEY, next)
    void kvSet(DIFF_WORD_WRAP_KV_KEY, next ? '1' : '0', true).catch(() => {})
  }, [])

  const refreshRepoStatus = useCallback(
    async (
      repoPath: string | null,
      preferredFile?: StatusFile | null,
      silent = false,
    ) => {
      const seq = ++statusReqSeq.current
      const historySeqAtStart = historyReqSeq.current
      if (!repoPath) {
        setLoadingStatus(false)
        return null
      }
      if (!silent) {
        setLoadingStatus(true)
      }
      try {
        const nextStatus = await repoStatus(repoPath)
        if (statusReqSeq.current !== seq) return null

        const existingSnapshot = workspaceSnapshotsRef.current[repoPath]
        const prevHead = existingSnapshot?.status?.headCommit?.hash ?? null
        const nextHead = nextStatus.headCommit?.hash ?? null

        setActiveRepoUnavailable((prev) =>
          prev && prev.path === repoPath ? null : prev,
        )
        const fallbackFile =
          preferredFile !== undefined
            ? preferredFile
            : (existingSnapshot?.selectedFile ?? null)
        const nextSelected = reconcileSelectedFile(nextStatus, fallbackFile)
        updateWorkspaceSnapshot(repoPath, {
          status: nextStatus,
          statusLoaded: true,
          selectedFile: nextSelected,
        })
        if (nextStatus.branch) {
          setRepos((prev) =>
            prev.some((item) => item.path === repoPath && item.headLabel !== nextStatus.branch)
              ? prev.map((item) =>
                  item.path === repoPath && item.headLabel !== nextStatus.branch
                    ? { ...item, headLabel: nextStatus.branch }
                    : item,
                )
              : prev,
          )
        }
        if (reposRef.current.some((item) => item.path === repoPath)) {
          const hasRemoteHint =
            existingSnapshot?.remotesLoaded ? existingSnapshot.remotes.length > 0 : undefined
          patchSummaryFromStatus(repoPath, nextStatus, hasRemoteHint)
        }

        if (!changesReviewRef.current) {
          await loadDiffFor(repoPath, nextSelected, undefined, silent)
        }
        if (
          prevHead !== null &&
          nextHead !== prevHead &&
          historyReqSeq.current === historySeqAtStart
        ) {
          if (activeViewRef.current === 'history') {
            historyDirtyRef.current = false
            void refreshHistoryRef.current?.(repoPath, true)
          } else {
            historyDirtyRef.current = true
          }
        }
        return nextStatus
      } catch (err) {
        if (statusReqSeq.current === seq) {
          const parsedRepoErr = parseRepoInvokeError(err)
          if (parsedRepoErr.kind === 'missing' || parsedRepoErr.kind === 'not-git') {
            const currentActiveRepo = activeRepoRef.current
            const currentBasePath = activeRepoBasePathRef.current
            const currentWorktreePath = activeWorktreePathRef.current
            if (
              currentWorktreePath &&
              repoPath === currentWorktreePath &&
              currentBasePath &&
              repoPath !== currentBasePath
            ) {
              invalidateRepoSnapshot(repoPath)
              setActiveWorktreePath(null)
              toast({
                title: t('repoMissing.worktreeFallbackToast'),
                variant: 'warning',
                duration: 3200,
              })
              return null
            }
            if (currentActiveRepo && currentActiveRepo.path === repoPath) {
              invalidateRepoSnapshot(repoPath)
              patchSummaryError(repoPath, parsedRepoErr.kind, parsedRepoErr.message)
              setActiveRepoUnavailable((prev) => ({
                repoId: currentActiveRepo.id,
                path: repoPath,
                reason: parsedRepoErr.kind as RepoUnavailableReason,
                errorMessage:
                  prev && prev.repoId === currentActiveRepo.id && prev.path === repoPath
                    ? prev.errorMessage
                    : null,
              }))
              return null
            }
          }
          toast({
            title: t('workspace.toast.operationFailed'),
            description: formatInvokeError(err),
            variant: 'danger',
          })
        }
        return null
      } finally {
        if (statusReqSeq.current === seq) {
          setLoadingStatus(false)
        }
      }
    },
    [
      invalidateRepoSnapshot,
      loadDiffFor,
      patchSummaryError,
      patchSummaryFromStatus,
      setActiveWorktreePath,
      t,
      toast,
      updateWorkspaceSnapshot,
    ],
  )

  const clearChangesReviewState = useCallback(() => {
    changesReviewRef.current = null
    setChangesReview(null)
    detachedReviewStatusReqSeq.current += 1
    setDetachedReviewStatus(null)
    setLoadingDetachedReviewStatus(false)
  }, [])

  const clearAllDedicatedOverlays = useCallback(() => {
    setReflogOpen(false)
    setHistoryReview(null)
    clearChangesReviewState()
    setStashReview(null)
    setFileHistoryView(null)
    setCompareSession(null)
  }, [clearChangesReviewState])

  const navigateToWorkspaceView = useCallback(
    (view: WorkspaceViewId) => {
      clearAllDedicatedOverlays()
      setActiveView(view)
      if (showOverview && activeRepoId) {
        openTabForRepo(activeRepoId)
      }
    },
    [activeRepoId, clearAllDedicatedOverlays, openTabForRepo, showOverview],
  )

  const refreshDetachedReviewStatus = useCallback(
    async (targetRepoPath: string, silent = false, resetBeforeLoad = false) => {
      const seq = ++detachedReviewStatusReqSeq.current
      if (resetBeforeLoad) {
        setDetachedReviewStatus(null)
      }
      if (!silent) {
        setLoadingDetachedReviewStatus(true)
      }
      try {
        const nextStatus = await repoStatus(targetRepoPath)
        if (detachedReviewStatusReqSeq.current !== seq) return null
        setDetachedReviewStatus(nextStatus)
        return nextStatus
      } catch (err) {
        if (detachedReviewStatusReqSeq.current === seq) {
          toast({
            title: t('workspace.toast.operationFailed'),
            description: formatInvokeError(err),
            variant: 'danger',
          })
        }
        return null
      } finally {
        if (detachedReviewStatusReqSeq.current === seq) {
          setLoadingDetachedReviewStatus(false)
        }
      }
    },
    [t, toast],
  )

  const applyBranchesSnapshot = useCallback(
    (repoPath: string, items: BranchInfo[], loaded: boolean) => {
      updateWorkspaceSnapshot(repoPath, { branches: items, branchesLoaded: loaded })
    },
    [updateWorkspaceSnapshot],
  )
  const applyTagsSnapshot = useCallback(
    (repoPath: string, items: TagInfo[], loaded: boolean) => {
      updateWorkspaceSnapshot(repoPath, { tags: items, tagsLoaded: loaded })
    },
    [updateWorkspaceSnapshot],
  )
  const applyStashesSnapshot = useCallback(
    (repoPath: string, items: StashEntry[], loaded: boolean) => {
      updateWorkspaceSnapshot(repoPath, { stashes: items, stashesLoaded: loaded })
    },
    [updateWorkspaceSnapshot],
  )
  const applyWorktreesSnapshot = useCallback(
    (repoPath: string, items: WorktreeInfo[], loaded: boolean) => {
      updateWorkspaceSnapshot(repoPath, { worktrees: items, worktreesLoaded: loaded })
    },
    [updateWorkspaceSnapshot],
  )

  const loadBranches = useRepoListLoader(repoBranches, applyBranchesSnapshot, setLoadingBranches)
  const loadTags = useRepoListLoader(repoTags, applyTagsSnapshot)
  const loadStashes = useRepoListLoader(repoStashList, applyStashesSnapshot, setLoadingStashes)
  const loadWorktrees = useRepoListLoader(repoWorktrees, applyWorktreesSnapshot, setLoadingWorktrees)

  const loadRemotes = useCallback(
    async (repoPath: string | null, silent = false) => {
      const seq = ++remotesReqSeq.current
      if (!repoPath) {
        return [] as RemoteInfo[]
      }
      try {
        const list = await repoRemotes(repoPath)
        if (remotesReqSeq.current === seq) {
          updateWorkspaceSnapshot(repoPath, { remotes: list, remotesLoaded: true })
          if (reposRef.current.some((item) => item.path === repoPath)) {
            patchSummaryHasRemote(repoPath, list.length > 0)
          }
        }
        return list
      } catch {
        if (remotesReqSeq.current === seq && !silent) {
          updateWorkspaceSnapshot(repoPath, { remotes: [], remotesLoaded: false })
        }
        return [] as RemoteInfo[]
      }
    },
    [patchSummaryHasRemote, updateWorkspaceSnapshot],
  )

  const showNextAuthPrompt = useCallback(() => {
    if (activeAuthEntryRef.current) return
    const next = authQueueRef.current.shift()
    if (!next) {
      setCredentialPrompt(null)
      return
    }
    activeAuthEntryRef.current = next
    setCredentialPrompt({ host: next.host, reason: next.reason })
  }, [])

  const requestRemoteAuth = useCallback(
    (host: string, reason?: string | null): Promise<RemoteAuthInput | null> => {
      return new Promise<RemoteAuthInput | null>((resolve) => {
        authQueueRef.current.push({ host, reason, resolve })
        showNextAuthPrompt()
      })
    },
    [showNextAuthPrompt],
  )

  const settleRemoteAuthPrompt = useCallback(
    (auth: RemoteAuthInput | null) => {
      const current = activeAuthEntryRef.current
      activeAuthEntryRef.current = null
      current?.resolve(auth)
      if (authQueueRef.current.length > 0) {
        showNextAuthPrompt()
      } else {
        setCredentialPrompt(null)
      }
    },
    [showNextAuthPrompt],
  )

  const pushRemotesRepoKey = activeRepoBasePath ?? effectiveRepoPath

  const saveRepoPushRemotes = useCallback(
    (repoKey: string | null, selected: readonly string[]) => {
      if (!repoKey) return
      const normalized = Array.from(
        new Set(selected.map((name) => name.trim()).filter(Boolean)),
      )
      if (normalized.length === 0) return
      setPushRemotesByRepo((prev) => {
        const existing = prev[repoKey]
        if (
          existing &&
          existing.length === normalized.length &&
          existing.every((val, idx) => val === normalized[idx])
        ) {
          return prev
        }
        const next = { ...prev, [repoKey]: normalized }
        void kvSet(PUSH_REMOTES_KV_KEY, serializePushRemotesMap(next), true).catch(() => {})
        return next
      })
    },
    [],
  )

  const saveRepoPullStrategy = useCallback(
    (repoKey: string | null, strategy: PullStrategy) => {
      if (!repoKey) return
      setPullStrategyByRepo((prev) => {
        if (prev[repoKey] === strategy) return prev
        const next = { ...prev, [repoKey]: strategy }
        void kvSet(PULL_STRATEGY_KV_KEY, serializePullStrategyMap(next), true).catch(() => {})
        return next
      })
    },
    [],
  )

  const formatRemoteErrorDescription = useCallback(
    (err: unknown): string => {
      const parsed = parseRemoteInvokeError(err)
      if (parsed.kind === 'host-key-unverified') {
        return `${parsed.message}\n${t('remote.error.hostKeyHint')}`
      }
      if (parsed.kind === 'ssh-key-rejected') {
        return `${parsed.message}\n${t('remote.error.sshKeyHint')}`
      }
      return parsed.message
    },
    [t],
  )

  const resolveAuthHostHint = useCallback(
    (remoteNameOrUrl?: string | null, repoRemotesList?: readonly RemoteInfo[]) => {
      const sourceRemotes = repoRemotesList ?? remotes
      if (remoteNameOrUrl) {
        const directRemote = sourceRemotes.find((r) => r.name === remoteNameOrUrl)
        if (directRemote) {
          return extractRemoteHostForAuth(directRemote.fetchUrl)
        }
        if (remoteNameOrUrl.includes('://') || remoteNameOrUrl.includes(':')) {
          return extractRemoteHostForAuth(remoteNameOrUrl)
        }
        const upstreamPrefix = remoteNameOrUrl.split('/')[0]
        const upstreamRemote = sourceRemotes.find((r) => r.name === upstreamPrefix)
        if (upstreamRemote) {
          return extractRemoteHostForAuth(upstreamRemote.fetchUrl)
        }
      }
      const preferred =
        sourceRemotes.find((r) => r.isDefault) ??
        sourceRemotes.find((r) => r.name === 'origin') ??
        sourceRemotes[0]
      if (preferred) {
        return extractRemoteHostForAuth(preferred.fetchUrl)
      }
      return activeRepo?.name ?? 'https'
    },
    [activeRepo?.name, remotes],
  )

  const runWithRemoteAuth = useCallback(
    async <T,>(
      hostHint: string,
      runner: (auth: RemoteAuthInput | null) => Promise<T>,
    ): Promise<T> => {
      let auth: RemoteAuthInput | null = null
      for (;;) {
        try {
          return await runner(auth)
        } catch (err) {
          const parsed = parseRemoteInvokeError(err)
          if (parsed.kind !== 'auth-required') {
            throw err
          }
          const nextAuth = await requestRemoteAuth(hostHint, parsed.message)
          if (!nextAuth) {
            throw err
          }
          auth = nextAuth
        }
      }
    },
    [requestRemoteAuth],
  )

  const loadActiveRepoGitConfig = useCallback(
    async (repoPath: string | null, silent = false) => {
      const seq = ++repoGitConfigReqSeq.current
      if (!repoPath) {
        return
      }
      try {
        const cfg = await repoGitConfigGet(repoPath)
        if (repoGitConfigReqSeq.current === seq) {
          updateWorkspaceSnapshot(repoPath, { gitConfig: cfg, gitConfigLoaded: true })
        }
      } catch {
        if (repoGitConfigReqSeq.current === seq && !silent) {
          updateWorkspaceSnapshot(repoPath, { gitConfig: null, gitConfigLoaded: false })
        }
      }
    },
    [updateWorkspaceSnapshot],
  )

  const selectCommitAndInspect = useCallback(
    async (repoPath: string, commit: CommitSummary | null) => {
      const currentSelected = workspaceSnapshotsRef.current[repoPath]?.selectedCommit ?? null
      const changedCommit = commit?.hash !== currentSelected?.hash
      const seq = ++commitFilesReqSeq.current
      if (!commit) {
        updateWorkspaceSnapshot(repoPath, { selectedCommit: null, commitFiles: [] })
        setLoadingCommitFiles(false)
        return
      }
      if (changedCommit) {
        updateWorkspaceSnapshot(repoPath, { selectedCommit: commit, commitFiles: [] })
      } else {
        updateWorkspaceSnapshot(repoPath, { selectedCommit: commit })
      }
      setLoadingCommitFiles(true)
      try {
        const files = await repoCommitFiles(repoPath, commit.hash)
        if (commitFilesReqSeq.current !== seq) return
        updateWorkspaceSnapshot(repoPath, { commitFiles: files })
      } catch (err) {
        if (commitFilesReqSeq.current === seq) {
          updateWorkspaceSnapshot(repoPath, { commitFiles: [] })
          toast({
            title: t('workspace.toast.operationFailed'),
            description: formatInvokeError(err),
            variant: 'danger',
          })
        }
      } finally {
        if (commitFilesReqSeq.current === seq) {
          setLoadingCommitFiles(false)
        }
      }
    },
    [t, toast, updateWorkspaceSnapshot],
  )

  const requestHistoryScroll = useCallback((commitHash: string) => {
    const seq = ++historyScrollSeqRef.current
    setHistoryScrollRequest({ commitHash, seq })
  }, [])

  const handleHistoryScrollRequestHandled = useCallback((seq: number) => {
    setHistoryScrollRequest((prev) => (prev?.seq === seq ? null : prev))
  }, [])

  const fetchHistoryLogPage = useCallback(
    (
      repoPath: string,
      skip: number,
      limit: number,
      currentOnly: boolean,
      filters: HistorySearchFilters,
    ): Promise<CommitLogPage> => {
      if (hasActiveHistoryFilters(filters)) {
        return repoLogSearch(repoPath, {
          query: filters.query,
          mode: filters.mode,
          sinceDays: timeRangeToSinceDays(filters.timeRange),
          hideMerges: filters.hideMerges,
          dateYmd: filters.dateYmd,
          currentOnly,
          skip,
          limit,
        })
      }
      return repoLogPage(repoPath, skip, limit, currentOnly)
    },
    [],
  )

  const overviewQuerySignature = useMemo(
    () =>
      JSON.stringify({
        paths: allRepoPaths,
        timeRange: overviewTimeRange,
        mode: overviewAuthorFilter.mode,
        includeAllAuthors: overviewAuthorFilter.includeAllAuthors,
        emails: overviewAuthorFilter.emails,
      }),
    [
      allRepoPaths,
      overviewAuthorFilter.emails,
      overviewAuthorFilter.includeAllAuthors,
      overviewAuthorFilter.mode,
      overviewTimeRange,
    ],
  )

  const handleOverviewTimeRangeChange = useCallback(
    (next: OverviewInsightsTimeRange) => {
      setOverviewTimeRange(next)
      writeOverviewTimeRange(next)
    },
    [],
  )

  const handleOverviewAuthorFilterChange = useCallback(
    (next: AuthorEmailFilterPref) => {
      setOverviewAuthorFilter(next)
      writeAuthorEmailFilterPref(next)
    },
    [],
  )

  const loadOverviewInsights = useCallback(
    async (forceRefresh = false) => {
      const seq = ++overviewInsightsReqSeq.current
      const sig = overviewQuerySignature
      if (allRepoPaths.length === 0) {
        setOverviewInsightsState({
          data: null,
          loading: false,
          error: null,
          querySignature: sig,
        })
        return
      }
      setOverviewInsightsState((prev) => ({
        data: prev.data,
        loading: true,
        error: null,
        querySignature: sig,
      }))
      const windowParams = resolveOverviewTimeWindowParams(overviewTimeRange)
      try {
        const result = await overviewGlobalInsights(allRepoPaths, {
          days: windowParams.days,
          year: windowParams.year,
          authorEmails: resolveRequestAuthorEmails(overviewAuthorFilter),
          includeAllAuthors: overviewAuthorFilter.includeAllAuthors,
          includeMerges: true,
          forceRefresh,
        })
        if (overviewInsightsReqSeq.current !== seq) return
        overviewInsightsDirtyRef.current = false
        setOverviewInsightsState({
          data: result,
          loading: false,
          error: null,
          querySignature: sig,
        })
      } catch (err) {
        if (overviewInsightsReqSeq.current !== seq) return
        setOverviewInsightsState((prev) => ({
          data: prev.querySignature === sig ? prev.data : null,
          loading: false,
          error: formatInvokeError(err),
          querySignature: sig,
        }))
      }
    },
    [allRepoPaths, overviewAuthorFilter, overviewQuerySignature, overviewTimeRange],
  )

  const loadRepoInsights = useCallback(
    async (targetPath: string | null, forceRefresh = false) => {
      const seq = ++insightsReqSeq.current
      if (!targetPath) {
        setInsightsState({
          repoPath: null,
          codeStats: null,
          heatmap: null,
          radar: null,
          loading: false,
          codeStatsError: null,
          heatmapError: null,
          radarError: null,
        })
        return
      }
      setInsightsState((prev) => ({
        repoPath: targetPath,
        codeStats: prev.repoPath === targetPath ? prev.codeStats : null,
        heatmap: prev.repoPath === targetPath ? prev.heatmap : null,
        radar: prev.repoPath === targetPath ? prev.radar : null,
        loading: true,
        codeStatsError: null,
        heatmapError: null,
        radarError: null,
      }))
      const [statsRes, heatmapRes, radarRes] = await Promise.allSettled([
        repoCodeStats(targetPath, { includeUntracked: true, forceRefresh }),
        repoActivityHeatmap(targetPath, { days: 365, includeMerges: true, forceRefresh }),
        repoBloatRadar(targetPath, { forceRefresh }),
      ])
      if (insightsReqSeq.current !== seq) return
      insightsDirtyRef.current = false
      setInsightsState((prev) => ({
        repoPath: targetPath,
        codeStats:
          statsRes.status === 'fulfilled'
            ? statsRes.value
            : prev.repoPath === targetPath
              ? prev.codeStats
              : null,
        heatmap:
          heatmapRes.status === 'fulfilled'
            ? heatmapRes.value
            : prev.repoPath === targetPath
              ? prev.heatmap
              : null,
        radar:
          radarRes.status === 'fulfilled'
            ? radarRes.value
            : prev.repoPath === targetPath
              ? prev.radar
              : null,
        loading: false,
        codeStatsError:
          statsRes.status === 'rejected' ? formatInvokeError(statsRes.reason) : null,
        heatmapError:
          heatmapRes.status === 'rejected' ? formatInvokeError(heatmapRes.reason) : null,
        radarError:
          radarRes.status === 'rejected' ? formatInvokeError(radarRes.reason) : null,
      }))
    },
    [],
  )

  const refreshHistory = useCallback(
    async (
      repoPath: string | null,
      silent = false,
      currentOnlyOverride?: boolean,
      locateOpts?: {
        target?: BranchCommitTarget
        scrollToTarget?: boolean
        skipFallbackOnMiss?: boolean
      },
      filtersOverride?: HistorySearchFilters,
    ): Promise<CommitSummary | null> => {
      const seq = ++historyReqSeq.current
      setLoadingMoreHistory(false)
      if (!repoPath) {
        setHistoryScrollRequest(null)
        setLoadingHistory(false)
        return null
      }
      if (!silent) {
        setLoadingHistory(true)
      }
      const existingSnapshot = workspaceSnapshotsRef.current[repoPath]
      const currentOnly = currentOnlyOverride ?? historyCurrentOnlyRef.current
      const activeFilters = filtersOverride ?? historySearchFiltersRef.current
      const isUnfiltered = !hasActiveHistoryFilters(activeFilters)
      const preservePages =
        currentOnlyOverride !== undefined || filtersOverride !== undefined
          ? 1
          : Math.min(
              MAX_BRANCH_LOCATE_PAGES,
              Math.max(1, Math.ceil((existingSnapshot?.commits.length ?? 0) / HISTORY_PAGE_SIZE)),
            )
      try {
        const firstPage = await fetchHistoryLogPage(
          repoPath,
          0,
          HISTORY_PAGE_SIZE,
          currentOnly,
          activeFilters,
        )
        if (historyReqSeq.current !== seq) return null

        const accumulated: CommitSummary[] = [...firstPage.commits]
        const seenHashes = new Set(accumulated.map((c) => c.hash))
        let hasMore = firstPage.hasMore
        let nextSkip = firstPage.nextSkip
        let pagesLoaded = 1

        const target = locateOpts?.target
        const pageLimit = target ? MAX_BRANCH_LOCATE_PAGES : preservePages
        let located = target ? resolveBranchTargetCommit(accumulated, target) : null

        while (!located && hasMore && pagesLoaded < pageLimit) {
          const page = await fetchHistoryLogPage(
            repoPath,
            nextSkip,
            HISTORY_PAGE_SIZE,
            currentOnly,
            activeFilters,
          )
          if (historyReqSeq.current !== seq) return null
          pagesLoaded += 1
          for (const commit of page.commits) {
            if (seenHashes.has(commit.hash)) continue
            seenHashes.add(commit.hash)
            accumulated.push(commit)
          }
          hasMore = page.hasMore
          nextSkip = page.nextSkip
          if (target) located = resolveBranchTargetCommit(accumulated, target)
          if (page.commits.length === 0) break
        }

        const currentSelected = workspaceSnapshotsRef.current[repoPath]?.selectedCommit ?? null
        if (locateOpts?.target) {
          updateWorkspaceSnapshot(repoPath, {
            commits: accumulated,
            historyHasMore: hasMore,
            historyNextSkip: nextSkip,
            historyCurrentOnly: currentOnly,
            historyLoaded: isUnfiltered,
          })
          if (located) {
            if (locateOpts.scrollToTarget) {
              requestHistoryScroll(located.hash)
            }
            if (!currentSelected || located.hash !== currentSelected.hash) {
              await selectCommitAndInspect(repoPath, located)
              if (historyReqSeq.current !== seq) return null
            } else if (located !== currentSelected) {
              updateWorkspaceSnapshot(repoPath, { selectedCommit: located })
            }
            return located
          }
          if (locateOpts.skipFallbackOnMiss) {
            return null
          }
          const targetCommit =
            resolveBranchTargetCommit(accumulated, {}) ?? accumulated[0] ?? null
          if (targetCommit && locateOpts.scrollToTarget) {
            requestHistoryScroll(targetCommit.hash)
          }
          if (!currentSelected || targetCommit?.hash !== currentSelected.hash) {
            await selectCommitAndInspect(repoPath, targetCommit)
            if (historyReqSeq.current !== seq) return null
          }
          return null
        }

        const matching = currentSelected
          ? accumulated.find((c) => c.hash === currentSelected.hash) ?? null
          : null
        const targetCommit =
          matching ?? resolveBranchTargetCommit(accumulated, {}) ?? accumulated[0] ?? null
        const needsInspect = targetCommit?.hash !== currentSelected?.hash

        updateWorkspaceSnapshot(repoPath, {
          commits: accumulated,
          historyHasMore: hasMore,
          historyNextSkip: nextSkip,
          historyCurrentOnly: currentOnly,
          historyLoaded: isUnfiltered,
          ...(needsInspect ? {} : { selectedCommit: matching ?? currentSelected }),
        })

        if (needsInspect) {
          await selectCommitAndInspect(repoPath, targetCommit)
        }
        return null
      } catch (err) {
        if (historyReqSeq.current === seq) {
          const parsedRepoErr = parseRepoInvokeError(err)
          if (parsedRepoErr.kind === 'missing' || parsedRepoErr.kind === 'not-git') {
            updateWorkspaceSnapshot(repoPath, {
              commits: [],
              historyHasMore: false,
              historyNextSkip: 0,
              historyLoaded: false,
              selectedCommit: null,
              commitFiles: [],
            })
            return null
          }
          toast({
            title: t('workspace.toast.operationFailed'),
            description: formatInvokeError(err),
            variant: 'danger',
          })
        }
        return null
      } finally {
        if (historyReqSeq.current === seq) {
          setLoadingHistory(false)
        }
      }
    },
    [
      fetchHistoryLogPage,
      requestHistoryScroll,
      selectCommitAndInspect,
      t,
      toast,
      updateWorkspaceSnapshot,
    ],
  )
  refreshHistoryRef.current = refreshHistory

  const syncDomainRefreshes = useCallback(
    (
      repoPath: string,
      opts: {
        silent?: boolean
        status?: 'silent' | 'manual'
        branches?: boolean
        tags?: boolean
        remotes?: boolean
        stashes?: boolean
        worktrees?: boolean | 'if-visible'
        gitConfig?: boolean
        history?: boolean
        insights?: 'if-visible' | 'dirty-only'
        forceInsights?: boolean
        overviewInsights?: boolean
        forceOverviewInsights?: boolean
        reflog?: boolean
        compare?: boolean
        fileHistory?: boolean
      },
    ) => {
      const silent = opts.silent ?? true
      if (opts.status === 'manual') {
        if (changesReviewRef.current) {
          if (changesReviewRef.current.repoPath === repoPath) {
            void refreshRepoStatus(repoPath)
          } else {
            void refreshDetachedReviewStatus(changesReviewRef.current.repoPath)
          }
        } else if (activeViewRef.current === 'changes') {
          void refreshRepoStatus(repoPath)
        } else {
          void refreshRepoStatus(repoPath, undefined, true)
        }
      } else if (opts.status === 'silent') {
        void refreshRepoStatus(repoPath, undefined, true)
      }
      if (opts.branches) {
        void loadBranches(repoPath, silent)
      }
      if (opts.tags) {
        void loadTags(repoPath, silent)
      }
      if (opts.remotes) {
        void loadRemotes(repoPath, silent)
      }
      if (opts.stashes) {
        void loadStashes(repoPath, silent)
      }
      if (
        opts.worktrees === true ||
        (opts.worktrees === 'if-visible' && activeViewRef.current === 'worktrees')
      ) {
        worktreesDirtyRef.current = false
        void loadWorktrees(repoPath, silent)
      } else if (opts.worktrees === 'if-visible') {
        worktreesDirtyRef.current = true
      }
      if (opts.gitConfig) {
        void loadActiveRepoGitConfig(repoPath)
      }
      if (opts.history) {
        if (activeViewRef.current === 'history') {
          historyDirtyRef.current = false
          void refreshHistory(repoPath, silent)
        } else {
          historyDirtyRef.current = true
        }
      }
      if (opts.insights === 'if-visible') {
        if (activeViewRef.current === 'insights' && !showOverviewRef.current) {
          insightsDirtyRef.current = false
          void loadRepoInsights(repoPath, opts.forceInsights ?? false)
        } else {
          insightsDirtyRef.current = true
        }
      } else if (opts.insights === 'dirty-only') {
        insightsDirtyRef.current = true
      }
      if (opts.overviewInsights) {
        if (showOverviewRef.current && overviewSubviewRef.current === 'insights') {
          overviewInsightsDirtyRef.current = false
          void loadOverviewInsights(opts.forceOverviewInsights ?? false)
        } else {
          overviewInsightsDirtyRef.current = true
        }
      }
      if (opts.reflog && reflogOpenRef.current) {
        setReflogRefreshToken((prev) => prev + 1)
      }
      if (opts.compare && compareSessionRef.current) {
        setCompareRefreshToken((prev) => prev + 1)
      }
      if (opts.fileHistory && fileHistoryViewRef.current) {
        setFileHistoryRefreshToken((prev) => prev + 1)
      }
    },
    [
      loadActiveRepoGitConfig,
      loadBranches,
      loadOverviewInsights,
      loadRemotes,
      loadRepoInsights,
      loadStashes,
      loadTags,
      loadWorktrees,
      refreshDetachedReviewStatus,
      refreshHistory,
      refreshRepoStatus,
    ],
  )

  const loadMoreHistory = useCallback(async () => {
    const targetPath = effectiveRepoPath
    if (!targetPath || !historyHasMore || loadingMoreHistory) return
    const seq = historyReqSeq.current
    setLoadingMoreHistory(true)
    try {
      const page = await fetchHistoryLogPage(
        targetPath,
        historyNextSkip,
        HISTORY_PAGE_SIZE,
        historyCurrentOnlyRef.current,
        historySearchFiltersRef.current,
      )
      if (historyReqSeq.current !== seq) return
      applyWorkspaceSnapshotTransform((prev) => {
        const existing = getWorkspaceSnapshot(prev, targetPath)
        const seen = new Set(existing.commits.map((c) => c.hash))
        const appended = page.commits.filter((c) => !seen.has(c.hash))
        return patchWorkspaceSnapshot(prev, targetPath, {
          commits: [...existing.commits, ...appended],
          historyHasMore: page.hasMore,
          historyNextSkip: page.nextSkip,
          historyLoaded: !hasActiveHistoryFilters(historySearchFiltersRef.current),
        })
      })
    } catch (err) {
      if (historyReqSeq.current !== seq) return
      toast({
        title: t('workspace.toast.operationFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    } finally {
      if (historyReqSeq.current === seq) setLoadingMoreHistory(false)
    }
  }, [
    applyWorkspaceSnapshotTransform,
    effectiveRepoPath,
    fetchHistoryLogPage,
    historyHasMore,
    historyNextSkip,
    loadingMoreHistory,
    t,
    toast,
  ])

  // 仓库或分组被移除/变动时同步剔除失效标签、校正分组作用域与最近记录
  useEffect(() => {
    if (!tabsHydrated) return
    setTabs((prev) =>
      reconcileRepoTabs(
        prev,
        repos.map((item) => item.id),
        null,
        {
          validGroupIds: groups.map((item) => item.id),
          repoGroupById: new Map(repos.map((item) => [item.id, item.groupId])),
        },
      ),
    )
    setRecentRepoIds((prev) => {
      const known = new Set(repos.map((item) => item.id))
      const next = prev.filter((id) => known.has(id))
      return next.length === prev.length ? prev : next
    })
  }, [groups, repos, tabsHydrated])

  useEffect(() => {
    if (!tabs.activeId) return
    setRecentRepoIds((prev) => recordRecentRepo(prev, tabs.activeId!))
  }, [tabs.activeId])

  useEffect(() => {
    if (!tabsHydrated) return
    writeLocalRepoTabs(tabs)
    const timer = window.setTimeout(() => {
      void kvSet(REPO_TABS_KV_KEY, serializeRepoTabsState(tabs), true).catch(() => {})
    }, 300)
    return () => window.clearTimeout(timer)
  }, [tabs, tabsHydrated])

  useEffect(() => {
    if (!tabsHydrated) return
    const keepPaths = new Set<string>()
    const pathById = new Map(repos.map((item) => [item.id, item.path]))
    for (const id of tabs.openIds) {
      const path = pathById.get(id)
      if (path) {
        keepPaths.add(path)
        const snap = workspaceSnapshotsRef.current[path]
        if (snap) {
          for (const wt of snap.worktrees) {
            if (wt.path) keepPaths.add(wt.path)
          }
        }
      }
    }
    if (activeRepo?.path) keepPaths.add(activeRepo.path)
    if (effectiveRepoPath) keepPaths.add(effectiveRepoPath)
    applyWorkspaceSnapshotTransform((prev) => pruneWorkspaceSnapshots(prev, keepPaths))
  }, [
    activeRepo?.path,
    applyWorkspaceSnapshotTransform,
    effectiveRepoPath,
    repos,
    tabs.openIds,
    tabsHydrated,
  ])

  const prevEffectiveRepoPathRef = useRef<string | null>(null)

  useEffect(() => {
    const prevPath = prevEffectiveRepoPathRef.current
    if (prevPath && prevPath !== effectiveRepoPath) {
      applyWorkspaceSnapshotTransform((prev) => trimBackgroundSnapshot(prev, prevPath))
    }
    prevEffectiveRepoPathRef.current = effectiveRepoPath

    // 新仓库首屏返回前，旧仓库的异步请求也必须立即失效，但保留已缓存路径快照避免切页抖动。
    statusReqSeq.current += 1
    diffReqSeq.current += 1
    remotesReqSeq.current += 1
    repoGitConfigReqSeq.current += 1
    historyReqSeq.current += 1
    commitFilesReqSeq.current += 1
    insightsReqSeq.current += 1
    insightsDirtyRef.current = false
    setLoadingStatus(false)
    setLoadingDiff(false)
    setLoadingBranches(false)
    setLoadingStashes(false)
    setLoadingWorktrees(false)
    setLoadingHistory(false)
    setLoadingCommitFiles(false)
    setLoadingMoreHistory(false)
    setInsightsState({
      repoPath: effectiveRepoPath,
      codeStats: null,
      heatmap: null,
      radar: null,
      loading: false,
      codeStatsError: null,
      heatmapError: null,
      radarError: null,
    })

    setCreateStashRequest(null)
    setBranchFromStashTarget(null)
    setPendingDropStash(null)
    setPendingClearStashes(false)
    setPendingRestoreStashFile(null)
    setStashReview(null)
    setPendingSyncAction(null)
    setGitContextMenu(null)
    setCreateBranchRequest(null)
    setCreateTagRequest(null)
    setPendingDeleteTag(null)
    setPendingRenameBranch(null)
    setPendingDeleteBranch(null)
    setMergeDialog({ open: false, target: null })
    setPendingSwitchBranch(null)
    setFocusedBranchKey(null)
    setPendingAbortOp(null)
    setPendingUndoOpen(false)
    setRevertDialogCommit(null)
    setResetDialogCommit(null)
    setCherryPickDialogCommit(null)
    setCommitDraftSeed(null)
    setReflogOpen(false)
    setCommitReviewOrigin('history')
    setRepoConfigDialog({ open: false, repoPath: null, repoName: '' })
    setCommitErrorState(null)
    setApplyPatchOpen(false)
    setHistorySearchFilters(DEFAULT_HISTORY_SEARCH_FILTERS)
    historySearchFiltersRef.current = DEFAULT_HISTORY_SEARCH_FILTERS
    setFileHistoryView(null)
    setCompareSession(null)
    setCompareBaseCommit(null)
    setHistoryScrollRequest(null)
    historyDirtyRef.current = false
    worktreesDirtyRef.current = false

    const cached = effectiveRepoPath
      ? workspaceSnapshotsRef.current[effectiveRepoPath]
      : undefined
    if (
      cached?.selectedFile &&
      cached.activeDiff &&
      cached.activeDiffIgnoreWhitespace === diffIgnoreWhitespaceRef.current
    ) {
      reviewSeedRef.current = {
        file: cached.selectedFile,
        diff: cached.activeDiff,
        ignoreWhitespace: diffIgnoreWhitespaceRef.current,
      }
    } else {
      reviewSeedRef.current = null
    }

    const hasStatusCache = Boolean(cached?.statusLoaded)
    const hasBranchesCache = Boolean(cached?.branchesLoaded)
    const hasTagsCache = Boolean(cached?.tagsLoaded)
    const hasRemotesCache = Boolean(cached?.remotesLoaded)
    const hasStashesCache = Boolean(cached?.stashesLoaded)
    const hasWorktreesCache = Boolean(
      cached?.worktreesLoaded || (cached && cached.worktrees.length > 0),
    )
    const hasGitConfigCache = Boolean(cached?.gitConfigLoaded)
    const hasHistoryCache = Boolean(
      cached?.historyLoaded && cached.historyCurrentOnly === historyCurrentOnlyRef.current,
    )

    void refreshRepoStatus(
      effectiveRepoPath,
      hasStatusCache ? (cached?.selectedFile ?? null) : null,
      hasStatusCache,
    )
    void loadBranches(effectiveRepoPath, hasBranchesCache)
    void loadTags(effectiveRepoPath, hasTagsCache)
    void loadRemotes(effectiveRepoPath, hasRemotesCache)
    void loadStashes(effectiveRepoPath, hasStashesCache)
    void loadWorktrees(effectiveRepoPath, hasWorktreesCache)
    void loadActiveRepoGitConfig(effectiveRepoPath, hasGitConfigCache)
    void refreshHistory(
      effectiveRepoPath,
      hasHistoryCache,
      undefined,
      hasHistoryCache ? undefined : { target: {}, scrollToTarget: true },
      DEFAULT_HISTORY_SEARCH_FILTERS,
    )
  }, [
    applyWorkspaceSnapshotTransform,
    effectiveRepoPath,
    repoReloadSeq,
    loadActiveRepoGitConfig,
    loadBranches,
    loadRemotes,
    loadStashes,
    loadTags,
    loadWorktrees,
    refreshHistory,
    refreshRepoStatus,
  ])

  // 当窗口重新聚焦或总览批量刷新检测到当前标签仓库目录失效/恢复时，自动同步工作区状态
  useEffect(() => {
    if (!activeRepo || effectiveRepoPath !== activeRepo.path) {
      setActiveRepoUnavailable(null)
      return
    }
    const reason = getRepoUnavailableReason(activeRepoSummary)
    if (reason) {
      invalidateRepoSnapshot(activeRepo.path)
      clearAllDedicatedOverlays()
      insightsReqSeq.current += 1
      insightsDirtyRef.current = false
      setInsightsState({
        repoPath: null,
        codeStats: null,
        heatmap: null,
        radar: null,
        loading: false,
        codeStatsError: null,
        heatmapError: null,
        radarError: null,
      })
      setActiveRepoUnavailable((prev) =>
        prev &&
        prev.repoId === activeRepo.id &&
        prev.path === activeRepo.path &&
        prev.reason === reason
          ? prev
          : {
              repoId: activeRepo.id,
              path: activeRepo.path,
              reason,
              errorMessage: null,
            },
      )
      return
    }
    if (activeRepoSummary && !activeRepoSummary.error) {
      const prev = activeRepoUnavailableRef.current
      if (prev && prev.repoId === activeRepo.id && prev.path === activeRepo.path) {
        setActiveRepoUnavailable(null)
        setRepoReloadSeq((seq) => seq + 1)
      }
    }
  }, [
    activeRepo,
    activeRepoSummary,
    clearAllDedicatedOverlays,
    effectiveRepoPath,
    invalidateRepoSnapshot,
  ])

  // Tauri 桌面端对当前激活的工作树启用防抖文件监听；浏览器预览保留焦点刷新兜底
  useEffect(() => {
    if (!effectiveRepoPath || isActiveRepoUnavailable) {
      if (isTauriRuntime()) {
        void repoWatchStop()
      }
      return
    }

    if (isTauriRuntime()) {
      void repoWatchStart(effectiveRepoPath).catch(() => {
        // 监听失败不阻塞手动刷新
      })

      const unlistenRepoChanged = mountTauriListener(onRepoChanged, (payload) => {
        if (payload.path !== effectiveRepoPath) return
        const plan = resolveRepoRefreshPlan(payload)
        if (plan.status) {
          const detachedReview = changesReviewRef.current
          if (
            detachedReview &&
            detachedReview.repoPath !== effectiveRepoPath &&
            (plan.worktrees ||
              payload.kind === 'focus-flush' ||
              payload.kind === 'visibility-flush')
          ) {
            void refreshDetachedReviewStatus(detachedReview.repoPath, true)
          }
        }
        syncDomainRefreshes(effectiveRepoPath, {
          status: plan.status ? 'silent' : undefined,
          branches: plan.branches,
          tags: plan.tags,
          remotes: plan.remotes,
          stashes: plan.stashes,
          worktrees: plan.worktrees ? true : plan.worktreesIfVisible ? 'if-visible' : undefined,
          gitConfig: plan.gitConfig,
          history: plan.history,
          insights: plan.history ? 'if-visible' : plan.status ? 'dirty-only' : undefined,
          overviewInsights: plan.history,
          reflog: plan.reflog,
          compare: plan.compare,
          fileHistory: plan.fileHistory || plan.fileBlame,
        })
      })

      return () => {
        unlistenRepoChanged()
        void repoWatchStop()
      }
    }

    let timer: number | null = null
    const handleFocus = () => {
      if (timer !== null) {
        window.clearTimeout(timer)
      }
      timer = window.setTimeout(() => {
        timer = null
        syncDomainRefreshes(effectiveRepoPath, {
          status: 'silent',
          branches: true,
          tags: true,
          remotes: true,
          history: true,
          insights: 'if-visible',
        })
      }, 180)
    }
    window.addEventListener('focus', handleFocus)
    return () => {
      window.removeEventListener('focus', handleFocus)
      if (timer !== null) {
        window.clearTimeout(timer)
      }
    }
  }, [
    effectiveRepoPath,
    isActiveRepoUnavailable,
    refreshDetachedReviewStatus,
    syncDomainRefreshes,
  ])

  // 切回历史或工作树视图时立即补刷切页期间累积的变更，避免展示过期快照
  useEffect(() => {
    if (!effectiveRepoPath || isActiveRepoUnavailable) return
    if (activeView === 'history' && historyDirtyRef.current) {
      historyDirtyRef.current = false
      void refreshHistory(effectiveRepoPath, true)
    } else if (activeView === 'worktrees' && worktreesDirtyRef.current) {
      worktreesDirtyRef.current = false
      void loadWorktrees(effectiveRepoPath, true)
    }
  }, [activeView, effectiveRepoPath, isActiveRepoUnavailable, loadWorktrees, refreshHistory])

  // 仅当处于统计视图且处于活跃仓库时按需加载统计（严禁后台轮询或切仓预扫全量仓库）
  const insightsVisible = Boolean(
    effectiveRepoPath &&
      !isActiveRepoUnavailable &&
      !showOverview &&
      activeView === 'insights',
  )
  useEffect(() => {
    if (!insightsVisible || !effectiveRepoPath) return
    const needsInitialLoad =
      insightsState.repoPath !== effectiveRepoPath ||
      (insightsState.codeStats === null &&
        insightsState.heatmap === null &&
        insightsState.radar === null &&
        !insightsState.loading &&
        !insightsState.codeStatsError &&
        !insightsState.heatmapError &&
        !insightsState.radarError)
    if (needsInitialLoad || insightsDirtyRef.current) {
      insightsDirtyRef.current = false
      void loadRepoInsights(effectiveRepoPath, false)
    }
  }, [
    effectiveRepoPath,
    insightsState.codeStats,
    insightsState.codeStatsError,
    insightsState.heatmap,
    insightsState.heatmapError,
    insightsState.loading,
    insightsState.radar,
    insightsState.radarError,
    insightsState.repoPath,
    insightsVisible,
    loadRepoInsights,
  ])

  // 总览台全局「统计」严格按需加载：仅当处于总览且停留在「统计」子视图时请求
  const overviewInsightsVisible = Boolean(
    tabsHydrated && showOverview && overviewSubview === 'insights',
  )
  useEffect(() => {
    if (!overviewInsightsVisible) return
    if (allRepoPaths.length === 0) {
      overviewInsightsReqSeq.current += 1
      overviewInsightsDirtyRef.current = false
      setOverviewInsightsState((prev) =>
        prev.data === null && !prev.loading && prev.error === null
          ? prev
          : {
              data: null,
              loading: false,
              error: null,
              querySignature: overviewQuerySignature,
            },
      )
      return
    }
    const needsLoad =
      overviewInsightsState.querySignature !== overviewQuerySignature ||
      (!overviewInsightsState.data &&
        !overviewInsightsState.loading &&
        !overviewInsightsState.error)
    if (needsLoad || overviewInsightsDirtyRef.current) {
      overviewInsightsDirtyRef.current = false
      void loadOverviewInsights(false)
    }
  }, [
    allRepoPaths.length,
    loadOverviewInsights,
    overviewInsightsState.data,
    overviewInsightsState.error,
    overviewInsightsState.loading,
    overviewInsightsState.querySignature,
    overviewInsightsVisible,
    overviewQuerySignature,
  ])

  // 将当前激活仓库与打开的标签路径同步给 Rust 后台 AutoFetch 调度器
  useEffect(() => {
    if (!isTauriRuntime()) return
    void repoAutoFetchSetTargets(
      trackedRepoPaths,
      isActiveRepoUnavailable ? null : effectiveRepoPath,
    ).catch(() => {})
  }, [effectiveRepoPath, isActiveRepoUnavailable, trackedRepoPaths])

  useEffect(() => {
    if (!isTauriRuntime()) return
    const paused = mutating || committing || syncingAction !== null || fetchingAll
    void repoAutoFetchSetPaused(paused).catch(() => {})
  }, [committing, fetchingAll, mutating, syncingAction])

  useEffect(() => {
    if (!isTauriRuntime()) return
    return mountTauriListener(onAutoFetchUpdated, ({ changedPaths }) => {
      if (changedPaths.length === 0) return
      void refreshSummaries(changedPaths)
      const currentPath = effectiveRepoPathRef.current
      const basePath = activeRepoBasePathRef.current
      if (
        currentPath &&
        (changedPaths.includes(currentPath) ||
          (basePath !== null && changedPaths.includes(basePath)))
      ) {
        syncDomainRefreshes(currentPath, {
          status: 'silent',
          branches: true,
          tags: true,
          remotes: true,
          history: true,
          insights: 'if-visible',
          overviewInsights: true,
          reflog: true,
          compare: true,
        })
      }
    })
  }, [refreshSummaries, syncDomainRefreshes])

  const handleSelectFile = useCallback(
    (file: StatusFile) => {
      if (!effectiveRepoPath) return
      updateWorkspaceSnapshot(effectiveRepoPath, { selectedFile: file })
      void loadDiffFor(effectiveRepoPath, file)
    },
    [effectiveRepoPath, loadDiffFor, updateWorkspaceSnapshot],
  )

  const handleOpenChangesReview = useCallback(
    (mode: ChangesReviewDisplayMode, file?: StatusFile | null) => {
      if (!effectiveRepoPath) return
      const targetFile = file ?? selectedFileRef.current
      const seed = reviewSeedRef.current
      const seedDiff =
        targetFile && seed && changeFileKey(seed.file) === changeFileKey(targetFile) ? seed : null
      setHistoryReview(null)
      setFileHistoryView(null)
      setCompareSession(null)
      setStashReview(null)
      detachedReviewStatusReqSeq.current += 1
      setDetachedReviewStatus(null)
      setLoadingDetachedReviewStatus(false)
      const nextReview = {
        origin: 'changes' as const,
        repoPath: effectiveRepoPath,
        worktreeLabel: null,
        fallbackBranchLabel: status?.branch?.trim() || activeRepo?.headLabel?.trim() || 'HEAD',
        mode,
        scope: 'all' as const,
        fileKey: targetFile ? changeFileKey(targetFile) : null,
        seedDiff,
      }
      changesReviewRef.current = nextReview
      setChangesReview(nextReview)
    },
    [activeRepo?.headLabel, effectiveRepoPath, status?.branch],
  )

  const handleReviewWorktreeChanges = useCallback(
    (wt: WorktreeInfo) => {
      if (!effectiveRepoPath || !canReviewWorktreeChanges(wt)) return
      setHistoryReview(null)
      setFileHistoryView(null)
      setCompareSession(null)
      setStashReview(null)
      if (wt.path === effectiveRepoPath) {
        detachedReviewStatusReqSeq.current += 1
        setDetachedReviewStatus(null)
        setLoadingDetachedReviewStatus(false)
      }
      const nextReview = {
        origin: 'worktree' as const,
        repoPath: wt.path,
        worktreeLabel: formatWorktreeShortLabel(wt),
        fallbackBranchLabel: wt.branch || wt.shortHead || 'HEAD',
        mode: 'all' as const,
        scope: 'all' as const,
        fileKey: null,
        seedDiff: null,
      }
      changesReviewRef.current = nextReview
      setChangesReview(nextReview)
      if (wt.path === effectiveRepoPath) {
        void refreshRepoStatus(effectiveRepoPath, undefined, true)
      } else {
        void refreshDetachedReviewStatus(wt.path, false, true)
      }
    },
    [effectiveRepoPath, refreshDetachedReviewStatus, refreshRepoStatus],
  )

  const handleCloseChangesReview = useCallback(() => {
    const prevOrigin = changesReviewRef.current?.origin
    clearChangesReviewState()
    if (prevOrigin === 'worktree' && effectiveRepoPathRef.current) {
      void loadWorktrees(effectiveRepoPathRef.current, true)
    }
  }, [clearChangesReviewState, loadWorktrees])

  const handleSelectCommit = useCallback(
    (commit: CommitSummary) => {
      if (!effectiveRepoPath) return
      setFocusedBranchKey(null)
      void selectCommitAndInspect(effectiveRepoPath, commit)
    },
    [effectiveRepoPath, selectCommitAndInspect],
  )

  const handleSwitchWorktree = useCallback(
    (worktreePath: string, switchToChanges = false) => {
      setActiveWorktreePath(worktreePath)
      if (switchToChanges) {
        setActiveView('changes')
      }
      const targetWt = worktrees.find((wt) => wt.path === worktreePath)
      if (targetWt) {
        toast({
          title: t('worktree.switchedToast', { name: formatWorktreeShortLabel(targetWt) }),
          variant: 'success',
          duration: 2000,
        })
      }
    },
    [t, toast, worktrees],
  )

  const handleCreateWorktree = useCallback(
    async (params: {
      targetPath: string
      mode: WorktreeAddMode
      branchName?: string
    }): Promise<boolean> => {
      const hostPath = mainWorktreePath ?? effectiveRepoPath
      if (!hostPath) return false
      setMutating(true)
      try {
        const created = await repoWorktreeAdd(
          hostPath,
          params.targetPath,
          params.mode,
          params.branchName,
        )
        toast({
          title: t('worktree.createdToast', { name: formatWorktreeShortLabel(created) }),
          variant: 'success',
          duration: 2400,
        })
        setActiveWorktreePath(created.path)
        await Promise.all([
          loadWorktrees(created.path),
          loadBranches(created.path),
        ])
        return true
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
        return false
      } finally {
        setMutating(false)
      }
    },
    [effectiveRepoPath, loadBranches, loadWorktrees, mainWorktreePath, t, toast],
  )

  const handleConfirmRemoveWorktree = useCallback(
    async (options: {
      force: boolean
      unlockIfLocked: boolean
      deleteBranch: boolean
      forceDeleteBranch: boolean
    }) => {
      const target = pendingRemoveWorktree
      const hostPath = mainWorktreePath ?? effectiveRepoPath
      if (!target || !hostPath) return

      setMutating(true)
      try {
        const removingActive = target.path === effectiveRepoPath
        const res = await repoWorktreeRemove(hostPath, target.path, options.force, {
          unlockIfLocked: options.unlockIfLocked,
          deleteBranch: options.deleteBranch,
          forceDeleteBranch: options.forceDeleteBranch,
        })
        setPendingRemoveWorktree(null)
        if (res.branchDeleted && res.branchName) {
          toast({
            title: t('worktree.removedWithBranchToast', {
              name: target.name,
              branch: res.branchName,
            }),
            variant: 'neutral',
            duration: 2600,
          })
        } else {
          toast({
            title: t('worktree.removedToast', { name: target.name }),
            description: res.branchDeleteError ?? undefined,
            variant: res.branchDeleteError ? 'warning' : 'neutral',
            duration: res.branchDeleteError ? 3400 : 2200,
          })
        }
        if (removingActive) {
          setActiveWorktreePath(hostPath)
        } else {
          await Promise.all([loadWorktrees(hostPath), loadBranches(hostPath)])
        }
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      } finally {
        setMutating(false)
      }
    },
    [
      effectiveRepoPath,
      loadBranches,
      loadWorktrees,
      mainWorktreePath,
      pendingRemoveWorktree,
      t,
      toast,
    ],
  )

  const handleConfirmLockWorktree = useCallback(
    async (reason: string | null) => {
      const target = pendingLockWorktree
      const hostPath = mainWorktreePath ?? effectiveRepoPath
      if (!target || !hostPath) return

      setMutating(true)
      try {
        await repoWorktreeLock(hostPath, target.path, reason)
        setPendingLockWorktree(null)
        toast({
          title: t('worktree.lockedToast', { name: formatWorktreeShortLabel(target) }),
          variant: 'success',
          duration: 2200,
        })
        await loadWorktrees(hostPath)
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      } finally {
        setMutating(false)
      }
    },
    [effectiveRepoPath, loadWorktrees, mainWorktreePath, pendingLockWorktree, t, toast],
  )

  const handleUnlockWorktree = useCallback(
    async (target: WorktreeInfo) => {
      const hostPath = mainWorktreePath ?? effectiveRepoPath
      if (!hostPath || mutating) return

      setMutating(true)
      try {
        await repoWorktreeUnlock(hostPath, target.path)
        toast({
          title: t('worktree.unlockedToast', { name: formatWorktreeShortLabel(target) }),
          variant: 'success',
          duration: 2200,
        })
        await loadWorktrees(hostPath)
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      } finally {
        setMutating(false)
      }
    },
    [effectiveRepoPath, loadWorktrees, mainWorktreePath, mutating, t, toast],
  )

  const handleConfirmMergeWorktree = useCallback(
    async (params: {
      worktreePath: string
      strategy: MergeStrategy
      squashCommitMessage: string | null
      removeWorktree: boolean
      deleteBranch: boolean
    }): Promise<boolean> => {
      const hostPath = mainWorktreePath ?? effectiveRepoPath
      if (!hostPath) return false
      setMutating(true)
      try {
        const res = await repoWorktreeMergeAndCleanup({
          mainRepoPath: hostPath,
          worktreePath: params.worktreePath,
          strategy: params.strategy,
          squashCommitMessage: params.squashCommitMessage,
          removeWorktree: params.removeWorktree,
          deleteBranch: params.deleteBranch,
        })

        if (res.mergeResult.hasConflicts) {
          setPendingMergeWorktree(null)
          setActiveWorktreePath(hostPath)
          setHistoryReview(null)
          setCompareSession(null)
          setActiveView('changes')
          toast({
            title: t('worktree.mergeConflictToast', { branch: res.sourceBranch }),
            description: res.mergeResult.summary || undefined,
            variant: 'warning',
            duration: 3800,
          })
          await Promise.all([
            refreshRepoStatus(hostPath),
            loadBranches(hostPath),
            loadWorktrees(hostPath),
            refreshHistory(hostPath, false),
          ])
          return true
        }

        if (res.worktreeRemoved && params.worktreePath === effectiveRepoPath) {
          setActiveWorktreePath(hostPath)
        }

        if (res.branchDeleteError) {
          toast({
            title: t('worktree.mergedBranchDeleteFailed', {
              reason: res.branchDeleteError,
            }),
            variant: 'warning',
            duration: 3600,
          })
        } else {
          toast({
            title: res.worktreeRemoved
              ? t('worktree.mergedCleanedToast', { branch: res.sourceBranch })
              : t('worktree.mergedSuccessToast', {
                  branch: res.sourceBranch,
                  main: res.mainBranch,
                }),
            description: res.mergeResult.summary || undefined,
            variant: 'success',
            duration: 2800,
          })
        }

        await Promise.all([
          refreshRepoStatus(hostPath),
          loadBranches(hostPath),
          loadWorktrees(hostPath),
          refreshHistory(hostPath, false),
        ])
        return true
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
        return false
      } finally {
        setMutating(false)
      }
    },
    [
      effectiveRepoPath,
      loadBranches,
      loadWorktrees,
      mainWorktreePath,
      refreshHistory,
      refreshRepoStatus,
      t,
      toast,
    ],
  )

  const handlePruneWorktrees = useCallback(async () => {
    const hostPath = mainWorktreePath ?? effectiveRepoPath
    if (!hostPath) return
    setMutating(true)
    try {
      await repoWorktreePrune(hostPath)
      toast({
        title: t('worktree.prunedToast'),
        variant: 'success',
        duration: 2200,
      })
      await Promise.all([
        loadWorktrees(effectiveRepoPath ?? hostPath),
        loadBranches(effectiveRepoPath ?? hostPath),
      ])
    } catch (err) {
      toast({
        title: t('workspace.toast.operationFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    } finally {
      setMutating(false)
    }
  }, [effectiveRepoPath, loadBranches, loadWorktrees, mainWorktreePath, t, toast])

  const refreshAfterWorkingTreeMutation = useCallback(
    async (targetRepoPath: string) => {
      const tasks: Promise<unknown>[] = []
      const activePath = effectiveRepoPathRef.current
      if (targetRepoPath === activePath) {
        tasks.push(refreshRepoStatus(targetRepoPath))
      } else if (changesReviewRef.current?.repoPath === targetRepoPath) {
        tasks.push(refreshDetachedReviewStatus(targetRepoPath))
      }
      if (activePath) {
        tasks.push(loadWorktrees(activePath, true))
      }
      await Promise.all(tasks)
    },
    [loadWorktrees, refreshDetachedReviewStatus, refreshRepoStatus],
  )

  const runWorkingTreeMutation = useCallback(
    async (targetRepoPath: string | undefined, mutate: (path: string) => Promise<void>) => {
      const targetPath = targetRepoPath ?? effectiveRepoPath
      if (!targetPath) return
      setMutating(true)
      try {
        await mutate(targetPath)
        await refreshAfterWorkingTreeMutation(targetPath)
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      } finally {
        setMutating(false)
      }
    },
    [effectiveRepoPath, refreshAfterWorkingTreeMutation, t, toast],
  )

  const handleStagePaths = useCallback(
    (paths: string[], repoPath?: string) =>
      runWorkingTreeMutation(repoPath, (path) => repoStage(path, paths)),
    [runWorkingTreeMutation],
  )

  const handleUnstagePaths = useCallback(
    (paths: string[], repoPath?: string) =>
      runWorkingTreeMutation(repoPath, (path) => repoUnstage(path, paths)),
    [runWorkingTreeMutation],
  )

  const handleStageHunk = useCallback(
    (diff: FileDiff, hunk: DiffHunk, repoPath?: string) =>
      runWorkingTreeMutation(repoPath, (path) =>
        repoApplyHunk(path, diff.fileHeader, hunk.rawPatch, 'stage'),
      ),
    [runWorkingTreeMutation],
  )

  const handleUnstageHunk = useCallback(
    (diff: FileDiff, hunk: DiffHunk, repoPath?: string) =>
      runWorkingTreeMutation(repoPath, (path) =>
        repoApplyHunk(path, diff.fileHeader, hunk.rawPatch, 'unstage'),
      ),
    [runWorkingTreeMutation],
  )

  const handleApplyLinePatch = useCallback(
    (patch: LinePatchPayload, repoPath?: string) =>
      runWorkingTreeMutation(repoPath, (path) =>
        repoApplyHunk(path, patch.fileHeader, patch.hunkRawPatch, patch.action),
      ),
    [runWorkingTreeMutation],
  )

  const openMergeDialog = useCallback((target: MergeRequestTarget | null = null) => {
    setMergeDialog({ open: true, target })
  }, [])

  const handleResolveConflict = useCallback(
    async (filePath: string, resolution: ConflictResolution, targetRepoPath?: string) => {
      const targetPath = targetRepoPath ?? effectiveRepoPath
      if (!targetPath) return
      setMutating(true)
      try {
        await repoResolveConflict(targetPath, filePath, resolution)
        const toastKey =
          resolution === 'ours'
            ? 'workspace.toast.conflictResolvedOurs'
            : resolution === 'theirs'
              ? 'workspace.toast.conflictResolvedTheirs'
              : 'workspace.toast.conflictMarkedResolved'
        toast({
          title: t(toastKey, { path: filePath }),
          variant: 'success',
          duration: 2400,
        })
        await refreshAfterWorkingTreeMutation(targetPath)
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      } finally {
        setMutating(false)
      }
    },
    [effectiveRepoPath, refreshAfterWorkingTreeMutation, t, toast],
  )

  const handleSaveResolvedConflict = useCallback(
    async (filePath: string, content: string, targetRepoPath?: string) => {
      const targetPath = targetRepoPath ?? effectiveRepoPath
      if (!targetPath) return
      setMutating(true)
      try {
        await repoWriteResolvedFile(targetPath, filePath, content, true)
        toast({
          title: t('workspace.conflict.savedToast', { path: filePath }),
          variant: 'success',
          duration: 2400,
        })
        await refreshAfterWorkingTreeMutation(targetPath)
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      } finally {
        setMutating(false)
      }
    },
    [effectiveRepoPath, refreshAfterWorkingTreeMutation, t, toast],
  )

  const { detected: externalTools, editorPref, terminalPref } = useExternalTools()
  const preferredEditor = useMemo(
    () =>
      resolvePreferredEditor(
        externalTools.editors,
        editorPref,
        t('settings.externalTools.customOption'),
        t('settings.externalTools.systemDefault'),
      ),
    [externalTools.editors, editorPref, t],
  )
  const preferredTerminal = useMemo(
    () => resolvePreferredTerminal(externalTools.terminals, terminalPref),
    [externalTools.terminals, terminalPref],
  )

  const handleToggleSidebarCollapsed = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev
      writeLocalSidebarCollapsed(next)
      void kvSet(SIDEBAR_COLLAPSED_KV_KEY, next ? '1' : '0', true).catch(() => {})
      return next
    })
  }, [])

  const handleOverviewViewModeChange = useCallback((next: OverviewViewMode) => {
    setOverviewViewMode(next)
    writeLocalOverviewViewMode(next)
    void kvSet(OVERVIEW_VIEW_MODE_KV_KEY, next, true).catch(() => {})
  }, [])

  const handleShowPlatformIconsChange = useCallback((enabled: boolean) => {
    setShowPlatformIcons(enabled)
    writeLocalShowPlatformIcons(enabled)
    void kvSet(SHOW_PLATFORM_ICONS_KV_KEY, enabled ? '1' : '0', true).catch(() => {})
  }, [])

  const handleOpenInEditor = useCallback(
    async (filePath: string, line?: number, toolId?: string) => {
      try {
        await launchExternalEditor({ filePath, line, toolId })
      } catch (err) {
        toast({
          title: t('externalTools.openFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      }
    },
    [t, toast],
  )

  const handleOpenInTerminal = useCallback(
    async (dirPath: string, toolId?: string) => {
      try {
        await launchExternalTerminal({ dirPath, toolId })
      } catch (err) {
        toast({
          title: t('externalTools.openFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      }
    },
    [t, toast],
  )

  const handleConfirmDiscard = useCallback(
    async (options?: DiscardConfirmOptions) => {
      if (!pendingDiscard) return
      const targetPath = pendingDiscard.repoPath ?? effectiveRepoPath
      if (!targetPath) return
      const includeUntracked = options?.includeUntracked ?? true
      let didMutate = false
      setMutating(true)
      try {
        if (pendingDiscard.type === 'file') {
          const { file } = pendingDiscard
          if (file.status === '?') {
            await repoDiscard(targetPath, [], [file.path])
          } else {
            await repoDiscard(targetPath, [file.path], [])
          }
          didMutate = true
        } else if (pendingDiscard.type === 'files') {
          if (pendingDiscard.scope === 'all-workspace') {
            await repoUnstage(targetPath, [])
            didMutate = true
            const postStatus = await repoStatus(targetPath)
            const { trackedPaths, untrackedPaths } = partitionDiscardFiles(
              postStatus.unstaged,
            )
            const finalUntracked = includeUntracked ? untrackedPaths : []
            if (trackedPaths.length > 0 || finalUntracked.length > 0) {
              await repoDiscard(targetPath, trackedPaths, finalUntracked)
            }
          } else {
            const { trackedPaths, untrackedPaths } = partitionDiscardFiles(
              pendingDiscard.files,
            )
            const finalUntracked = includeUntracked ? untrackedPaths : []
            if (trackedPaths.length > 0 || finalUntracked.length > 0) {
              await repoDiscard(targetPath, trackedPaths, finalUntracked)
              didMutate = true
            }
          }
        } else if (pendingDiscard.type === 'lines') {
          await repoApplyHunk(
            targetPath,
            pendingDiscard.patch.fileHeader,
            pendingDiscard.patch.hunkRawPatch,
            'discard',
          )
          didMutate = true
        } else {
          await repoApplyHunk(
            targetPath,
            pendingDiscard.diff.fileHeader,
            pendingDiscard.hunk.rawPatch,
            'discard',
          )
          didMutate = true
        }
        setPendingDiscard(null)
        toast({
          title: t('workspace.toast.discardSuccess'),
          variant: 'neutral',
          duration: 2200,
        })
        await refreshAfterWorkingTreeMutation(targetPath)
      } catch (err) {
        if (didMutate) {
          await refreshAfterWorkingTreeMutation(targetPath).catch(() => {})
        }
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      } finally {
        setMutating(false)
      }
    },
    [effectiveRepoPath, pendingDiscard, refreshAfterWorkingTreeMutation, t, toast],
  )

  const submitCommit = useCallback(
    async (message: string, isAmend: boolean, noVerify = false): Promise<boolean> => {
      const repoPath = effectiveRepoPath
      if (!repoPath) return false
      setCommitting(true)
      try {
        const commit = isAmend ? repoCommitAmend : repoCommit
        const result = await commit(repoPath, message, noVerify)
        clearCommitDraftFor(repoPath)
        toast({
          title: t(isAmend ? 'workspace.toast.amendSuccess' : 'workspace.toast.commitSuccess', {
            hash: result.hash,
          }),
          variant: 'success',
          duration: 2800,
        })
        // 提交期间可能已切换标签或工作树，不能用旧仓库的结果刷新当前工作区。
        if (effectiveRepoPathRef.current === repoPath) {
          setReflogRefreshToken((prev) => prev + 1)
          await Promise.all([
            refreshRepoStatus(repoPath, null),
            loadBranches(repoPath, true),
            loadWorktrees(repoPath, true),
            refreshHistory(repoPath),
          ])
        } else if (reposRef.current.some((repo) => repo.path === repoPath)) {
          void refreshSummaries([repoPath])
        }
        return true
      } catch (err) {
        const parsed = parseCommitInvokeError(err)
        if (parsed && effectiveRepoPathRef.current === repoPath) {
          setCommitErrorState({ detail: parsed, message, isAmend })
        } else {
          toast({
            title: t(isAmend ? 'workspace.toast.amendFailed' : 'workspace.toast.commitFailed'),
            description: parsed?.summary ?? formatInvokeError(err),
            variant: 'danger',
          })
        }
        return false
      } finally {
        setCommitting(false)
      }
    },
    [
      clearCommitDraftFor,
      effectiveRepoPath,
      loadBranches,
      loadWorktrees,
      refreshHistory,
      refreshRepoStatus,
      refreshSummaries,
      t,
      toast,
    ],
  )

  const handleCommit = useCallback(
    (message: string, options?: { noVerify?: boolean }) =>
      submitCommit(message, false, options?.noVerify),
    [submitCommit],
  )

  const handleCommitAmend = useCallback(
    (message: string, options?: { noVerify?: boolean }) =>
      submitCommit(message, true, options?.noVerify),
    [submitCommit],
  )

  const handleRetryCommitNoVerify = useCallback(
    async (message: string, isAmend: boolean) => {
      const ok = await submitCommit(message, isAmend, true)
      if (ok && effectiveRepoPathRef.current === effectiveRepoPath) {
        const seq = ++commitDraftSeedSeqRef.current
        setCommitDraftSeed({ text: '', seq })
        setCommitErrorState(null)
      }
    },
    [effectiveRepoPath, submitCommit],
  )

  const handleCopyRawDiff = useCallback(
    async (
      scope: RawDiffScope,
      filePath?: string | null,
      commitHash?: string | null,
    ) => {
      if (!effectiveRepoPath) return
      try {
        const raw = await repoGetRawDiff(effectiveRepoPath, scope, filePath, commitHash)
        if (!raw.trim()) {
          toast({
            title: t('workspace.diff.emptyTitle'),
            variant: 'neutral',
            duration: 2200,
          })
          return
        }
        await copyText(raw)
        toast({
          title: t('patch.copiedToast'),
          variant: 'success',
          duration: 2200,
        })
      } catch (err) {
        toast({
          title: t('error.actionFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      }
    },
    [effectiveRepoPath, t, toast],
  )

  const handleCopyAllDiff = useCallback(() => {
    void handleCopyRawDiff('all-changes')
  }, [handleCopyRawDiff])

  const handleCopyFileDiff = useCallback(
    (file: Pick<DiffFileDescriptor, 'path' | 'staged'>) => {
      void handleCopyRawDiff(file.staged ? 'staged-file' : 'working-file', file.path)
    },
    [handleCopyRawDiff],
  )

  const handleCopyCommitDiff = useCallback(
    (commit: CommitSummary) => {
      void handleCopyRawDiff('commit', null, commit.hash)
    },
    [handleCopyRawDiff],
  )

  const handleExportPatch = useCallback(
    async (
      defaultFileName: string,
      scope: RawDiffScope,
      filePath?: string | null,
      commitHash?: string | null,
    ) => {
      if (!effectiveRepoPath) return
      try {
        const targetPath = await savePatchFileDialog(defaultFileName)
        if (!targetPath) return
        const res = await repoExportPatch(
          effectiveRepoPath,
          targetPath,
          scope,
          filePath,
          commitHash,
        )
        toast({
          title: t('patch.exportedToast', { path: res.outputPath }),
          variant: 'success',
          duration: 2800,
        })
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      }
    },
    [effectiveRepoPath, t, toast],
  )

  const handleExportWorkspacePatch = useCallback(() => {
    const safeRepo = (activeRepo?.name || 'workspace').replace(/[^a-zA-Z0-9._-]+/g, '-')
    void handleExportPatch(`${safeRepo}-changes.patch`, 'all-changes')
  }, [activeRepo?.name, handleExportPatch])

  const handleExportCommitPatch = useCallback(
    (commit: CommitSummary) => {
      void handleExportPatch(`${commit.shortHash}.patch`, 'commit', null, commit.hash)
    },
    [handleExportPatch],
  )

  const handlePatchApplied = useCallback(
    async (_result: PatchApplyResult) => {
      if (!effectiveRepoPath) return
      setActiveView('changes')
      await Promise.all([
        refreshRepoStatus(effectiveRepoPath, null),
        loadBranches(effectiveRepoPath, true),
        loadWorktrees(effectiveRepoPath, true),
      ])
    },
    [effectiveRepoPath, loadBranches, loadWorktrees, refreshRepoStatus],
  )

  const handleConfirmUndoLastCommit = useCallback(async (): Promise<boolean> => {
    if (!effectiveRepoPath) return false
    setMutating(true)
    try {
      const res = await repoUndoLastCommit(effectiveRepoPath)
      setReflogRefreshToken((prev) => prev + 1)
      const seq = ++commitDraftSeedSeqRef.current
      setCommitDraftSeed({ text: res.message, seq })
      toast({
        title: t('workspace.toast.undoSuccess', { hash: res.undoneShortHash }),
        variant: 'success',
        duration: 2800,
      })
      await Promise.all([
        refreshRepoStatus(effectiveRepoPath, null),
        loadBranches(effectiveRepoPath, true),
        loadWorktrees(effectiveRepoPath, true),
        refreshHistory(effectiveRepoPath),
      ])
      return true
    } catch (err) {
      toast({
        title: t('workspace.toast.operationFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
      return false
    } finally {
      setMutating(false)
    }
  }, [effectiveRepoPath, loadBranches, loadWorktrees, refreshHistory, refreshRepoStatus, t, toast])

  const handleRequestRevertHead = useCallback(async () => {
    if (!effectiveRepoPath) return
    const targetHash = status?.headCommit?.hash ?? headHashRef.current
    if (!targetHash) return
    let summary = commits.find((c) => c.hash === targetHash) ?? null
    if (!summary) {
      try {
        summary = await repoCommitDetail(effectiveRepoPath, targetHash)
      } catch {
        summary = null
      }
    }
    if (!summary) return
    setHistoryReview(null)
    setActiveView('history')
    void selectCommitAndInspect(effectiveRepoPath, summary)
    requestHistoryScroll(summary.hash)
    setRevertDialogCommit(summary)
  }, [commits, effectiveRepoPath, requestHistoryScroll, selectCommitAndInspect, status?.headCommit?.hash])

  const handleFocusBranch = useCallback(
    (branch: BranchInfo) => {
      const target: BranchCommitTarget = {
        branchName: branch.name,
        isRemote: branch.isRemote,
        commitHash: branch.commitHash,
      }
      setFocusedBranchKey(`${branch.isRemote ? 'r' : 'l'}:${branch.name}`)
      setHistoryReview(null)
      setFileHistoryView(null)
      setCompareSession(null)
      setActiveView('history')

      const needsClearFilters = hasActiveHistoryFilters(historySearchFiltersRef.current)
      if (needsClearFilters) {
        setHistorySearchFilters(DEFAULT_HISTORY_SEARCH_FILTERS)
        historySearchFiltersRef.current = DEFAULT_HISTORY_SEARCH_FILTERS
      }

      const needsAllScope =
        historyCurrentOnlyRef.current &&
        (branch.isRemote || !branch.isCurrent || Boolean(status?.isDetached))

      if (needsAllScope || needsClearFilters) {
        if (needsAllScope) {
          setHistoryCurrentOnly(false)
          historyCurrentOnlyRef.current = false
        }
        if (effectiveRepoPath) {
          void refreshHistory(
            effectiveRepoPath,
            false,
            needsAllScope ? false : undefined,
            {
              target,
              scrollToTarget: true,
            },
            needsClearFilters ? DEFAULT_HISTORY_SEARCH_FILTERS : undefined,
          )
        }
        return
      }

      const loaded = resolveBranchTargetCommit(commits, target)
      if (loaded) {
        if (effectiveRepoPath && selectedCommitRef.current?.hash !== loaded.hash) {
          void selectCommitAndInspect(effectiveRepoPath, loaded)
        }
        requestHistoryScroll(loaded.hash)
      } else if (effectiveRepoPath) {
        void refreshHistory(effectiveRepoPath, false, undefined, {
          target,
          scrollToTarget: true,
        })
      }
    },
    [
      commits,
      effectiveRepoPath,
      refreshHistory,
      requestHistoryScroll,
      selectCommitAndInspect,
      status?.isDetached,
    ],
  )

  const handleSwitchBranch = useCallback(
    async (branchName: string): Promise<boolean> => {
      if (!effectiveRepoPath) return false
      setMutating(true)
      try {
        await repoCheckout(effectiveRepoPath, branchName)
        toast({
          title: t('branch.switchedToast', { name: branchName }),
          variant: 'success',
          duration: 2200,
        })
        await Promise.all([
          refreshRepoStatus(effectiveRepoPath, null),
          loadBranches(effectiveRepoPath),
          loadWorktrees(effectiveRepoPath, true),
          refreshHistory(effectiveRepoPath, false, undefined, {
            target: { branchName },
            scrollToTarget: true,
          }),
        ])
        return true
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
        return false
      } finally {
        setMutating(false)
      }
    },
    [effectiveRepoPath, loadBranches, loadWorktrees, refreshHistory, refreshRepoStatus, t, toast],
  )

  const handleRequestSwitchBranch = useCallback(
    (branch: BranchInfo) => {
      if (branch.isRemote) {
        setCreateBranchRequest({ trackingRemoteBranch: branch.name })
        return
      }
      if (branch.isCurrent && !status?.isDetached) {
        return
      }
      if (
        branch.worktreePath &&
        effectiveRepoPath &&
        branch.worktreePath !== effectiveRepoPath
      ) {
        setPendingSwitchBranch({
          kind: 'worktree',
          branch,
          worktreePath: branch.worktreePath,
        })
        return
      }
      setPendingSwitchBranch({ kind: 'checkout', branch })
    },
    [effectiveRepoPath, status?.isDetached],
  )

  const handleInspectStash = useCallback(
    (entry: StashEntry) => {
      setHistoryReview(null)
      setFileHistoryView(null)
      setCompareSession(null)
      clearChangesReviewState()
      setStashReview({
        hash: entry.hash,
        reference: entry.reference,
        fileIndex: 0,
      })
    },
    [clearChangesReviewState],
  )

  const handleInspectLatestStash = useCallback(() => {
    const latest = stashes[0]
    if (latest) {
      handleInspectStash(latest)
    }
  }, [handleInspectStash, stashes])

  const handleConfirmSwitchBranch = useCallback(
    async (
      req: SwitchBranchDialogRequest,
      options?: { stashBeforeSwitch?: boolean },
    ): Promise<boolean> => {
      if (req.kind === 'worktree') {
        const targetWt = worktrees.find((wt) => wt.path === req.worktreePath)
        toast({
          title: t('branch.jumpedToWorktreeToast', {
            name: targetWt ? formatWorktreeShortLabel(targetWt) : req.worktreePath,
            branch: targetWt?.branch ?? req.branch.name,
          }),
          variant: 'info',
          duration: 2400,
        })
        setFocusedBranchKey(null)
        setActiveWorktreePath(req.worktreePath)
        return true
      }

      if (options?.stashBeforeSwitch && effectiveRepoPath) {
        setMutating(true)
        try {
          await repoStashPush(effectiveRepoPath, {
            message: t('stash.autoSwitchMessage', { branch: req.branch.name }),
            includeUntracked: true,
            mode: 'all',
          })
        } catch (err) {
          toast({
            title: t('workspace.toast.operationFailed'),
            description: formatInvokeError(err),
            variant: 'danger',
          })
          setMutating(false)
          return false
        }

        try {
          await repoCheckout(effectiveRepoPath, req.branch.name)
          setFocusedBranchKey(null)
          const [, , latestStashes] = await Promise.all([
            refreshRepoStatus(effectiveRepoPath, null),
            loadBranches(effectiveRepoPath),
            loadStashes(effectiveRepoPath),
            loadWorktrees(effectiveRepoPath, true),
            refreshHistory(effectiveRepoPath, false, undefined, {
              target: { branchName: req.branch.name },
              scrollToTarget: true,
            }),
          ])
          const createdStash = latestStashes[0]
          toast({
            title: t('branch.switch.stashedAndSwitchedToast', { name: req.branch.name }),
            variant: 'success',
            duration: 3200,
            action: createdStash
              ? {
                  label: t('stash.viewLatestAction'),
                  onClick: () => handleInspectStash(createdStash),
                }
              : undefined,
          })
          return true
        } catch (checkoutErr) {
          await Promise.all([
            refreshRepoStatus(effectiveRepoPath, null),
            loadStashes(effectiveRepoPath),
            loadWorktrees(effectiveRepoPath, true),
          ])
          toast({
            title: t('workspace.toast.operationFailed'),
            description: t('branch.switch.stashedButSwitchFailedDesc', {
              reason: formatInvokeError(checkoutErr),
            }),
            variant: 'danger',
            duration: 5000,
          })
          return false
        } finally {
          setMutating(false)
        }
      }

      const ok = await handleSwitchBranch(req.branch.name)
      if (ok) {
        setFocusedBranchKey(null)
      }
      return ok
    },
    [
      effectiveRepoPath,
      handleInspectStash,
      handleSwitchBranch,
      loadBranches,
      loadStashes,
      loadWorktrees,
      refreshHistory,
      refreshRepoStatus,
      t,
      toast,
      worktrees,
    ],
  )

  const handleCreateBranch = useCallback(
    async (
      name: string,
      startPoint?: string,
      checkout = true,
      trackingRemoteBranch?: string | null,
    ): Promise<boolean> => {
      if (!effectiveRepoPath) return false
      setMutating(true)
      try {
        let checkedOutBranchName: string | null = null
        if (trackingRemoteBranch) {
          const checkedName = await repoCheckoutRemoteBranch(
            effectiveRepoPath,
            trackingRemoteBranch,
            name,
          )
          checkedOutBranchName = checkedName
          toast({
            title: t('branch.checkedOutRemoteToast', { name: checkedName }),
            variant: 'success',
            duration: 2400,
          })
        } else {
          await repoCreateBranch(effectiveRepoPath, name, startPoint, checkout)
          if (checkout) {
            checkedOutBranchName = name
          }
          toast({
            title: t(checkout ? 'branch.createdToast' : 'branch.createdNoSwitchToast', {
              name,
            }),
            variant: 'success',
            duration: 2200,
          })
        }
        if (checkedOutBranchName) {
          setFocusedBranchKey(null)
        }
        await Promise.all([
          refreshRepoStatus(effectiveRepoPath, checkout ? null : undefined),
          loadBranches(effectiveRepoPath),
          loadWorktrees(effectiveRepoPath, true),
          checkedOutBranchName
            ? refreshHistory(effectiveRepoPath, false, undefined, {
                target: { branchName: checkedOutBranchName },
                scrollToTarget: true,
              })
            : refreshHistory(effectiveRepoPath),
        ])
        return true
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
        return false
      } finally {
        setMutating(false)
      }
    },
    [effectiveRepoPath, loadBranches, loadWorktrees, refreshHistory, refreshRepoStatus, t, toast],
  )

  const handleRenameBranch = useCallback(
    async (oldName: string, newName: string): Promise<boolean> => {
      if (!effectiveRepoPath) return false
      setMutating(true)
      try {
        await repoRenameBranch(effectiveRepoPath, oldName, newName)
        toast({
          title: t('branch.renamedToast', { name: newName }),
          variant: 'success',
          duration: 2200,
        })
        await Promise.all([
          refreshRepoStatus(effectiveRepoPath),
          loadBranches(effectiveRepoPath),
          loadWorktrees(effectiveRepoPath, true),
          refreshHistory(effectiveRepoPath),
        ])
        return true
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
        return false
      } finally {
        setMutating(false)
      }
    },
    [effectiveRepoPath, loadBranches, loadWorktrees, refreshHistory, refreshRepoStatus, t, toast],
  )

  const handleDeleteBranch = useCallback(
    async (branch: BranchInfo, force: boolean): Promise<boolean> => {
      if (!effectiveRepoPath) return false
      setMutating(true)
      try {
        if (branch.isRemote) {
          const hostHint = resolveAuthHostHint(branch.remoteName ?? branch.name)
          await runWithRemoteAuth(hostHint, (auth) =>
            repoDeleteRemoteBranch(effectiveRepoPath, branch.name, auth),
          )
          toast({
            title: t('branch.deletedRemoteToast', { name: branch.name }),
            variant: 'neutral',
            duration: 2400,
          })
        } else {
          await repoDeleteBranch(effectiveRepoPath, branch.name, force)
          toast({
            title: t('branch.deletedToast', { name: branch.name }),
            variant: 'neutral',
            duration: 2200,
          })
        }
        await Promise.all([
          refreshRepoStatus(effectiveRepoPath),
          loadBranches(effectiveRepoPath),
          loadWorktrees(effectiveRepoPath, true),
          refreshHistory(effectiveRepoPath),
        ])
        return true
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatRemoteErrorDescription(err),
          variant: 'danger',
        })
        return false
      } finally {
        setMutating(false)
      }
    },
    [
      effectiveRepoPath,
      formatRemoteErrorDescription,
      loadBranches,
      loadWorktrees,
      refreshHistory,
      refreshRepoStatus,
      resolveAuthHostHint,
      runWithRemoteAuth,
      t,
      toast,
    ],
  )

  const handlePushBranch = useCallback(
    async (branchName: string) => {
      if (!effectiveRepoPath) return
      setMutating(true)
      try {
        const branchObj = branches.find((b) => !b.isRemote && b.name === branchName)
        const hostHint = resolveAuthHostHint(branchObj?.upstream)
        const res = await runWithRemoteAuth(hostHint, (auth) =>
          repoPushBranch(effectiveRepoPath, branchName, auth),
        )
        toast({
          title: t('branch.pushedToast', { name: branchName }),
          description: res.summary || undefined,
          variant: 'success',
          duration: 2400,
        })
        if (effectiveRepoPathRef.current === effectiveRepoPath) {
          await Promise.all([refreshRepoStatus(effectiveRepoPath), loadBranches(effectiveRepoPath)])
        }
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatRemoteErrorDescription(err),
          variant: 'danger',
        })
      } finally {
        setMutating(false)
      }
    },
    [
      branches,
      effectiveRepoPath,
      formatRemoteErrorDescription,
      loadBranches,
      refreshRepoStatus,
      resolveAuthHostHint,
      runWithRemoteAuth,
      t,
      toast,
    ],
  )

  const handleCheckoutCommit = useCallback(
    async (commit: CommitSummary) => {
      if (!effectiveRepoPath) return
      setMutating(true)
      try {
        const shortHash = await repoCheckoutCommit(effectiveRepoPath, commit.hash)
        setFocusedBranchKey(null)
        toast({
          title: t('workspace.history.detachedToast', { hash: shortHash }),
          variant: 'info',
          duration: 2400,
        })
        await Promise.all([
          refreshRepoStatus(effectiveRepoPath, null),
          loadBranches(effectiveRepoPath),
          loadWorktrees(effectiveRepoPath, true),
          refreshHistory(effectiveRepoPath, false, undefined, {
            target: { commitHash: commit.hash, isDetached: true },
            scrollToTarget: true,
          }),
        ])
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      } finally {
        setMutating(false)
      }
    },
    [effectiveRepoPath, loadBranches, loadWorktrees, refreshHistory, refreshRepoStatus, t, toast],
  )

  const handleExecuteMerge = useCallback(
    async (
      target: MergeRequestTarget,
      strategy: MergeStrategy,
      noCommit: boolean,
    ): Promise<boolean> => {
      if (!effectiveRepoPath) return false
      setMutating(true)
      try {
        const res = await repoMerge(effectiveRepoPath, target.ref, strategy, noCommit)
        const currentBranch = status?.branch?.trim() || ''
        const isDetachedNow = Boolean(status?.isDetached)
        let preferredConflictFile: StatusFile | null | undefined

        if (res.hasConflicts) {
          toast({
            title: t('branch.mergeConflictToast', { name: target.displayName }),
            description: res.summary || undefined,
            variant: 'warning',
            duration: 3600,
          })
          setHistoryReview(null)
          setCompareSession(null)
          setActiveView('changes')
          if (res.conflictedFiles.length > 0) {
            preferredConflictFile = {
              path: res.conflictedFiles[0],
              origPath: null,
              status: 'U',
              staged: false,
              headOid: null,
              indexOid: null,
              worktreeStamp: null,
            }
          }
        } else if (strategy === 'squash' && res.pendingCommit) {
          toast({
            title: t('branch.mergeSquashedToast', { name: target.displayName }),
            description: res.summary || undefined,
            variant: 'success',
            duration: 2800,
          })
          setHistoryReview(null)
          setCompareSession(null)
          setActiveView('changes')
        } else if (noCommit && res.pendingCommit) {
          toast({
            title: t('branch.mergeStagedToast', { name: target.displayName }),
            description: res.summary || undefined,
            variant: 'success',
            duration: 2800,
          })
          setHistoryReview(null)
          setCompareSession(null)
          setActiveView('changes')
        } else {
          toast({
            title: t('branch.mergedToast', { name: target.displayName }),
            description: res.summary || undefined,
            variant: 'success',
            duration: 2600,
          })
          setHistoryReview(null)
          setCompareSession(null)
        }

        await Promise.all([
          refreshRepoStatus(effectiveRepoPath, preferredConflictFile ?? null),
          loadBranches(effectiveRepoPath),
          loadTags(effectiveRepoPath, true),
          loadWorktrees(effectiveRepoPath, true),
          refreshHistory(
            effectiveRepoPath,
            false,
            undefined,
            res.pendingCommit
              ? undefined
              : {
                  target: {
                    branchName: isDetachedNow ? null : currentBranch || null,
                    isDetached: isDetachedNow,
                  },
                  scrollToTarget: true,
                },
          ),
        ])
        return true
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
        return false
      } finally {
        setMutating(false)
      }
    },
    [
      effectiveRepoPath,
      loadBranches,
      loadTags,
      loadWorktrees,
      refreshHistory,
      refreshRepoStatus,
      status?.branch,
      status?.isDetached,
      t,
      toast,
    ],
  )

  const handleConfirmAbortOperation = useCallback(async () => {
    if (!effectiveRepoPath || !pendingAbortOp) return
    const opKind = pendingAbortOp
    setMutating(true)
    try {
      if (opKind === 'rebase') {
        await repoRebaseAbort(effectiveRepoPath)
      } else if (opKind === 'cherry-pick') {
        await repoCherryPickAbort(effectiveRepoPath)
      } else if (opKind === 'revert') {
        await repoRevertAbort(effectiveRepoPath)
      } else {
        await repoMergeAbort(effectiveRepoPath)
      }
      setPendingAbortOp(null)
      toast({
        title:
          opKind === 'rebase'
            ? t('workspace.rebase.abortedToast')
            : opKind === 'cherry-pick'
              ? t('workspace.cherryPick.abortedToast')
              : opKind === 'revert'
                ? t('workspace.revert.abortedToast')
                : t('branch.mergeAbortedToast'),
        variant: 'neutral',
        duration: 2200,
      })
      await Promise.all([
        refreshRepoStatus(effectiveRepoPath, null),
        loadBranches(effectiveRepoPath),
        loadWorktrees(effectiveRepoPath, true),
        refreshHistory(effectiveRepoPath),
      ])
    } catch (err) {
      toast({
        title: t('workspace.toast.operationFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    } finally {
      setMutating(false)
    }
  }, [effectiveRepoPath, loadBranches, loadWorktrees, pendingAbortOp, refreshHistory, refreshRepoStatus, t, toast])

  const applyRebaseOutcome = useCallback(
    async (
      repoPath: string,
      res: CommitOpResult,
      successTitle: string,
      conflictTitle: string,
    ) => {
      const currentBranch = status?.branch?.trim() || ''
      const isDetachedNow = Boolean(status?.isDetached)
      let preferredConflictFile: StatusFile | null = null

      if (res.hasConflicts) {
        toast({
          title: conflictTitle,
          description: res.summary || undefined,
          variant: 'warning',
          duration: 3600,
        })
        setHistoryReview(null)
        setCompareSession(null)
        setActiveView('changes')
        if (res.conflictedFiles.length > 0) {
          preferredConflictFile = {
            path: res.conflictedFiles[0],
            origPath: null,
            status: 'U',
            staged: false,
            headOid: null,
            indexOid: null,
            worktreeStamp: null,
          }
        }
      } else {
        toast({
          title: successTitle,
          description: res.summary || undefined,
          variant: 'success',
          duration: 2600,
        })
        setHistoryReview(null)
        setCompareSession(null)
      }

      await Promise.all([
        refreshRepoStatus(repoPath, preferredConflictFile),
        loadBranches(repoPath),
        loadTags(repoPath, true),
        loadWorktrees(repoPath, true),
        refreshHistory(
          repoPath,
          false,
          undefined,
          res.hasConflicts
            ? undefined
            : {
                target: {
                  branchName: isDetachedNow ? null : currentBranch || null,
                  isDetached: isDetachedNow,
                },
                scrollToTarget: true,
              },
        ),
      ])
    },
    [
      loadBranches,
      loadTags,
      loadWorktrees,
      refreshHistory,
      refreshRepoStatus,
      status?.branch,
      status?.isDetached,
      toast,
    ],
  )

  const handleExecuteRebase = useCallback(
    async (onto: string, autostash: boolean): Promise<boolean> => {
      if (!effectiveRepoPath) return false
      const targetLabel = rebaseTarget?.displayName ?? onto
      setMutating(true)
      try {
        const res = await repoRebase(effectiveRepoPath, onto, autostash)
        await applyRebaseOutcome(
          effectiveRepoPath,
          res,
          t('rebase.dialog.toastSuccess', { target: targetLabel }),
          t('rebase.dialog.toastConflict', { target: targetLabel }),
        )
        return true
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
        return false
      } finally {
        setMutating(false)
      }
    },
    [applyRebaseOutcome, effectiveRepoPath, rebaseTarget?.displayName, t, toast],
  )

  const handleExecuteInteractiveRebase = useCallback(
    async (params: {
      baseHash: string | null
      isRoot: boolean
      entries: Parameters<typeof repoInteractiveRebase>[3]
      autostash: boolean
      stats: ReturnType<typeof computeInteractiveRebaseStats>
    }): Promise<boolean> => {
      if (!effectiveRepoPath) return false
      setMutating(true)
      try {
        const res = await repoInteractiveRebase(
          effectiveRepoPath,
          params.baseHash,
          params.isRoot,
          params.entries,
          params.autostash,
        )
        await applyRebaseOutcome(
          effectiveRepoPath,
          res,
          t('irebase.toast.success', { count: params.stats.resultCount }),
          t('irebase.toast.conflict'),
        )
        return true
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
        return false
      } finally {
        setMutating(false)
      }
    },
    [applyRebaseOutcome, effectiveRepoPath, t, toast],
  )

  const handleContinueRebase = useCallback(async () => {
    if (!effectiveRepoPath || mutating) return
    setMutating(true)
    try {
      const res = await repoRebaseContinue(effectiveRepoPath)
      await applyRebaseOutcome(
        effectiveRepoPath,
        res,
        t('workspace.rebase.completedToast'),
        t('workspace.rebase.conflictToast'),
      )
    } catch (err) {
      toast({
        title: t('workspace.toast.operationFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    } finally {
      setMutating(false)
    }
  }, [applyRebaseOutcome, effectiveRepoPath, mutating, t, toast])

  const handleConfirmSkipRebase = useCallback(async () => {
    if (!effectiveRepoPath) return
    setMutating(true)
    try {
      const res = await repoRebaseSkip(effectiveRepoPath)
      setPendingSkipRebase(false)
      await applyRebaseOutcome(
        effectiveRepoPath,
        res,
        t('workspace.rebase.skippedToast'),
        t('workspace.rebase.conflictToast'),
      )
    } catch (err) {
      toast({
        title: t('workspace.toast.operationFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    } finally {
      setMutating(false)
    }
  }, [applyRebaseOutcome, effectiveRepoPath, t, toast])

  const executeCommitTransfer = useCallback(
    async (
      kind: 'revert' | 'cherryPick',
      commit: CommitSummary,
      run: (repoPath: string) => Promise<CommitOpResult>,
    ): Promise<boolean> => {
      if (!effectiveRepoPath) return false
      const toastKeys =
        kind === 'revert'
          ? {
              conflict: 'commitOp.revert.toastConflict' as const,
              staged: 'commitOp.revert.toastStaged' as const,
              success: 'commitOp.revert.toastSuccess' as const,
            }
          : {
              conflict: 'commitOp.cherryPick.toastConflict' as const,
              staged: 'commitOp.cherryPick.toastStaged' as const,
              success: 'commitOp.cherryPick.toastSuccess' as const,
            }

      setMutating(true)
      try {
        const res = await run(effectiveRepoPath)
        const currentBranch = status?.branch?.trim() || ''
        const isDetachedNow = Boolean(status?.isDetached)
        let preferredConflictFile: StatusFile | null | undefined

        if (res.hasConflicts) {
          toast({
            title: t(toastKeys.conflict, { hash: commit.shortHash }),
            description: res.summary || undefined,
            variant: 'warning',
            duration: 3600,
          })
          setHistoryReview(null)
          setActiveView('changes')
          if (res.conflictedFiles.length > 0) {
            preferredConflictFile = {
              path: res.conflictedFiles[0],
              origPath: null,
              status: 'U',
              staged: false,
              headOid: null,
              indexOid: null,
              worktreeStamp: null,
            }
          }
        } else if (res.pendingCommit) {
          toast({
            title: t(toastKeys.staged, { hash: commit.shortHash }),
            description: res.summary || undefined,
            variant: 'success',
            duration: 2800,
          })
          setHistoryReview(null)
          setActiveView('changes')
        } else {
          toast({
            title: t(toastKeys.success, { hash: commit.shortHash }),
            description: res.summary || undefined,
            variant: 'success',
            duration: 2600,
          })
          setHistoryReview(null)
        }

        await Promise.all([
          refreshRepoStatus(effectiveRepoPath, preferredConflictFile ?? null),
          loadBranches(effectiveRepoPath),
          loadTags(effectiveRepoPath, true),
          loadWorktrees(effectiveRepoPath, true),
          refreshHistory(
            effectiveRepoPath,
            false,
            undefined,
            res.pendingCommit
              ? undefined
              : {
                  target: {
                    branchName: isDetachedNow ? null : currentBranch || null,
                    isDetached: isDetachedNow,
                  },
                  scrollToTarget: true,
                },
          ),
        ])
        return true
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
        return false
      } finally {
        setMutating(false)
      }
    },
    [
      effectiveRepoPath,
      loadBranches,
      loadTags,
      loadWorktrees,
      refreshHistory,
      refreshRepoStatus,
      status?.branch,
      status?.isDetached,
      t,
      toast,
    ],
  )

  const handleExecuteRevert = useCallback(
    async (
      commit: CommitSummary,
      options: { mainline: number | null; noCommit: boolean },
    ): Promise<boolean> =>
      executeCommitTransfer('revert', commit, (repoPath) =>
        repoRevert(repoPath, commit.hash, options),
      ),
    [executeCommitTransfer],
  )

  const handleExecuteReset = useCallback(
    async (commit: CommitSummary, mode: ResetMode): Promise<boolean> => {
      if (!effectiveRepoPath) return false
      setMutating(true)
      try {
        const res = await repoReset(effectiveRepoPath, commit.hash, mode)
        setReflogRefreshToken((prev) => prev + 1)
        const currentBranch = status?.branch?.trim() || ''
        const isDetachedNow = Boolean(status?.isDetached)
        setHistoryReview(null)
        toast({
          title: t('commitOp.reset.toastSuccess', { hash: commit.shortHash }),
          description: res.summary || undefined,
          variant: 'success',
          duration: 2800,
        })
        await Promise.all([
          refreshRepoStatus(effectiveRepoPath, null),
          loadBranches(effectiveRepoPath),
          loadTags(effectiveRepoPath, true),
          loadWorktrees(effectiveRepoPath, true),
          refreshHistory(effectiveRepoPath, false, undefined, {
            target: {
              branchName: isDetachedNow ? null : currentBranch || null,
              isDetached: isDetachedNow,
            },
            scrollToTarget: true,
          }),
        ])
        return true
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
        return false
      } finally {
        setMutating(false)
      }
    },
    [
      effectiveRepoPath,
      loadBranches,
      loadTags,
      loadWorktrees,
      refreshHistory,
      refreshRepoStatus,
      status?.branch,
      status?.isDetached,
      t,
      toast,
    ],
  )

  const handleExecuteCherryPick = useCallback(
    async (
      commit: CommitSummary,
      options: { mainline: number | null; noCommit: boolean; appendOrigin: boolean },
    ): Promise<boolean> =>
      executeCommitTransfer('cherryPick', commit, (repoPath) =>
        repoCherryPick(repoPath, commit.hash, options),
      ),
    [executeCommitTransfer],
  )

  const handleSyncRef = useRef<
    (
      action: SyncAction,
      selectedBranches?: string[],
      pushTags?: boolean,
      targetRemotes?: string[],
      options?: SyncConfirmOptions,
    ) => Promise<void>
  >(async () => {})

  const handleSync = useCallback(
    async (
      action: SyncAction,
      selectedBranches?: string[],
      pushTags = false,
      targetRemotes?: string[],
      options?: SyncConfirmOptions,
    ) => {
      if (!effectiveRepoPath || syncingAction) return
      const repoPath = effectiveRepoPath
      setSyncingAction(action)
      const forceWithLease = Boolean(options?.forceWithLease)
      const actionLabel =
        action === 'fetch'
          ? t('topbar.fetch')
          : action === 'pull'
            ? t('topbar.pull')
            : t('topbar.push')

      const cleanTargets = (targetRemotes ?? [])
        .map((item) => item.trim())
        .filter(Boolean)

      const refreshAfterSync = async () => {
        if (effectiveRepoPathRef.current !== repoPath) {
          if (reposRef.current.some((repo) => repo.path === repoPath)) {
            await refreshSummaries([repoPath])
          }
          return
        }
        await Promise.all([
          refreshRepoStatus(repoPath),
          loadBranches(repoPath),
          loadTags(repoPath, true),
          loadWorktrees(repoPath, true),
          refreshHistory(repoPath),
        ])
      }

      if (action === 'push' && cleanTargets.length > 0) {
        const primaryRemoteName =
          remotes.find((r) => r.isDefault)?.name ??
          (remotes.some((r) => r.name === 'origin') ? 'origin' : remotes[0]?.name) ??
          null

        interface RemotePushOutcome {
          remoteName: string
          ok: boolean
          summaryLine: string
        }

        const pushSingleRemote = async (
          remoteName: string,
        ): Promise<RemotePushOutcome> => {
          const isPrimary = primaryRemoteName !== null && remoteName === primaryRemoteName
          const hostHint = resolveAuthHostHint(remoteName)
          try {
            let branchSummary = ''
            let partial = false
            if (selectedBranches && selectedBranches.length > 0) {
              const res = await runWithRemoteAuth(hostHint, (auth) =>
                repoPushBranches(repoPath, selectedBranches, {
                  remote: remoteName,
                  setUpstream: isPrimary,
                  forceWithLease,
                  auth,
                }),
              )
              branchSummary = res.summary
              partial = res.failed.length > 0
            } else if (!pushTags) {
              const res = await runWithRemoteAuth(hostHint, (auth) =>
                repoPush(repoPath, {
                  remote: remoteName,
                  setUpstream: isPrimary,
                  forceWithLease,
                  auth,
                }),
              )
              branchSummary = res.summary
            }

            let tagsSummary = ''
            if (pushTags) {
              try {
                const tagsRes = await runWithRemoteAuth(hostHint, (auth) =>
                  repoPushTags(repoPath, { remote: remoteName, auth }),
                )
                tagsSummary = tagsRes.summary
              } catch (tagErr) {
                const tagErrMsg = formatRemoteErrorDescription(tagErr)
                const merged = [branchSummary, tagErrMsg].filter(Boolean).join(' · ')
                return {
                  remoteName,
                  ok: false,
                  summaryLine: `${remoteName} · ${merged}`,
                }
              }
            }

            const mergedSummary =
              [branchSummary, tagsSummary].filter(Boolean).join(' · ') ||
              t('topbar.pushRemoteSucceeded', { remote: remoteName })
            return {
              remoteName,
              ok: !partial,
              summaryLine: partial
                ? `${remoteName} · ${mergedSummary}`
                : t('topbar.pushRemoteSucceeded', { remote: remoteName }),
            }
          } catch (err) {
            return {
              remoteName,
              ok: false,
              summaryLine: `${remoteName} · ${formatRemoteErrorDescription(err)}`,
            }
          }
        }

        try {
          const outcomes = await Promise.all(cleanTargets.map(pushSingleRemote))
          await refreshAfterSync()

          const failedRemotes = outcomes.filter((item) => !item.ok)
          const succeededCount = outcomes.length - failedRemotes.length

          if (failedRemotes.length === 0) {
            toast({
              title:
                cleanTargets.length > 1
                  ? t('topbar.pushMultiDone', { remotes: cleanTargets.join(' · ') })
                  : selectedBranches && selectedBranches.length === 0 && pushTags
                    ? t('tag.toast.pushedAll')
                    : t('topbar.syncDone', { action: actionLabel }),
              variant: 'success',
              duration: 2800,
            })
          } else {
            const retryNames = failedRemotes.map((item) => item.remoteName)
            toast({
              title:
                succeededCount > 0
                  ? t('topbar.pushMultiPartialTitle', {
                      succeeded: succeededCount,
                      total: outcomes.length,
                    })
                  : cleanTargets.length > 1
                    ? t('topbar.pushMultiFailedTitle', { count: outcomes.length })
                    : t('topbar.syncFailed', { action: actionLabel }),
              description: outcomes.map((item) => item.summaryLine).join('\n'),
              variant: succeededCount > 0 ? 'warning' : 'danger',
              duration: 6500,
              action: {
                label:
                  retryNames.length === 1
                    ? t('topbar.pushRetryOne', { remote: retryNames[0] })
                    : t('topbar.pushRetryFailed'),
                onClick: () => {
                  if (effectiveRepoPathRef.current !== repoPath) return
                  void handleSyncRef.current(
                    'push',
                    selectedBranches,
                    pushTags,
                    retryNames,
                    options,
                  )
                },
              },
            })
          }
        } finally {
          setSyncingAction(null)
        }
        return
      }

      const hostHint = resolveAuthHostHint(status?.upstream)
      try {
        if (action === 'push' && selectedBranches && selectedBranches.length > 0) {
          const res = await runWithRemoteAuth(hostHint, (auth) =>
            repoPushBranches(repoPath, selectedBranches, { forceWithLease, auth }),
          )
          if (pushTags) {
            try {
              const tagsRes = await runWithRemoteAuth(hostHint, (auth) =>
                repoPushTags(repoPath, { auth }),
              )
              if (res.failed.length > 0) {
                toast({
                  title: t('topbar.pushPartialDone'),
                  description:
                    [res.summary, tagsRes.summary].filter(Boolean).join(' · ') || undefined,
                  variant: 'warning',
                  duration: 4800,
                })
              } else {
                toast({
                  title: t('topbar.syncDone', { action: actionLabel }),
                  description:
                    [res.summary, t('tag.toast.pushedAll')].filter(Boolean).join(' · ') ||
                    undefined,
                  variant: 'success',
                  duration: 2800,
                })
              }
            } catch (tagErr) {
              toast({
                title: t('topbar.pushPartialDone'),
                description:
                  [res.summary, formatRemoteErrorDescription(tagErr)].filter(Boolean).join(' · ') ||
                  undefined,
                variant: 'warning',
                duration: 4800,
              })
            }
          } else if (res.failed.length > 0) {
            toast({
              title: t('topbar.pushPartialDone'),
              description: res.summary || undefined,
              variant: 'warning',
              duration: 4800,
            })
          } else {
            toast({
              title: t('topbar.syncDone', { action: actionLabel }),
              description: res.summary || undefined,
              variant: 'success',
              duration: 2400,
            })
          }
        } else if (action === 'push' && pushTags) {
          const res = await runWithRemoteAuth(hostHint, (auth) =>
            repoPushTags(repoPath, { auth }),
          )
          toast({
            title: t('tag.toast.pushedAll'),
            description: res.summary || undefined,
            variant: 'success',
            duration: 2400,
          })
        } else {
          const res =
            action === 'fetch'
              ? await runWithRemoteAuth(hostHint, (auth) =>
                  repoFetch(repoPath, { auth }),
                )
              : action === 'pull'
                ? await runWithRemoteAuth(hostHint, (auth) =>
                    repoPull(repoPath, {
                      strategy: options?.pullStrategy,
                      autostash: options?.pullAutostash,
                      auth,
                    }),
                  )
                : await runWithRemoteAuth(hostHint, (auth) =>
                    repoPush(repoPath, { forceWithLease, auth }),
                  )
          toast({
            title: t('topbar.syncDone', { action: actionLabel }),
            description: res.summary || undefined,
            variant: 'success',
            duration: 2400,
          })
        }
        await refreshAfterSync()
      } catch (err) {
        if (action === 'pull' && effectiveRepoPathRef.current === repoPath) {
          const latestStatus = await refreshRepoStatus(repoPath).catch(() => null)
          if (effectiveRepoPathRef.current !== repoPath) return
          void Promise.all([
            loadBranches(repoPath),
            loadWorktrees(repoPath, true),
            refreshHistory(repoPath),
          ])
          const latestOp = resolveInProgressOp(latestStatus)
          if (latestOp) {
            setHistoryReview(null)
            setActiveView('changes')
            toast({
              title:
                latestOp.kind === 'rebase'
                  ? t('workspace.rebase.conflictToast')
                  : t('topbar.syncFailed', { action: actionLabel }),
              description: formatRemoteErrorDescription(err),
              variant: 'warning',
              duration: 4200,
            })
            return
          }
        }
        toast({
          title: t('topbar.syncFailed', { action: actionLabel }),
          description: formatRemoteErrorDescription(err),
          variant: 'danger',
        })
      } finally {
        setSyncingAction(null)
      }
    },
    [
      effectiveRepoPath,
      formatRemoteErrorDescription,
      loadBranches,
      loadTags,
      loadWorktrees,
      refreshHistory,
      refreshRepoStatus,
      refreshSummaries,
      remotes,
      resolveAuthHostHint,
      runWithRemoteAuth,
      status?.upstream,
      syncingAction,
      t,
      toast,
    ],
  )
  handleSyncRef.current = handleSync

  const handleConfirmSync = useCallback(
    (
      action: SyncAction,
      selectedBranches?: string[],
      pushTags = false,
      targetRemotes?: string[],
      options?: SyncConfirmOptions,
    ) => {
      setPendingSyncAction(null)
      if (action === 'push' && targetRemotes && targetRemotes.length > 0) {
        saveRepoPushRemotes(pushRemotesRepoKey, targetRemotes)
      }
      if (action === 'pull' && options?.rememberPullStrategy && options.pullStrategy) {
        saveRepoPullStrategy(pushRemotesRepoKey, options.pullStrategy)
      }
      void handleSync(action, selectedBranches, pushTags, targetRemotes, options)
    },
    [handleSync, pushRemotesRepoKey, saveRepoPullStrategy, saveRepoPushRemotes],
  )

  const handleFocusTag = useCallback(
    async (tag: TagInfo) => {
      setHistoryReview(null)
      setFileHistoryView(null)
      setCompareSession(null)
      setActiveView('history')
      if (!effectiveRepoPath) return
      const repoPath = effectiveRepoPath
      const target: BranchCommitTarget = {
        tagName: tag.name,
        commitHash: tag.commitHash,
      }
      const loaded = resolveBranchTargetCommit(commits, target)
      if (loaded) {
        if (selectedCommitRef.current?.hash !== loaded.hash) {
          await selectCommitAndInspect(repoPath, loaded)
        }
        requestHistoryScroll(loaded.hash)
        return
      }

      if (historyCurrentOnlyRef.current) {
        setHistoryCurrentOnly(false)
        historyCurrentOnlyRef.current = false
      }

      const located = await refreshHistory(repoPath, false, false, {
        target,
        scrollToTarget: true,
        skipFallbackOnMiss: true,
      })
      if (located || effectiveRepoPathRef.current !== repoPath) {
        return
      }

      if (tag.commitHash) {
        try {
          const detail = await repoCommitDetail(repoPath, tag.commitHash)
          if (effectiveRepoPathRef.current !== repoPath) return
          if (detail) {
            await selectCommitAndInspect(repoPath, detail)
            toast({
              title: t('tag.toast.locatedOutsideTimeline', {
                name: tag.name,
                hash: detail.shortHash || tag.shortHash,
              }),
              variant: 'info',
              duration: 2800,
            })
            return
          }
        } catch {
          // 读取失败时回退至当前时间轴首条提交
        }
      }

      const latestSnap = workspaceSnapshotsRef.current[repoPath]
      const latestCommits = latestSnap?.commits ?? commitsRef.current
      const latestSelected = latestSnap?.selectedCommit ?? selectedCommitRef.current
      const fallback =
        resolveBranchTargetCommit(latestCommits, {}) ?? latestCommits[0] ?? null
      if (fallback && latestSelected?.hash !== fallback.hash) {
        await selectCommitAndInspect(repoPath, fallback)
      }
    },
    [
      commits,
      effectiveRepoPath,
      refreshHistory,
      requestHistoryScroll,
      selectCommitAndInspect,
      t,
      toast,
    ],
  )

  const handleCreateTag = useCallback(
    async (params: {
      name: string
      target?: string
      message?: string
      pushAfter: boolean
    }): Promise<boolean> => {
      if (!effectiveRepoPath) return false
      setMutating(true)
      try {
        await repoCreateTag(
          effectiveRepoPath,
          params.name,
          params.target,
          params.message,
        )
        if (params.pushAfter) {
          try {
            const hostHint = resolveAuthHostHint(status?.upstream)
            const res = await runWithRemoteAuth(hostHint, (auth) =>
              repoPushTag(effectiveRepoPath, params.name, auth),
            )
            toast({
              title: t('tag.toast.createdAndPushed', { name: params.name }),
              description: res.summary || undefined,
              variant: 'success',
              duration: 2400,
            })
          } catch (pushErr) {
            toast({
              title: t('tag.toast.createdPushFailed', { name: params.name }),
              description: formatRemoteErrorDescription(pushErr),
              variant: 'warning',
              duration: 3600,
            })
          }
        } else {
          toast({
            title: t('tag.toast.created', { name: params.name }),
            variant: 'success',
            duration: 2200,
          })
        }
        await Promise.all([
          loadTags(effectiveRepoPath),
          refreshHistory(effectiveRepoPath),
        ])
        return true
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
        return false
      } finally {
        setMutating(false)
      }
    },
    [
      effectiveRepoPath,
      formatRemoteErrorDescription,
      loadTags,
      refreshHistory,
      resolveAuthHostHint,
      runWithRemoteAuth,
      status?.upstream,
      t,
      toast,
    ],
  )

  const handleDeleteTag = useCallback(
    async (tag: TagInfo, deleteRemote: boolean): Promise<boolean> => {
      if (!effectiveRepoPath) return false
      setMutating(true)
      try {
        await repoDeleteTag(effectiveRepoPath, tag.name)
        if (deleteRemote) {
          try {
            const hostHint = resolveAuthHostHint(status?.upstream)
            const res = await runWithRemoteAuth(hostHint, (auth) =>
              repoDeleteRemoteTag(effectiveRepoPath, tag.name, auth),
            )
            toast({
              title: t('tag.toast.deletedWithRemote', { name: tag.name }),
              description: res.summary || undefined,
              variant: 'neutral',
              duration: 2400,
            })
          } catch (remoteErr) {
            toast({
              title: t('tag.toast.deletedRemoteFailed', { name: tag.name }),
              description: formatRemoteErrorDescription(remoteErr),
              variant: 'warning',
              duration: 3600,
            })
          }
        } else {
          toast({
            title: t('tag.toast.deleted', { name: tag.name }),
            variant: 'neutral',
            duration: 2200,
          })
        }
        await Promise.all([
          loadTags(effectiveRepoPath),
          refreshHistory(effectiveRepoPath),
        ])
        return true
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
        return false
      } finally {
        setMutating(false)
      }
    },
    [
      effectiveRepoPath,
      formatRemoteErrorDescription,
      loadTags,
      refreshHistory,
      resolveAuthHostHint,
      runWithRemoteAuth,
      status?.upstream,
      t,
      toast,
    ],
  )

  const handlePushTag = useCallback(
    async (tagName: string) => {
      if (!effectiveRepoPath) return
      setMutating(true)
      try {
        const hostHint = resolveAuthHostHint(status?.upstream)
        const res = await runWithRemoteAuth(hostHint, (auth) =>
          repoPushTag(effectiveRepoPath, tagName, auth),
        )
        toast({
          title: t('tag.toast.pushed', { name: tagName }),
          description: res.summary || undefined,
          variant: 'success',
          duration: 2400,
        })
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatRemoteErrorDescription(err),
          variant: 'danger',
        })
      } finally {
        setMutating(false)
      }
    },
    [
      effectiveRepoPath,
      formatRemoteErrorDescription,
      resolveAuthHostHint,
      runWithRemoteAuth,
      status?.upstream,
      t,
      toast,
    ],
  )

  const handleCheckoutTag = useCallback(
    async (tag: TagInfo) => {
      if (!effectiveRepoPath || !tag.commitHash) return
      setMutating(true)
      try {
        const shortHash = await repoCheckoutCommit(effectiveRepoPath, tag.commitHash)
        toast({
          title: t('tag.toast.detached', { name: tag.name, hash: shortHash }),
          variant: 'info',
          duration: 2400,
        })
        await Promise.all([
          refreshRepoStatus(effectiveRepoPath, null),
          loadBranches(effectiveRepoPath),
          loadWorktrees(effectiveRepoPath, true),
          refreshHistory(effectiveRepoPath, false, undefined, {
            target: { tagName: tag.name, commitHash: tag.commitHash, isDetached: true },
            scrollToTarget: true,
          }),
        ])
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      } finally {
        setMutating(false)
      }
    },
    [effectiveRepoPath, loadBranches, loadWorktrees, refreshHistory, refreshRepoStatus, t, toast],
  )

  const handleStashPush = useCallback(
    async (params: {
      message: string
      includeUntracked: boolean
      mode: StashPushMode
      paths?: string[]
    }): Promise<boolean> => {
      if (!effectiveRepoPath) return false
      setMutating(true)
      try {
        await repoStashPush(effectiveRepoPath, {
          message: params.message || undefined,
          includeUntracked: params.includeUntracked,
          mode: params.mode,
          paths: params.paths,
        })
        toast({
          title: t('stash.savedToast'),
          variant: 'success',
          duration: 2200,
        })
        await Promise.all([
          refreshRepoStatus(effectiveRepoPath, null),
          loadStashes(effectiveRepoPath),
          loadWorktrees(effectiveRepoPath, true),
        ])
        return true
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
        return false
      } finally {
        setMutating(false)
      }
    },
    [effectiveRepoPath, loadStashes, loadWorktrees, refreshRepoStatus, t, toast],
  )

  // stash@{n} 是易变的位置，外部操作可能在确认期间让同一编号指向另一条储藏。
  const checkStashEntry = useCallback(
    async (repoPath: string, reference: string, hash: string | undefined) => {
      const list = await repoStashList(repoPath)
      const current = list.find((entry) => entry.reference === reference)
      if (!current || current.hash !== hash || effectiveRepoPathRef.current !== repoPath) {
        throw new Error(t('stash.entryChanged'))
      }
    },
    [t],
  )

  const runStashRestore = useCallback(
    async (isPop: boolean, reference: string, restoreIndex = false): Promise<boolean> => {
      if (!effectiveRepoPath) return false
      setMutating(true)
      try {
        const selected = gitContextMenu?.kind === 'stash'
          ? gitContextMenu.stash
          : stashReview ?? stashes.find((entry) => entry.reference === reference)
        await checkStashEntry(effectiveRepoPath, reference, selected?.hash)
        const res = isPop
          ? await repoStashPop(effectiveRepoPath, reference, restoreIndex)
          : await repoStashApply(effectiveRepoPath, reference, restoreIndex)
        if (effectiveRepoPathRef.current !== effectiveRepoPath) return true
        await Promise.all([
          refreshRepoStatus(effectiveRepoPath),
          loadStashes(effectiveRepoPath),
          loadWorktrees(effectiveRepoPath, true),
        ])
        if (effectiveRepoPathRef.current === effectiveRepoPath) {
          setStashReview(null)
          setActiveView('changes')
        }
        if (res.conflicts) {
          toast({
            title: t(isPop ? 'stash.conflictPopToast' : 'stash.conflictApplyToast', {
              reference,
            }),
            description: t(isPop ? 'stash.conflictPopDesc' : 'stash.conflictApplyDesc'),
            variant: 'warning',
            duration: 5000,
          })
        } else {
          toast({
            title: t(isPop ? 'stash.poppedToast' : 'stash.appliedToast', { reference }),
            variant: 'success',
            duration: 2200,
          })
        }
        return true
      } catch (err) {
        if (effectiveRepoPathRef.current === effectiveRepoPath) {
          await Promise.all([
            refreshRepoStatus(effectiveRepoPath),
            loadStashes(effectiveRepoPath, true),
            loadWorktrees(effectiveRepoPath, true),
          ])
        }
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
        return false
      } finally {
        setMutating(false)
      }
    },
    [
      checkStashEntry, effectiveRepoPath, gitContextMenu, loadStashes, loadWorktrees,
      refreshRepoStatus, stashReview, stashes, t, toast,
    ],
  )

  const handleStashApply = useCallback(
    (reference: string, restoreIndex = false) => runStashRestore(false, reference, restoreIndex),
    [runStashRestore],
  )

  const handleStashPop = useCallback(
    (reference: string, restoreIndex = false) => runStashRestore(true, reference, restoreIndex),
    [runStashRestore],
  )

  const handleConfirmDropStash = useCallback(async () => {
    if (!effectiveRepoPath || !pendingDropStash) return
    const target = pendingDropStash
    const oldIdx = stashes.findIndex((s) =>
      target.hash ? s.hash === target.hash : s.reference === target.reference,
    )
    const wasInspectingDropped =
      stashReview !== null &&
      (stashReview.hash
        ? stashReview.hash === target.hash
        : stashReview.reference === target.reference)

    setMutating(true)
    try {
      await checkStashEntry(effectiveRepoPath, target.reference, target.hash)
      await repoStashDrop(effectiveRepoPath, target.reference)
      setPendingDropStash(null)
      toast({
        title: t('stash.droppedToast', { reference: target.reference }),
        variant: 'neutral',
        duration: 2200,
      })
      const nextList = await loadStashes(effectiveRepoPath)
      if (wasInspectingDropped) {
        if (nextList.length > 0) {
          const fallbackIdx = Math.max(0, Math.min(nextList.length - 1, oldIdx >= 0 ? oldIdx : 0))
          const nextEntry = nextList[fallbackIdx]
          setStashReview({
            hash: nextEntry.hash,
            reference: nextEntry.reference,
            fileIndex: 0,
          })
        } else {
          setStashReview(null)
        }
      }
    } catch (err) {
      toast({
        title: t('workspace.toast.operationFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    } finally {
      setMutating(false)
    }
  }, [checkStashEntry, effectiveRepoPath, loadStashes, pendingDropStash, stashReview, stashes, t, toast])

  const handleConfirmClearStashes = useCallback(async () => {
    if (!effectiveRepoPath) return
    setMutating(true)
    try {
      await repoStashClear(effectiveRepoPath)
      setPendingClearStashes(false)
      setStashReview(null)
      toast({
        title: t('stash.clear.clearedToast'),
        variant: 'neutral',
        duration: 2200,
      })
      await loadStashes(effectiveRepoPath)
    } catch (err) {
      toast({
        title: t('workspace.toast.operationFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    } finally {
      setMutating(false)
    }
  }, [effectiveRepoPath, loadStashes, t, toast])

  const handleCreateBranchFromStash = useCallback(
    async (reference: string, branchName: string): Promise<boolean> => {
      if (!effectiveRepoPath) return false
      setMutating(true)
      try {
        await checkStashEntry(effectiveRepoPath, reference, branchFromStashTarget?.hash)
        await repoStashBranch(effectiveRepoPath, reference, branchName)
        setStashReview(null)
        setActiveView('changes')
        toast({
          title: t('stash.branch.createdToast', { branch: branchName }),
          variant: 'success',
          duration: 2400,
        })
        await Promise.all([
          refreshRepoStatus(effectiveRepoPath, null),
          loadBranches(effectiveRepoPath),
          loadStashes(effectiveRepoPath),
          loadWorktrees(effectiveRepoPath, true),
          refreshHistory(effectiveRepoPath, false, undefined, {
            target: { branchName },
            scrollToTarget: true,
          }),
        ])
        return true
      } catch (err) {
        await Promise.all([
          refreshRepoStatus(effectiveRepoPath),
          loadBranches(effectiveRepoPath, true),
          loadStashes(effectiveRepoPath, true),
          loadWorktrees(effectiveRepoPath, true),
        ])
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
        return false
      } finally {
        setMutating(false)
      }
    },
    [
      branchFromStashTarget,
      checkStashEntry,
      effectiveRepoPath,
      loadBranches,
      loadStashes,
      loadWorktrees,
      refreshHistory,
      refreshRepoStatus,
      t,
      toast,
    ],
  )

  const handleConfirmRestoreStashFile = useCallback(async () => {
    if (!effectiveRepoPath || !pendingRestoreStashFile) return
    const { entry, file } = pendingRestoreStashFile
    setMutating(true)
    try {
      await checkStashEntry(effectiveRepoPath, entry.reference, entry.hash)
      await repoStashRestoreFile(effectiveRepoPath, entry.reference, file.path, file.isUntracked)
      setPendingRestoreStashFile(null)
      toast({
        title: t('stash.restoreFile.restoredToast', { path: file.path }),
        variant: 'success',
        duration: 2200,
      })
      await Promise.all([
        refreshRepoStatus(effectiveRepoPath),
        loadWorktrees(effectiveRepoPath, true),
      ])
    } catch (err) {
      toast({
        title: t('workspace.toast.operationFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    } finally {
      setMutating(false)
    }
  }, [checkStashEntry, effectiveRepoPath, loadWorktrees, pendingRestoreStashFile, refreshRepoStatus, t, toast])

  const handleToggleGroupCollapse = useCallback(
    async (id: string, collapsed: boolean) => {
      setGroups((current) =>
        current.map((item) => (item.id === id ? { ...item, collapsed } : item)),
      )
      try {
        await repoGroupToggleCollapse(id, collapsed)
      } catch (err) {
        setGroups((current) =>
          current.map((item) => (item.id === id ? { ...item, collapsed: !collapsed } : item)),
        )
        toast({
          title: t('error.actionFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      }
    },
    [t, toast],
  )

  const registerRepo = useCallback(
    (repo: RepoRecord, openTab: boolean, groupId?: string | null) => {
      setRepos((prev) => [repo, ...prev.filter((item) => item.id !== repo.id)])
      if (openTab) openTabForRepo(repo.id, repo.groupId)
      if (groupId && groups.find((group) => group.id === groupId)?.collapsed) {
        void handleToggleGroupCollapse(groupId, false)
      }
    },
    [groups, handleToggleGroupCollapse, openTabForRepo],
  )

  const handleOpenRepo = useCallback(
    async (groupId?: string | null, options?: { openTab?: boolean }) => {
      const shouldOpenTab = options?.openTab ?? true
      if (!isTauriRuntime()) {
        toast({
          title: t('workspace.toast.browserDialogHint'),
          variant: 'info',
        })
        return
      }
      try {
        const selected = await openDirectoryDialog()
        if (!selected) return
        try {
          const added = await repoAdd(selected, groupId ?? null)
          registerRepo(added, shouldOpenTab, groupId)
          toast({
            title: t('workspace.toast.repoAdded', { name: added.name }),
            variant: 'success',
            duration: 2400,
          })
        } catch (addErr) {
          // 所选目录尚未初始化 Git 时，平滑携路径唤起初始化弹窗引导就地初始化
          const check = await repoInitCheckPath(selected).catch(() => null)
          if (check && (check.status === 'empty' || check.status === 'existing-files')) {
            setInitDialogState({
              open: true,
              groupId: groupId ?? null,
              initialPath: check.path || selected,
              openTab: shouldOpenTab,
              fromNonGitFallback: true,
            })
            return
          }
          throw addErr
        }
      } catch (err) {
        toast({
          title: t('workspace.toast.repoAddFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      }
    },
    [registerRepo, t, toast],
  )

  const handleTogglePinRepo = useCallback(
    async (repo: RepoRecord) => {
      const nextPinned = repo.pinnedAt === null
      try {
        const updated = await repoSetPinned(repo.id, nextPinned)
        setRepos((prev) => prev.map((item) => (item.id === updated.id ? updated : item)))
        toast({
          title: t(
            nextPinned ? 'shell.sidebar.repoPinnedToast' : 'shell.sidebar.repoUnpinnedToast',
            { name: repo.name },
          ),
          variant: 'neutral',
          duration: 2000,
        })
      } catch (err) {
        toast({
          title: t('error.actionFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      }
    },
    [t, toast],
  )

  const platformDialogRepo = useMemo(
    () => (platformDialogRepoId ? (repos.find((item) => item.id === platformDialogRepoId) ?? null) : null),
    [platformDialogRepoId, repos],
  )

  const handleSelectRepoPlatform = useCallback(
    async (repo: RepoRecord, overrideKind: RepoPlatformKind | null) => {
      setSavingPlatform(true)
      try {
        const updated = await repoSetPlatform(repo.id, overrideKind)
        setRepos((prev) => prev.map((item) => (item.id === updated.id ? updated : item)))
        setPlatformDialogRepoId(null)
        toast({
          title:
            overrideKind === null
              ? t('platform.resetAutoToast', { name: repo.name })
              : t('platform.updatedToast', {
                  name: repo.name,
                  platform: t(PLATFORM_LABEL_KEYS[overrideKind]),
                }),
          variant: 'neutral',
          duration: 2000,
        })
      } catch (err) {
        toast({
          title: t('error.actionFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      } finally {
        setSavingPlatform(false)
      }
    },
    [t, toast],
  )

  const handleRedetectRepoPlatform = useCallback(
    async (repo: RepoRecord) => {
      setRedetectingPlatform(true)
      try {
        const detected = await repoDetectPlatforms([repo.id], true)
        if (detected.length > 0) {
          const byId = new Map(detected.map((item) => [item.id, item]))
          setRepos((prev) => prev.map((item) => byId.get(item.id) ?? item))
        }
        toast({
          title: t('platform.redetectToast', { name: repo.name }),
          variant: 'neutral',
          duration: 2000,
        })
      } catch (err) {
        toast({
          title: t('error.actionFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      } finally {
        setRedetectingPlatform(false)
      }
    },
    [t, toast],
  )

  const handleCreateGroup = useCallback(
    async (name: string): Promise<RepoGroupRecord | null> => {
      const trimmed = name.trim()
      if (!trimmed) return null
      if (groups.some((g) => g.name.toLowerCase() === trimmed.toLowerCase())) {
        toast({
          title: t('shell.sidebar.groupDuplicateError', { name: trimmed }),
          variant: 'warning',
        })
        return null
      }
      try {
        const created = await repoGroupCreate(trimmed)
        setGroups((prev) => [...prev, created])
        toast({
          title: t('shell.sidebar.groupCreatedToast', { name: created.name }),
          variant: 'success',
          duration: 2000,
        })
        return created
      } catch (err) {
        toast({
          title: t('error.actionFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
        return null
      }
    },
    [groups, t, toast],
  )

  const handleRenameGroup = useCallback(
    async (id: string, name: string): Promise<boolean> => {
      const trimmed = name.trim()
      if (!trimmed) return false
      if (groups.some((g) => g.id !== id && g.name.toLowerCase() === trimmed.toLowerCase())) {
        toast({
          title: t('shell.sidebar.groupDuplicateError', { name: trimmed }),
          variant: 'warning',
        })
        return false
      }
      try {
        const updated = await repoGroupRename(id, trimmed)
        setGroups((prev) => prev.map((item) => (item.id === id ? updated : item)))
        toast({
          title: t('shell.sidebar.groupRenamedToast', { name: updated.name }),
          variant: 'success',
          duration: 2000,
        })
        return true
      } catch (err) {
        toast({
          title: t('error.actionFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
        return false
      }
    },
    [groups, t, toast],
  )

  const handleRequestDeleteGroup = useCallback(
    async (group: RepoGroupRecord) => {
      const memberCount = repos.filter((r) => r.groupId === group.id).length
      if (memberCount === 0) {
        try {
          await repoGroupDelete(group.id)
          setGroups((prev) => prev.filter((item) => item.id !== group.id))
          toast({
            title: t('shell.sidebar.groupDeletedToast', { name: group.name }),
            variant: 'neutral',
            duration: 2000,
          })
        } catch (err) {
          toast({
            title: t('error.actionFailed'),
            description: formatInvokeError(err),
            variant: 'danger',
          })
        }
        return
      }
      setPendingDeleteGroup(group)
    },
    [repos, t, toast],
  )

  const handleConfirmDeleteGroup = useCallback(async () => {
    const target = pendingDeleteGroup
    if (!target || deletingGroup) return
    setDeletingGroup(true)
    try {
      await repoGroupDelete(target.id)
      const [nextGroups, nextRepos] = await Promise.all([repoGroupList(), repoList()])
      setGroups(nextGroups)
      setRepos(nextRepos)
      setPendingDeleteGroup(null)
      toast({
        title: t('shell.sidebar.groupDeletedWithReposToast', { name: target.name }),
        variant: 'neutral',
        duration: 2400,
      })
    } catch (err) {
      toast({
        title: t('error.actionFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    } finally {
      setDeletingGroup(false)
    }
  }, [deletingGroup, pendingDeleteGroup, t, toast])

  const handleReorderCommit = useCallback(
    async (commit: SidebarReorderCommit) => {
      const prevGroups = groups
      const prevRepos = repos
      if (commit.nextGroups) {
        setGroups(commit.nextGroups)
      }
      if (commit.nextRepos) {
        setRepos(commit.nextRepos)
      }
      if (commit.toastMessage) {
        toast({
          title: commit.toastMessage,
          variant: 'neutral',
          duration: 1800,
        })
      }
      try {
        await repoReorder(commit.groupIds ?? [], commit.repoOrders ?? [])
      } catch (err) {
        if (commit.nextGroups) {
          setGroups(prevGroups)
        }
        if (commit.nextRepos) {
          setRepos(prevRepos)
        }
        toast({
          title: t('error.actionFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      }
    },
    [groups, repos, t, toast],
  )

  const removeRepoBookmark = useCallback(
    async (target: RepoRecord): Promise<void> => {
      if (removingRepo) return
      setRemovingRepo(true)
      try {
        await repoRemove(target.id)
        setPendingRemoveRepo((prev) => (prev?.id === target.id ? null : prev))
        setMissingRepoDialog((prev) => (prev?.repo.id === target.id ? null : prev))
        setActiveRepoUnavailable((prev) => (prev?.repoId === target.id ? null : prev))
        setRepos((prev) => prev.filter((item) => item.id !== target.id))
        setPushRemotesByRepo((prev) => {
          const { next, changed } = removePathRecord(prev, target.path)
          if (!changed) return prev
          void kvSet(PUSH_REMOTES_KV_KEY, serializePushRemotesMap(next), true).catch(() => {})
          return next
        })
        setPullStrategyByRepo((prev) => {
          const { next, changed } = removePathRecord(prev, target.path)
          if (!changed) return prev
          void kvSet(PULL_STRATEGY_KV_KEY, serializePullStrategyMap(next), true).catch(() => {})
          return next
        })
        clearCommitDraftFor(target.path)
        runManager.removeRepoConfig(target.path)
        invalidateRepoSnapshot(target.path)
        setTabs((prev) => closeRepoTab(prev, target.id, visibleOpenIdsRef.current))
        toast({
          title: t('workspace.toast.repoRemoved', { name: target.name }),
          variant: 'neutral',
          duration: 2200,
        })
      } catch (err) {
        toast({
          title: t('error.actionFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      } finally {
        setRemovingRepo(false)
      }
    },
    [clearCommitDraftFor, invalidateRepoSnapshot, removingRepo, runManager, t, toast],
  )

  const handleConfirmRemoveRepo = useCallback(async () => {
    const target = pendingRemoveRepo
    if (!target) return
    await removeRepoBookmark(target)
  }, [pendingRemoveRepo, removeRepoBookmark])

  const handleRelocateRepo = useCallback(
    async (
      target: RepoRecord,
      options?: { openAfterResolve?: boolean; source?: 'dialog' | 'workspace' | 'menu' },
    ) => {
      if (relocatingRepo) return
      if (!isTauriRuntime()) {
        toast({
          title: t('workspace.toast.browserDialogHint'),
          variant: 'info',
        })
        return
      }
      const source = options?.source ?? 'menu'
      setRelocatingRepo(true)
      try {
        const suggestedDir = await repoSuggestRelocateDir(target.path).catch(() => null)
        const selected = await openDirectoryDialog(
          t('repoMissing.chooseFolderTitle', { name: target.name }),
          suggestedDir,
        )
        if (!selected) return

        const updated = await repoRelocate(target.id, selected)
        const oldPath = target.path
        const newPath = updated.path

        if (oldPath !== newPath) {
          setPushRemotesByRepo((prev) => {
            const { next, changed } = migratePathRecord(prev, oldPath, newPath)
            if (!changed) return prev
            void kvSet(PUSH_REMOTES_KV_KEY, serializePushRemotesMap(next), true).catch(() => {})
            return next
          })
          setPullStrategyByRepo((prev) => {
            const { next, changed } = migratePathRecord(prev, oldPath, newPath)
            if (!changed) return prev
            void kvSet(PULL_STRATEGY_KV_KEY, serializePullStrategyMap(next), true).catch(() => {})
            return next
          })
          const migratedDrafts = migrateCommitDraftsPath(
            commitDraftsRef.current,
            oldPath,
            newPath,
          )
          if (migratedDrafts.changed) {
            commitDraftsRef.current = migratedDrafts.next
            setCommitDrafts(migratedDrafts.next)
            writeLocalCommitDrafts(migratedDrafts.next)
            saveDraftsToKv(migratedDrafts.next)
          }
          runManager.migrateRepoPath(oldPath, newPath)
          invalidateRepoSnapshot(oldPath)
        }

        setRepos((prev) => prev.map((item) => (item.id === updated.id ? updated : item)))
        setMissingRepoDialog((prev) => (prev?.repo.id === updated.id ? null : prev))
        setActiveRepoUnavailable((prev) => (prev?.repoId === updated.id ? null : prev))
        if (activeRepoRef.current?.id === updated.id) {
          setActiveWorktreePath(null)
          if (oldPath === newPath) {
            setRepoReloadSeq((seq) => seq + 1)
          }
        }
        void refreshSummaries([newPath])
        if (options?.openAfterResolve) {
          openTabForRepo(updated.id, updated.groupId)
        }
        toast({
          title: t('repoMissing.relocatedToast', { name: updated.name }),
          variant: 'success',
          duration: 2600,
        })
      } catch (err) {
        const msg = formatInvokeError(err)
        if (source === 'dialog') {
          setMissingRepoDialog((prev) =>
            prev && prev.repo.id === target.id ? { ...prev, errorMessage: msg } : prev,
          )
        } else if (source === 'workspace') {
          setActiveRepoUnavailable((prev) =>
            prev && prev.repoId === target.id ? { ...prev, errorMessage: msg } : prev,
          )
        } else {
          toast({
            title: t('workspace.toast.repoAddFailed'),
            description: msg,
            variant: 'danger',
          })
        }
      } finally {
        setRelocatingRepo(false)
      }
    },
    [
      invalidateRepoSnapshot,
      openTabForRepo,
      refreshSummaries,
      relocatingRepo,
      runManager,
      saveDraftsToKv,
      t,
      toast,
    ],
  )

  const handleRetryMissingRepo = useCallback(
    async (
      target: RepoRecord,
      options?: { openAfterResolve?: boolean; source?: 'dialog' | 'workspace' | 'menu' },
    ) => {
      if (retryingRepo) return
      const source = options?.source ?? 'menu'
      setRetryingRepo(true)
      try {
        const list = await refreshSummaries([target.path])
        const nextSummary = list.find((item) => item.path === target.path)
        if (nextSummary && !nextSummary.error) {
          setMissingRepoDialog((prev) => (prev?.repo.id === target.id ? null : prev))
          setActiveRepoUnavailable((prev) => (prev?.repoId === target.id ? null : prev))
          if (activeRepoRef.current?.id === target.id) {
            setRepoReloadSeq((seq) => seq + 1)
          }
          if (options?.openAfterResolve) {
            openTabForRepo(target.id, target.groupId)
          }
          toast({
            title: t('repoMissing.reconnectedToast', { name: target.name }),
            variant: 'success',
            duration: 2400,
          })
          return
        }

        const nextReason = getRepoUnavailableReason(nextSummary) ?? 'missing'
        const msg =
          nextReason === 'not-git'
            ? t('repoMissing.stillNotGitError')
            : t('repoMissing.stillMissingError')
        if (source === 'dialog') {
          setMissingRepoDialog((prev) =>
            prev && prev.repo.id === target.id
              ? { ...prev, reason: nextReason, errorMessage: msg }
              : prev,
          )
        } else if (source === 'workspace') {
          setActiveRepoUnavailable((prev) =>
            prev && prev.repoId === target.id
              ? { ...prev, reason: nextReason, errorMessage: msg }
              : prev,
          )
        } else {
          toast({
            title: msg,
            variant: 'warning',
            duration: 2800,
          })
        }
      } finally {
        setRetryingRepo(false)
      }
    },
    [openTabForRepo, refreshSummaries, retryingRepo, t, toast],
  )

  const copyWithFeedback = async (text: string, key: MessageKey, params?: TranslationParams) => {
    try {
      await copyText(text)
      toast({ title: t(key, params), variant: 'success', duration: 2000 })
    } catch (err) {
      toast({
        title: t('error.actionFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    }
  }

  const handleCopyPath = (path: string) =>
    copyWithFeedback(path, 'workspace.toast.pathCopied')
  const handleCopyHash = (hash: string) =>
    copyWithFeedback(hash, 'workspace.history.hashCopied', { hash: hash.slice(0, 7) })
  const handleCopyEmail = (email: string) =>
    copyWithFeedback(email, 'workspace.history.emailCopied', { email })
  const handleCopySubject = (subject: string) =>
    copyWithFeedback(subject, 'workspace.history.subjectCopied')
  const handleCopyBranchName = (branchName: string) =>
    copyWithFeedback(branchName, 'branch.nameCopiedToast', { name: branchName })
  const handleCopyTagName = (tagName: string) =>
    copyWithFeedback(tagName, 'tag.toast.nameCopied', { name: tagName })
  const handleCopyStashRef = (reference: string) =>
    copyWithFeedback(reference, 'stash.menu.referenceCopied', { reference })
  const handleCopyRemoteUrl = (url: string) =>
    copyWithFeedback(url, 'remote.toast.urlCopied')

  const openBranchContextMenu = useCallback(
    (
      branch: BranchInfo,
      clientX: number,
      clientY: number,
      triggerEl: HTMLElement | null,
      onAction?: () => void,
    ) => {
      setGitContextMenu({
        kind: 'branch',
        branch,
        ...menuPlacement(clientX, clientY, triggerEl, 268, 340),
        onAction,
      })
    },
    [],
  )

  const openCommitContextMenu = useCallback(
    (
      commit: CommitSummary,
      clientX: number,
      clientY: number,
      triggerEl: HTMLElement | null,
    ) => {
      setGitContextMenu({
        kind: 'commit',
        commit,
        ...menuPlacement(clientX, clientY, triggerEl, 276, 460),
      })
    },
    [],
  )

  const openTagContextMenu = useCallback(
    (
      tag: TagInfo,
      clientX: number,
      clientY: number,
      triggerEl: HTMLElement | null,
    ) => {
      setGitContextMenu({
        kind: 'tag',
        tag,
        ...menuPlacement(clientX, clientY, triggerEl, 268, 350),
      })
    },
    [],
  )

  const openRemoteContextMenu = useCallback(
    (
      remote: RemoteInfo,
      clientX: number,
      clientY: number,
      triggerEl: HTMLElement | null,
    ) => {
      setGitContextMenu({
        kind: 'remote',
        remote,
        ...menuPlacement(clientX, clientY, triggerEl, 252, 260),
      })
    },
    [],
  )

  const openStashContextMenu = useCallback(
    (
      stash: StashEntry,
      clientX: number,
      clientY: number,
      triggerEl: HTMLElement | null,
    ) => {
      setGitContextMenu({
        kind: 'stash',
        stash,
        ...menuPlacement(clientX, clientY, triggerEl, 256, 360),
      })
    },
    [],
  )

  const openChangeFileContextMenu = useCallback(
    (
      file: StatusFile,
      clientX: number,
      clientY: number,
      triggerEl: HTMLElement | null,
      selectedFiles?: StatusFile[],
    ) => {
      setGitContextMenu({
        kind: 'change-file',
        file,
        selectedFiles,
        ...menuPlacement(clientX, clientY, triggerEl, 248, 320),
      })
    },
    [],
  )

  const openChangeDirContextMenu = useCallback(
    (
      dir: ChangeDirContextTarget,
      clientX: number,
      clientY: number,
      triggerEl: HTMLElement | null,
    ) => {
      setGitContextMenu({
        kind: 'change-dir',
        dir,
        ...menuPlacement(clientX, clientY, triggerEl, 248, 280),
      })
    },
    [],
  )

  const openCommitFileContextMenu = useCallback(
    (
      commit: CommitSummary,
      file: CommitFileChange,
      fileIndex: number,
      clientX: number,
      clientY: number,
      triggerEl: HTMLElement | null,
    ) => {
      setGitContextMenu({
        kind: 'commit-file',
        commit,
        file,
        fileIndex,
        ...menuPlacement(clientX, clientY, triggerEl, 256, 280),
      })
    },
    [],
  )

  const handleOpenFileHistory = useCallback(
    (filePath: string, mode: FileHistoryDisplayMode, rev?: string | null) => {
      if (!effectiveRepoPath) return
      setCompareSession(null)
      setStashReview(null)
      clearChangesReviewState()
      setHistoryReview(null)
      setFileHistoryView({
        filePath,
        initialMode: mode,
        initialRev: rev ?? null,
      })
    },
    [clearChangesReviewState, effectiveRepoPath],
  )

  const handleInspectCommitFromFileHistory = useCallback(
    async (hash: string) => {
      if (!effectiveRepoPath) return
      setFileHistoryView(null)
      setCompareSession(null)
      setActiveView('history')
      let target =
        (workspaceSnapshotsRef.current[effectiveRepoPath]?.commits ?? commitsRef.current).find(
          (item) => item.hash === hash,
        ) ?? null
      if (!target) {
        try {
          target = await repoCommitDetail(effectiveRepoPath, hash)
        } catch {
          target = null
        }
      }
      if (!target) return
      await selectCommitAndInspect(effectiveRepoPath, target)
      setHistoryReview({ mode: 'single', fileIndex: 0 })
    },
    [effectiveRepoPath, selectCommitAndInspect],
  )

  const handleOpenCompareRefs = useCallback(
    (baseRef: string, headRef: string, mode: CompareMode = 'three-dot') => {
      if (!effectiveRepoPath) return
      setFileHistoryView(null)
      setStashReview(null)
      clearChangesReviewState()
      setHistoryReview(null)
      setCompareSession({
        baseRef,
        headRef,
        mode,
        displayMode: 'single',
      })
    },
    [clearChangesReviewState, effectiveRepoPath],
  )

  const handleCompareWorktree = useCallback(
    (wt: WorktreeInfo) => {
      const headRef = wt.branch || wt.head
      const baseRef = resolveDefaultBaseBranch(branches, worktrees, headRef) ?? 'HEAD'
      handleOpenCompareRefs(baseRef, headRef, 'three-dot')
    },
    [branches, handleOpenCompareRefs, worktrees],
  )

  const handleCompareCommits = useCallback(
    (baseCommit: CommitSummary, headCommit: CommitSummary) => {
      handleOpenCompareRefs(baseCommit.hash, headCommit.hash, 'two-dot')
    },
    [handleOpenCompareRefs],
  )

  const handleInspectCommitFromCompare = useCallback(
    async (hash: string) => {
      setCompareSession(null)
      await handleInspectCommitFromFileHistory(hash)
    },
    [handleInspectCommitFromFileHistory],
  )

  const handleHistorySearchFiltersChange = useCallback(
    (nextFilters: HistorySearchFilters) => {
      setHistorySearchFilters(nextFilters)
      historySearchFiltersRef.current = nextFilters
      if (effectiveRepoPath) {
        void refreshHistory(effectiveRepoPath, false, undefined, undefined, nextFilters)
      }
    },
    [effectiveRepoPath, refreshHistory],
  )

  const handleOpenHistoryByDate = useCallback(
    (dateYmd: string) => {
      if (!effectiveRepoPath) return
      const nextFilters: HistorySearchFilters = {
        ...DEFAULT_HISTORY_SEARCH_FILTERS,
        dateYmd,
      }
      setHistorySearchFilters(nextFilters)
      historySearchFiltersRef.current = nextFilters
      navigateToWorkspaceView('history')
      historyDirtyRef.current = false
      void refreshHistory(effectiveRepoPath, false, undefined, undefined, nextFilters)
    },
    [effectiveRepoPath, navigateToWorkspaceView, refreshHistory],
  )

  const [pendingRemoveRemote, setPendingRemoveRemote] = useState<RemoteInfo | null>(null)
  const [removingQuickRemote, setRemovingQuickRemote] = useState(false)

  const handleHistoryScopeChange = useCallback(
    (nextCurrentOnly: boolean) => {
      setHistoryCurrentOnly(nextCurrentOnly)
      historyCurrentOnlyRef.current = nextCurrentOnly
      if (effectiveRepoPath) {
        void refreshHistory(effectiveRepoPath, false, nextCurrentOnly)
      }
    },
    [effectiveRepoPath, refreshHistory],
  )

  const handleRevealPath = useCallback(
    async (path: string) => {
      try {
        await revealInFileManager(path)
      } catch (err) {
        toast({
          title: t('error.actionFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      }
    },
    [t, toast],
  )

  const handleOpenRepoTab = useCallback(
    (id: string) => {
      openTabForRepo(id)
    },
    [openTabForRepo],
  )

  const handleSelectGroupScope = useCallback((groupId: string | null) => {
    const memberIds =
      groupId === null ? [] : getGroupMemberRepoIds(reposRef.current, groupId)
    setTabs((prev) =>
      switchRepoTabGroupScope(prev, groupId, memberIds, {
        recentRepoIds: recentRepoIdsRef.current,
        openAll: false,
      }),
    )
  }, [])

  const handleOpenGroupTabsById = useCallback((groupId: string) => {
    const memberIds = getGroupMemberRepoIds(reposRef.current, groupId)
    setTabs((prev) =>
      switchRepoTabGroupScope(prev, groupId, memberIds, {
        recentRepoIds: recentRepoIdsRef.current,
        openAll: true,
      }),
    )
  }, [])

  const handleCloseGroupTabs = useCallback((groupId: string) => {
    const memberIds = getGroupMemberRepoIds(reposRef.current, groupId)
    setTabs((prev) => closeRepoGroupTabs(prev, memberIds))
  }, [])

  const handleMoveRepoToGroupFromTab = useCallback(
    (target: RepoRecord, targetGroupId: string | null) => {
      const grp = targetGroupId ? groups.find((item) => item.id === targetGroupId) : null
      if (targetGroupId && grp?.collapsed) {
        void handleToggleGroupCollapse(targetGroupId, false)
      }
      const res = moveRepoToGroup(groups, repos, target.id, targetGroupId)
      if (!res.changed) return
      const toastMessage = targetGroupId
        ? grp
          ? t('shell.sidebar.repoMovedToGroupToast', {
              name: target.name,
              group: grp.name,
            })
          : undefined
        : t('shell.sidebar.repoMovedToUngroupedToast', {
            name: target.name,
          })
      void handleReorderCommit({
        repoOrders: res.orderItems,
        nextRepos: res.repos,
        toastMessage,
      })
    },
    [groups, handleReorderCommit, handleToggleGroupCollapse, repos, t],
  )

  const handleCreateGroupAndMoveRepoFromTab = useCallback(
    async (target: RepoRecord, groupName: string): Promise<boolean> => {
      const created = await handleCreateGroup(groupName)
      if (!created) return false
      const res = moveRepoToGroup([...groups, created], repos, target.id, created.id)
      if (res.changed) {
        await handleReorderCommit({
          repoOrders: res.orderItems,
          nextRepos: res.repos,
          toastMessage: t('shell.sidebar.repoMovedToGroupToast', {
            name: target.name,
            group: created.name,
          }),
        })
      }
      return true
    },
    [groups, handleCreateGroup, handleReorderCommit, repos, t],
  )

  const handleShowOverview = useCallback(() => {
    setTabs((prev) => activateOverviewTab(prev))
  }, [])

  const handleNewTab = useCallback(() => {
    setOverviewSubview('repos')
    setTabs((prev) => activateOverviewTab(prev))
    setFocusSearchToken((prev) => prev + 1)
  }, [])

  // 当前仓库主工作树使用实时状态覆盖摘要，保证标签角标与变更列表一致，相等时保留引用
  const liveSummaries = useMemo(() => {
    if (!activeRepo || !status || effectiveRepoPath !== activeRepo.path) return summaries
    const hasRemoteHint = remotesLoadedPath === activeRepo.path ? remotes.length > 0 : undefined
    const merged = mergeLiveStatus(
      summaries[activeRepo.path],
      activeRepo.path,
      status,
      hasRemoteHint,
    )
    if (!merged || areRepoSummariesEqual(summaries[activeRepo.path], merged)) {
      return summaries
    }
    return { ...summaries, [activeRepo.path]: merged }
  }, [activeRepo, effectiveRepoPath, remotes.length, remotesLoadedPath, status, summaries])

  const handleSelectRepoEntry = useCallback(
    (id: string) => {
      const target = repos.find((item) => item.id === id)
      const reason = target ? getRepoUnavailableReason(liveSummaries[target.path]) : null
      if (target && reason) {
        setMissingRepoDialog({
          repo: target,
          reason,
          openAfterResolve: true,
          errorMessage: null,
        })
        return
      }
      openTabForRepo(id, target?.groupId)
    },
    [liveSummaries, openTabForRepo, repos],
  )

  const handleOpenRepoInsights = useCallback(
    (repoId: string) => {
      const target = repos.find((item) => item.id === repoId)
      const reason = target ? getRepoUnavailableReason(liveSummaries[target.path]) : null
      setActiveView('insights')
      if (target && reason) {
        setMissingRepoDialog({
          repo: target,
          reason,
          openAfterResolve: true,
          errorMessage: null,
        })
        return
      }
      openTabForRepo(repoId, target?.groupId)
    },
    [liveSummaries, openTabForRepo, repos],
  )

  const handleCacheCleaned = useCallback(
    (affectedRepoPaths: string[]) => {
      const uniquePaths = Array.from(
        new Set(affectedRepoPaths.map((p) => p.trim()).filter(Boolean)),
      )
      if (uniquePaths.length === 0) return

      const knownRepoPaths = uniquePaths.filter((p) =>
        reposRef.current.some((r) => r.path === p),
      )
      if (knownRepoPaths.length > 0) {
        void refreshSummaries(knownRepoPaths)
      }

      const currentPath = effectiveRepoPathRef.current
      const basePath = activeRepoBasePathRef.current
      if (
        currentPath &&
        (uniquePaths.includes(currentPath) ||
          (basePath !== null && uniquePaths.includes(basePath)))
      ) {
        void refreshRepoStatus(currentPath, undefined, true)
      }
    },
    [refreshRepoStatus, refreshSummaries],
  )

  const activeRepoChangeCount = useMemo(() => {
    if (!activeRepo) return 0
    if (status) return countChangedPaths(status)
    return liveSummaries[activeRepo.path]?.changeCount ?? 0
  }, [activeRepo, liveSummaries, status])

  const handleFetchAll = useCallback(async () => {
    if (fetchingAll || repos.length === 0) return
    const allPaths = repos.map((item) => item.path)
    const targetPaths: string[] = []
    let skipped = 0
    for (const repo of repos) {
      const summary = liveSummaries[repo.path]
      if (summary && !summary.hasRemote) {
        skipped += 1
      } else {
        targetPaths.push(repo.path)
      }
    }

    if (targetPaths.length === 0) {
      toast({
        title: t('overview.fetchAllNoRemotes'),
        variant: 'info',
        duration: 2400,
      })
      return
    }

    setFetchingAll(true)
    const queue = [...targetPaths]
    let failed = 0
    const worker = async () => {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
        try {
          await repoFetch(next)
        } catch {
          failed += 1
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, targetPaths.length) }, worker))
    setFetchingAll(false)
    toast(
      failed > 0
        ? { title: t('overview.fetchAllPartial', { failed }), variant: 'warning', duration: 3600 }
        : skipped > 0
          ? {
              title: t('overview.fetchAllDoneSkipped', {
                count: targetPaths.length,
                skipped,
              }),
              variant: 'success',
              duration: 2800,
            }
          : {
              title: t('overview.fetchAllDone', { count: targetPaths.length }),
              variant: 'success',
              duration: 2400,
            },
    )
    await refreshSummaries(allPaths, { isFull: true })
    const currentPath = effectiveRepoPathRef.current
    if (currentPath) {
      syncDomainRefreshes(currentPath, {
        status: 'silent',
        branches: true,
        tags: true,
        remotes: true,
        history: true,
        compare: true,
      })
    }
  }, [
    fetchingAll,
    liveSummaries,
    refreshSummaries,
    repos,
    syncDomainRefreshes,
    t,
    toast,
  ])

  const handlePushRepoForBatch = useCallback(
    async (
      repo: RepoRecord,
      candidate: BatchPushCandidate,
    ): Promise<{ summary: string }> => {
      const actualRemotes = await repoRemotes(repo.path).catch((err) => {
        throw new Error(formatRemoteErrorDescription(err))
      })
      if (actualRemotes.length === 0) {
        throw new Error(t('sync.noRemote.title'))
      }

      const { targetRemotes, primaryRemote } = resolveBatchPushTargetRemotes(
        pushRemotesByRepoRef.current[repo.path],
        actualRemotes,
      )
      const expectedBranch = candidate.summary.branch

      if (targetRemotes.length > 0) {
        const outcomes = await Promise.all(
          targetRemotes.map(async (remoteName) => {
            const isPrimary = primaryRemote !== null && remoteName === primaryRemote
            const hostHint = resolveAuthHostHint(remoteName, actualRemotes)
            try {
              const res = await runWithRemoteAuth(hostHint, (auth) =>
                repoPush(repo.path, {
                  expectedBranch,
                  remote: remoteName,
                  setUpstream: isPrimary,
                  auth,
                }),
              )
              return {
                ok: true as const,
                text: res.summary || t('topbar.pushRemoteSucceeded', { remote: remoteName }),
              }
            } catch (err) {
              return {
                ok: false as const,
                text: `${remoteName} · ${formatRemoteErrorDescription(err)}`,
              }
            }
          }),
        )

        const failed = outcomes.filter((item) => !item.ok)
        if (failed.length > 0) {
          throw new Error(failed.map((item) => item.text).join('\n'))
        }
        return {
          summary:
            targetRemotes.length > 1
              ? t('topbar.pushMultiDone', { remotes: targetRemotes.join(' · ') })
              : (outcomes[0]?.text ?? ''),
        }
      }

      const hostHint = resolveAuthHostHint(candidate.summary.upstream, actualRemotes)
      try {
        const res = await runWithRemoteAuth(hostHint, (auth) =>
          repoPush(repo.path, { expectedBranch, auth }),
        )
        return { summary: res.summary }
      } catch (err) {
        throw new Error(formatRemoteErrorDescription(err))
      }
    },
    [formatRemoteErrorDescription, resolveAuthHostHint, runWithRemoteAuth, t],
  )

  const handleAfterBatchPush = useCallback(
    async (pushedPaths: readonly string[]) => {
      const uniquePaths = Array.from(new Set(pushedPaths.filter(Boolean)))
      if (uniquePaths.length === 0) return
      await refreshSummaries(uniquePaths)
      const currentPath = effectiveRepoPathRef.current
      const basePath = activeRepo?.path
      if (
        currentPath &&
        (uniquePaths.includes(currentPath) || (basePath && uniquePaths.includes(basePath)))
      ) {
        await Promise.all([
          refreshRepoStatus(currentPath, undefined, true),
          loadBranches(currentPath, true),
          loadWorktrees(currentPath, true),
          refreshHistory(currentPath, true),
        ])
      }
    },
    [
      activeRepo?.path,
      loadBranches,
      loadWorktrees,
      refreshHistory,
      refreshRepoStatus,
      refreshSummaries,
    ],
  )

  const handleOpenCloneDialog = useCallback(
    (groupId?: string | null) => {
      if (!isTauriRuntime()) {
        toast({
          title: t('workspace.toast.browserDialogHint'),
          variant: 'info',
        })
        return
      }
      setCloneDialogState({ open: true, groupId: groupId ?? null })
    },
    [t, toast],
  )

  const handleOpenInitDialog = useCallback(
    (groupId?: string | null) => {
      if (!isTauriRuntime()) {
        toast({
          title: t('workspace.toast.browserDialogHint'),
          variant: 'info',
        })
        return
      }
      setInitDialogState({
        open: true,
        groupId: groupId ?? null,
        initialPath: null,
        openTab: true,
        fromNonGitFallback: false,
      })
    },
    [t, toast],
  )

  const handleRepoInitialized = useCallback(
    (repo: RepoRecord, openImmediately: boolean) => {
      registerRepo(repo, openImmediately, repo.groupId)
      toast({
        title: t('initRepo.toast.success', { name: repo.name }),
        variant: 'success',
        duration: 2600,
      })
      void refreshSummaries([repo.path])
    },
    [registerRepo, refreshSummaries, t, toast],
  )

  const handleAddExistingRepoFromInit = useCallback(
    async (dirPath: string, groupId: string | null, openTab: boolean) => {
      const added = await repoAdd(dirPath, groupId)
      registerRepo(added, openTab, groupId)
      toast({
        title: t('workspace.toast.repoAdded', { name: added.name }),
        variant: 'success',
        duration: 2400,
      })
      void refreshSummaries([added.path])
    },
    [registerRepo, refreshSummaries, t, toast],
  )

  const handleReposImported = useCallback(
    async (result: BatchImportResult) => {
      const [nextRepos, nextGroups] = await Promise.all([repoList(), repoGroupList()])
      setRepos(nextRepos)
      setGroups(nextGroups)

      if (result.importedRepos.length > 0) {
        void refreshSummaries(result.importedRepos.map((r) => r.path))
      }

      const importedCount = result.importedRepos.length
      const groupCount = result.createdGroups.length
      const failedCount = result.failed.length
      const skippedCount = result.skippedExistingCount

      if (importedCount > 0 && failedCount === 0) {
        toast({
          title:
            groupCount > 0
              ? t('overview.import.toastSuccessWithGroups', {
                  count: importedCount,
                  groups: groupCount,
                })
              : t('overview.import.toastSuccess', { count: importedCount }),
          description:
            skippedCount > 0
              ? t('overview.import.toastSkippedDetail', { skipped: skippedCount })
              : undefined,
          variant: 'success',
          duration: 3200,
        })
      } else if (importedCount > 0 && failedCount > 0) {
        toast({
          title: t('overview.import.toastPartial', {
            imported: importedCount,
            failed: failedCount,
          }),
          description: result.failed[0]?.reason,
          variant: 'warning',
          duration: 4200,
        })
      } else if (failedCount > 0) {
        toast({
          title: t('overview.import.toastAllFailed', { count: failedCount }),
          description: result.failed[0]?.reason,
          variant: 'danger',
          duration: 4200,
        })
      } else if (skippedCount > 0) {
        toast({
          title: t('overview.import.toastAllSkipped', { count: skippedCount }),
          variant: 'neutral',
          duration: 2400,
        })
      }
    },
    [refreshSummaries, t, toast],
  )

  const handleIncomingRepoPaths = useCallback(
    async (paths: string[], targetGroupId: string | null) => {
      if (paths.length === 0) return
      try {
        const classified = await repoClassifyPaths(paths)
        const decision = resolveDropRouteDecision(classified)

        if (decision.kind === 'empty') {
          if (decision.ignoredCount > 0) {
            toast({
              title: t('overview.drop.ignoredToast', { count: decision.ignoredCount }),
              variant: 'info',
              duration: 2400,
            })
          }
          return
        }

        if (decision.kind === 'single-existing') {
          handleSelectRepoEntry(decision.repoId)
          return
        }

        if (decision.kind === 'single-new') {
          const added = await repoAdd(decision.path, targetGroupId)
          registerRepo(added, true, targetGroupId)
          void refreshSummaries([added.path])
          toast({
            title: t('workspace.toast.repoAdded', { name: added.name }),
            variant: 'success',
            duration: 2400,
          })
          return
        }

        if (decision.kind === 'single-non-git') {
          setInitDialogState({
            open: true,
            groupId: targetGroupId,
            initialPath: decision.path,
            openTab: true,
            fromNonGitFallback: true,
          })
          return
        }

        setDropSummaryState({
          classified: decision.classified,
          targetGroupId,
        })
      } catch (err) {
        toast({
          title: t('workspace.toast.repoAddFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      }
    },
    [handleSelectRepoEntry, refreshSummaries, registerRepo, t, toast],
  )

  const handleIncomingRepoPathsRef = useRef(handleIncomingRepoPaths)
  handleIncomingRepoPathsRef.current = handleIncomingRepoPaths

  const handleImportDroppedRepos = useCallback(
    async (
      candidates: DropNewRepoCandidate[],
      groupId: string | null,
      openFirst: boolean,
    ) => {
      if (candidates.length === 0) return
      setImportingDropped(true)
      try {
        const res = await repoImportBatch(
          candidates.map((c) => ({
            path: c.path,
            name: c.name,
            groupId,
          })),
        )
        const [nextRepos, nextGroups] = await Promise.all([repoList(), repoGroupList()])
        setRepos(nextRepos)
        setGroups(nextGroups)

        if (res.importedRepos.length > 0) {
          void refreshSummaries(res.importedRepos.map((r) => r.path))
          if (openFirst) {
            openTabForRepo(res.importedRepos[0].id, res.importedRepos[0].groupId)
          }
          if (groupId && nextGroups.find((g) => g.id === groupId)?.collapsed) {
            void handleToggleGroupCollapse(groupId, false)
          }
          toast({
            title: t('overview.drop.importedToast', { count: res.importedRepos.length }),
            variant: 'success',
            duration: 2600,
          })
        } else if (res.failed.length > 0) {
          toast({
            title: t('workspace.toast.repoAddFailed'),
            description: res.failed[0].reason,
            variant: 'danger',
          })
        }
        setDropSummaryState(null)
      } catch (err) {
        toast({
          title: t('workspace.toast.repoAddFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      } finally {
        setImportingDropped(false)
      }
    },
    [handleToggleGroupCollapse, openTabForRepo, refreshSummaries, t, toast],
  )

  const handleUndoGitignore = useCallback(
    async (repoPath: string, snapshot: GitignoreUndoSnapshot) => {
      try {
        await repoGitignoreUndo(repoPath, snapshot)
        if (effectiveRepoPathRef.current === repoPath) {
          await refreshRepoStatus(repoPath, undefined, true)
        }
        void refreshSummaries([repoPath])
        toast({
          title: t('gitignore.toast.undone'),
          variant: 'success',
          duration: 2400,
        })
      } catch (err) {
        toast({
          title: t('gitignore.toast.undoFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      }
    },
    [refreshRepoStatus, refreshSummaries, t, toast],
  )

  const handleGitignoreApplied = useCallback(
    (repoPath: string, result: GitignoreAppendResult) => {
      if (effectiveRepoPathRef.current === repoPath) {
        void refreshRepoStatus(repoPath, undefined, true)
      }
      void refreshSummaries([repoPath])

      if (result.alreadyPresent) {
        toast({
          title: t('gitignore.toast.alreadyPresent', { file: result.targetDisplayPath }),
          description: t('gitignore.toast.appliedDesc', { pattern: result.pattern }),
          variant: 'info',
          duration: 3200,
        })
        return
      }

      toast({
        title: t('gitignore.toast.applied', { file: result.targetDisplayPath }),
        description: t('gitignore.toast.appliedDesc', { pattern: result.pattern }),
        variant: 'success',
        duration: 6000,
        action: {
          label: t('gitignore.toast.undoAction'),
          onClick: () => {
            void handleUndoGitignore(repoPath, result.snapshot)
          },
        },
      })
    },
    [handleUndoGitignore, refreshRepoStatus, refreshSummaries, t, toast],
  )

  const handleRepoCloned = useCallback(
    (repo: RepoRecord, openImmediately: boolean) => {
      registerRepo(repo, openImmediately, repo.groupId)
      toast({
        title: t('remote.toast.cloned', { name: repo.name }),
        variant: 'success',
        duration: 2600,
      })
      void refreshSummaries([repo.path])
    },
    [registerRepo, refreshSummaries, t, toast],
  )

  const handleOpenActiveRemoteConfig = useCallback(
    (opts?: { mode?: 'list' | 'add' | 'edit'; remoteName?: string | null }) => {
      if (!activeRepo || !effectiveRepoPath) return
      setRemoteConfigState({
        open: true,
        repoPath: effectiveRepoPath,
        repoName: activeRepo.name,
        remotes: null,
        initialMode: opts?.mode ?? 'list',
        initialRemoteName: opts?.remoteName ?? null,
      })
    },
    [activeRepo, effectiveRepoPath],
  )

  const handleConfigureOverviewRemotes = useCallback(
    async (repo: RepoRecord) => {
      try {
        const list = await repoRemotes(repo.path)
        if (repo.path === effectiveRepoPath || repo.path in workspaceSnapshotsRef.current) {
          updateWorkspaceSnapshot(repo.path, { remotes: list, remotesLoaded: true })
        }
        setRemoteConfigState({
          open: true,
          repoPath: repo.path,
          repoName: repo.name,
          remotes: list,
          initialMode: 'list',
          initialRemoteName: null,
        })
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      }
    },
    [effectiveRepoPath, t, toast, updateWorkspaceSnapshot],
  )

  const handleRefreshDialogRemotes = useCallback(async () => {
    const targetPath = remoteConfigState.repoPath ?? effectiveRepoPath
    if (!targetPath) return
    const list = await repoRemotes(targetPath)
    setRemoteConfigState((prev) =>
      prev.repoPath === targetPath ? { ...prev, remotes: list } : prev,
    )
    if (reposRef.current.some((item) => item.path === targetPath)) {
      patchSummaryHasRemote(targetPath, list.length > 0)
    }
    if (targetPath === effectiveRepoPathRef.current || targetPath in workspaceSnapshotsRef.current) {
      updateWorkspaceSnapshot(targetPath, { remotes: list, remotesLoaded: true })
    }
    if (targetPath === effectiveRepoPathRef.current) {
      void refreshRepoStatus(targetPath, undefined, true)
      void loadBranches(targetPath, true)
    }
    void refreshSummaries([targetPath])
  }, [
    effectiveRepoPath,
    loadBranches,
    patchSummaryHasRemote,
    refreshRepoStatus,
    refreshSummaries,
    remoteConfigState.repoPath,
    updateWorkspaceSnapshot,
  ])

  const handleFetchRemote = useCallback(
    async (remoteName: string, overrideRepoPath?: string | null): Promise<boolean> => {
      const targetPath = overrideRepoPath ?? effectiveRepoPath
      if (!targetPath) return false
      const dialogRemotes =
        remoteConfigState.open && remoteConfigState.repoPath === targetPath
          ? remoteConfigState.remotes ?? remotes
          : remotes
      const hostHint = resolveAuthHostHint(remoteName, dialogRemotes)
      setMutating(true)
      try {
        const res = await runWithRemoteAuth(hostHint, (auth) =>
          repoFetch(targetPath, { remote: remoteName, auth }),
        )
        toast({
          title: t('remote.toast.fetched', { name: remoteName }),
          description: res.summary || undefined,
          variant: 'success',
          duration: 2400,
        })
        await refreshSummaries([targetPath])
        if (targetPath === effectiveRepoPathRef.current) {
          await Promise.all([
            refreshRepoStatus(targetPath),
            loadBranches(targetPath),
            loadTags(targetPath, true),
            loadRemotes(targetPath, true),
          ])
        }
        return true
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatRemoteErrorDescription(err),
          variant: 'danger',
        })
        return false
      } finally {
        setMutating(false)
      }
    },
    [
      effectiveRepoPath,
      formatRemoteErrorDescription,
      loadBranches,
      loadRemotes,
      loadTags,
      refreshRepoStatus,
      refreshSummaries,
      remoteConfigState.open,
      remoteConfigState.remotes,
      remoteConfigState.repoPath,
      remotes,
      resolveAuthHostHint,
      runWithRemoteAuth,
      t,
      toast,
    ],
  )

  const handleProbeRemote = useCallback(
    async (
      urlOrName: string,
      repoPathArg?: string | null,
      showToast = false,
      label?: string,
    ): Promise<RemoteProbeResult | null> => {
      const targetPath = repoPathArg ?? null
      const dialogRemotes =
        remoteConfigState.open && remoteConfigState.repoPath === targetPath
          ? remoteConfigState.remotes ?? remotes
          : remotes
      const hostHint = resolveAuthHostHint(urlOrName, dialogRemotes)

      try {
        let auth: RemoteAuthInput | null = null
        for (;;) {
          const result = await repoRemoteProbe(urlOrName, targetPath, auth)
          if (result.reachable) {
            if (showToast) {
              toast({
                title: t('remote.toast.probeSuccess', {
                  name: label ?? urlOrName,
                  ms: result.latencyMs,
                }),
                variant: 'success',
                duration: 2400,
              })
            }
            return result
          }
          if (result.errorKind === 'auth-required') {
            const nextAuth = await requestRemoteAuth(hostHint, result.errorMessage)
            if (nextAuth) {
              auth = nextAuth
              continue
            }
          }
          if (showToast) {
            const desc =
              result.errorKind === 'host-key-unverified'
                ? `${result.errorMessage ?? ''}\n${t('remote.error.hostKeyHint')}`.trim()
                : result.errorKind === 'ssh-key-rejected'
                  ? `${result.errorMessage ?? ''}\n${t('remote.error.sshKeyHint')}`.trim()
                  : result.errorMessage ?? undefined
            toast({
              title: t('remote.toast.probeFailed', { name: label ?? urlOrName }),
              description: desc,
              variant: 'danger',
            })
          }
          return result
        }
      } catch (err) {
        if (showToast) {
          toast({
            title: t('remote.toast.probeFailed', { name: label ?? urlOrName }),
            description: formatRemoteErrorDescription(err),
            variant: 'danger',
          })
        }
        return null
      }
    },
    [
      formatRemoteErrorDescription,
      remoteConfigState.open,
      remoteConfigState.remotes,
      remoteConfigState.repoPath,
      remotes,
      requestRemoteAuth,
      resolveAuthHostHint,
      t,
      toast,
    ],
  )

  const handleOpenRemoteInBrowser = useCallback(
    async (url: string) => {
      try {
        await openExternalUrl(url)
      } catch (err) {
        toast({
          title: t('error.actionFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      }
    },
    [t, toast],
  )

  const handleConfirmQuickRemoveRemote = useCallback(async () => {
    if (!effectiveRepoPath || !pendingRemoveRemote || removingQuickRemote) return
    const name = pendingRemoveRemote.name
    setRemovingQuickRemote(true)
    try {
      await repoRemoteRemove(effectiveRepoPath, name)
      setPendingRemoveRemote(null)
      toast({
        title: t('remote.toast.removed', { name }),
        variant: 'neutral',
        duration: 2200,
      })
      await Promise.all([
        loadRemotes(effectiveRepoPath),
        loadBranches(effectiveRepoPath, true),
        refreshRepoStatus(effectiveRepoPath, undefined, true),
        refreshSummaries([effectiveRepoPath]),
      ])
    } catch (err) {
      toast({
        title: t('workspace.toast.operationFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    } finally {
      setRemovingQuickRemote(false)
    }
  }, [
    effectiveRepoPath,
    loadBranches,
    loadRemotes,
    pendingRemoveRemote,
    refreshRepoStatus,
    refreshSummaries,
    removingQuickRemote,
    t,
    toast,
  ])

  // 全局快捷键与托盘/菜单「设置」入口事件
  useEffect(() => {
    return mountTauriListener<void>(onOpenSettings, () => {
      setPaletteState((prev) => ({ ...prev, open: false }))
      setSettingsOpen(true)
    })
  }, [])

  // 托盘退居后台、关闭窗口或退出前同步刷盘提交草稿，并无感释放空闲缓存
  useEffect(() => {
    const purgeIdleCaches = () => {
      purgeIdleImageCaches()
      clearHighlightCache()
      applyWorkspaceSnapshotTransform((prev) =>
        purgeIdleWorkspaceSnapshots(prev, effectiveRepoPathRef.current),
      )
    }
    const unlistenFlushDrafts = isTauriRuntime()
      ? mountTauriListener<void>(onFlushDrafts, () => {
          flushDraftsNow()
          purgeIdleCaches()
        })
      : null
    const handlePageHide = () => flushDraftsNow()
    const handleVisibilityChange = () => {
      if (document.hidden) {
        purgeIdleCaches()
      }
    }
    window.addEventListener('pagehide', handlePageHide)
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => {
      unlistenFlushDrafts?.()
      window.removeEventListener('pagehide', handlePageHide)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      flushDraftsNow()
    }
  }, [applyWorkspaceSnapshotTransform, flushDraftsNow])

  // 全局 Webview 拖放监听 + 终端 CLI 单实例二次唤醒路径事件
  useEffect(() => {
    if (!isTauriRuntime()) return
    const unlistenDrop = mountTauriListener(onWebviewDragDrop, (event) => {
      if (event.type === 'enter' || event.type === 'over') {
        setDragDropOverlayVisible(true)
        setDropHoverGroupId(
          showOverviewRef.current
            ? resolveHoveredOverviewGroupId(event.position.x, event.position.y)
            : null,
        )
        return
      }
      if (event.type === 'leave') {
        setDragDropOverlayVisible(false)
        setDropHoverGroupId(null)
        return
      }
      if (event.type === 'drop') {
        const hoveredGroupId = showOverviewRef.current
          ? resolveHoveredOverviewGroupId(event.position.x, event.position.y)
          : null
        setDragDropOverlayVisible(false)
        setDropHoverGroupId(null)
        void handleIncomingRepoPathsRef.current(event.paths, hoveredGroupId)
      }
    })

    const unlistenCli = mountTauriListener(onCliOpenPaths, (paths) => {
      void handleIncomingRepoPathsRef.current(paths, null)
    })

    return () => {
      unlistenDrop()
      unlistenCli()
    }
  }, [])

  // 冷启动完成水合后消费 CLI 传入路径
  useEffect(() => {
    if (!tabsHydrated || pendingCliDrainedRef.current || !isTauriRuntime()) return
    pendingCliDrainedRef.current = true
    void takePendingCliPaths()
      .then((paths) => {
        if (paths.length > 0) {
          void handleIncomingRepoPathsRef.current(paths, null)
        }
      })
      .catch(() => {})
  }, [tabsHydrated])

  const {
    inspectWorktree,
    refreshDevices: refreshRunDevices,
    saveRepoPref: saveRunRepoPref,
    startWorktreeRun,
    stopSession: stopRunSession,
    clearSessionLogs: clearRunSessionLogs,
    removeSession: removeRunSession,
    clearFinishedSessions: clearFinishedRunSessions,
    stopDeviceApp,
    shutdownEmulator: shutdownRunEmulator,
    openDrawer: openRunLogsDrawer,
    openDrawerForRun,
    openNativeIdeForDir,
    syncFilesNow: syncRunFilesNow,
  } = runManager

  useEffect(() => {
    if (showOverview || !effectiveRepoPath || !mainWorktreePath) return
    void inspectWorktree(mainWorktreePath, effectiveRepoPath).catch(() => {})
  }, [effectiveRepoPath, inspectWorktree, mainWorktreePath, showOverview])

  const activeRunInspection = effectiveRepoPath
    ? runManager.inspectionByWorktree[effectiveRepoPath] ?? null
    : null
  const activeRunPref = mainWorktreePath
    ? runManager.configsByMainRepo[mainWorktreePath] ?? {}
    : {}
  const activeRunKind = resolveEffectiveProjectKind(activeRunInspection, activeRunPref)
  const activeRunDevicesKey = mainWorktreePath
    ? `${mainWorktreePath}::${activeRunKind}`
    : ''
  const activeRunDevices = activeRunDevicesKey
    ? runManager.devicesByKey[activeRunDevicesKey] ?? []
    : []
  const activeWorktreeRunSession = effectiveRepoPath
    ? runManager.sessionsByWorktree[effectiveRepoPath] ?? null
    : null

  useEffect(() => {
    if (!runConfigOpen || !effectiveRepoPath || !mainWorktreePath) return
    if (!projectNeedsDeviceSelection(activeRunKind)) return
    void refreshRunDevices(activeRunKind, effectiveRepoPath, mainWorktreePath).catch(() => {})
  }, [activeRunKind, effectiveRepoPath, mainWorktreePath, refreshRunDevices, runConfigOpen])

  const nativeIdeByWorktree = useMemo(() => {
    const map: Record<string, NativeIdeInfo | null | undefined> = {}
    for (const [wtPath, insp] of Object.entries(runManager.inspectionByWorktree)) {
      map[wtPath] = insp.nativeIde
    }
    return map
  }, [runManager.inspectionByWorktree])

  const handleRunWorktreeTarget = useCallback(
    async (wtPath: string, wtLabel?: string | null, wtBranch?: string | null) => {
      const hostPath = mainWorktreePath ?? wtPath
      try {
        const outcome = await startWorktreeRun(
          {
            mainRepoPath: hostPath,
            worktreePath: wtPath,
            worktreeLabel: wtLabel,
            branch: wtBranch,
          },
          { openPopoverIfDeviceMissing: wtPath === effectiveRepoPath },
        )
        if (outcome.status === 'needs-config') {
          if (wtPath !== effectiveRepoPath) {
            handleSwitchWorktree(wtPath, true)
          }
          setRunConfigOpen(true)
          const neededKind = resolveEffectiveProjectKind(
            outcome.inspection,
            runManager.configsByMainRepo[hostPath],
          )
          if (projectNeedsDeviceSelection(neededKind)) {
            void refreshRunDevices(neededKind, wtPath, hostPath).catch(() => {})
          }
          return
        }
        toast({
          title: t('runner.toast.started', { name: outcome.session.worktreeLabel }),
          variant: 'neutral',
          duration: 2000,
        })
      } catch (err) {
        toast({
          title: t('runner.toast.startFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      }
    },
    [
      effectiveRepoPath,
      handleSwitchWorktree,
      mainWorktreePath,
      refreshRunDevices,
      runManager.configsByMainRepo,
      startWorktreeRun,
      t,
      toast,
    ],
  )

  const handleTopBarPrimaryRun = useCallback(() => {
    if (!effectiveRepoPath) return
    if (activeWorktreeRunSession?.isActive) {
      void openDrawerForRun(activeWorktreeRunSession.runId)
      return
    }
    const currentBranch = status?.branch ?? activeRepo?.headLabel ?? null
    const label = activeWorktree
      ? formatWorktreeShortLabel(activeWorktree)
      : activeRepo?.name
    void handleRunWorktreeTarget(effectiveRepoPath, label, currentBranch)
  }, [
    activeRepo?.headLabel,
    activeRepo?.name,
    activeWorktree,
    activeWorktreeRunSession,
    effectiveRepoPath,
    handleRunWorktreeTarget,
    openDrawerForRun,
    status?.branch,
  ])

  const handleStopRunSession = useCallback(
    async (runId: string) => {
      try {
        await stopRunSession(runId)
        const target = runManager.sessionsById[runId]
        if (target) {
          toast({
            title: t('runner.toast.stopped', { name: target.worktreeLabel }),
            variant: 'neutral',
            duration: 2000,
          })
        }
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      }
    },
    [runManager.sessionsById, stopRunSession, t, toast],
  )

  const handleOpenNativeIde = useCallback(
    async (dirPath: string) => {
      try {
        await openNativeIdeForDir(dirPath)
      } catch (err) {
        toast({
          title: t('runner.toast.ideOpenFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      }
    },
    [openNativeIdeForDir, t, toast],
  )

  const handleCopyRunErrorForAi = useCallback(
    async (session: RunSessionSnapshot, logs: readonly RunLogLine[]) => {
      try {
        await copyText(buildAiErrorReport(session, logs))
        toast({
          title: t('runner.drawer.copiedForAiToast'),
          variant: 'success',
          duration: 2400,
        })
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      }
    },
    [t, toast],
  )

  const handleRerunSession = useCallback(
    (session: RunSessionSnapshot) => {
      void handleRunWorktreeTarget(
        session.worktreePath,
        session.worktreeLabel,
        session.branch,
      )
    },
    [handleRunWorktreeTarget],
  )

  const handleRemoveRunSession = useCallback(
    async (runId: string) => {
      try {
        await removeRunSession(runId)
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      }
    },
    [removeRunSession, t, toast],
  )

  const handleClearFinishedRunSessions = useCallback(async () => {
    try {
      await clearFinishedRunSessions()
    } catch (err) {
      toast({
        title: t('workspace.toast.operationFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    }
  }, [clearFinishedRunSessions, t, toast])

  const handleStopDeviceApp = useCallback(
    async (runId: string) => {
      setStoppingAppRunId(runId)
      try {
        await stopDeviceApp(runId)
        toast({
          title: t('runner.toast.appStopped'),
          variant: 'neutral',
          duration: 2000,
        })
      } catch (err) {
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      } finally {
        setStoppingAppRunId((cur) => (cur === runId ? null : cur))
      }
    },
    [stopDeviceApp, t, toast],
  )

  const shutdownEmulatorTarget = useCallback(
    async (
      target: {
        projectKind: ProjectKind
        deviceId: string
        emulatorName: string | null | undefined
        worktreePath: string
        mainRepoPath: string
        displayName: string
      },
      pendingId: string,
      setPendingId: (updater: (cur: string | null) => string | null) => void,
    ) => {
      setPendingId(() => pendingId)
      try {
        await shutdownRunEmulator({
          projectKind: target.projectKind,
          deviceId: target.deviceId,
          emulatorName: target.emulatorName,
          worktreePath: target.worktreePath,
          mainRepoPath: target.mainRepoPath,
        })
        toast({
          title: t('runner.toast.emulatorShutdown', {
            name: target.displayName,
          }),
          variant: 'neutral',
          duration: 2000,
        })
      } catch (err) {
        toast({
          title: t('runner.toast.emulatorShutdownFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      } finally {
        setPendingId((cur) => (cur === pendingId ? null : cur))
      }
    },
    [shutdownRunEmulator, t, toast],
  )

  const handleShutdownEmulatorForSession = useCallback(
    (session: RunSessionSnapshot) => {
      const targetId = session.runtimeDeviceId ?? session.deviceId ?? ''
      return shutdownEmulatorTarget(
        {
          projectKind: session.projectKind,
          deviceId: targetId,
          emulatorName: session.emulatorName,
          worktreePath: session.worktreePath,
          mainRepoPath: session.mainRepoPath,
          displayName: session.emulatorName ?? session.deviceLabel ?? targetId,
        },
        session.runId,
        setShuttingDownEmulatorRunId,
      )
    },
    [shutdownEmulatorTarget],
  )

  const handleShutdownEmulatorForDevice = useCallback(
    async (kind: ProjectKind, device: RunDevice) => {
      if (!effectiveRepoPath || !mainWorktreePath) return
      await shutdownEmulatorTarget(
        {
          projectKind: kind,
          deviceId: device.id,
          emulatorName: device.emulatorName,
          worktreePath: effectiveRepoPath,
          mainRepoPath: mainWorktreePath,
          displayName: device.displayName,
        },
        device.id,
        setShuttingDownDeviceId,
      )
    },
    [effectiveRepoPath, mainWorktreePath, shutdownEmulatorTarget],
  )

  const handleSyncRunFilesNow = useCallback(
    async (files: string[]) => {
      if (!effectiveRepoPath || !mainWorktreePath) return
      try {
        const report = await syncRunFilesNow(mainWorktreePath, effectiveRepoPath, files, true)
        toast({
          title: t('runner.settings.syncReportToast', {
            copied: report.copied.length,
            skipped: report.skippedExisting.length,
          }),
          variant: 'success',
          duration: 2400,
        })
      } catch (err) {
        toast({
          title: t('runner.toast.syncFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      }
    },
    [effectiveRepoPath, mainWorktreePath, syncRunFilesNow, t, toast],
  )

  const triggerManualRefresh = useCallback(() => {
    if (showOverview) {
      if (overviewSubviewRef.current === 'insights') {
        overviewInsightsDirtyRef.current = false
        void loadOverviewInsights(true)
        return
      }
      void refreshSummaries(allRepoPaths, { isFull: true })
      return
    }
    if (!effectiveRepoPath) return
    if (isActiveRepoUnavailable && activeRepo) {
      void handleRetryMissingRepo(activeRepo, { source: 'workspace' })
      return
    }
    syncDomainRefreshes(effectiveRepoPath, {
      silent: false,
      status: 'manual',
      branches: true,
      tags: true,
      remotes: true,
      stashes: true,
      worktrees: true,
      gitConfig: true,
      history: true,
      insights: 'if-visible',
      forceInsights: true,
      reflog: true,
      compare: true,
      fileHistory: true,
    })
  }, [
    activeRepo,
    allRepoPaths,
    effectiveRepoPath,
    handleRetryMissingRepo,
    isActiveRepoUnavailable,
    loadOverviewInsights,
    refreshSummaries,
    showOverview,
    syncDomainRefreshes,
  ])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || isRecordingShortcut()) {
        return
      }

      const cycleDelta = shortcuts.matches('nextTab', event)
        ? 1
        : shortcuts.matches('prevTab', event)
          ? -1
          : 0
      if (cycleDelta !== 0) {
        if (hasOpenDialog()) return
        event.preventDefault()
        setTabs((prev) => cycleRepoTab(prev, cycleDelta, visibleOpenIdsRef.current))
        return
      }

      if (shortcuts.matches('openSettings', event)) {
        event.preventDefault()
        setSettingsOpen((prev) => !prev)
        return
      }

      if (shortcuts.matches('openCommandPalette', event)) {
        if (paletteState.open && paletteState.mode === 'all') {
          event.preventDefault()
          setPaletteState((prev) => ({ ...prev, open: false }))
          return
        }
        if (hasOpenDialog()) return
        event.preventDefault()
        setPaletteState({ open: true, mode: 'all' })
        void refreshSummaries(allRepoPaths)
        return
      }

      if (shortcuts.matches('quickSwitchRepo', event)) {
        if (paletteState.open && paletteState.mode === 'repos') {
          event.preventDefault()
          setPaletteState((prev) => ({ ...prev, open: false }))
          return
        }
        if (hasOpenDialog()) return
        event.preventDefault()
        setPaletteState({ open: true, mode: 'repos' })
        void refreshSummaries(allRepoPaths)
        return
      }

      if (hasOpenDialog()) return

      const selectView = (view: WorkspaceViewId) => {
        event.preventDefault()
        navigateToWorkspaceView(view)
      }

      if (shortcuts.matches('viewChanges', event)) {
        selectView('changes')
      } else if (shortcuts.matches('viewHistory', event)) {
        selectView('history')
      } else if (shortcuts.matches('viewWorktrees', event)) {
        selectView('worktrees')
      } else if (shortcuts.matches('viewInsights', event)) {
        selectView('insights')
      } else if (
        shortcuts.matches('toggleSidebar', event) &&
        !showOverview &&
        !paletteOpen &&
        !hasDedicatedOverlay
      ) {
        event.preventDefault()
        handleToggleSidebarCollapsed()
      } else if (
        shortcuts.matches('stashChanges', event) &&
        !showOverview &&
        !paletteOpen &&
        effectiveRepoPath &&
        !hasDedicatedOverlay
      ) {
        event.preventDefault()
        if (activeRepoChangeCount > 0) {
          setCreateStashRequest({})
        } else {
          toast({
            title: t('stash.noLocalChangesToast'),
            variant: 'neutral',
            duration: 2400,
            action: stashes[0]
              ? {
                  label: t('stash.viewLatestAction'),
                  onClick: () => handleInspectStash(stashes[0]),
                }
              : undefined,
          })
        }
      } else if (shortcuts.matches('openOverview', event)) {
        event.preventDefault()
        handleNewTab()
      } else if (shortcuts.matches('openRepo', event)) {
        event.preventDefault()
        void handleOpenRepo(undefined, { openTab: !showOverview })
      } else if (shortcuts.matches('cloneRepo', event)) {
        event.preventDefault()
        handleOpenCloneDialog(null)
      } else if (shortcuts.matches('refresh', event) && showOverview) {
        event.preventDefault()
        triggerManualRefresh()
      } else if (
        shortcuts.matches('runActiveWorktree', event) &&
        effectiveRepoPath &&
        !showOverview &&
        !isActiveRepoUnavailable
      ) {
        event.preventDefault()
        handleTopBarPrimaryRun()
      } else if (shortcuts.matches('refresh', event) && effectiveRepoPath) {
        event.preventDefault()
        triggerManualRefresh()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [
    activeRepoChangeCount,
    allRepoPaths,
    effectiveRepoPath,
    handleInspectStash,
    handleNewTab,
    handleOpenCloneDialog,
    handleOpenRepo,
    handleToggleSidebarCollapsed,
    handleTopBarPrimaryRun,
    hasDedicatedOverlay,
    isActiveRepoUnavailable,
    navigateToWorkspaceView,
    refreshSummaries,
    shortcuts,
    showOverview,
    stashes,
    paletteOpen,
    paletteState.mode,
    paletteState.open,
    triggerManualRefresh,
    t,
    toast,
  ])

  const localBranchNames = useMemo(
    () => branches.filter((branch) => !branch.isRemote).map((branch) => branch.name),
    [branches],
  )

  const activeReviewStash = useMemo(() => {
    if (!stashReview) return null
    return (
      stashes.find((entry) =>
        stashReview.hash
          ? entry.hash === stashReview.hash
          : entry.reference === stashReview.reference,
      ) ?? null
    )
  }, [stashReview, stashes])

  useEffect(() => {
    if (stashReview && !loadingStashes && !activeReviewStash) {
      setStashReview(null)
    }
  }, [activeReviewStash, loadingStashes, stashReview])

  const activeReviewStashRef = activeReviewStash?.reference
  const activeReviewStashKey = activeReviewStash?.hash || activeReviewStashRef || null
  const stashFilesKey =
    activeReviewStashRef && effectiveRepoPath
      ? `${effectiveRepoPath}\0${activeReviewStashKey}\0${activeReviewStashRef}`
      : null
  // 切换条目时，子组件的加载效果可能早于父组件清空旧列表。
  const stashFiles = stashFileResult?.key === stashFilesKey ? stashFileResult.files : []
  const loadingStashFiles = Boolean(stashFilesKey && stashFileResult?.key !== stashFilesKey)

  useEffect(() => {
    setStashFileResult(null)
    if (!effectiveRepoPath || !activeReviewStashRef || !stashFilesKey) return
    let active = true
    void repoStashFiles(effectiveRepoPath, activeReviewStashRef)
      .then((files) => {
        if (active) setStashFileResult({ key: stashFilesKey, files })
      })
      .catch((err) => {
        if (!active) return
        setStashFileResult({ key: stashFilesKey, files: [] })
        toast({
          title: t('workspace.toast.operationFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      })
    return () => {
      active = false
    }
  }, [stashFilesKey, activeReviewStashRef, effectiveRepoPath, t, toast])

  const lastPendingRemoveRepoRef = useRef<RepoRecord | null>(null)
  if (pendingRemoveRepo) {
    lastPendingRemoveRepoRef.current = pendingRemoveRepo
  }
  const displayRemoveRepo = pendingRemoveRepo ?? lastPendingRemoveRepoRef.current

  const lastPendingDeleteGroupRef = useRef<RepoGroupRecord | null>(null)
  if (pendingDeleteGroup) {
    lastPendingDeleteGroupRef.current = pendingDeleteGroup
  }
  const displayDeleteGroup = pendingDeleteGroup ?? lastPendingDeleteGroupRef.current
  const displayDeleteGroupRepoCount = displayDeleteGroup
    ? repos.filter((r) => r.groupId === displayDeleteGroup.id).length
    : 0

  const pageTitle =
    activeView === 'changes'
      ? t('shell.nav.changes')
      : activeView === 'history'
        ? t('shell.nav.history')
        : activeView === 'worktrees'
          ? t('shell.nav.worktrees')
          : t('shell.nav.insights')

  const branchLabel =
    status?.branch ?? effectiveMainSummary?.branch ?? activeRepo?.headLabel ?? null
  const effectiveAhead = status ? status.ahead : (effectiveMainSummary?.ahead ?? 0)
  const effectiveBehind = status ? status.behind : (effectiveMainSummary?.behind ?? 0)
  const effectiveIsDetached = status
    ? status.isDetached
    : (effectiveMainSummary?.isDetached ?? false)
  const effectiveUpstream = status ? status.upstream : (effectiveMainSummary?.upstream ?? null)
  const inProgressOp = resolveInProgressOp(status)
  const hasInProgressOp = Boolean(inProgressOp)
  const dirtyCount = status ? countChangedPaths(status) : (effectiveMainSummary?.changeCount ?? 0)
  const headHash = useMemo(
    () => resolveHeadCommitHash(commits, branchLabel, effectiveIsDetached),
    [commits, branchLabel, effectiveIsDetached],
  )
  const headHashRef = useRef<string | null>(null)
  headHashRef.current = headHash
  const headAncestors = useMemo(
    () => computeCommitAncestors(commits, headHash),
    [commits, headHash],
  )

  useEffect(() => {
    if ((activeView !== 'history' && !reflogOpen) || !selectedCommit) {
      setHistoryReview(null)
    }
  }, [activeView, reflogOpen, selectedCommit])

  useEffect(() => {
    const current = changesReviewRef.current
    if (!current) return
    const shouldKeep =
      current.origin === 'worktree'
        ? activeView === 'worktrees'
        : activeView === 'changes'
    if (!shouldKeep) {
      clearChangesReviewState()
    }
  }, [activeView, clearChangesReviewState])

  useEffect(() => {
    setHistoryReview(null)
    setReflogOpen(false)
    setCommitReviewOrigin('history')
    clearChangesReviewState()
    setStashReview(null)
  }, [clearChangesReviewState, effectiveRepoPath])

  const detachedReviewTargetPath =
    changesReview &&
    changesReview.repoPath !== effectiveRepoPath &&
    !showOverview &&
    !paletteOpen
      ? changesReview.repoPath
      : null

  useEffect(() => {
    if (!detachedReviewTargetPath) return
    let timer: number | null = null
    const handleFocus = () => {
      if (timer !== null) {
        window.clearTimeout(timer)
      }
      timer = window.setTimeout(() => {
        timer = null
        void refreshDetachedReviewStatus(detachedReviewTargetPath, true)
      }, 400)
    }
    window.addEventListener('focus', handleFocus)
    return () => {
      window.removeEventListener('focus', handleFocus)
      if (timer !== null) {
        window.clearTimeout(timer)
      }
    }
  }, [detachedReviewTargetPath, refreshDetachedReviewStatus])

  const prevChangesReviewGuardRef = useRef<{ open: boolean; repoPath: string | null }>({
    open: false,
    repoPath: effectiveRepoPath,
  })
  useEffect(() => {
    const prev = prevChangesReviewGuardRef.current
    const isOpen = changesReview !== null
    prevChangesReviewGuardRef.current = { open: isOpen, repoPath: effectiveRepoPath }
    if (
      prev.open &&
      !isOpen &&
      prev.repoPath === effectiveRepoPath &&
      effectiveRepoPath
    ) {
      void loadDiffFor(effectiveRepoPath, selectedFileRef.current)
    }
  }, [changesReview, effectiveRepoPath, loadDiffFor])

  const syncContext = useMemo<SyncContext | null>(() => {
    if (!activeRepo) return null
    return {
      repoName: activeRepo.name,
      worktreeLabel:
        activeWorktree && !activeWorktree.isMain
          ? formatWorktreeShortLabel(activeWorktree)
          : null,
      branch: branchLabel || 'HEAD',
      isDetached: effectiveIsDetached,
      upstream: effectiveUpstream,
      ahead: effectiveAhead,
      behind: effectiveBehind,
      dirtyCount,
      remoteNames: remotes.map((r) => r.name),
    }
  }, [
    activeRepo,
    activeWorktree,
    branchLabel,
    dirtyCount,
    effectiveAhead,
    effectiveBehind,
    effectiveIsDetached,
    effectiveUpstream,
    remotes,
  ])

  const showWorktreePopover = Boolean(
    activeWorktree && (worktrees.length > 1 || !activeWorktree.isMain),
  )

  const activeBranchMenu = useMemo(
    () =>
      gitContextMenu?.kind === 'branch'
        ? {
            isRemote: gitContextMenu.branch.isRemote,
            name: gitContextMenu.branch.name,
            triggerEl: gitContextMenu.triggerEl,
          }
        : null,
    [gitContextMenu],
  )

  const branchSlot = activeRepo ? (
    isActiveRepoUnavailable && activeRepoUnavailable ? (
      <div className="no-drag flex min-w-0 shrink items-center gap-1.5">
        <CapsuleBadge variant="danger" dot>
          {t(getRepoUnavailableLabelKey(activeRepoUnavailable.reason))}
        </CapsuleBadge>
      </div>
    ) : (
      <div className="no-drag flex min-w-0 shrink items-center gap-1.5">
        {showWorktreePopover && effectiveRepoPath && (
          <WorktreePopover
            worktrees={worktrees}
            activeWorktreePath={effectiveRepoPath}
            loading={loadingWorktrees}
            onOpenPopover={() => void loadWorktrees(effectiveRepoPath)}
            onSelectWorktree={(wtPath) => handleSwitchWorktree(wtPath)}
            onManageWorktrees={() => setActiveView('worktrees')}
          />
        )}

        {branchLabel && effectiveRepoPath && (
          <BranchPopover
            branchLabel={branchLabel}
            isDetached={effectiveIsDetached}
            activeWorktreePath={effectiveRepoPath}
            branches={branches}
            loading={loadingBranches}
            mutating={mutating}
            activeBranchMenu={activeBranchMenu}
            onOpenPopover={() => void loadBranches(effectiveRepoPath)}
            onRequestSwitchBranch={handleRequestSwitchBranch}
            onCreateBranch={(name) => handleCreateBranch(name)}
            onRequestCreateBranch={(req) => setCreateBranchRequest(req ?? {})}
            onRequestCheckoutRemote={(branch) =>
              setCreateBranchRequest({ trackingRemoteBranch: branch.name })
            }
            onOpenBranchMenu={openBranchContextMenu}
          />
        )}

        {inProgressOp && (
          <button
            type="button"
            onClick={() => setActiveView('changes')}
            className="focus-ring shrink-0 cursor-pointer rounded-[var(--radius-pill)]"
          >
            <CapsuleBadge variant="warning" dot>
              {inProgressOp.kind === 'rebase'
                ? (() => {
                    const step = formatRebaseStepBadge(inProgressOp.rebaseProgress)
                    return step
                      ? `${t('workspace.rebase.badge')} · ${step}`
                      : t('workspace.rebase.badge')
                  })()
                : inProgressOp.kind === 'cherry-pick'
                  ? t('workspace.cherryPick.badge')
                  : inProgressOp.kind === 'revert'
                    ? t('workspace.revert.badge')
                    : t('workspace.merge.mergingBadge')}
            </CapsuleBadge>
          </button>
        )}
      </div>
    )
  ) : undefined

  const topBarGroupClass =
    'inline-flex h-8 items-stretch overflow-hidden rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] divide-x divide-[var(--border-subtle)]'
  const topBarSegmentClass =
    'focus-ring focus-visible:ring-inset focus-visible:ring-offset-0 inline-flex h-full shrink-0 items-center justify-center gap-1.5 px-2 type-compact-medium text-[var(--text-secondary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer lg:px-2.5'

  const headerActions =
    activeRepo && syncContext && !isActiveRepoUnavailable ? (
      <>
        <div className={topBarGroupClass}>
          <Tooltip content={buildSyncTooltip('fetch', syncContext, t)} side="bottom" className="h-full">
            <button
              type="button"
              aria-label={t('topbar.fetch')}
              aria-busy={syncingAction === 'fetch' || undefined}
              disabled={syncingAction !== null && syncingAction !== 'fetch'}
              onClick={() => {
                if (syncingAction !== null) return
                setPendingSyncAction('fetch')
              }}
              className={cn(
                topBarSegmentClass,
                syncingAction === 'fetch' && 'text-[var(--text-primary)]',
              )}
            >
              {syncingAction === 'fetch' ? (
                <Loader2
                  aria-hidden="true"
                  className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none"
                  strokeWidth={1.65}
                />
              ) : (
                <Download aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={1.65} />
              )}
              <span className="hidden lg:inline">{t('topbar.fetch')}</span>
            </button>
          </Tooltip>

          <Tooltip content={buildSyncTooltip('pull', syncContext, t)} side="bottom" className="h-full">
            <button
              type="button"
              aria-label={t('topbar.pull')}
              aria-busy={syncingAction === 'pull' || undefined}
              disabled={syncingAction !== null && syncingAction !== 'pull'}
              onClick={() => {
                if (syncingAction !== null) return
                setPendingSyncAction('pull')
              }}
              className={cn(
                topBarSegmentClass,
                syncingAction === 'pull' && 'text-[var(--text-primary)]',
              )}
            >
              {syncingAction === 'pull' ? (
                <Loader2
                  aria-hidden="true"
                  className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none"
                  strokeWidth={1.65}
                />
              ) : (
                <ArrowDown aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={1.65} />
              )}
              <span className="hidden lg:inline">{t('topbar.pull')}</span>
              {effectiveBehind > 0 && (
                <span className="type-meta-mono font-semibold text-[var(--warning)]">
                  ↓{effectiveBehind}
                </span>
              )}
            </button>
          </Tooltip>

          <Tooltip content={buildSyncTooltip('push', syncContext, t)} side="bottom" className="h-full">
            <button
              type="button"
              aria-label={t('topbar.push')}
              aria-busy={syncingAction === 'push' || undefined}
              disabled={syncingAction !== null && syncingAction !== 'push'}
              onClick={() => {
                if (syncingAction !== null) return
                if (effectiveRepoPath) {
                  void loadBranches(effectiveRepoPath, true)
                  void loadTags(effectiveRepoPath, true)
                }
                setPendingSyncAction('push')
              }}
              className={cn(
                topBarSegmentClass,
                syncingAction === 'push' && 'text-[var(--text-primary)]',
              )}
            >
              {syncingAction === 'push' ? (
                <Loader2
                  aria-hidden="true"
                  className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none"
                  strokeWidth={1.65}
                />
              ) : (
                <ArrowUp aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={1.65} />
              )}
              <span className="hidden lg:inline">{t('topbar.push')}</span>
              {effectiveAhead > 0 && (
                <span className="type-meta-mono font-semibold text-[var(--info)]">
                  ↑{effectiveAhead}
                </span>
              )}
            </button>
          </Tooltip>

          <Tooltip
            content={
              hasInProgressOp
                ? t('topbar.mergeTooltipMerging')
                : effectiveIsDetached
                  ? t('topbar.mergeTooltipDetached')
                  : t('topbar.mergeTooltip', { branch: syncContext.branch || 'HEAD' })
            }
            side="bottom"
            className="h-full"
          >
            <button
              type="button"
              aria-label={t('topbar.merge')}
              disabled={
                mutating ||
                syncingAction !== null ||
                (effectiveIsDetached && !hasInProgressOp)
              }
              onClick={() => {
                if (hasInProgressOp) {
                  setHistoryReview(null)
                  setActiveView('changes')
                  return
                }
                if (effectiveRepoPath) {
                  void loadBranches(effectiveRepoPath, true)
                  void loadTags(effectiveRepoPath, true)
                }
                openMergeDialog(null)
              }}
              className={cn(
                topBarSegmentClass,
                hasInProgressOp &&
                  'bg-[var(--warning-soft)] text-[var(--warning)] hover:bg-[var(--warning-soft)] hover:text-[var(--warning)]',
              )}
            >
              <GitMerge aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={1.65} />
              <span className="hidden lg:inline">{t('topbar.merge')}</span>
            </button>
          </Tooltip>
        </div>

        {effectiveRepoPath && (
          <div ref={runTriggerRef} className={topBarGroupClass}>
            {activeWorktreeRunSession?.isActive ? (
              <Tooltip
                content={t('runner.topBar.stopTooltip', {
                  phase: t(`runner.phase.${activeWorktreeRunSession.phase}`),
                })}
                side="bottom"
                className="h-full"
              >
                <button
                  type="button"
                  aria-label={t('runner.topBar.stop')}
                  onClick={() => void handleStopRunSession(activeWorktreeRunSession.runId)}
                  className={cn(
                    topBarSegmentClass,
                    'text-[var(--danger)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)]',
                  )}
                >
                  <Square aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={1.75} />
                  <span className="hidden lg:inline">{t('runner.topBar.stop')}</span>
                </button>
              </Tooltip>
            ) : (
              <Tooltip
                content={appendShortcutHint(
                  t('runner.topBar.runTooltip'),
                  shortcuts.format('runActiveWorktree'),
                  locale,
                )}
                side="bottom"
                className="h-full"
              >
                <button
                  type="button"
                  aria-label={t('runner.topBar.run')}
                  onClick={handleTopBarPrimaryRun}
                  className={topBarSegmentClass}
                >
                  <Play aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={1.75} />
                  <span className="hidden lg:inline">{t('runner.topBar.run')}</span>
                </button>
              </Tooltip>
            )}

            <Tooltip content={t('runner.topBar.logsTooltip')} side="bottom" className="h-full">
              <button
                type="button"
                aria-label={t('runner.topBar.logsTooltip')}
                aria-pressed={runManager.drawerOpen}
                onClick={() => {
                  if (runManager.drawerOpen) {
                    runManager.setDrawerOpen(false)
                  } else {
                    void openRunLogsDrawer(activeWorktreeRunSession?.runId ?? null)
                  }
                }}
                className={cn(
                  topBarSegmentClass,
                  'relative px-2 lg:px-2',
                  runManager.drawerOpen && 'bg-[var(--surface-hover)] text-[var(--text-primary)]',
                )}
              >
                {activeWorktreeRunSession?.isActive ? (
                  <Loader2
                    aria-hidden="true"
                    className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none text-[var(--info)]"
                    strokeWidth={1.75}
                  />
                ) : (
                  <ScrollText aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={1.65} />
                )}
                {!activeWorktreeRunSession?.isActive &&
                  (runManager.orderedSessions.some((s) => s.isActive) ? (
                    <span
                      aria-hidden="true"
                      className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-[var(--radius-pill)] bg-[var(--info)]"
                    />
                  ) : activeWorktreeRunSession?.phase === 'failed' ? (
                    <span
                      aria-hidden="true"
                      className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-[var(--radius-pill)] bg-[var(--danger)]"
                    />
                  ) : null)}
              </button>
            </Tooltip>

            <Tooltip content={t('runner.topBar.configTooltip')} side="bottom" className="h-full">
              <button
                type="button"
                aria-label={t('runner.topBar.configTooltip')}
                aria-expanded={runConfigOpen}
                onClick={() => setRunConfigOpen((prev) => !prev)}
                className={cn(topBarSegmentClass, 'px-1.5 lg:px-1.5')}
              >
                <ChevronDown
                  aria-hidden="true"
                  className={cn(
                    'h-3.5 w-3.5 transition-transform duration-150',
                    runConfigOpen && 'rotate-180',
                  )}
                  strokeWidth={1.75}
                />
              </button>
            </Tooltip>
          </div>
        )}

        {effectiveRepoPath && (
          <div className={topBarGroupClass}>
            <Tooltip
              content={t('externalTools.openRepoInTerminal', {
                terminal: preferredTerminal.name,
              })}
              side="bottom"
              className="h-full"
            >
              <button
                type="button"
                aria-label={t('externalTools.openRepoInTerminal', {
                  terminal: preferredTerminal.name,
                })}
                onClick={() => void handleOpenInTerminal(effectiveRepoPath)}
                className={topBarSegmentClass}
              >
                <Terminal aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={1.65} />
                <span className="hidden lg:inline">{t('topbar.terminalShort')}</span>
              </button>
            </Tooltip>

            <Tooltip content={t('topbar.revealInFinder')} side="bottom" className="h-full">
              <button
                type="button"
                aria-label={t('topbar.revealInFinder')}
                onClick={() => void handleRevealPath(effectiveRepoPath)}
                className={topBarSegmentClass}
              >
                <FolderOpen aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={1.65} />
                <span className="hidden lg:inline">{t('topbar.finderShort')}</span>
              </button>
            </Tooltip>

            <Tooltip
              content={t('externalTools.openRepoInEditor', {
                editor: preferredEditor.name,
              })}
              side="bottom"
              className="h-full"
            >
              <button
                type="button"
                aria-label={t('externalTools.openRepoInEditor', {
                  editor: preferredEditor.name,
                })}
                onClick={() => void handleOpenInEditor(effectiveRepoPath)}
                className={topBarSegmentClass}
              >
                <Code2 aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={1.65} />
                <span className="hidden lg:inline">{t('topbar.editorShort')}</span>
              </button>
            </Tooltip>
          </div>
        )}
      </>
    ) : undefined

  const handleOpenReflog = useCallback(() => {
    if (!effectiveRepoPath) return
    navigateToWorkspaceView('history')
    setReflogOpen(true)
  }, [effectiveRepoPath, navigateToWorkspaceView])

  const handleInspectCommitFromReflog = useCallback(
    async (commit: CommitSummary, fileIndex: number) => {
      if (!effectiveRepoPath) return
      setCommitReviewOrigin('reflog')
      await selectCommitAndInspect(effectiveRepoPath, commit)
      setHistoryReview({ mode: 'single', fileIndex })
    },
    [effectiveRepoPath, selectCommitAndInspect],
  )

  const handleCommandPaletteSelectBranch = useCallback(
    (branch: BranchInfo) => {
      if (!effectiveRepoPath) return
      if (showOverview && activeRepoId) {
        openTabForRepo(activeRepoId)
      }
      if (branch.isRemote) {
        setCreateBranchRequest({ trackingRemoteBranch: branch.name })
      } else {
        void handleRequestSwitchBranch(branch)
      }
    },
    [activeRepoId, effectiveRepoPath, handleRequestSwitchBranch, openTabForRepo, showOverview],
  )

  const commandPaletteRebaseCandidate = useMemo(() => {
    if (!effectiveRepoPath || branches.length === 0) return null
    const upstreamName = status?.upstream?.trim()
    if (upstreamName) {
      const upstreamMatch = branches.find((b) => b.name === upstreamName && !b.isCurrent)
      if (upstreamMatch) return upstreamMatch
    }
    const preferredLocal =
      branches.find((b) => !b.isRemote && !b.isCurrent && b.name === 'main') ??
      branches.find((b) => !b.isRemote && !b.isCurrent && b.name === 'master') ??
      branches.find((b) => !b.isRemote && !b.isCurrent)
    return preferredLocal ?? branches.find((b) => b.isRemote) ?? null
  }, [branches, effectiveRepoPath, status?.upstream])

  const handleOpenGlobalGitConfig = useCallback(() => {
    setRepoConfigDialog((prev) => ({ ...prev, open: false }))
    setSettingsSection('git')
    setSettingsOpen(true)
  }, [])

  const handleOpenRepoGitConfigFor = useCallback(
    (target?: { path: string; name: string } | null) => {
      const targetPath = target?.path ?? effectiveRepoPath
      if (!targetPath) return
      const targetName = target?.name ?? activeRepo?.name ?? ''
      setSettingsOpen(false)
      setRepoConfigDialog({
        open: true,
        repoPath: targetPath,
        repoName: targetName,
      })
    },
    [activeRepo?.name, effectiveRepoPath],
  )

  const commandPaletteActions = useMemo<CommandPaletteAction[]>(() => {
    const repoReady = Boolean(effectiveRepoPath) && !isActiveRepoUnavailable

    const canUndoHead =
      repoReady &&
      !hasInProgressOp &&
      !status?.isDetached &&
      Boolean(status?.headCommit) &&
      !status?.headCommit?.isPushed

    return [
      {
        id: 'view-changes',
        title: t('commandPalette.action.viewChanges'),
        keywords: ['changes', 'workspace', 'diff', '变更'],
        shortcut: shortcuts.format('viewChanges') ?? undefined,
        disabled: !repoReady,
        onExecute: () => navigateToWorkspaceView('changes'),
      },
      {
        id: 'view-history',
        title: t('commandPalette.action.viewHistory'),
        keywords: ['history', 'commits', 'log', '历史'],
        shortcut: shortcuts.format('viewHistory') ?? undefined,
        disabled: !repoReady,
        onExecute: () => navigateToWorkspaceView('history'),
      },
      {
        id: 'view-worktrees',
        title: t('commandPalette.action.viewWorktrees'),
        keywords: ['worktree', 'worktrees', 'agent', '工作树'],
        shortcut: shortcuts.format('viewWorktrees') ?? undefined,
        disabled: !repoReady,
        onExecute: () => navigateToWorkspaceView('worktrees'),
      },
      {
        id: 'view-insights',
        title: t('commandPalette.action.viewInsights'),
        keywords: ['insights', 'stats', 'statistics', 'sloc', 'heatmap', '统计', '热力图', '代码量'],
        shortcut: shortcuts.format('viewInsights') ?? undefined,
        disabled: !repoReady,
        onExecute: () => navigateToWorkspaceView('insights'),
      },
      {
        id: 'open-overview',
        title: t('commandPalette.action.openOverview'),
        keywords: ['overview', 'repos', 'home', '总览'],
        shortcut: shortcuts.format('openOverview') ?? undefined,
        onExecute: handleShowOverview,
      },
      {
        id: 'toggle-sidebar',
        title: t('commandPalette.action.toggleSidebar'),
        keywords: ['sidebar', 'collapse', 'expand', 'rail', '侧边栏', '折叠'],
        shortcut: shortcuts.format('toggleSidebar') ?? undefined,
        disabled: showOverview || !activeRepo,
        onExecute: handleToggleSidebarCollapsed,
      },
      {
        id: 'open-reflog',
        title: t('commandPalette.action.openReflog'),
        keywords: ['reflog', 'recover', 'orphan', 'reset', '恢复中心'],
        disabled: !repoReady,
        onExecute: handleOpenReflog,
      },
      {
        id: 'open-repo-config',
        title: t('commandPalette.action.openRepoConfig'),
        keywords: ['git', 'config', 'identity', 'email', 'gpg', 'signing', '仓库', '配置'],
        disabled: !repoReady,
        onExecute: () => handleOpenRepoGitConfigFor(),
      },
      {
        id: 'open-global-git-config',
        title: t('commandPalette.action.openGlobalGitConfig'),
        keywords: ['git', 'global', 'config', 'identity', 'email', 'gpg', 'signing', '全局', '配置'],
        onExecute: handleOpenGlobalGitConfig,
      },
      {
        id: 'git-fetch',
        title: t('commandPalette.action.fetch'),
        keywords: ['fetch', 'remote', 'sync', '获取'],
        disabled: !repoReady || syncingAction !== null,
        onExecute: () => setPendingSyncAction('fetch'),
      },
      {
        id: 'git-pull',
        title: t('commandPalette.action.pull'),
        keywords: ['pull', 'remote', 'sync', '拉取'],
        disabled: !repoReady || syncingAction !== null,
        onExecute: () => setPendingSyncAction('pull'),
      },
      {
        id: 'git-push',
        title: t('commandPalette.action.push'),
        keywords: ['push', 'remote', 'sync', '推送'],
        disabled: !repoReady || syncingAction !== null,
        onExecute: () => {
          if (effectiveRepoPath) {
            void loadBranches(effectiveRepoPath, true)
            void loadTags(effectiveRepoPath, true)
          }
          setPendingSyncAction('push')
        },
      },
      {
        id: 'git-merge',
        title: t('commandPalette.action.merge'),
        keywords: ['merge', 'branch', '合并'],
        disabled: !repoReady || mutating || hasInProgressOp || Boolean(status?.isDetached),
        onExecute: () => openMergeDialog(null),
      },
      {
        id: 'git-rebase',
        title: t('commandPalette.action.rebase'),
        keywords: ['rebase', 'onto', '变基'],
        disabled:
          !repoReady ||
          mutating ||
          hasInProgressOp ||
          Boolean(status?.isDetached) ||
          !commandPaletteRebaseCandidate,
        onExecute: () => {
          if (!commandPaletteRebaseCandidate) return
          setRebaseTarget({
            kind: 'branch',
            ref: createBranchRefResolver(branches)(commandPaletteRebaseCandidate),
            displayName: commandPaletteRebaseCandidate.name,
            shortHash: commandPaletteRebaseCandidate.commitHash || undefined,
          })
        },
      },
      {
        id: 'git-stash',
        title: t('commandPalette.action.stash'),
        keywords: ['stash', 'save', '储藏'],
        shortcut: shortcuts.format('stashChanges') ?? undefined,
        disabled: !repoReady || activeRepoChangeCount === 0,
        onExecute: () => setCreateStashRequest({}),
      },
      {
        id: 'create-branch',
        title: t('commandPalette.action.createBranch'),
        keywords: ['branch', 'create', 'new', '分支'],
        disabled: !repoReady,
        onExecute: () => setCreateBranchRequest({}),
      },
      {
        id: 'create-tag',
        title: t('commandPalette.action.createTag'),
        keywords: ['tag', 'release', '标签'],
        disabled: !repoReady,
        onExecute: () => setCreateTagRequest({}),
      },
      {
        id: 'undo-last-commit',
        title: t('commandPalette.action.undoLastCommit'),
        keywords: ['undo', 'commit', 'soft', 'reset', '撤回'],
        disabled: !canUndoHead,
        onExecute: () => setPendingUndoOpen(true),
      },
      {
        id: 'copy-all-diff',
        title: t('commandPalette.action.copyAllDiff'),
        keywords: ['patch', 'diff', 'copy', '补丁', '复制'],
        disabled: !repoReady || activeRepoChangeCount === 0,
        onExecute: handleCopyAllDiff,
      },
      {
        id: 'export-patch',
        title: t('commandPalette.action.exportPatch'),
        keywords: ['patch', 'export', 'diff', '导出'],
        disabled: !repoReady || activeRepoChangeCount === 0,
        onExecute: handleExportWorkspacePatch,
      },
      {
        id: 'apply-patch',
        title: t('commandPalette.action.applyPatch'),
        keywords: ['patch', 'apply', 'import', '应用'],
        disabled: !repoReady || mutating,
        onExecute: () => setApplyPatchOpen(true),
      },
      {
        id: 'add-repo',
        title: t('commandPalette.action.addRepo'),
        keywords: ['open', 'add', 'repository', '打开', '添加'],
        shortcut: shortcuts.format('openRepo') ?? undefined,
        onExecute: () => void handleOpenRepo(undefined, { openTab: !showOverview }),
      },
      {
        id: 'clone-repo',
        title: t('commandPalette.action.cloneRepo'),
        keywords: ['clone', 'remote', 'repository', '克隆'],
        shortcut: shortcuts.format('cloneRepo') ?? undefined,
        onExecute: () => handleOpenCloneDialog(null),
      },
      {
        id: 'init-repo',
        title: t('commandPalette.action.initRepo'),
        keywords: ['init', 'create', 'repository', '初始化'],
        onExecute: () => handleOpenInitDialog(null),
      },
      {
        id: 'import-repos',
        title: t('commandPalette.action.importRepos'),
        keywords: ['import', 'sourcetree', 'scan', 'folder', 'batch', '导入', '批量', '扫描'],
        onExecute: () => setImportDialogOpen(true),
      },
      {
        id: 'run-worktree',
        title: t('commandPalette.action.runWorktree'),
        keywords: ['run', 'build', 'xcode', 'android', 'harmony', 'dev', '运行', '构建', '真机'],
        shortcut: shortcuts.format('runActiveWorktree') ?? undefined,
        disabled: !repoReady,
        onExecute: handleTopBarPrimaryRun,
      },
      {
        id: 'open-run-logs',
        title: t('commandPalette.action.openRunLogs'),
        keywords: ['log', 'console', 'runner', '日志', '构建日志'],
        onExecute: () => {
          void openRunLogsDrawer(activeWorktreeRunSession?.runId ?? null)
        },
      },
      {
        id: 'open-native-ide',
        title: t('commandPalette.action.openNativeIde'),
        keywords: ['xcode', 'android studio', 'deveco', 'ide', '原生'],
        disabled: !repoReady || !activeRunInspection?.nativeIde?.available,
        onExecute: () => {
          if (effectiveRepoPath) {
            void handleOpenNativeIde(effectiveRepoPath)
          }
        },
      },
      {
        id: 'open-terminal',
        title: t('commandPalette.action.openTerminal'),
        keywords: ['terminal', 'shell', 'iterm', '终端'],
        disabled: !repoReady,
        onExecute: () => effectiveRepoPath && void handleOpenInTerminal(effectiveRepoPath),
      },
      {
        id: 'open-editor',
        title: t('commandPalette.action.openEditor'),
        keywords: ['editor', 'vscode', 'cursor', 'zed', 'winc', '编辑器'],
        disabled: !repoReady,
        onExecute: () => effectiveRepoPath && void handleOpenInEditor(effectiveRepoPath),
      },
      {
        id: 'reveal-finder',
        title: t('commandPalette.action.revealFinder'),
        keywords: ['finder', 'reveal', 'folder', '访达'],
        disabled: !repoReady,
        onExecute: () => effectiveRepoPath && void handleRevealPath(effectiveRepoPath),
      },
      {
        id: 'theme-system',
        title: t('commandPalette.action.themeSystem'),
        keywords: ['theme', 'system', 'auto', '主题', '跟随系统'],
        onExecute: () => setThemeMode('system'),
      },
      {
        id: 'theme-light',
        title: t('commandPalette.action.themeLight'),
        keywords: ['theme', 'light', '主题', '浅色'],
        onExecute: () => setThemeMode('light'),
      },
      {
        id: 'theme-dark',
        title: t('commandPalette.action.themeDark'),
        keywords: ['theme', 'dark', '主题', '深色'],
        onExecute: () => setThemeMode('dark'),
      },
      {
        id: 'refresh-repo',
        title: t('commandPalette.action.refresh'),
        keywords: ['refresh', 'reload', '刷新'],
        shortcut: shortcuts.format('refresh') ?? undefined,
        onExecute: triggerManualRefresh,
      },
      {
        id: 'open-settings',
        title: t('commandPalette.action.openSettings'),
        keywords: ['settings', 'preferences', '设置'],
        shortcut: shortcuts.format('openSettings') ?? undefined,
        onExecute: () => setSettingsOpen(true),
      },
      ...(groups.length > 0
        ? [
            ...(tabs.activeGroupId !== null
              ? [
                  {
                    id: 'tab-group-all',
                    title: t('commandPalette.action.showAllTabGroups'),
                    keywords: ['group', 'tab', 'all', '分组', '全部', '标签'],
                    onExecute: () => handleSelectGroupScope(null),
                  },
                ]
              : []),
            ...sortRepoGroups(groups).map((group) => ({
              id: `tab-group:${group.id}`,
              title: t('commandPalette.action.switchTabGroup', { name: group.name }),
              keywords: ['group', 'tab', '分组', '标签', group.name],
              onExecute: () => handleSelectGroupScope(group.id),
            })),
          ]
        : []),
    ]
  }, [
    activeRepo,
    activeRepoChangeCount,
    activeRunInspection?.nativeIde?.available,
    activeWorktreeRunSession,
    allRepoPaths,
    branches,
    commandPaletteRebaseCandidate,
    effectiveRepoPath,
    groups,
    handleCopyAllDiff,
    handleExportWorkspacePatch,
    handleOpenCloneDialog,
    handleOpenGlobalGitConfig,
    handleOpenInEditor,
    handleOpenInTerminal,
    handleOpenInitDialog,
    handleOpenNativeIde,
    handleOpenReflog,
    handleOpenRepo,
    handleOpenRepoGitConfigFor,
    handleRevealPath,
    handleRetryMissingRepo,
    handleSelectGroupScope,
    handleShowOverview,
    handleToggleSidebarCollapsed,
    handleTopBarPrimaryRun,
    hasInProgressOp,
    isActiveRepoUnavailable,
    mutating,
    navigateToWorkspaceView,
    openMergeDialog,
    openRunLogsDrawer,
    setThemeMode,
    shortcuts,
    showOverview,
    status?.headCommit,
    status?.isDetached,
    syncingAction,
    tabs.activeGroupId,
    triggerManualRefresh,
    t,
  ])

  return (
    <>
      <AppShell
        tabStrip={{
          repos,
          groups,
          openRepoIds: visibleOpenIds,
          allOpenRepoIds: tabs.openIds,
          activeRepoTabId: tabs.activeId,
          activeGroupId: tabs.activeGroupId,
          summaries: liveSummaries,
          settingsOpen,
          showPlatformIcons,
          onSelectOverview: handleShowOverview,
          onSelectRepo: handleOpenRepoTab,
          onCloseRepo: (id) =>
            setTabs((prev) => closeRepoTab(prev, id, visibleOpenIdsRef.current)),
          onCloseOtherRepos: (id) =>
            setTabs((prev) => closeOtherRepoTabs(prev, id, visibleOpenIdsRef.current)),
          onMoveRepo: (id, index) =>
            setTabs((prev) => moveRepoTabWithinScope(prev, id, index, visibleOpenIdsRef.current)),
          onNewTab: handleNewTab,
          onOpenSettings: () => setSettingsOpen(true),
          onSelectGroupScope: handleSelectGroupScope,
          onOpenGroupRemaining: handleOpenGroupTabsById,
          onCloseGroupTabs: handleCloseGroupTabs,
          onMoveRepoToGroup: handleMoveRepoToGroupFromTab,
          onCreateGroupAndMoveRepo: handleCreateGroupAndMoveRepoFromTab,
          updateBadge:
            appUpdater.showPill && appUpdater.checkResult
              ? {
                  version: appUpdater.checkResult.latestVersion,
                  onClick: () => appUpdater.setDialogOpen(true),
                }
              : null,
          onConfigurePlatform: (repo) => setPlatformDialogRepoId(repo.id),
          onOpenRepoGitConfig: (repo) => handleOpenRepoGitConfigFor(repo),
          onRelocateRepo: (repo) => void handleRelocateRepo(repo, { source: 'menu' }),
          onRemoveRepo: setPendingRemoveRepo,
          onRevealRepoPath: (path) => void handleRevealPath(path),
          onCopyRepoPath: (path) => void handleCopyPath(path),
        }}
        showOverview={showOverview}
        overview={
          <OverviewView
            groups={groups}
            repos={repos}
            summaries={liveSummaries}
            openRepoIds={tabs.openIds}
            showPlatformIcons={showPlatformIcons}
            focusSearchToken={focusSearchToken}
            fetchingAll={fetchingAll}
            hydrated={tabsHydrated}
            dropHoverGroupId={dropHoverGroupId}
            viewMode={overviewViewMode}
            onViewModeChange={handleOverviewViewModeChange}
            subview={overviewSubview}
            onSubviewChange={setOverviewSubview}
            globalInsights={{
              data: overviewInsightsState.data,
              loading: overviewInsightsState.loading,
              error: overviewInsightsState.error,
              timeRange: overviewTimeRange,
              onTimeRangeChange: handleOverviewTimeRangeChange,
              authorFilter: overviewAuthorFilter,
              onAuthorFilterChange: handleOverviewAuthorFilterChange,
              onRefresh: () => void loadOverviewInsights(true),
              onOpenRepoInsights: handleOpenRepoInsights,
            }}
            onOpenRepo={handleSelectRepoEntry}
            onAddRepo={(groupId) => void handleOpenRepo(groupId, { openTab: false })}
            onCloneRepo={handleOpenCloneDialog}
            onInitRepo={handleOpenInitDialog}
            onImportRepos={() => setImportDialogOpen(true)}
            onConfigureRemotes={(repo) => void handleConfigureOverviewRemotes(repo)}
            onOpenRepoGitConfig={(repo) => handleOpenRepoGitConfigFor(repo)}
            onOpenRepoCache={(repo) => setCacheDialogRepo(repo)}
            onCacheCleaned={handleCacheCleaned}
            onRelocateRepo={(repo) => void handleRelocateRepo(repo, { source: 'menu' })}
            onRecheckRepo={(repo) => void handleRetryMissingRepo(repo, { source: 'menu' })}
            onRemoveRepo={setPendingRemoveRepo}
            onTogglePinRepo={(repo) => void handleTogglePinRepo(repo)}
            onCopyRepoPath={(path) => void handleCopyPath(path)}
            onRevealRepoPath={(path) => void handleRevealPath(path)}
            onOpenRepoInEditor={(path) => void handleOpenInEditor(path)}
            onOpenRepoInTerminal={(path) => void handleOpenInTerminal(path)}
            onConfigurePlatform={(repo) => setPlatformDialogRepoId(repo.id)}
            onCreateGroup={handleCreateGroup}
            onRenameGroup={handleRenameGroup}
            onToggleGroupCollapse={(id, collapsed) => void handleToggleGroupCollapse(id, collapsed)}
            onRequestDeleteGroup={(group) => void handleRequestDeleteGroup(group)}
            onReorderCommit={(commit) => void handleReorderCommit(commit)}
            onFetchAll={() => void handleFetchAll()}
            onOpenGroupTabs={(group) => handleOpenGroupTabsById(group.id)}
            onOpenBatchPush={setBatchPushScope}
          />
        }
        sidebar={{
          hasActiveRepo: activeRepo !== null && !isActiveRepoUnavailable,
          activeView,
          changeCount: isActiveRepoUnavailable ? 0 : activeRepoChangeCount,
          worktreeCount: activeRepo && !isActiveRepoUnavailable ? worktrees.length : 0,
          branches: activeRepo && !isActiveRepoUnavailable ? branches : [],
          stashes: activeRepo && !isActiveRepoUnavailable ? stashes : [],
          hasLocalChanges: !isActiveRepoUnavailable && activeRepoChangeCount > 0,
          activeStashKey: activeReviewStashKey,
          tags: activeRepo && !isActiveRepoUnavailable ? tags : [],
          remotes: activeRepo && !isActiveRepoUnavailable ? remotes : [],
          isDetached: effectiveIsDetached,
          activeWorktreePath: effectiveRepoPath,
          focusedBranchKey: activeView === 'history' ? focusedBranchKey : null,
          collapsed: sidebarCollapsed,
          onToggleCollapse: handleToggleSidebarCollapsed,
          repoName: activeRepo?.name ?? null,
          branchLabel: isActiveRepoUnavailable ? null : branchLabel,
          loadingBranches,
          mutating,
          onOpenBranchPopover: () => effectiveRepoPath && void loadBranches(effectiveRepoPath),
          onCreateBranchQuick: (name) => handleCreateBranch(name),
          onSelectView: (view) => {
            setCompareSession(null)
            setActiveView(view)
          },
          onFocusBranch: handleFocusBranch,
          onRequestSwitchBranch: handleRequestSwitchBranch,
          onRequestCreateBranch: () => setCreateBranchRequest({}),
          onRequestCheckoutRemote: (branch) =>
            setCreateBranchRequest({ trackingRemoteBranch: branch.name }),
          onOpenBranchMenu: openBranchContextMenu,
          activeBranchMenu,
          onInspectStash: handleInspectStash,
          onRequestCreateStash: () => setCreateStashRequest({}),
          onOpenStashMenu: openStashContextMenu,
          onFocusTag: (tag) => void handleFocusTag(tag),
          onRequestCreateTag: () => setCreateTagRequest({}),
          onOpenTagMenu: openTagContextMenu,
          onOpenRemoteConfig: handleOpenActiveRemoteConfig,
          onOpenRemoteMenu: openRemoteContextMenu,
          repoGitConfig: activeRepo ? activeRepoGitConfig : null,
          onOpenRepoGitConfig: () => handleOpenRepoGitConfigFor(),
        }}
        pageTitle={isActiveRepoUnavailable && activeRepo ? activeRepo.name : pageTitle}
        branchLabel={isActiveRepoUnavailable ? null : branchLabel}
        branchSlot={branchSlot}
        headerActions={headerActions}
        dedicatedView={
          (activeView === 'history' || reflogOpen) &&
          historyReview &&
          selectedCommit &&
          effectiveRepoPath ? (
            <CommitDedicatedReviewView
              repoPath={effectiveRepoPath}
              commit={selectedCommit}
              commits={commitReviewOrigin === 'reflog' ? [selectedCommit] : commits}
              commitFiles={commitFiles}
              loadingCommitFiles={loadingCommitFiles}
              diffMode={diffMode}
              ignoreWhitespace={diffIgnoreWhitespace}
              wordWrap={diffWordWrap}
              mode={historyReview.mode}
              fileIndex={historyReview.fileIndex}
              isVisible={!showOverview && !paletteOpen}
              onModeChange={(mode) =>
                setHistoryReview((prev) => (prev ? { ...prev, mode } : { mode, fileIndex: 0 }))
              }
              onFileIndexChange={(fileIndex) =>
                setHistoryReview((prev) =>
                  prev ? { ...prev, fileIndex } : { mode: 'single', fileIndex },
                )
              }
              onDiffModeChange={setDiffMode}
              onIgnoreWhitespaceChange={handleDiffIgnoreWhitespaceChange}
              onWordWrapChange={handleDiffWordWrapChange}
              onSelectCommit={handleSelectCommit}
              onClose={() => {
                setHistoryReview(null)
                setCommitReviewOrigin('history')
              }}
              onCopyPath={(path) => void handleCopyPath(path)}
              onRevealPath={(path) => void handleRevealPath(path)}
              onCopyEmail={(email) => void handleCopyEmail(email)}
              currentBranchLabel={branchLabel ?? 'HEAD'}
              isDetached={effectiveIsDetached}
              isAlreadyAncestor={headAncestors.has(selectedCommit.hash)}
              mutating={mutating}
              onRequestMergeCommit={(target) => openMergeDialog(target)}
            />
          ) : compareSession && effectiveRepoPath ? (
            <CompareDedicatedReviewView
              repoPath={effectiveRepoPath}
              baseRef={compareSession.baseRef}
              headRef={compareSession.headRef}
              mode={compareSession.mode}
              displayMode={compareSession.displayMode}
              branches={branches}
              currentBranchLabel={branchLabel ?? 'HEAD'}
              isDetached={effectiveIsDetached}
              hasInProgressOp={hasInProgressOp}
              mutating={mutating}
              diffMode={diffMode}
              ignoreWhitespace={diffIgnoreWhitespace}
              wordWrap={diffWordWrap}
              viewMode={changesViewMode}
              isVisible={!showOverview && !paletteOpen}
              refreshToken={compareRefreshToken}
              onRefsChange={(nextBase, nextHead, nextMode) =>
                setCompareSession((prev) =>
                  prev
                    ? { ...prev, baseRef: nextBase, headRef: nextHead, mode: nextMode }
                    : {
                        baseRef: nextBase,
                        headRef: nextHead,
                        mode: nextMode,
                        displayMode: 'single',
                      },
                )
              }
              onDisplayModeChange={(displayMode) =>
                setCompareSession((prev) => (prev ? { ...prev, displayMode } : null))
              }
              onDiffModeChange={setDiffMode}
              onIgnoreWhitespaceChange={handleDiffIgnoreWhitespaceChange}
              onWordWrapChange={handleDiffWordWrapChange}
              onViewModeChange={handleChangesViewModeChange}
              onClose={() => setCompareSession(null)}
              onInspectCommit={(hash) => void handleInspectCommitFromCompare(hash)}
              onRequestMerge={(target) => openMergeDialog(target)}
              onRequestRebase={setRebaseTarget}
              onOpenInEditor={(targetPath) => void handleOpenInEditor(targetPath)}
              onCopyPath={(path) => void handleCopyPath(path)}
              onRevealPath={(path) => void handleRevealPath(path)}
            />
          ) : reflogOpen && effectiveRepoPath ? (
            <ReflogDedicatedView
              repoPath={effectiveRepoPath}
              branches={branches}
              currentBranch={branchLabel ?? 'HEAD'}
              isDetached={effectiveIsDetached}
              isVisible={!showOverview && !paletteOpen && !historyReview}
              mutating={mutating}
              refreshToken={reflogRefreshToken}
              onClose={() => {
                setReflogOpen(false)
                setCommitReviewOrigin('history')
              }}
              onCreateBranchFromReflog={setCreateBranchRequest}
              onResetBranchToCommit={setResetDialogCommit}
              onInspectCommitDiff={(commit, fileIndex) =>
                void handleInspectCommitFromReflog(commit, fileIndex)
              }
              onCopyHash={(hash) => void handleCopyHash(hash)}
            />
          ) : fileHistoryView && effectiveRepoPath ? (
            <FileHistoryDedicatedView
              repoPath={effectiveRepoPath}
              filePath={fileHistoryView.filePath}
              initialMode={fileHistoryView.initialMode}
              initialRev={fileHistoryView.initialRev}
              diffMode={diffMode}
              isVisible={!showOverview && !paletteOpen}
              mutating={mutating}
              refreshToken={fileHistoryRefreshToken}
              onDiffModeChange={setDiffMode}
              onClose={() => setFileHistoryView(null)}
              onInspectCommit={(hash) => void handleInspectCommitFromFileHistory(hash)}
              onFileRestored={() => {
                if (effectiveRepoPath) {
                  void refreshRepoStatus(effectiveRepoPath)
                }
              }}
              onCopyHash={(hash) => void handleCopyHash(hash)}
              onCopyPath={(path) => void handleCopyPath(path)}
              onRevealPath={(path) => void handleRevealPath(path)}
            />
          ) : activeReviewStash && effectiveRepoPath ? (
            <StashDedicatedReviewView
              repoPath={effectiveRepoPath}
              entry={activeReviewStash}
              stashes={stashes}
              stashFiles={stashFiles}
              loadingStashFiles={loadingStashFiles}
              diffMode={diffMode}
              ignoreWhitespace={diffIgnoreWhitespace}
              wordWrap={diffWordWrap}
              fileIndex={stashReview?.fileIndex ?? 0}
              isVisible={!showOverview && !paletteOpen}
              mutating={mutating}
              onFileIndexChange={(fileIndex) =>
                setStashReview((prev) =>
                  prev
                    ? { ...prev, fileIndex }
                    : {
                        hash: activeReviewStash.hash,
                        reference: activeReviewStash.reference,
                        fileIndex,
                      },
                )
              }
              onDiffModeChange={setDiffMode}
              onIgnoreWhitespaceChange={handleDiffIgnoreWhitespaceChange}
              onWordWrapChange={handleDiffWordWrapChange}
              onSelectStash={(nextEntry) =>
                setStashReview({
                  hash: nextEntry.hash,
                  reference: nextEntry.reference,
                  fileIndex: 0,
                })
              }
              onClose={() => setStashReview(null)}
              onApply={(reference, restoreIndex) => handleStashApply(reference, restoreIndex)}
              onPop={(reference, restoreIndex) => handleStashPop(reference, restoreIndex)}
              onRequestCreateBranch={setBranchFromStashTarget}
              onRequestDrop={setPendingDropStash}
              onRequestRestoreFile={(entry, file) => setPendingRestoreStashFile({ entry, file })}
              onCopyPath={(path) => void handleCopyPath(path)}
              onRevealPath={(path) => void handleRevealPath(path)}
            />
          ) : changesReview &&
            effectiveRepoPath &&
            ((changesReview.origin === 'changes' && activeView === 'changes') ||
              (changesReview.origin === 'worktree' && activeView === 'worktrees')) ? (
            (() => {
              const reviewRepoPath = changesReview.repoPath
              const isReviewingActiveWorktree = reviewRepoPath === effectiveRepoPath
              const reviewStatus = isReviewingActiveWorktree ? status : detachedReviewStatus
              const reviewLoadingStatus = isReviewingActiveWorktree
                ? loadingStatus
                : loadingDetachedReviewStatus
              const reviewBranchLabel = resolveWorktreeReviewBranchLabel(
                reviewStatus?.branch,
                changesReview.fallbackBranchLabel,
              )

              return (
                <ChangesDedicatedReviewView
                  repoPath={reviewRepoPath}
                  branchLabel={reviewBranchLabel}
                  worktreeLabel={changesReview.worktreeLabel}
                  backLabel={
                    changesReview.origin === 'worktree'
                      ? t('changesReview.backToWorktrees')
                      : undefined
                  }
                  status={reviewStatus}
                  loadingStatus={reviewLoadingStatus}
                  mutating={mutating}
                  diffMode={diffMode}
                  ignoreWhitespace={diffIgnoreWhitespace}
                  wordWrap={diffWordWrap}
                  mode={changesReview.mode}
                  scope={changesReview.scope}
                  activeFileKey={changesReview.fileKey}
                  seedDiff={changesReview.seedDiff}
                  viewMode={changesViewMode}
                  onViewModeChange={handleChangesViewModeChange}
                  onIgnoreWhitespaceChange={handleDiffIgnoreWhitespaceChange}
                  onWordWrapChange={handleDiffWordWrapChange}
                  isVisible={!showOverview && !paletteOpen}
                  onModeChange={(mode) =>
                    setChangesReview((prev) =>
                      prev ? { ...prev, mode } : { ...changesReview, mode },
                    )
                  }
                  onScopeChange={(scope) =>
                    setChangesReview((prev) =>
                      prev ? { ...prev, scope } : { ...changesReview, scope },
                    )
                  }
                  onActiveFileKeyChange={(fileKey, file) => {
                    setChangesReview((prev) =>
                      prev && prev.fileKey !== fileKey ? { ...prev, fileKey } : prev,
                    )
                    if (isReviewingActiveWorktree && file && effectiveRepoPath) {
                      updateWorkspaceSnapshot(effectiveRepoPath, { selectedFile: file })
                    }
                  }}
                  onDiffModeChange={setDiffMode}
                  onRefreshStatus={() =>
                    isReviewingActiveWorktree
                      ? void refreshRepoStatus(reviewRepoPath)
                      : void refreshDetachedReviewStatus(reviewRepoPath)
                  }
                  onClose={handleCloseChangesReview}
                  onStagePaths={(paths) => void handleStagePaths(paths, reviewRepoPath)}
                  onUnstagePaths={(paths) => void handleUnstagePaths(paths, reviewRepoPath)}
                  onRequestDiscardFile={(file) =>
                    setPendingDiscard({ type: 'file', file, repoPath: reviewRepoPath })
                  }
                  onStageHunk={(diff, hunk) =>
                    void handleStageHunk(diff, hunk, reviewRepoPath)
                  }
                  onUnstageHunk={(diff, hunk) =>
                    void handleUnstageHunk(diff, hunk, reviewRepoPath)
                  }
                  onRequestDiscardHunk={(diff, hunk) =>
                    setPendingDiscard({ type: 'hunk', diff, hunk, repoPath: reviewRepoPath })
                  }
                  onStageLines={(patch) => void handleApplyLinePatch(patch, reviewRepoPath)}
                  onUnstageLines={(patch) => void handleApplyLinePatch(patch, reviewRepoPath)}
                  onRequestDiscardLines={(patch) =>
                    setPendingDiscard({ type: 'lines', patch, repoPath: reviewRepoPath })
                  }
                  onResolveConflict={(path, resolution) =>
                    void handleResolveConflict(path, resolution, reviewRepoPath)
                  }
                  onSaveResolvedConflict={(path, content) =>
                    handleSaveResolvedConflict(path, content, reviewRepoPath)
                  }
                  onOpenInEditor={(targetPath, line, toolId) =>
                    void handleOpenInEditor(targetPath, line, toolId)
                  }
                  onOpenInTerminal={(dirPath) => void handleOpenInTerminal(dirPath)}
                  onCopyPath={(path) => void handleCopyPath(path)}
                  onRevealPath={(path) => void handleRevealPath(path)}
                />
              )
            })()
          ) : undefined
        }
      >
        <WorkspaceView
          activeRepo={activeRepo}
          effectiveRepoPath={effectiveRepoPath}
          mainRepoPath={mainWorktreePath}
          activeRepoUnavailable={
            isActiveRepoUnavailable && activeRepoUnavailable
              ? {
                  reason: activeRepoUnavailable.reason,
                  errorMessage: activeRepoUnavailable.errorMessage,
                }
              : null
          }
          relocatingRepo={relocatingRepo}
          retryingRepo={retryingRepo}
          removingRepo={removingRepo}
          onRelocateActiveRepo={
            activeRepo
              ? () => void handleRelocateRepo(activeRepo, { source: 'workspace' })
              : undefined
          }
          onRetryActiveRepo={
            activeRepo
              ? () => void handleRetryMissingRepo(activeRepo, { source: 'workspace' })
              : undefined
          }
          onRemoveActiveRepo={
            activeRepo ? () => void removeRepoBookmark(activeRepo) : undefined
          }
          activeView={activeView}
          gitEnv={gitEnv}
          checkingGit={checkingGit}
          status={status}
          loadingStatus={loadingStatus}
          summaryChangeCount={effectiveMainSummary?.changeCount ?? null}
          mutating={mutating}
          committing={committing}
          selectedFile={selectedFile}
          activeDiff={activeDiff}
          loadingDiff={loadingDiff}
          diffMode={diffMode}
          diffIgnoreWhitespace={diffIgnoreWhitespace}
          diffWordWrap={diffWordWrap}
          pendingDiscard={pendingDiscard}
          stashes={stashes}
          pendingDropStash={pendingDropStash}
          worktrees={worktrees}
          loadingWorktrees={loadingWorktrees}
          pendingRemoveWorktree={pendingRemoveWorktree}
          pendingMergeWorktree={pendingMergeWorktree}
          pendingLockWorktree={pendingLockWorktree}
          branches={branches}
          tags={tags}
          remotes={remotes}
          commits={commits}
          historyHasMore={historyHasMore}
          loadingHistory={loadingHistory}
          loadingMoreHistory={loadingMoreHistory}
          historyCurrentOnly={historyCurrentOnly}
          selectedCommit={selectedCommit}
          historyScrollRequest={historyScrollRequest}
          onHistoryScrollRequestHandled={handleHistoryScrollRequestHandled}
          commitFiles={commitFiles}
          loadingCommitFiles={loadingCommitFiles}
          changesShortcutsEnabled={
            !showOverview &&
            !paletteOpen &&
            !hasDedicatedOverlay &&
            activeView === 'changes'
          }
          historyShortcutsEnabled={
            !showOverview &&
            !paletteOpen &&
            !hasDedicatedOverlay &&
            activeView === 'history'
          }
          historyVisible={
            !showOverview &&
            !hasDedicatedOverlay &&
            activeView === 'history'
          }
          onOpenRepo={() => void handleOpenRepo()}
          onCloneRepo={() => handleOpenCloneDialog(null)}
          onOpenHistory={() => setActiveView('history')}
          onRefreshStatus={() => effectiveRepoPath && void refreshRepoStatus(effectiveRepoPath)}
          onSelectFile={handleSelectFile}
          onDiffModeChange={setDiffMode}
          onDiffIgnoreWhitespaceChange={handleDiffIgnoreWhitespaceChange}
          onDiffWordWrapChange={handleDiffWordWrapChange}
          onOpenChangesReview={handleOpenChangesReview}
          onOpenHistoryReview={(mode, fileIndex) => {
            setStashReview(null)
            setCommitReviewOrigin('history')
            setHistoryReview({ mode, fileIndex })
          }}
          onStagePaths={(paths) => void handleStagePaths(paths)}
          onUnstagePaths={(paths) => void handleUnstagePaths(paths)}
          onRequestDiscardFile={(file) => setPendingDiscard({ type: 'file', file })}
          onRequestDiscardFiles={(files, label, scope) =>
            setPendingDiscard({ type: 'files', files, label, scope })
          }
          onRequestStashPaths={(paths) => setCreateStashRequest({ paths })}
          changesViewMode={changesViewMode}
          onChangesViewModeChange={handleChangesViewModeChange}
          initialCommitDraft={getCommitDraftText(commitDrafts, effectiveRepoPath)}
          onCommitDraftChange={handleCommitDraftChange}
          onStageHunk={(diff, hunk) => void handleStageHunk(diff, hunk)}
          onUnstageHunk={(diff, hunk) => void handleUnstageHunk(diff, hunk)}
          onRequestDiscardHunk={(diff, hunk) => setPendingDiscard({ type: 'hunk', diff, hunk })}
          onStageLines={(patch) => void handleApplyLinePatch(patch)}
          onUnstageLines={(patch) => void handleApplyLinePatch(patch)}
          onRequestDiscardLines={(patch) => setPendingDiscard({ type: 'lines', patch })}
          onResolveConflict={(path, resolution) => void handleResolveConflict(path, resolution)}
          onSaveResolvedConflict={handleSaveResolvedConflict}
          onOpenInEditor={(targetPath, line, toolId) =>
            void handleOpenInEditor(targetPath, line, toolId)
          }
          onOpenInTerminal={(dirPath) => void handleOpenInTerminal(dirPath)}
          onConfirmDiscard={handleConfirmDiscard}
          onCancelDiscard={() => setPendingDiscard(null)}
          onCommit={handleCommit}
          onAmendCommit={handleCommitAmend}
          onRequestUndoLastCommit={() => setPendingUndoOpen(true)}
          onRequestRevertHead={() => void handleRequestRevertHead()}
          onOpenRepoConfig={() => handleOpenRepoGitConfigFor()}
          onCopyAllDiff={handleCopyAllDiff}
          onExportWorkspacePatch={handleExportWorkspacePatch}
          onOpenApplyPatch={() => setApplyPatchOpen(true)}
          onCopyFileDiff={handleCopyFileDiff}
          commitDraftSeed={commitDraftSeed}
          onRequestCreateStash={(defaultMode) =>
            setCreateStashRequest(defaultMode ? { defaultMode } : {})
          }
          onInspectLatestStash={handleInspectLatestStash}
          onOpenChangeFileMenu={openChangeFileContextMenu}
          onOpenChangeDirMenu={openChangeDirContextMenu}
          onConfirmDropStash={handleConfirmDropStash}
          onCancelDropStash={() => setPendingDropStash(null)}
          onRequestAbortOperation={(kind) => setPendingAbortOp(kind)}
          onContinueRebase={() => void handleContinueRebase()}
          onRequestSkipRebase={() => setPendingSkipRebase(true)}
          onRefreshWorktrees={() => effectiveRepoPath && void loadWorktrees(effectiveRepoPath)}
          onSelectWorktree={(wtPath) => handleSwitchWorktree(wtPath, true)}
          onCreateWorktree={handleCreateWorktree}
          onRequestRemoveWorktree={setPendingRemoveWorktree}
          onConfirmRemoveWorktree={handleConfirmRemoveWorktree}
          onCancelRemoveWorktree={() => setPendingRemoveWorktree(null)}
          onRequestMergeWorktree={setPendingMergeWorktree}
          onConfirmMergeWorktree={handleConfirmMergeWorktree}
          onCancelMergeWorktree={() => setPendingMergeWorktree(null)}
          onRequestLockWorktree={setPendingLockWorktree}
          onConfirmLockWorktree={handleConfirmLockWorktree}
          onCancelLockWorktree={() => setPendingLockWorktree(null)}
          onUnlockWorktree={(wt) => void handleUnlockWorktree(wt)}
          onPruneWorktrees={handlePruneWorktrees}
          onHistoryScopeChange={handleHistoryScopeChange}
          onRefreshHistory={() => {
            if (!effectiveRepoPath) return
            void refreshHistory(effectiveRepoPath)
            void loadTags(effectiveRepoPath, true)
          }}
          onLoadMoreHistory={() => void loadMoreHistory()}
          onSelectCommit={handleSelectCommit}
          onRequestMergeCommit={(target) => openMergeDialog(target)}
          onRequestCreateBranchFromCommit={setCreateBranchRequest}
          onRequestCreateTagFromCommit={setCreateTagRequest}
          onOpenCommitMenu={openCommitContextMenu}
          onOpenBranchMenu={openBranchContextMenu}
          onOpenTagMenu={openTagContextMenu}
          onCopyHash={(hash) => void handleCopyHash(hash)}
          onCopyEmail={(email) => void handleCopyEmail(email)}
          onOpenReflog={handleOpenReflog}
          onOpenCommitInBrowser={(url) => void handleOpenRemoteInBrowser(url)}
          onCopyPath={(path) => void handleCopyPath(path)}
          onRevealPath={(path) => void handleRevealPath(path)}
          historySearchFilters={historySearchFilters}
          onHistorySearchFiltersChange={handleHistorySearchFiltersChange}
          onOpenFileHistory={handleOpenFileHistory}
          onOpenCommitFileMenu={openCommitFileContextMenu}
          onCompareCommits={handleCompareCommits}
          hasInProgressOp={hasInProgressOp}
          onRequestInteractiveRebase={setInteractiveRebaseRequest}
          onCompareWorktree={handleCompareWorktree}
          onReviewWorktreeChanges={handleReviewWorktreeChanges}
          nativeIde={activeRunInspection?.nativeIde ?? null}
          runSessionsByWorktree={runManager.sessionsByWorktree}
          hasActiveRun={runManager.orderedSessions.some((s) => s.isActive)}
          onRunWorktree={(wt) =>
            void handleRunWorktreeTarget(wt.path, wt.name, wt.branch)
          }
          onStopWorktreeRun={(runId) => void handleStopRunSession(runId)}
          onOpenWorktreeRunLogs={(runId) => void openDrawerForRun(runId)}
          onOpenRunLogsDrawer={() =>
            void openRunLogsDrawer(activeWorktreeRunSession?.runId ?? null)
          }
          onOpenInNativeIde={(dirPath) => void handleOpenNativeIde(dirPath)}
          insightsCodeStats={
            insightsState.repoPath === effectiveRepoPath ? insightsState.codeStats : null
          }
          insightsHeatmap={
            insightsState.repoPath === effectiveRepoPath ? insightsState.heatmap : null
          }
          insightsRadar={
            insightsState.repoPath === effectiveRepoPath ? insightsState.radar : null
          }
          loadingInsights={
            insightsState.repoPath === effectiveRepoPath ? insightsState.loading : false
          }
          insightsCodeStatsError={
            insightsState.repoPath === effectiveRepoPath ? insightsState.codeStatsError : null
          }
          insightsHeatmapError={
            insightsState.repoPath === effectiveRepoPath ? insightsState.heatmapError : null
          }
          insightsRadarError={
            insightsState.repoPath === effectiveRepoPath ? insightsState.radarError : null
          }
          onRefreshInsights={() =>
            effectiveRepoPath && void loadRepoInsights(effectiveRepoPath, true)
          }
          onJumpToHistoryByDate={handleOpenHistoryByDate}
          onOpenRepoCacheModal={
            activeRepo ? () => setCacheDialogRepo(activeRepo) : undefined
          }
          onCacheCleaned={handleCacheCleaned}
          diskCacheRefreshKey={diskCacheRefreshKey}
        />
      </AppShell>

      <GitContextMenu
        menu={gitContextMenu}
        branches={branches}
        tags={tags}
        remotes={remotes}
        stashes={stashes}
        currentBranch={branchLabel ?? 'HEAD'}
        isDetached={effectiveIsDetached}
        activeWorktreePath={effectiveRepoPath}
        headAncestors={headAncestors}
        headCommitHash={status?.headCommit?.hash ?? headHash}
        hasInProgressOp={hasInProgressOp}
        mutating={mutating || syncingAction !== null}
        onClose={(restoreFocus) => {
          const trigger = gitContextMenu?.triggerEl
          setGitContextMenu(null)
          if (restoreFocus) {
            trigger?.focus()
          }
        }}
        onRequestSwitchBranch={handleRequestSwitchBranch}
        onRequestMerge={(target) => openMergeDialog(target)}
        onRequestRebase={setRebaseTarget}
        onRequestInteractiveRebase={setInteractiveRebaseRequest}
        onRequestCherryPick={(commit) => setCherryPickDialogCommit(commit)}
        onRequestRevertCommit={(commit) => setRevertDialogCommit(commit)}
        onRequestResetToCommit={(commit) => setResetDialogCommit(commit)}
        onRequestCreateBranch={setCreateBranchRequest}
        onRequestRenameBranch={setPendingRenameBranch}
        onRequestDeleteBranch={setPendingDeleteBranch}
        onRequestCheckoutRemote={(branch) =>
          setCreateBranchRequest({ trackingRemoteBranch: branch.name })
        }
        onPushBranch={(name) => void handlePushBranch(name)}
        onCopyBranchName={(name) => void handleCopyBranchName(name)}
        onCheckoutCommit={(commit) => void handleCheckoutCommit(commit)}
        onCopyHash={(hash) => void handleCopyHash(hash)}
        onCopySubject={(subject) => void handleCopySubject(subject)}
        onFocusTag={(tag) => void handleFocusTag(tag)}
        onPushTag={(tagName) => void handlePushTag(tagName)}
        onRequestDeleteTag={setPendingDeleteTag}
        onCheckoutTag={(tag) => void handleCheckoutTag(tag)}
        onCopyTagName={(tagName) => void handleCopyTagName(tagName)}
        onRequestCreateTag={setCreateTagRequest}
        onFetchRemote={(remoteName) => void handleFetchRemote(remoteName)}
        onProbeRemote={(remote) =>
          void handleProbeRemote(remote.name, effectiveRepoPath, true, remote.name)
        }
        onEditRemote={(remote) =>
          handleOpenActiveRemoteConfig({ mode: 'edit', remoteName: remote.name })
        }
        onCopyRemoteUrl={(url) => void handleCopyRemoteUrl(url)}
        onOpenRemoteInBrowser={(url) => void handleOpenRemoteInBrowser(url)}
        onRemoveRemote={setPendingRemoveRemote}
        onInspectStash={handleInspectStash}
        onStashApply={(reference, restoreIndex) => void handleStashApply(reference, restoreIndex)}
        onStashPop={(reference) => void handleStashPop(reference)}
        onRequestCreateBranchFromStash={setBranchFromStashTarget}
        onCopyStashRef={(reference) => void handleCopyStashRef(reference)}
        onRequestDropStash={setPendingDropStash}
        onRequestClearStashes={() => setPendingClearStashes(true)}
        onStageFile={(path) => void handleStagePaths([path])}
        onUnstageFile={(path) => void handleUnstagePaths([path])}
        onStagePaths={(paths) => void handleStagePaths(paths)}
        onUnstagePaths={(paths) => void handleUnstagePaths(paths)}
        onRequestStashFile={(file) =>
          setCreateStashRequest({
            paths:
              file.origPath && file.origPath !== file.path
                ? [file.origPath, file.path]
                : [file.path],
          })
        }
        onRequestStashPaths={(paths) => setCreateStashRequest({ paths })}
        onRequestIgnoreFile={(file) => setGitignoreTargetFile(file)}
        onRequestDiscardFile={(file) => setPendingDiscard({ type: 'file', file })}
        onRequestDiscardFiles={(files, label) =>
          setPendingDiscard({
            type: 'files',
            files,
            label,
            scope: label ? 'dir' : 'selection',
          })
        }
        onCopyFilePath={(path) => void handleCopyPath(path)}
        onRevealFilePath={(path) => void handleRevealPath(path)}
        onOpenFileHistory={handleOpenFileHistory}
        onOpenCommitFileReview={(fileIndex) => {
          setCompareSession(null)
          setStashReview(null)
          setFileHistoryView(null)
          setHistoryReview({ mode: 'single', fileIndex })
        }}
        onOpenFileInEditor={(absPath) => {
          if (
            gitContextMenu?.kind === 'change-file' &&
            gitContextMenu.file.status === 'U' &&
            effectiveRepoPath
          ) {
            markConflictFileOpenedExternally(effectiveRepoPath, gitContextMenu.file.path)
          }
          void handleOpenInEditor(absPath)
        }}
        onOpenInTerminal={(dirPath) => void handleOpenInTerminal(dirPath)}
        onRequestCompareRefs={handleOpenCompareRefs}
        compareBaseCommit={compareBaseCommit}
        onSetCompareBaseCommit={setCompareBaseCommit}
        onOpenHostingUrl={(url) => void handleOpenRemoteInBrowser(url)}
        onCopyCommitDiff={handleCopyCommitDiff}
        onExportCommitPatch={handleExportCommitPatch}
        onCopyFileDiff={handleCopyFileDiff}
      />

      <CreateStashDialog
        request={createStashRequest}
        branchLabel={branchLabel ?? 'HEAD'}
        status={status}
        mutating={mutating}
        onClose={() => setCreateStashRequest(null)}
        onSubmit={handleStashPush}
      />

      <CreateBranchFromStashDialog
        entry={branchFromStashTarget}
        existingLocalBranches={localBranchNames}
        mutating={mutating}
        onClose={() => setBranchFromStashTarget(null)}
        onSubmit={handleCreateBranchFromStash}
      />

      <ConfirmDialog
        open={pendingClearStashes}
        onOpenChange={(open) => {
          if (!open && !mutating) setPendingClearStashes(false)
        }}
        title={t('stash.clear.confirmTitle')}
        description={t('stash.clear.confirmDesc', { count: stashes.length })}
        confirmText={t('stash.clear.confirmAction')}
        destructive
        isLoading={mutating}
        onConfirm={handleConfirmClearStashes}
      />

      <ConfirmDialog
        open={pendingRestoreStashFile !== null}
        onOpenChange={(open) => {
          if (!open && !mutating) setPendingRestoreStashFile(null)
        }}
        title={t('stash.restoreFile.confirmTitle')}
        description={
          pendingRestoreStashFile
            ? t('stash.restoreFile.confirmDesc', {
                path: pendingRestoreStashFile.file.path,
                reference: pendingRestoreStashFile.entry.reference,
              })
            : ''
        }
        confirmText={t('stash.restoreFile.action')}
        isLoading={mutating}
        onConfirm={handleConfirmRestoreStashFile}
      />

      <CreateBranchDialog
        request={createBranchRequest}
        branches={branches}
        currentBranchLabel={branchLabel ?? 'HEAD'}
        mutating={mutating}
        onClose={() => setCreateBranchRequest(null)}
        onSubmit={({ name, startPoint, checkout, trackingRemoteBranch }) =>
          handleCreateBranch(name, startPoint, checkout, trackingRemoteBranch)
        }
      />

      <CreateTagDialog
        request={createTagRequest}
        tags={tags}
        branches={branches}
        currentBranchLabel={branchLabel ?? 'HEAD'}
        mutating={mutating}
        onClose={() => setCreateTagRequest(null)}
        onSubmit={handleCreateTag}
      />

      <DeleteTagDialog
        tag={pendingDeleteTag}
        mutating={mutating}
        onClose={() => setPendingDeleteTag(null)}
        onSubmit={handleDeleteTag}
      />

      <RenameBranchDialog
        branch={pendingRenameBranch}
        branches={branches}
        mutating={mutating}
        onClose={() => setPendingRenameBranch(null)}
        onSubmit={handleRenameBranch}
      />

      <DeleteBranchDialog
        branch={pendingDeleteBranch}
        mutating={mutating}
        onClose={() => setPendingDeleteBranch(null)}
        onSubmit={handleDeleteBranch}
      />

      <MergeDialog
        open={mergeDialog.open}
        repoPath={effectiveRepoPath}
        initialTarget={mergeDialog.target}
        branches={branches}
        tags={tags}
        targetBranchLabel={branchLabel ?? 'HEAD'}
        isDetached={Boolean(status?.isDetached)}
        isMerging={hasInProgressOp}
        dirtyCount={dirtyCount}
        mutating={mutating}
        onClose={() => setMergeDialog({ open: false, target: null })}
        onSubmit={handleExecuteMerge}
      />

      <SwitchBranchDialog
        request={pendingSwitchBranch}
        currentBranchLabel={branchLabel ?? 'HEAD'}
        isDetached={Boolean(status?.isDetached)}
        dirtyCount={dirtyCount}
        isMerging={hasInProgressOp}
        mutating={mutating}
        onClose={() => setPendingSwitchBranch(null)}
        onConfirm={handleConfirmSwitchBranch}
      />

      <ConfirmDialog
        open={pendingAbortOp !== null}
        onOpenChange={(open) => {
          if (!open && !mutating) setPendingAbortOp(null)
        }}
        title={
          (pendingAbortOp ?? lastAbortOpRef.current) === 'rebase'
            ? t('workspace.rebase.abortConfirmTitle')
            : (pendingAbortOp ?? lastAbortOpRef.current) === 'cherry-pick'
              ? t('workspace.cherryPick.abortConfirmTitle')
              : (pendingAbortOp ?? lastAbortOpRef.current) === 'revert'
                ? t('workspace.revert.abortConfirmTitle')
                : t('workspace.merge.abortConfirmTitle')
        }
        description={
          (pendingAbortOp ?? lastAbortOpRef.current) === 'rebase'
            ? t('workspace.rebase.abortConfirmDesc')
            : (pendingAbortOp ?? lastAbortOpRef.current) === 'cherry-pick'
              ? t('workspace.cherryPick.abortConfirmDesc')
              : (pendingAbortOp ?? lastAbortOpRef.current) === 'revert'
                ? t('workspace.revert.abortConfirmDesc')
                : t('workspace.merge.abortConfirmDesc')
        }
        confirmText={
          (pendingAbortOp ?? lastAbortOpRef.current) === 'rebase'
            ? t('workspace.rebase.abortAction')
            : (pendingAbortOp ?? lastAbortOpRef.current) === 'cherry-pick'
              ? t('workspace.cherryPick.abortAction')
              : (pendingAbortOp ?? lastAbortOpRef.current) === 'revert'
                ? t('workspace.revert.abortAction')
                : t('workspace.merge.abortAction')
        }
        destructive
        isLoading={mutating}
        onConfirm={handleConfirmAbortOperation}
      />

      <ConfirmDialog
        open={pendingSkipRebase}
        onOpenChange={(open) => {
          if (!open && !mutating) setPendingSkipRebase(false)
        }}
        title={t('workspace.rebase.skipConfirmTitle')}
        description={t('workspace.rebase.skipConfirmDesc')}
        confirmText={t('workspace.rebase.skipAction')}
        destructive
        isLoading={mutating}
        onConfirm={handleConfirmSkipRebase}
      />

      <RebaseDialog
        open={rebaseTarget !== null}
        repoPath={effectiveRepoPath}
        target={rebaseTarget}
        currentBranchLabel={branchLabel ?? 'HEAD'}
        isDetached={Boolean(status?.isDetached)}
        hasInProgressOp={hasInProgressOp}
        mutating={mutating}
        onClose={() => setRebaseTarget(null)}
        onSubmit={handleExecuteRebase}
      />

      <InteractiveRebaseDialog
        open={interactiveRebaseRequest !== null}
        repoPath={effectiveRepoPath}
        request={interactiveRebaseRequest}
        isDetached={Boolean(status?.isDetached)}
        hasInProgressOp={hasInProgressOp}
        mutating={mutating}
        onClose={() => setInteractiveRebaseRequest(null)}
        onSubmit={handleExecuteInteractiveRebase}
      />

      <UndoCommitDialog
        open={pendingUndoOpen}
        headCommit={status?.headCommit ?? null}
        mutating={mutating}
        onClose={() => setPendingUndoOpen(false)}
        onConfirm={handleConfirmUndoLastCommit}
      />

      <RevertCommitDialog
        open={revertDialogCommit !== null}
        repoPath={effectiveRepoPath}
        commit={revertDialogCommit}
        targetBranchLabel={branchLabel ?? 'HEAD'}
        isDetached={Boolean(status?.isDetached)}
        hasInProgressOp={hasInProgressOp}
        dirtyCount={dirtyCount}
        mutating={mutating}
        onClose={() => setRevertDialogCommit(null)}
        onGoStash={() => {
          setActiveView('changes')
          setCreateStashRequest({})
        }}
        onSubmit={handleExecuteRevert}
      />

      <ResetBranchDialog
        open={resetDialogCommit !== null}
        repoPath={effectiveRepoPath}
        commit={resetDialogCommit}
        targetBranchLabel={branchLabel ?? 'HEAD'}
        isDetached={Boolean(status?.isDetached)}
        hasInProgressOp={hasInProgressOp}
        mutating={mutating}
        onClose={() => setResetDialogCommit(null)}
        onSwitchToRevertHead={() => void handleRequestRevertHead()}
        onSubmit={handleExecuteReset}
      />

      <CherryPickDialog
        open={cherryPickDialogCommit !== null}
        repoPath={effectiveRepoPath}
        commit={cherryPickDialogCommit}
        targetBranchLabel={branchLabel ?? 'HEAD'}
        isDetached={Boolean(status?.isDetached)}
        hasInProgressOp={hasInProgressOp}
        dirtyCount={dirtyCount}
        mutating={mutating}
        onClose={() => setCherryPickDialogCommit(null)}
        onGoStash={() => {
          setActiveView('changes')
          setCreateStashRequest({})
        }}
        onSubmit={handleExecuteCherryPick}
      />

      <CommandPalette
        open={paletteState.open}
        mode={paletteState.mode}
        onOpenChange={(open) => setPaletteState((prev) => ({ ...prev, open }))}
        repos={repos}
        groups={groups}
        summaries={liveSummaries}
        recentRepoIds={recentRepoIds}
        activeRepoId={tabs.activeId}
        branches={activeRepo && !isActiveRepoUnavailable ? branches : []}
        actions={commandPaletteActions}
        showPlatformIcons={showPlatformIcons}
        onSelectRepo={handleSelectRepoEntry}
        onSelectBranch={handleCommandPaletteSelectBranch}
        onAddRepo={() => void handleOpenRepo()}
        onCloneRepo={() => handleOpenCloneDialog(null)}
      />

      <RepoPlatformDialog
        repo={platformDialogRepo}
        saving={savingPlatform}
        redetecting={redetectingPlatform}
        onClose={() => setPlatformDialogRepoId(null)}
        onSelect={(repo, overrideKind) => void handleSelectRepoPlatform(repo, overrideKind)}
        onRedetect={(repo) => void handleRedetectRepoPlatform(repo)}
      />

      <SettingsDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        activeSection={settingsSection}
        onSectionChange={setSettingsSection}
        gitEnv={gitEnv}
        onGitEnvRefresh={refreshGitEnv}
        activeRepoName={activeRepo?.name ?? null}
        activeRepoConfig={activeRepo ? activeRepoGitConfig : null}
        onOpenActiveRepoConfig={() => handleOpenRepoGitConfigFor()}
        onGlobalGitConfigSaved={() => {
          if (effectiveRepoPath) {
            void loadActiveRepoGitConfig(effectiveRepoPath)
          }
        }}
        showPlatformIcons={showPlatformIcons}
        onShowPlatformIconsChange={handleShowPlatformIconsChange}
        onOpenStorageManager={() => {
          setSettingsOpen(false)
          setOverviewSubview('storage')
          setTabs((prev) => activateOverviewTab(prev))
        }}
        updater={{
          phase: appUpdater.phase,
          latestVersion: appUpdater.checkResult?.available
            ? appUpdater.checkResult.latestVersion
            : null,
          autoCheck: appUpdater.autoCheck,
          onCheckUpdates: appUpdater.openUpdater,
          onToggleAutoCheck: (enabled) => void appUpdater.setAutoCheckEnabled(enabled),
        }}
      />

      <UpdateDialog
        open={appUpdater.dialogOpen}
        phase={appUpdater.phase}
        checkResult={appUpdater.checkResult}
        progress={appUpdater.progress}
        installResult={appUpdater.installResult}
        errorMessage={appUpdater.errorMessage}
        onClose={() => appUpdater.setDialogOpen(false)}
        onRetryCheck={() => void appUpdater.checkNow(false)}
        onStartDownload={() => void appUpdater.startDownload()}
        onCancelDownload={() => void appUpdater.cancelDownload()}
        onInstallAndRelaunch={() => void appUpdater.installAndRelaunch()}
        onIgnoreVersion={() => void appUpdater.ignoreCurrentVersion()}
      />

      <RepoGitConfigDialog
        open={repoConfigDialog.open}
        repoPath={repoConfigDialog.repoPath}
        repoName={repoConfigDialog.repoName}
        onOpenChange={(open) =>
          setRepoConfigDialog((prev) => ({ ...prev, open }))
        }
        onOpenGlobalGitConfig={handleOpenGlobalGitConfig}
        onSaved={(updated, savedPath) => {
          if (savedPath === effectiveRepoPath || savedPath in workspaceSnapshotsRef.current) {
            updateWorkspaceSnapshot(savedPath, { gitConfig: updated, gitConfigLoaded: true })
          }
        }}
      />

      <RepoCacheDialog
        open={cacheDialogRepo !== null}
        onOpenChange={(next) => {
          if (!next) setCacheDialogRepo(null)
        }}
        repo={cacheDialogRepo}
        onRevealPath={(path) => void handleRevealPath(path)}
        onCacheCleaned={(affected) => {
          setDiskCacheRefreshKey((prev) => prev + 1)
          handleCacheCleaned(affected)
        }}
      />

      <CommitErrorDialog
        state={commitErrorState}
        retrying={committing}
        onClose={() => setCommitErrorState(null)}
        onRetryNoVerify={handleRetryCommitNoVerify}
        onOpenGlobalGitConfig={() => {
          setCommitErrorState(null)
          handleOpenGlobalGitConfig()
        }}
        onOpenRepoGitConfig={() => {
          setCommitErrorState(null)
          handleOpenRepoGitConfigFor()
        }}
      />

      <ApplyPatchDialog
        open={applyPatchOpen}
        repoPath={effectiveRepoPath}
        onOpenChange={setApplyPatchOpen}
        onApplied={handlePatchApplied}
      />

      <SyncConfirmDialog
        action={pendingSyncAction}
        context={syncContext}
        branches={branches}
        tags={tags}
        remotes={remotesLoadedPath === effectiveRepoPath ? remotes : undefined}
        defaultPushRemotes={
          pushRemotesRepoKey ? pushRemotesByRepo[pushRemotesRepoKey] : undefined
        }
        defaultPullStrategy={
          pushRemotesRepoKey ? pullStrategyByRepo[pushRemotesRepoKey] : undefined
        }
        onCancel={() => setPendingSyncAction(null)}
        onConfirm={handleConfirmSync}
        onConfigureRemotes={() => handleOpenActiveRemoteConfig({ mode: 'add' })}
      />

      <CloneRepoDialog
        open={cloneDialogState.open}
        onOpenChange={(next) =>
          setCloneDialogState((prev) => ({ ...prev, open: next }))
        }
        groups={groups}
        initialGroupId={cloneDialogState.groupId}
        onCloned={handleRepoCloned}
        onOpenExistingRepo={handleOpenRepoTab}
        onRequestAuth={requestRemoteAuth}
      />

      <InitRepoDialog
        open={initDialogState.open}
        onOpenChange={(next) =>
          setInitDialogState((prev) => ({ ...prev, open: next }))
        }
        groups={groups}
        initialPath={initDialogState.initialPath}
        initialGroupId={initDialogState.groupId}
        openTabAfterInit={initDialogState.openTab}
        fromNonGitFallback={initDialogState.fromNonGitFallback}
        onInitialized={handleRepoInitialized}
        onOpenExistingRepo={handleOpenRepoTab}
        onAddExistingRepo={handleAddExistingRepoFromInit}
        onOpenGlobalGitConfig={() => {
          setInitDialogState((prev) => ({ ...prev, open: false }))
          handleOpenGlobalGitConfig()
        }}
      />

      <GitignoreDialog
        open={gitignoreTargetFile !== null}
        repoPath={effectiveRepoPath}
        file={gitignoreTargetFile}
        onClose={() => setGitignoreTargetFile(null)}
        onApplied={handleGitignoreApplied}
      />

      <RemoteConfigDialog
        open={remoteConfigState.open}
        onOpenChange={(next) =>
          setRemoteConfigState((prev) => ({ ...prev, open: next }))
        }
        repoPath={remoteConfigState.repoPath ?? effectiveRepoPath}
        repoName={remoteConfigState.repoName || activeRepo?.name || ''}
        remotes={
          remoteConfigState.remotes !== null
            ? remoteConfigState.remotes
            : remotes
        }
        initialMode={remoteConfigState.initialMode}
        initialRemoteName={remoteConfigState.initialRemoteName}
        onRefreshRemotes={handleRefreshDialogRemotes}
        onFetchRemote={(remoteName) =>
          handleFetchRemote(
            remoteName,
            remoteConfigState.repoPath ?? effectiveRepoPath,
          )
        }
        onProbeRemote={(urlOrName, repoPathArg) =>
          handleProbeRemote(urlOrName, repoPathArg, false)
        }
        onOpenExternalUrl={(url) => void handleOpenRemoteInBrowser(url)}
      />

      <BatchPushDialog
        scope={batchPushScope}
        groups={groups}
        repos={repos}
        summaries={liveSummaries}
        pushRemotesByRepo={pushRemotesByRepo}
        onClose={() => setBatchPushScope(null)}
        onOpenRepo={handleOpenRepoTab}
        onRefreshScope={async (paths) => {
          await refreshSummaries(paths)
        }}
        onPushRepo={handlePushRepoForBatch}
        onAfterBatchPush={handleAfterBatchPush}
      />

      <ImportReposDialog
        open={importDialogOpen}
        onOpenChange={setImportDialogOpen}
        groups={groups}
        onImported={handleReposImported}
      />

      <DropReposOverlay
        visible={dragDropOverlayVisible}
        hoverGroupName={
          showOverview && dropHoverGroupId
            ? groups.find((g) => g.id === dropHoverGroupId)?.name ?? null
            : null
        }
      />

      <DropReposSummaryDialog
        open={dropSummaryState !== null}
        classified={dropSummaryState?.classified ?? null}
        groups={groups}
        initialGroupId={dropSummaryState?.targetGroupId ?? null}
        mutating={importingDropped}
        onClose={() => setDropSummaryState(null)}
        onImportNewRepos={handleImportDroppedRepos}
        onOpenExistingRepo={(repoId) => {
          setDropSummaryState(null)
          handleSelectRepoEntry(repoId)
        }}
        onInitNonGitDir={(dirPath, groupId) => {
          setDropSummaryState(null)
          setInitDialogState({
            open: true,
            groupId,
            initialPath: dirPath,
            openTab: true,
            fromNonGitFallback: true,
          })
        }}
      />

      <CredentialPromptDialog
        request={credentialPrompt}
        onCancel={() => settleRemoteAuthPrompt(null)}
        onSubmit={(auth) => settleRemoteAuthPrompt(auth)}
      />

      <ConfirmDialog
        open={pendingRemoveRemote !== null}
        onOpenChange={(open) => {
          if (!open && !removingQuickRemote) setPendingRemoveRemote(null)
        }}
        title={t('remote.config.removeTitle', {
          name: pendingRemoveRemote?.name ?? '',
        })}
        description={
          pendingRemoveRemote
            ? pendingRemoveRemote.trackedBranchCount > 0
              ? `${t('remote.config.removeDesc')} ${t('remote.config.removeTrackedHint', {
                  count: pendingRemoveRemote.trackedBranchCount,
                  name: pendingRemoveRemote.name,
                })}`
              : t('remote.config.removeDesc')
            : ''
        }
        confirmText={t('remote.config.removeConfirm')}
        destructive
        isLoading={removingQuickRemote}
        onConfirm={() => void handleConfirmQuickRemoveRemote()}
      />

      <RepoMissingDialog
        state={missingRepoDialog}
        relocating={relocatingRepo}
        retrying={retryingRepo}
        removing={removingRepo}
        onClose={() => setMissingRepoDialog(null)}
        onRelocate={(repo) =>
          handleRelocateRepo(repo, {
            openAfterResolve: missingRepoDialog?.openAfterResolve ?? true,
            source: 'dialog',
          })
        }
        onRetry={(repo) =>
          handleRetryMissingRepo(repo, {
            openAfterResolve: missingRepoDialog?.openAfterResolve ?? true,
            source: 'dialog',
          })
        }
        onRemove={removeRepoBookmark}
        onCopyPath={(path) => void handleCopyPath(path)}
      />

      <ConfirmDialog
        open={pendingRemoveRepo !== null}
        onOpenChange={(open) => {
          if (!open && !removingRepo) setPendingRemoveRepo(null)
        }}
        title={t('shell.sidebar.removeRepoConfirmTitle')}
        description={
          displayRemoveRepo
            ? t('shell.sidebar.removeRepoConfirmDesc', {
                name: displayRemoveRepo.name,
                path: displayRemoveRepo.path,
              })
            : ''
        }
        confirmText={t('shell.sidebar.removeRepoConfirmAction')}
        destructive
        isLoading={removingRepo}
        onConfirm={handleConfirmRemoveRepo}
      />

      {effectiveRepoPath && mainWorktreePath && (
        <RunConfigPopover
          open={runConfigOpen}
          onOpenChange={setRunConfigOpen}
          triggerRef={runTriggerRef}
          worktreeLabel={
            activeWorktree
              ? formatWorktreeShortLabel(activeWorktree)
              : activeRepo?.name ?? ''
          }
          branch={branchLabel}
          inspection={activeRunInspection}
          devices={activeRunDevices}
          loadingDevices={Boolean(runManager.loadingDevicesByKey[activeRunDevicesKey])}
          pref={activeRunPref}
          activeSession={activeWorktreeRunSession}
          totalSessionCount={runManager.orderedSessions.length}
          shuttingDownDeviceId={shuttingDownDeviceId}
          onChangePref={(updater) => void saveRunRepoPref(mainWorktreePath, updater)}
          onRefreshDevices={(kind) =>
            void refreshRunDevices(kind, effectiveRepoPath, mainWorktreePath).catch(() => {})
          }
          onRun={() => {
            const label = activeWorktree
              ? formatWorktreeShortLabel(activeWorktree)
              : activeRepo?.name
            void handleRunWorktreeTarget(effectiveRepoPath, label, branchLabel)
          }}
          onStop={(runId) => void handleStopRunSession(runId)}
          onOpenLogs={(runId) => void openDrawerForRun(runId)}
          onOpenLogsDrawer={() =>
            void openRunLogsDrawer(activeWorktreeRunSession?.runId ?? null)
          }
          onShutdownEmulator={(kind, device) =>
            void handleShutdownEmulatorForDevice(kind, device)
          }
          onOpenNativeIde={() => void handleOpenNativeIde(effectiveRepoPath)}
          onOpenSettings={() => setRunSettingsOpen(true)}
        />
      )}

      {mainWorktreePath && (
        <RunSettingsDialog
          open={runSettingsOpen}
          onOpenChange={setRunSettingsOpen}
          inspection={activeRunInspection}
          pref={activeRunPref}
          isLinkedWorktree={Boolean(
            effectiveRepoPath && effectiveRepoPath !== mainWorktreePath,
          )}
          onSave={(nextPref) => saveRunRepoPref(mainWorktreePath, nextPref)}
          onSyncNow={handleSyncRunFilesNow}
        />
      )}

      <RunLogDrawer
        open={runManager.drawerOpen}
        onOpenChange={runManager.setDrawerOpen}
        sessions={runManager.orderedSessions}
        activeRunId={runManager.activeDrawerRunId}
        onSelectRunId={(runId) => void openDrawerForRun(runId)}
        logsById={runManager.logsById}
        nativeIdeByWorktree={nativeIdeByWorktree}
        onStop={(runId) => void handleStopRunSession(runId)}
        onRerun={handleRerunSession}
        onClearLogs={clearRunSessionLogs}
        onRemoveSession={(runId) => void handleRemoveRunSession(runId)}
        onClearFinishedSessions={() => void handleClearFinishedRunSessions()}
        onStopDeviceApp={(runId) => void handleStopDeviceApp(runId)}
        onShutdownEmulator={(session) =>
          void handleShutdownEmulatorForSession(session)
        }
        stoppingAppRunId={stoppingAppRunId}
        shuttingDownEmulatorRunId={shuttingDownEmulatorRunId}
        onCopyErrorForAi={(session, logs) => void handleCopyRunErrorForAi(session, logs)}
        onOpenNativeIde={(dirPath) => void handleOpenNativeIde(dirPath)}
      />

      <ConfirmDialog
        open={pendingDeleteGroup !== null}
        onOpenChange={(open) => {
          if (!open && !deletingGroup) setPendingDeleteGroup(null)
        }}
        title={
          displayDeleteGroup
            ? t('shell.sidebar.deleteGroupConfirmTitle', { name: displayDeleteGroup.name })
            : ''
        }
        description={
          displayDeleteGroup
            ? t('shell.sidebar.deleteGroupConfirmDesc', { count: displayDeleteGroupRepoCount })
            : ''
        }
        confirmText={t('shell.sidebar.deleteGroupConfirmAction')}
        destructive
        isLoading={deletingGroup}
        onConfirm={handleConfirmDeleteGroup}
      />
    </>
  )
}

export default function App() {
  useEffect(() => installNativeContextMenuGuard(), [])

  return (
    <MotionConfig reducedMotion="user">
      <I18nProvider>
        <ThemeProvider>
          <ShortcutsProvider>
            <ToastProvider>
              <MonoGitWorkspace />
            </ToastProvider>
          </ShortcutsProvider>
        </ThemeProvider>
      </I18nProvider>
    </MotionConfig>
  )
}
