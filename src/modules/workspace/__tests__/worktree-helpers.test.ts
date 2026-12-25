import { describe, expect, it } from 'vitest'
import type { WorktreeInfo } from '@/lib/tauri'
import {
  canLockOrUnlockWorktree,
  canMergeWorktreeToMain,
  canReviewWorktreeChanges,
  countWorktreeFilters,
  filterWorktrees,
  formatDefaultSquashMessage,
  formatWorktreeShortLabel,
  getWorktreeMergeBlockReason,
  resolveWorktreeReviewBranchLabel,
  sanitizeWorktreeSlug,
  splitWorktreePath,
  suggestWorktreePath,
} from '../worktree-helpers'

describe('worktree-helpers', () => {
  it('sanitizes slashed and whitespace branch names into folder slugs', () => {
    expect(sanitizeWorktreeSlug('feat/m3/worktree')).toBe('feat-m3-worktree')
    expect(sanitizeWorktreeSlug('  fix bug  ')).toBe('fix-bug')
    expect(sanitizeWorktreeSlug('///')).toBe('wt')
  })

  it('suggests sibling *-worktrees directories from main repository path', () => {
    expect(
      suggestWorktreePath('/Users/wake_up_sx/Documents/MonoGit', 'feat/worktree-ui'),
    ).toBe('/Users/wake_up_sx/Documents/MonoGit-worktrees/feat-worktree-ui')
  })

  it('formats concise worktree labels for main, codex detached, and linked worktrees', () => {
    const base: WorktreeInfo = {
      path: '/repo',
      rawPath: '/repo',
      name: 'MonoGit',
      agent: 'main',
      head: 'abcdef1234567',
      shortHead: 'abcdef1',
      branch: 'main',
      isMain: true,
      isDetached: false,
      isBare: false,
      isLocked: false,
      lockReason: null,
      isPrunable: false,
      pruneReason: null,
      exists: true,
      changeCount: 0,
      isDirty: false,
    }

    expect(formatWorktreeShortLabel(base)).toBe('MonoGit')
    expect(
      formatWorktreeShortLabel({
        ...base,
        isMain: false,
        agent: 'codex',
        name: '4192',
        branch: null,
        isDetached: true,
      }),
    ).toBe('Codex · 4192')
    expect(
      formatWorktreeShortLabel({
        ...base,
        isMain: false,
        agent: 'antigravity',
        name: 'credit_account_installment',
        branch: 'credit_account_installment',
      }),
    ).toBe('credit_account_installment')
  })

  it('splits worktree paths cleanly across posix and trailing-slash inputs', () => {
    expect(splitWorktreePath('~/Documents/MonoGit')).toEqual({
      parent: '~/Documents/',
      name: 'MonoGit',
    })
    expect(splitWorktreePath('/Users/dev/MonoGit/')).toEqual({
      parent: '/Users/dev/',
      name: 'MonoGit',
    })
    expect(splitWorktreePath('C:\\work\\MonoGit')).toEqual({
      parent: 'C:\\work\\',
      name: 'MonoGit',
    })
    expect(splitWorktreePath('MonoGit')).toEqual({ parent: '', name: 'MonoGit' })
    expect(splitWorktreePath('/')).toEqual({ parent: '', name: '/' })
  })

  it('counts and filters worktrees for agent and dirty tabs', () => {
    const base: WorktreeInfo = {
      path: '/repo',
      rawPath: '/repo',
      name: 'MonoGit',
      agent: 'main',
      head: 'abc',
      shortHead: 'abc',
      branch: 'main',
      isMain: true,
      isDetached: false,
      isBare: false,
      isLocked: false,
      lockReason: null,
      isPrunable: false,
      pruneReason: null,
      exists: true,
      changeCount: 5,
      isDirty: true,
    }
    const items: WorktreeInfo[] = [
      base,
      {
        ...base,
        path: '/wt-ag',
        name: 'wt-ag',
        agent: 'antigravity',
        isMain: false,
        changeCount: 0,
        isDirty: false,
      },
      {
        ...base,
        path: '/wt-cx',
        name: 'wt-cx',
        agent: 'codex',
        isMain: false,
        changeCount: 2,
        isDirty: true,
      },
    ]

    expect(countWorktreeFilters(items)).toEqual({ all: 3, agent: 2, dirty: 2 })
    expect(filterWorktrees(items, 'all')).toHaveLength(3)
    expect(filterWorktrees(items, 'agent').map((w) => w.name)).toEqual(['wt-ag', 'wt-cx'])
    expect(filterWorktrees(items, 'dirty').map((w) => w.name)).toEqual(['MonoGit', 'wt-cx'])
  })

  it('determines whether a worktree can be reviewed and resolves detached branch labels', () => {
    const base: WorktreeInfo = {
      path: '/repo',
      rawPath: '/repo',
      name: 'MonoGit',
      agent: 'main',
      head: 'abcdef1234567',
      shortHead: 'abcdef1',
      branch: 'main',
      isMain: true,
      isDetached: false,
      isBare: false,
      isLocked: false,
      lockReason: null,
      isPrunable: false,
      pruneReason: null,
      exists: true,
      changeCount: 0,
      isDirty: false,
    }

    expect(canReviewWorktreeChanges(base)).toBe(true)
    expect(canReviewWorktreeChanges({ ...base, exists: false })).toBe(false)
    expect(canReviewWorktreeChanges({ ...base, isPrunable: true })).toBe(false)
    expect(canReviewWorktreeChanges({ ...base, isBare: true })).toBe(false)

    expect(resolveWorktreeReviewBranchLabel('feat/wt', 'abcdef1')).toBe('feat/wt')
    expect(resolveWorktreeReviewBranchLabel('', 'abcdef1')).toBe('abcdef1')
    expect(resolveWorktreeReviewBranchLabel('   ', '   ')).toBe('HEAD')
    expect(resolveWorktreeReviewBranchLabel(null, 'main')).toBe('main')
  })

  it('evaluates lock, merge eligibility, merge block reasons, and default squash messages', () => {
    const mainWt: WorktreeInfo = {
      path: '/repo',
      rawPath: '/repo',
      name: 'MonoGit',
      agent: 'main',
      head: '1111111',
      shortHead: '1111111',
      branch: 'main',
      isMain: true,
      isDetached: false,
      isBare: false,
      isLocked: false,
      lockReason: null,
      isPrunable: false,
      pruneReason: null,
      exists: true,
      changeCount: 0,
      isDirty: false,
    }
    const featWt: WorktreeInfo = {
      ...mainWt,
      path: '/wt-feat',
      rawPath: '/wt-feat',
      name: 'feat',
      agent: 'linked',
      branch: 'feat/demo',
      isMain: false,
      aheadOfMain: 2,
      isMergedIntoMain: false,
      mainBranch: 'main',
    }

    expect(canLockOrUnlockWorktree(mainWt)).toBe(false)
    expect(canLockOrUnlockWorktree(featWt)).toBe(true)
    expect(canLockOrUnlockWorktree({ ...featWt, exists: false, isLocked: true })).toBe(true)

    expect(canMergeWorktreeToMain(featWt, mainWt)).toBe(true)
    expect(canMergeWorktreeToMain({ ...featWt, isDetached: true }, mainWt)).toBe(false)
    expect(canMergeWorktreeToMain(featWt, { ...mainWt, isDetached: true })).toBe(false)

    expect(
      getWorktreeMergeBlockReason({
        target: { ...featWt, isLocked: true },
        mainWorktree: mainWt,
        removeWorktree: true,
      }),
    ).toBe('locked')
    expect(
      getWorktreeMergeBlockReason({
        target: { ...featWt, isLocked: true },
        mainWorktree: mainWt,
        removeWorktree: false,
      }),
    ).toBeNull()
    expect(
      getWorktreeMergeBlockReason({
        target: { ...featWt, isDirty: true, changeCount: 3 },
        mainWorktree: mainWt,
        removeWorktree: true,
      }),
    ).toBe('source-dirty')
    expect(
      getWorktreeMergeBlockReason({
        target: featWt,
        mainWorktree: { ...mainWt, isDirty: true, changeCount: 1 },
        removeWorktree: true,
      }),
    ).toBe('main-dirty')

    expect(formatDefaultSquashMessage('feat/demo')).toBe('chore: squash merge feat/demo')
    expect(formatDefaultSquashMessage('  ')).toBe('')
  })
})
