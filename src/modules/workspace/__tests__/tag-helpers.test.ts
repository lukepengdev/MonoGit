import { describe, expect, it } from 'vitest'
import type { TagInfo } from '@/lib/tauri'
import {
  buildTagStartPointRef,
  filterTags,
  formatTagTooltip,
  validateTagNameClient,
} from '../tag-helpers'

function makeTag(overrides: Partial<TagInfo> = {}): TagInfo {
  return {
    name: 'v1.0.0',
    commitHash: '1111111111111111111111111111111111111111',
    shortHash: '1111111',
    isAnnotated: false,
    message: '',
    taggerName: '',
    createdAt: 1766000000,
    ...overrides,
  }
}

describe('tag-helpers', () => {
  it('validates git tag names consistently with Rust backend rules', () => {
    expect(validateTagNameClient('v1.0.0')).toEqual({ valid: true, reason: null })
    expect(validateTagNameClient('v1.2.0-rc.1')).toEqual({ valid: true, reason: null })
    expect(validateTagNameClient('release/2026.12')).toEqual({ valid: true, reason: null })
    expect(validateTagNameClient('版本/v1')).toEqual({ valid: true, reason: null })

    expect(validateTagNameClient('   ')).toEqual({ valid: false, reason: 'empty' })
    expect(validateTagNameClient('@')).toEqual({ valid: false, reason: 'syntax' })
    expect(validateTagNameClient('-v1')).toEqual({ valid: false, reason: 'syntax' })
    expect(validateTagNameClient('/v1')).toEqual({ valid: false, reason: 'syntax' })
    expect(validateTagNameClient('v1/')).toEqual({ valid: false, reason: 'syntax' })
    expect(validateTagNameClient('.hidden')).toEqual({ valid: false, reason: 'syntax' })
    expect(validateTagNameClient('v1.')).toEqual({ valid: false, reason: 'syntax' })
    expect(validateTagNameClient('release/.hidden')).toEqual({ valid: false, reason: 'syntax' })
    expect(validateTagNameClient('v1.lock')).toEqual({ valid: false, reason: 'syntax' })
    expect(validateTagNameClient('a.lock/b')).toEqual({ valid: false, reason: 'syntax' })
    expect(validateTagNameClient('v1..v2')).toEqual({ valid: false, reason: 'syntax' })
    expect(validateTagNameClient('v1@{0}')).toEqual({ valid: false, reason: 'syntax' })
    expect(validateTagNameClient('a//b')).toEqual({ valid: false, reason: 'syntax' })
    expect(validateTagNameClient('v1 0')).toEqual({ valid: false, reason: 'chars' })
    expect(validateTagNameClient('v1~2')).toEqual({ valid: false, reason: 'chars' })
  })

  it('filters tags by name, short hash, or annotation message', () => {
    const tags = [
      makeTag({ name: 'v1.0.0', shortHash: 'abc1234', message: 'Initial GA release' }),
      makeTag({ name: 'v0.9.0-beta', shortHash: 'def5678', message: 'Hotfix build' }),
    ]
    expect(filterTags(tags, '')).toHaveLength(2)
    expect(filterTags(tags, 'BETA').map((t) => t.name)).toEqual(['v0.9.0-beta'])
    expect(filterTags(tags, 'abc12').map((t) => t.name)).toEqual(['v1.0.0'])
    expect(filterTags(tags, 'hotfix').map((t) => t.name)).toEqual(['v0.9.0-beta'])
    expect(filterTags(tags, 'missing')).toEqual([])
  })

  it('formats tag tooltips and explicit refs/tags start point refs', () => {
    expect(formatTagTooltip(makeTag({ name: 'v1.0.0', shortHash: 'abc1234', message: '' }))).toBe(
      'v1.0.0 (abc1234)',
    )
    expect(
      formatTagTooltip(
        makeTag({ name: 'v1.1.0', shortHash: 'bcd2345', message: 'Release notes\nLine 2' }),
      ),
    ).toBe('v1.1.0 (bcd2345)\nRelease notes\nLine 2')
    expect(buildTagStartPointRef(' v1.0.0 ')).toBe('refs/tags/v1.0.0')
  })
})
