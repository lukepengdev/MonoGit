import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  kvGet,
  kvSet,
  onRunEvent,
  openInNativeIde,
  runClearSessions,
  runGetLogs,
  runInspectProject,
  runListDevices,
  runListSessions,
  runRemoveSession,
  runShutdownEmulator,
  runStart,
  runStop,
  runStopDeviceApp,
  runSyncWorktreeFiles,
  type BootstrapSyncReport,
  type NativeIdeInfo,
  type ProjectKind,
  type RepoRunInspection,
  type RunDevice,
  type RunLogLine,
  type RunSessionSnapshot,
} from '@/lib/tauri'
import {
  migratePathRecord,
  removePathRecord,
} from '@/modules/overview/repo-relocate-helpers'
import {
  REPO_RUN_CONFIGS_KV_KEY,
  parseRepoRunConfigMap,
  projectNeedsDeviceSelection,
  resolveEffectiveDevice,
  resolveEffectiveProjectKind,
  resolveEffectiveRunProfile,
  resolveEffectiveSyncFiles,
  resolveEffectiveTarget,
  serializeRepoRunConfigMap,
  type RepoRunConfigMap,
  type RepoRunPreference,
} from './run-config'

const MAX_FRONTEND_LOG_LINES = 2000

export interface StartWorktreeRunInput {
  mainRepoPath: string
  worktreePath: string
  worktreeLabel?: string | null
  branch?: string | null
  overridePref?: RepoRunPreference
}

export type StartWorktreeRunOutcome =
  | { status: 'started'; session: RunSessionSnapshot }
  | { status: 'needs-config'; inspection: RepoRunInspection }

export function useRunManager() {
  const [configsByMainRepo, setConfigsByMainRepo] = useState<RepoRunConfigMap>({})
  const configsRef = useRef<RepoRunConfigMap>({})

  const [inspectionByWorktree, setInspectionByWorktree] = useState<
    Record<string, RepoRunInspection>
  >({})
  const inspectionByWorktreeRef = useRef(inspectionByWorktree)
  inspectionByWorktreeRef.current = inspectionByWorktree

  const [devicesByKey, setDevicesByKey] = useState<Record<string, RunDevice[]>>({})
  const [loadingDevicesByKey, setLoadingDevicesByKey] = useState<Record<string, boolean>>({})

  const [sessionsById, setSessionsById] = useState<Record<string, RunSessionSnapshot>>({})
  const [logsById, setLogsById] = useState<Record<string, RunLogLine[]>>({})
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [activeDrawerRunId, setActiveDrawerRunId] = useState<string | null>(null)

  // Hydrate persisted repo run configs and existing active/recent backend sessions once on mount.
  useEffect(() => {
    let alive = true
    void kvGet(REPO_RUN_CONFIGS_KV_KEY)
      .then((entry) => {
        if (!alive) return
        const parsed = parseRepoRunConfigMap(entry?.value)
        configsRef.current = parsed
        setConfigsByMainRepo(parsed)
      })
      .catch(() => {})

    void runListSessions()
      .then((items) => {
        if (!alive || items.length === 0) return
        setSessionsById((prev) => {
          const next = { ...prev }
          for (const item of items) {
            next[item.runId] = item
          }
          return next
        })
      })
      .catch(() => {})

    return () => {
      alive = false
    }
  }, [])

  // Subscribe to streaming run events.
  useEffect(() => {
    let unlisten: (() => void) | null = null
    let cancelled = false

    void onRunEvent((payload) => {
      if (cancelled) return
      const { session, appendedLogs } = payload
      setSessionsById((prev) => ({
        ...prev,
        [session.runId]: session,
      }))
      if (appendedLogs.length > 0) {
        setLogsById((prev) => {
          const existing = prev[session.runId] ?? []
          const combined = [...existing, ...appendedLogs]
          const trimmed =
            combined.length > MAX_FRONTEND_LOG_LINES
              ? combined.slice(combined.length - MAX_FRONTEND_LOG_LINES)
              : combined
          return {
            ...prev,
            [session.runId]: trimmed,
          }
        })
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
    }
  }, [])

  const saveRepoPref = useCallback(
    async (mainRepoPath: string, updater: RepoRunPreference | ((prev: RepoRunPreference) => RepoRunPreference)) => {
      const current = configsRef.current[mainRepoPath] ?? {}
      const updated = typeof updater === 'function' ? updater(current) : updater
      const nextMap: RepoRunConfigMap = {
        ...configsRef.current,
        [mainRepoPath]: updated,
      }
      configsRef.current = nextMap
      setConfigsByMainRepo(nextMap)
      try {
        await kvSet(REPO_RUN_CONFIGS_KV_KEY, serializeRepoRunConfigMap(nextMap), false)
      } catch {
        // 忽略后台持久化抖动，内存状态保持一致
      }
    },
    [],
  )

  const migrateRepoPath = useCallback((oldPath: string, newPath: string) => {
    const { next, changed } = migratePathRecord(configsRef.current, oldPath, newPath)
    if (!changed) return
    configsRef.current = next
    setConfigsByMainRepo(next)
    void kvSet(REPO_RUN_CONFIGS_KV_KEY, serializeRepoRunConfigMap(next), false).catch(() => {})
  }, [])

  const removeRepoConfig = useCallback((repoPath: string) => {
    const { next, changed } = removePathRecord(configsRef.current, repoPath)
    if (!changed) return
    configsRef.current = next
    setConfigsByMainRepo(next)
    void kvSet(REPO_RUN_CONFIGS_KV_KEY, serializeRepoRunConfigMap(next), false).catch(() => {})
  }, [])

  const inspectWorktree = useCallback(
    async (
      mainRepoPath: string,
      worktreePath: string,
      force = false,
    ): Promise<RepoRunInspection> => {
      const existing = inspectionByWorktreeRef.current[worktreePath]
      if (!force && existing) {
        return existing
      }
      const res = await runInspectProject(mainRepoPath, worktreePath)
      inspectionByWorktreeRef.current = {
        ...inspectionByWorktreeRef.current,
        [worktreePath]: res,
      }
      setInspectionByWorktree((prev) => ({ ...prev, [worktreePath]: res }))
      return res
    },
    [],
  )

  const refreshDevices = useCallback(
    async (
      projectKind: ProjectKind,
      worktreePath: string,
      mainRepoPath: string,
    ): Promise<RunDevice[]> => {
      const key = `${mainRepoPath}::${projectKind}`
      setLoadingDevicesByKey((prev) => ({ ...prev, [key]: true }))
      try {
        const devices = await runListDevices(projectKind, worktreePath, mainRepoPath)
        setDevicesByKey((prev) => ({ ...prev, [key]: devices }))
        return devices
      } finally {
        setLoadingDevicesByKey((prev) => ({ ...prev, [key]: false }))
      }
    },
    [],
  )

  const openDrawerForRun = useCallback(async (runId: string) => {
    setActiveDrawerRunId(runId)
    setDrawerOpen(true)
    if (!logsById[runId]) {
      try {
        const detail = await runGetLogs(runId)
        if (detail) {
          setSessionsById((prev) => ({
            ...prev,
            [detail.session.runId]: detail.session,
          }))
          setLogsById((prev) => ({
            ...prev,
            [detail.session.runId]: detail.logs,
          }))
        }
      } catch {
        // Ignore if run expired from memory
      }
    }
  }, [logsById])

  const startWorktreeRun = useCallback(
    async (
      input: StartWorktreeRunInput,
      options?: { openPopoverIfDeviceMissing?: boolean },
    ): Promise<StartWorktreeRunOutcome> => {
      const { mainRepoPath, worktreePath } = input
      const pref = input.overridePref ?? configsRef.current[mainRepoPath] ?? {}
      const inspection = await inspectWorktree(mainRepoPath, worktreePath, false)
      const effectiveKind = resolveEffectiveProjectKind(inspection, pref)
      const profile = resolveEffectiveRunProfile(inspection, pref)
      const targetName = resolveEffectiveTarget(profile, pref)

      if (effectiveKind === 'custom' && !pref.customCommand?.trim()) {
        return { status: 'needs-config', inspection }
      }

      let chosenDevice: RunDevice | null = null
      if (projectNeedsDeviceSelection(effectiveKind)) {
        const key = `${mainRepoPath}::${effectiveKind}`
        const devices =
          devicesByKey[key] ??
          (await refreshDevices(effectiveKind, worktreePath, mainRepoPath))
        chosenDevice = resolveEffectiveDevice(devices, pref)
        if (!chosenDevice && options?.openPopoverIfDeviceMissing) {
          return { status: 'needs-config', inspection }
        }
        if (
          options?.openPopoverIfDeviceMissing &&
          !pref.deviceId &&
          devices.length > 0 &&
          chosenDevice &&
          chosenDevice.kind !== 'physical'
        ) {
          // 首次运行移动项目且没有已连接物理真机时，让用户确认一次模拟器/真机选择
          return { status: 'needs-config', inspection }
        }
      }

      const syncFiles = resolveEffectiveSyncFiles(inspection, pref)
      const autoInstallDeps = pref.autoInstallDeps ?? true
      const useSharedCache = pref.useSharedCache ?? true

      const nextPref: RepoRunPreference = {
        ...pref,
        projectKind: effectiveKind,
        targetName: targetName ?? pref.targetName,
        deviceId: chosenDevice?.id ?? pref.deviceId,
        deviceHardwareUdid: chosenDevice?.hardwareUdid ?? pref.deviceHardwareUdid,
        deviceKind: chosenDevice?.kind ?? pref.deviceKind,
        deviceLabel: chosenDevice?.displayName ?? pref.deviceLabel,
        deviceEmulatorName: chosenDevice?.emulatorName ?? pref.deviceEmulatorName,
        autoInstallDeps,
        useSharedCache,
      }
      await saveRepoPref(mainRepoPath, nextPref)

      const snapshot = await runStart({
        mainRepoPath,
        worktreePath,
        worktreeLabel: input.worktreeLabel ?? null,
        branch: input.branch ?? null,
        projectKind: effectiveKind,
        targetName,
        deviceId: chosenDevice?.id ?? pref.deviceId ?? null,
        hardwareUdid: chosenDevice?.hardwareUdid ?? pref.deviceHardwareUdid ?? null,
        deviceKind: chosenDevice?.kind ?? pref.deviceKind ?? null,
        deviceLabel: chosenDevice?.displayName ?? pref.deviceLabel ?? null,
        emulatorName: chosenDevice?.emulatorName ?? pref.deviceEmulatorName ?? null,
        syncFiles,
        autoInstallDeps,
        useSharedCache,
        customCommand: pref.customCommand ?? null,
      })

      setSessionsById((prev) => ({
        ...prev,
        [snapshot.runId]: snapshot,
      }))
      setLogsById((prev) => ({
        ...prev,
        [snapshot.runId]: [],
      }))
      setActiveDrawerRunId(snapshot.runId)
      setDrawerOpen(true)

      return { status: 'started', session: snapshot }
    },
    [devicesByKey, inspectWorktree, refreshDevices, saveRepoPref],
  )

  const stopSession = useCallback(async (runId: string) => {
    await runStop(runId)
  }, [])

  const clearSessionLogs = useCallback((runId: string) => {
    setLogsById((prev) => ({
      ...prev,
      [runId]: [],
    }))
  }, [])

  const removeSession = useCallback(
    async (runId: string) => {
      if (sessionsById[runId]?.isActive) return
      await runRemoveSession(runId)
      let nextActiveId: string | null = activeDrawerRunId
      setSessionsById((prev) => {
        if (!prev[runId]) return prev
        const next = { ...prev }
        delete next[runId]
        const remaining = Object.values(next).sort((a, b) => {
          if (a.isActive !== b.isActive) return a.isActive ? -1 : 1
          return b.startedAtMs - a.startedAtMs
        })
        if (nextActiveId === runId) {
          nextActiveId = remaining[0]?.runId ?? null
        }
        return next
      })
      setLogsById((prev) => {
        if (!(runId in prev)) return prev
        const next = { ...prev }
        delete next[runId]
        return next
      })
      if (activeDrawerRunId === runId) {
        setActiveDrawerRunId(nextActiveId)
      }
    },
    [activeDrawerRunId, sessionsById],
  )

  const clearFinishedSessions = useCallback(async () => {
    await runClearSessions()
    let activeIds = new Set<string>()
    let firstRemainingId: string | null = null
    setSessionsById((prev) => {
      const next: Record<string, RunSessionSnapshot> = {}
      const remaining: RunSessionSnapshot[] = []
      for (const [id, session] of Object.entries(prev)) {
        if (session.isActive) {
          next[id] = session
          remaining.push(session)
        }
      }
      remaining.sort((a, b) => b.startedAtMs - a.startedAtMs)
      activeIds = new Set(remaining.map((s) => s.runId))
      firstRemainingId = remaining[0]?.runId ?? null
      return next
    })
    setLogsById((prev) => {
      const next: Record<string, RunLogLine[]> = {}
      for (const id of activeIds) {
        if (prev[id]) next[id] = prev[id]
      }
      return next
    })
    setActiveDrawerRunId((cur) => (cur && activeIds.has(cur) ? cur : firstRemainingId))
  }, [])

  const stopDeviceApp = useCallback(async (runId: string) => {
    await runStopDeviceApp(runId)
  }, [])

  const shutdownEmulator = useCallback(
    async (params: {
      projectKind: ProjectKind
      deviceId: string
      emulatorName?: string | null
      worktreePath: string
      mainRepoPath: string
    }) => {
      await runShutdownEmulator(params)
      if (projectNeedsDeviceSelection(params.projectKind)) {
        void refreshDevices(params.projectKind, params.worktreePath, params.mainRepoPath).catch(
          () => {},
        )
      }
    },
    [refreshDevices],
  )

  const openNativeIdeForDir = useCallback(async (dirPath: string): Promise<NativeIdeInfo | null> => {
    return openInNativeIde(dirPath)
  }, [])

  const syncFilesNow = useCallback(
    async (
      mainRepoPath: string,
      worktreePath: string,
      relPaths: string[],
      overwrite = false,
    ): Promise<BootstrapSyncReport> => {
      return runSyncWorktreeFiles(mainRepoPath, worktreePath, relPaths, overwrite)
    },
    [],
  )

  const orderedSessions = useMemo(() => {
    return Object.values(sessionsById).sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1
      return b.startedAtMs - a.startedAtMs
    })
  }, [sessionsById])

  const openDrawer = useCallback(
    async (preferredRunId?: string | null) => {
      setDrawerOpen(true)
      const targetId =
        preferredRunId ?? activeDrawerRunId ?? orderedSessions[0]?.runId ?? null
      if (targetId) {
        await openDrawerForRun(targetId)
      }
    },
    [activeDrawerRunId, openDrawerForRun, orderedSessions],
  )

  const sessionsByWorktree = useMemo(() => {
    const map: Record<string, RunSessionSnapshot | undefined> = {}
    for (const session of orderedSessions) {
      const existing = map[session.worktreePath]
      if (!existing || (!existing.isActive && session.isActive) || session.startedAtMs > existing.startedAtMs) {
        map[session.worktreePath] = session
      }
    }
    return map
  }, [orderedSessions])

  return {
    configsByMainRepo,
    inspectionByWorktree,
    devicesByKey,
    loadingDevicesByKey,
    sessionsById,
    orderedSessions,
    sessionsByWorktree,
    logsById,
    drawerOpen,
    setDrawerOpen,
    activeDrawerRunId,
    setActiveDrawerRunId,
    inspectWorktree,
    refreshDevices,
    saveRepoPref,
    migrateRepoPath,
    removeRepoConfig,
    startWorktreeRun,
    stopSession,
    clearSessionLogs,
    removeSession,
    clearFinishedSessions,
    stopDeviceApp,
    shutdownEmulator,
    openDrawer,
    openDrawerForRun,
    openNativeIdeForDir,
    syncFilesNow,
  }
}
