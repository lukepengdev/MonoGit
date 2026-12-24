import { describe, expect, it } from 'vitest'
import type { ReflogEntry } from '@/lib/tauri'
import {
  countReflogFilters,
  filterReflogEntries,
  reflogActionBadgeVariant,
  suggestRecoverBranchName,
} from '../reflog-helpers'

function makeEntry(overrides: Partial<ReflogEntry>): ReflogEntry {
  return {
    index: 0,
    selector: 'HEAD@{0}',
    hash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    shortHash: 'aaaaaaa',
    action: 'commit',
    rawAction: 'commit',
    message: 'feat: demo',
    commitSubject: 'feat: demo',
    authorName: 'Dawn',
    authorEmail: 'dawn@monogit.dev',
    authoredAt: 1766448000,
    recordedAt: 1766448000,
    isCurrentHead: false,
    isOrphaned: false,
    ...overrides,
  }
}

describe('reflog helpers', () => {
  it('filters entries by action and orphan status and aggregates counts', () => {
    const entries: ReflogEntry[] = [
      makeEntry({ index: 0, action: 'reset', isCurrentHead: true }),
      makeEntry({ index: 1, action: 'amend', isOrphaned: true }),
      makeEntry({ index: 2, action: 'rebase', isOrphaned: true }),
      makeEntry({ index: 3, action: 'checkout' }),
    ]

    expect(countReflogFilters(entries)).toEqual({
      all: 4,
      orphaned: 2,
      reset: 1,
      rebase: 1,
      amend: 1,
      checkout: 1,
    })

    expect(filterReflogEntries(entries, 'orphaned').map((e) => e.index)).toEqual([1, 2])
    expect(filterReflogEntries(entries, 'reset').map((e) => e.index)).toEqual([0])
    expect(filterReflogEntries(entries, 'amend').map((e) => e.index)).toEqual([1])
  })

  it('maps badge variants and recovery branch names safely', () => {
    expect(reflogActionBadgeVariant('reset')).toBe('danger')
    expect(reflogActionBadgeVariant('rebase')).toBe('warning')
    expect(reflogActionBadgeVariant('amend')).toBe('warning')
    expect(reflogActionBadgeVariant('commit')).toBe('success')
    expect(reflogActionBadgeVariant('cherry-pick')).toBe('info')
    expect(reflogActionBadgeVariant('checkout')).toBe('subtle')

    expect(suggestRecoverBranchName('9e81f24')).toBe('recover/9e81f24')
    expect(suggestRecoverBranchName('  ')).toBe('recover/commit')
  })
})
