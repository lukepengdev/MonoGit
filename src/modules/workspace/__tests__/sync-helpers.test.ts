import { describe, expect, it } from 'vitest'
import { tForLocale } from '@/lib/i18n'
import {
  buildSyncConfirmContent,
  buildSyncTooltip,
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
