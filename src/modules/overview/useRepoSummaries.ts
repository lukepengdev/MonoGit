import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  repoStatusSummary,
  type RepoErrorKind,
  type RepoStatus,
  type RepoStatusSummary,
} from '@/lib/tauri'
import {
  areRepoSummariesEqual,
  mergeLiveStatus,
  readInitialRepoSummaries,
  writeLocalRepoSummaries,
} from './overview-helpers'

// 与后端 repo_status_summary 的单次上限一致，按批串行，沿用后端并发限制。
const MAX_STATUS_SUMMARY_PATHS = 200
const FOCUS_REFRESH_DEBOUNCE_MS = 400
const MIN_FOCUS_REFRESH_INTERVAL_MS = 3000
const MIN_REENTRY_REFRESH_INTERVAL_MS = 1500

function pathSetKey(paths: readonly string[]) {
  return Array.from(new Set(paths.filter(Boolean))).sort().join('\0')
}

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
  const pending = useRef(new Map<string, { scan?: symbol; hasRemote?: boolean }>())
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
    async (
      paths: readonly string[],
      options?: RefreshSummariesOptions,
    ): Promise<RepoStatusSummary[]> => {
      const unique = Array.from(new Set(paths.filter(Boolean)))
      if (unique.length === 0) return []

      const scan = Symbol()
      for (const path of unique) {
        pending.current.set(path, { scan })
      }

      const now = Date.now()
      lastRunRef.current = now
      if (options?.isFull) {
        lastFullRefreshRef.current = now
      }

      const fetched: RepoStatusSummary[] = []
      for (let i = 0; i < unique.length; i += MAX_STATUS_SUMMARY_PATHS) {
        const batch = unique
          .slice(i, i + MAX_STATUS_SUMMARY_PATHS)
          .filter((path) => pending.current.get(path)?.scan === scan)
        if (batch.length === 0) continue
        try {
          const list = await repoStatusSummary(batch)
          fetched.push(...list)
          setSummaries((prev) => {
            let next: Record<string, RepoStatusSummary> | null = null
            for (const item of list) {
              const request = pending.current.get(item.path)
              if (request?.scan !== scan) continue
              const summary = request.hasRemote === undefined
                ? item
                : { ...item, hasRemote: request.hasRemote }
              if (areRepoSummariesEqual(prev[item.path], summary)) continue
              if (!next) next = { ...prev }
              next[item.path] = summary
            }
            return next ?? prev
          })
        } catch {
          // 保留这批仓库的上一次结果，继续读取后续批次。
        }
      }
      return fetched
    },
    [],
  )

  const patchFromStatus = useCallback(
    (path: string, status: RepoStatus, hasRemote?: boolean) => {
      if (!path) return
      const remote = hasRemote ?? pending.current.get(path)?.hasRemote
      pending.current.delete(path)
      setSummaries((prev) => {
        const merged = mergeLiveStatus(prev[path], path, status, remote)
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
    // 远端结果只能覆盖这一项，不能让同一轮扫描里的分支、提交和变更数失效。
    pending.current.set(path, { ...pending.current.get(path), hasRemote })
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

  const patchError = useCallback(
    (path: string, errorKind: RepoErrorKind, error: string) => {
      if (!path) return
      pending.current.delete(path)
      const failedSummary: RepoStatusSummary = {
        path,
        branch: null,
        isDetached: false,
        upstream: null,
        ahead: 0,
        behind: 0,
        changeCount: 0,
        lastCommitAt: null,
        hasRemote: false,
        error,
        errorKind,
      }
      setSummaries((prev) => {
        if (areRepoSummariesEqual(prev[path], failedSummary)) {
          return prev
        }
        return { ...prev, [path]: failedSummary }
      })
    },
    [],
  )

  // 按排序后去重集合比较，避免仅拖拽重排或分组移动触发全量重扫；真正调用时仍保持原始顺序
  const allSetKey = useMemo(() => pathSetKey(allPaths), [allPaths])
  const trackedSetKey = useMemo(() => pathSetKey(trackedPaths), [trackedPaths])

  useEffect(() => {
    const latest = latestRef.current
    if (latest.hydrated) {
      const validSet = new Set(latest.allPaths.filter(Boolean))
      // 首次扫描尚未写入缓存时，移除仓库也要让在途结果失效。
      for (const path of pending.current.keys()) {
        if (!validSet.has(path)) pending.current.delete(path)
      }
      setSummaries((prev) => {
        let next: Record<string, RepoStatusSummary> | null = null
        for (const path of Object.keys(prev)) {
          if (validSet.has(path)) continue
          if (!next) next = { ...prev }
          delete next[path]
        }
        return next ?? prev
      })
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
    // 总览的全量刷新已覆盖打开的标签，重复请求会让前一批有效结果失效。
    const latest = latestRef.current
    if (latest.overviewVisible) return
    const missing = latest.trackedPaths.filter(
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

  return { summaries, refresh, patchFromStatus, patchHasRemote, patchError }
}
