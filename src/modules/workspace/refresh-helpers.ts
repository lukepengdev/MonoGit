import type { RepoChangeScope, RepoChangedEvent } from '@/lib/tauri'

export const AUTO_FETCH_INTERVAL_KV_KEY = 'monogit.git.autoFetchIntervalMinutes'
export const AUTO_FETCH_INTERVAL_STORAGE_KEY = 'monogit.git.autoFetchIntervalMinutes'
export const AUTO_FETCH_INTERVAL_OPTIONS = [0, 1, 3, 5, 10] as const
export const DEFAULT_AUTO_FETCH_INTERVAL_MINS = 3

export type AutoFetchIntervalMinutes = (typeof AUTO_FETCH_INTERVAL_OPTIONS)[number]

/** 解析后台自动获取间隔（分钟）：仅接受 `0 / 1 / 3 / 5 / 10`，其余回退默认值 `3`。 */
export function parseAutoFetchIntervalMinutes(
  raw: string | null | undefined,
): AutoFetchIntervalMinutes {
  switch (raw?.trim()) {
    case '0':
      return 0
    case '1':
      return 1
    case '3':
      return 3
    case '5':
      return 5
    case '10':
      return 10
    default:
      return DEFAULT_AUTO_FETCH_INTERVAL_MINS
  }
}

export function readInitialAutoFetchIntervalMinutes(): AutoFetchIntervalMinutes {
  if (typeof window === 'undefined') return DEFAULT_AUTO_FETCH_INTERVAL_MINS
  try {
    return parseAutoFetchIntervalMinutes(
      localStorage.getItem(AUTO_FETCH_INTERVAL_STORAGE_KEY),
    )
  } catch {
    return DEFAULT_AUTO_FETCH_INTERVAL_MINS
  }
}

export function writeLocalAutoFetchIntervalMinutes(minutes: AutoFetchIntervalMinutes): void {
  try {
    localStorage.setItem(AUTO_FETCH_INTERVAL_STORAGE_KEY, String(minutes))
  } catch {
    // 本地热备不可用时仍可通过 SQLite 持久化。
  }
}

export interface RepoRefreshPlan {
  status: boolean
  branches: boolean
  tags: boolean
  remotes: boolean
  stashes: boolean
  worktrees: boolean
  worktreesIfVisible: boolean
  gitConfig: boolean
  history: boolean
  reflog: boolean
  compare: boolean
  fileHistory: boolean
  fileBlame: boolean
  conflict: boolean
}

/**
 * 根据 Rust 监听推送的 `scopes` 决定需要刷新的子域。
 * 当事件缺少 `scopes`（兼容旧格式/测试桩）或为 `rescan` 时执行全量刷新。
 */
export function resolveRepoRefreshPlan(event: RepoChangedEvent): RepoRefreshPlan {
  const scopes = event.scopes
  if (!scopes || scopes.length === 0 || event.kind === 'rescan') {
    return {
      status: true,
      branches: true,
      tags: true,
      remotes: true,
      stashes: true,
      worktrees: true,
      worktreesIfVisible: true,
      gitConfig: true,
      history: true,
      reflog: true,
      compare: true,
      fileHistory: true,
      fileBlame: true,
      conflict: true,
    }
  }

  const has = (scope: RepoChangeScope) => scopes.includes(scope)
  const hasWorktree = has('worktree')
  const hasIndex = has('index')
  const hasRefs = has('refs')
  const hasConfig = has('config')

  return {
    status: hasWorktree || hasIndex || hasRefs,
    branches: hasRefs || hasConfig,
    tags: hasRefs,
    remotes: hasRefs || hasConfig,
    stashes: hasRefs,
    worktrees: hasRefs,
    worktreesIfVisible: hasWorktree || hasIndex,
    gitConfig: hasConfig,
    history: hasRefs,
    reflog: hasRefs,
    compare: hasRefs,
    fileHistory: hasRefs,
    fileBlame: hasRefs || hasWorktree,
    conflict: hasWorktree || hasIndex || hasRefs,
  }
}
