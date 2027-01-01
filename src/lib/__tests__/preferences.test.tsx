import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { I18nProvider, LOCALE_STORAGE_KEY, useI18n } from '../i18n'
import { ThemeProvider, useTheme } from '../theme'
import { kvGet, kvSet, setAppLocale } from '../tauri'

vi.mock('../tauri', () => ({
  isTauriRuntime: () => true,
  kvGet: vi.fn(async () => null),
  kvSet: vi.fn(async () => {}),
  setAppLocale: vi.fn(async () => {}),
}))

let root: Root
let theme: ReturnType<typeof useTheme>
let language: ReturnType<typeof useI18n>

function Preferences() {
  theme = useTheme()
  language = useI18n()
  return null
}

beforeEach(() => {
  vi.clearAllMocks()
  const events = { addEventListener: vi.fn(), removeEventListener: vi.fn() }
  const storage = new Map<string, string>()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('localStorage', { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) })
  vi.stubGlobal('navigator', { languages: ['zh-CN'] })
  vi.stubGlobal('document', {
    ...events,
    documentElement: {
      classList: { toggle: vi.fn() }, setAttribute: vi.fn(), style: { setProperty: vi.fn() },
    },
    createElement: () => ({ ...events, nodeType: 1, tagName: 'DIV', ownerDocument: document }),
  })
  vi.stubGlobal('window', { ...events, document, HTMLIFrameElement: class {}, matchMedia: () => events })
  root = createRoot(document.createElement('div'))
})

afterEach(() => {
  act(() => root.unmount())
  vi.unstubAllGlobals()
})

async function mount() {
  await act(async () => root.render(
    <ThemeProvider><I18nProvider><Preferences /></I18nProvider></ThemeProvider>,
  ))
}

it('keeps manual preferences when startup storage responds late, restoring untouched settings', async () => {
  let finish!: () => void
  const pending = new Promise<void>((resolve) => { finish = resolve })
  const saved: Record<string, string> = {
    'monogit.theme': 'light',
    'monogit.uiFontSize': 'large',
    'monogit.codeFontSize': '12',
    [LOCALE_STORAGE_KEY]: 'zh-CN',
  }
  vi.mocked(kvGet).mockImplementation(async (key) => {
    await pending
    return { value: saved[key], isRaw: true }
  })
  await mount()
  act(() => {
    theme.setMode('dark')
    theme.setCodeFontSize(16)
    language.setPreference('en')
  })
  await act(async () => finish())
  expect(theme).toMatchObject({ mode: 'dark', codeFontSize: 16, uiFontSize: 'large' })
  expect(language.preference).toBe('en')
  expect(localStorage.getItem('monogit.theme')).toBe('dark')
  expect(localStorage.getItem('monogit.codeFontSize')).toBe('16')
  expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('en')
  expect(kvSet).toHaveBeenCalledTimes(3)
})

it('restores untouched settings and persists only valid font changes', async () => {
  vi.mocked(kvGet).mockImplementation(async (key) => {
    if (key === LOCALE_STORAGE_KEY) return { value: 'en', isRaw: true }
    if (key === 'monogit.codeFontSize') return { value: '14', isRaw: true }
    return null
  })
  await mount()
  act(() => {
    theme.setUiFontSize('small')
    theme.setCodeFontSize(99)
  })
  expect(theme).toMatchObject({ uiFontSize: 'small', codeFontSize: 14 })
  expect(language.preference).toBe('en')
  expect(kvSet).toHaveBeenCalledExactlyOnceWith('monogit.uiFontSize', 'small', true)
})

it('does not replay the previous menu language if storage finishes before React renders', async () => {
  vi.mocked(kvGet).mockResolvedValue(null)
  await mount()
  vi.mocked(setAppLocale).mockClear()
  await act(async () => language.setPreference('en'))
  expect(setAppLocale).toHaveBeenCalledWith('en')
  expect(setAppLocale).not.toHaveBeenCalledWith('zh-CN')
})

it('synchronizes the current menu language when an older preference write completes last', async () => {
  vi.mocked(kvGet).mockResolvedValue(null)
  await mount()
  let finish!: () => void
  vi.mocked(kvSet).mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
  act(() => language.setPreference('en'))
  await act(async () => language.setPreference('zh-CN'))
  await act(async () => finish())
  expect(document.documentElement.lang).toBe('zh-CN')
  expect(setAppLocale).toHaveBeenLastCalledWith('zh-CN')
})

it('defaults fontPreference to system and applies data-font on mount', async () => {
  vi.mocked(kvGet).mockResolvedValue(null)
  await mount()
  expect(theme.fontPreference).toBe('system')
  expect(document.documentElement.setAttribute).toHaveBeenCalledWith('data-font', 'system')
})

it('restores monogit.font from storage unless manually changed before response arrives', async () => {
  vi.mocked(kvGet).mockImplementation(async (key) => {
    if (key === 'monogit.font') return { value: 'project', isRaw: true }
    return null
  })
  await mount()
  expect(theme.fontPreference).toBe('project')
  expect(localStorage.getItem('monogit.font')).toBe('project')
  expect(document.documentElement.setAttribute).toHaveBeenCalledWith('data-font', 'project')

  act(() => root.unmount())
  vi.clearAllMocks()
  localStorage.setItem('monogit.font', 'project')
  root = createRoot(document.createElement('div'))

  let finish!: () => void
  const pending = new Promise<void>((resolve) => { finish = resolve })
  vi.mocked(kvGet).mockImplementation(async (key) => {
    await pending
    if (key === 'monogit.font') return { value: 'project', isRaw: true }
    return null
  })
  await mount()
  act(() => {
    theme.setFontPreference('system')
  })
  await act(async () => finish())
  expect(theme.fontPreference).toBe('system')
  expect(localStorage.getItem('monogit.font')).toBe('system')
  expect(document.documentElement.setAttribute).toHaveBeenLastCalledWith('data-font', 'system')
})

it('persists valid fontPreference changes and ignores invalid values', async () => {
  vi.mocked(kvGet).mockResolvedValue(null)
  await mount()
  vi.mocked(document.documentElement.setAttribute).mockClear()

  act(() => {
    theme.setFontPreference('project')
  })
  expect(theme.fontPreference).toBe('project')
  expect(localStorage.getItem('monogit.font')).toBe('project')
  expect(document.documentElement.setAttribute).toHaveBeenCalledWith('data-font', 'project')
  expect(kvSet).toHaveBeenCalledExactlyOnceWith('monogit.font', 'project', true)

  vi.mocked(kvSet).mockClear()
  act(() => {
    theme.setFontPreference('invalid' as never)
  })
  expect(theme.fontPreference).toBe('project')
  expect(localStorage.getItem('monogit.font')).toBe('project')
  expect(kvSet).not.toHaveBeenCalled()
})
