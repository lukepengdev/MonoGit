import { useCallback, useEffect, useState } from 'react'
import {
  detectExternalTools,
  isTauriRuntime,
  kvGet,
  kvSet,
  openInExternalEditor,
  openInTerminal,
  type DetectedExternalTools,
  type ExternalToolInfo,
} from '@/lib/tauri'

export const EXTERNAL_EDITOR_KV_KEY = 'monogit.externalEditor'
export const EXTERNAL_TERMINAL_KV_KEY = 'monogit.externalTerminal'

export interface ExternalEditorPreference {
  /** 'auto' | 'cursor' | 'vscode' | 'zed' | 'antigravity' | 'winc' | 'xcode' | 'sublime' | 'system' | 'custom' */
  toolId: string
  customCommand: string
}

export interface ExternalTerminalPreference {
  /** 'auto' | 'iterm2' | 'terminal' | 'warp' | 'ghostty' */
  toolId: string
}

export interface ResolvedExternalEditor {
  toolId: string
  name: string
  commandPreview: string
  customCommand: string | null
  available: boolean
}

export interface ResolvedExternalTerminal {
  toolId: string
  name: string
  commandPreview: string
  available: boolean
}

export const DEFAULT_EDITOR_PREFERENCE: ExternalEditorPreference = {
  toolId: 'auto',
  customCommand: '',
}

export const DEFAULT_TERMINAL_PREFERENCE: ExternalTerminalPreference = {
  toolId: 'auto',
}

/** 解析 `app_kv` 中保存的首选编辑器偏好（兼容纯字符串与 JSON 结构）。 */
export function parseEditorPreference(raw: string | null | undefined): ExternalEditorPreference {
  if (!raw) return { ...DEFAULT_EDITOR_PREFERENCE }
  const trimmed = raw.trim()
  if (!trimmed) return { ...DEFAULT_EDITOR_PREFERENCE }
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Partial<ExternalEditorPreference>
      const toolId =
        typeof parsed.toolId === 'string' && parsed.toolId.trim()
          ? parsed.toolId.trim()
          : 'auto'
      const customCommand =
        typeof parsed.customCommand === 'string' ? parsed.customCommand : ''
      return { toolId, customCommand }
    } catch {
      return { ...DEFAULT_EDITOR_PREFERENCE }
    }
  }
  return { toolId: trimmed, customCommand: '' }
}

export function serializeEditorPreference(pref: ExternalEditorPreference): string {
  return JSON.stringify({
    toolId: pref.toolId.trim() || 'auto',
    customCommand: pref.customCommand.trim(),
  })
}

/** 解析 `app_kv` 中保存的首选终端偏好（兼容纯字符串与 JSON 结构）。 */
export function parseTerminalPreference(
  raw: string | null | undefined,
): ExternalTerminalPreference {
  if (!raw) return { ...DEFAULT_TERMINAL_PREFERENCE }
  const trimmed = raw.trim()
  if (!trimmed) return { ...DEFAULT_TERMINAL_PREFERENCE }
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Partial<ExternalTerminalPreference>
      const toolId =
        typeof parsed.toolId === 'string' && parsed.toolId.trim()
          ? parsed.toolId.trim()
          : 'auto'
      return { toolId }
    } catch {
      return { ...DEFAULT_TERMINAL_PREFERENCE }
    }
  }
  return { toolId: trimmed }
}

export function serializeTerminalPreference(pref: ExternalTerminalPreference): string {
  return JSON.stringify({
    toolId: pref.toolId.trim() || 'auto',
  })
}

/** 根据探测结果与用户偏好解析当前生效的外部编辑器。 */
export function resolvePreferredEditor(
  editors: readonly ExternalToolInfo[],
  pref: ExternalEditorPreference,
  customLabel = 'Custom',
  systemLabel = 'System Default',
): ResolvedExternalEditor {
  if (pref.toolId === 'custom') {
    const cmd = pref.customCommand.trim()
    return {
      toolId: 'custom',
      name: customLabel,
      commandPreview: cmd || 'editor --goto {file}:{line}',
      customCommand: cmd || null,
      available: cmd.length > 0,
    }
  }

  if (pref.toolId !== 'auto') {
    const matched = editors.find((tool) => tool.id === pref.toolId)
    if (matched) {
      return {
        toolId: matched.id,
        name: matched.id === 'system' ? systemLabel : matched.name,
        commandPreview: matched.commandPreview,
        customCommand: null,
        available: matched.available,
      }
    }
  }

  const firstDetected =
    editors.find((tool) => tool.available && tool.id !== 'system') ??
    editors.find((tool) => tool.available) ??
    editors[0]

  if (firstDetected) {
    return {
      toolId: firstDetected.id,
      name: firstDetected.id === 'system' ? systemLabel : firstDetected.name,
      commandPreview: firstDetected.commandPreview,
      customCommand: null,
      available: firstDetected.available,
    }
  }

  return {
    toolId: 'system',
    name: systemLabel,
    commandPreview: 'open {file}',
    customCommand: null,
    available: true,
  }
}

/** 根据探测结果与用户偏好解析当前生效的外部终端。 */
export function resolvePreferredTerminal(
  terminals: readonly ExternalToolInfo[],
  pref: ExternalTerminalPreference,
): ResolvedExternalTerminal {
  if (pref.toolId !== 'auto') {
    const matched = terminals.find((tool) => tool.id === pref.toolId)
    if (matched) {
      return {
        toolId: matched.id,
        name: matched.name,
        commandPreview: matched.commandPreview,
        available: matched.available,
      }
    }
  }

  const firstDetected = terminals.find((tool) => tool.available) ?? terminals[0]
  if (firstDetected) {
    return {
      toolId: firstDetected.id,
      name: firstDetected.name,
      commandPreview: firstDetected.commandPreview,
      available: firstDetected.available,
    }
  }

  return {
    toolId: 'terminal',
    name: 'Terminal.app',
    commandPreview: 'open -a Terminal {dir}',
    available: true,
  }
}

/** 生成用于设置页展示的命令行预览字符串。 */
export function formatCommandTemplatePreview(
  template: string,
  sampleFile = 'src/App.tsx',
  sampleLine = 42,
): string {
  const trimmed = template.trim()
  if (!trimmed) return ''
  return trimmed
    .replace(/\{file\}/g, sampleFile)
    .replace(/\{line\}/g, String(sampleLine))
}

/** 读取已保存的编辑器与终端偏好。 */
export async function loadExternalToolPreferences(): Promise<{
  editor: ExternalEditorPreference
  terminal: ExternalTerminalPreference
}> {
  const [editorEntry, terminalEntry] = await Promise.all([
    kvGet(EXTERNAL_EDITOR_KV_KEY).catch(() => null),
    kvGet(EXTERNAL_TERMINAL_KV_KEY).catch(() => null),
  ])
  return {
    editor: parseEditorPreference(editorEntry?.value),
    terminal: parseTerminalPreference(terminalEntry?.value),
  }
}

export async function saveExternalEditorPreference(
  pref: ExternalEditorPreference,
): Promise<void> {
  const normalized: ExternalEditorPreference = {
    toolId: pref.toolId.trim() || 'auto',
    customCommand: pref.customCommand.trim(),
  }
  cachedEditorPref = normalized
  notifyExternalToolsChanged()
  await kvSet(EXTERNAL_EDITOR_KV_KEY, serializeEditorPreference(normalized), false)
}

export async function saveExternalTerminalPreference(
  pref: ExternalTerminalPreference,
): Promise<void> {
  const normalized: ExternalTerminalPreference = {
    toolId: pref.toolId.trim() || 'auto',
  }
  cachedTerminalPref = normalized
  notifyExternalToolsChanged()
  await kvSet(EXTERNAL_TERMINAL_KV_KEY, serializeTerminalPreference(normalized), false)
}

// 模块级轻量共享缓存与订阅器，避免多视图重复探测本机应用
let cachedDetected: DetectedExternalTools | null = null
let cachedEditorPref: ExternalEditorPreference = { ...DEFAULT_EDITOR_PREFERENCE }
let cachedTerminalPref: ExternalTerminalPreference = { ...DEFAULT_TERMINAL_PREFERENCE }
let initialLoadPromise: Promise<void> | null = null
const listeners = new Set<() => void>()

function notifyExternalToolsChanged(): void {
  for (const listener of listeners) {
    listener()
  }
}

export async function refreshExternalToolsStore(forceDetect = false): Promise<void> {
  const [detected, prefs] = await Promise.all([
    forceDetect || !cachedDetected
      ? detectExternalTools().catch(
          (): DetectedExternalTools => ({ editors: [], terminals: [] }),
        )
      : Promise.resolve(cachedDetected),
    loadExternalToolPreferences(),
  ])
  cachedDetected = detected
  cachedEditorPref = prefs.editor
  cachedTerminalPref = prefs.terminal
  notifyExternalToolsChanged()
}

function ensureExternalToolsInitialized(): Promise<void> {
  if (!initialLoadPromise) {
    initialLoadPromise = refreshExternalToolsStore(false).catch(() => {
      initialLoadPromise = null
    })
  }
  return initialLoadPromise
}

export interface UseExternalToolsResult {
  detected: DetectedExternalTools
  editorPref: ExternalEditorPreference
  terminalPref: ExternalTerminalPreference
  loading: boolean
  refreshTools: () => Promise<void>
  setEditorPref: (pref: ExternalEditorPreference) => Promise<void>
  setTerminalPref: (pref: ExternalTerminalPreference) => Promise<void>
}

const BROWSER_FALLBACK_TOOLS: DetectedExternalTools = {
  editors: [
    {
      id: 'cursor',
      name: 'Cursor',
      kind: 'editor',
      available: true,
      commandPreview: 'cursor --goto {file}:{line}',
      executablePath: null,
    },
    {
      id: 'vscode',
      name: 'VS Code',
      kind: 'editor',
      available: true,
      commandPreview: 'code --goto {file}:{line}',
      executablePath: null,
    },
    {
      id: 'system',
      name: 'System Default',
      kind: 'editor',
      available: true,
      commandPreview: 'open {file}',
      executablePath: null,
    },
  ],
  terminals: [
    {
      id: 'iterm2',
      name: 'iTerm2',
      kind: 'terminal',
      available: true,
      commandPreview: 'open -a iTerm {dir}',
      executablePath: null,
    },
    {
      id: 'terminal',
      name: 'Terminal.app',
      kind: 'terminal',
      available: true,
      commandPreview: 'open -a Terminal {dir}',
      executablePath: null,
    },
  ],
}

export function useExternalTools(): UseExternalToolsResult {
  const [, setVersion] = useState(0)
  const [loading, setLoading] = useState(() => isTauriRuntime() && cachedDetected === null)

  useEffect(() => {
    const onChange = () => setVersion((v) => v + 1)
    listeners.add(onChange)

    let active = true
    if (isTauriRuntime() && cachedDetected === null) {
      setLoading(true)
      void ensureExternalToolsInitialized().finally(() => {
        if (active) setLoading(false)
      })
    }

    return () => {
      active = false
      listeners.delete(onChange)
    }
  }, [])

  const refreshTools = useCallback(async () => {
    setLoading(true)
    try {
      await refreshExternalToolsStore(true)
    } finally {
      setLoading(false)
    }
  }, [])

  return {
    detected:
      cachedDetected ??
      (isTauriRuntime() ? { editors: [], terminals: [] } : BROWSER_FALLBACK_TOOLS),
    editorPref: cachedEditorPref,
    terminalPref: cachedTerminalPref,
    loading,
    refreshTools,
    setEditorPref: saveExternalEditorPreference,
    setTerminalPref: saveExternalTerminalPreference,
  }
}

/** 按当前偏好（或指定 toolId）在外部编辑器中打开文件或仓库目录。 */
export async function launchExternalEditor(options: {
  filePath: string
  line?: number | null
  toolId?: string | null
}): Promise<void> {
  if (!cachedDetected) {
    await ensureExternalToolsInitialized()
  }
  const explicitToolId = options.toolId?.trim() || null
  const toolId = explicitToolId ?? cachedEditorPref.toolId
  const customCommand =
    !explicitToolId && toolId === 'custom' ? cachedEditorPref.customCommand : null

  await openInExternalEditor({
    filePath: options.filePath,
    line: options.line ?? null,
    toolId,
    customCommand,
  })
}

/** 按当前偏好（或指定 toolId）在外部终端中打开目录。 */
export async function launchExternalTerminal(options: {
  dirPath: string
  toolId?: string | null
}): Promise<void> {
  if (!cachedDetected) {
    await ensureExternalToolsInitialized()
  }
  const toolId = options.toolId?.trim() || cachedTerminalPref.toolId
  await openInTerminal({
    dirPath: options.dirPath,
    toolId,
  })
}

/** 仅用于单元测试重置模块缓存。 */
export function __resetExternalToolsCacheForTest(): void {
  cachedDetected = null
  cachedEditorPref = { ...DEFAULT_EDITOR_PREFERENCE }
  cachedTerminalPref = { ...DEFAULT_TERMINAL_PREFERENCE }
  initialLoadPromise = null
}
