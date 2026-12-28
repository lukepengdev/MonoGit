import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SHORTCUT_BINDINGS,
  SHORTCUT_DEFINITIONS,
  appendShortcutHint,
  findShortcutConflicts,
  formatShortcut,
  formatShortcutTokens,
  formatTauriAccelerator,
  isReservedShortcut,
  matchesBinding,
  matchesShortcutAction,
  normalizeKeyboardEvent,
  parseShortcutOverrides,
  resolveShortcutBindings,
  serializeShortcutOverrides,
  validateShortcutBinding,
} from '../core'

describe('shortcuts core normalization and matching', () => {
  it('normalizes code-based and synthetic key-only events cleanly', () => {
    expect(
      normalizeKeyboardEvent(
        { key: 'å', code: 'KeyA', altKey: true },
        true,
      ),
    ).toEqual({ alt: true, key: 'A' })

    expect(
      normalizeKeyboardEvent(
        { key: '}', code: 'BracketRight', metaKey: true, shiftKey: true },
        true,
      ),
    ).toEqual({ mod: true, shift: true, key: ']' })

    expect(
      normalizeKeyboardEvent({ key: '2', metaKey: true }, false),
    ).toEqual({ mod: true, key: '2' })

    expect(normalizeKeyboardEvent({ key: 'Shift', code: 'ShiftLeft' }, true)).toBeNull()
    expect(normalizeKeyboardEvent({ key: 'Escape', code: 'Escape' }, true)).toBeNull()
    expect(
      normalizeKeyboardEvent({ key: 'a', code: 'KeyA', isComposing: true }, true),
    ).toBeNull()
  })

  it('matches bindings across macOS, non-macOS, and Vitest synthetic metaKey events', () => {
    const binding = { mod: true, key: '2' }
    expect(matchesBinding(binding, { key: '2', metaKey: true }, true)).toBe(true)
    expect(matchesBinding(binding, { key: '2', ctrlKey: true }, true)).toBe(false)
    expect(matchesBinding(binding, { key: '2', ctrlKey: true }, false)).toBe(true)
    expect(matchesBinding(binding, { key: '2', metaKey: true }, false)).toBe(true)
    expect(matchesBinding(binding, { key: '2', ctrlKey: true, metaKey: true }, false)).toBe(false)

    const ctrlTab = { ctrl: true, key: 'Tab' }
    expect(matchesBinding(ctrlTab, { key: 'Tab', ctrlKey: true }, true)).toBe(true)
    expect(matchesBinding(ctrlTab, { key: 'Tab', metaKey: true }, true)).toBe(false)
    expect(matchesBinding(ctrlTab, { key: 'Tab', ctrlKey: true }, false)).toBe(true)
  })

  it('keeps fallback defaults active unless customized or claimed by another action', () => {
    expect(
      matchesShortcutAction(
        'nextTab',
        { key: '}', code: 'BracketRight', metaKey: true, shiftKey: true },
        {},
        true,
      ),
    ).toBe(true)

    // Once user customizes nextTab, fallback ⌘⇧] stops matching nextTab
    const customOverrides = { nextTab: { mod: true, key: 'G' } }
    expect(
      matchesShortcutAction(
        'nextTab',
        { key: '}', code: 'BracketRight', metaKey: true, shiftKey: true },
        customOverrides,
        true,
      ),
    ).toBe(false)

    // If user assigns ⌘⇧] to refresh, fallback ⌘⇧] yields to refresh
    const reassigned = { refresh: { mod: true, shift: true, key: ']' } }
    expect(
      matchesShortcutAction(
        'nextTab',
        { key: '}', code: 'BracketRight', metaKey: true, shiftKey: true },
        reassigned,
        true,
      ),
    ).toBe(false)
    expect(
      matchesShortcutAction(
        'refresh',
        { key: '}', code: 'BracketRight', metaKey: true, shiftKey: true },
        reassigned,
        true,
      ),
    ).toBe(true)
  })
})

describe('shortcuts validation, conflict scopes, formatting, and persistence', () => {
  it('blocks reserved shortcuts and enforces modifiers when required', () => {
    expect(isReservedShortcut({ mod: true, key: 'Q' })).toBe(true)
    expect(isReservedShortcut({ mod: true, key: 'W' })).toBe(true)
    expect(isReservedShortcut({ mod: true, shift: true, key: 'Z' })).toBe(true)
    expect(isReservedShortcut({ mod: true, shift: true, key: 'Q' })).toBe(false)

    expect(validateShortcutBinding('openSettings', { mod: true, key: 'Q' })).toBe('reserved')
    expect(validateShortcutBinding('openSettings', { key: 'P' })).toBe('modifierRequired')
    expect(validateShortcutBinding('openSettings', { key: 'F1' })).toBeNull()
    expect(validateShortcutBinding('historyNextCommit', { key: 'N' })).toBeNull()
  })

  it('detects scope-aware conflicts and skips non-overlapping scopes', () => {
    const resolved = resolveShortcutBindings({})

    // Global ⌘1 conflicts with global viewChanges
    expect(findShortcutConflicts('refresh', { mod: true, key: '1' }, resolved, true)).toEqual([
      'viewChanges',
    ])

    // Review J conflicts with historyNextCommit (history-review overlaps review)
    expect(findShortcutConflicts('reviewNextFile', { key: 'J' }, resolved, true)).toEqual([
      'historyNextCommit',
    ])

    // Settings-only F5/⌘B does not conflict with review-only ⌘B, and diffFind ⌘F does not conflict with settingsSearch ⌘F
    expect(findShortcutConflicts('settingsSearch', { mod: true, key: 'B' }, resolved, true)).toEqual(
      [],
    )
    expect(findShortcutConflicts('diffFind', { mod: true, key: 'F' }, resolved, true)).toEqual([])
    // But settingsSearch ⌘R conflicts with global refresh
    expect(findShortcutConflicts('settingsSearch', { mod: true, key: 'R' }, resolved, true)).toEqual(
      ['refresh'],
    )
  })

  it('formats platform tokens, Tauri accelerators, and localized hints', () => {
    expect(formatShortcutTokens({ mod: true, key: ',' }, true)).toEqual(['⌘', ','])
    expect(formatShortcut({ mod: true, key: ',' }, true)).toBe('⌘,')
    expect(formatShortcut({ mod: true, key: ',' }, false)).toBe('Ctrl+,')
    expect(formatShortcut({ ctrl: true, shift: true, key: 'Tab' }, true)).toBe('⌃⇧⇥')
    expect(formatShortcut({ alt: true, key: 'ArrowUp' }, true)).toBe('⌥↑')
    expect(formatShortcut({ alt: true, key: 'ArrowUp' }, false)).toBe('Alt+↑')

    expect(formatTauriAccelerator({ mod: true, key: ',' })).toBe('CmdOrCtrl+Comma')
    expect(formatTauriAccelerator({ mod: true, shift: true, key: ']' })).toBe(
      'CmdOrCtrl+Shift+BracketRight',
    )
    expect(formatTauriAccelerator(null)).toBeNull()

    expect(appendShortcutHint('设置', '⌘,', 'zh-CN')).toBe('设置（⌘,）')
    expect(appendShortcutHint('Settings', '⌘,', 'en')).toBe('Settings (⌘,)')
    expect(appendShortcutHint('Settings', '', 'en')).toBe('Settings')
  })

  it('round-trips overrides and ignores invalid or redundant entries', () => {
    const raw = serializeShortcutOverrides({
      openSettings: { mod: true, shift: true, key: ',' },
      openOverview: null,
      refresh: DEFAULT_SHORTCUT_BINDINGS.refresh,
    })
    const parsed = parseShortcutOverrides(raw)
    expect(parsed).toEqual({
      openSettings: { mod: true, shift: true, key: ',' },
      openOverview: null,
    })

    const noisy = JSON.stringify({
      unknownId: { mod: true, key: 'A' },
      openSettings: { mod: true, key: 'Q' },
      refresh: { key: 'R' }, // invalid because requireModifier is true
      historyNextCommit: { key: 'n' },
    })
    expect(parseShortcutOverrides(noisy)).toEqual({
      historyNextCommit: { key: 'N' },
    })
    expect(SHORTCUT_DEFINITIONS).toHaveLength(27)
    expect(DEFAULT_SHORTCUT_BINDINGS.viewInsights).toEqual({
      mod: true,
      key: '4',
    })
    expect(DEFAULT_SHORTCUT_BINDINGS.openCommandPalette).toEqual({
      mod: true,
      key: 'K',
    })
    expect(DEFAULT_SHORTCUT_BINDINGS.stashChanges).toEqual({
      mod: true,
      shift: true,
      key: 'S',
    })
  })
})
