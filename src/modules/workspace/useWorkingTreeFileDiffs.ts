import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { formatInvokeError, repoDiffFile, type FileDiff, type StatusFile } from '@/lib/tauri'
import { changeFileKey, changeFileSignature } from './changes-review-helpers'
import type { FileDiffState } from './commit-review-helpers'

const MAX_CONCURRENT_DIFFS = 3
const EMPTY_DIFF_MAP: ReadonlyMap<string, FileDiffState> = new Map()

interface CachedDiffEntry {
  signature: string
  state: FileDiffState
}

interface QueuedDiffRequest {
  key: string
  entry: CachedDiffEntry
  file: StatusFile
}

export interface WorkingTreeSeedDiff {
  file: StatusFile
  diff: FileDiff
  ignoreWhitespace?: boolean
}

/**
 * 工作区审阅按文件懒加载 Diff（支持按文件签名增量失效缓存）：
 * - 并发上限 3，避免大仓库集中触发进程峰值
 * - status 刷新仅淘汰文件戳或 OID 发生变化的条目，未变文件保持稳定不闪烁
 * - 切换仓库或 `-w` 状态时递增会话序号并清空缓存，丢弃过期返回
 */
export function useWorkingTreeFileDiffs(
  repoPath: string,
  files: readonly StatusFile[],
  seedDiff?: WorkingTreeSeedDiff | null,
  ignoreWhitespace = false,
) {
  const sessionScope = `${repoPath}\0${ignoreWhitespace ? '1' : '0'}`
  const [store, setStore] = useState<{
    repoPath: string
    map: Map<string, CachedDiffEntry>
  }>(() => ({
    repoPath: sessionScope,
    map: new Map(),
  }))

  const currentSignatures = useMemo(() => {
    const sigs = new Map<string, string>()
    for (const file of files) {
      sigs.set(changeFileKey(file), changeFileSignature(file))
    }
    return sigs
  }, [files])

  const seedEntry = useMemo(() => {
    if (!seedDiff) return null
    if (Boolean(seedDiff.ignoreWhitespace) !== ignoreWhitespace) return null
    if (
      seedDiff.diff.path !== seedDiff.file.path ||
      seedDiff.diff.staged !== seedDiff.file.staged
    ) {
      return null
    }
    const key = changeFileKey(seedDiff.file)
    const signature = currentSignatures.get(key)
    if (!signature || changeFileSignature(seedDiff.file) !== signature) return null
    return { key, signature, diff: seedDiff.diff }
  }, [currentSignatures, ignoreWhitespace, seedDiff])

  const sessionSeqRef = useRef(0)
  const cacheRef = useRef<Map<string, CachedDiffEntry>>(new Map())
  const queueRef = useRef<QueuedDiffRequest[]>([])
  const inFlightRef = useRef(0)
  const signaturesRef = useRef<Map<string, string>>(currentSignatures)
  signaturesRef.current = currentSignatures
  const seedEntryRef = useRef(seedEntry)
  seedEntryRef.current = seedEntry

  // 全部文件视图在子组件的 useEffect 中请求 Diff，须在它入队前完成会话切换。
  useLayoutEffect(() => {
    setStore((prev) =>
      prev.repoPath === sessionScope && prev.map.size === 0
        ? prev
        : { repoPath: sessionScope, map: new Map() },
    )

    return () => {
      sessionSeqRef.current += 1
      cacheRef.current = new Map()
      queueRef.current = []
      inFlightRef.current = 0
    }
  }, [sessionScope])

  useEffect(() => {
    let changed = false
    const nextCache = new Map(cacheRef.current)
    for (const [key, entry] of nextCache) {
      if (currentSignatures.get(key) !== entry.signature) {
        nextCache.delete(key)
        changed = true
      }
    }

    if (seedEntry) {
      const existing = nextCache.get(seedEntry.key)
      if (!existing || existing.signature !== seedEntry.signature || existing.state.status !== 'ready') {
        nextCache.set(seedEntry.key, {
          signature: seedEntry.signature,
          state: { status: 'ready', diff: seedEntry.diff },
        })
        changed = true
      }
    }

    if (queueRef.current.length > 0) {
      queueRef.current = queueRef.current.filter((req) => nextCache.get(req.key) === req.entry)
    }

    if (changed) {
      cacheRef.current = nextCache
      setStore({ repoPath: sessionScope, map: nextCache })
    }
  }, [currentSignatures, seedEntry, sessionScope])

  const drainQueue = useCallback((seq: number, reqRepo: string, scopeKey: string, noWs: boolean) => {
    while (inFlightRef.current < MAX_CONCURRENT_DIFFS && queueRef.current.length > 0) {
      if (sessionSeqRef.current !== seq) return
      const req = queueRef.current.shift()
      if (!req) continue
      const { file, key, entry } = req
      if (cacheRef.current.get(key) !== entry) continue
      if (signaturesRef.current.get(key) !== entry.signature) continue

      inFlightRef.current += 1
      const isUntracked = !file.staged && file.status === '?'
      const finish = (state: FileDiffState) => {
        // 文件取消暂存又重新暂存后，签名可能相同，但只有当前请求可以写回。
        if (cacheRef.current.get(key) !== entry) return
        if (signaturesRef.current.get(key) !== entry.signature) return
        const next = new Map(cacheRef.current)
        next.set(key, { signature: entry.signature, state })
        cacheRef.current = next
        setStore({ repoPath: scopeKey, map: next })
      }
      void repoDiffFile(reqRepo, file.path, file.staged, isUntracked, noWs)
        .then((diff) => finish({ status: 'ready', diff }))
        .catch((err) => finish({ status: 'error', message: formatInvokeError(err) }))
        .finally(() => {
          if (sessionSeqRef.current !== seq) return
          inFlightRef.current = Math.max(0, inFlightRef.current - 1)
          drainQueue(seq, reqRepo, scopeKey, noWs)
        })
    }
  }, [])

  const enqueue = useCallback(
    (targetFiles: readonly StatusFile[], retry: boolean) => {
      if (!repoPath) return
      let next: Map<string, CachedDiffEntry> | undefined
      for (const file of targetFiles) {
        const key = changeFileKey(file)
        const signature = signaturesRef.current.get(key)
        if (!signature) continue

        const existing = (next ?? cacheRef.current).get(key)
        if (existing?.signature === signature && (!retry || existing.state.status === 'loading')) {
          continue
        }

        next ??= new Map(cacheRef.current)
        const seed = seedEntryRef.current
        if (!retry && seed?.key === key && seed.signature === signature) {
          next.set(key, { signature, state: { status: 'ready', diff: seed.diff } })
          continue
        }

        const entry: CachedDiffEntry = { signature, state: { status: 'loading' } }
        next.set(key, entry)
        queueRef.current.push({ key, entry, file })
      }

      if (!next) return
      cacheRef.current = next
      setStore({ repoPath: sessionScope, map: next })
      drainQueue(sessionSeqRef.current, repoPath, sessionScope, ignoreWhitespace)
    },
    [drainQueue, ignoreWhitespace, repoPath, sessionScope],
  )

  const ensureLoaded = useCallback((files: readonly StatusFile[]) => enqueue(files, false), [enqueue])
  const retryFile = useCallback((file: StatusFile) => enqueue([file], true), [enqueue])

  const diffs = useMemo<ReadonlyMap<string, FileDiffState>>(() => {
    if (store.repoPath !== sessionScope && !seedEntry) {
      return EMPTY_DIFF_MAP
    }
    const visible = new Map<string, FileDiffState>()
    if (store.repoPath === sessionScope) {
      for (const [key, entry] of store.map) {
        if (currentSignatures.get(key) === entry.signature) {
          visible.set(key, entry.state)
        }
      }
    }
    if (seedEntry && !visible.has(seedEntry.key)) {
      visible.set(seedEntry.key, { status: 'ready', diff: seedEntry.diff })
    }
    return visible
  }, [currentSignatures, seedEntry, sessionScope, store])

  return {
    diffs,
    ensureLoaded,
    retryFile,
  }
}
