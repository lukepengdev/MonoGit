export const SIDEBAR_COLLAPSED_STORAGE_KEY = 'monogit.sidebarCollapsed'
export const SIDEBAR_COLLAPSED_KV_KEY = 'workspace.sidebarCollapsed'

export type BranchListTab = 'local' | 'remote'

export interface BranchSectionState {
  mode: 'empty' | BranchListTab
  showSwitcher: boolean
}

export function parseSidebarCollapsed(raw: string | null | undefined): boolean {
  return raw === '1' || raw === 'true'
}

export function readInitialSidebarCollapsed(): boolean {
  try {
    if (typeof localStorage === 'undefined') return false
    return parseSidebarCollapsed(localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY))
  } catch {
    return false
  }
}

export function writeLocalSidebarCollapsed(collapsed: boolean): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, collapsed ? '1' : '0')
    }
  } catch {
    // 忽略无存储环境或配额错误
  }
}

/**
 * 解析单层分支区激活态：
 * - 本地与远程均为空时返回 'empty'，展示静态不可展开占位；
 * - 仅一侧存在分支时不展示分段滑块，自动激活对应列表；
 * - 两侧均存在时遵循用户当前选择的分段。
 */
export function resolveBranchSectionState(
  localCount: number,
  remoteCount: number,
  preferredTab: BranchListTab,
): BranchSectionState {
  if (localCount <= 0 && remoteCount <= 0) {
    return { mode: 'empty', showSwitcher: false }
  }
  if (localCount > 0 && remoteCount <= 0) {
    return { mode: 'local', showSwitcher: false }
  }
  if (localCount <= 0 && remoteCount > 0) {
    return { mode: 'remote', showSwitcher: false }
  }
  return { mode: preferredTab, showSwitcher: true }
}

/** 拆出远程分支的远端名前缀（如 `origin/`），用于单层列表中弱化前缀、突出分支名。 */
export function splitRemoteBranchDisplay(
  name: string,
  remoteName?: string | null,
): { prefix: string | null; shortName: string } {
  const explicitPrefix = remoteName ? `${remoteName}/` : null
  if (explicitPrefix && name.startsWith(explicitPrefix)) {
    return {
      prefix: explicitPrefix,
      shortName: name.slice(explicitPrefix.length) || name,
    }
  }
  const slashIdx = name.indexOf('/')
  if (slashIdx > 0 && slashIdx < name.length - 1) {
    return {
      prefix: name.slice(0, slashIdx + 1),
      shortName: name.slice(slashIdx + 1),
    }
  }
  return { prefix: null, shortName: name }
}
