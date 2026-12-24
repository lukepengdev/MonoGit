import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExternalToolInfo } from '@/lib/tauri'
import {
  EXTERNAL_EDITOR_KV_KEY,
  EXTERNAL_TERMINAL_KV_KEY,
  __resetExternalToolsCacheForTest,
  formatCommandTemplatePreview,
  loadExternalToolPreferences,
  parseEditorPreference,
  parseTerminalPreference,
  resolvePreferredEditor,
  resolvePreferredTerminal,
  saveExternalEditorPreference,
  saveExternalTerminalPreference,
  serializeEditorPreference,
  serializeTerminalPreference,
} from '../external-tools'

const kvStore = new Map<string, { value: string; isRaw: boolean }>()

vi.mock('@/lib/tauri', async () => {
  const actual = await vi.importActual<typeof import('@/lib/tauri')>('@/lib/tauri')
  return {
    ...actual,
    kvGet: vi.fn(async (key: string) => kvStore.get(key) ?? null),
    kvSet: vi.fn(async (key: string, value: string, isRaw: boolean) => {
      kvStore.set(key, { value, isRaw })
    }),
  }
})

const SAMPLE_EDITORS: ExternalToolInfo[] = [
  {
    id: 'cursor',
    name: 'Cursor',
    kind: 'editor',
    available: false,
    commandPreview: 'cursor --goto {file}:{line}',
    executablePath: null,
  },
  {
    id: 'vscode',
    name: 'VS Code',
    kind: 'editor',
    available: true,
    commandPreview: 'code --goto {file}:{line}',
    executablePath: '/usr/local/bin/code',
  },
  {
    id: 'winc',
    name: 'Winc',
    kind: 'editor',
    available: true,
    commandPreview: 'winc {file}:{line}',
    executablePath: '/Applications/winc.app/Contents/MacOS/winc',
  },
  {
    id: 'system',
    name: 'System Default',
    kind: 'editor',
    available: true,
    commandPreview: 'open {file}',
    executablePath: null,
  },
]

const SAMPLE_TERMINALS: ExternalToolInfo[] = [
  {
    id: 'iterm2',
    name: 'iTerm2',
    kind: 'terminal',
    available: false,
    commandPreview: 'open -a iTerm {dir}',
    executablePath: null,
  },
  {
    id: 'terminal',
    name: 'Terminal.app',
    kind: 'terminal',
    available: true,
    commandPreview: 'open -a Terminal {dir}',
    executablePath: '/System/Applications/Utilities/Terminal.app',
  },
]

describe('external-tools', () => {
  beforeEach(() => {
    kvStore.clear()
    __resetExternalToolsCacheForTest()
  })

  it('parses and serializes editor & terminal preferences cleanly', () => {
    expect(parseEditorPreference(null)).toEqual({ toolId: 'auto', customCommand: '' })
    expect(parseEditorPreference('cursor')).toEqual({ toolId: 'cursor', customCommand: '' })
    expect(
      parseEditorPreference(
        serializeEditorPreference({ toolId: 'custom', customCommand: 'zed {file}:{line}' }),
      ),
    ).toEqual({ toolId: 'custom', customCommand: 'zed {file}:{line}' })
    expect(parseEditorPreference('{broken json')).toEqual({ toolId: 'auto', customCommand: '' })

    expect(parseTerminalPreference(null)).toEqual({ toolId: 'auto' })
    expect(parseTerminalPreference('warp')).toEqual({ toolId: 'warp' })
    expect(parseTerminalPreference(serializeTerminalPreference({ toolId: 'ghostty' }))).toEqual({
      toolId: 'ghostty',
    })
  })

  it('resolves preferred editor and terminal with auto detection and custom fallback', () => {
    expect(resolvePreferredEditor(SAMPLE_EDITORS, { toolId: 'auto', customCommand: '' })).toEqual({
      toolId: 'vscode',
      name: 'VS Code',
      commandPreview: 'code --goto {file}:{line}',
      customCommand: null,
      available: true,
    })

    expect(
      resolvePreferredEditor(SAMPLE_EDITORS, { toolId: 'winc', customCommand: '' }),
    ).toEqual({
      toolId: 'winc',
      name: 'Winc',
      commandPreview: 'winc {file}:{line}',
      customCommand: null,
      available: true,
    })

    expect(
      resolvePreferredEditor(
        SAMPLE_EDITORS.filter((tool) => tool.id === 'winc' || tool.id === 'system'),
        { toolId: 'auto', customCommand: '' },
      ),
    ).toEqual({
      toolId: 'winc',
      name: 'Winc',
      commandPreview: 'winc {file}:{line}',
      customCommand: null,
      available: true,
    })

    expect(
      resolvePreferredEditor(
        SAMPLE_EDITORS,
        { toolId: 'custom', customCommand: 'nvim +{line} {file}' },
        '自定义命令',
      ),
    ).toEqual({
      toolId: 'custom',
      name: '自定义命令',
      commandPreview: 'nvim +{line} {file}',
      customCommand: 'nvim +{line} {file}',
      available: true,
    })

    expect(resolvePreferredTerminal(SAMPLE_TERMINALS, { toolId: 'auto' })).toEqual({
      toolId: 'terminal',
      name: 'Terminal.app',
      commandPreview: 'open -a Terminal {dir}',
      available: true,
    })
  })

  it('persists and loads preferences through app_kv keys', async () => {
    await saveExternalEditorPreference({ toolId: 'vscode', customCommand: '' })
    await saveExternalTerminalPreference({ toolId: 'terminal' })

    expect(kvStore.has(EXTERNAL_EDITOR_KV_KEY)).toBe(true)
    expect(kvStore.has(EXTERNAL_TERMINAL_KV_KEY)).toBe(true)

    const loaded = await loadExternalToolPreferences()
    expect(loaded.editor).toEqual({ toolId: 'vscode', customCommand: '' })
    expect(loaded.terminal).toEqual({ toolId: 'terminal' })
  })

  it('formats command template previews', () => {
    expect(formatCommandTemplatePreview('cursor --goto {file}:{line}', 'src/main.ts', 88)).toBe(
      'cursor --goto src/main.ts:88',
    )
    expect(formatCommandTemplatePreview('   ')).toBe('')
  })
})
