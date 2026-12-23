import { describe, expect, it } from 'vitest'
import type { CommitSummary } from '@/lib/tauri'
import {
  buildTimelineItems,
  classifyCommitDay,
  computeCommitGraph,
  formatCompactCommitDate,
  formatRelativeTime,
  laneColorVar,
  refPillClasses,
  sortCommitRefsForDisplay,
  splitCommitSubject,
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

describe('timeline helpers & monochrome ref pills', () => {
  it('splits conventional commit prefixes from subject body', () => {
    expect(splitCommitSubject('feat(layout): align history')).toEqual({
      prefix: 'feat(layout): ',
      rest: 'align history',
    })
    expect(splitCommitSubject('fix!: handle edge')).toEqual({
      prefix: 'fix!: ',
      rest: 'handle edge',
    })
    expect(splitCommitSubject('Merge pull request #12')).toEqual({
      prefix: null,
      rest: 'Merge pull request #12',
    })
  })

  it('classifies commit timestamps into local today, yesterday, and earlier buckets', () => {
    const nowMs = new Date(2026, 5, 10, 15, 30, 0).getTime()
    const todaySec = Math.floor(new Date(2026, 5, 10, 0, 5, 0).getTime() / 1000)
    const yesterdaySec = Math.floor(new Date(2026, 5, 9, 23, 55, 0).getTime() / 1000)
    const earlierSec = Math.floor(new Date(2026, 5, 8, 12, 0, 0).getTime() / 1000)

    expect(classifyCommitDay(todaySec, nowMs)).toBe('today')
    expect(classifyCommitDay(yesterdaySec, nowMs)).toBe('yesterday')
    expect(classifyCommitDay(earlierSec, nowMs)).toBe('earlier')
    expect(classifyCommitDay(0, nowMs)).toBe('earlier')
  })

  it('inserts day headers into timeline items only when unfiltered and tracks hash indexes', () => {
    const nowMs = new Date(2026, 5, 10, 15, 30, 0).getTime()
    const todaySec = Math.floor(new Date(2026, 5, 10, 11, 0, 0).getTime() / 1000)
    const earlierSec = Math.floor(new Date(2026, 5, 7, 11, 0, 0).getTime() / 1000)
    const commits = [
      { ...makeCommit('h1', ['h2']), authoredAt: todaySec },
      { ...makeCommit('h2', []), authoredAt: earlierSec },
    ]
    const graphLayout = computeCommitGraph(commits)

    const grouped = buildTimelineItems({
      commits,
      graphLayout,
      isFiltered: false,
      showLoadMore: true,
      nowMs,
    })
    expect(grouped.items.map((x) => x.type)).toEqual([
      'day-header',
      'commit',
      'day-header',
      'commit',
      'load-more',
    ])
    expect(grouped.virtualIndexByHash.get('h1')).toBe(1)
    expect(grouped.virtualIndexByHash.get('h2')).toBe(3)

    const filtered = buildTimelineItems({
      commits,
      graphLayout: null,
      isFiltered: true,
      showLoadMore: false,
      nowMs,
    })
    expect(filtered.items.map((x) => x.type)).toEqual(['commit', 'commit'])
    expect(filtered.virtualIndexByHash.get('h2')).toBe(1)
  })

  it('formats compact inspector timestamps and monochrome ref pill hierarchy', () => {
    const sameYearNow = new Date(2026, 11, 25, 12, 0, 0).getTime()
    const sameYearTs = Math.floor(new Date(2026, 11, 23, 9, 5, 0).getTime() / 1000)
    const prevYearTs = Math.floor(new Date(2025, 0, 4, 8, 7, 0).getTime() / 1000)

    expect(formatCompactCommitDate(sameYearTs, sameYearNow)).toBe('12-23 09:05')
    expect(formatCompactCommitDate(prevYearTs, sameYearNow)).toBe('2025-01-04 08:07')

    expect(refPillClasses('head')).toContain('bg-[var(--accent)]')
    expect(refPillClasses('local')).toContain('bg-[var(--surface)]')
    expect(refPillClasses('tag')).toContain('bg-[var(--surface-raised)]')
    expect(refPillClasses('remote')).toContain('bg-transparent')

    expect(
      sortCommitRefsForDisplay([
        { name: 'origin/main', kind: 'remote' },
        { name: 'feat/x', kind: 'local' },
        { name: 'v1.0.0', kind: 'tag' },
        { name: 'main', kind: 'head' },
        { name: 'v0.9.0', kind: 'tag' },
      ]).map((r) => `${r.kind}:${r.name}`),
    ).toEqual([
      'head:main',
      'tag:v1.0.0',
      'tag:v0.9.0',
      'local:feat/x',
      'remote:origin/main',
    ])
  })
})
