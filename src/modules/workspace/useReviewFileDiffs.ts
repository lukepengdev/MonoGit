import { useCallback, useEffect, useRef, useState } from 'react'
import { formatInvokeError, type FileDiff } from '@/lib/tauri'
import type { FileDiffState } from './commit-review-helpers'

const MAX_CONCURRENT_DIFFS = 3
const EMPTY_DIFFS: ReadonlyMap<string, FileDiffState> = new Map()

interface ReviewSession<T> {
  key: string
  diffs: ReadonlyMap<string, FileDiffState>
  queue: T[]
  inFlight: number
}

/** 历史、储藏和区间审阅按文件懒加载。每个会话独立限流，过期响应不能写入新缓存。 */
export function useReviewFileDiffs<T>(
  sessionKey: string,
  fileKey: (file: T) => string,
  loadDiff: ((file: T) => Promise<FileDiff>) | null,
) {
  const active = useRef<ReviewSession<T> | null>(null)
  const [store, setStore] = useState({ key: sessionKey, diffs: EMPTY_DIFFS })

  useEffect(() => {
    const session: ReviewSession<T> = { key: sessionKey, diffs: EMPTY_DIFFS, queue: [], inFlight: 0 }
    active.current = session
    setStore((prev) =>
      prev.key === sessionKey && !prev.diffs.size ? prev : { key: sessionKey, diffs: EMPTY_DIFFS },
    )
    return () => {
      active.current = null
      session.queue.length = 0
      session.diffs = EMPTY_DIFFS
    }
  }, [sessionKey])

  const enqueue = useCallback(
    (files: readonly T[], retry: boolean) => {
      const session = active.current
      if (!sessionKey || !loadDiff || session?.key !== sessionKey) return

      // loading 同时标记排队和执行中的文件，避免重复请求。
      let next: Map<string, FileDiffState> | undefined
      for (const file of files) {
        const key = fileKey(file)
        const existing = (next ?? session.diffs).get(key)
        if (existing && (!retry || existing.status === 'loading')) continue
        next ??= new Map(session.diffs)
        next.set(key, { status: 'loading' })
        session.queue.push(file)
      }
      if (!next) return
      session.diffs = next
      setStore({ key: sessionKey, diffs: next })

      const finish = (key: string, state: FileDiffState) => {
        if (active.current !== session) return
        session.diffs = new Map(session.diffs).set(key, state)
        setStore({ key: sessionKey, diffs: session.diffs })
      }

      const drain = () => {
        while (session.inFlight < MAX_CONCURRENT_DIFFS && session.queue.length > 0) {
          const file = session.queue.shift()
          if (file === undefined) break
          const key = fileKey(file)
          session.inFlight += 1
          void loadDiff(file)
            .then((diff) => finish(key, { status: 'ready', diff }))
            .catch((err) => finish(key, { status: 'error', message: formatInvokeError(err) }))
            .finally(() => {
              if (active.current !== session) return
              session.inFlight -= 1
              drain()
            })
        }
      }
      drain()
    },
    [fileKey, loadDiff, sessionKey],
  )

  const ensureLoaded = useCallback((files: readonly T[]) => enqueue(files, false), [enqueue])
  const retryFile = useCallback((file: T) => enqueue([file], true), [enqueue])
  return { diffs: store.key === sessionKey ? store.diffs : EMPTY_DIFFS, ensureLoaded, retryFile }
}
