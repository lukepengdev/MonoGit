import { describe, expect, it } from 'vitest'
import type {
  InteractiveRebaseCommitItem,
  InteractiveRebasePreview,
  RebasePreview,
  RebaseProgress,
} from '@/lib/tauri'
import {
  buildCombinedSquashMessage,
  buildInitialInteractivePlan,
  buildInteractiveRebaseEntries,
  canContinueRebase,
  canSubmitRebase,
  computeInteractiveRebaseStats,
  findOldestKeptIndex,
  formatRebaseCommitLine,
  formatRebaseStepBadge,
  getInteractiveRebaseBlockReason,
  getRebaseBlockReason,
  isProtectedBranchName,
  isProtectedPushBranch,
  moveInteractivePlanItem,
  normalizeInteractivePlan,
} from '../rebase-helpers'

function makePreview(overrides: Partial<RebasePreview> = {}): RebasePreview {
  return {
    ontoRef: 'origin/main',
    ontoHash: '1111111111111111111111111111111111111111',
    ontoShortHash: '1111111',
    ontoSubject: 'chore: base',
    currentBranch: 'feat/rebase',
    currentHeadShortHash: '2222222',
    isDetached: false,
    isSameAsHead: false,
    isAlreadyAncestor: false,
    commitsToReplay: 3,
    pushedCommitsCount: 2,
    ontoAheadCount: 1,
    dirtyCount: 0,
    isProtectedBranch: false,
    ...overrides,
  }
}

describe('rebase-helpers', () => {
  it('identifies protected default branch names and tracked upstreams', () => {
    expect(isProtectedBranchName('main')).toBe(true)
    expect(isProtectedBranchName('master')).toBe(true)
    expect(isProtectedBranchName('refs/heads/main')).toBe(true)
    expect(isProtectedBranchName('feat/main')).toBe(false)
    expect(isProtectedBranchName('main-dev')).toBe(false)
    expect(isProtectedBranchName(null)).toBe(false)

    expect(isProtectedPushBranch({ name: 'main', upstream: 'origin/main' })).toBe(true)
    expect(isProtectedPushBranch({ name: 'feat/tmp', upstream: 'origin/main' })).toBe(true)
    expect(isProtectedPushBranch({ name: 'feat/tmp', upstream: 'origin/master' })).toBe(true)
    expect(isProtectedPushBranch({ name: 'feat/rebase', upstream: 'origin/feat/rebase' })).toBe(
      false,
    )
    expect(isProtectedPushBranch({ name: 'feat/new', upstream: null })).toBe(false)
  })

  it('enforces rebase guardrails for in-progress, detached, up-to-date, and dirty workspaces', () => {
    expect(
      canSubmitRebase({
        preview: null,
        autostash: false,
        isDetached: false,
        hasInProgressOp: false,
      }),
    ).toBe(false)

    expect(
      getRebaseBlockReason({
        preview: makePreview(),
        autostash: false,
        isDetached: false,
        hasInProgressOp: true,
      }),
    ).toBe('in-progress')

    expect(
      getRebaseBlockReason({
        preview: makePreview({ isDetached: true }),
        autostash: false,
        isDetached: false,
        hasInProgressOp: false,
      }),
    ).toBe('detached')

    expect(
      getRebaseBlockReason({
        preview: makePreview({ isSameAsHead: true }),
        autostash: false,
        isDetached: false,
        hasInProgressOp: false,
      }),
    ).toBe('same-head')

    expect(
      getRebaseBlockReason({
        preview: makePreview({ isAlreadyAncestor: true }),
        autostash: false,
        isDetached: false,
        hasInProgressOp: false,
      }),
    ).toBe('already-ancestor')

    // Dirty worktree blocks without autostash, unlocks with autostash
    const dirtyPreview = makePreview({ dirtyCount: 2 })
    expect(
      getRebaseBlockReason({
        preview: dirtyPreview,
        autostash: false,
        isDetached: false,
        hasInProgressOp: false,
      }),
    ).toBe('dirty')
    expect(
      canSubmitRebase({
        preview: dirtyPreview,
        autostash: false,
        isDetached: false,
        hasInProgressOp: false,
      }),
    ).toBe(false)
    expect(
      canSubmitRebase({
        preview: dirtyPreview,
        autostash: true,
        isDetached: false,
        hasInProgressOp: false,
      }),
    ).toBe(true)

    // Clean worktree passes without autostash
    expect(
      canSubmitRebase({
        preview: makePreview(),
        autostash: false,
        isDetached: false,
        hasInProgressOp: false,
      }),
    ).toBe(true)
  })

  it('formats rebase progress step badge, commit line, and continue unlock state', () => {
    const progress: RebaseProgress = {
      currentStep: 2,
      totalSteps: 3,
      onto: '1111111111111111111111111111111111111111',
      branchName: 'feat/rebase',
      currentCommit: 'c4d9e1a999999999999999999999999999999999',
      currentSubject: 'feat: sync confirmation',
    }

    expect(formatRebaseStepBadge(progress)).toBe('2 / 3')
    expect(formatRebaseStepBadge(null)).toBeNull()
    expect(formatRebaseStepBadge({ ...progress, totalSteps: 0 })).toBeNull()

    expect(formatRebaseCommitLine(progress)).toBe('c4d9e1a · feat: sync confirmation')
    expect(formatRebaseCommitLine({ ...progress, currentSubject: null })).toBe('c4d9e1a')
    expect(formatRebaseCommitLine(null, 'abcdef123456')).toBe('abcdef1')
    expect(formatRebaseCommitLine(null, null)).toBeNull()

    expect(canContinueRebase(1, false)).toBe(false)
    expect(canContinueRebase(0, true)).toBe(false)
    expect(canContinueRebase(0, false)).toBe(true)
  })

  it('builds, normalizes, reorders, and validates interactive rebase plans', () => {
    const makeItem = (
      idx: number,
      overrides: Partial<InteractiveRebaseCommitItem> = {},
    ): InteractiveRebaseCommitItem => ({
      hash: `hash${idx}000000000000000000000000000000000000`.slice(0, 40),
      shortHash: `hash${idx}00`.slice(0, 7),
      subject: `feat: commit ${idx}`,
      body: idx === 2 ? 'detail two' : '',
      authorName: 'Dawn',
      authoredAt: 1_700_000_000 + idx,
      parentCount: 1,
      isPushed: idx === 3,
      ...overrides,
    })

    // Preview commits are newest-first: [3 (HEAD), 2, 1 (oldest)]
    const preview: InteractiveRebasePreview = {
      baseHash: 'base000000000000000000000000000000000000',
      baseShortHash: 'base000',
      isRoot: false,
      currentBranch: 'feat/interactive',
      currentHeadShortHash: 'hash300',
      isDetached: false,
      isProtectedBranch: false,
      dirtyCount: 0,
      hasMergeCommits: false,
      mergeCommitCount: 0,
      commits: [makeItem(3), makeItem(2), makeItem(1)],
    }

    // Dual select squash preset between commit 1 (oldest) and commit 2 (squashHeadHash)
    const seeded = buildInitialInteractivePlan(preview, 'hash2000')
    expect(seeded.map((r) => r.action)).toEqual(['pick', 'squash', 'pick'])

    // Dropping oldest kept forces next oldest to stay pick/reword rather than squash
    const droppedOldest = normalizeInteractivePlan([
      seeded[0],
      seeded[1],
      { ...seeded[2], action: 'drop' },
    ])
    expect(findOldestKeptIndex(droppedOldest)).toBe(1)
    expect(droppedOldest[1].action).toBe('pick')

    // Reordering keeps normalization invariant
    const moved = moveInteractivePlanItem(
      normalizeInteractivePlan([
        { ...seeded[0], action: 'pick' },
        { ...seeded[1], action: 'squash' },
        { ...seeded[2], action: 'pick' },
      ]),
      2,
      0,
    )
    expect(moved[2].action).toBe('pick')

    // Combined squash message preserves chronological older -> newer order
    const combined = buildCombinedSquashMessage(seeded, 2)
    expect(combined.title).toBe('feat: commit 1')
    expect(combined.body).toContain('feat: commit 2')
    expect(combined.body).toContain('detail two')

    // Stats and pushed rewrite detection
    const stats = computeInteractiveRebaseStats(seeded)
    expect(stats.originalCount).toBe(3)
    expect(stats.resultCount).toBe(2)
    expect(stats.squashedCount).toBe(1)
    expect(stats.touchedPushedCount).toBe(1)
    expect(stats.hasChanges).toBe(true)

    expect(
      getInteractiveRebaseBlockReason({
        preview: { ...preview, hasMergeCommits: true, mergeCommitCount: 1 },
        stats,
        autostash: false,
        isDetached: false,
        hasInProgressOp: false,
      }),
    ).toBe('merge-commits')

    expect(
      getInteractiveRebaseBlockReason({
        preview: { ...preview, dirtyCount: 2 },
        stats,
        autostash: false,
        isDetached: false,
        hasInProgressOp: false,
      }),
    ).toBe('dirty')

    expect(
      getInteractiveRebaseBlockReason({
        preview: { ...preview, dirtyCount: 2 },
        stats,
        autostash: true,
        isDetached: false,
        hasInProgressOp: false,
      }),
    ).toBeNull()

    const editedRows = seeded.map((row, idx) =>
      idx === 2
        ? {
            ...row,
            customTitle: 'feat: combined title',
            customBody: 'custom body',
            messageEdited: true,
          }
        : row,
    )
    const entries = buildInteractiveRebaseEntries(editedRows)
    expect(entries[2].customMessage).toBe('feat: combined title\n\ncustom body')
    expect(entries[1].customMessage).toBeNull()
  })
})
