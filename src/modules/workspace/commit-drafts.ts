import { kvSet } from '@/lib/tauri'
import type { ChangesViewMode } from './changes-tree-helpers'

export const COMMIT_DRAFTS_KV_KEY = 'workspace.commitDrafts'
export const COMMIT_DRAFTS_STORAGE_KEY = 'monogit.commitDrafts'
export const CHANGES_VIEW_MODE_KV_KEY = 'workspace.changesViewMode'
export const CHANGES_VIEW_MODE_STORAGE_KEY = 'monogit.changesViewMode'
export const MAX_COMMIT_DRAFTS = 50

export interface CommitDraftEntry {
  text: string
  updatedAt: number
}

export type CommitDraftMap = Record<string, CommitDraftEntry>

function normalizeDraftPath(repoPath: string): string {
  return repoPath.trim()
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 裁剪超过上限的最旧草稿条目，并丢弃空白草稿 */
export function pruneCommitDraftMap(map: CommitDraftMap): CommitDraftMap {
  const entries = Object.entries(map).filter(
    ([path, entry]) =>
      path.trim().length > 0 &&
      entry &&
      typeof entry.text === 'string' &&
      entry.text.trim().length > 0 &&
      Number.isFinite(entry.updatedAt),
  )

  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt)
  const limited = entries.slice(0, MAX_COMMIT_DRAFTS)
  const result: CommitDraftMap = {}
  for (const [path, entry] of limited) {
    result[path] = {
      text: entry.text,
      updatedAt: entry.updatedAt,
    }
  }
  return result
}

export function parseCommitDraftMap(raw: string | null | undefined): CommitDraftMap {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!isPlainRecord(parsed)) return {}
    const out: CommitDraftMap = {}
    for (const [rawPath, val] of Object.entries(parsed)) {
      const path = normalizeDraftPath(rawPath)
      if (!path) continue
      if (typeof val === 'string') {
        if (val.trim().length > 0) {
          out[path] = { text: val, updatedAt: 1 }
        }
        continue
      }
      if (!isPlainRecord(val)) continue
      const text = typeof val.text === 'string' ? val.text : ''
      const updatedAt =
        typeof val.updatedAt === 'number' && Number.isFinite(val.updatedAt)
          ? val.updatedAt
          : 1
      if (text.trim().length > 0) {
        out[path] = { text, updatedAt }
      }
    }
    return pruneCommitDraftMap(out)
  } catch {
    return {}
  }
}

export function serializeCommitDraftMap(map: CommitDraftMap): string {
  return JSON.stringify(pruneCommitDraftMap(map))
}

/** 合并本地热备与 SQLite 草稿映射：同一路径取 updatedAt 较新者 */
export function mergeCommitDraftMaps(
  localMap: CommitDraftMap,
  kvMap: CommitDraftMap,
): CommitDraftMap {
  const merged: CommitDraftMap = { ...kvMap }
  for (const [path, localEntry] of Object.entries(localMap)) {
    const kvEntry = merged[path]
    if (!kvEntry || localEntry.updatedAt >= kvEntry.updatedAt) {
      merged[path] = localEntry
    }
  }
  return pruneCommitDraftMap(merged)
}

export function readLocalCommitDrafts(): CommitDraftMap {
  try {
    if (typeof localStorage === 'undefined') return {}
    return parseCommitDraftMap(localStorage.getItem(COMMIT_DRAFTS_STORAGE_KEY))
  } catch {
    return {}
  }
}

export function writeLocalCommitDrafts(map: CommitDraftMap): CommitDraftMap {
  const pruned = pruneCommitDraftMap(map)
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(COMMIT_DRAFTS_STORAGE_KEY, JSON.stringify(pruned))
    }
  } catch {
    // 忽略无存储环境或配额错误
  }
  return pruned
}

export function getCommitDraftText(
  map: CommitDraftMap,
  repoPath: string | null | undefined,
): string {
  if (!repoPath) return ''
  return map[normalizeDraftPath(repoPath)]?.text ?? ''
}

export function upsertCommitDraft(
  map: CommitDraftMap,
  repoPath: string,
  text: string,
  now = Date.now(),
): CommitDraftMap {
  const path = normalizeDraftPath(repoPath)
  if (!path) return map
  if (text.trim().length === 0) {
    return removeCommitDraft(map, path)
  }
  return pruneCommitDraftMap({
    ...map,
    [path]: { text, updatedAt: now },
  })
}

export function removeCommitDraft(
  map: CommitDraftMap,
  repoPath: string,
): CommitDraftMap {
  const path = normalizeDraftPath(repoPath)
  if (!path || !Object.prototype.hasOwnProperty.call(map, path)) {
    return map
  }
  const next = { ...map }
  delete next[path]
  return next
}

export async function flushCommitDraftsToKv(map: CommitDraftMap): Promise<void> {
  const serialized = serializeCommitDraftMap(map)
  await kvSet(COMMIT_DRAFTS_KV_KEY, serialized, true)
}

export function parseChangesViewMode(raw: string | null | undefined): ChangesViewMode {
  return raw === 'tree' ? 'tree' : 'flat'
}

export function readInitialChangesViewMode(): ChangesViewMode {
  try {
    if (typeof localStorage === 'undefined') return 'flat'
    return parseChangesViewMode(localStorage.getItem(CHANGES_VIEW_MODE_STORAGE_KEY))
  } catch {
    return 'flat'
  }
}

export function writeLocalChangesViewMode(mode: ChangesViewMode): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(CHANGES_VIEW_MODE_STORAGE_KEY, mode)
    }
  } catch {
    // ignore storage errors
  }
}
