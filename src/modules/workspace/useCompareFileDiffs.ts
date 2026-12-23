import { useCallback, useEffect, useRef, useState } from 'react'
import { formatInvokeError, repoCompareDiffFile, type CompareMode } from '@/lib/tauri'
import type { FileDiffState } from './commit-review-helpers'
import { buildCompareSessionKey } from './compare-helpers'

const MAX_CONCURRENT_DIFFS = 3
const EMPTY_DIFF_MAP: ReadonlyMap<string, FileDiffState> = new Map()

/**
 * 区间对比按文件懒加载 Diff：
 * - 并发上限 3，避免大跨度对比一次性并发爆炸
 * - 切换 base/head/mode/-w 时重置并发序号与缓存，丢弃过期响应
 */
export function useCompareFileDiffs(
  repoPath: string,
  baseRef: string,
  headRef: string,
  mode: CompareMode,
  ignoreWhitespace = false,
  origPathByPath?: ReadonlyMap<string, string | null>,
) {
  const compareKey =
    repoPath && baseRef && headRef
      ? buildCompareSessionKey(repoPath, baseRef, headRef, mode, ignoreWhitespace)
      : ''
  const [store, setStore] = useState<{ key: string; map: Map<string, FileDiffState> }>(() => ({
    key: compareKey,
    map: new Map(),
  }))

  const activeDiffs = store.key === compareKey ? store.map : EMPTY_DIFF_MAP

  const sessionSeqRef = useRef(0)
  const diffsRef = useRef<Map<string, FileDiffState>>(new Map())
  const queueRef = useRef<string[]>([])
  const queuedSetRef = useRef<Set<string>>(new Set())
  const inFlightRef = useRef(0)
  const origMapRef = useRef<ReadonlyMap<string, string | null> | undefined>(origPathByPath)
  origMapRef.current = origPathByPath

  if (store.key !== compareKey) {
    diffsRef.current = new Map()
  }

  useEffect(() => {
    sessionSeqRef.current += 1
    diffsRef.current = new Map()
    queueRef.current = []
    queuedSetRef.current.clear()
    inFlightRef.current = 0

    setStore((prev) =>
      prev.key === compareKey && prev.map.size === 0 ? prev : { key: compareKey, map: new Map() },
    )

    return () => {
      sessionSeqRef.current += 1
      diffsRef.current = new Map()
      queueRef.current = []
      queuedSetRef.current.clear()
      inFlightRef.current = 0
    }
  }, [compareKey])

  const drainQueue = useCallback(
    (
      seq: number,
      key: string,
      reqRepo: string,
      reqBase: string,
      reqHead: string,
      reqMode: CompareMode,
      noWs: boolean,
    ) => {
      while (inFlightRef.current < MAX_CONCURRENT_DIFFS && queueRef.current.length > 0) {
        if (sessionSeqRef.current !== seq) return
        const filePath = queueRef.current.shift()
        if (!filePath) continue
        queuedSetRef.current.delete(filePath)
        inFlightRef.current += 1

        const origPath = origMapRef.current?.get(filePath) ?? null

        void repoCompareDiffFile(
          reqRepo,
          reqBase,
          reqHead,
          filePath,
          reqMode,
          origPath,
          noWs,
        )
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
            drainQueue(seq, key, reqRepo, reqBase, reqHead, reqMode, noWs)
          })
      }
    },
    [],
  )

  const ensureLoaded = useCallback(
    (paths: readonly string[]) => {
      if (!compareKey || paths.length === 0) return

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
      setStore({ key: compareKey, map: next })

      drainQueue(
        sessionSeqRef.current,
        compareKey,
        repoPath,
        baseRef,
        headRef,
        mode,
        ignoreWhitespace,
      )
    },
    [baseRef, compareKey, drainQueue, headRef, ignoreWhitespace, mode, repoPath],
  )

  const retryFile = useCallback(
    (path: string) => {
      if (!compareKey) return
      if (queuedSetRef.current.has(path)) return
      if (diffsRef.current.get(path)?.status === 'loading') return

      queuedSetRef.current.add(path)
      queueRef.current.push(path)

      const next = new Map(diffsRef.current)
      next.set(path, { status: 'loading' })
      diffsRef.current = next
      setStore({ key: compareKey, map: next })

      drainQueue(
        sessionSeqRef.current,
        compareKey,
        repoPath,
        baseRef,
        headRef,
        mode,
        ignoreWhitespace,
      )
    },
    [baseRef, compareKey, drainQueue, headRef, ignoreWhitespace, mode, repoPath],
  )

  return {
    diffs: activeDiffs,
    ensureLoaded,
    retryFile,
  }
}
