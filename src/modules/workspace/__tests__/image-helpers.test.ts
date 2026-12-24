import { describe, expect, it } from 'vitest'
import type { CommitFileChange, StashFileChange, StatusFile } from '@/lib/tauri'
import {
  computeFitScale,
  formatDimensionChange,
  formatImageBytes,
  formatSizeDelta,
  imageChangeBucket,
  imageFormatLabel,
  imageMimeType,
  isImagePath,
  isVectorImage,
  resolveCommitImageSources,
  resolveStashImageSources,
  resolveWorkingImageSources,
  stepIndex,
} from '../image-helpers'

function statusFile(overrides: Partial<StatusFile>): StatusFile {
  return {
    path: 'assets/icon.png',
    origPath: null,
    status: 'M',
    staged: false,
    headOid: 'h1',
    indexOid: 'i1',
    worktreeStamp: 'w1',
    ...overrides,
  }
}

describe('image-helpers', () => {
  it('detects image paths case-insensitively', () => {
    expect(isImagePath('assets/Logo.PNG')).toBe(true)
    expect(isImagePath('素材/图标 icon.webp')).toBe(true)
    expect(isImagePath('src/App.tsx')).toBe(false)
    expect(isImagePath('assets/.png')).toBe(false)
    expect(isImagePath('png')).toBe(false)
    expect(isVectorImage('a/b.svg')).toBe(true)
    expect(imageMimeType('a.JPG')).toBe('image/jpeg')
    expect(imageMimeType('a.txt')).toBe('application/octet-stream')
    expect(imageFormatLabel('a/b.jpeg')).toBe('JPEG')
  })

  it('resolves working tree sources for staged, unstaged, untracked and deleted files', () => {
    expect(resolveWorkingImageSources(statusFile({ path: 'src/a.ts' }))).toBeNull()
    expect(resolveWorkingImageSources(statusFile({ status: 'U' }))).toBeNull()

    expect(resolveWorkingImageSources(statusFile({}))).toEqual({
      before: { kind: 'index', path: 'assets/icon.png', contentKey: 'i1' },
      after: { kind: 'worktree', path: 'assets/icon.png', contentKey: 'w1' },
    })

    expect(
      resolveWorkingImageSources(
        statusFile({ staged: true, status: 'R', origPath: 'assets/old.png' }),
      ),
    ).toEqual({
      before: { kind: 'head', path: 'assets/old.png', contentKey: 'h1' },
      after: { kind: 'index', path: 'assets/icon.png', contentKey: 'i1' },
    })

    expect(resolveWorkingImageSources(statusFile({ staged: true, status: 'A' }))?.before).toBeNull()
    expect(resolveWorkingImageSources(statusFile({ staged: true, status: 'D' }))?.after).toBeNull()
    expect(resolveWorkingImageSources(statusFile({ status: 'D' }))).toEqual({
      before: { kind: 'index', path: 'assets/icon.png', contentKey: 'i1' },
      after: null,
    })
    expect(
      resolveWorkingImageSources(statusFile({ status: '?', headOid: null, indexOid: null })),
    ).toEqual({
      before: null,
      after: { kind: 'worktree', path: 'assets/icon.png', contentKey: 'w1' },
    })
    expect(
      resolveWorkingImageSources(statusFile({ worktreeStamp: null }))?.after?.contentKey,
    ).toBe('')
  })

  it('resolves commit sources against the first parent', () => {
    const file = (status: string, origPath: string | null = null): CommitFileChange => ({
      path: 'img/new.png',
      origPath,
      status,
      additions: null,
      deletions: null,
    })
    expect(resolveCommitImageSources(file('M'), 'abc1234')).toEqual({
      before: { kind: 'parent', path: 'img/new.png', hash: 'abc1234', contentKey: 'abc1234' },
      after: { kind: 'commit', path: 'img/new.png', hash: 'abc1234', contentKey: 'abc1234' },
    })
    expect(resolveCommitImageSources(file('R', 'img/old.png'), 'abc1234')?.before?.path).toBe(
      'img/old.png',
    )
    expect(resolveCommitImageSources(file('A'), 'abc1234')?.before).toBeNull()
    expect(resolveCommitImageSources(file('D'), 'abc1234')?.after).toBeNull()
    expect(
      resolveCommitImageSources(
        { path: 'README.md', origPath: null, status: 'M', additions: 1, deletions: 0 },
        'abc1234',
      ),
    ).toBeNull()
  })

  it('resolves stash sources for tracked modifications, renames, additions, deletions and untracked files', () => {
    const stashFile = (overrides: Partial<StashFileChange>): StashFileChange => ({
      path: 'img/shot.png',
      origPath: null,
      status: 'M',
      additions: null,
      deletions: null,
      isUntracked: false,
      ...overrides,
    })

    expect(resolveStashImageSources(stashFile({}), 'stash@{0}', 'hash123')).toEqual({
      before: { kind: 'stash-parent', path: 'img/shot.png', hash: 'stash@{0}', contentKey: 'hash123' },
      after: { kind: 'stash', path: 'img/shot.png', hash: 'stash@{0}', contentKey: 'hash123' },
    })
    expect(
      resolveStashImageSources(stashFile({ status: 'R', origPath: 'img/old.png' }), 'stash@{1}', 'h2')
        ?.before,
    ).toEqual({
      kind: 'stash-parent',
      path: 'img/old.png',
      hash: 'stash@{1}',
      contentKey: 'h2',
    })
    expect(resolveStashImageSources(stashFile({ status: 'A' }), 'stash@{0}', 'h3')?.before).toBeNull()
    expect(resolveStashImageSources(stashFile({ status: 'D' }), 'stash@{0}', 'h4')?.after).toBeNull()
    expect(
      resolveStashImageSources(stashFile({ status: '?', isUntracked: true }), 'stash@{0}', ''),
    ).toEqual({
      before: null,
      after: {
        kind: 'stash-untracked',
        path: 'img/shot.png',
        hash: 'stash@{0}',
        contentKey: 'stash@{0}',
      },
    })
    expect(
      resolveStashImageSources(stashFile({ path: 'src/index.ts' }), 'stash@{0}', 'h5'),
    ).toBeNull()
  })

  it('buckets statuses for gallery filters', () => {
    expect(imageChangeBucket('A')).toBe('added')
    expect(imageChangeBucket('?')).toBe('added')
    expect(imageChangeBucket('D')).toBe('deleted')
    expect(imageChangeBucket('M')).toBe('modified')
    expect(imageChangeBucket('R')).toBe('modified')
  })

  it('computes a shared fit scale with an upscale cap', () => {
    expect(computeFitScale([{ width: 1000, height: 500 }], 500, 500)).toBe(0.5)
    expect(
      computeFitScale(
        [
          { width: 480, height: 120 },
          { width: 560, height: 140 },
        ],
        280,
        280,
      ),
    ).toBe(0.5)
    expect(computeFitScale([{ width: 24, height: 24 }], 800, 800)).toBe(8)
    expect(computeFitScale([null, { width: 0, height: 0 }], 800, 800)).toBe(1)
    expect(computeFitScale([{ width: 100, height: 100 }], 0, 0)).toBe(0.01)
  })

  it('formats sizes, deltas, dimensions and wraps navigation', () => {
    expect(formatImageBytes(512)).toBe('512 B')
    expect(formatImageBytes(186_778)).toBe('182.4 KB')
    expect(formatImageBytes(3 * 1024 * 1024)).toBe('3.0 MB')
    expect(formatSizeDelta(186_778, 98_406)).toBe('−47.3%')
    expect(formatSizeDelta(100, 128)).toBe('+28%')
    expect(formatSizeDelta(100, 100)).toBe('±0%')
    expect(formatSizeDelta(0, 100)).toBe('')
    expect(
      formatDimensionChange({ width: 480, height: 120 }, { width: 560, height: 140 }),
    ).toBe('480×120 → 560×140')
    expect(formatDimensionChange({ width: 24, height: 24 }, { width: 24, height: 24 })).toBe(
      '24×24',
    )
    expect(formatDimensionChange(null, { width: 64, height: 32 })).toBe('64×32')
    expect(formatDimensionChange(null, null)).toBe('')
    expect(stepIndex(0, -1, 3)).toBe(2)
    expect(stepIndex(2, 1, 3)).toBe(0)
    expect(stepIndex(0, 1, 0)).toBe(-1)
  })
})
