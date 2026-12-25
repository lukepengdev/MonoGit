import { afterEach, describe, expect, it, vi } from 'vitest'
import { BlobUrlCache, purgeIdleImageCaches } from '../image-preview'

describe('BlobUrlCache idle eviction and purgeIdle', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('evicts oldest idle entries beyond maxIdle while keeping active refs', async () => {
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const cache = new BlobUrlCache<{ url: string }>(2)

    await cache.acquire('k1', true, async () => ({ url: 'blob:1' }))
    await cache.acquire('k2', true, async () => ({ url: 'blob:2' }))
    await cache.acquire('k3', true, async () => ({ url: 'blob:3' }))
    await cache.acquire('active', true, async () => ({ url: 'blob:active' }))

    cache.release('k1')
    cache.release('k2')
    cache.release('k3')
    expect(cache.size).toBe(3)
    expect(revokeSpy).toHaveBeenCalledTimes(1)

    // 清理空闲缓存应释放剩余 idle 条目，同时保留仍被引用的 active。
    const purged = cache.purgeIdle()
    expect(purged).toBe(2)
    expect(cache.size).toBe(1)
    expect(revokeSpy).not.toHaveBeenCalledWith('blob:active')
    expect(revokeSpy).toHaveBeenCalledTimes(3)

    cache.release('active')
    expect(cache.purgeIdle()).toBe(1)
    expect(cache.size).toBe(0)
  })

  it('exposes purgeIdleImageCaches safely without throwing', () => {
    expect(() => purgeIdleImageCaches()).not.toThrow()
  })
})
