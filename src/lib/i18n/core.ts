import type { Locale, LocalePreference, TranslationParams } from './types'

export function isValidLocalePreference(value: unknown): value is LocalePreference {
  return value === 'system' || value === 'zh-CN' || value === 'en'
}

export function resolveSystemLocale(languages?: readonly string[]): Locale {
  if (languages !== undefined) {
    for (const raw of languages) {
      const tag = raw.trim().toLowerCase()
      if (!tag) continue
      if (tag === 'zh' || tag.startsWith('zh-') || tag.startsWith('zh_')) {
        return 'zh-CN'
      }
      return 'en'
    }
    return 'en'
  }

  // Keep pure Node / Vitest tests deterministic regardless of host OS locale
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return 'zh-CN'
  }

  const navLangs: string[] = []
  if (Array.isArray(navigator.languages)) {
    navLangs.push(...navigator.languages)
  }
  if (typeof navigator.language === 'string' && navigator.language) {
    navLangs.push(navigator.language)
  }

  for (const raw of navLangs) {
    const tag = raw.trim().toLowerCase()
    if (!tag) continue
    if (tag === 'zh' || tag.startsWith('zh-') || tag.startsWith('zh_')) {
      return 'zh-CN'
    }
    return 'en'
  }

  return 'en'
}

export function resolveLocale(
  preference: LocalePreference,
  systemLocale: Locale = resolveSystemLocale(),
): Locale {
  return preference === 'system' ? systemLocale : preference
}

export function interpolate(template: string, params?: TranslationParams): string {
  if (!params) return template
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) => {
    if (Object.prototype.hasOwnProperty.call(params, key)) {
      return String(params[key])
    }
    return match
  })
}

export function translateFromDict<K extends string>(
  dicts: Record<Locale, Record<K, string>>,
  locale: Locale,
  key: K,
  params?: TranslationParams,
): string {
  const dict = dicts[locale] ?? dicts['zh-CN']
  const template = dict[key] ?? dicts['zh-CN'][key] ?? String(key)
  return interpolate(template, params)
}

let activePreference: LocalePreference = 'system'
let activeLocale: Locale = resolveSystemLocale()
let testingLocaleOverride: Locale | null = null

export function getLocalePreference(): LocalePreference {
  return activePreference
}

export function getResolvedLocale(): Locale {
  return testingLocaleOverride ?? activeLocale
}

export function syncActiveLocale(preference: LocalePreference, resolved: Locale): void {
  activePreference = preference
  activeLocale = resolved
}

export function setActiveLocaleForTesting(locale: Locale | null): void {
  testingLocaleOverride = locale
}

export function applyDocumentLang(locale: Locale): void {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = locale
  }
}
