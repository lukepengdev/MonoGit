import { describe, expect, it } from 'vitest'
import {
  MAX_COMMIT_DRAFTS,
  getCommitDraftText,
  mergeCommitDraftMaps,
  parseChangesViewMode,
  parseCommitDraftMap,
  removeCommitDraft,
  serializeCommitDraftMap,
  upsertCommitDraft,
  type CommitDraftMap,
} from '../commit-drafts'

describe('commit-drafts', () => {
  it('isolates drafts per repo / worktree path and trims empty drafts', () => {
    let map: CommitDraftMap = {}
    map = upsertCommitDraft(map, '/repo/main', 'feat: main worktree draft', 100)
    map = upsertCommitDraft(map, '/repo/wt-auth', 'fix: auth worktree draft', 200)

    expect(getCommitDraftText(map, '/repo/main')).toBe('feat: main worktree draft')
    expect(getCommitDraftText(map, '/repo/wt-auth')).toBe('fix: auth worktree draft')

    // Clearing via whitespace removes only that path entry
    map = upsertCommitDraft(map, '/repo/main', '   ', 300)
    expect(getCommitDraftText(map, '/repo/main')).toBe('')
    expect(getCommitDraftText(map, '/repo/wt-auth')).toBe('fix: auth worktree draft')

    map = removeCommitDraft(map, '/repo/wt-auth')
    expect(Object.keys(map)).toHaveLength(0)
  })

  it('merges localStorage and KV draft maps keeping newer updatedAt timestamps', () => {
    const local = parseCommitDraftMap(
      JSON.stringify({
        '/repo/a': { text: 'local newer', updatedAt: 500 },
        '/repo/b': { text: 'local older', updatedAt: 100 },
      }),
    )
    const kv = parseCommitDraftMap(
      JSON.stringify({
        '/repo/a': { text: 'kv older', updatedAt: 200 },
        '/repo/b': { text: 'kv newer', updatedAt: 900 },
        '/repo/c': { text: 'kv only', updatedAt: 300 },
      }),
    )

    const merged = mergeCommitDraftMaps(local, kv)
    expect(merged['/repo/a']?.text).toBe('local newer')
    expect(merged['/repo/b']?.text).toBe('kv newer')
    expect(merged['/repo/c']?.text).toBe('kv only')
  })

  it('enforces MAX_COMMIT_DRAFTS (50) LRU cap by updatedAt descending', () => {
    let map: CommitDraftMap = {}
    for (let i = 0; i < MAX_COMMIT_DRAFTS + 12; i += 1) {
      map = upsertCommitDraft(map, `/repo/item-${i}`, `draft-${i}`, i + 1)
    }

    const keys = Object.keys(map)
    expect(keys).toHaveLength(MAX_COMMIT_DRAFTS)
    expect(map['/repo/item-0']).toBeUndefined()
    expect(map['/repo/item-11']).toBeUndefined()
    expect(map[`/repo/item-${MAX_COMMIT_DRAFTS + 11}`]?.text).toBe(
      `draft-${MAX_COMMIT_DRAFTS + 11}`,
    )

    const roundTrip = parseCommitDraftMap(serializeCommitDraftMap(map))
    expect(Object.keys(roundTrip)).toHaveLength(MAX_COMMIT_DRAFTS)
  })

  it('parses changes view mode safely', () => {
    expect(parseChangesViewMode('tree')).toBe('tree')
    expect(parseChangesViewMode('flat')).toBe('flat')
    expect(parseChangesViewMode('unknown')).toBe('flat')
    expect(parseChangesViewMode(null)).toBe('flat')
  })
})
