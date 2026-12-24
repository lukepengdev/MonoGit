import type {
  ProjectKind,
  RepoRunInspection,
  RunDevice,
  RunLogLine,
  RunProfile,
  RunSessionSnapshot,
} from '@/lib/tauri'

export const REPO_RUN_CONFIGS_KV_KEY = 'run.repoConfigs'

export interface RepoRunPreference {
  projectKind?: ProjectKind
  targetName?: string
  deviceId?: string
  deviceHardwareUdid?: string
  deviceKind?: string
  deviceLabel?: string
  deviceEmulatorName?: string
  syncFiles?: string[]
  syncFilesConfigured?: boolean
  autoInstallDeps?: boolean
  useSharedCache?: boolean
  customCommand?: string
}

export type RepoRunConfigMap = Record<string, RepoRunPreference>

const VALID_PROJECT_KINDS = new Set<ProjectKind>([
  'xcode-ios',
  'xcode-macos',
  'android',
  'harmony',
  'tauri',
  'web',
  'custom',
])

export function isProjectKind(value: unknown): value is ProjectKind {
  return typeof value === 'string' && VALID_PROJECT_KINDS.has(value as ProjectKind)
}

export function parseRepoRunConfigMap(raw: string | null | undefined): RepoRunConfigMap {
  if (!raw) return {}
  const trimmed = raw.trim()
  if (!trimmed) return {}
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {}
    }
    const out: RepoRunConfigMap = {}
    for (const [repoPath, entry] of Object.entries(parsed)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const obj = entry as Record<string, unknown>
      const pref: RepoRunPreference = {}
      if (isProjectKind(obj.projectKind)) pref.projectKind = obj.projectKind
      if (typeof obj.targetName === 'string' && obj.targetName.trim()) {
        pref.targetName = obj.targetName.trim()
      }
      if (typeof obj.deviceId === 'string' && obj.deviceId.trim()) {
        pref.deviceId = obj.deviceId.trim()
      }
      if (typeof obj.deviceHardwareUdid === 'string' && obj.deviceHardwareUdid.trim()) {
        pref.deviceHardwareUdid = obj.deviceHardwareUdid.trim()
      }
      if (typeof obj.deviceKind === 'string' && obj.deviceKind.trim()) {
        pref.deviceKind = obj.deviceKind.trim()
      }
      if (typeof obj.deviceLabel === 'string' && obj.deviceLabel.trim()) {
        pref.deviceLabel = obj.deviceLabel.trim()
      }
      if (typeof obj.deviceEmulatorName === 'string' && obj.deviceEmulatorName.trim()) {
        pref.deviceEmulatorName = obj.deviceEmulatorName.trim()
      }
      if (Array.isArray(obj.syncFiles)) {
        pref.syncFiles = obj.syncFiles
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter(Boolean)
      }
      if (typeof obj.syncFilesConfigured === 'boolean') {
        pref.syncFilesConfigured = obj.syncFilesConfigured
      }
      if (typeof obj.autoInstallDeps === 'boolean') {
        pref.autoInstallDeps = obj.autoInstallDeps
      }
      if (typeof obj.useSharedCache === 'boolean') {
        pref.useSharedCache = obj.useSharedCache
      }
      if (typeof obj.customCommand === 'string') {
        pref.customCommand = obj.customCommand
      }
      out[repoPath] = pref
    }
    return out
  } catch {
    return {}
  }
}

export function serializeRepoRunConfigMap(map: RepoRunConfigMap): string {
  return JSON.stringify(map)
}

export function projectNeedsDeviceSelection(kind: ProjectKind): boolean {
  return kind === 'xcode-ios' || kind === 'android' || kind === 'harmony'
}

export function resolveEffectiveProjectKind(
  inspection: RepoRunInspection | null | undefined,
  pref: RepoRunPreference | undefined,
): ProjectKind {
  if (pref?.projectKind) {
    if (
      pref.projectKind === 'custom' ||
      inspection?.profiles.some((p) => p.kind === pref.projectKind)
    ) {
      return pref.projectKind
    }
    if (!inspection) return pref.projectKind
  }
  return inspection?.primaryKind ?? 'custom'
}

export function resolveEffectiveRunProfile(
  inspection: RepoRunInspection | null | undefined,
  pref: RepoRunPreference | undefined,
): RunProfile | null {
  if (!inspection || inspection.profiles.length === 0) return null
  const kind = resolveEffectiveProjectKind(inspection, pref)
  return inspection.profiles.find((p) => p.kind === kind) ?? inspection.profiles[0] ?? null
}

export function resolveEffectiveTarget(
  profile: RunProfile | null | undefined,
  pref: RepoRunPreference | undefined,
): string | null {
  if (!profile) return pref?.targetName ?? null
  if (pref?.targetName && profile.targets.some((t) => t.id === pref.targetName)) {
    return pref.targetName
  }
  return profile.defaultTarget ?? profile.targets[0]?.id ?? null
}

export function resolveEffectiveDevice(
  devices: readonly RunDevice[],
  pref: RepoRunPreference | undefined,
): RunDevice | null {
  if (devices.length === 0) return null
  if (pref?.deviceId) {
    const matched = devices.find((d) => d.id === pref.deviceId)
    if (matched) return matched
  }
  const wantedEmulator =
    pref?.deviceEmulatorName?.trim() ||
    (pref?.deviceId?.startsWith('avd:')
      ? pref.deviceId.slice(4).trim()
      : pref?.deviceId?.startsWith('hvd:')
        ? pref.deviceId.slice(4).trim()
        : '')
  if (wantedEmulator) {
    const matchedByEmulator = devices.find((d) => d.emulatorName === wantedEmulator)
    if (matchedByEmulator) return matchedByEmulator
  }
  const connectedPhysical = devices.find(
    (d) => d.kind === 'physical' && d.state === 'connected',
  )
  if (connectedPhysical) return connectedPhysical

  const bootedSim = devices.find(
    (d) => d.kind === 'simulator' && d.state === 'booted',
  )
  if (bootedSim) return bootedSim

  return devices[0] ?? null
}

export function resolveEffectiveSyncFiles(
  inspection: RepoRunInspection | null | undefined,
  pref: RepoRunPreference | undefined,
): string[] {
  if (pref?.syncFilesConfigured) {
    return pref.syncFiles ?? []
  }
  return inspection?.suggestedSyncFiles ?? []
}

export function buildAiErrorReport(
  session: RunSessionSnapshot,
  logs: readonly RunLogLine[],
): string {
  const lines: string[] = [
    `## MonoGit Build / Run Failure`,
    `- **Worktree**: \`${session.worktreePath}\``,
  ]
  if (session.branch) {
    lines.push(`- **Branch**: \`${session.branch}\``)
  }
  lines.push(`- **Project Type**: \`${session.projectKind}\``)
  if (session.targetName) {
    lines.push(`- **Target**: \`${session.targetName}\``)
  }
  if (session.deviceLabel || session.deviceId) {
    lines.push(`- **Device**: ${session.deviceLabel ?? session.deviceId}`)
  }
  if (session.commandPreview) {
    lines.push(`- **Command**: \`${session.commandPreview}\``)
  }
  if (session.errorMessage) {
    lines.push(`- **Summary**: ${session.errorMessage}`)
  }
  if (session.errorHint) {
    lines.push(`- **Hint**: ${session.errorHint}`)
  }

  const errorLines = logs.filter((l) => l.level === 'error')
  const tailLines = logs.slice(-80)
  const chosen =
    errorLines.length >= 3
      ? [...errorLines.slice(-40), ...tailLines.slice(-40)]
      : tailLines

  const seenSeq = new Set<number>()
  const deduped: RunLogLine[] = []
  for (const item of chosen) {
    if (seenSeq.has(item.seq)) continue
    seenSeq.add(item.seq)
    deduped.push(item)
  }
  deduped.sort((a, b) => a.seq - b.seq)

  if (deduped.length > 0) {
    lines.push('', '### Relevant Logs', '```text')
    for (const item of deduped) {
      lines.push(item.text)
    }
    lines.push('```')
  }

  return lines.join('\n')
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB'
  const kb = 1024
  const mb = kb * 1024
  const gb = mb * 1024
  if (bytes >= gb) {
    return `${(bytes / gb).toFixed(2)} GB`
  }
  if (bytes >= mb) {
    return `${(bytes / mb).toFixed(1)} MB`
  }
  return `${Math.max(1, Math.round(bytes / kb))} KB`
}
