import { useCallback, useEffect, useRef, useState } from 'react'
import { formatInvokeError, repoCommitDiffFile } from '@/lib/tauri'
import type { FileDiffState } from './commit-review-helpers'

const MAX_CONCURRENT_DIFFS = 3
const EMPTY_DIFF_MAP: ReadonlyMap<string, FileDiffState> = new Map()

/**
 * 历史提交文档流按文件懒加载 Diff：
 * - 并发上限 3，避免大提交集中触发进程峰值
 * - 切换提交时递增会话序号并清空缓存，丢弃过期返回
 * - 失败仅写入单文件错误态供原地重试，不弹全局 toast
 */
export function useCommitFileDiffs(
  repoPath: string,
  commitHash: string | null,
  ignoreWhitespace = false,
) {
  const commitKey = commitHash
    ? `${repoPath}\0${commitHash}\0${ignoreWhitespace ? '1' : '0'}`
    : ''
  const [store, setStore] = useState<{ key: string; map: Map<string, FileDiffState> }>(() => ({
    key: commitKey,
    map: new Map(),
  }))

  const activeDiffs = store.key === commitKey ? store.map : EMPTY_DIFF_MAP

  const sessionSeqRef = useRef(0)
  const diffsRef = useRef<Map<string, FileDiffState>>(new Map())
  const queueRef = useRef<string[]>([])
  const queuedSetRef = useRef<Set<string>>(new Set())
  const inFlightRef = useRef(0)

  if (store.key !== commitKey) {
    diffsRef.current = new Map()
  }

  useEffect(() => {
    sessionSeqRef.current += 1
    diffsRef.current = new Map()
    queueRef.current = []
    queuedSetRef.current.clear()
    inFlightRef.current = 0

    setStore((prev) =>
      prev.key === commitKey && prev.map.size === 0 ? prev : { key: commitKey, map: new Map() },
    )

    return () => {
      sessionSeqRef.current += 1
      diffsRef.current = new Map()
      queueRef.current = []
      queuedSetRef.current.clear()
      inFlightRef.current = 0
    }
  }, [commitKey])

  const drainQueue = useCallback(
    (seq: number, key: string, reqRepo: string, reqHash: string, noWs: boolean) => {
      while (inFlightRef.current < MAX_CONCURRENT_DIFFS && queueRef.current.length > 0) {
        if (sessionSeqRef.current !== seq) return
        const filePath = queueRef.current.shift()
        if (!filePath) continue
        queuedSetRef.current.delete(filePath)
        inFlightRef.current += 1

        void repoCommitDiffFile(reqRepo, reqHash, filePath, noWs)
          .then((diff) => {
            if (sessionSeqRef.current !== seq) return
            const next = new Map(diffsRef.current)
            next.set(filePath, { status: 'ready', diff })
            diffsRef.current = next
            setStore({ key, map: next })
          })
          .catch((err) => {
            if (sessionSeqRef.current !== seq) return
            const next = new Map(diffsRef.current)
            next.set(filePath, { status: 'error', message: formatInvokeError(err) })
            diffsRef.current = next
            setStore({ key, map: next })
          })
          .finally(() => {
            if (sessionSeqRef.current !== seq) return
            inFlightRef.current = Math.max(0, inFlightRef.current - 1)
            drainQueue(seq, key, reqRepo, reqHash, noWs)
          })
      }
    },
    [],
  )

  const ensureLoaded = useCallback(
    (paths: readonly string[]) => {
      if (!commitKey || !commitHash || paths.length === 0) return

      const toLoad: string[] = []
      for (const path of paths) {
        if (!diffsRef.current.has(path) && !queuedSetRef.current.has(path)) {
          toLoad.push(path)
          queuedSetRef.current.add(path)
          queueRef.current.push(path)
        }
      }

      if (toLoad.length === 0) return

      const next = new Map(diffsRef.current)
      for (const path of toLoad) {
        next.set(path, { status: 'loading' })
      }
      diffsRef.current = next
      setStore({ key: commitKey, map: next })

      drainQueue(sessionSeqRef.current, commitKey, repoPath, commitHash, ignoreWhitespace)
    },
    [commitHash, commitKey, drainQueue, ignoreWhitespace, repoPath],
  )

  const retryFile = useCallback(
    (path: string) => {
      if (!commitKey || !commitHash) return
      if (queuedSetRef.current.has(path)) return
      if (diffsRef.current.get(path)?.status === 'loading') return

      queuedSetRef.current.add(path)
      queueRef.current.push(path)

      const next = new Map(diffsRef.current)
      next.set(path, { status: 'loading' })
      diffsRef.current = next
      setStore({ key: commitKey, map: next })

      drainQueue(sessionSeqRef.current, commitKey, repoPath, commitHash, ignoreWhitespace)
    },
    [commitHash, commitKey, drainQueue, ignoreWhitespace, repoPath],
  )

  return {
    diffs: activeDiffs,
    ensureLoaded,
    retryFile,
  }
}
