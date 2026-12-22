import { describe, expect, it } from 'vitest'
import type { RepoGroupRecord, RepoRecord } from '@/lib/tauri'
import {
  applyGroupDrop,
  applyRepoDrop,
  buildSidebarRepoTree,
  canStepMoveGroup,
  canStepMoveRepo,
  moveRepoToGroup,
  stepMoveGroup,
  stepMoveRepo,
} from '../repo-sidebar-core'

function makeGroup(
  id: string,
  name: string,
  sortOrder: number,
  collapsed = false,
): RepoGroupRecord {
  return {
    id,
    name,
    sortOrder,
    collapsed,
    createdAt: 1000 + sortOrder,
    updatedAt: 1000 + sortOrder,
  }
}

function makeRepo(
  id: string,
  name: string,
  options: {
    groupId?: string | null
    sortOrder?: number
    pinnedAt?: number | null
    lastOpenedAt?: number
  } = {},
): RepoRecord {
  return {
    id,
    path: `/repos/${name}`,
    name,
    headLabel: 'main',
    groupId: options.groupId ?? null,
    sortOrder: options.sortOrder ?? 0,
    pinnedAt: options.pinnedAt ?? null,
    lastOpenedAt: options.lastOpenedAt ?? 1000,
    createdAt: 1000,
  }
}

describe('repo-sidebar-core', () => {
  it('keeps flat ordering when zero groups exist and falls back orphaned groupId to ungrouped', () => {
    const repos = [
      makeRepo('r1', 'alpha', { sortOrder: 1 }),
      makeRepo('r2', 'beta', { sortOrder: 0, groupId: 'deleted-group' }),
      makeRepo('r3', 'pinned', { sortOrder: 0, pinnedAt: 500 }),
    ]

    const tree = buildSidebarRepoTree([], repos)
    expect(tree.hasGroups).toBe(false)
    expect(tree.groups).toEqual([])
    expect(tree.pinned.map((r) => r.id)).toEqual(['r3'])
    expect(tree.ungrouped.map((r) => r.id)).toEqual(['r2', 'r1'])
  })

  it('partitions pinned, ungrouped, and grouped repos cleanly', () => {
    const groups = [makeGroup('g2', 'OSS', 1), makeGroup('g1', 'Core', 0)]
    const repos = [
      makeRepo('r-pin', 'MonoGit', { groupId: 'g1', pinnedAt: 999, sortOrder: 0 }),
      makeRepo('r-un', 'dotfiles', { groupId: null, sortOrder: 0 }),
      makeRepo('r-c2', 'docs', { groupId: 'g1', sortOrder: 1 }),
      makeRepo('r-c1', 'design', { groupId: 'g1', sortOrder: 0 }),
      makeRepo('r-o1', 'tray', { groupId: 'g2', sortOrder: 0 }),
    ]

    const tree = buildSidebarRepoTree(groups, repos)
    expect(tree.hasGroups).toBe(true)
    expect(tree.pinned.map((r) => r.id)).toEqual(['r-pin'])
    expect(tree.ungrouped.map((r) => r.id)).toEqual(['r-un'])
    expect(tree.groups.map((s) => s.group.id)).toEqual(['g1', 'g2'])
    expect(tree.groups[0].repos.map((r) => r.id)).toEqual(['r-c1', 'r-c2'])
    expect(tree.groups[1].repos.map((r) => r.id)).toEqual(['r-o1'])
  })

  it('preserves groupId when dragging into pinned zone and unpins when dragging into a group', () => {
    const groups = [makeGroup('g1', 'Core', 0), makeGroup('g2', 'AI', 1)]
    const repos = [
      makeRepo('r1', 'MonoGit', { groupId: 'g1', sortOrder: 0 }),
      makeRepo('r2', 'docs', { groupId: 'g1', sortOrder: 1 }),
      makeRepo('r3', 'sandbox', { groupId: 'g2', sortOrder: 0 }),
    ]

    // 1. Dragging r1 into pinned-zone sets pinnedAt while keeping groupId = 'g1'
    const pinnedRes = applyRepoDrop(groups, repos, 'r1', { type: 'pinned-zone' }, 4242)
    expect(pinnedRes.changed).toBe(true)
    const r1Pinned = pinnedRes.repos.find((r) => r.id === 'r1')!
    expect(r1Pinned.pinnedAt).toBe(4242)
    expect(r1Pinned.groupId).toBe('g1')

    // 2. Dragging pinned r1 into g2 unpins it and places it at the end of g2
    const unpinToGroup = applyRepoDrop(groups, pinnedRes.repos, 'r1', {
      type: 'group-header',
      groupId: 'g2',
    })
    expect(unpinToGroup.changed).toBe(true)
    const r1Moved = unpinToGroup.repos.find((r) => r.id === 'r1')!
    expect(r1Moved.pinnedAt).toBeNull()
    expect(r1Moved.groupId).toBe('g2')
    expect(r1Moved.sortOrder).toBe(1)
  })

  it('handles before/after insertion and detects no-op drops accurately', () => {
    const groups = [makeGroup('g1', 'Core', 0)]
    const repos = [
      makeRepo('r1', 'one', { groupId: 'g1', sortOrder: -1 }),
      makeRepo('r2', 'two', { groupId: 'g1', sortOrder: 0 }),
    ]

    // Dropping r1 directly before r2 is a no-op visually even with negative sortOrder
    const sameSpot = applyRepoDrop(groups, repos, 'r1', {
      type: 'repo',
      repoId: 'r2',
      position: 'before',
    })
    expect(sameSpot.changed).toBe(false)

    // Dropping r1 after r2 swaps order and normalizes sortOrder to 0, 1
    const swapped = applyRepoDrop(groups, repos, 'r1', {
      type: 'repo',
      repoId: 'r2',
      position: 'after',
    })
    expect(swapped.changed).toBe(true)
    const tree = buildSidebarRepoTree(groups, swapped.repos)
    expect(tree.groups[0].repos.map((r) => [r.id, r.sortOrder])).toEqual([
      ['r2', 0],
      ['r1', 1],
    ])
  })

  it('supports ungrouping, group reordering, and keyboard step moves with bounds checks', () => {
    const groups = [makeGroup('g1', 'One', 0), makeGroup('g2', 'Two', 1)]
    const repos = [
      makeRepo('r1', 'one', { groupId: 'g1', sortOrder: 0 }),
      makeRepo('r2', 'two', { groupId: 'g1', sortOrder: 1 }),
    ]

    expect(canStepMoveRepo(groups, repos, 'r1')).toEqual({
      canMoveUp: false,
      canMoveDown: true,
    })
    expect(canStepMoveRepo(groups, repos, 'r2')).toEqual({
      canMoveUp: true,
      canMoveDown: false,
    })

    const stepRepoRes = stepMoveRepo(groups, repos, 'r1', 1)
    expect(stepRepoRes.changed).toBe(true)
    expect(buildSidebarRepoTree(groups, stepRepoRes.repos).groups[0].repos.map((r) => r.id)).toEqual([
      'r2',
      'r1',
    ])

    const ungroupedRes = moveRepoToGroup(groups, stepRepoRes.repos, 'r2', null)
    expect(ungroupedRes.changed).toBe(true)
    expect(buildSidebarRepoTree(groups, ungroupedRes.repos).ungrouped.map((r) => r.id)).toEqual([
      'r2',
    ])

    expect(canStepMoveGroup(groups, 'g1')).toEqual({
      canMoveUp: false,
      canMoveDown: true,
    })
    const stepGrpRes = stepMoveGroup(groups, 'g1', 1)
    expect(stepGrpRes.changed).toBe(true)
    expect(stepGrpRes.orderedGroupIds).toEqual(['g2', 'g1'])

    const dropGrpNoOp = applyGroupDrop(stepGrpRes.groups, 'g2', 'g1', 'before')
    expect(dropGrpNoOp.changed).toBe(false)

    const dropGrpSwap = applyGroupDrop(stepGrpRes.groups, 'g1', 'g2', 'before')
    expect(dropGrpSwap.changed).toBe(true)
    expect(dropGrpSwap.orderedGroupIds).toEqual(['g1', 'g2'])
  })
})
