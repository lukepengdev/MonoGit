import { useCallback, useEffect, useRef, useState } from 'react'
import { repoStatusSummary, type RepoStatusSummary } from '@/lib/tauri'

const FOCUS_REFRESH_DEBOUNCE_MS = 400
const MIN_FOCUS_REFRESH_INTERVAL_MS = 3000

export interface UseRepoSummariesOptions {
  /** 全部仓库路径：总览台可见时整体刷新 */
  allPaths: readonly string[]
  /** 已打开标签的仓库路径：总览台不可见时仅刷新这些仓库（用于标签角标） */
  trackedPaths: readonly string[]
  overviewVisible: boolean
}

/**
 * 仓库状态摘要缓存：不为后台仓库开启文件监听，
 * 只在总览台显示、标签变化与窗口重新获得焦点时按需批量刷新，守住低内存与低 CPU 红线。
 */
export function useRepoSummaries({ allPaths, trackedPaths, overviewVisible }: UseRepoSummariesOptions) {
  const [summaries, setSummaries] = useState<Record<string, RepoStatusSummary>>({})
  const summariesRef = useRef(summaries)
  summariesRef.current = summaries
  const latestRef = useRef({ allPaths, trackedPaths, overviewVisible })
  latestRef.current = { allPaths, trackedPaths, overviewVisible }
  const lastRunRef = useRef(0)

  const refresh = useCallback(async (paths: readonly string[]) => {
    const unique = Array.from(new Set(paths.filter(Boolean)))
    if (unique.length === 0) return
    lastRunRef.current = Date.now()
    try {
      const list = await repoStatusSummary(unique)
      setSummaries((prev) => {
        const next = { ...prev }
        for (const item of list) next[item.path] = item
        return next
      })
    } catch {
      // 摘要读取失败不影响主工作区，保留上一次结果
    }
  }, [])

  const allKey = allPaths.join('\n')
  useEffect(() => {
    if (overviewVisible) void refresh(latestRef.current.allPaths)
  }, [allKey, overviewVisible, refresh])

  const trackedKey = trackedPaths.join('\n')
  useEffect(() => {
    const missing = latestRef.current.trackedPaths.filter((path) => !summariesRef.current[path])
    if (missing.length > 0) void refresh(missing)
  }, [trackedKey, refresh])

  useEffect(() => {
    let timer: number | null = null
    const handleFocus = () => {
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        timer = null
        if (Date.now() - lastRunRef.current < MIN_FOCUS_REFRESH_INTERVAL_MS) return
        const latest = latestRef.current
        void refresh(latest.overviewVisible ? latest.allPaths : latest.trackedPaths)
      }, FOCUS_REFRESH_DEBOUNCE_MS)
    }
    window.addEventListener('focus', handleFocus)
    return () => {
      window.removeEventListener('focus', handleFocus)
      if (timer !== null) window.clearTimeout(timer)
    }
  }, [refresh])

  return { summaries, refresh }
}
