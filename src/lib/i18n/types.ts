export type Locale = 'zh-CN' | 'en'
export type LocalePreference = 'system' | Locale

export const SUPPORTED_LOCALES: readonly Locale[] = ['zh-CN', 'en']
export const LOCALE_STORAGE_KEY = 'monogit.locale'

export type TranslationParams = Record<string, string | number>
