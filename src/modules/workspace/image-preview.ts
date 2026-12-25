import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { formatInvokeError, repoFileBlob } from '@/lib/tauri'
import { imageMimeType, isVectorImage, type ImageSource } from './image-helpers'

/**
 * 图片预览运行时：
 * - 原图与缩略图分别走引用计数 LRU 缓存，按内容标识（对象哈希 / 文件戳）命中，工作区无关刷新不会重复读取；
 * - 缩略图在前端一次性降采样为 ≤320px 位图后释放原图，画廊与列表不长期持有大图解码内存；
 * - 缩略图读取限制并发，避免一次性拉起大量 git 子进程。
 */

const THUMB_EDGE = 320
const MAX_IDLE_FULL = 2
const MAX_IDLE_THUMBS = 80
const THUMB_CONCURRENCY = 3

export interface LoadedImage {
  url: string
  bytes: number
}

export interface LoadedThumbnail extends LoadedImage {
  width: number
  height: number
}

export type ImageLoadState<T> =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; value: T }
  | { status: 'error'; message: string }

interface CacheEntry<T> {
  value: T
  refs: number
  persist: boolean
  lastUsed: number
}

export class BlobUrlCache<T extends { url: string }> {
  private entries = new Map<string, CacheEntry<T>>()
  private pending = new Map<string, Promise<T>>()

  constructor(private readonly maxIdle: number) {}

  get size(): number {
    return this.entries.size
  }

  async acquire(key: string, persist: boolean, load: () => Promise<T>): Promise<T> {
    const hit = this.entries.get(key)
    if (hit) {
      hit.refs += 1
      hit.lastUsed = Date.now()
      return hit.value
    }
    let pending = this.pending.get(key)
    if (!pending) {
      pending = load().finally(() => this.pending.delete(key))
      this.pending.set(key, pending)
    }
    const value = await pending
    const existing = this.entries.get(key)
    if (existing) {
      existing.refs += 1
      existing.lastUsed = Date.now()
    } else {
      this.entries.set(key, { value, refs: 1, persist, lastUsed: Date.now() })
    }
    return value
  }

  release(key: string) {
    const entry = this.entries.get(key)
    if (!entry) return
    entry.refs -= 1
    entry.lastUsed = Date.now()
    if (entry.refs <= 0 && !entry.persist) {
      this.drop(key, entry)
      return
    }
    this.trim()
  }

  purgeIdle(): number {
    let purged = 0
    for (const [key, entry] of [...this.entries]) {
      if (entry.refs <= 0) {
        this.drop(key, entry)
        purged += 1
      }
    }
    return purged
  }

  private trim() {
    const idle = [...this.entries].filter(([, entry]) => entry.refs <= 0)
    if (idle.length <= this.maxIdle) return
    idle.sort((a, b) => a[1].lastUsed - b[1].lastUsed)
    for (const [key, entry] of idle.slice(0, idle.length - this.maxIdle)) {
      this.drop(key, entry)
    }
  }

  private drop(key: string, entry: CacheEntry<T>) {
    this.entries.delete(key)
    URL.revokeObjectURL(entry.value.url)
  }
}

const fullCache = new BlobUrlCache<LoadedImage>(MAX_IDLE_FULL)
const thumbCache = new BlobUrlCache<LoadedThumbnail>(MAX_IDLE_THUMBS)

/** 释放所有当前未被挂载引用（refs <= 0）的图片与缩略图缓存。 */
export function purgeIdleImageCaches(): void {
  fullCache.purgeIdle()
  thumbCache.purgeIdle()
}

let activeThumbJobs = 0
const thumbQueue: (() => void)[] = []

async function withThumbSlot<T>(task: () => Promise<T>): Promise<T> {
  if (activeThumbJobs >= THUMB_CONCURRENCY) {
    await new Promise<void>((resolve) => thumbQueue.push(resolve))
  }
  activeThumbJobs += 1
  try {
    return await task()
  } finally {
    activeThumbJobs -= 1
    thumbQueue.shift()?.()
  }
}

async function fetchImageBlob(repoPath: string, source: ImageSource): Promise<Blob> {
  const buffer = await repoFileBlob(repoPath, source.path, source.kind, source.hash)
  if (buffer.byteLength === 0) {
    throw new Error('empty')
  }
  return new Blob([buffer], { type: imageMimeType(source.path) })
}

async function createThumbnail(blob: Blob, path: string): Promise<LoadedThumbnail> {
  const fullUrl = URL.createObjectURL(blob)
  const img = new Image()
  img.decoding = 'async'
  img.src = fullUrl
  try {
    await img.decode()
  } catch {
    URL.revokeObjectURL(fullUrl)
    throw new Error('decode')
  }

  const width = img.naturalWidth
  const height = img.naturalHeight
  const longest = Math.max(width, height)
  if (isVectorImage(path) || longest <= THUMB_EDGE || width === 0 || height === 0) {
    return { url: fullUrl, bytes: blob.size, width, height }
  }

  const scale = THUMB_EDGE / longest
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    return { url: fullUrl, bytes: blob.size, width, height }
  }
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
  const small = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
  if (!small) {
    return { url: fullUrl, bytes: blob.size, width, height }
  }
  URL.revokeObjectURL(fullUrl)
  img.src = ''
  return { url: URL.createObjectURL(small), bytes: blob.size, width, height }
}

let uncachedSeq = 0

function sourceCacheKey(repoPath: string, source: ImageSource): string {
  return [repoPath, source.kind, source.hash ?? '', source.path, source.contentKey].join('\u0000')
}

function describeError(err: unknown): string {
  if (err instanceof Error && (err.message === 'empty' || err.message === 'decode')) {
    return ''
  }
  return formatInvokeError(err)
}

function useCachedImage<T extends { url: string }>(
  cache: BlobUrlCache<T>,
  repoPath: string | null,
  source: ImageSource | null,
  load: (repoPath: string, source: ImageSource) => Promise<T>,
): ImageLoadState<T> {
  const [state, setState] = useState<ImageLoadState<T>>({ status: 'idle' })
  const sourceRef = useRef(source)
  sourceRef.current = source
  const identityRef = useRef<string | null>(null)
  const loadRef = useRef(load)
  loadRef.current = load

  const baseKey = repoPath && source ? sourceCacheKey(repoPath, source) : null
  const identity = repoPath && source ? `${repoPath}\u0000${source.kind}\u0000${source.path}` : null

  useEffect(() => {
    const current = sourceRef.current
    if (!repoPath || !current || !baseKey) {
      identityRef.current = null
      setState({ status: 'idle' })
      return
    }

    const persist = current.contentKey !== ''
    const key = persist ? baseKey : `${baseKey}\u0000${++uncachedSeq}`
    const sameIdentity = identityRef.current === identity
    identityRef.current = identity
    // 同一文件内容更新时保留旧图直到新图就绪，避免闪烁；切换文件时立即进入加载态
    setState((prev) => (sameIdentity && prev.status === 'ready' ? prev : { status: 'loading' }))

    let cancelled = false
    let acquired = false
    cache
      .acquire(key, persist, () => loadRef.current(repoPath, current))
      .then(
        (value) => {
          if (cancelled) {
            cache.release(key)
            return
          }
          acquired = true
          setState({ status: 'ready', value })
        },
        (err: unknown) => {
          if (!cancelled) setState({ status: 'error', message: describeError(err) })
        },
      )

    return () => {
      cancelled = true
      if (acquired) cache.release(key)
    }
  }, [baseKey, cache, identity, repoPath])

  return state
}

async function loadFullImage(repoPath: string, source: ImageSource): Promise<LoadedImage> {
  const blob = await fetchImageBlob(repoPath, source)
  return { url: URL.createObjectURL(blob), bytes: blob.size }
}

async function loadThumbnail(repoPath: string, source: ImageSource): Promise<LoadedThumbnail> {
  return withThumbSlot(async () => {
    const blob = await fetchImageBlob(repoPath, source)
    return createThumbnail(blob, source.path)
  })
}

/** 原图（审阅画布使用） */
export function useImageBlob(repoPath: string | null, source: ImageSource | null) {
  return useCachedImage(fullCache, repoPath, source, loadFullImage)
}

/** ≤320px 缩略图（画廊卡片与列表微缩略图使用），附带原图尺寸与字节数 */
export function useImageThumbnail(repoPath: string | null, source: ImageSource | null) {
  return useCachedImage(thumbCache, repoPath, source, loadThumbnail)
}

const choiceMemory = new Map<string, string>()
const choiceListeners = new Map<string, Set<() => void>>()

function readChoice<T extends string>(storageKey: string, options: readonly T[], fallback: T): T {
  let raw: string | null | undefined = choiceMemory.get(storageKey)
  if (raw === undefined) {
    try {
      raw = localStorage.getItem(storageKey)
    } catch {
      raw = null
    }
  }
  return raw && (options as readonly string[]).includes(raw) ? (raw as T) : fallback
}

/** 记忆在 localStorage 中的枚举偏好（画布背景、对比模式），同一偏好在多处同时使用时实时同步 */
export function useStoredChoice<T extends string>(
  storageKey: string,
  options: readonly T[],
  fallback: T,
): [T, (next: T) => void] {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const listeners = choiceListeners.get(storageKey) ?? new Set<() => void>()
      choiceListeners.set(storageKey, listeners)
      listeners.add(onChange)
      return () => {
        listeners.delete(onChange)
      }
    },
    [storageKey],
  )
  const value = useSyncExternalStore(subscribe, () => readChoice(storageKey, options, fallback))
  const update = useCallback(
    (next: T) => {
      choiceMemory.set(storageKey, next)
      try {
        localStorage.setItem(storageKey, next)
      } catch {
        // ignore storage errors
      }
      choiceListeners.get(storageKey)?.forEach((listener) => listener())
    },
    [storageKey],
  )
  return [value, update]
}

export type CanvasBackground = 'checker' | 'light' | 'dark'
export const CANVAS_BACKGROUNDS: readonly CanvasBackground[] = ['checker', 'light', 'dark']

export function useCanvasBackground() {
  return useStoredChoice<CanvasBackground>('monogit.imageCanvasBg', CANVAS_BACKGROUNDS, 'checker')
}

export function canvasBackgroundClass(bg: CanvasBackground): string {
  if (bg === 'light') return 'bg-[var(--canvas-light)]'
  if (bg === 'dark') return 'bg-[var(--canvas-dark)]'
  return 'mono-checker'
}
