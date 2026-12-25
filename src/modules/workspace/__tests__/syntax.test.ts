import { beforeEach, describe, expect, it, vi } from 'vitest'
import hljs from 'highlight.js/lib/core'
import {
  clearHighlightCache,
  getHighlightCacheSizeForTest,
  highlightCodeLine,
  MAX_HIGHLIGHT_CACHE_ENTRIES,
} from '../syntax'

describe('syntax highlightCodeLine LRU cache', () => {
  beforeEach(() => {
    clearHighlightCache()
    vi.restoreAllMocks()
  })

  it('returns cached highlight output without re-invoking hljs on cache hit', () => {
    const spy = vi.spyOn(hljs, 'highlight')
    const first = highlightCodeLine('const x = 1', 'typescript')
    const second = highlightCodeLine('const x = 1', 'typescript')

    expect(first).toBeTruthy()
    expect(second).toBe(first)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(getHighlightCacheSizeForTest()).toBe(1)
  })

  it('evicts the least recently used entry when exceeding MAX_HIGHLIGHT_CACHE_ENTRIES', () => {
    const spy = vi.spyOn(hljs, 'highlight')

    highlightCodeLine('const hot = 0', 'typescript')
    for (let i = 1; i < MAX_HIGHLIGHT_CACHE_ENTRIES; i += 1) {
      highlightCodeLine(`const v${i} = ${i}`, 'typescript')
    }
    expect(getHighlightCacheSizeForTest()).toBe(MAX_HIGHLIGHT_CACHE_ENTRIES)

    // 命中第 0 条使其刷新为最近使用，随后插入新条目应淘汰 v1 而非 hot。
    highlightCodeLine('const hot = 0', 'typescript')
    highlightCodeLine('const newest = 9999', 'typescript')
    expect(getHighlightCacheSizeForTest()).toBe(MAX_HIGHLIGHT_CACHE_ENTRIES)

    const callsBeforeHot = spy.mock.calls.length
    highlightCodeLine('const hot = 0', 'typescript')
    expect(spy).toHaveBeenCalledTimes(callsBeforeHot)

    highlightCodeLine('const v1 = 1', 'typescript')
    expect(spy).toHaveBeenCalledTimes(callsBeforeHot + 1)
  })

  it('clears all cached entries via clearHighlightCache', () => {
    highlightCodeLine('let a = 1', 'rust')
    expect(getHighlightCacheSizeForTest()).toBe(1)

    clearHighlightCache()
    expect(getHighlightCacheSizeForTest()).toBe(0)
  })
})
