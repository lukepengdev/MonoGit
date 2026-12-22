import { describe, expect, it } from 'vitest'
import type { WorktreeInfo } from '@/lib/tauri'
import {
  formatWorktreeShortLabel,
  sanitizeWorktreeSlug,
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
})
