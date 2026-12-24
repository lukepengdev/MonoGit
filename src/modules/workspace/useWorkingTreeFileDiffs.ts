import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
  signature: string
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
  const queuedSigRef = useRef<Map<string, string>>(new Map())
  const inFlightRef = useRef(0)
  const signaturesRef = useRef<Map<string, string>>(currentSignatures)
  signaturesRef.current = currentSignatures
  const seedEntryRef = useRef(seedEntry)
  seedEntryRef.current = seedEntry
  const prevRepoRef = useRef(sessionScope)

  if (prevRepoRef.current !== sessionScope) {
    prevRepoRef.current = sessionScope
    cacheRef.current = new Map()
    queueRef.current = []
    queuedSigRef.current = new Map()
    inFlightRef.current = 0
  }

  useEffect(() => {
    sessionSeqRef.current += 1
    cacheRef.current = new Map()
    queueRef.current = []
    queuedSigRef.current = new Map()
    inFlightRef.current = 0

    setStore((prev) =>
      prev.repoPath === sessionScope && prev.map.size === 0
        ? prev
        : { repoPath: sessionScope, map: new Map() },
    )

    return () => {
      sessionSeqRef.current += 1
      cacheRef.current = new Map()
      queueRef.current = []
      queuedSigRef.current = new Map()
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

    if (queueRef.current.length > 0) {
      queueRef.current = queueRef.current.filter((req) => {
        const valid = currentSignatures.get(req.key) === req.signature
        if (!valid && queuedSigRef.current.get(req.key) === req.signature) {
          queuedSigRef.current.delete(req.key)
        }
        return valid
      })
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
      if (queuedSigRef.current.get(req.key) === req.signature) {
        queuedSigRef.current.delete(req.key)
      }
      if (signaturesRef.current.get(req.key) !== req.signature) {
        continue
      }

      inFlightRef.current += 1
      const { file, key, signature } = req
      const isUntracked = !file.staged && file.status === '?'

      void repoDiffFile(reqRepo, file.path, file.staged, isUntracked, noWs)
        .then((diff) => {
          if (sessionSeqRef.current !== seq) return
          if (signaturesRef.current.get(key) !== signature) return
          const next = new Map(cacheRef.current)
          next.set(key, { signature, state: { status: 'ready', diff } })
          cacheRef.current = next
          setStore({ repoPath: scopeKey, map: next })
        })
        .catch((err) => {
          if (sessionSeqRef.current !== seq) return
          if (signaturesRef.current.get(key) !== signature) return
          const next = new Map(cacheRef.current)
          next.set(key, {
            signature,
            state: { status: 'error', message: formatInvokeError(err) },
          })
          cacheRef.current = next
          setStore({ repoPath: scopeKey, map: next })
        })
        .finally(() => {
          if (sessionSeqRef.current !== seq) return
          inFlightRef.current = Math.max(0, inFlightRef.current - 1)
          drainQueue(seq, reqRepo, scopeKey, noWs)
        })
    }
  }, [])

  const ensureLoaded = useCallback(
    (targetFiles: readonly StatusFile[]) => {
      if (!repoPath || targetFiles.length === 0) return

      const nextCache = new Map(cacheRef.current)
      let cacheChanged = false
      let enqueued = false

      for (const file of targetFiles) {
        const key = changeFileKey(file)
        const signature = signaturesRef.current.get(key)
        if (!signature) continue

        const existing = nextCache.get(key)
        if (existing && existing.signature === signature) continue

        const activeSeed = seedEntryRef.current
        if (activeSeed && activeSeed.key === key && activeSeed.signature === signature) {
          nextCache.set(key, {
            signature,
            state: { status: 'ready', diff: activeSeed.diff },
          })
          cacheChanged = true
          continue
        }

        if (queuedSigRef.current.get(key) === signature) continue

        queuedSigRef.current.set(key, signature)
        queueRef.current.push({ key, signature, file })
        nextCache.set(key, { signature, state: { status: 'loading' } })
        cacheChanged = true
        enqueued = true
      }

      if (cacheChanged) {
        cacheRef.current = nextCache
        setStore({ repoPath: sessionScope, map: nextCache })
      }

      if (enqueued) {
        drainQueue(sessionSeqRef.current, repoPath, sessionScope, ignoreWhitespace)
      }
    },
    [drainQueue, ignoreWhitespace, repoPath, sessionScope],
  )

  const retryFile = useCallback(
    (file: StatusFile) => {
      if (!repoPath) return
      const key = changeFileKey(file)
      const signature = signaturesRef.current.get(key)
      if (!signature) return
      if (queuedSigRef.current.get(key) === signature) return

      const existing = cacheRef.current.get(key)
      if (
        existing &&
        existing.signature === signature &&
        existing.state.status === 'loading'
      ) {
        return
      }

      queuedSigRef.current.set(key, signature)
      queueRef.current.push({ key, signature, file })

      const nextCache = new Map(cacheRef.current)
      nextCache.set(key, { signature, state: { status: 'loading' } })
      cacheRef.current = nextCache
      setStore({ repoPath: sessionScope, map: nextCache })

      drainQueue(sessionSeqRef.current, repoPath, sessionScope, ignoreWhitespace)
    },
    [drainQueue, ignoreWhitespace, repoPath, sessionScope],
  )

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
