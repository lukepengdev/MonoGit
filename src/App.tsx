import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { MotionConfig } from 'framer-motion'
import { ArrowDown, ArrowUp, Download, FolderPlus } from 'lucide-react'
import { AppShell } from '@/components/layout/AppShell'
import type { WorkspaceViewId } from '@/components/layout/Sidebar'
import { Button, ToastProvider, Tooltip, hasOpenDialog, useToast } from '@/components/ui'
import { I18nProvider, useI18n } from '@/lib/i18n'
import {
  copyText,
  formatInvokeError,
  gitEnvironment,
  isTauriRuntime,
  onRepoChanged,
  openDirectoryDialog,
  repoAdd,
  repoApplyHunk,
  repoBranches,
  repoCheckout,
  repoCommit,
  repoCommitDiffFile,
  repoCommitFiles,
  repoCreateBranch,
  repoDiffFile,
  repoDiscard,
  repoFetch,
  repoList,
  repoLogPage,
  repoMergeBranch,
  repoPull,
  repoPush,
  repoRemove,
  repoStage,
  repoStashApply,
  repoStashDrop,
  repoStashList,
  repoStashPop,
  repoStashPush,
  repoStatus,
  repoUnstage,
  repoWatchStart,
  repoWatchStop,
  revealInFileManager,
  type BranchInfo,
  type CommitFileChange,
  type CommitSummary,
  type DiffHunk,
  type FileDiff,
  type GitEnvironment,
  type RepoRecord,
  type RepoStatus,
  type StashEntry,
  type StatusFile,
} from '@/lib/tauri'
import { ThemeProvider } from '@/lib/theme'
import { SettingsDialog, type SettingsSectionId } from '@/modules/settings/SettingsDialog'
import { BranchPopover } from '@/modules/workspace/BranchPopover'
import type { DiffViewMode } from '@/modules/workspace/DiffViewerPane'
import { WorkspaceView, type PendingDiscard } from '@/modules/workspace/WorkspaceView'

const DIFF_MODE_STORAGE_KEY = 'monogit.diffMode'
const HISTORY_PAGE_SIZE = 100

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

    if (exactPool.length > 0) {
      return exactPool[0]
    }
  }
  return nextStatus.unstaged[0] ?? nextStatus.staged[0] ?? null
}

function MonoGitWorkspace() {
  const { t, term } = useI18n()
  const { toast } = useToast()

  const [repos, setRepos] = useState<RepoRecord[]>([])
  const [activeRepoId, setActiveRepoId] = useState<string | null>(null)
  const [activeView, setActiveView] = useState<WorkspaceViewId>('changes')
  const [gitEnv, setGitEnv] = useState<GitEnvironment | null>(null)
  const [checkingGit, setCheckingGit] = useState(true)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId>('general')

  // 工作区变更状态（M1）
  const [status, setStatus] = useState<RepoStatus | null>(null)
  const [loadingStatus, setLoadingStatus] = useState(false)
  const [selectedFile, setSelectedFile] = useState<StatusFile | null>(null)
  const [activeDiff, setActiveDiff] = useState<FileDiff | null>(null)
  const [loadingDiff, setLoadingDiff] = useState(false)
  const [diffMode, setDiffModeState] = useState<DiffViewMode>(readInitialDiffMode)
  const [mutating, setMutating] = useState(false)
  const [committing, setCommitting] = useState(false)
  const [pendingDiscard, setPendingDiscard] = useState<PendingDiscard | null>(null)

  // 分支、远端同步与 Stash（M2）
  const [branches, setBranches] = useState<BranchInfo[]>([])
  const [loadingBranches, setLoadingBranches] = useState(false)
  const [syncingAction, setSyncingAction] = useState<'fetch' | 'pull' | 'push' | null>(null)
  const [pendingMergeBranch, setPendingMergeBranch] = useState<string | null>(null)
  const [stashes, setStashes] = useState<StashEntry[]>([])
  const [loadingStashes, setLoadingStashes] = useState(false)
  const [pendingDropStash, setPendingDropStash] = useState<StashEntry | null>(null)

  // 提交历史与 Commit Diff（M2）
  const [commits, setCommits] = useState<CommitSummary[]>([])
  const [historyHasMore, setHistoryHasMore] = useState(false)
  const [historyNextSkip, setHistoryNextSkip] = useState(0)
  const [loadingHistory, setLoadingHistory] = useState(false)
  const [loadingMoreHistory, setLoadingMoreHistory] = useState(false)
  const [selectedCommit, setSelectedCommit] = useState<CommitSummary | null>(null)
  const [commitFiles, setCommitFiles] = useState<CommitFileChange[]>([])
  const [loadingCommitFiles, setLoadingCommitFiles] = useState(false)
  const [selectedHistoryFile, setSelectedHistoryFile] = useState<CommitFileChange | null>(null)
  const [historyDiff, setHistoryDiff] = useState<FileDiff | null>(null)
  const [loadingHistoryDiff, setLoadingHistoryDiff] = useState(false)

  const statusReqSeq = useRef(0)
  const diffReqSeq = useRef(0)
  const branchesReqSeq = useRef(0)
  const stashesReqSeq = useRef(0)
  const historyReqSeq = useRef(0)
  const commitFilesReqSeq = useRef(0)
  const historyDiffReqSeq = useRef(0)

  const selectedFileRef = useRef<StatusFile | null>(null)
  selectedFileRef.current = selectedFile
  const activeViewRef = useRef<WorkspaceViewId>(activeView)
  activeViewRef.current = activeView
  const selectedCommitRef = useRef<CommitSummary | null>(null)
  selectedCommitRef.current = selectedCommit

  const activeRepo = useMemo(
    () => repos.find((item) => item.id === activeRepoId) ?? null,
    [repos, activeRepoId],
  )
  const activeRepoPath = activeRepo?.path ?? null

  const setDiffMode = useCallback((next: DiffViewMode) => {
    setDiffModeState(next)
    try {
      localStorage.setItem(DIFF_MODE_STORAGE_KEY, next)
    } catch {
      // ignore storage errors
    }
  }, [])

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

  const loadRepos = useCallback(async () => {
    try {
      const list = await repoList()
      setRepos(list)
      setActiveRepoId((current) => {
        if (current && list.some((item) => item.id === current)) return current
        return list[0]?.id ?? null
      })
    } catch {
      // ignore startup error
    }
  }, [])

  const loadDiffFor = useCallback(
    async (repoPath: string, file: StatusFile | null) => {
      const seq = ++diffReqSeq.current
      if (!file) {
        setActiveDiff(null)
        setLoadingDiff(false)
        return
      }
      setLoadingDiff(true)
      try {
        const diff = await repoDiffFile(
          repoPath,
          file.path,
          file.staged,
          !file.staged && file.status === '?',
        )
        if (diffReqSeq.current === seq) {
          setActiveDiff(diff)
        }
      } catch (err) {
        if (diffReqSeq.current === seq) {
          setActiveDiff(null)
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
    [t, toast],
  )

  const refreshRepoStatus = useCallback(
    async (
      repoPath: string | null,
      preferredFile?: StatusFile | null,
      silent = false,
    ) => {
      const seq = ++statusReqSeq.current
      if (!repoPath) {
        setStatus(null)
        setSelectedFile(null)
        setActiveDiff(null)
        setLoadingStatus(false)
        return
      }
      if (!silent) {
        setLoadingStatus(true)
      }
      try {
        const nextStatus = await repoStatus(repoPath)
        if (statusReqSeq.current !== seq) return

        setStatus(nextStatus)
        if (nextStatus.branch) {
          setRepos((prev) =>
            prev.map((item) =>
              item.path === repoPath && item.headLabel !== nextStatus.branch
                ? { ...item, headLabel: nextStatus.branch }
                : item,
            ),
          )
        }

        const nextSelected = reconcileSelectedFile(
          nextStatus,
          preferredFile !== undefined ? preferredFile : selectedFileRef.current,
        )
        setSelectedFile(nextSelected)
        await loadDiffFor(repoPath, nextSelected)
      } catch (err) {
        if (statusReqSeq.current === seq) {
          toast({
            title: t('workspace.toast.operationFailed'),
            description: formatInvokeError(err),
            variant: 'danger',
          })
        }
      } finally {
        if (statusReqSeq.current === seq && !silent) {
          setLoadingStatus(false)
        }
      }
    },
    [loadDiffFor, t, toast],
  )

  const loadBranches = useCallback(
    async (repoPath: string | null, silent = false) => {
      const seq = ++branchesReqSeq.current
      if (!repoPath) {
        setBranches([])
        setLoadingBranches(false)
        return
      }
      if (!silent) {
        setLoadingBranches(true)
      }
      try {
        const list = await repoBranches(repoPath)
        if (branchesReqSeq.current === seq) {
          setBranches(list)
        }
      } catch {
        if (branchesReqSeq.current === seq && !silent) {
          setBranches([])
        }
      } finally {
        if (branchesReqSeq.current === seq && !silent) {
          setLoadingBranches(false)
        }
      }
    },
    [],
  )

  const loadStashes = useCallback(
    async (repoPath: string | null, silent = false) => {
      const seq = ++stashesReqSeq.current
      if (!repoPath) {
        setStashes([])
        setLoadingStashes(false)
        return
      }
      if (!silent) {
        setLoadingStashes(true)
      }
      try {
        const list = await repoStashList(repoPath)
        if (stashesReqSeq.current === seq) {
          setStashes(list)
        }
      } catch {
        if (stashesReqSeq.current === seq && !silent) {
          setStashes([])
        }
      } finally {
        if (stashesReqSeq.current === seq && !silent) {
          setLoadingStashes(false)
        }
      }
    },
    [],
  )

  const loadCommitDiffFor = useCallback(
    async (repoPath: string, hash: string, file: CommitFileChange | null) => {
      const seq = ++historyDiffReqSeq.current
      if (!file) {
        setHistoryDiff(null)
        setLoadingHistoryDiff(false)
        return
      }
      setLoadingHistoryDiff(true)
      try {
        const diff = await repoCommitDiffFile(repoPath, hash, file.path)
        if (historyDiffReqSeq.current === seq) {
          setHistoryDiff(diff)
        }
      } catch (err) {
        if (historyDiffReqSeq.current === seq) {
          setHistoryDiff(null)
          toast({
            title: t('workspace.toast.operationFailed'),
            description: formatInvokeError(err),
            variant: 'danger',
          })
        }
      } finally {
        if (historyDiffReqSeq.current === seq) {
          setLoadingHistoryDiff(false)
        }
      }
    },
    [t, toast],
  )

  const selectCommitAndInspect = useCallback(
    async (repoPath: string, commit: CommitSummary | null) => {
      setSelectedCommit(commit)
      const seq = ++commitFilesReqSeq.current
      if (!commit) {
        setCommitFiles([])
        setSelectedHistoryFile(null)
        setHistoryDiff(null)
        setLoadingCommitFiles(false)
        return
      }
      setLoadingCommitFiles(true)
      try {
        const files = await repoCommitFiles(repoPath, commit.hash)
        if (commitFilesReqSeq.current !== seq) return
        setCommitFiles(files)
        const firstFile = files[0] ?? null
        setSelectedHistoryFile(firstFile)
        await loadCommitDiffFor(repoPath, commit.hash, firstFile)
      } catch (err) {
        if (commitFilesReqSeq.current === seq) {
          setCommitFiles([])
          setSelectedHistoryFile(null)
          setHistoryDiff(null)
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
    [loadCommitDiffFor, t, toast],
  )

  const refreshHistory = useCallback(
    async (repoPath: string | null, silent = false) => {
      const seq = ++historyReqSeq.current
      if (!repoPath) {
        setCommits([])
        setHistoryHasMore(false)
        setHistoryNextSkip(0)
        setSelectedCommit(null)
        setCommitFiles([])
        setSelectedHistoryFile(null)
        setHistoryDiff(null)
        setLoadingHistory(false)
        return
      }
      if (!silent) {
        setLoadingHistory(true)
      }
      try {
        const page = await repoLogPage(repoPath, 0, HISTORY_PAGE_SIZE)
        if (historyReqSeq.current !== seq) return
        setCommits(page.commits)
        setHistoryHasMore(page.hasMore)
        setHistoryNextSkip(page.nextSkip)

        const currentSelected = selectedCommitRef.current
        const matching = currentSelected
          ? page.commits.find((c) => c.hash === currentSelected.hash) ?? null
          : null
        const target = matching ?? page.commits[0] ?? null
        if (!target || target.hash !== currentSelected?.hash) {
          await selectCommitAndInspect(repoPath, target)
        }
      } catch (err) {
        if (historyReqSeq.current === seq) {
          toast({
            title: t('workspace.toast.operationFailed'),
            description: formatInvokeError(err),
            variant: 'danger',
          })
        }
      } finally {
        if (historyReqSeq.current === seq && !silent) {
          setLoadingHistory(false)
        }
      }
    },
    [selectCommitAndInspect, t, toast],
  )

  const loadMoreHistory = useCallback(async () => {
    if (!activeRepoPath || !historyHasMore || loadingMoreHistory) return
    const seq = historyReqSeq.current
    setLoadingMoreHistory(true)
    try {
      const page = await repoLogPage(
        activeRepoPath,
        historyNextSkip,
        HISTORY_PAGE_SIZE,
      )
      if (historyReqSeq.current !== seq) return
      setCommits((prev) => {
        const seen = new Set(prev.map((c) => c.hash))
        const appended = page.commits.filter((c) => !seen.has(c.hash))
        return [...prev, ...appended]
      })
      setHistoryHasMore(page.hasMore)
      setHistoryNextSkip(page.nextSkip)
    } catch (err) {
      toast({
        title: t('workspace.toast.operationFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    } finally {
      setLoadingMoreHistory(false)
    }
  }, [activeRepoPath, historyHasMore, historyNextSkip, loadingMoreHistory, t, toast])

  useEffect(() => {
    void loadRepos()
    void refreshGitEnv()
  }, [loadRepos, refreshGitEnv])

  useEffect(() => {
    setSelectedFile(null)
    setActiveDiff(null)
    setStatus(null)
    setBranches([])
    setStashes([])
    setCommits([])
    setHistoryHasMore(false)
    setHistoryNextSkip(0)
    setSelectedCommit(null)
    setCommitFiles([])
    setSelectedHistoryFile(null)
    setHistoryDiff(null)

    if (activeRepoPath) {
      void refreshRepoStatus(activeRepoPath, null)
      void loadBranches(activeRepoPath)
      void loadStashes(activeRepoPath)
      void refreshHistory(activeRepoPath)
    }
  }, [activeRepoPath, loadBranches, loadStashes, refreshHistory, refreshRepoStatus])

  // Tauri 桌面端启用 Rust notify-debouncer-mini 监听（带失焦降频）；浏览器预览保留焦点刷新兜底
  useEffect(() => {
    if (!activeRepoPath) {
      if (isTauriRuntime()) {
        void repoWatchStop()
      }
      return
    }

    if (isTauriRuntime()) {
      let unlisten: (() => void) | null = null
      let cancelled = false

      void repoWatchStart(activeRepoPath).catch(() => {
        // 监听失败不阻塞手动刷新
      })

      void onRepoChanged((payload) => {
        if (cancelled) return
        if (payload.path !== activeRepoPath) return
        void refreshRepoStatus(activeRepoPath, undefined, true)
        void loadBranches(activeRepoPath, true)
        void loadStashes(activeRepoPath, true)
        if (activeViewRef.current === 'history') {
          void refreshHistory(activeRepoPath, true)
        }
      }).then((fn) => {
        if (cancelled) {
          fn()
        } else {
          unlisten = fn
        }
      })

      return () => {
        cancelled = true
        unlisten?.()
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
        void refreshRepoStatus(activeRepoPath, undefined, true)
      }, 400)
    }
    window.addEventListener('focus', handleFocus)
    return () => {
      window.removeEventListener('focus', handleFocus)
      if (timer !== null) {
        window.clearTimeout(timer)
      }
    }
  }, [activeRepoPath, loadBranches, loadStashes, refreshHistory, refreshRepoStatus])

  const handleSelectFile = useCallback(
    (file: StatusFile) => {
      setSelectedFile(file)
      if (activeRepoPath) {
        void loadDiffFor(activeRepoPath, file)
      }
    },
    [activeRepoPath, loadDiffFor],
  )

  const handleSelectCommit = useCallback(
    (commit: CommitSummary) => {
      if (!activeRepoPath) return
      void selectCommitAndInspect(activeRepoPath, commit)
    },
    [activeRepoPath, selectCommitAndInspect],
  )

  const handleSelectHistoryFile = useCallback(
    (file: CommitFileChange) => {
      setSelectedHistoryFile(file)
      if (activeRepoPath && selectedCommit) {
        void loadCommitDiffFor(activeRepoPath, selectedCommit.hash, file)
      }
    },
    [activeRepoPath, loadCommitDiffFor, selectedCommit],
  )

  const handleStagePaths = useCallback(
    async (paths: string[]) => {
      if (!activeRepoPath) return
      setMutating(true)
      try {
        await repoStage(activeRepoPath, paths)
        await refreshRepoStatus(activeRepoPath)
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
    [activeRepoPath, refreshRepoStatus, t, toast],
  )

  const handleUnstagePaths = useCallback(
    async (paths: string[]) => {
      if (!activeRepoPath) return
      setMutating(true)
      try {
        await repoUnstage(activeRepoPath, paths)
        await refreshRepoStatus(activeRepoPath)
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
    [activeRepoPath, refreshRepoStatus, t, toast],
  )

  const handleStageHunk = useCallback(
    async (diff: FileDiff, hunk: DiffHunk) => {
      if (!activeRepoPath) return
      setMutating(true)
      try {
        await repoApplyHunk(activeRepoPath, diff.fileHeader, hunk.rawPatch, 'stage')
        await refreshRepoStatus(activeRepoPath)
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
    [activeRepoPath, refreshRepoStatus, t, toast],
  )

  const handleUnstageHunk = useCallback(
    async (diff: FileDiff, hunk: DiffHunk) => {
      if (!activeRepoPath) return
      setMutating(true)
      try {
        await repoApplyHunk(activeRepoPath, diff.fileHeader, hunk.rawPatch, 'unstage')
        await refreshRepoStatus(activeRepoPath)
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
    [activeRepoPath, refreshRepoStatus, t, toast],
  )

  const handleConfirmDiscard = useCallback(async () => {
    if (!activeRepoPath || !pendingDiscard) return
    setMutating(true)
    try {
      if (pendingDiscard.type === 'file') {
        const { file } = pendingDiscard
        if (file.status === '?') {
          await repoDiscard(activeRepoPath, [], [file.path])
        } else {
          await repoDiscard(activeRepoPath, [file.path], [])
        }
      } else {
        await repoApplyHunk(
          activeRepoPath,
          pendingDiscard.diff.fileHeader,
          pendingDiscard.hunk.rawPatch,
          'discard',
        )
      }
      setPendingDiscard(null)
      toast({
        title: t('workspace.toast.discardSuccess'),
        variant: 'neutral',
        duration: 2200,
      })
      await refreshRepoStatus(activeRepoPath)
    } catch (err) {
      toast({
        title: t('workspace.toast.operationFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    } finally {
      setMutating(false)
    }
  }, [activeRepoPath, pendingDiscard, refreshRepoStatus, t, toast])

  const handleCommit = useCallback(
    async (message: string): Promise<boolean> => {
      if (!activeRepoPath) return false
      setCommitting(true)
      try {
        const result = await repoCommit(activeRepoPath, message)
        toast({
          title: t('workspace.toast.commitSuccess', { hash: result.hash }),
          variant: 'success',
          duration: 2800,
        })
        await Promise.all([
          refreshRepoStatus(activeRepoPath, null),
          loadBranches(activeRepoPath, true),
          refreshHistory(activeRepoPath),
        ])
        return true
      } catch (err) {
        toast({
          title: t('workspace.toast.commitFailed'),
          description: formatInvokeError(err),
          variant: 'danger',
        })
        return false
      } finally {
        setCommitting(false)
      }
    },
    [activeRepoPath, loadBranches, refreshHistory, refreshRepoStatus, t, toast],
  )

  const handleSwitchBranch = useCallback(
    async (branchName: string): Promise<boolean> => {
      if (!activeRepoPath) return false
      setMutating(true)
      try {
        await repoCheckout(activeRepoPath, branchName)
        toast({
          title: t('branch.switchedToast', { name: branchName }),
          variant: 'success',
          duration: 2200,
        })
        await Promise.all([
          refreshRepoStatus(activeRepoPath, null),
          loadBranches(activeRepoPath),
          refreshHistory(activeRepoPath),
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
    [activeRepoPath, loadBranches, refreshHistory, refreshRepoStatus, t, toast],
  )

  const handleCreateBranch = useCallback(
    async (name: string): Promise<boolean> => {
      if (!activeRepoPath) return false
      setMutating(true)
      try {
        await repoCreateBranch(activeRepoPath, name)
        toast({
          title: t('branch.createdToast', { name }),
          variant: 'success',
          duration: 2200,
        })
        await Promise.all([
          refreshRepoStatus(activeRepoPath, null),
          loadBranches(activeRepoPath),
          refreshHistory(activeRepoPath),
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
    [activeRepoPath, loadBranches, refreshHistory, refreshRepoStatus, t, toast],
  )

  const handleConfirmMergeBranch = useCallback(async () => {
    if (!activeRepoPath || !pendingMergeBranch) return
    const target = pendingMergeBranch
    setMutating(true)
    try {
      const res = await repoMergeBranch(activeRepoPath, target)
      setPendingMergeBranch(null)
      toast({
        title: t('branch.mergedToast', { name: target }),
        description: res.summary || undefined,
        variant: 'success',
        duration: 2600,
      })
      await Promise.all([
        refreshRepoStatus(activeRepoPath, null),
        loadBranches(activeRepoPath),
        refreshHistory(activeRepoPath),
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
  }, [
    activeRepoPath,
    loadBranches,
    pendingMergeBranch,
    refreshHistory,
    refreshRepoStatus,
    t,
    toast,
  ])

  const handleSync = useCallback(
    async (action: 'fetch' | 'pull' | 'push') => {
      if (!activeRepoPath || syncingAction) return
      setSyncingAction(action)
      const actionLabel = term(action)
      try {
        const res =
          action === 'fetch'
            ? await repoFetch(activeRepoPath)
            : action === 'pull'
              ? await repoPull(activeRepoPath)
              : await repoPush(activeRepoPath)
        toast({
          title: t('topbar.syncDone', { term: actionLabel }),
          description: res.summary || undefined,
          variant: 'success',
          duration: 2400,
        })
        await Promise.all([
          refreshRepoStatus(activeRepoPath),
          loadBranches(activeRepoPath),
          refreshHistory(activeRepoPath),
        ])
      } catch (err) {
        toast({
          title: t('topbar.syncFailed', { term: actionLabel }),
          description: formatInvokeError(err),
          variant: 'danger',
        })
      } finally {
        setSyncingAction(null)
      }
    },
    [
      activeRepoPath,
      loadBranches,
      refreshHistory,
      refreshRepoStatus,
      syncingAction,
      t,
      term,
      toast,
    ],
  )

  const handleStashPush = useCallback(
    async (message: string, includeUntracked: boolean): Promise<boolean> => {
      if (!activeRepoPath) return false
      setMutating(true)
      try {
        await repoStashPush(activeRepoPath, message || undefined, includeUntracked)
        toast({
          title: t('stash.savedToast'),
          variant: 'success',
          duration: 2200,
        })
        await Promise.all([
          refreshRepoStatus(activeRepoPath, null),
          loadStashes(activeRepoPath),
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
    [activeRepoPath, loadStashes, refreshRepoStatus, t, toast],
  )

  const handleStashApply = useCallback(
    async (reference: string): Promise<boolean> => {
      if (!activeRepoPath) return false
      setMutating(true)
      try {
        await repoStashApply(activeRepoPath, reference)
        toast({
          title: t('stash.appliedToast', { reference }),
          variant: 'success',
          duration: 2200,
        })
        await Promise.all([
          refreshRepoStatus(activeRepoPath),
          loadStashes(activeRepoPath),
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
    [activeRepoPath, loadStashes, refreshRepoStatus, t, toast],
  )

  const handleStashPop = useCallback(
    async (reference: string): Promise<boolean> => {
      if (!activeRepoPath) return false
      setMutating(true)
      try {
        await repoStashPop(activeRepoPath, reference)
        toast({
          title: t('stash.poppedToast', { reference }),
          variant: 'success',
          duration: 2200,
        })
        await Promise.all([
          refreshRepoStatus(activeRepoPath),
          loadStashes(activeRepoPath),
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
    [activeRepoPath, loadStashes, refreshRepoStatus, t, toast],
  )

  const handleConfirmDropStash = useCallback(async () => {
    if (!activeRepoPath || !pendingDropStash) return
    const target = pendingDropStash
    setMutating(true)
    try {
      await repoStashDrop(activeRepoPath, target.reference)
      setPendingDropStash(null)
      toast({
        title: t('stash.droppedToast', { reference: target.reference }),
        variant: 'neutral',
        duration: 2200,
      })
      await loadStashes(activeRepoPath)
    } catch (err) {
      toast({
        title: t('workspace.toast.operationFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    } finally {
      setMutating(false)
    }
  }, [activeRepoPath, loadStashes, pendingDropStash, t, toast])

  const handleOpenRepo = useCallback(async () => {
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
      const added = await repoAdd(selected)
      setRepos((prev) => [added, ...prev.filter((item) => item.id !== added.id)])
      setActiveRepoId(added.id)
      toast({
        title: t('workspace.toast.repoAdded', { name: added.name }),
        variant: 'success',
        duration: 2400,
      })
    } catch (err) {
      toast({
        title: t('workspace.toast.repoAddFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    }
  }, [t, toast])

  const handleRemoveRepo = useCallback(
    async (repo: RepoRecord) => {
      try {
        await repoRemove(repo.id)
        setRepos((prev) => {
          const next = prev.filter((item) => item.id !== repo.id)
          if (activeRepoId === repo.id) {
            setActiveRepoId(next[0]?.id ?? null)
          }
          return next
        })
        toast({
          title: t('workspace.toast.repoRemoved', { name: repo.name }),
          variant: 'neutral',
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
    [activeRepoId, t, toast],
  )

  const handleCopyPath = useCallback(
    async (path: string) => {
      try {
        await copyText(path)
        toast({
          title: t('workspace.toast.pathCopied'),
          variant: 'success',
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

  const handleCopyHash = useCallback(
    async (hash: string) => {
      try {
        await copyText(hash)
        toast({
          title: t('workspace.history.hashCopied', { hash: hash.slice(0, 7) }),
          variant: 'success',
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

  // 全局快捷键：⌘1/⌘2 切换视图，⌘O 打开本地仓库，⌘R 刷新，⌘, 开关设置弹窗
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) {
        return
      }
      const key = event.key.toLowerCase()

      if (key === ',') {
        event.preventDefault()
        setSettingsOpen((prev) => !prev)
        return
      }

      if (hasOpenDialog()) return

      if (key === '1') {
        event.preventDefault()
        setActiveView('changes')
      } else if (key === '2') {
        event.preventDefault()
        setActiveView('history')
      } else if (key === 'o') {
        event.preventDefault()
        void handleOpenRepo()
      } else if (key === 'r' && activeRepoPath) {
        event.preventDefault()
        void loadBranches(activeRepoPath)
        void loadStashes(activeRepoPath)
        if (activeViewRef.current === 'history') {
          void refreshHistory(activeRepoPath)
        } else {
          void refreshRepoStatus(activeRepoPath)
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [activeRepoPath, handleOpenRepo, loadBranches, loadStashes, refreshHistory, refreshRepoStatus])

  const pageTitle = activeRepo
    ? activeRepo.name
    : activeView === 'changes'
      ? t('shell.nav.changes')
      : t('shell.nav.history')

  const branchLabel = status?.branch ?? activeRepo?.headLabel ?? null
  const fetchTerm = term('fetch')
  const pullTerm = term('pull')
  const pushTerm = term('push')

  const branchSlot =
    activeRepo && branchLabel ? (
      <BranchPopover
        branchLabel={branchLabel}
        isDetached={status?.isDetached}
        branches={branches}
        loading={loadingBranches}
        mutating={mutating}
        onOpenPopover={() => void loadBranches(activeRepo.path)}
        onSwitchBranch={handleSwitchBranch}
        onCreateBranch={handleCreateBranch}
        onRequestMergeBranch={(name) => setPendingMergeBranch(name)}
      />
    ) : undefined

  const headerActions = (
    <>
      {activeRepo && (
        <div className="flex items-center gap-1.5">
          <Tooltip content={t('topbar.fetch', { term: fetchTerm })} side="bottom">
            <Button
              variant="secondary"
              size="icon-sm"
              isLoading={syncingAction === 'fetch'}
              disabled={syncingAction !== null}
              aria-label={t('topbar.fetch', { term: fetchTerm })}
              onClick={() => void handleSync('fetch')}
            >
              <Download className="h-3.5 w-3.5" strokeWidth={1.65} />
            </Button>
          </Tooltip>

          <Button
            variant="secondary"
            size="sm"
            isLoading={syncingAction === 'pull'}
            disabled={syncingAction !== null}
            leftIcon={<ArrowDown className="h-3.5 w-3.5" strokeWidth={1.65} />}
            onClick={() => void handleSync('pull')}
          >
            {t('topbar.pull', { term: pullTerm })}
          </Button>

          <Button
            variant="secondary"
            size="sm"
            isLoading={syncingAction === 'push'}
            disabled={syncingAction !== null}
            leftIcon={<ArrowUp className="h-3.5 w-3.5" strokeWidth={1.65} />}
            onClick={() => void handleSync('push')}
          >
            {t('topbar.push', { term: pushTerm })}
          </Button>
        </div>
      )}

      <Button
        variant="secondary"
        size="sm"
        leftIcon={<FolderPlus className="h-3.5 w-3.5" strokeWidth={1.65} />}
        onClick={() => void handleOpenRepo()}
      >
        {t('topbar.openRepo')}
      </Button>
    </>
  )

  return (
    <>
      <AppShell
        repos={repos}
        activeRepoId={activeRepoId}
        activeView={activeView}
        pageTitle={pageTitle}
        branchLabel={branchLabel}
        branchSlot={branchSlot}
        ahead={status?.ahead}
        behind={status?.behind}
        headerActions={headerActions}
        onSelectRepo={setActiveRepoId}
        onAddRepo={() => void handleOpenRepo()}
        onRemoveRepo={(repo) => void handleRemoveRepo(repo)}
        onSelectView={setActiveView}
        settingsOpen={settingsOpen}
        onOpenSettings={() => setSettingsOpen(true)}
      >
        <WorkspaceView
          activeRepo={activeRepo}
          activeView={activeView}
          gitEnv={gitEnv}
          checkingGit={checkingGit}
          status={status}
          loadingStatus={loadingStatus}
          mutating={mutating}
          committing={committing}
          selectedFile={selectedFile}
          activeDiff={activeDiff}
          loadingDiff={loadingDiff}
          diffMode={diffMode}
          pendingDiscard={pendingDiscard}
          stashes={stashes}
          loadingStashes={loadingStashes}
          pendingDropStash={pendingDropStash}
          pendingMergeBranch={pendingMergeBranch}
          commits={commits}
          historyHasMore={historyHasMore}
          loadingHistory={loadingHistory}
          loadingMoreHistory={loadingMoreHistory}
          selectedCommit={selectedCommit}
          commitFiles={commitFiles}
          loadingCommitFiles={loadingCommitFiles}
          selectedHistoryFile={selectedHistoryFile}
          historyDiff={historyDiff}
          loadingHistoryDiff={loadingHistoryDiff}
          onOpenRepo={() => void handleOpenRepo()}
          onRefreshStatus={() => activeRepoPath && void refreshRepoStatus(activeRepoPath)}
          onSelectFile={handleSelectFile}
          onDiffModeChange={setDiffMode}
          onStagePaths={(paths) => void handleStagePaths(paths)}
          onUnstagePaths={(paths) => void handleUnstagePaths(paths)}
          onRequestDiscardFile={(file) => setPendingDiscard({ type: 'file', file })}
          onStageHunk={(diff, hunk) => void handleStageHunk(diff, hunk)}
          onUnstageHunk={(diff, hunk) => void handleUnstageHunk(diff, hunk)}
          onRequestDiscardHunk={(diff, hunk) => setPendingDiscard({ type: 'hunk', diff, hunk })}
          onConfirmDiscard={handleConfirmDiscard}
          onCancelDiscard={() => setPendingDiscard(null)}
          onCommit={handleCommit}
          onOpenStashPopover={() => activeRepoPath && void loadStashes(activeRepoPath)}
          onStashPush={handleStashPush}
          onStashApply={handleStashApply}
          onStashPop={handleStashPop}
          onRequestDropStash={setPendingDropStash}
          onConfirmDropStash={handleConfirmDropStash}
          onCancelDropStash={() => setPendingDropStash(null)}
          onConfirmMergeBranch={handleConfirmMergeBranch}
          onCancelMergeBranch={() => setPendingMergeBranch(null)}
          onRefreshHistory={() => activeRepoPath && void refreshHistory(activeRepoPath)}
          onLoadMoreHistory={() => void loadMoreHistory()}
          onSelectCommit={handleSelectCommit}
          onSelectHistoryFile={handleSelectHistoryFile}
          onCopyHash={(hash) => void handleCopyHash(hash)}
          onCopyPath={(path) => void handleCopyPath(path)}
          onRevealPath={(path) => void handleRevealPath(path)}
        />
      </AppShell>

      <SettingsDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        activeSection={settingsSection}
        onSectionChange={setSettingsSection}
        gitEnv={gitEnv}
        onGitEnvRefresh={refreshGitEnv}
      />
    </>
  )
}

export default function App() {
  return (
    <MotionConfig reducedMotion="user">
      <I18nProvider>
        <ThemeProvider>
          <ToastProvider>
            <MonoGitWorkspace />
          </ToastProvider>
        </ThemeProvider>
      </I18nProvider>
    </MotionConfig>
  )
}
