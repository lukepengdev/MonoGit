import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  Download,
  FolderOpen,
  GitBranch,
  RefreshCw,
  X,
} from 'lucide-react'
import { Button, CapsuleBadge, Dialog, Eyebrow, Select, type SelectOption } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import {
  defaultCloneDir,
  onCloneProgress,
  openDirectoryDialog,
  parseRemoteInvokeError,
  readClipboardText,
  repoCloneCancel,
  repoCloneCheckPath,
  repoCloneStart,
  repoRemoteProbe,
  type ClonePathCheck,
  type CloneProgressEvent,
  type CloneRepoRequest,
  type RemoteAuthInput,
  type RemoteErrorKind,
  type RepoGroupRecord,
  type RepoRecord,
} from '@/lib/tauri'
import { cn } from '@/lib/utils'
import {
  extractRemoteHostForAuth,
  looksLikeGitRemoteUrl,
  normalizeRemoteUrlInput,
  parseRemoteUrl,
  validateFolderNameClient,
  validateRemoteUrlClient,
} from './remote-helpers'

const DEFAULT_BRANCH_VALUE = '__DEFAULT__'
const UNGROUPED_GROUP_VALUE = '__UNGROUPED__'

export interface CloneRepoDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  groups: readonly RepoGroupRecord[]
  initialGroupId?: string | null
  initialUrl?: string | null
  onCloned: (repo: RepoRecord, openImmediately: boolean) => void
  onOpenExistingRepo: (repoId: string) => void
  onRequestAuth: (
    host: string,
    reason?: string | null,
  ) => Promise<RemoteAuthInput | null>
}

interface CloneErrorState {
  kind: RemoteErrorKind | null
  message: string
}

/**
 * Mono 2.0 克隆远程仓库弹窗（方案 1A / 2A / 4A）：
 * 支持剪贴板识别、路径实时预检、可折叠分支探测与高级选项、流式 `--progress` 与可回滚取消。
 */
export function CloneRepoDialog({
  open,
  onOpenChange,
  groups,
  initialGroupId = null,
  initialUrl = null,
  onCloned,
  onOpenExistingRepo,
  onRequestAuth,
}: CloneRepoDialogProps) {
  const { t } = useI18n()
  const urlInputRef = useRef<HTMLInputElement>(null)

  const [urlInput, setUrlInput] = useState('')
  const [parentDir, setParentDir] = useState('')
  const [folderName, setFolderName] = useState('')
  const [folderTouched, setFolderTouched] = useState(false)
  const [clipboardUrl, setClipboardUrl] = useState<string | null>(null)
  const [pathCheck, setPathCheck] = useState<ClonePathCheck | null>(null)

  const [showAdvanced, setShowAdvanced] = useState(false)
  const [probingBranches, setProbingBranches] = useState(false)
  const [probedBranches, setProbedBranches] = useState<string[]>([])
  const [detectedDefaultBranch, setDetectedDefaultBranch] = useState<string | null>(null)
  const [probeFeedback, setProbeFeedback] = useState<string | null>(null)
  const [selectedBranch, setSelectedBranch] = useState(DEFAULT_BRANCH_VALUE)
  const [selectedGroupId, setSelectedGroupId] = useState(UNGROUPED_GROUP_VALUE)
  const [shallow, setShallow] = useState(false)
  const [recurseSubmodules, setRecurseSubmodules] = useState(false)
  const [openAfterClone, setOpenAfterClone] = useState(true)

  const [isCloning, setIsCloning] = useState(false)
  const [isCancelling, setIsCancelling] = useState(false)
  const [progress, setProgress] = useState<CloneProgressEvent | null>(null)
  const [cloneError, setCloneError] = useState<CloneErrorState | null>(null)

  // 防竞态守卫：先挂监听器并在 repoCloneStart 返回前缓冲事件，按 taskId 精确回放
  const isOpenRef = useRef(open)
  isOpenRef.current = open
  const openAfterCloneRef = useRef(openAfterClone)
  openAfterCloneRef.current = openAfterClone
  const activeTaskIdRef = useRef<string | null>(null)
  const startingCloneRef = useRef(false)
  const bufferedEventsRef = useRef<CloneProgressEvent[]>([])
  const lastRequestRef = useRef<CloneRepoRequest | null>(null)

  const parsedUrl = useMemo(() => parseRemoteUrl(urlInput), [urlInput])
  const urlValidation = useMemo(() => validateRemoteUrlClient(urlInput), [urlInput])
  const folderValidation = useMemo(
    () => validateFolderNameClient(folderName),
    [folderName],
  )

  const applyUrlValue = useCallback(
    (nextRaw: string, forceFolderUpdate = false) => {
      setUrlInput(nextRaw)
      setCloneError(null)
      setProbeFeedback(null)
      setProbedBranches([])
      setDetectedDefaultBranch(null)
      setSelectedBranch(DEFAULT_BRANCH_VALUE)

      const parsed = parseRemoteUrl(nextRaw)
      if ((!folderTouched || forceFolderUpdate) && parsed.repoName) {
        setFolderName(parsed.repoName)
      } else if ((!folderTouched || forceFolderUpdate) && !nextRaw.trim()) {
        setFolderName('')
      }
    },
    [folderTouched],
  )

  // 打开时重置状态、拉取默认克隆目录并检测剪贴板 Git 地址
  useEffect(() => {
    if (!open) {
      activeTaskIdRef.current = null
      startingCloneRef.current = false
      bufferedEventsRef.current = []
      return
    }

    let cancelled = false
    const cleanInitial = initialUrl ? normalizeRemoteUrlInput(initialUrl) : ''
    const initialParsed = parseRemoteUrl(cleanInitial)

    setUrlInput(cleanInitial)
    setFolderName(initialParsed.repoName ?? '')
    setFolderTouched(false)
    setClipboardUrl(null)
    setPathCheck(null)
    setShowAdvanced(Boolean(initialGroupId))
    setProbingBranches(false)
    setProbedBranches([])
    setDetectedDefaultBranch(null)
    setProbeFeedback(null)
    setSelectedBranch(DEFAULT_BRANCH_VALUE)
    setSelectedGroupId(initialGroupId?.trim() ? initialGroupId : UNGROUPED_GROUP_VALUE)
    setShallow(false)
    setRecurseSubmodules(false)
    setOpenAfterClone(true)
    setIsCloning(false)
    setIsCancelling(false)
    setProgress(null)
    setCloneError(null)
    activeTaskIdRef.current = null
    startingCloneRef.current = false
    bufferedEventsRef.current = []
    lastRequestRef.current = null

    void defaultCloneDir().then((dir) => {
      if (!cancelled && dir) {
        setParentDir(dir)
      }
    })

    if (!cleanInitial) {
      void readClipboardText().then((clip) => {
        if (cancelled || !clip) return
        if (looksLikeGitRemoteUrl(clip)) {
          setClipboardUrl(normalizeRemoteUrlInput(clip))
        }
      })
    }

    return () => {
      cancelled = true
    }
  }, [initialGroupId, initialUrl, open])

  // 防抖路径预检
  useEffect(() => {
    if (!open || isCloning) return
    const trimmedDir = parentDir.trim()
    const trimmedFolder = folderName.trim()
    if (!trimmedDir || !validateFolderNameClient(trimmedFolder).valid) {
      setPathCheck(null)
      return
    }

    let stale = false
    const timer = window.setTimeout(() => {
      void repoCloneCheckPath(trimmedDir, trimmedFolder).then((res) => {
        if (!stale) {
          setPathCheck(res)
        }
      })
    }, 200)

    return () => {
      stale = true
      window.clearTimeout(timer)
    }
  }, [folderName, isCloning, open, parentDir])

  const startCloneRef = useRef<
    (request: CloneRepoRequest, auth: RemoteAuthInput | null) => Promise<void>
  >(async () => {})

  const applyProgressPayload = useCallback(
    (payload: CloneProgressEvent): boolean => {
      setProgress(payload)

      if (payload.phase === 'done' && payload.repo) {
        setIsCloning(false)
        activeTaskIdRef.current = null
        onCloned(payload.repo, openAfterCloneRef.current)
        onOpenChange(false)
        return true
      }

      if (payload.phase === 'cancelled') {
        setIsCloning(false)
        setIsCancelling(false)
        activeTaskIdRef.current = null
        return true
      }

      if (payload.phase === 'failed') {
        setIsCloning(false)
        setIsCancelling(false)
        activeTaskIdRef.current = null

        const req = lastRequestRef.current
        const urlMeta = req ? parseRemoteUrl(req.url) : null
        const canRetryHttpAuth =
          payload.errorKind === 'auth-required' &&
          req !== null &&
          (urlMeta?.protocol === 'http' || urlMeta?.protocol === 'https')

        if (canRetryHttpAuth && req) {
          void (async () => {
            const auth = await onRequestAuth(
              extractRemoteHostForAuth(req.url),
              payload.message,
            )
            if (!isOpenRef.current) return
            if (auth) {
              await startCloneRef.current(req, auth)
            } else {
              setCloneError({
                kind: payload.errorKind,
                message: payload.message,
              })
            }
          })()
          return true
        }

        setCloneError({
          kind: payload.errorKind,
          message: payload.message,
        })
        return true
      }

      return false
    },
    [onCloned, onOpenChange, onRequestAuth],
  )

  const startCloneWithAuth = useCallback(
    async (request: CloneRepoRequest, auth: RemoteAuthInput | null) => {
      lastRequestRef.current = request
      bufferedEventsRef.current = []
      activeTaskIdRef.current = null
      startingCloneRef.current = true
      setIsCloning(true)
      setIsCancelling(false)
      setCloneError(null)
      setProgress({
        taskId: '',
        phase: 'starting',
        percent: null,
        message: '',
        errorKind: null,
        repo: null,
      })

      try {
        const res = await repoCloneStart(request, auth)
        if (!isOpenRef.current) {
          startingCloneRef.current = false
          void repoCloneCancel(res.taskId)
          return
        }
        activeTaskIdRef.current = res.taskId
        startingCloneRef.current = false

        const queued = bufferedEventsRef.current.filter(
          (item) => item.taskId === res.taskId,
        )
        bufferedEventsRef.current = []
        for (const item of queued) {
          if (applyProgressPayload(item)) {
            return
          }
        }
      } catch (err) {
        startingCloneRef.current = false
        bufferedEventsRef.current = []
        setIsCloning(false)
        setIsCancelling(false)
        const parsed = parseRemoteInvokeError(err)
        setCloneError({ kind: parsed.kind, message: parsed.message })
      }
    },
    [applyProgressPayload],
  )
  startCloneRef.current = startCloneWithAuth

  const handleProgressEvent = useCallback(
    (payload: CloneProgressEvent) => {
      if (startingCloneRef.current && !activeTaskIdRef.current) {
        bufferedEventsRef.current.push(payload)
        return
      }
      if (!activeTaskIdRef.current || payload.taskId !== activeTaskIdRef.current) {
        return
      }

      applyProgressPayload(payload)
    },
    [applyProgressPayload],
  )

  useEffect(() => {
    if (!open) return
    let unlistenFn: (() => void) | null = null
    let disposed = false

    void onCloneProgress(handleProgressEvent).then((fn) => {
      if (disposed) {
        fn()
      } else {
        unlistenFn = fn
      }
    })

    return () => {
      disposed = true
      unlistenFn?.()
    }
  }, [handleProgressEvent, open])

  const handlePickParentDir = async () => {
    const picked = await openDirectoryDialog(t('dialog.chooseCloneDirTitle'))
    if (picked) {
      setParentDir(picked)
      setCloneError(null)
    }
  }

  const handleProbeBranches = async () => {
    if (!urlValidation.valid || probingBranches) return
    const targetUrl = parsedUrl.normalized
    setProbingBranches(true)
    setProbeFeedback(null)

    try {
      let result = await repoRemoteProbe(targetUrl, null)
      if (
        !result.reachable &&
        result.errorKind === 'auth-required' &&
        (parsedUrl.protocol === 'http' || parsedUrl.protocol === 'https')
      ) {
        const auth = await onRequestAuth(
          extractRemoteHostForAuth(targetUrl),
          result.errorMessage,
        )
        if (auth) {
          result = await repoRemoteProbe(targetUrl, null, auth)
        }
      }

      if (result.reachable) {
        setProbedBranches(result.branches)
        setDetectedDefaultBranch(result.defaultBranch)
        setProbeFeedback(
          result.branches.length > 0
            ? t('remote.clone.branchesLoaded', { count: result.branches.length })
            : t('remote.clone.branchesEmpty'),
        )
      } else {
        setProbeFeedback(result.errorMessage ?? t('error.actionFailed'))
      }
    } catch (err) {
      setProbeFeedback(parseRemoteInvokeError(err).message)
    } finally {
      setProbingBranches(false)
    }
  }

  const handleStartClone = () => {
    if (!urlValidation.valid || !folderValidation.valid || !parentDir.trim()) return
    const request: CloneRepoRequest = {
      url: parsedUrl.normalized,
      parentDir: parentDir.trim(),
      folderName: folderName.trim(),
      branch: selectedBranch === DEFAULT_BRANCH_VALUE ? null : selectedBranch,
      depth: shallow ? 1 : null,
      recurseSubmodules,
      groupId: selectedGroupId === UNGROUPED_GROUP_VALUE ? null : selectedGroupId,
    }
    void startCloneWithAuth(request, null)
  }

  const handleCancelClone = async () => {
    const taskId = activeTaskIdRef.current
    if (!taskId || isCancelling) return
    setIsCancelling(true)
    await repoCloneCancel(taskId)
  }

  const branchOptions = useMemo<SelectOption[]>(() => {
    const defaultLabel = detectedDefaultBranch
      ? t('remote.clone.branchDetectedDefault', { branch: detectedDefaultBranch })
      : t('remote.clone.branchDefaultOption')
    const opts: SelectOption[] = [
      { value: DEFAULT_BRANCH_VALUE, label: defaultLabel },
    ]
    for (const branch of probedBranches) {
      opts.push({ value: branch, label: branch })
    }
    return opts
  }, [detectedDefaultBranch, probedBranches, t])

  const groupOptions = useMemo<SelectOption[]>(
    () => [
      { value: UNGROUPED_GROUP_VALUE, label: t('remote.clone.ungroupedOption') },
      ...groups.map((g) => ({ value: g.id, label: g.name })),
    ],
    [groups, t],
  )

  const pathBlockingError =
    pathCheck !== null &&
    (Boolean(pathCheck.existingRepoId) ||
      pathCheck.status === 'non-empty' ||
      pathCheck.status === 'not-a-dir' ||
      pathCheck.status === 'parent-missing' ||
      pathCheck.status === 'invalid')

  const canSubmit =
    !isCloning &&
    urlValidation.valid &&
    folderValidation.valid &&
    parentDir.trim().length > 0 &&
    !pathBlockingError

  const protocolLabel = (() => {
    if (!urlInput.trim()) return null
    if (parsedUrl.protocol === 'file') return t('remote.protocol.local')
    return parsedUrl.protocol.toUpperCase()
  })()

  const urlErrorText = (() => {
    if (!urlInput.trim() || urlValidation.valid) return null
    if (urlValidation.reason === 'unsafe') return t('remote.validation.urlUnsafe')
    if (urlValidation.reason === 'invalid') return t('remote.validation.urlInvalid')
    return t('remote.validation.urlEmpty')
  })()

  const folderErrorText = (() => {
    if (!folderName.trim() || folderValidation.valid) return null
    return t('remote.validation.folderInvalid')
  })()

  const pathMessage = (() => {
    if (!pathCheck) return null
    if (pathCheck.existingRepoId) {
      return { tone: 'danger' as const, text: t('remote.clone.pathManaged') }
    }
    switch (pathCheck.status) {
      case 'available':
        return { tone: 'muted' as const, text: t('remote.clone.pathAvailable') }
      case 'empty-dir':
        return { tone: 'success' as const, text: t('remote.clone.pathEmptyDir') }
      case 'non-empty':
        return { tone: 'danger' as const, text: t('remote.clone.pathNonEmpty') }
      case 'not-a-dir':
        return { tone: 'danger' as const, text: t('remote.clone.pathNotADir') }
      case 'parent-missing':
        return { tone: 'danger' as const, text: t('remote.clone.pathParentMissing') }
      default:
        return { tone: 'danger' as const, text: t('remote.clone.pathInvalid') }
    }
  })()

  const phaseLabel = (() => {
    const p = progress?.phase ?? 'starting'
    switch (p) {
      case 'counting':
        return t('remote.clone.phase.counting')
      case 'compressing':
        return t('remote.clone.phase.compressing')
      case 'receiving':
        return t('remote.clone.phase.receiving')
      case 'resolving':
        return t('remote.clone.phase.resolving')
      case 'finishing':
        return t('remote.clone.phase.finishing')
      case 'submodules':
        return t('remote.clone.phase.submodules')
      case 'done':
        return t('remote.clone.phase.done')
      case 'cancelled':
        return t('remote.clone.phase.cancelled')
      case 'failed':
        return t('remote.clone.phase.failed')
      default:
        return t('remote.clone.phase.starting')
    }
  })()

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && isCloning) return
        onOpenChange(next)
      }}
      title={t('remote.clone.title')}
      description={isCloning ? undefined : t('remote.clone.description')}
      size="md"
      initialFocusRef={urlInputRef}
      footer={
        isCloning ? (
          <Button
            variant="destructive"
            size="md"
            isLoading={isCancelling}
            disabled={!activeTaskIdRef.current}
            onClick={() => void handleCancelClone()}
          >
            {isCancelling ? t('remote.clone.cancelling') : t('remote.clone.cancel')}
          </Button>
        ) : (
          <>
            <Button
              variant="secondary"
              size="md"
              onClick={() => onOpenChange(false)}
            >
              {t('ui.cancel')}
            </Button>
            <Button
              variant="primary"
              size="md"
              disabled={!canSubmit}
              leftIcon={<Download className="h-3.5 w-3.5" strokeWidth={1.75} />}
              onClick={handleStartClone}
            >
              {t('remote.clone.submit')}
            </Button>
          </>
        )
      }
    >
      {isCloning ? (
        <div className="space-y-4">
          <div className="rounded-[var(--radius-card)] border border-[var(--border)] bg-[var(--surface-raised)] p-4">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <Eyebrow>CLONING</Eyebrow>
                <p className="type-body-medium mt-0.5 truncate text-[var(--text-primary)]">
                  {t('remote.clone.progressHeading', {
                    target: folderName.trim() || parsedUrl.repoName || parsedUrl.displayTarget,
                  })}
                </p>
              </div>
              <CapsuleBadge variant="subtle" dot mono>
                {phaseLabel}
              </CapsuleBadge>
            </div>

            <div className="mt-4 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="type-meta-mono truncate text-[var(--text-secondary)]">
                  {progress?.message || parsedUrl.displayTarget}
                </span>
                {typeof progress?.percent === 'number' && (
                  <span className="type-meta-mono shrink-0 tabular-nums text-[var(--text-primary)]">
                    {progress.percent}%
                  </span>
                )}
              </div>

              <div className="h-1.5 w-full overflow-hidden rounded-[var(--radius-pill)] bg-[var(--border)]">
                {typeof progress?.percent === 'number' ? (
                  <div
                    className="h-full rounded-[var(--radius-pill)] bg-[var(--accent)] transition-[width] duration-150"
                    style={{ width: `${Math.max(4, Math.min(100, progress.percent))}%` }}
                  />
                ) : (
                  <div className="h-full w-2/5 animate-pulse rounded-[var(--radius-pill)] bg-[var(--accent)]" />
                )}
              </div>
            </div>
          </div>

          {pathCheck?.targetPath && (
            <p className="type-meta-mono truncate px-1 text-[var(--text-tertiary)]">
              {pathCheck.targetPath}
            </p>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {clipboardUrl && !urlInput.trim() && (
            <div className="flex items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 py-2">
              <button
                type="button"
                onClick={() => {
                  applyUrlValue(clipboardUrl, true)
                  setClipboardUrl(null)
                }}
                className="focus-ring flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-[var(--radius-xs)] text-left"
              >
                <ClipboardPaste
                  className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]"
                  strokeWidth={1.75}
                />
                <span className="type-compact-medium shrink-0 text-[var(--text-primary)]">
                  {t('remote.clone.clipboardHint')}
                </span>
                <span className="type-meta-mono truncate text-[var(--text-tertiary)]">
                  {clipboardUrl}
                </span>
              </button>
              <button
                type="button"
                onClick={() => setClipboardUrl(null)}
                aria-label={t('remote.clone.clipboardDismiss')}
                className="focus-ring inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3.5 w-3.5" strokeWidth={1.75} />
              </button>
            </div>
          )}

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="clone-repo-url"
                className="type-compact-medium text-[var(--text-secondary)]"
              >
                {t('remote.clone.urlLabel')}
              </label>
              {protocolLabel && (
                <CapsuleBadge variant="subtle" mono>
                  {protocolLabel}
                </CapsuleBadge>
              )}
            </div>
            <input
              ref={urlInputRef}
              id="clone-repo-url"
              type="text"
              value={urlInput}
              onChange={(event) => applyUrlValue(event.target.value)}
              placeholder={t('remote.clone.urlPlaceholder')}
              className="type-body focus-ring h-9 w-full rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 font-mono text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-quaternary)] focus:border-[var(--border-hover)]"
            />
            {urlErrorText && (
              <p className="type-meta text-[var(--danger)]">{urlErrorText}</p>
            )}
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="clone-parent-dir"
              className="type-compact-medium block text-[var(--text-secondary)]"
            >
              {t('remote.clone.parentDirLabel')}
            </label>
            <div className="flex items-center gap-2">
              <input
                id="clone-parent-dir"
                type="text"
                value={parentDir}
                onChange={(event) => {
                  setParentDir(event.target.value)
                  setCloneError(null)
                }}
                placeholder={t('remote.clone.parentDirPlaceholder')}
                className="type-body focus-ring h-9 min-w-0 flex-1 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 font-mono text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-quaternary)] focus:border-[var(--border-hover)]"
              />
              <Button
                type="button"
                variant="secondary"
                size="md"
                leftIcon={<FolderOpen className="h-3.5 w-3.5" strokeWidth={1.75} />}
                onClick={() => void handlePickParentDir()}
                className="shrink-0"
              >
                {t('remote.clone.pickDirButton')}
              </Button>
            </div>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="clone-folder-name"
              className="type-compact-medium block text-[var(--text-secondary)]"
            >
              {t('remote.clone.folderNameLabel')}
            </label>
            <input
              id="clone-folder-name"
              type="text"
              value={folderName}
              onChange={(event) => {
                setFolderTouched(true)
                setFolderName(event.target.value)
                setCloneError(null)
              }}
              placeholder={t('remote.clone.folderNamePlaceholder')}
              className="type-body focus-ring h-9 w-full rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 font-mono text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-quaternary)] focus:border-[var(--border-hover)]"
            />
            {folderErrorText && (
              <p className="type-meta text-[var(--danger)]">{folderErrorText}</p>
            )}
          </div>

          {pathCheck && (
            <div className="rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 py-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="type-meta text-[var(--text-tertiary)]">
                  {t('remote.clone.targetPreviewLabel')}
                </span>
                {pathCheck.existingRepoId && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      if (pathCheck.existingRepoId) {
                        onOpenChange(false)
                        onOpenExistingRepo(pathCheck.existingRepoId)
                      }
                    }}
                  >
                    {t('remote.clone.openExisting')}
                  </Button>
                )}
              </div>
              {pathCheck.targetPath && (
                <p className="type-meta-mono mt-0.5 truncate text-[var(--text-primary)]">
                  {pathCheck.targetPath}
                </p>
              )}
              {pathMessage && (
                <p
                  className={cn(
                    'type-meta mt-1 flex items-center gap-1.5',
                    pathMessage.tone === 'danger' && 'text-[var(--danger)]',
                    pathMessage.tone === 'success' && 'text-[var(--success)]',
                    pathMessage.tone === 'muted' && 'text-[var(--text-tertiary)]',
                  )}
                >
                  {pathMessage.tone === 'success' && (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
                  )}
                  <span>{pathMessage.text}</span>
                </p>
              )}
            </div>
          )}

          {/* 可折叠高级选项 */}
          <div className="rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)]">
            <button
              type="button"
              onClick={() => setShowAdvanced((prev) => !prev)}
              aria-expanded={showAdvanced}
              className="focus-ring flex h-9 w-full cursor-pointer items-center justify-between px-3 text-left"
            >
              <span className="type-compact-medium text-[var(--text-secondary)]">
                {t('remote.clone.advancedToggle')}
              </span>
              {showAdvanced ? (
                <ChevronDown
                  className="h-4 w-4 text-[var(--text-tertiary)]"
                  strokeWidth={1.75}
                />
              ) : (
                <ChevronRight
                  className="h-4 w-4 text-[var(--text-tertiary)]"
                  strokeWidth={1.75}
                />
              )}
            </button>

            {showAdvanced && (
              <div className="space-y-3 border-t border-[var(--border-subtle)] px-3 py-3">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="type-meta text-[var(--text-secondary)]">
                      {t('remote.clone.branchLabel')}
                    </span>
                    <button
                      type="button"
                      disabled={!urlValidation.valid || probingBranches}
                      onClick={() => void handleProbeBranches()}
                      className="focus-ring type-meta inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-xs)] px-1.5 py-0.5 text-[var(--text-secondary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <RefreshCw
                        className={cn('h-3 w-3', probingBranches && 'animate-spin')}
                        strokeWidth={1.75}
                      />
                      <span>
                        {probingBranches
                          ? t('remote.clone.probingBranches')
                          : t('remote.clone.probeBranches')}
                      </span>
                    </button>
                  </div>
                  <Select
                    options={branchOptions}
                    value={selectedBranch}
                    ariaLabel={t('remote.clone.branchLabel')}
                    onChange={setSelectedBranch}
                  />
                  {probeFeedback && (
                    <p className="type-meta flex items-center gap-1.5 text-[var(--text-tertiary)]">
                      <GitBranch className="h-3 w-3 shrink-0" strokeWidth={1.75} />
                      <span>{probeFeedback}</span>
                    </p>
                  )}
                </div>

                {groups.length > 0 && (
                  <div className="space-y-1.5">
                    <span className="type-meta block text-[var(--text-secondary)]">
                      {t('remote.clone.groupLabel')}
                    </span>
                    <Select
                      options={groupOptions}
                      value={selectedGroupId}
                      ariaLabel={t('remote.clone.groupLabel')}
                      onChange={setSelectedGroupId}
                    />
                  </div>
                )}

                <div className="space-y-2 pt-0.5">
                  <label className="type-compact flex cursor-pointer items-center gap-2.5 text-[var(--text-primary)]">
                    <input
                      type="checkbox"
                      checked={shallow}
                      onChange={(event) => setShallow(event.target.checked)}
                      className="h-4 w-4 shrink-0 cursor-pointer accent-[var(--accent)]"
                    />
                    <span>{t('remote.clone.shallowLabel')}</span>
                  </label>
                  <label className="type-compact flex cursor-pointer items-center gap-2.5 text-[var(--text-primary)]">
                    <input
                      type="checkbox"
                      checked={recurseSubmodules}
                      onChange={(event) => setRecurseSubmodules(event.target.checked)}
                      className="h-4 w-4 shrink-0 cursor-pointer accent-[var(--accent)]"
                    />
                    <span>{t('remote.clone.submodulesLabel')}</span>
                  </label>
                  <label className="type-compact flex cursor-pointer items-center gap-2.5 text-[var(--text-primary)]">
                    <input
                      type="checkbox"
                      checked={openAfterClone}
                      onChange={(event) => setOpenAfterClone(event.target.checked)}
                      className="h-4 w-4 shrink-0 cursor-pointer accent-[var(--accent)]"
                    />
                    <span>{t('remote.clone.openAfterCloneLabel')}</span>
                  </label>
                </div>
              </div>
            )}
          </div>

          {cloneError && (
            <div className="space-y-1 rounded-[var(--radius-control)] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3.5 py-2.5">
              <Eyebrow className="text-[var(--danger)]">ERROR</Eyebrow>
              <p className="type-compact break-words text-[var(--text-primary)]">
                {cloneError.message}
              </p>
              {cloneError.kind === 'host-key-unverified' && (
                <p className="type-meta text-[var(--text-secondary)]">
                  {t('remote.error.hostKeyHint')}
                </p>
              )}
              {cloneError.kind === 'ssh-key-rejected' && (
                <p className="type-meta text-[var(--text-secondary)]">
                  {t('remote.error.sshKeyHint')}
                </p>
              )}
            </div>
          )}
        </div>
      )}
    </Dialog>
  )
}
