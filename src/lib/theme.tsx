import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { isTauriRuntime, kvGet, kvSet } from './tauri'

export type ThemeMode = 'system' | 'light' | 'dark'
export type ResolvedTheme = 'light' | 'dark'
export type UiFontSize = 'small' | 'default' | 'large'
export type FontPreference = 'system' | 'project'

const THEME_STORAGE_KEY = 'monogit.theme'
const UI_FONT_SIZE_KEY = 'monogit.uiFontSize'
const CODE_FONT_SIZE_KEY = 'monogit.codeFontSize'
const FONT_PREFERENCE_KEY = 'monogit.font'

export const UI_FONT_SIZES: readonly UiFontSize[] = ['small', 'default', 'large']
export const CODE_FONT_SIZES: readonly number[] = [12, 13, 14, 15, 16]
export const FONT_PREFERENCES: readonly FontPreference[] = ['system', 'project']
const UI_FONT_SCALE: Record<UiFontSize, number> = { small: 0.93, default: 1, large: 1.07 }
const DEFAULT_CODE_FONT_SIZE = 13
const DEFAULT_FONT_PREFERENCE: FontPreference = 'project'

function isValidThemeMode(value: unknown): value is ThemeMode {
  return value === 'system' || value === 'light' || value === 'dark'
}

function isValidUiFontSize(value: unknown): value is UiFontSize {
  return value === 'small' || value === 'default' || value === 'large'
}

function isValidFontPreference(value: unknown): value is FontPreference {
  return value === 'system' || value === 'project'
}

function parseCodeFontSize(value: unknown): number | null {
  const size = Number(value)
  return CODE_FONT_SIZES.includes(size) ? size : null
}

function readLocal(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeLocal(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    // ignore storage access errors
  }
}

/** 代码行高（Diff 虚拟滚动行高与 type-code 行距联动）：13px → 22px */
export function codeRowHeight(codeFontSize: number): number {
  return Math.round(codeFontSize * 1.7)
}

function readInitialThemeMode(): ThemeMode {
  if (typeof window === 'undefined') return 'system'
  const saved = readLocal(THEME_STORAGE_KEY)
  return isValidThemeMode(saved) ? saved : 'system'
}

function getSystemTheme(): ResolvedTheme {
  if (typeof window === 'undefined') return 'light'
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

function applyResolvedTheme(resolved: ResolvedTheme): void {
  const root = document.documentElement
  root.classList.toggle('dark', resolved === 'dark')
  root.setAttribute('data-theme', resolved)
  root.style.colorScheme = resolved
}

function applyFontPreference(pref: FontPreference): void {
  if (typeof document === 'undefined') return
  document.documentElement.setAttribute('data-font', pref)
}

interface ThemeContextValue {
  mode: ThemeMode
  resolvedTheme: ResolvedTheme
  setMode: (next: ThemeMode) => void
  uiFontSize: UiFontSize
  setUiFontSize: (next: UiFontSize) => void
  codeFontSize: number
  setCodeFontSize: (next: number) => void
  fontPreference: FontPreference
  setFontPreference: (next: FontPreference) => void
}

const ThemeContext = createContext<ThemeContextValue | null>(null)

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [mode, setModeState] = useState<ThemeMode>(readInitialThemeMode)
  const [systemTheme, setSystemTheme] = useState<ResolvedTheme>(getSystemTheme)
  const [uiFontSize, setUiFontSizeState] = useState<UiFontSize>(() => {
    const saved = readLocal(UI_FONT_SIZE_KEY)
    return isValidUiFontSize(saved) ? saved : 'default'
  })
  const [codeFontSize, setCodeFontSizeState] = useState<number>(
    () => parseCodeFontSize(readLocal(CODE_FONT_SIZE_KEY)) ?? DEFAULT_CODE_FONT_SIZE,
  )
  const [fontPreference, setFontPreferenceState] = useState<FontPreference>(() => {
    const saved = readLocal(FONT_PREFERENCE_KEY)
    return isValidFontPreference(saved) ? saved : DEFAULT_FONT_PREFERENCE
  })

  const resolvedTheme: ResolvedTheme = mode === 'system' ? systemTheme : mode

  useEffect(() => {
    applyResolvedTheme(resolvedTheme)
  }, [resolvedTheme])

  useEffect(() => {
    const root = document.documentElement
    root.style.setProperty('--ui-font-scale', String(UI_FONT_SCALE[uiFontSize]))
    root.style.setProperty('--code-font-size', `${codeFontSize}px`)
    applyFontPreference(fontPreference)
  }, [uiFontSize, codeFontSize, fontPreference])

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const handleChange = (event: MediaQueryListEvent) => {
      setSystemTheme(event.matches ? 'dark' : 'light')
    }
    media.addEventListener('change', handleChange)
    return () => media.removeEventListener('change', handleChange)
  }, [])

  // 启动读取按偏好独立生效，不能覆盖读取期间用户已更改的选项。
  const editedKeys = useRef(new Set<string>())
  useEffect(() => {
    if (!isTauriRuntime()) return
    let active = true
    const restore = (key: string, apply: (value: string) => void) => {
      void kvGet(key)
        .then((entry) => {
          if (active && entry && !editedKeys.current.has(key)) apply(entry.value)
        })
        .catch(() => {}) // 读取失败时沿用 localStorage
    }
    restore(THEME_STORAGE_KEY, (value) => {
      if (!isValidThemeMode(value)) return
      setModeState(value)
      writeLocal(THEME_STORAGE_KEY, value)
    })
    restore(UI_FONT_SIZE_KEY, (value) => {
      if (!isValidUiFontSize(value)) return
      setUiFontSizeState(value)
      writeLocal(UI_FONT_SIZE_KEY, value)
    })
    restore(CODE_FONT_SIZE_KEY, (value) => {
      const size = parseCodeFontSize(value)
      if (size === null) return
      setCodeFontSizeState(size)
      writeLocal(CODE_FONT_SIZE_KEY, String(size))
    })
    restore(FONT_PREFERENCE_KEY, (value) => {
      if (!isValidFontPreference(value)) return
      applyFontPreference(value)
      setFontPreferenceState(value)
      writeLocal(FONT_PREFERENCE_KEY, value)
    })
    return () => {
      active = false
    }
  }, [])

  const save = useCallback((key: string, value: string) => {
    editedKeys.current.add(key)
    writeLocal(key, value)
    void kvSet(key, value, true).catch(() => {})
  }, [])

  const setMode = useCallback((next: ThemeMode) => {
    setModeState(next)
    save(THEME_STORAGE_KEY, next)
  }, [save])

  const setUiFontSize = useCallback((next: UiFontSize) => {
    setUiFontSizeState(next)
    save(UI_FONT_SIZE_KEY, next)
  }, [save])

  const setCodeFontSize = useCallback((next: number) => {
    const size = parseCodeFontSize(next)
    if (size === null) return
    setCodeFontSizeState(size)
    save(CODE_FONT_SIZE_KEY, String(size))
  }, [save])

  const setFontPreference = useCallback((next: FontPreference) => {
    if (!isValidFontPreference(next)) return
    applyFontPreference(next)
    setFontPreferenceState(next)
    save(FONT_PREFERENCE_KEY, next)
  }, [save])

  const value = useMemo(
    () => ({
      mode,
      resolvedTheme,
      setMode,
      uiFontSize,
      setUiFontSize,
      codeFontSize,
      setCodeFontSize,
      fontPreference,
      setFontPreference,
    }),
    [
      mode,
      resolvedTheme,
      setMode,
      uiFontSize,
      setUiFontSize,
      codeFontSize,
      setCodeFontSize,
      fontPreference,
      setFontPreference,
    ],
  )

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext)
  if (!ctx) throw new Error('useTheme must be used within ThemeProvider')
  return ctx
}
