import type { MessageKey } from '@/lib/i18n/locales'
import type { Locale } from '@/lib/i18n/types'

export const SHORTCUTS_STORAGE_KEY = 'monogit.shortcuts'

export type ShortcutGroupId = 'navigation' | 'changes' | 'history' | 'image' | 'settings'

export type ShortcutScope =
  | 'global'
  | 'changes-input'
  | 'history'
  | 'history-review'
  | 'review'
  | 'diff'
  | 'image'
  | 'settings'

export type ShortcutId =
  | 'openSettings'
  | 'quickSwitchRepo'
  | 'openCommandPalette'
  | 'openOverview'
  | 'toggleSidebar'
  | 'openRepo'
  | 'cloneRepo'
  | 'refresh'
  | 'runActiveWorktree'
  | 'viewChanges'
  | 'viewHistory'
  | 'viewWorktrees'
  | 'viewInsights'
  | 'nextTab'
  | 'prevTab'
  | 'commitStaged'
  | 'stashChanges'
  | 'historyOpenReview'
  | 'historyNextCommit'
  | 'historyPrevCommit'
  | 'reviewToggleDrawer'
  | 'reviewNextFile'
  | 'reviewPrevFile'
  | 'diffFind'
  | 'imagePrev'
  | 'imageNext'
  | 'settingsSearch'

export interface ShortcutBinding {
  mod?: boolean
  ctrl?: boolean
  alt?: boolean
  shift?: boolean
  key: string
}

export type ShortcutOverrides = Partial<Record<ShortcutId, ShortcutBinding | null>>
export type ResolvedShortcutBindings = Record<ShortcutId, ShortcutBinding | null>

export interface ShortcutDefinition {
  id: ShortcutId
  group: ShortcutGroupId
  scope: ShortcutScope
  requireModifier: boolean
  defaultBinding: ShortcutBinding
  fallbackDefaults?: readonly ShortcutBinding[]
  labelKey: MessageKey
}

export interface ShortcutKeyEventLike {
  key: string
  code?: string
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
  isComposing?: boolean
}

export const SHORTCUT_GROUPS: readonly {
  id: ShortcutGroupId
  eyebrow: string
  titleKey: MessageKey
}[] = [
  { id: 'navigation', eyebrow: 'NAVIGATION', titleKey: 'settings.shortcuts.group.navigation' },
  { id: 'changes', eyebrow: 'CHANGES', titleKey: 'settings.shortcuts.group.changes' },
  { id: 'history', eyebrow: 'HISTORY & REVIEW', titleKey: 'settings.shortcuts.group.history' },
  { id: 'image', eyebrow: 'IMAGE REVIEW', titleKey: 'settings.shortcuts.group.image' },
  { id: 'settings', eyebrow: 'SETTINGS', titleKey: 'settings.shortcuts.group.settings' },
]

export const SHORTCUT_DEFINITIONS: readonly ShortcutDefinition[] = [
  {
    id: 'openSettings',
    group: 'navigation',
    scope: 'global',
    requireModifier: true,
    defaultBinding: { mod: true, key: ',' },
    labelKey: 'shortcuts.action.openSettings',
  },
  {
    id: 'quickSwitchRepo',
    group: 'navigation',
    scope: 'global',
    requireModifier: true,
    defaultBinding: { mod: true, key: 'P' },
    labelKey: 'shortcuts.action.quickSwitchRepo',
  },
  {
    id: 'openCommandPalette',
    group: 'navigation',
    scope: 'global',
    requireModifier: true,
    defaultBinding: { mod: true, key: 'K' },
    labelKey: 'shortcuts.action.openCommandPalette',
  },
  {
    id: 'openOverview',
    group: 'navigation',
    scope: 'global',
    requireModifier: true,
    defaultBinding: { mod: true, key: 'T' },
    labelKey: 'shortcuts.action.openOverview',
  },
  {
    id: 'toggleSidebar',
    group: 'navigation',
    scope: 'global',
    requireModifier: true,
    defaultBinding: { mod: true, key: '\\' },
    labelKey: 'shortcuts.action.toggleSidebar',
  },
  {
    id: 'openRepo',
    group: 'navigation',
    scope: 'global',
    requireModifier: true,
    defaultBinding: { mod: true, key: 'O' },
    labelKey: 'shortcuts.action.openRepo',
  },
  {
    id: 'cloneRepo',
    group: 'navigation',
    scope: 'global',
    requireModifier: true,
    defaultBinding: { mod: true, shift: true, key: 'O' },
    labelKey: 'shortcuts.action.cloneRepo',
  },
  {
    id: 'refresh',
    group: 'navigation',
    scope: 'global',
    requireModifier: true,
    defaultBinding: { mod: true, key: 'R' },
    labelKey: 'shortcuts.action.refresh',
  },
  {
    id: 'runActiveWorktree',
    group: 'navigation',
    scope: 'global',
    requireModifier: true,
    defaultBinding: { mod: true, shift: true, key: 'R' },
    labelKey: 'shortcuts.action.runActiveWorktree',
  },
  {
    id: 'viewChanges',
    group: 'navigation',
    scope: 'global',
    requireModifier: true,
    defaultBinding: { mod: true, key: '1' },
    labelKey: 'shortcuts.action.viewChanges',
  },
  {
    id: 'viewHistory',
    group: 'navigation',
    scope: 'global',
    requireModifier: true,
    defaultBinding: { mod: true, key: '2' },
    labelKey: 'shortcuts.action.viewHistory',
  },
  {
    id: 'viewWorktrees',
    group: 'navigation',
    scope: 'global',
    requireModifier: true,
    defaultBinding: { mod: true, key: '3' },
    labelKey: 'shortcuts.action.viewWorktrees',
  },
  {
    id: 'viewInsights',
    group: 'navigation',
    scope: 'global',
    requireModifier: true,
    defaultBinding: { mod: true, key: '4' },
    labelKey: 'shortcuts.action.viewInsights',
  },
  {
    id: 'nextTab',
    group: 'navigation',
    scope: 'global',
    requireModifier: true,
    defaultBinding: { ctrl: true, key: 'Tab' },
    fallbackDefaults: [{ mod: true, shift: true, key: ']' }],
    labelKey: 'shortcuts.action.nextTab',
  },
  {
    id: 'prevTab',
    group: 'navigation',
    scope: 'global',
    requireModifier: true,
    defaultBinding: { ctrl: true, shift: true, key: 'Tab' },
    fallbackDefaults: [{ mod: true, shift: true, key: '[' }],
    labelKey: 'shortcuts.action.prevTab',
  },
  {
    id: 'commitStaged',
    group: 'changes',
    scope: 'changes-input',
    requireModifier: true,
    defaultBinding: { mod: true, key: 'Enter' },
    labelKey: 'shortcuts.action.commitStaged',
  },
  {
    id: 'stashChanges',
    group: 'changes',
    scope: 'global',
    requireModifier: true,
    defaultBinding: { mod: true, shift: true, key: 'S' },
    labelKey: 'shortcuts.action.stashChanges',
  },
  {
    id: 'historyOpenReview',
    group: 'history',
    scope: 'history',
    requireModifier: false,
    defaultBinding: { key: 'Enter' },
    labelKey: 'shortcuts.action.historyOpenReview',
  },
  {
    id: 'historyNextCommit',
    group: 'history',
    scope: 'history-review',
    requireModifier: false,
    defaultBinding: { key: 'J' },
    labelKey: 'shortcuts.action.historyNextCommit',
  },
  {
    id: 'historyPrevCommit',
    group: 'history',
    scope: 'history-review',
    requireModifier: false,
    defaultBinding: { key: 'K' },
    labelKey: 'shortcuts.action.historyPrevCommit',
  },
  {
    id: 'reviewToggleDrawer',
    group: 'history',
    scope: 'review',
    requireModifier: true,
    defaultBinding: { mod: true, key: 'B' },
    labelKey: 'shortcuts.action.reviewToggleDrawer',
  },
  {
    id: 'reviewNextFile',
    group: 'history',
    scope: 'review',
    requireModifier: false,
    defaultBinding: { alt: true, key: 'ArrowDown' },
    labelKey: 'shortcuts.action.reviewNextFile',
  },
  {
    id: 'reviewPrevFile',
    group: 'history',
    scope: 'review',
    requireModifier: false,
    defaultBinding: { alt: true, key: 'ArrowUp' },
    labelKey: 'shortcuts.action.reviewPrevFile',
  },
  {
    id: 'imagePrev',
    group: 'image',
    scope: 'image',
    requireModifier: false,
    defaultBinding: { key: 'ArrowLeft' },
    labelKey: 'shortcuts.action.imagePrev',
  },
  {
    id: 'imageNext',
    group: 'image',
    scope: 'image',
    requireModifier: false,
    defaultBinding: { key: 'ArrowRight' },
    labelKey: 'shortcuts.action.imageNext',
  },
  {
    id: 'settingsSearch',
    group: 'settings',
    scope: 'settings',
    requireModifier: true,
    defaultBinding: { mod: true, key: 'F' },
    labelKey: 'shortcuts.action.settingsSearch',
  },
  {
    id: 'diffFind',
    group: 'history',
    scope: 'diff',
    requireModifier: true,
    defaultBinding: { mod: true, key: 'F' },
    labelKey: 'shortcuts.action.diffFind',
  },
]

export const SHORTCUT_DEFINITION_MAP: Record<ShortcutId, ShortcutDefinition> =
  SHORTCUT_DEFINITIONS.reduce(
    (acc, def) => {
      acc[def.id] = def
      return acc
    },
    {} as Record<ShortcutId, ShortcutDefinition>,
  )

export const DEFAULT_SHORTCUT_BINDINGS: ResolvedShortcutBindings = SHORTCUT_DEFINITIONS.reduce(
  (acc, def) => {
    acc[def.id] = { ...def.defaultBinding }
    return acc
  },
  {} as ResolvedShortcutBindings,
)

const CODE_KEY_MAP: Record<string, string> = {
  Comma: ',',
  Period: '.',
  Slash: '/',
  Semicolon: ';',
  Quote: "'",
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Minus: '-',
  Equal: '=',
  Backquote: '`',
  Enter: 'Enter',
  NumpadEnter: 'Enter',
  Tab: 'Tab',
  Space: 'Space',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  Backspace: 'Backspace',
  Delete: 'Delete',
}

for (let code = 65; code <= 90; code += 1) {
  const letter = String.fromCharCode(code)
  CODE_KEY_MAP[`Key${letter}`] = letter
}

for (let digit = 0; digit <= 9; digit += 1) {
  CODE_KEY_MAP[`Digit${digit}`] = String(digit)
}

for (let fn = 1; fn <= 12; fn += 1) {
  CODE_KEY_MAP[`F${fn}`] = `F${fn}`
}

const IGNORED_KEYS = new Set([
  'Meta',
  'Control',
  'Alt',
  'AltGraph',
  'Shift',
  'CapsLock',
  'NumLock',
  'ScrollLock',
  'Dead',
  'Process',
  'Unidentified',
  'Escape',
  'Esc',
  'OS',
])

const IGNORED_CODES = new Set([
  'MetaLeft',
  'MetaRight',
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'ShiftLeft',
  'ShiftRight',
  'CapsLock',
  'NumLock',
  'ScrollLock',
  'Escape',
])

const SHIFTED_PUNCTUATION_MAP: Record<string, string> = {
  '<': ',',
  '>': '.',
  '?': '/',
  ':': ';',
  '"': "'",
  '{': '[',
  '}': ']',
  '|': '\\',
  _: '-',
  '+': '=',
  '~': '`',
}

const NAMED_KEYS_LOWER_MAP: Record<string, string> = {
  enter: 'Enter',
  return: 'Enter',
  tab: 'Tab',
  ' ': 'Space',
  space: 'Space',
  spacebar: 'Space',
  arrowup: 'ArrowUp',
  arrowdown: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  arrowright: 'ArrowRight',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  backspace: 'Backspace',
  delete: 'Delete',
}

for (let fn = 1; fn <= 12; fn += 1) {
  NAMED_KEYS_LOWER_MAP[`f${fn}`] = `F${fn}`
}

const ALLOWED_PUNCTUATION = new Set([',', '.', '/', ';', "'", '[', ']', '\\', '-', '=', '`'])

export function normalizeKeyIdentifier(key: string, code?: string): string | null {
  if (code) {
    if (IGNORED_CODES.has(code)) return null
    if (code in CODE_KEY_MAP) {
      return CODE_KEY_MAP[code]
    }
  }

  if (!key || IGNORED_KEYS.has(key)) return null

  const lower = key.toLowerCase()
  if (lower in NAMED_KEYS_LOWER_MAP) {
    return NAMED_KEYS_LOWER_MAP[lower]
  }

  if (key.length === 1) {
    if (/^[a-zA-Z]$/.test(key)) return key.toUpperCase()
    if (/^[0-9]$/.test(key)) return key
    if (ALLOWED_PUNCTUATION.has(key)) return key
    if (key in SHIFTED_PUNCTUATION_MAP) return SHIFTED_PUNCTUATION_MAP[key]
  }

  return null
}

export function canonicalizeBinding(raw: ShortcutBinding): ShortcutBinding | null {
  const key = normalizeKeyIdentifier(raw.key)
  if (!key) return null
  const binding: ShortcutBinding = { key }
  if (raw.mod) binding.mod = true
  if (raw.ctrl) binding.ctrl = true
  if (raw.alt) binding.alt = true
  if (raw.shift) binding.shift = true
  return binding
}

export function normalizeKeyboardEvent(
  event: ShortcutKeyEventLike,
  isMac: boolean,
): ShortcutBinding | null {
  if (event.isComposing) return null
  const key = normalizeKeyIdentifier(event.key, event.code)
  if (!key) return null

  const binding: ShortcutBinding = { key }
  if (isMac) {
    if (event.metaKey) binding.mod = true
    if (event.ctrlKey) binding.ctrl = true
  } else if (event.ctrlKey || event.metaKey) {
    binding.mod = true
  }
  if (event.altKey) binding.alt = true
  if (event.shiftKey) binding.shift = true
  return binding
}

export function bindingsEqual(
  a: ShortcutBinding | null | undefined,
  b: ShortcutBinding | null | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    Boolean(a.mod) === Boolean(b.mod) &&
    Boolean(a.ctrl) === Boolean(b.ctrl) &&
    Boolean(a.alt) === Boolean(b.alt) &&
    Boolean(a.shift) === Boolean(b.shift) &&
    a.key === b.key
  )
}

export function resolveShortcutBindings(overrides: ShortcutOverrides): ResolvedShortcutBindings {
  const resolved = {} as ResolvedShortcutBindings
  for (const def of SHORTCUT_DEFINITIONS) {
    if (Object.prototype.hasOwnProperty.call(overrides, def.id)) {
      const override = overrides[def.id]
      resolved[def.id] = override ? canonicalizeBinding(override) : null
    } else {
      resolved[def.id] = { ...def.defaultBinding }
    }
  }
  return resolved
}

export function matchesBinding(
  binding: ShortcutBinding | null | undefined,
  event: ShortcutKeyEventLike,
  isMac: boolean,
): boolean {
  if (!binding || event.isComposing) return false

  const key = normalizeKeyIdentifier(event.key, event.code)
  if (!key || key !== binding.key) return false

  const meta = Boolean(event.metaKey)
  const ctrl = Boolean(event.ctrlKey)
  const alt = Boolean(event.altKey)
  const shift = Boolean(event.shiftKey)

  if (Boolean(binding.alt) !== alt) return false
  if (Boolean(binding.shift) !== shift) return false

  const wantMod = Boolean(binding.mod)
  const wantCtrl = Boolean(binding.ctrl)

  if (wantMod && wantCtrl) {
    return meta && ctrl
  }
  if (wantMod && !wantCtrl) {
    if (isMac) return meta && !ctrl
    // 非 macOS 下，标准 Ctrl 快捷键与测试中派发的 metaKey 均视为 Mod
    return (ctrl && !meta) || (meta && !ctrl)
  }
  if (!wantMod && wantCtrl) {
    return ctrl && !meta
  }
  return !meta && !ctrl
}

function anyActiveBindingMatches(
  resolved: ResolvedShortcutBindings,
  event: ShortcutKeyEventLike,
  isMac: boolean,
): boolean {
  for (const def of SHORTCUT_DEFINITIONS) {
    if (matchesBinding(resolved[def.id], event, isMac)) {
      return true
    }
  }
  return false
}

export function matchesShortcutAction(
  id: ShortcutId,
  event: ShortcutKeyEventLike,
  overrides: ShortcutOverrides,
  isMac: boolean,
  resolvedBindings?: ResolvedShortcutBindings,
): boolean {
  const resolved = resolvedBindings ?? resolveShortcutBindings(overrides)
  const activeBinding = resolved[id]
  if (matchesBinding(activeBinding, event, isMac)) {
    return true
  }

  // 仅当该快捷键仍保持默认（未覆写也未清空）时响应备用键（如 ⌘K、⌘⇧] / ⌘⇧[），
  // 且若用户已将备用键重新分配给其他操作，则让位给用户绑定
  if (!Object.prototype.hasOwnProperty.call(overrides, id)) {
    const fallbacks = SHORTCUT_DEFINITION_MAP[id].fallbackDefaults
    if (fallbacks && fallbacks.length > 0 && !anyActiveBindingMatches(resolved, event, isMac)) {
      return fallbacks.some((fallback) => matchesBinding(fallback, event, isMac))
    }
  }

  return false
}

const RESERVED_SINGLE_MOD_KEYS = new Set(['Q', 'W', 'H', 'M', 'C', 'V', 'X', 'A', 'Z'])

export function isReservedShortcut(binding: ShortcutBinding): boolean {
  const hasOnlyMod = Boolean(binding.mod) && !binding.ctrl && !binding.alt
  if (!hasOnlyMod) return false
  if (!binding.shift && RESERVED_SINGLE_MOD_KEYS.has(binding.key)) {
    return true
  }
  if (binding.shift && binding.key === 'Z') {
    return true
  }
  return false
}

export type ShortcutValidationError = 'reserved' | 'modifierRequired'

export function validateShortcutBinding(
  id: ShortcutId,
  binding: ShortcutBinding,
): ShortcutValidationError | null {
  if (isReservedShortcut(binding)) {
    return 'reserved'
  }
  const def = SHORTCUT_DEFINITION_MAP[id]
  if (def.requireModifier) {
    const isFunctionKey = /^F([1-9]|1[0-2])$/.test(binding.key)
    if (!binding.mod && !binding.ctrl && !binding.alt && !isFunctionKey) {
      return 'modifierRequired'
    }
  }
  return null
}

const OVERLAPPING_SCOPES: Record<ShortcutScope, readonly ShortcutScope[]> = {
  global: ['global', 'changes-input', 'history', 'history-review', 'review', 'diff', 'image', 'settings'],
  'changes-input': ['global', 'changes-input'],
  history: ['global', 'history', 'history-review'],
  'history-review': ['global', 'history', 'history-review', 'review', 'diff', 'image'],
  review: ['global', 'history-review', 'review', 'diff', 'image'],
  diff: ['global', 'history-review', 'review', 'diff'],
  image: ['global', 'history-review', 'review', 'image'],
  settings: ['global', 'settings'],
}

export function scopesOverlap(a: ShortcutScope, b: ShortcutScope): boolean {
  return OVERLAPPING_SCOPES[a].includes(b)
}

function sameEffectiveBinding(a: ShortcutBinding, b: ShortcutBinding, isMac: boolean): boolean {
  if (a.key !== b.key) return false
  if (Boolean(a.alt) !== Boolean(b.alt)) return false
  if (Boolean(a.shift) !== Boolean(b.shift)) return false
  if (isMac) {
    return Boolean(a.mod) === Boolean(b.mod) && Boolean(a.ctrl) === Boolean(b.ctrl)
  }
  return Boolean(a.mod || a.ctrl) === Boolean(b.mod || b.ctrl)
}

export function findShortcutConflicts(
  id: ShortcutId,
  binding: ShortcutBinding,
  resolved: ResolvedShortcutBindings,
  isMac: boolean,
): ShortcutId[] {
  const targetScope = SHORTCUT_DEFINITION_MAP[id].scope
  const conflicts: ShortcutId[] = []
  for (const def of SHORTCUT_DEFINITIONS) {
    if (def.id === id) continue
    const other = resolved[def.id]
    if (!other) continue
    if (!scopesOverlap(targetScope, def.scope)) continue
    if (sameEffectiveBinding(binding, other, isMac)) {
      conflicts.push(def.id)
    }
  }
  return conflicts
}

const KEY_DISPLAY_MAC: Record<string, string> = {
  Enter: '↵',
  Tab: '⇥',
  Space: 'Space',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  Backspace: '⌫',
  Delete: '⌦',
  PageUp: 'PgUp',
  PageDown: 'PgDn',
}

const KEY_DISPLAY_OTHER: Record<string, string> = {
  Enter: '↵',
  Tab: 'Tab',
  Space: 'Space',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  Backspace: 'Backspace',
  Delete: 'Del',
  PageUp: 'PgUp',
  PageDown: 'PgDn',
}

export function formatShortcutTokens(
  binding: ShortcutBinding | null | undefined,
  isMac: boolean,
): string[] {
  if (!binding) return []
  const tokens: string[] = []
  if (isMac) {
    if (binding.ctrl) tokens.push('⌃')
    if (binding.alt) tokens.push('⌥')
    if (binding.shift) tokens.push('⇧')
    if (binding.mod) tokens.push('⌘')
    tokens.push(KEY_DISPLAY_MAC[binding.key] ?? binding.key)
  } else {
    if (binding.mod || binding.ctrl) tokens.push('Ctrl')
    if (binding.alt) tokens.push('Alt')
    if (binding.shift) tokens.push('Shift')
    tokens.push(KEY_DISPLAY_OTHER[binding.key] ?? binding.key)
  }
  return tokens
}

export function formatShortcut(
  binding: ShortcutBinding | null | undefined,
  isMac: boolean,
): string {
  const tokens = formatShortcutTokens(binding, isMac)
  if (tokens.length === 0) return ''
  return isMac ? tokens.join('') : tokens.join('+')
}

const TAURI_ACCELERATOR_KEY_MAP: Record<string, string> = {
  ',': 'Comma',
  '.': 'Period',
  '/': 'Slash',
  ';': 'Semicolon',
  "'": 'Quote',
  '[': 'BracketLeft',
  ']': 'BracketRight',
  '\\': 'Backslash',
  '-': 'Minus',
  '=': 'Equal',
  '`': 'Backquote',
  Enter: 'Enter',
  Tab: 'Tab',
  Space: 'Space',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  Backspace: 'Backspace',
  Delete: 'Delete',
}

export function formatTauriAccelerator(
  binding: ShortcutBinding | null | undefined,
): string | null {
  if (!binding) return null
  const parts: string[] = []
  if (binding.mod) parts.push('CmdOrCtrl')
  if (binding.ctrl) parts.push('Ctrl')
  if (binding.alt) parts.push('Alt')
  if (binding.shift) parts.push('Shift')

  const keyPart =
    TAURI_ACCELERATOR_KEY_MAP[binding.key] ??
    (/^[A-Z0-9]$/.test(binding.key) || /^F([1-9]|1[0-2])$/.test(binding.key)
      ? binding.key
      : null)
  if (!keyPart) return null
  parts.push(keyPart)
  return parts.join('+')
}

export function appendShortcutHint(label: string, shortcut: string, locale: Locale): string {
  if (!shortcut) return label
  return locale === 'zh-CN' ? `${label}（${shortcut}）` : `${label} (${shortcut})`
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseShortcutOverrides(raw: string | null | undefined): ShortcutOverrides {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!isPlainObject(parsed)) return {}
    const result: ShortcutOverrides = {}
    for (const def of SHORTCUT_DEFINITIONS) {
      if (!Object.prototype.hasOwnProperty.call(parsed, def.id)) continue
      const entry = parsed[def.id]
      if (entry === null) {
        result[def.id] = null
        continue
      }
      if (!isPlainObject(entry) || typeof entry.key !== 'string') continue
      const canonical = canonicalizeBinding({
        key: entry.key,
        mod: Boolean(entry.mod),
        ctrl: Boolean(entry.ctrl),
        alt: Boolean(entry.alt),
        shift: Boolean(entry.shift),
      })
      if (!canonical) continue
      if (validateShortcutBinding(def.id, canonical) !== null) continue
      if (!bindingsEqual(canonical, def.defaultBinding)) {
        result[def.id] = canonical
      }
    }
    return result
  } catch {
    return {}
  }
}

export function serializeShortcutOverrides(overrides: ShortcutOverrides): string {
  const compact: Record<string, ShortcutBinding | null> = {}
  for (const def of SHORTCUT_DEFINITIONS) {
    if (!Object.prototype.hasOwnProperty.call(overrides, def.id)) continue
    const val = overrides[def.id]
    if (val === null) {
      compact[def.id] = null
    } else if (val) {
      const canonical = canonicalizeBinding(val)
      if (canonical && !bindingsEqual(canonical, def.defaultBinding)) {
        compact[def.id] = canonical
      }
    }
  }
  return JSON.stringify(compact)
}
