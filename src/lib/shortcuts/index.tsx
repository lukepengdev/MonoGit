import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import { isMacDesktopPlatform } from '@/lib/desktop-behavior'
import { isTauriRuntime, kvGet, kvSet, setTraySettingsAccelerator } from '@/lib/tauri'
import {
  DEFAULT_SHORTCUT_BINDINGS,
  SHORTCUTS_STORAGE_KEY,
  SHORTCUT_DEFINITIONS,
  bindingsEqual,
  formatShortcut,
  formatShortcutTokens,
  formatTauriAccelerator,
  matchesShortcutAction,
  parseShortcutOverrides,
  resolveShortcutBindings,
  serializeShortcutOverrides,
  type ResolvedShortcutBindings,
  type ShortcutBinding,
  type ShortcutId,
  type ShortcutKeyEventLike,
  type ShortcutOverrides,
} from './core'

export * from './core'

let recordingShortcutGlobal = false

export function isRecordingShortcut(): boolean {
  return recordingShortcutGlobal
}

function readInitialShortcutOverrides(): ShortcutOverrides {
  if (typeof window === 'undefined') return {}
  try {
    return parseShortcutOverrides(localStorage.getItem(SHORTCUTS_STORAGE_KEY))
  } catch {
    return {}
  }
}

function persistOverridesLocally(overrides: ShortcutOverrides): string {
  const serialized = serializeShortcutOverrides(overrides)
  try {
    localStorage.setItem(SHORTCUTS_STORAGE_KEY, serialized)
  } catch {
    // ignore storage errors
  }
  return serialized
}

export interface ShortcutsContextValue {
  bindings: ResolvedShortcutBindings
  overrides: ShortcutOverrides
  isMac: boolean
  isRecording: boolean
  setRecording: (active: boolean) => void
  hasCustomBindings: boolean
  isModified: (id: ShortcutId) => boolean
  setBinding: (
    id: ShortcutId,
    binding: ShortcutBinding | null,
    clearConflictIds?: readonly ShortcutId[],
  ) => void
  resetBinding: (id: ShortcutId) => void
  resetAll: () => void
  matches: (id: ShortcutId, event: ShortcutKeyEventLike) => boolean
  format: (id: ShortcutId) => string
  formatTokens: (id: ShortcutId) => string[]
}

const DEFAULT_CONTEXT_VALUE: ShortcutsContextValue = {
  bindings: DEFAULT_SHORTCUT_BINDINGS,
  overrides: {},
  isMac: false,
  isRecording: false,
  setRecording: () => {},
  hasCustomBindings: false,
  isModified: () => false,
  setBinding: () => {},
  resetBinding: () => {},
  resetAll: () => {},
  matches: (id, event) => matchesShortcutAction(id, event, {}, isMacDesktopPlatform()),
  format: (id) => formatShortcut(DEFAULT_SHORTCUT_BINDINGS[id], isMacDesktopPlatform()),
  formatTokens: (id) =>
    formatShortcutTokens(DEFAULT_SHORTCUT_BINDINGS[id], isMacDesktopPlatform()),
}

const ShortcutsContext = createContext<ShortcutsContextValue | null>(null)

export function ShortcutsProvider({ children }: { children: ReactNode }) {
  const [overrides, setOverridesState] = useState<ShortcutOverrides>(readInitialShortcutOverrides)
  const [isRecording, setIsRecordingState] = useState(false)
  const isMac = isMacDesktopPlatform()

  const bindings = useMemo(() => resolveShortcutBindings(overrides), [overrides])

  useEffect(() => {
    if (!isTauriRuntime()) return
    let active = true

    void kvGet(SHORTCUTS_STORAGE_KEY)
      .then((entry) => {
        if (!active || !entry) return
        const next = parseShortcutOverrides(entry.value)
        setOverridesState(next)
        persistOverridesLocally(next)
      })
      .catch(() => {
        // Keep localStorage fallback on failure
      })

    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    return () => {
      recordingShortcutGlobal = false
    }
  }, [])

  useEffect(() => {
    const accel = formatTauriAccelerator(bindings.openSettings)
    void setTraySettingsAccelerator(accel).catch(() => {
      // Ignore sync failures outside Tauri runtime
    })
  }, [bindings.openSettings])

  const setRecording = useCallback((active: boolean) => {
    recordingShortcutGlobal = active
    setIsRecordingState(active)
  }, [])

  const commitOverrides = useCallback((updater: (prev: ShortcutOverrides) => ShortcutOverrides) => {
    setOverridesState((prev) => {
      const next = updater(prev)
      const serialized = persistOverridesLocally(next)
      void kvSet(SHORTCUTS_STORAGE_KEY, serialized, false).catch(() => {
        // SQLite write failure does not block live shortcut updates
      })
      return next
    })
  }, [])

  const setBinding = useCallback(
    (
      id: ShortcutId,
      binding: ShortcutBinding | null,
      clearConflictIds: readonly ShortcutId[] = [],
    ) => {
      commitOverrides((prev) => {
        const next: ShortcutOverrides = { ...prev }
        for (const conflictId of clearConflictIds) {
          if (conflictId !== id) {
            next[conflictId] = null
          }
        }
        if (binding === null) {
          next[id] = null
        } else if (bindingsEqual(binding, DEFAULT_SHORTCUT_BINDINGS[id])) {
          delete next[id]
        } else {
          next[id] = binding
        }
        return next
      })
    },
    [commitOverrides],
  )

  const resetBinding = useCallback(
    (id: ShortcutId) => {
      commitOverrides((prev) => {
        if (!Object.prototype.hasOwnProperty.call(prev, id)) return prev
        const next: ShortcutOverrides = { ...prev }
        delete next[id]
        return next
      })
    },
    [commitOverrides],
  )

  const resetAll = useCallback(() => {
    commitOverrides(() => ({}))
  }, [commitOverrides])

  const isModified = useCallback(
    (id: ShortcutId) => Object.prototype.hasOwnProperty.call(overrides, id),
    [overrides],
  )

  const hasCustomBindings = useMemo(
    () => SHORTCUT_DEFINITIONS.some((def) => Object.prototype.hasOwnProperty.call(overrides, def.id)),
    [overrides],
  )

  const matches = useCallback(
    (id: ShortcutId, event: ShortcutKeyEventLike) =>
      matchesShortcutAction(id, event, overrides, isMac, bindings),
    [bindings, isMac, overrides],
  )

  const format = useCallback(
    (id: ShortcutId) => formatShortcut(bindings[id], isMac),
    [bindings, isMac],
  )

  const formatTokens = useCallback(
    (id: ShortcutId) => formatShortcutTokens(bindings[id], isMac),
    [bindings, isMac],
  )

  const value = useMemo<ShortcutsContextValue>(
    () => ({
      bindings,
      overrides,
      isMac,
      isRecording,
      setRecording,
      hasCustomBindings,
      isModified,
      setBinding,
      resetBinding,
      resetAll,
      matches,
      format,
      formatTokens,
    }),
    [
      bindings,
      overrides,
      isMac,
      isRecording,
      setRecording,
      hasCustomBindings,
      isModified,
      setBinding,
      resetBinding,
      resetAll,
      matches,
      format,
      formatTokens,
    ],
  )

  return <ShortcutsContext.Provider value={value}>{children}</ShortcutsContext.Provider>
}

export function useShortcuts(): ShortcutsContextValue {
  return useContext(ShortcutsContext) ?? DEFAULT_CONTEXT_VALUE
}
