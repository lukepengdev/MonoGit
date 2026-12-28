import { useCallback, useEffect, useRef, useState } from 'react'
import {
  appCancelUpdateDownload,
  appCheckUpdate,
  appDownloadUpdate,
  appInstallAndRelaunch,
  formatInvokeError,
  isTauriRuntime,
  kvGet,
  kvSet,
  onOpenUpdater,
  onUpdateProgress,
  type UpdateCheckResult,
  type UpdateDownloadProgress,
  type UpdateInstallResult,
} from '@/lib/tauri'
import {
  UPDATER_AUTO_CHECK_KV_KEY,
  UPDATER_IGNORED_VERSION_KV_KEY,
  shouldShowUpdatePill,
  type UpdaterUiPhase,
} from './updater-helpers'

export interface AppUpdaterController {
  dialogOpen: boolean
  setDialogOpen: (open: boolean) => void
  phase: UpdaterUiPhase
  checkResult: UpdateCheckResult | null
  progress: UpdateDownloadProgress | null
  installResult: UpdateInstallResult | null
  errorMessage: string | null
  autoCheck: boolean
  showPill: boolean
  openUpdater: () => void
  checkNow: (silent?: boolean) => Promise<void>
  startDownload: () => Promise<void>
  cancelDownload: () => Promise<void>
  installAndRelaunch: () => Promise<void>
  ignoreCurrentVersion: () => Promise<void>
  setAutoCheckEnabled: (enabled: boolean) => Promise<void>
}

export function useAppUpdater(): AppUpdaterController {
  const [dialogOpen, setDialogOpen] = useState(false)
  const [phase, setPhase] = useState<UpdaterUiPhase>('idle')
  const [checkResult, setCheckResult] = useState<UpdateCheckResult | null>(null)
  const [progress, setProgress] = useState<UpdateDownloadProgress | null>(null)
  const [installResult, setInstallResult] = useState<UpdateInstallResult | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [autoCheck, setAutoCheck] = useState<boolean | null>(null)
  const [ignoredVersion, setIgnoredVersion] = useState<string | null>(null)

  const phaseRef = useRef(phase)
  phaseRef.current = phase
  const startupCheckedRef = useRef(false)
  const silentCheckRef = useRef(false)

  const checkNow = useCallback(async (silent = false) => {
    if (phaseRef.current === 'downloading' || phaseRef.current === 'checking') {
      return
    }
    if (!silent) {
      setErrorMessage(null)
    }
    silentCheckRef.current = silent
    phaseRef.current = 'checking'
    setPhase('checking')
    try {
      const res = await appCheckUpdate()
      setCheckResult(res)
      setErrorMessage(null)
      setInstallResult(null)
      if (res.available) {
        setPhase('available')
      } else {
        setPhase(silentCheckRef.current ? 'idle' : 'up-to-date')
      }
    } catch (err) {
      if (silentCheckRef.current) {
        setPhase('idle')
      } else {
        setErrorMessage(formatInvokeError(err))
        setPhase('error')
      }
    }
  }, [])

  const openUpdater = useCallback(() => {
    silentCheckRef.current = false
    setDialogOpen(true)
    const cur = phaseRef.current
    if (cur === 'idle' || cur === 'up-to-date' || cur === 'error') {
      void checkNow(false)
    }
  }, [checkNow])

  const startDownload = useCallback(async () => {
    if (phaseRef.current === 'downloading') return
    setErrorMessage(null)
    setInstallResult(null)
    setProgress({
      downloadedBytes: 0,
      totalBytes: checkResult?.assetSize ?? null,
      percent: 0,
      phase: 'downloading',
    })
    setPhase('downloading')
    try {
      const finalProgress = await appDownloadUpdate()
      setProgress(finalProgress)
      if (finalProgress.phase === 'cancelled') {
        setPhase('available')
      } else if (finalProgress.phase === 'ready') {
        setPhase('ready')
      }
    } catch (err) {
      setErrorMessage(formatInvokeError(err))
      setPhase('error')
    }
  }, [checkResult?.assetSize])

  const installAndRelaunch = useCallback(async () => {
    try {
      const res = await appInstallAndRelaunch()
      setInstallResult(res)
    } catch (err) {
      setErrorMessage(formatInvokeError(err))
      setPhase('error')
    }
  }, [])

  const ignoreCurrentVersion = useCallback(async () => {
    if (!checkResult?.latestVersion) return
    const version = checkResult.latestVersion
    setIgnoredVersion(version)
    setDialogOpen(false)
    await kvSet(UPDATER_IGNORED_VERSION_KV_KEY, version, true).catch(() => {})
  }, [checkResult?.latestVersion])

  const setAutoCheckEnabled = useCallback(async (enabled: boolean) => {
    setAutoCheck(enabled)
    await kvSet(UPDATER_AUTO_CHECK_KV_KEY, enabled ? 'true' : 'false', true).catch(() => {})
  }, [])

  useEffect(() => {
    if (autoCheck === null || startupCheckedRef.current || !isTauriRuntime()) return
    startupCheckedRef.current = true
    if (!autoCheck) return
    const timer = window.setTimeout(() => {
      if (phaseRef.current === 'idle') void checkNow(true)
    }, 3000)
    return () => window.clearTimeout(timer)
  }, [autoCheck, checkNow])

  useEffect(() => {
    if (!isTauriRuntime()) return
    let active = true
    let unlistenProgress: (() => void) | null = null
    let unlistenOpen: (() => void) | null = null

    void onUpdateProgress((payload) => {
      if (active) setProgress(payload)
    }).then((fn) => {
      if (active) unlistenProgress = fn
      else fn()
    })

    void onOpenUpdater(() => {
      if (!active) return
      openUpdater()
    }).then((fn) => {
      if (active) unlistenOpen = fn
      else fn()
    })

    void Promise.all([
      kvGet(UPDATER_AUTO_CHECK_KV_KEY).catch(() => null),
      kvGet(UPDATER_IGNORED_VERSION_KV_KEY).catch(() => null),
    ]).then(([autoEntry, ignoredEntry]) => {
      if (!active) return
      const shouldAuto = autoEntry ? autoEntry.value.trim().toLowerCase() !== 'false' : true
      setAutoCheck(current => current ?? shouldAuto)
      setIgnoredVersion(ignoredEntry?.value?.trim() || null)
    })

    return () => {
      active = false
      unlistenProgress?.()
      unlistenOpen?.()
    }
  }, [openUpdater])

  const showPill = shouldShowUpdatePill(phase, checkResult, ignoredVersion)

  return {
    dialogOpen,
    setDialogOpen,
    phase,
    checkResult,
    progress,
    installResult,
    errorMessage,
    autoCheck: autoCheck ?? true,
    showPill,
    openUpdater,
    checkNow,
    startDownload,
    cancelDownload: appCancelUpdateDownload,
    installAndRelaunch,
    ignoreCurrentVersion,
    setAutoCheckEnabled,
  }
}
