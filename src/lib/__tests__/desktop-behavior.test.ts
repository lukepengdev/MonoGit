import { describe, expect, it } from 'vitest'
import {
  clampContextMenuPosition,
  shouldAllowNativeContextMenu,
} from '../desktop-behavior'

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

describe('clampContextMenuPosition', () => {
  it('preserves coordinates when menu fits inside viewport margins', () => {
    expect(clampContextMenuPosition(120, 200, 188, 44, 1280, 800)).toEqual({
      left: 120,
      top: 200,
    })
  })

  it('clamps coordinates near right/bottom edges and tiny viewports', () => {
    expect(clampContextMenuPosition(1240, 780, 188, 44, 1280, 800)).toEqual({
      left: 1084,
      top: 748,
    })

    expect(clampContextMenuPosition(2, 3, 188, 44, 160, 120)).toEqual({
      left: 8,
      top: 8,
    })
  })
})
