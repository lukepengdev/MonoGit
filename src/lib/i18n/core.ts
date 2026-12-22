import type { GitTermKey, GitTermMode, Locale, LocalePreference, TranslationParams } from './types'

export const GIT_TERMS: Record<GitTermKey, { zh: string; en: string }> = {
  stage: { zh: '暂存', en: 'Stage' },
  unstage: { zh: '取消暂存', en: 'Unstage' },
  discard: { zh: '丢弃', en: 'Discard' },
  stash: { zh: '储藏', en: 'Stash' },
  rebase: { zh: '变基', en: 'Rebase' },
  cherryPick: { zh: '拣选', en: 'Cherry-pick' },
  commit: { zh: '提交', en: 'Commit' },
  fetch: { zh: '获取', en: 'Fetch' },
  pull: { zh: '拉取', en: 'Pull' },
  push: { zh: '推送', en: 'Push' },
}

export function isValidLocalePreference(value: unknown): value is LocalePreference {
  return value === 'system' || value === 'zh-CN' || value === 'en'
}

export function isValidGitTermMode(value: unknown): value is GitTermMode {
  return value === 'zh' || value === 'en-verbs'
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

/**
 * 解析核心 Git 操作术语：
 * 英文界面始终返回英文；中文界面下支持「全中文」或「中文界面 + 英文核心动词」模式。
 */
export function resolveGitTerm(
  locale: Locale,
  termMode: GitTermMode,
  termKey: GitTermKey,
): string {
  const entry = GIT_TERMS[termKey]
  if (locale === 'en' || termMode === 'en-verbs') {
    return entry.en
  }
  return entry.zh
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
