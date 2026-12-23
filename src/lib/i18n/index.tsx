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
  isValidLocalePreference,
  resolveLocale,
  resolveSystemLocale,
  syncActiveLocale,
} from './core'
import { tForLocale, type MessageKey } from './locales'
import {
  LOCALE_STORAGE_KEY,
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

export interface I18nContextValue {
  preference: LocalePreference
  locale: Locale
  systemLocale: Locale
  setPreference: (next: LocalePreference) => void
  t: (key: MessageKey, params?: TranslationParams) => string
}

const I18nContext = createContext<I18nContextValue | null>(null)

export function I18nProvider({ children }: { children: ReactNode }) {
  const [preference, setPreferenceState] = useState<LocalePreference>(readInitialLocalePreference)
  const [systemLocale, setSystemLocale] = useState<Locale>(() => resolveSystemLocale())

  const locale = resolveLocale(preference, systemLocale)

  syncActiveLocale(preference, locale)

  useEffect(() => {
    applyDocumentLang(locale)
    void setAppLocale(locale).catch(() => {
      // Ignore sync failures in pure browser mode or early startup
    })
  }, [locale, preference])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const handleLanguageChange = () => {
      setSystemLocale(resolveSystemLocale())
    }
    window.addEventListener('languagechange', handleLanguageChange)
    return () => window.removeEventListener('languagechange', handleLanguageChange)
  }, [])

  // 启动时从 SQLite app_kv 同步持久化的语言偏好
  useEffect(() => {
    if (!isTauriRuntime()) return
    let active = true

    void kvGet(LOCALE_STORAGE_KEY)
      .then((localeEntry) => {
        if (!active) return
        if (localeEntry && isValidLocalePreference(localeEntry.value)) {
          setPreferenceState(localeEntry.value)
          try {
            localStorage.setItem(LOCALE_STORAGE_KEY, localeEntry.value)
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

  const setPreference = useCallback(
    (next: LocalePreference) => {
      setPreferenceState(next)
      try {
        localStorage.setItem(LOCALE_STORAGE_KEY, next)
      } catch {
        // ignore
      }
      const nextResolved = resolveLocale(next, systemLocale)
      void kvSet(LOCALE_STORAGE_KEY, next, true)
        .catch(() => {
          // SQLite write failure does not block live UI switching
        })
        .finally(() => {
          void setAppLocale(nextResolved).catch(() => {
            // Ignore sync failures in pure browser mode
          })
        })
    },
    [systemLocale],
  )

  const translate = useCallback(
    (key: MessageKey, params?: TranslationParams) => tForLocale(locale, key, params),
    [locale],
  )

  const value = useMemo<I18nContextValue>(
    () => ({
      preference,
      locale,
      systemLocale,
      setPreference,
      t: translate,
    }),
    [preference, locale, systemLocale, setPreference, translate],
  )

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext)
  if (!ctx) throw new Error('useI18n must be used within I18nProvider')
  return ctx
}
