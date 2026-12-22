export const DESKTOP_CLOSE_TO_TRAY_KEY = 'monogit.desktop.closeToTray'
export const DESKTOP_HIDE_DOCK_WHEN_CLOSED_KEY = 'monogit.desktop.hideDockWhenClosed'

export function parseBooleanPreference(
  raw: string | null | undefined,
  fallback: boolean,
): boolean {
  if (typeof raw !== 'string') return fallback
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'true' || normalized === '1') return true
  if (normalized === 'false' || normalized === '0') return false
  return fallback
}

function readLocalRaw(key: string): string | null {
  if (typeof window === 'undefined') return null
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

export function writeLocalBoolPreference(key: string, enabled: boolean): void {
  if (typeof window === 'undefined') return
  try {
    localStorage.setItem(key, enabled ? 'true' : 'false')
  } catch {
    // ignore storage access errors
  }
}

export function getCloseToTrayPreference(): boolean {
  return parseBooleanPreference(readLocalRaw(DESKTOP_CLOSE_TO_TRAY_KEY), true)
}

export function getHideDockWhenClosedPreference(): boolean {
  return parseBooleanPreference(readLocalRaw(DESKTOP_HIDE_DOCK_WHEN_CLOSED_KEY), false)
}

export function isMacDesktopPlatform(): boolean {
  if (typeof navigator === 'undefined') return false
  const platform = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`
  return /mac/i.test(platform)
}

export interface ContextMenuSelectionSnapshot {
  isCollapsed?: boolean
  text: string
  containsTarget?: boolean
}

export interface ContextMenuGuardParams {
  target: unknown
  selection?: ContextMenuSelectionSnapshot | null
  altKey?: boolean
  isDev?: boolean
}

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'submit',
  'reset',
  'checkbox',
  'radio',
  'range',
  'color',
  'file',
  'hidden',
  'image',
])

interface ElementLike {
  nodeType?: number
  tagName?: string
  type?: string
  disabled?: boolean
  isContentEditable?: boolean
  parentElement?: ElementLike | null
  closest?: (selector: string) => ElementLike | null
}

function resolveElementLike(target: unknown): ElementLike | null {
  if (!target || typeof target !== 'object') return null
  const candidate = target as ElementLike
  if (candidate.nodeType === 3) {
    return candidate.parentElement ?? null
  }
  if (typeof candidate.tagName === 'string' || typeof candidate.isContentEditable === 'boolean') {
    return candidate
  }
  return null
}

function isEditableElementLike(el: ElementLike | null): boolean {
  if (!el) return false
  const tag = el.tagName?.toUpperCase()
  if (tag === 'TEXTAREA') {
    return !el.disabled
  }
  if (tag === 'INPUT') {
    if (el.disabled) return false
    const inputType = (el.type ?? 'text').toLowerCase()
    return !NON_TEXT_INPUT_TYPES.has(inputType)
  }
  if (el.isContentEditable) {
    return true
  }
  if (typeof el.closest === 'function') {
    return el.closest('[contenteditable=""], [contenteditable="true"]') !== null
  }
  return false
}

/**
 * 判断右键事件是否允许透传至原生 WebView 右键菜单：
 * - 普通桌面交互区、卡片与按钮一律拦截（消除「重新加载 / 检查元素」等网页默认菜单）；
 * - 保留文本输入框/可编辑区与划词选中文本上的系统复制/粘贴菜单；
 * - 仅开发环境保留 Option/Alt + 右键调试入口。
 */
export function shouldAllowNativeContextMenu({
  target,
  selection,
  altKey = false,
  isDev = false,
}: ContextMenuGuardParams): boolean {
  if (isDev && altKey) {
    return true
  }

  const element = resolveElementLike(target)
  if (isEditableElementLike(element)) {
    return true
  }

  if (
    selection &&
    !selection.isCollapsed &&
    selection.text.trim().length > 0 &&
    selection.containsTarget !== false
  ) {
    return true
  }

  return false
}

function readIsDevRuntime(): boolean {
  const meta = import.meta as ImportMeta & { env?: { DEV?: boolean } }
  return meta.env?.DEV === true
}

/** 在窗口级拦截不必要的浏览器默认右键菜单，返回清理函数。 */
export function installNativeContextMenuGuard(isDev = readIsDevRuntime()): () => void {
  if (typeof window === 'undefined') {
    return () => {}
  }

  const handleContextMenu = (event: MouseEvent) => {
    const sel = window.getSelection?.() ?? null
    let selection: ContextMenuSelectionSnapshot | null = null
    if (sel) {
      const text = sel.toString()
      let containsTarget = false
      if (
        typeof Node !== 'undefined' &&
        event.target instanceof Node &&
        typeof sel.containsNode === 'function'
      ) {
        containsTarget = sel.containsNode(event.target, true)
      }
      selection = {
        isCollapsed: sel.isCollapsed,
        text,
        containsTarget,
      }
    }

    if (
      !shouldAllowNativeContextMenu({
        target: event.target,
        selection,
        altKey: event.altKey,
        isDev,
      })
    ) {
      event.preventDefault()
    }
  }

  window.addEventListener('contextmenu', handleContextMenu)
  return () => {
    window.removeEventListener('contextmenu', handleContextMenu)
  }
}

/** 将右键菜单坐标钳制在视口安全边距内，避免边缘溢出或裁切。 */
export function clampContextMenuPosition(
  x: number,
  y: number,
  menuWidth: number,
  menuHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  margin = 8,
): { left: number; top: number } {
  const maxLeft = Math.max(margin, viewportWidth - menuWidth - margin)
  const maxTop = Math.max(margin, viewportHeight - menuHeight - margin)
  return {
    left: Math.min(Math.max(margin, x), maxLeft),
    top: Math.min(Math.max(margin, y), maxTop),
  }
}
