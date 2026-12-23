import { useCallback, useEffect, useRef, useState } from 'react'
import { formatInvokeError, repoStashDiffFile, type StashFileChange } from '@/lib/tauri'
import type { FileDiffState } from './commit-review-helpers'

const MAX_CONCURRENT_DIFFS = 3
const EMPTY_DIFF_MAP: ReadonlyMap<string, FileDiffState> = new Map()

export function stashFileDiffKey(file: Pick<StashFileChange, 'path' | 'isUntracked'>): string {
  return `${file.isUntracked ? 'u' : 't'}:${file.path}`
}

/**
 * 储藏审阅按文件懒加载 Diff：
 * - 并发上限 3，避免大储藏集中拉起 git 子进程峰值
 * - 按 stash 对象 key（优先对象 hash）隔离缓存并在切换时丢弃过期返回
 * - 单文件失败仅写入原地错误态供重试，不弹全局 toast
 */
export function useStashFileDiffs(
  repoPath: string,
  stashKey: string | null,
  reference: string | null,
  ignoreWhitespace = false,
) {
  const sessionKey = stashKey
    ? `${repoPath}\0${stashKey}\0${ignoreWhitespace ? '1' : '0'}`
    : ''
  const [store, setStore] = useState<{ key: string; map: Map<string, FileDiffState> }>(() => ({
    key: sessionKey,
    map: new Map(),
  }))

  const activeDiffs = store.key === sessionKey ? store.map : EMPTY_DIFF_MAP

  const sessionSeqRef = useRef(0)
  const diffsRef = useRef<Map<string, FileDiffState>>(new Map())
  const queueRef = useRef<StashFileChange[]>([])
  const queuedKeysRef = useRef<Set<string>>(new Set())
  const inFlightRef = useRef(0)

  if (store.key !== sessionKey) {
    diffsRef.current = new Map()
  }

  useEffect(() => {
    sessionSeqRef.current += 1
    diffsRef.current = new Map()
    queueRef.current = []
    queuedKeysRef.current.clear()
    inFlightRef.current = 0

    setStore((prev) =>
      prev.key === sessionKey && prev.map.size === 0 ? prev : { key: sessionKey, map: new Map() },
    )

    return () => {
      sessionSeqRef.current += 1
      diffsRef.current = new Map()
      queueRef.current = []
      queuedKeysRef.current.clear()
      inFlightRef.current = 0
    }
  }, [sessionKey])

  const drainQueue = useCallback(
    (seq: number, key: string, reqRepo: string, reqRef: string, noWs: boolean) => {
      while (inFlightRef.current < MAX_CONCURRENT_DIFFS && queueRef.current.length > 0) {
        if (sessionSeqRef.current !== seq) return
        const file = queueRef.current.shift()
        if (!file) continue
        const fileKey = stashFileDiffKey(file)
        queuedKeysRef.current.delete(fileKey)
        inFlightRef.current += 1

        void repoStashDiffFile(reqRepo, reqRef, file.path, file.isUntracked, file.origPath, noWs)
          .then((diff) => {
            if (sessionSeqRef.current !== seq) return
            const next = new Map(diffsRef.current)
            next.set(fileKey, { status: 'ready', diff })
            diffsRef.current = next
            setStore({ key, map: next })
          })
          .catch((err) => {
            if (sessionSeqRef.current !== seq) return
            const next = new Map(diffsRef.current)
            next.set(fileKey, { status: 'error', message: formatInvokeError(err) })
            diffsRef.current = next
            setStore({ key, map: next })
          })
          .finally(() => {
            if (sessionSeqRef.current !== seq) return
            inFlightRef.current = Math.max(0, inFlightRef.current - 1)
            drainQueue(seq, key, reqRepo, reqRef, noWs)
          })
      }
    },
    [],
  )

  const ensureLoaded = useCallback(
    (files: readonly StashFileChange[]) => {
      if (!sessionKey || !reference || files.length === 0) return

      const toLoad: StashFileChange[] = []
      for (const file of files) {
        const fileKey = stashFileDiffKey(file)
        if (!diffsRef.current.has(fileKey) && !queuedKeysRef.current.has(fileKey)) {
          toLoad.push(file)
          queuedKeysRef.current.add(fileKey)
          queueRef.current.push(file)
        }
      }

      if (toLoad.length === 0) return

      const next = new Map(diffsRef.current)
      for (const file of toLoad) {
        next.set(stashFileDiffKey(file), { status: 'loading' })
      }
      diffsRef.current = next
      setStore({ key: sessionKey, map: next })

      drainQueue(sessionSeqRef.current, sessionKey, repoPath, reference, ignoreWhitespace)
    },
    [drainQueue, ignoreWhitespace, reference, repoPath, sessionKey],
  )

  const retryFile = useCallback(
    (file: StashFileChange) => {
      if (!sessionKey || !reference) return
      const fileKey = stashFileDiffKey(file)
      if (queuedKeysRef.current.has(fileKey)) return
      if (diffsRef.current.get(fileKey)?.status === 'loading') return

      queuedKeysRef.current.add(fileKey)
      queueRef.current.push(file)

      const next = new Map(diffsRef.current)
      next.set(fileKey, { status: 'loading' })
      diffsRef.current = next
      setStore({ key: sessionKey, map: next })

      drainQueue(sessionSeqRef.current, sessionKey, repoPath, reference, ignoreWhitespace)
    },
    [drainQueue, ignoreWhitespace, reference, repoPath, sessionKey],
  )

  return {
    diffs: activeDiffs,
    ensureLoaded,
    retryFile,
  }
}
