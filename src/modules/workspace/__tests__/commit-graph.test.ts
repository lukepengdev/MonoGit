import { describe, expect, it } from 'vitest'
import type { CommitSummary } from '@/lib/tauri'
import {
  computeCommitGraph,
  formatRelativeTime,
  laneColorVar,
} from '../commit-graph'

function makeCommit(
  hash: string,
  parents: string[],
  subject = hash,
): CommitSummary {
  return {
    hash,
    shortHash: hash.slice(0, 7),
    parents,
    authorName: 'Tester',
    authorEmail: 'tester@monogit.local',
    authoredAt: 1760000000,
    subject,
    body: '',
    refs: [],
  }
}

describe('computeCommitGraph', () => {
  it('lays out linear commits on lane 0 with stable color and root termination', () => {
    const commits = [
      makeCommit('c3', ['c2']),
      makeCommit('c2', ['c1']),
      makeCommit('c1', []),
    ]

    const layout = computeCommitGraph(commits)
    expect(layout.maxLanes).toBe(1)
    expect(layout.rows.map((r) => r.lane)).toEqual([0, 0, 0])
    expect(layout.rows.map((r) => r.colorIndex)).toEqual([0, 0, 0])
    expect(layout.rows[0].hasIncoming).toBe(false)
    expect(layout.rows[1].hasIncoming).toBe(true)
    expect(layout.rows[2].edges.some((e) => e.kind === 'out')).toBe(false)
  })

  it('lays out fork and merge topology and converges back when branches rejoin', () => {
    // M (merge C2 + F1) -> F1 (parent C1) -> C2 (parent C1) -> C1 (root)
    const commits = [
      makeCommit('m1', ['c2', 'f1'], 'Merge feat'),
      makeCommit('f1', ['c1'], 'feat commit'),
      makeCommit('c2', ['c1'], 'main commit'),
      makeCommit('c1', [], 'root'),
    ]

    const layout = computeCommitGraph(commits)
    expect(layout.maxLanes).toBe(2)
    expect(layout.rows[0].isMerge).toBe(true)
    expect(layout.rows[0].lane).toBe(0)
    expect(layout.rows[0].edges).toContainEqual(
      expect.objectContaining({ fromCol: 0, toCol: 1, kind: 'merge-out' }),
    )

    // F1 on lane 1 keeps lane 0 vertical pass for C2
    expect(layout.rows[1].lane).toBe(1)
    expect(layout.rows[1].edges).toContainEqual(
      expect.objectContaining({ fromCol: 0, toCol: 0, kind: 'pass' }),
    )

    // C2 converges back to C1's lane so C1 sits on a single lane
    expect(layout.rows[2].lane).toBe(0)
    expect(layout.rows[2].edges).toContainEqual(
      expect.objectContaining({ fromCol: 0, toCol: 1, kind: 'branch-out' }),
    )
    expect(layout.rows[3].lane).toBe(1)
  })

  it('maps first 5 color indexes to chart tokens and overflows to chart-other', () => {
    expect(laneColorVar(0)).toBe('var(--chart-1)')
    expect(laneColorVar(4)).toBe('var(--chart-5)')
    expect(laneColorVar(5)).toBe('var(--chart-other)')
    expect(laneColorVar(-1)).toBe('var(--chart-other)')

    // 7 simultaneous branches with independent commits before reaching common root
    const tips = Array.from({ length: 7 }, (_, i) =>
      makeCommit(`tip-${i}`, [`mid-${i}`]),
    )
    const mids = Array.from({ length: 7 }, (_, i) =>
      makeCommit(`mid-${i}`, ['root']),
    )
    const layout = computeCommitGraph([...tips, ...mids, makeCommit('root', [])])
    expect(layout.maxLanes).toBe(7)
    expect(layout.rows[5].colorIndex).toBe(5)
    expect(laneColorVar(layout.rows[5].colorIndex)).toBe('var(--chart-other)')
  })
})

describe('formatRelativeTime', () => {
  it('formats zh-CN and en relative times consistently', () => {
    const nowSec = 1760000000
    const nowMs = nowSec * 1000

    expect(formatRelativeTime(nowSec - 20, 'zh-CN', nowMs)).toBe('刚刚')
    expect(formatRelativeTime(nowSec - 120, 'zh-CN', nowMs)).toBe('2 分钟前')
    expect(formatRelativeTime(nowSec - 7200, 'en', nowMs)).toBe('2h ago')
    expect(formatRelativeTime(nowSec - 3 * 86400, 'en', nowMs)).toBe('3d ago')
  })
})
