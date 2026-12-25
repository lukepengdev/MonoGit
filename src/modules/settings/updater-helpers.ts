import type { UpdateCheckResult, UpdateDownloadProgress } from '@/lib/tauri'
import { formatByteSize } from '@/modules/runner/run-config'

export const UPDATER_AUTO_CHECK_KV_KEY = 'monogit.updater.autoCheck'
export const UPDATER_IGNORED_VERSION_KV_KEY = 'monogit.updater.ignoredVersion'
export const GITHUB_RELEASES_URL = 'https://github.com/lukepengdev/MonoGit/releases'

export type UpdaterUiPhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'ready'
  | 'up-to-date'
  | 'error'

export function formatVersionTag(version: string | null | undefined): string {
  const clean = (version ?? '').trim().replace(/^[vV]+/, '')
  return clean ? `v${clean}` : 'v0.0.0'
}

export function shouldShowUpdatePill(
  phase: UpdaterUiPhase,
  result: UpdateCheckResult | null,
  ignoredVersion: string | null,
): boolean {
  if (!result || !result.available) return false
  if (phase === 'downloading' || phase === 'ready') return true
  if (phase !== 'available') return false
  if (!ignoredVersion) return true
  const normIgnored = ignoredVersion.trim().replace(/^[vV]+/, '')
  const normLatest = result.latestVersion.trim().replace(/^[vV]+/, '')
  return normIgnored !== normLatest
}

export function formatDownloadProgressText(
  progress: UpdateDownloadProgress | null,
): string {
  if (!progress) return '0 B'
  const dl = formatByteSize(progress.downloadedBytes)
  if (progress.totalBytes && progress.totalBytes > 0) {
    const total = formatByteSize(progress.totalBytes)
    const pct = progress.percent ?? Math.min(100, Math.round((progress.downloadedBytes / progress.totalBytes) * 100))
    return `${dl} / ${total} (${pct}%)`
  }
  return dl
}
