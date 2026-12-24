import { describe, expect, it } from 'vitest'
import { tForLocale } from '@/lib/i18n'
import type { BranchInfo } from '@/lib/tauri'
import {
  buildPullCommandPreview,
  buildPushSelectionSummary,
  buildSyncConfirmContent,
  buildSyncTooltip,
  computeSelectAllState,
  detectMultipleRemotes,
  filterPushableBranches,
  getDefaultSelectedPushBranches,
  getForcePushGuardState,
  getSinglePushForceGuardState,
  hasNonDefaultUpstreamDisplay,
  isBranchDiverged,
  isNoRemoteBlockedSync,
  parsePullStrategyMap,
  parsePushRemotesMap,
  resolveDefaultSelectedPushRemotes,
  serializePullStrategyMap,
  serializePushRemotesMap,
  sortPushableBranches,
  togglePushRemoteSelection,
  toggleRangeBranchSelection,
  toggleSelectAllVisible,
  type SyncContext,
} from '../sync-helpers'

const zhT = (key: Parameters<typeof tForLocale>[1], params?: Parameters<typeof tForLocale>[2]) =>
  tForLocale('zh-CN', key, params)
const enT = (key: Parameters<typeof tForLocale>[1], params?: Parameters<typeof tForLocale>[2]) =>
  tForLocale('en', key, params)

function makeContext(overrides: Partial<SyncContext> = {}): SyncContext {
  return {
    repoName: 'MonoGit',
    worktreeLabel: null,
    branch: 'main',
    isDetached: false,
    upstream: 'origin/main',
    ahead: 0,
    behind: 0,
    dirtyCount: 0,
    ...overrides,
  }
}

describe('buildSyncTooltip', () => {
  it('formats fetch, pull, and push tooltips in Chinese and English', () => {
    const ctx = makeContext({ ahead: 2, behind: 3 })
    expect(buildSyncTooltip('fetch', ctx, zhT)).toBe('获取远程更新，不修改本地分支')
    expect(buildSyncTooltip('fetch', ctx, enT)).toBe(
      'Fetch remote updates without changing local branches',
    )

    expect(buildSyncTooltip('pull', ctx, zhT)).toBe('从 origin/main 拉取 3 个提交')
    expect(buildSyncTooltip('pull', ctx, enT)).toBe('Pull 3 behind from origin/main')

    expect(buildSyncTooltip('push', ctx, zhT)).toBe('推送 2 个提交到 origin/main')
    expect(buildSyncTooltip('push', ctx, enT)).toBe('Push 2 ahead to origin/main')
  })

  it('handles in-sync, missing upstream, and detached HEAD tooltips', () => {
    const synced = makeContext()
    expect(buildSyncTooltip('pull', synced, zhT)).toBe('从 origin/main 拉取更新')
    expect(buildSyncTooltip('push', synced, zhT)).toBe('推送到 origin/main（无待推送的提交）')

    const noUpstream = makeContext({ branch: 'feat/demo', upstream: null })
    expect(buildSyncTooltip('pull', noUpstream, zhT)).toBe('从远程仓库拉取更新')
    expect(buildSyncTooltip('push', noUpstream, zhT)).toBe('推送「feat/demo」并设为上游')
    expect(buildSyncTooltip('push', noUpstream, enT)).toBe('Push "feat/demo" and set upstream')

    const detached = makeContext({ branch: 'a1b2c3d', isDetached: true, upstream: null })
    expect(buildSyncTooltip('push', detached, zhT)).toBe('推送当前提交到远端')
    expect(buildSyncTooltip('push', detached, enT)).toBe('Push current HEAD to remote')
  })
})

describe('buildSyncConfirmContent', () => {
  it('builds fetch summary with optional worktree label and no warning', () => {
    const ctx = makeContext({ worktreeLabel: 'Codex · fix-sync' })
    const content = buildSyncConfirmContent('fetch', ctx, zhT)
    expect(content.title).toBe('确认获取远程更新？')
    expect(content.confirmLabel).toBe('获取')
    expect(content.warning).toBeNull()
    expect(content.rows).toEqual([
      { label: '仓库', value: 'MonoGit · Codex · fix-sync', mono: true },
      { label: '目标', value: 'origin/main', mono: true },
      {
        label: '范围',
        value: '下载全部远程引用并清理已删除的远程分支，不修改本地分支与工作区',
      },
    ])

    const enNoUpstream = buildSyncConfirmContent(
      'fetch',
      makeContext({ upstream: null }),
      enT,
    )
    expect(enNoUpstream.title).toBe('Fetch from remotes?')
    expect(enNoUpstream.confirmLabel).toBe('Fetch')
    expect(enNoUpstream.rows).toHaveLength(2)

    const withRemoteNames = buildSyncConfirmContent(
      'fetch',
      makeContext({ remoteNames: ['origin', 'upstream'] }),
      zhT,
    )
    expect(withRemoteNames.rows[2]).toEqual({
      label: '范围',
      value: '将从 origin · upstream 下载全部远程引用并清理已删除的远程分支，不修改本地分支与工作区',
    })
  })

  it('intercepts sync actions when repository has no configured remotes', () => {
    expect(isNoRemoteBlockedSync('fetch', [])).toBe(true)
    expect(isNoRemoteBlockedSync('pull', [])).toBe(true)
    expect(isNoRemoteBlockedSync('push', [])).toBe(true)
    expect(isNoRemoteBlockedSync('push', [{ name: 'origin' }])).toBe(false)
    expect(isNoRemoteBlockedSync('push', undefined)).toBe(false)
    expect(isNoRemoteBlockedSync(null, [])).toBe(false)
  })

  it('builds pull confirmation with behind count and dirty workspace warning', () => {
    const ctx = makeContext({ behind: 4, dirtyCount: 2 })
    const zhContent = buildSyncConfirmContent('pull', ctx, zhT)
    expect(zhContent.title).toBe('确认拉取到「main」？')
    expect(zhContent.confirmLabel).toBe('拉取')
    expect(zhContent.rows[1]).toEqual({
      label: '目标',
      value: 'origin/main → main',
      mono: true,
    })
    expect(zhContent.rows[2]).toEqual({
      label: '提交',
      value: '落后 4 个提交',
    })
    expect(zhContent.warning).toBe(
      '工作区仍有 2 处未提交更改，拉取若产生冲突需手动处理。',
    )

    const detachedEn = buildSyncConfirmContent(
      'pull',
      makeContext({ branch: 'abc1234', isDetached: true, upstream: null }),
      enT,
    )
    expect(detachedEn.title).toBe('Pull remote updates?')
    expect(detachedEn.rows[1].value).toBe('Default remote → abc1234')
    expect(detachedEn.rows[2].value).toBe('No upstream configured')
    expect(detachedEn.warning).toBeNull()
  })

  it('builds push confirmation for upstream, publish, and behind warning cases', () => {
    const diverged = makeContext({ ahead: 3, behind: 2 })
    const zhDiverged = buildSyncConfirmContent('push', diverged, zhT)
    expect(zhDiverged.title).toBe('确认推送「main」？')
    expect(zhDiverged.confirmLabel).toBe('推送')
    expect(zhDiverged.rows[1]).toEqual({
      label: '目标',
      value: 'main → origin/main',
      mono: true,
    })
    expect(zhDiverged.rows[2]).toEqual({
      label: '提交',
      value: '领先 3 个提交',
    })
    expect(zhDiverged.warning).toBe(
      '当前分支落后上游 2 个提交，直接推送可能被远端拒绝，建议先拉取。',
    )

    const publishEn = buildSyncConfirmContent(
      'push',
      makeContext({ branch: 'feat/sync', upstream: null }),
      enT,
    )
    expect(publishEn.title).toBe('Push "feat/sync"?')
    expect(publishEn.confirmLabel).toBe('Push')
    expect(publishEn.rows[1].value).toBe('feat/sync → remote (set upstream)')
    expect(publishEn.rows[2].value).toBe('Publish branch and set upstream')
    expect(publishEn.warning).toBeNull()

    const detachedZh = buildSyncConfirmContent(
      'push',
      makeContext({ branch: 'HEAD', isDetached: true, ahead: 0 }),
      zhT,
    )
    expect(detachedZh.title).toBe('确认推送当前提交？')
    expect(detachedZh.rows[2].value).toBe('无待推送的提交')
  })
})

function makeBranch(overrides: Partial<BranchInfo> & { name: string }): BranchInfo {
  return {
    isCurrent: false,
    isRemote: false,
    remoteName: null,
    isMerged: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    commitHash: 'abc1234',
    commitSubject: 'commit',
    worktreePath: null,
    worktreeAgent: null,
    ...overrides,
  }
}

describe('multi-branch push selection helpers', () => {
  it('sorts local branches as current -> needs push -> synced and filters out remote branches', () => {
    const branches: BranchInfo[] = [
      makeBranch({ name: 'origin/main', isRemote: true, remoteName: 'origin' }),
      makeBranch({ name: 'feat/synced-a', upstream: 'origin/feat/synced-a', ahead: 0 }),
      makeBranch({ name: 'feat/ahead', upstream: 'origin/feat/ahead', ahead: 2 }),
      makeBranch({ name: 'feat/new', upstream: null, ahead: 0 }),
      makeBranch({ name: 'main', isCurrent: true, upstream: 'origin/main', ahead: 0 }),
      makeBranch({ name: 'feat/synced-b', upstream: 'origin/feat/synced-b', ahead: 0 }),
    ]

    const sortedNormal = sortPushableBranches(branches, false)
    expect(sortedNormal.map((b) => b.name)).toEqual([
      'main',
      'feat/ahead',
      'feat/new',
      'feat/synced-a',
      'feat/synced-b',
    ])

    const sortedDetached = sortPushableBranches(branches, true)
    expect(sortedDetached.map((b) => b.name)).toEqual([
      'feat/ahead',
      'feat/new',
      'feat/synced-a',
      'main',
      'feat/synced-b',
    ])

    expect(getDefaultSelectedPushBranches(sortedNormal, false)).toEqual(['main'])
    expect(getDefaultSelectedPushBranches(sortedDetached, true)).toEqual([])
  })

  it('filters branches by name or upstream case-insensitively', () => {
    const branches: BranchInfo[] = [
      makeBranch({ name: 'main', upstream: 'origin/main' }),
      makeBranch({ name: 'feat/Auth', upstream: 'upstream/auth-v2' }),
      makeBranch({ name: 'fix/ui', upstream: null }),
    ]

    expect(filterPushableBranches(branches, '').map((b) => b.name)).toEqual([
      'main',
      'feat/Auth',
      'fix/ui',
    ])
    expect(filterPushableBranches(branches, 'auth').map((b) => b.name)).toEqual(['feat/Auth'])
    expect(filterPushableBranches(branches, 'UPSTREAM/').map((b) => b.name)).toEqual(['feat/Auth'])
    expect(filterPushableBranches(branches, 'nonexistent')).toEqual([])
  })

  it('computes tri-state select-all and toggles visible selection without clobbering hidden items', () => {
    const all: BranchInfo[] = [
      makeBranch({ name: 'main' }),
      makeBranch({ name: 'feat/a' }),
      makeBranch({ name: 'feat/b' }),
    ]
    const visible = all.slice(1) // feat/a, feat/b

    expect(computeSelectAllState([], new Set(['main']))).toBe('none')
    expect(computeSelectAllState(visible, new Set(['main']))).toBe('none')
    expect(computeSelectAllState(visible, new Set(['main', 'feat/a']))).toBe('partial')
    expect(computeSelectAllState(visible, new Set(['main', 'feat/a', 'feat/b']))).toBe('all')

    const afterSelectFiltered = toggleSelectAllVisible(visible, new Set(['main']))
    expect(Array.from(afterSelectFiltered).sort()).toEqual(['feat/a', 'feat/b', 'main'])

    const afterDeselectFiltered = toggleSelectAllVisible(visible, afterSelectFiltered)
    expect(Array.from(afterDeselectFiltered)).toEqual(['main'])
  })

  it('supports single toggle and shift-click range selection', () => {
    const visible: BranchInfo[] = [
      makeBranch({ name: 'b0' }),
      makeBranch({ name: 'b1' }),
      makeBranch({ name: 'b2' }),
      makeBranch({ name: 'b3' }),
    ]

    // Single toggle with null anchor
    const s1 = toggleRangeBranchSelection(visible, new Set(['b0']), null, 2)
    expect(Array.from(s1).sort()).toEqual(['b0', 'b2'])

    // Shift-click forward range [1..3] when target (3) is unselected -> select all in range
    const s2 = toggleRangeBranchSelection(visible, new Set(['b0']), 1, 3)
    expect(Array.from(s2).sort()).toEqual(['b0', 'b1', 'b2', 'b3'])

    // Shift-click backward range [3..1] when target (1) is already selected -> deselect all in range
    const s3 = toggleRangeBranchSelection(visible, s2, 3, 1)
    expect(Array.from(s3)).toEqual(['b0'])
  })

  it('detects multiple remotes and non-default upstream display conditions', () => {
    const singleRemote = [
      makeBranch({ name: 'main', upstream: 'origin/main' }),
      makeBranch({ name: 'feat/local', upstream: 'origin/feat/remote-name' }),
      makeBranch({ name: 'feat/new', upstream: null }),
    ]
    expect(detectMultipleRemotes(singleRemote)).toBe(false)
    expect(hasNonDefaultUpstreamDisplay(singleRemote[0], false)).toBe(false)
    expect(hasNonDefaultUpstreamDisplay(singleRemote[1], false)).toBe(true)
    expect(hasNonDefaultUpstreamDisplay(singleRemote[2], false)).toBe(false)

    const multiRemote = [
      makeBranch({ name: 'main', upstream: 'origin/main' }),
      makeBranch({ name: 'mirror-main', upstream: 'mirror/mirror-main' }),
    ]
    expect(detectMultipleRemotes(multiRemote)).toBe(true)
    expect(hasNonDefaultUpstreamDisplay(multiRemote[0], true)).toBe(true)
  })

  it('formats single, multi-branch, and behind-warning summaries in zh-CN and en', () => {
    const empty = buildPushSelectionSummary([], zhT)
    expect(empty.primaryText).toBe('请至少选择一个要推送的本地分支')
    expect(empty.secondaryText).toBeNull()
    expect(empty.warning).toBeNull()

    const singleBehind = buildPushSelectionSummary(
      [makeBranch({ name: 'main', upstream: 'origin/main', ahead: 2, behind: 1 })],
      zhT,
    )
    expect(singleBehind.primaryText).toBe('main → origin/main')
    expect(singleBehind.secondaryText).toBe('领先 2 个提交')
    expect(singleBehind.warning).toBe(
      '分支「main」落后上游 1 个提交，直接推送可能被远端拒绝，建议先拉取。',
    )

    const multiMixed = buildPushSelectionSummary(
      [
        makeBranch({ name: 'main', upstream: 'origin/main', ahead: 3, behind: 2 }),
        makeBranch({ name: 'feat/a', upstream: 'origin/feat/a', ahead: 1, behind: 0 }),
        makeBranch({ name: 'feat/b', upstream: null }),
        makeBranch({ name: 'feat/c', upstream: 'origin/feat/c', ahead: 0, behind: 1 }),
        makeBranch({ name: 'feat/d', upstream: 'origin/feat/d', ahead: 1, behind: 4 }),
        makeBranch({ name: 'feat/e', upstream: 'origin/feat/e', ahead: 0, behind: 2 }),
      ],
      enT,
    )
    expect(multiMixed.primaryText).toBe('Push 6 branches')
    expect(multiMixed.secondaryText).toBe('5 ahead · 1 to publish')
    expect(multiMixed.warning).toBe(
      '4 selected branches are behind upstream (main, feat/c, feat/d, etc.); push may be rejected unless you pull first.',
    )

    const multiAllSyncedZh = buildPushSelectionSummary(
      [
        makeBranch({ name: 'main', upstream: 'origin/main', ahead: 0 }),
        makeBranch({ name: 'dev', upstream: 'origin/dev', ahead: 0 }),
      ],
      zhT,
    )
    expect(multiAllSyncedZh.primaryText).toBe('将推送 2 个分支')
    expect(multiAllSyncedZh.secondaryText).toBe('无待推送的提交')
    expect(multiAllSyncedZh.warning).toBeNull()

    const singleToDualZh = buildPushSelectionSummary(
      [makeBranch({ name: 'main', upstream: 'origin/main', ahead: 1 })],
      zhT,
      ['origin', 'github'],
    )
    expect(singleToDualZh.primaryText).toBe('main → origin · github')

    const singleToOverrideZh = buildPushSelectionSummary(
      [makeBranch({ name: 'main', upstream: 'origin/main', ahead: 1 })],
      zhT,
      ['github'],
    )
    expect(singleToOverrideZh.primaryText).toBe('main → github')

    const multiToDualEn = buildPushSelectionSummary(
      [
        makeBranch({ name: 'main', upstream: 'origin/main', ahead: 1 }),
        makeBranch({ name: 'dev', upstream: 'origin/dev', ahead: 2 }),
      ],
      enT,
      ['origin', 'github'],
    )
    expect(multiToDualEn.primaryText).toBe('Push 2 branches to origin · github')
  })

  it('parses, resolves, toggles, and serializes per-repo push remote preferences', () => {
    const remotes = [
      { name: 'origin', isDefault: true },
      { name: 'github', isDefault: false },
      { name: 'backup', isDefault: false },
    ]

    expect(resolveDefaultSelectedPushRemotes(remotes)).toEqual(['origin'])
    expect(resolveDefaultSelectedPushRemotes(remotes, ['deleted-remote'])).toEqual(['origin'])
    expect(
      resolveDefaultSelectedPushRemotes(remotes, ['github', 'origin', 'deleted-remote']),
    ).toEqual(['origin', 'github'])

    const added = togglePushRemoteSelection(remotes, ['origin'], 'github')
    expect(added).toEqual(['origin', 'github'])
    const removed = togglePushRemoteSelection(remotes, added, 'origin')
    expect(removed).toEqual(['github'])

    const serialized = serializePushRemotesMap({
      '/repos/demo': ['origin', 'github', 'origin'],
      '/repos/empty': [],
    })
    expect(parsePushRemotesMap(serialized)).toEqual({
      '/repos/demo': ['origin', 'github'],
    })
    expect(parsePushRemotesMap('not-json')).toEqual({})
    expect(parsePushRemotesMap('["invalid"]')).toEqual({})
  })

  it('persists per-repo pull strategies and builds pull command previews', () => {
    const serialized = serializePullStrategyMap({
      '/repos/a': 'rebase',
      '/repos/b': 'ff-only',
      '   ': 'merge',
    })
    expect(parsePullStrategyMap(serialized)).toEqual({
      '/repos/a': 'rebase',
      '/repos/b': 'ff-only',
    })
    expect(parsePullStrategyMap('{"/repos/bad":"invalid","/repos/ok":"merge"}')).toEqual({
      '/repos/ok': 'merge',
    })
    expect(parsePullStrategyMap('not-json')).toEqual({})

    expect(buildPullCommandPreview('merge', false)).toBe('git pull')
    expect(buildPullCommandPreview('merge', true)).toBe('git pull --autostash')
    expect(buildPullCommandPreview('rebase', false)).toBe('git pull --rebase')
    expect(buildPullCommandPreview('rebase', true)).toBe('git pull --rebase --autostash')
    expect(buildPullCommandPreview('ff-only', false)).toBe('git pull --ff-only')
    expect(buildPullCommandPreview('ff-only', true)).toBe('git pull --ff-only --autostash')
  })

  it('detects diverged branches and blocks force-with-lease on protected branches', () => {
    const main = makeBranch({ name: 'main', upstream: 'origin/main', ahead: 1, behind: 0 })
    const divergedFeat = makeBranch({
      name: 'feat/rebase',
      upstream: 'origin/feat/rebase',
      ahead: 3,
      behind: 2,
    })
    const cleanFeat = makeBranch({
      name: 'feat/clean',
      upstream: 'origin/feat/clean',
      ahead: 2,
      behind: 0,
    })

    expect(isBranchDiverged(main)).toBe(false)
    expect(isBranchDiverged(divergedFeat)).toBe(true)

    // Non-diverged selection hides force option completely
    const noDiverged = getForcePushGuardState({
      selectedBranches: [main, cleanFeat],
      forceWithLease: true,
    })
    expect(noDiverged.showForceOption).toBe(false)
    expect(noDiverged.effectiveForceWithLease).toBe(false)
    expect(noDiverged.blockedByProtected).toBe(false)

    // Diverged feature branch alone allows force-with-lease
    const featOnly = getForcePushGuardState({
      selectedBranches: [divergedFeat],
      forceWithLease: true,
    })
    expect(featOnly.showForceOption).toBe(true)
    expect(featOnly.effectiveForceWithLease).toBe(true)
    expect(featOnly.blockedByProtected).toBe(false)

    // Diverged feature + main with force-with-lease triggers protected branch block
    const mixedWithMain = getForcePushGuardState({
      selectedBranches: [main, divergedFeat],
      forceWithLease: true,
    })
    expect(mixedWithMain.showForceOption).toBe(true)
    expect(mixedWithMain.effectiveForceWithLease).toBe(true)
    expect(mixedWithMain.blockedByProtected).toBe(true)
    expect(mixedWithMain.protectedBranches.map((b) => b.name)).toEqual(['main'])

    // Single-branch fallback push guard
    const singleMainBlocked = getSinglePushForceGuardState({
      context: makeContext({ branch: 'main', ahead: 2, behind: 1 }),
      forceWithLease: true,
    })
    expect(singleMainBlocked.showForceOption).toBe(true)
    expect(singleMainBlocked.blockedByProtected).toBe(true)
    expect(singleMainBlocked.protectedName).toBe('main')

    const singleFeatOk = getSinglePushForceGuardState({
      context: makeContext({
        branch: 'feat/rebase',
        upstream: 'origin/feat/rebase',
        ahead: 2,
        behind: 1,
      }),
      forceWithLease: true,
    })
    expect(singleFeatOk.showForceOption).toBe(true)
    expect(singleFeatOk.effectiveForceWithLease).toBe(true)
    expect(singleFeatOk.blockedByProtected).toBe(false)
  })
})
