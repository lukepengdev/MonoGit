export type Locale = 'zh-CN' | 'en'
export type LocalePreference = 'system' | Locale
export type GitTermMode = 'zh' | 'en-verbs'

export const SUPPORTED_LOCALES: readonly Locale[] = ['zh-CN', 'en']
export const LOCALE_STORAGE_KEY = 'monogit.locale'
export const GIT_TERM_MODE_STORAGE_KEY = 'monogit.gitTermMode'

export type TranslationParams = Record<string, string | number>

export type GitTermKey =
  | 'stage'
  | 'unstage'
  | 'discard'
  | 'stash'
  | 'rebase'
  | 'cherryPick'
  | 'commit'
  | 'fetch'
  | 'pull'
  | 'push'
