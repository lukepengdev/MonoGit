import { describe, expect, it } from 'vitest'
import type { HeadCommitInfo, RepoStatus, ResetPreview } from '@/lib/tauri'
import {
  buildDefaultInProgressCommitMessage,
  canResetSubmit,
  canRunCommitTransferOp,
  checkHeadRewriteAllowed,
  composeHeadCommitMessage,
  isRebaseInProgress,
  resolveInProgressOp,
} from '../commit-ops-helpers'

function makeHeadCommit(overrides: Partial<HeadCommitInfo> = {}): HeadCommitInfo {
  return {
    hash: '1111111111111111111111111111111111111111',
    shortHash: '1111111',
    subject: 'feat: initial commit',
    body: '',
    parentCount: 1,
    isMerge: false,
    isPushed: false,
    ...overrides,
  }
}

function makeStatus(overrides: Partial<RepoStatus> = {}): RepoStatus {
  return {
    branch: 'main',
    isDetached: false,
    isInitialCommit: false,
    isMerging: false,
    mergeHead: null,
    mergeMessage: null,
    inProgressOp: null,
    headCommit: makeHeadCommit(),
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    ...overrides,
  }
}

function makeResetPreview(overrides: Partial<ResetPreview> = {}): ResetPreview {
  return {
    targetHash: '2222222222222222222222222222222222222222',
    targetShortHash: '2222222',
    targetSubject: 'feat: target',
    currentBranch: 'main',
    currentHeadShortHash: '1111111',
    isSameAsHead: false,
    isTargetAncestor: true,
    commitsToRewind: 2,
    pushedCommitsCount: 0,
    dirtyCount: 0,
    ...overrides,
  }
}

describe('commit-ops-helpers', () => {
  it('resolves unified in-progress operation and falls back to legacy merge fields', () => {
    expect(resolveInProgressOp(null)).toBeNull()
    expect(resolveInProgressOp(makeStatus())).toBeNull()

    const legacyMerge = resolveInProgressOp(
      makeStatus({
        isMerging: true,
        mergeHead: 'abcdef123456',
        mergeMessage: "Merge branch 'feat'",
        inProgressOp: null,
      }),
    )
    expect(legacyMerge).toEqual({
      kind: 'merge',
      head: 'abcdef123456',
      message: "Merge branch 'feat'",
    })

    const cherryStatus = makeStatus({
      inProgressOp: {
        kind: 'cherry-pick',
        head: '998877665544',
        message: 'feat: picked\n\n(cherry picked from commit 998877665544)',
      },
    })
    expect(resolveInProgressOp(cherryStatus)?.kind).toBe('cherry-pick')
    expect(buildDefaultInProgressCommitMessage(cherryStatus)).toContain('cherry picked from')

    const revertFallback = makeStatus({
      inProgressOp: {
        kind: 'revert',
        head: 'aaabbbccc111',
        message: null,
      },
    })
    expect(buildDefaultInProgressCommitMessage(revertFallback)).toBe('Revert aaabbbccc111'.slice(0, 14))

    const rebaseStatus = makeStatus({
      inProgressOp: {
        kind: 'rebase',
        head: 'c4d9e1a00000',
        message: 'feat: replaying step',
        rebaseProgress: {
          currentStep: 2,
          totalSteps: 3,
          onto: '111111111111',
          branchName: 'feat/rebase',
          currentCommit: 'c4d9e1a00000',
          currentSubject: 'feat: replaying step',
        },
      },
    })
    expect(isRebaseInProgress(resolveInProgressOp(rebaseStatus))).toBe(true)
    expect(isRebaseInProgress(resolveInProgressOp(revertFallback))).toBe(false)
    expect(buildDefaultInProgressCommitMessage(rebaseStatus)).toBe('')
    expect(checkHeadRewriteAllowed(rebaseStatus)).toEqual({
      allowed: false,
      reason: 'in-progress',
    })
  })

  it('composes head commit subject and body', () => {
    expect(composeHeadCommitMessage({ subject: 'feat: a', body: '' })).toBe('feat: a')
    expect(
      composeHeadCommitMessage({ subject: 'feat: a', body: 'line 1\nline 2' }),
    ).toBe('feat: a\n\nline 1\nline 2')
  })

  it('blocks Amend and Undo on initial, detached, in-progress, or pushed commits', () => {
    expect(checkHeadRewriteAllowed(null)).toEqual({ allowed: false, reason: 'no-head' })
    expect(checkHeadRewriteAllowed(makeStatus({ isInitialCommit: true, headCommit: null }))).toEqual({
      allowed: false,
      reason: 'no-head',
    })
    expect(
      checkHeadRewriteAllowed(
        makeStatus({ inProgressOp: { kind: 'revert', head: 'abc1234', message: null } }),
      ),
    ).toEqual({ allowed: false, reason: 'in-progress' })
    expect(checkHeadRewriteAllowed(makeStatus({ isDetached: true }))).toEqual({
      allowed: false,
      reason: 'detached',
    })
    expect(
      checkHeadRewriteAllowed(makeStatus({ headCommit: makeHeadCommit({ isPushed: true }) })),
    ).toEqual({ allowed: false, reason: 'pushed' })
    expect(checkHeadRewriteAllowed(makeStatus())).toEqual({ allowed: true, reason: null })
  })

  it('enforces strict guardrails on Reset submit', () => {
    expect(canResetSubmit(null, 'mixed', false, false, false)).toBe(false)
    expect(
      canResetSubmit(makeResetPreview({ isSameAsHead: true }), 'mixed', false, false, false),
    ).toBe(false)
    expect(
      canResetSubmit(makeResetPreview({ pushedCommitsCount: 1 }), 'mixed', false, false, false),
    ).toBe(false)
    expect(
      canResetSubmit(makeResetPreview({ pushedCommitsCount: 1 }), 'hard', true, false, false),
    ).toBe(false)
    expect(canResetSubmit(makeResetPreview(), 'hard', false, false, false)).toBe(false)
    expect(canResetSubmit(makeResetPreview(), 'hard', true, false, false)).toBe(true)
    expect(canResetSubmit(makeResetPreview(), 'soft', false, true, false)).toBe(false)
    expect(canResetSubmit(makeResetPreview(), 'mixed', false, false, true)).toBe(false)
    expect(canResetSubmit(makeResetPreview(), 'mixed', false, false, false)).toBe(true)
  })

  it('enforces dirty-tree, detached, in-progress, and merge mainline rules on Revert/Cherry-pick', () => {
    expect(
      canRunCommitTransferOp({
        dirtyCount: 1,
        isDetached: false,
        hasInProgressOp: false,
        isMergeCommit: false,
        mainline: null,
      }),
    ).toBe(false)
    expect(
      canRunCommitTransferOp({
        dirtyCount: 0,
        isDetached: true,
        hasInProgressOp: false,
        isMergeCommit: false,
        mainline: null,
      }),
    ).toBe(false)
    expect(
      canRunCommitTransferOp({
        dirtyCount: 0,
        isDetached: false,
        hasInProgressOp: true,
        isMergeCommit: false,
        mainline: null,
      }),
    ).toBe(false)
    expect(
      canRunCommitTransferOp({
        dirtyCount: 0,
        isDetached: false,
        hasInProgressOp: false,
        isMergeCommit: true,
        mainline: null,
      }),
    ).toBe(false)
    expect(
      canRunCommitTransferOp({
        dirtyCount: 0,
        isDetached: false,
        hasInProgressOp: false,
        isMergeCommit: true,
        mainline: 1,
      }),
    ).toBe(true)
  })
})
