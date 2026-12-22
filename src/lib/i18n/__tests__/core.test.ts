import { afterEach, describe, expect, it } from 'vitest'
import {
  getResolvedLocale,
  interpolate,
  resolveLocale,
  resolveSystemLocale,
  setActiveLocaleForTesting,
} from '../core'
import { MESSAGES } from '../locales'

function extractPlaceholders(template: string): string[] {
  const matches = template.match(/\{([a-zA-Z0-9_]+)\}/g) ?? []
  return Array.from(new Set(matches.map((item) => item.slice(1, -1)))).sort()
}

describe('i18n core resolution and interpolation', () => {
  afterEach(() => {
    setActiveLocaleForTesting(null)
  })

  it('maps Chinese system language variants to zh-CN and others to en', () => {
    expect(resolveSystemLocale(['zh-CN'])).toBe('zh-CN')
    expect(resolveSystemLocale(['zh-Hans-CN'])).toBe('zh-CN')
    expect(resolveSystemLocale(['zh-TW'])).toBe('zh-CN')
    expect(resolveSystemLocale(['zh'])).toBe('zh-CN')

    expect(resolveSystemLocale(['en-US'])).toBe('en')
    expect(resolveSystemLocale(['ja-JP'])).toBe('en')
    expect(resolveSystemLocale(['fr-FR', 'zh-CN'])).toBe('en')
    expect(resolveSystemLocale([])).toBe('en')
  })

  it('resolves locale preference against detected system locale', () => {
    expect(resolveLocale('system', 'en')).toBe('en')
    expect(resolveLocale('system', 'zh-CN')).toBe('zh-CN')
    expect(resolveLocale('zh-CN', 'en')).toBe('zh-CN')
    expect(resolveLocale('en', 'zh-CN')).toBe('en')

    setActiveLocaleForTesting('en')
    expect(getResolvedLocale()).toBe('en')
    setActiveLocaleForTesting(null)
  })

  it('interpolates parameters cleanly and handles missing or repeated tokens', () => {
    expect(interpolate('Hello {name}, {count} items', { name: 'Mono', count: 3 })).toBe(
      'Hello Mono, 3 items',
    )
    expect(interpolate('{x} + {x} = {sum}', { x: 2, sum: 4 })).toBe('2 + 2 = 4')
    expect(interpolate('Hello {missing}', { name: 'Mono' })).toBe('Hello {missing}')
  })
})

describe('i18n dictionary key, value, and placeholder parity', () => {
  it('enforces full parity between zh-CN and en in MESSAGES', () => {
    const zh = MESSAGES['zh-CN'] as Record<string, string>
    const en = MESSAGES.en as Record<string, string>

    const zhKeys = Object.keys(zh).sort()
    const enKeys = Object.keys(en).sort()
    expect(enKeys).toEqual(zhKeys)

    for (const key of zhKeys) {
      expect(zh[key].trim().length, `Empty zh-CN value for ${key}`).toBeGreaterThan(0)
      expect(en[key].trim().length, `Empty en value for ${key}`).toBeGreaterThan(0)
      expect(
        extractPlaceholders(en[key]),
        `Placeholder mismatch for key "${key}"`,
      ).toEqual(extractPlaceholders(zh[key]))
    }
  })
})
