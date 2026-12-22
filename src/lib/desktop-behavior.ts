export const DESKTOP_CLOSE_TO_TRAY_KEY = 'monogit.desktop.closeToTray'
export const DESKTOP_HIDE_DOCK_WHEN_CLOSED_KEY = 'monogit.desktop.hideDockWhenClosed'

export function parseBooleanPreference(
  raw: string | null | undefined,
  fallback: boolean,
): boolean {
  if (typeof raw !== 'string') return fallback
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'true' || normalized === '1') return true
  if (normalized === 'false' || normalized === '0') return false
  return fallback
}

function readLocalRaw(key: string): string | null {
  if (typeof window === 'undefined') return null
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

export function writeLocalBoolPreference(key: string, enabled: boolean): void {
  if (typeof window === 'undefined') return
  try {
    localStorage.setItem(key, enabled ? 'true' : 'false')
  } catch {
    // ignore storage access errors
  }
}

export function getCloseToTrayPreference(): boolean {
  return parseBooleanPreference(readLocalRaw(DESKTOP_CLOSE_TO_TRAY_KEY), true)
}

export function getHideDockWhenClosedPreference(): boolean {
  return parseBooleanPreference(readLocalRaw(DESKTOP_HIDE_DOCK_WHEN_CLOSED_KEY), false)
}

export function isMacDesktopPlatform(): boolean {
  if (typeof navigator === 'undefined') return false
  const platform = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`
  return /mac/i.test(platform)
}
