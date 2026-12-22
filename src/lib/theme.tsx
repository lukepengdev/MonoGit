import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import { isTauriRuntime, kvGet, kvSet } from './tauri'

export type ThemeMode = 'system' | 'light' | 'dark'
export type ResolvedTheme = 'light' | 'dark'
export type UiFontSize = 'small' | 'default' | 'large'

const THEME_STORAGE_KEY = 'monogit.theme'
const UI_FONT_SIZE_KEY = 'monogit.uiFontSize'
const CODE_FONT_SIZE_KEY = 'monogit.codeFontSize'

export const UI_FONT_SIZES: readonly UiFontSize[] = ['small', 'default', 'large']
export const CODE_FONT_SIZES: readonly number[] = [12, 13, 14, 15, 16]
const UI_FONT_SCALE: Record<UiFontSize, number> = { small: 0.93, default: 1, large: 1.07 }
const DEFAULT_CODE_FONT_SIZE = 13

function isValidThemeMode(value: unknown): value is ThemeMode {
  return value === 'system' || value === 'light' || value === 'dark'
}

function isValidUiFontSize(value: unknown): value is UiFontSize {
  return value === 'small' || value === 'default' || value === 'large'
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
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY)
    if (isValidThemeMode(saved)) return saved
  } catch {
    // ignore storage access errors
  }
  return 'system'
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

interface ThemeContextValue {
  mode: ThemeMode
  resolvedTheme: ResolvedTheme
  setMode: (next: ThemeMode) => void
  uiFontSize: UiFontSize
  setUiFontSize: (next: UiFontSize) => void
  codeFontSize: number
  setCodeFontSize: (next: number) => void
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

  const resolvedTheme: ResolvedTheme = mode === 'system' ? systemTheme : mode

  useEffect(() => {
    applyResolvedTheme(resolvedTheme)
  }, [resolvedTheme])

  useEffect(() => {
    const root = document.documentElement
    root.style.setProperty('--ui-font-scale', String(UI_FONT_SCALE[uiFontSize]))
    root.style.setProperty('--code-font-size', `${codeFontSize}px`)
  }, [uiFontSize, codeFontSize])

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const handleChange = (event: MediaQueryListEvent) => {
      setSystemTheme(event.matches ? 'dark' : 'light')
    }
    media.addEventListener('change', handleChange)
    return () => media.removeEventListener('change', handleChange)
  }, [])

  // 桌面端启动时从 SQLite app_kv 同步已持久化的外观偏好
  useEffect(() => {
    if (!isTauriRuntime()) return
    let active = true
    kvGet(THEME_STORAGE_KEY)
      .then((entry) => {
        if (!active || !entry) return
        if (isValidThemeMode(entry.value)) {
          setModeState(entry.value)
          try {
            localStorage.setItem(THEME_STORAGE_KEY, entry.value)
          } catch {
            // ignore
          }
        }
      })
      .catch(() => {
        // 读取失败时沿用 localStorage
      })
    kvGet(UI_FONT_SIZE_KEY)
      .then((entry) => {
        if (!active || !entry || !isValidUiFontSize(entry.value)) return
        setUiFontSizeState(entry.value)
        writeLocal(UI_FONT_SIZE_KEY, entry.value)
      })
      .catch(() => {})
    kvGet(CODE_FONT_SIZE_KEY)
      .then((entry) => {
        const size = entry ? parseCodeFontSize(entry.value) : null
        if (!active || size === null) return
        setCodeFontSizeState(size)
        writeLocal(CODE_FONT_SIZE_KEY, String(size))
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [])

  const setMode = useCallback((next: ThemeMode) => {
    setModeState(next)
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next)
    } catch {
      // ignore
    }
    void kvSet(THEME_STORAGE_KEY, next, true).catch(() => {
      // SQLite 写入失败不阻断界面主题切换
    })
  }, [])

  const setUiFontSize = useCallback((next: UiFontSize) => {
    setUiFontSizeState(next)
    writeLocal(UI_FONT_SIZE_KEY, next)
    void kvSet(UI_FONT_SIZE_KEY, next, true).catch(() => {})
  }, [])

  const setCodeFontSize = useCallback((next: number) => {
    const size = parseCodeFontSize(next)
    if (size === null) return
    setCodeFontSizeState(size)
    writeLocal(CODE_FONT_SIZE_KEY, String(size))
    void kvSet(CODE_FONT_SIZE_KEY, String(size), true).catch(() => {})
  }, [])

  const value = useMemo(
    () => ({
      mode,
      resolvedTheme,
      setMode,
      uiFontSize,
      setUiFontSize,
      codeFontSize,
      setCodeFontSize,
    }),
    [mode, resolvedTheme, setMode, uiFontSize, setUiFontSize, codeFontSize, setCodeFontSize],
  )

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext)
  if (!ctx) throw new Error('useTheme must be used within ThemeProvider')
  return ctx
}
