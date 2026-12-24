import { describe, expect, it } from 'vitest'
import type { RebasePreview, RebaseProgress } from '@/lib/tauri'
import {
  canContinueRebase,
  canSubmitRebase,
  formatRebaseCommitLine,
  formatRebaseStepBadge,
  getRebaseBlockReason,
  isProtectedBranchName,
  isProtectedPushBranch,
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
})
