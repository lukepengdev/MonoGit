import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import { isTauriRuntime, kvGet, kvSet, setAppLocale } from '@/lib/tauri'
import {
  applyDocumentLang,
  isValidGitTermMode,
  isValidLocalePreference,
  resolveGitTerm,
  resolveLocale,
  resolveSystemLocale,
  syncActiveLocale,
} from './core'
import { tForLocale, type MessageKey } from './locales'
import {
  GIT_TERM_MODE_STORAGE_KEY,
  LOCALE_STORAGE_KEY,
  type GitTermKey,
  type GitTermMode,
  type Locale,
  type LocalePreference,
  type TranslationParams,
} from './types'

export * from './types'
export * from './core'
export { MESSAGES, t, tForLocale, type MessageKey } from './locales'

function readInitialLocalePreference(): LocalePreference {
  if (typeof window === 'undefined') return 'system'
  try {
    const saved = localStorage.getItem(LOCALE_STORAGE_KEY)
    if (isValidLocalePreference(saved)) return saved
  } catch {
    // ignore storage access errors
  }
  return 'system'
}

function readInitialGitTermMode(): GitTermMode {
  if (typeof window === 'undefined') return 'en-verbs'
  try {
    const saved = localStorage.getItem(GIT_TERM_MODE_STORAGE_KEY)
    if (isValidGitTermMode(saved)) return saved
  } catch {
    // ignore storage access errors
  }
  return 'en-verbs'
}

export interface I18nContextValue {
  preference: LocalePreference
  locale: Locale
  systemLocale: Locale
  gitTermMode: GitTermMode
  setPreference: (next: LocalePreference) => void
  setGitTermMode: (next: GitTermMode) => void
  t: (key: MessageKey, params?: TranslationParams) => string
  term: (termKey: GitTermKey) => string
}

const I18nContext = createContext<I18nContextValue | null>(null)

export function I18nProvider({ children }: { children: ReactNode }) {
  const [preference, setPreferenceState] = useState<LocalePreference>(readInitialLocalePreference)
  const [gitTermMode, setGitTermModeState] = useState<GitTermMode>(readInitialGitTermMode)
  const [systemLocale, setSystemLocale] = useState<Locale>(() => resolveSystemLocale())

  const locale = resolveLocale(preference, systemLocale)

  syncActiveLocale(preference, locale)

  useEffect(() => {
    applyDocumentLang(locale)
    void setAppLocale(locale).catch(() => {
      // Ignore sync failures in pure browser mode or early startup
    })
  }, [locale])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const handleLanguageChange = () => {
      setSystemLocale(resolveSystemLocale())
    }
    window.addEventListener('languagechange', handleLanguageChange)
    return () => window.removeEventListener('languagechange', handleLanguageChange)
  }, [])

  // 启动时从 SQLite app_kv 同步持久化的语言与 Git 术语偏好
  useEffect(() => {
    if (!isTauriRuntime()) return
    let active = true

    void Promise.all([kvGet(LOCALE_STORAGE_KEY), kvGet(GIT_TERM_MODE_STORAGE_KEY)])
      .then(([localeEntry, termEntry]) => {
        if (!active) return
        if (localeEntry && isValidLocalePreference(localeEntry.value)) {
          setPreferenceState(localeEntry.value)
          try {
            localStorage.setItem(LOCALE_STORAGE_KEY, localeEntry.value)
          } catch {
            // ignore
          }
        }
        if (termEntry && isValidGitTermMode(termEntry.value)) {
          setGitTermModeState(termEntry.value)
          try {
            localStorage.setItem(GIT_TERM_MODE_STORAGE_KEY, termEntry.value)
          } catch {
            // ignore
          }
        }
      })
      .catch(() => {
        // Keep localStorage fallback on failure
      })

    return () => {
      active = false
    }
  }, [])

  const setPreference = useCallback((next: LocalePreference) => {
    setPreferenceState(next)
    try {
      localStorage.setItem(LOCALE_STORAGE_KEY, next)
    } catch {
      // ignore
    }
    void kvSet(LOCALE_STORAGE_KEY, next, true).catch(() => {
      // SQLite write failure does not block live UI switching
    })
  }, [])

  const setGitTermMode = useCallback((next: GitTermMode) => {
    setGitTermModeState(next)
    try {
      localStorage.setItem(GIT_TERM_MODE_STORAGE_KEY, next)
    } catch {
      // ignore
    }
    void kvSet(GIT_TERM_MODE_STORAGE_KEY, next, true).catch(() => {
      // ignore
    })
  }, [])

  const translate = useCallback(
    (key: MessageKey, params?: TranslationParams) => tForLocale(locale, key, params),
    [locale],
  )

  const term = useCallback(
    (termKey: GitTermKey) => resolveGitTerm(locale, gitTermMode, termKey),
    [locale, gitTermMode],
  )

  const value = useMemo<I18nContextValue>(
    () => ({
      preference,
      locale,
      systemLocale,
      gitTermMode,
      setPreference,
      setGitTermMode,
      t: translate,
      term,
    }),
    [preference, locale, systemLocale, gitTermMode, setPreference, setGitTermMode, translate, term],
  )

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext)
  if (!ctx) throw new Error('useI18n must be used within I18nProvider')
  return ctx
}
