import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { repoStatusSummary, type RepoStatus, type RepoStatusSummary } from '@/lib/tauri'
import {
  areRepoSummariesEqual,
  mergeLiveStatus,
  readInitialRepoSummaries,
  writeLocalRepoSummaries,
} from './overview-helpers'

const FOCUS_REFRESH_DEBOUNCE_MS = 400
const MIN_FOCUS_REFRESH_INTERVAL_MS = 3000
const MIN_REENTRY_REFRESH_INTERVAL_MS = 1500

export interface UseRepoSummariesOptions {
  /** 全部仓库路径：总览台可见时整体刷新 */
  allPaths: readonly string[]
  /** 已打开标签的仓库路径：总览台不可见时仅刷新这些仓库（用于标签角标） */
  trackedPaths: readonly string[]
  overviewVisible: boolean
  /** 仓库列表是否已从持久化层完成水合（水合前不裁剪本地快照缓存） */
  hydrated?: boolean
}

export interface RefreshSummariesOptions {
  isFull?: boolean
}

/**
 * 仓库状态摘要缓存：不为后台仓库开启文件监听，
 * 只在总览台显示、标签变化与窗口重新获得焦点时按需批量刷新，守住低内存与低 CPU 红线；
 * 同时维护本地轻量快照持久化、按路径竞态保护与实时状态回写，消除切页旧值回闪。
 */
export function useRepoSummaries({
  allPaths,
  trackedPaths,
  overviewVisible,
  hydrated = true,
}: UseRepoSummariesOptions) {
  const [summaries, setSummaries] = useState<Record<string, RepoStatusSummary>>(
    readInitialRepoSummaries,
  )
  const summariesRef = useRef(summaries)
  summariesRef.current = summaries

  const latestRef = useRef({ allPaths, trackedPaths, overviewVisible, hydrated })
  latestRef.current = { allPaths, trackedPaths, overviewVisible, hydrated }

  const lastRunRef = useRef(0)
  const lastFullRefreshRef = useRef(0)
  const globalSeqRef = useRef(0)
  const pathSeqRef = useRef<Map<string, number>>(new Map())
  const prevAllSetKeyRef = useRef<string | null>(null)
  const didMountPersistRef = useRef(false)

  useEffect(() => {
    if (!didMountPersistRef.current) {
      didMountPersistRef.current = true
      return
    }
    writeLocalRepoSummaries(
      summaries,
      latestRef.current.hydrated ? latestRef.current.allPaths : undefined,
    )
  }, [summaries])

  const refresh = useCallback(
    async (paths: readonly string[], options?: RefreshSummariesOptions) => {
      const unique = Array.from(new Set(paths.filter(Boolean)))
      if (unique.length === 0) return

      const seq = ++globalSeqRef.current
      for (const path of unique) {
        pathSeqRef.current.set(path, seq)
      }

      const now = Date.now()
      lastRunRef.current = now
      if (options?.isFull) {
        lastFullRefreshRef.current = now
      }

      try {
        const list = await repoStatusSummary(unique)
        setSummaries((prev) => {
          let next: Record<string, RepoStatusSummary> | null = null
          for (const item of list) {
            if (pathSeqRef.current.get(item.path) !== seq) continue
            if (areRepoSummariesEqual(prev[item.path], item)) continue
            if (!next) next = { ...prev }
            next[item.path] = item
          }
          return next ?? prev
        })
      } catch {
        // 摘要读取失败不影响主工作区，保留上一次结果
      }
    },
    [],
  )

  const patchFromStatus = useCallback(
    (path: string, status: RepoStatus, hasRemote?: boolean) => {
      if (!path) return
      const seq = ++globalSeqRef.current
      pathSeqRef.current.set(path, seq)
      setSummaries((prev) => {
        const merged = mergeLiveStatus(prev[path], path, status, hasRemote)
        if (!merged || areRepoSummariesEqual(prev[path], merged)) {
          return prev
        }
        return { ...prev, [path]: merged }
      })
    },
    [],
  )

  const patchHasRemote = useCallback((path: string, hasRemote: boolean) => {
    if (!path) return
    const existing = summariesRef.current[path]
    if (!existing || existing.hasRemote === hasRemote) return
    const seq = ++globalSeqRef.current
    pathSeqRef.current.set(path, seq)
    setSummaries((prev) => {
      const current = prev[path]
      if (!current || current.hasRemote === hasRemote) {
        return prev
      }
      return {
        ...prev,
        [path]: { ...current, hasRemote },
      }
    })
  }, [])

  // 按排序后去重集合比较，避免仅拖拽重排或分组移动触发全量重扫；真正调用时仍保持原始顺序
  const allSetKey = useMemo(
    () => Array.from(new Set(allPaths.filter(Boolean))).sort().join('\n'),
    [allPaths],
  )
  const trackedSetKey = useMemo(
    () => Array.from(new Set(trackedPaths.filter(Boolean))).sort().join('\n'),
    [trackedPaths],
  )

  useEffect(() => {
    const latest = latestRef.current
    if (latest.hydrated) {
      const validSet = new Set(latest.allPaths.filter(Boolean))
      let hasStale = false
      for (const path of Object.keys(summariesRef.current)) {
        if (!validSet.has(path)) {
          hasStale = true
          break
        }
      }
      if (hasStale) {
        for (const path of Array.from(pathSeqRef.current.keys())) {
          if (!validSet.has(path)) {
            pathSeqRef.current.delete(path)
          }
        }
        setSummaries((prev) => {
          let changed = false
          const next: Record<string, RepoStatusSummary> = {}
          for (const [path, item] of Object.entries(prev)) {
            if (validSet.has(path)) {
              next[path] = item
            } else {
              changed = true
            }
          }
          return changed ? next : prev
        })
      }
    }

    if (!overviewVisible) return

    const uniquePaths = latest.allPaths.filter(Boolean)
    if (uniquePaths.length === 0) {
      prevAllSetKeyRef.current = allSetKey
      return
    }

    const setChanged = prevAllSetKeyRef.current !== allSetKey
    prevAllSetKeyRef.current = allSetKey
    const hasMissing = uniquePaths.some((path) => !summariesRef.current[path])
    const recentlyRefreshed =
      Date.now() - lastFullRefreshRef.current < MIN_REENTRY_REFRESH_INTERVAL_MS

    if (!setChanged && !hasMissing && recentlyRefreshed) {
      return
    }
    void refresh(latest.allPaths, { isFull: true })
  }, [allSetKey, hydrated, overviewVisible, refresh])

  useEffect(() => {
    const missing = latestRef.current.trackedPaths.filter(
      (path) => path && !summariesRef.current[path],
    )
    if (missing.length > 0) {
      void refresh(missing)
    }
  }, [trackedSetKey, refresh])

  useEffect(() => {
    let timer: number | null = null
    const handleFocus = () => {
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        timer = null
        if (Date.now() - lastRunRef.current < MIN_FOCUS_REFRESH_INTERVAL_MS) return
        const latest = latestRef.current
        void refresh(latest.overviewVisible ? latest.allPaths : latest.trackedPaths, {
          isFull: latest.overviewVisible,
        })
      }, FOCUS_REFRESH_DEBOUNCE_MS)
    }
    window.addEventListener('focus', handleFocus)
    return () => {
      window.removeEventListener('focus', handleFocus)
      if (timer !== null) window.clearTimeout(timer)
    }
  }, [refresh])

  return { summaries, refresh, patchFromStatus, patchHasRemote }
}
