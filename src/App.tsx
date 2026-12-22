import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { MotionConfig } from 'framer-motion'
import { FolderPlus } from 'lucide-react'
import { AppShell } from '@/components/layout/AppShell'
import type { WorkspaceViewId } from '@/components/layout/Sidebar'
import { Button, ToastProvider, hasOpenDialog, useToast } from '@/components/ui'
import { I18nProvider, useI18n } from '@/lib/i18n'
import {
  copyText,
  formatInvokeError,
  gitEnvironment,
  isTauriRuntime,
  openDirectoryDialog,
  repoAdd,
  repoApplyHunk,
  repoCommit,
  repoDiffFile,
  repoDiscard,
  repoList,
  repoRemove,
  repoStage,
  repoStatus,
  repoUnstage,
  revealInFileManager,
  type DiffHunk,
  type FileDiff,
  type GitEnvironment,
  type RepoRecord,
  type RepoStatus,
  type StatusFile,
} from '@/lib/tauri'
import { ThemeProvider } from '@/lib/theme'
import { SettingsDialog, type SettingsSectionId } from '@/modules/settings/SettingsDialog'
import type { DiffViewMode } from '@/modules/workspace/DiffViewerPane'
import { WorkspaceView, type PendingDiscard } from '@/modules/workspace/WorkspaceView'

const DIFF_MODE_STORAGE_KEY = 'monogit.diffMode'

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
  const { t } = useI18n()
  const { toast } = useToast()

  const [repos, setRepos] = useState<RepoRecord[]>([])
  const [activeRepoId, setActiveRepoId] = useState<string | null>(null)
  const [activeView, setActiveView] = useState<WorkspaceViewId>('changes')
  const [gitEnv, setGitEnv] = useState<GitEnvironment | null>(null)
  const [checkingGit, setCheckingGit] = useState(true)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId>('general')

  const [status, setStatus] = useState<RepoStatus | null>(null)
  const [loadingStatus, setLoadingStatus] = useState(false)
  const [selectedFile, setSelectedFile] = useState<StatusFile | null>(null)
  const [activeDiff, setActiveDiff] = useState<FileDiff | null>(null)
  const [loadingDiff, setLoadingDiff] = useState(false)
  const [diffMode, setDiffModeState] = useState<DiffViewMode>(readInitialDiffMode)
  const [mutating, setMutating] = useState(false)
  const [committing, setCommitting] = useState(false)
  const [pendingDiscard, setPendingDiscard] = useState<PendingDiscard | null>(null)

  const statusReqSeq = useRef(0)
  const diffReqSeq = useRef(0)
  const selectedFileRef = useRef<StatusFile | null>(null)
  selectedFileRef.current = selectedFile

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
    async (repoPath: string | null, preferredFile?: StatusFile | null) => {
      const seq = ++statusReqSeq.current
      if (!repoPath) {
        setStatus(null)
        setSelectedFile(null)
        setActiveDiff(null)
        setLoadingStatus(false)
        return
      }
      setLoadingStatus(true)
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
        if (statusReqSeq.current === seq) {
          setLoadingStatus(false)
        }
      }
    },
    [loadDiffFor, t, toast],
  )

  useEffect(() => {
    void loadRepos()
    void refreshGitEnv()
  }, [loadRepos, refreshGitEnv])

  useEffect(() => {
    setSelectedFile(null)
    setActiveDiff(null)
    setStatus(null)
    if (activeRepoPath) {
      void refreshRepoStatus(activeRepoPath, null)
    }
  }, [activeRepoPath, refreshRepoStatus])

  // 窗口重新聚焦时防抖刷新工作区变更（适配从外部编辑器或终端切换回来的高频审阅流）
  useEffect(() => {
    if (!activeRepoPath) return
    let timer: number | null = null
    const handleFocus = () => {
      if (timer !== null) {
        window.clearTimeout(timer)
      }
      timer = window.setTimeout(() => {
        timer = null
        void refreshRepoStatus(activeRepoPath)
      }, 400)
    }
    window.addEventListener('focus', handleFocus)
    return () => {
      window.removeEventListener('focus', handleFocus)
      if (timer !== null) {
        window.clearTimeout(timer)
      }
    }
  }, [activeRepoPath, refreshRepoStatus])

  const handleSelectFile = useCallback(
    (file: StatusFile) => {
      setSelectedFile(file)
      if (activeRepoPath) {
        void loadDiffFor(activeRepoPath, file)
      }
    },
    [activeRepoPath, loadDiffFor],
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
        await refreshRepoStatus(activeRepoPath, null)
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
    [activeRepoPath, refreshRepoStatus, t, toast],
  )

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
        void refreshRepoStatus(activeRepoPath)
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [activeRepoPath, handleOpenRepo, refreshRepoStatus])

  const pageTitle = activeRepo
    ? activeRepo.name
    : activeView === 'changes'
      ? t('shell.nav.changes')
      : t('shell.nav.history')

  return (
    <>
      <AppShell
        repos={repos}
        activeRepoId={activeRepoId}
        activeView={activeView}
        pageTitle={pageTitle}
        branchLabel={status?.branch ?? activeRepo?.headLabel}
        ahead={status?.ahead}
        behind={status?.behind}
        headerActions={
          <Button
            variant="secondary"
            size="sm"
            leftIcon={<FolderPlus className="h-3.5 w-3.5" strokeWidth={1.65} />}
            onClick={() => void handleOpenRepo()}
          >
            {t('topbar.openRepo')}
          </Button>
        }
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
