import { describe, expect, it } from 'vitest'
import type { BranchInfo, RepoRecord } from '@/lib/tauri'
import {
  buildCommandPaletteItems,
  fuzzyScoreText,
  parseCommandPaletteInput,
  type CommandPaletteActionDescriptor,
} from '../command-palette-core'

const REPOS: RepoRecord[] = [
  {
    id: 'r1',
    path: '/tmp/MonoGit',
    name: 'MonoGit',
    headLabel: 'main',
    groupId: null,
    sortOrder: 0,
    pinnedAt: null,
    lastOpenedAt: 200,
    createdAt: 100,
  },
  {
    id: 'r2',
    path: '/tmp/ExpenseTracke',
    name: 'ExpenseTracke',
    headLabel: 'feat',
    groupId: null,
    sortOrder: 1,
    pinnedAt: null,
    lastOpenedAt: 300,
    createdAt: 100,
  },
]

const BRANCHES: BranchInfo[] = [
  {
    name: 'main',
    isCurrent: true,
    isRemote: false,
    remoteName: null,
    isMerged: true,
    upstream: 'origin/main',
    ahead: 0,
    behind: 0,
    commitHash: 'a1c0ac5',
    commitSubject: 'docs: sync',
    worktreePath: null,
    worktreeAgent: null,
  },
  {
    name: 'feat/reflog',
    isCurrent: false,
    isRemote: false,
    remoteName: null,
    isMerged: false,
    upstream: null,
    ahead: 1,
    behind: 0,
    commitHash: '9e81f24',
    commitSubject: 'feat: reflog',
    worktreePath: null,
    worktreeAgent: null,
  },
]

const ACTIONS: CommandPaletteActionDescriptor[] = [
  {
    id: 'openReflog',
    title: '打开 Reflog 恢复中心',
    subtitle: '查看 HEAD/分支指针移动并找回孤立提交',
    keywords: ['reflog', 'reset', 'recover'],
  },
  {
    id: 'disabledAction',
    title: '已禁用动作',
    disabled: true,
  },
]

const LABELS = {
  recent: '最近',
  pinned: '已置顶',
  ungrouped: '未分组',
  actions: '快捷动作',
  branches: '当前仓库分支',
  repos: '仓库',
}

describe('command palette core', () => {
  it('parses prefixes in all mode and locks to repo in repos mode', () => {
    expect(parseCommandPaletteInput('> reflog', 'all', 'all')).toEqual({
      effectiveCategory: 'action',
      effectiveQuery: 'reflog',
      prefixLocked: true,
    })
    expect(parseCommandPaletteInput('@feat', 'all', 'all')).toEqual({
      effectiveCategory: 'branch',
      effectiveQuery: 'feat',
      prefixLocked: true,
    })
    expect(parseCommandPaletteInput('#mono', 'all', 'all')).toEqual({
      effectiveCategory: 'repo',
      effectiveQuery: 'mono',
      prefixLocked: true,
    })
    expect(parseCommandPaletteInput('> ignored', 'all', 'repos')).toEqual({
      effectiveCategory: 'repo',
      effectiveQuery: '> ignored',
      prefixLocked: true,
    })
  })

  it('preserves previous repository first in repos mode and searches across kinds in all mode', () => {
    const reposItems = buildCommandPaletteItems({
      mode: 'repos',
      category: 'all',
      query: '',
      repos: REPOS,
      groups: [],
      recentRepoIds: ['r2', 'r1'],
      activeRepoId: 'r1',
      branches: BRANCHES,
      actions: ACTIONS,
      labels: LABELS,
    })
    expect(reposItems[0]?.repo?.id).toBe('r2')

    const actionMatch = buildCommandPaletteItems({
      mode: 'all',
      category: 'all',
      query: '> recover',
      repos: REPOS,
      groups: [],
      recentRepoIds: ['r2', 'r1'],
      activeRepoId: 'r1',
      branches: BRANCHES,
      actions: ACTIONS,
      labels: LABELS,
    })
    expect(actionMatch.map((i) => i.actionId)).toEqual(['openReflog'])

    const branchMatch = buildCommandPaletteItems({
      mode: 'all',
      category: 'all',
      query: '@reflog',
      repos: REPOS,
      groups: [],
      recentRepoIds: ['r2', 'r1'],
      activeRepoId: 'r1',
      branches: BRANCHES,
      actions: ACTIONS,
      labels: LABELS,
    })
    expect(branchMatch.map((i) => i.branch?.name)).toEqual(['feat/reflog'])

    expect(fuzzyScoreText('reflog', '打开 Reflog 恢复中心')).not.toBeNull()
  })
})
