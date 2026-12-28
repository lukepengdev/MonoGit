import { describe, expect, it } from 'vitest'
import {
  PLATFORM_LABEL_KEYS,
  REPO_PLATFORM_KINDS,
  getPlatformSearchText,
  parseShowPlatformIcons,
  resolveEffectivePlatform,
} from '../repo-platform'

describe('repo-platform', () => {
  it('parses showPlatformIcons preference with true default', () => {
    expect(parseShowPlatformIcons(undefined)).toBe(true)
    expect(parseShowPlatformIcons(null)).toBe(true)
    expect(parseShowPlatformIcons('1')).toBe(true)
    expect(parseShowPlatformIcons('true')).toBe(true)
    expect(parseShowPlatformIcons('0')).toBe(false)
    expect(parseShowPlatformIcons('false')).toBe(false)
  })

  it('defines labels and search keywords for every platform kind', () => {
    expect(REPO_PLATFORM_KINDS).toHaveLength(14)
    for (const kind of REPO_PLATFORM_KINDS) {
      expect(PLATFORM_LABEL_KEYS[kind]).toBe(`platform.kind.${kind}`)
    }
  })

  it('resolves effective platform favoring manual override while preserving auto metadata', () => {
    const auto = {
      primary: 'cross-platform' as const,
      subPlatforms: ['ios' as const, 'android' as const, 'harmony' as const],
      framework: 'Flutter',
    }

    const fromAuto = resolveEffectivePlatform({ platformAuto: auto, platformOverride: null })
    expect(fromAuto).toEqual({
      primary: 'cross-platform',
      isManual: false,
      auto,
      subPlatforms: ['ios', 'android', 'harmony'],
      framework: 'Flutter',
    })

    const overridden = resolveEffectivePlatform({
      platformAuto: auto,
      platformOverride: 'harmony',
    })
    expect(overridden).toEqual({
      primary: 'harmony',
      isManual: true,
      auto,
      subPlatforms: [],
      framework: null,
    })

    const fallback = resolveEffectivePlatform({})
    expect(fallback.primary).toBe('generic')
    expect(fallback.isManual).toBe(false)
  })

  it('builds bilingual search text covering primary, sub-platforms, and framework', () => {
    const crossText = getPlatformSearchText({
      platformAuto: {
        primary: 'cross-platform',
        subPlatforms: ['ios', 'android', 'harmony'],
        framework: 'Flutter',
      },
      platformOverride: null,
    })
    expect(crossText).toContain('flutter')
    expect(crossText).toContain('鸿蒙')
    expect(crossText).toContain('安卓')
    expect(crossText).toContain('苹果')

    const overriddenText = getPlatformSearchText({
      platformAuto: {
        primary: 'web',
        subPlatforms: [],
        framework: 'React',
      },
      platformOverride: 'backend',
    })
    expect(overriddenText).toContain('后端')
    expect(overriddenText).not.toContain('react')
  })
})
