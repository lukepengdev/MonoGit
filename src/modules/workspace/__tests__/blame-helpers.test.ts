import { describe, expect, it } from 'vitest'
import type { BlameLine } from '@/lib/tauri'
import {
  blameAgeTierColorVar,
  buildBlameRows,
  computeBlameAgeTier,
  popBlameTraceFrame,
  pushBlameTraceFrame,
  resolveParentTraceTarget,
  type BlameTraceFrame,
} from '../blame-helpers'

function makeBlameLine(overrides: Partial<BlameLine> = {}): BlameLine {
  return {
    lineNumber: 1,
    content: 'const x = 1',
    commitHash: '1111111111111111111111111111111111111111',
    shortHash: '1111111',
    author: 'DeveloperDawn',
    authorEmail: 'dawn@monogit.local',
    authoredAt: 1760000000,
    summary: 'feat: initial',
    isUncommitted: false,
    previousCommit: null,
    previousFilename: null,
    ...overrides,
  }
}

describe('blame-helpers', () => {
  it('merges adjacent lines of the same commit into contiguous blocks while separating non-adjacent runs', () => {
    const c1 = '1111111111111111111111111111111111111111'
    const c2 = '2222222222222222222222222222222222222222'
    const lines: BlameLine[] = [
      makeBlameLine({ lineNumber: 1, commitHash: c1, shortHash: '1111111', authoredAt: 1000 }),
      makeBlameLine({ lineNumber: 2, commitHash: c1, shortHash: '1111111', authoredAt: 1000 }),
      makeBlameLine({ lineNumber: 3, commitHash: c2, shortHash: '2222222', authoredAt: 2000 }),
      makeBlameLine({ lineNumber: 4, commitHash: c1, shortHash: '1111111', authoredAt: 1000 }),
    ]

    const rows = buildBlameRows(lines, 3000)
    expect(rows).toHaveLength(4)
    expect(rows[0].isGroupStart).toBe(true)
    expect(rows[0].groupSize).toBe(2)
    expect(rows[1].isGroupStart).toBe(false)
    expect(rows[1].groupId).toBe(rows[0].groupId)

    expect(rows[2].isGroupStart).toBe(true)
    expect(rows[2].groupSize).toBe(1)

    // Non-adjacent re-occurrence starts a fresh block
    expect(rows[3].isGroupStart).toBe(true)
    expect(rows[3].groupSize).toBe(1)
    expect(rows[3].groupId).not.toBe(rows[0].groupId)
  })

  it('assigns strictly neutral Mono CSS tokens from dark (newest) to light (oldest)', () => {
    const oldest = 1_700_000_000
    const newest = 1_710_000_000
    expect(computeBlameAgeTier(newest, false, oldest, newest)).toBe(0)
    expect(computeBlameAgeTier(oldest + 6_000_000, false, oldest, newest)).toBe(1)
    expect(computeBlameAgeTier(oldest + 2_500_000, false, oldest, newest)).toBe(2)
    expect(computeBlameAgeTier(oldest, false, oldest, newest)).toBe(3)
    expect(computeBlameAgeTier(0, true, oldest, newest)).toBe(0)

    // Single-timestamp fallback uses relative age in days
    const now = 1_760_000_000
    expect(computeBlameAgeTier(now - 2 * 86_400, false, now, now, now)).toBe(0)
    expect(computeBlameAgeTier(now - 20 * 86_400, false, now, now, now)).toBe(1)
    expect(computeBlameAgeTier(now - 90 * 86_400, false, now, now, now)).toBe(2)
    expect(computeBlameAgeTier(now - 365 * 86_400, false, now, now, now)).toBe(3)

    // Verify all 4 tiers map to neutral Mono CSS variables (no hex colors)
    for (const tier of [0, 1, 2, 3] as const) {
      const token = blameAgeTierColorVar(tier)
      expect(token.startsWith('var(--')).toBe(true)
      expect(token).not.toMatch(/#[0-9a-fA-F]{3,8}/)
    }
  })

  it('manages blame parent trace stack and resolves rename-aware parent targets', () => {
    const root: BlameTraceFrame = { filePath: 'src/new.ts', rev: null, label: 'HEAD' }
    const step1: BlameTraceFrame = {
      filePath: 'src/old.ts',
      rev: 'abcdef1234567890abcdef1234567890abcdef12',
      label: 'abcdef1',
      fromCommitShortHash: '9999999',
    }

    const pushed = pushBlameTraceFrame([root], step1)
    expect(pushed).toHaveLength(2)
    // Duplicate top frame is ignored
    expect(pushBlameTraceFrame(pushed, step1)).toHaveLength(2)

    const popped = popBlameTraceFrame(pushed)
    expect(popped).toEqual([root])
    // Root frame cannot be popped
    expect(popBlameTraceFrame(popped)).toEqual([root])

    // Parent target resolution
    expect(
      resolveParentTraceTarget(
        {
          isUncommitted: true,
          previousCommit: 'abcdef1234567890abcdef1234567890abcdef12',
          previousFilename: 'src/old.ts',
        },
        'src/new.ts',
      ),
    ).toBeNull()

    expect(
      resolveParentTraceTarget(
        { isUncommitted: false, previousCommit: null, previousFilename: null },
        'src/new.ts',
      ),
    ).toBeNull()

    expect(
      resolveParentTraceTarget(
        {
          isUncommitted: false,
          previousCommit: 'abcdef1234567890abcdef1234567890abcdef12',
          previousFilename: 'src/old.ts',
        },
        'src/new.ts',
      ),
    ).toEqual({
      rev: 'abcdef1234567890abcdef1234567890abcdef12',
      filePath: 'src/old.ts',
      label: 'abcdef1',
    })
  })
})
