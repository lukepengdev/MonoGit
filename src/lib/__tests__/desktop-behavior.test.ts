import { describe, expect, it } from 'vitest'
import { shouldAllowNativeContextMenu } from '../desktop-behavior'

describe('shouldAllowNativeContextMenu', () => {
  it('blocks default WebView context menu on non-editable UI elements', () => {
    expect(
      shouldAllowNativeContextMenu({
        target: { tagName: 'DIV' },
      }),
    ).toBe(false)

    expect(
      shouldAllowNativeContextMenu({
        target: { tagName: 'BUTTON' },
      }),
    ).toBe(false)

    expect(
      shouldAllowNativeContextMenu({
        target: null,
      }),
    ).toBe(false)
  })

  it('allows native editing menu inside enabled text inputs, textareas, and contenteditable', () => {
    expect(
      shouldAllowNativeContextMenu({
        target: { tagName: 'TEXTAREA', disabled: false },
      }),
    ).toBe(true)

    expect(
      shouldAllowNativeContextMenu({
        target: { tagName: 'TEXTAREA', disabled: true },
      }),
    ).toBe(false)

    expect(
      shouldAllowNativeContextMenu({
        target: { tagName: 'INPUT', type: 'text', disabled: false },
      }),
    ).toBe(true)

    expect(
      shouldAllowNativeContextMenu({
        target: { tagName: 'INPUT', type: 'search', disabled: false },
      }),
    ).toBe(true)

    expect(
      shouldAllowNativeContextMenu({
        target: { tagName: 'INPUT', type: 'checkbox', disabled: false },
      }),
    ).toBe(false)

    expect(
      shouldAllowNativeContextMenu({
        target: {
          tagName: 'SPAN',
          isContentEditable: false,
          closest: (selector: string) =>
            selector.includes('contenteditable') ? { tagName: 'DIV' } : null,
        },
      }),
    ).toBe(true)

    expect(
      shouldAllowNativeContextMenu({
        target: {
          nodeType: 3,
          parentElement: { tagName: 'TEXTAREA', disabled: false },
        },
      }),
    ).toBe(true)
  })

  it('allows native copy menu only when right-clicking non-empty selected text', () => {
    expect(
      shouldAllowNativeContextMenu({
        target: { tagName: 'SPAN' },
        selection: { isCollapsed: false, text: 'const x = 1', containsTarget: true },
      }),
    ).toBe(true)

    expect(
      shouldAllowNativeContextMenu({
        target: { tagName: 'BUTTON' },
        selection: { isCollapsed: false, text: 'const x = 1', containsTarget: false },
      }),
    ).toBe(false)

    expect(
      shouldAllowNativeContextMenu({
        target: { tagName: 'SPAN' },
        selection: { isCollapsed: false, text: '   ', containsTarget: true },
      }),
    ).toBe(false)

    expect(
      shouldAllowNativeContextMenu({
        target: { tagName: 'SPAN' },
        selection: { isCollapsed: true, text: 'const x = 1', containsTarget: true },
      }),
    ).toBe(false)
  })

  it('allows Option/Alt + right-click only in dev mode', () => {
    expect(
      shouldAllowNativeContextMenu({
        target: { tagName: 'DIV' },
        altKey: true,
        isDev: true,
      }),
    ).toBe(true)

    expect(
      shouldAllowNativeContextMenu({
        target: { tagName: 'DIV' },
        altKey: true,
        isDev: false,
      }),
    ).toBe(false)
  })
})
