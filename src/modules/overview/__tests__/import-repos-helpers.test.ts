import { describe, expect, it } from 'vitest'
import type { DiscoveredRepo } from '@/lib/tauri'
import {
  buildBatchImportItems,
  buildImportBuckets,
  computeDefaultImportSelection,
  filterImportItems,
  formatCompactImportRemote,
  formatCompactRepoPath,
  partitionImportItems,
} from '../import-repos-helpers'

function makeDiscovered(
  name: string,
  overrides: Partial<DiscoveredRepo> = {},
): DiscoveredRepo {
  return {
    path: `/Users/alice/Projects/${name}`,
    name,
    branch: 'main',
    primaryRemoteName: 'origin',
    primaryRemoteUrl: `https://github.com/acme/${name}.git`,
    hasRemote: true,
    sourceGroup: null,
    status: 'available',
    existingRepoId: null,
    ...overrides,
  }
}

describe('computeDefaultImportSelection', () => {
  it('selects only available repositories that have a remote configured', () => {
    const items = [
      makeDiscovered('with-remote'),
      makeDiscovered('local-only', {
        primaryRemoteName: null,
        primaryRemoteUrl: null,
        hasRemote: false,
      }),
      makeDiscovered('already-added', {
        status: 'already-added',
        existingRepoId: 'repo-1',
      }),
      makeDiscovered('missing', {
        status: 'missing',
        hasRemote: false,
        primaryRemoteName: null,
        primaryRemoteUrl: null,
      }),
      makeDiscovered('not-git', {
        status: 'not-git',
        hasRemote: false,
        primaryRemoteName: null,
        primaryRemoteUrl: null,
      }),
    ]

    const selected = computeDefaultImportSelection(items)
    expect(Array.from(selected)).toEqual(['/Users/alice/Projects/with-remote'])
  })
})

describe('filterImportItems & partitionImportItems', () => {
  const items = [
    makeDiscovered('web-app', {
      branch: 'develop',
      sourceGroup: 'Work / Frontend',
      primaryRemoteUrl: 'git@github.com:acme/web-app.git',
    }),
    makeDiscovered('sandbox', {
      hasRemote: false,
      primaryRemoteName: null,
      primaryRemoteUrl: null,
      sourceGroup: 'Personal',
    }),
    makeDiscovered('ghost', {
      status: 'missing',
      hasRemote: false,
      primaryRemoteName: null,
      primaryRemoteUrl: null,
    }),
  ]

  it('filters by query tokens across name, branch, remote, path, and group', () => {
    expect(filterImportItems(items, 'frontend develop', 'all').map((i) => i.name)).toEqual([
      'web-app',
    ])
    expect(filterImportItems(items, '', 'with-remote').map((i) => i.name)).toEqual(['web-app'])
    expect(filterImportItems(items, 'sandbox', 'with-remote')).toEqual([])
  })

  it('separates regular rows from missing/not-git rows', () => {
    const { regular, unavailable } = partitionImportItems(items)
    expect(regular.map((i) => i.name)).toEqual(['web-app', 'sandbox'])
    expect(unavailable.map((i) => i.name)).toEqual(['ghost'])
  })
})

describe('buildImportBuckets', () => {
  const items = [
    makeDiscovered('a', { sourceGroup: 'Work / iOS' }),
    makeDiscovered('b', { sourceGroup: null }),
    makeDiscovered('c', { sourceGroup: 'Work / iOS' }),
    makeDiscovered('d', { sourceGroup: 'Tools' }),
  ]

  it('groups by sourceGroup in discovery order when preserveGroups is true', () => {
    const buckets = buildImportBuckets(items, true, '未分组')
    expect(buckets.map((b) => [b.label, b.items.map((i) => i.name)])).toEqual([
      ['Work / iOS', ['a', 'c']],
      ['未分组', ['b']],
      ['Tools', ['d']],
    ])
  })

  it('flattens into a single bucket when preserveGroups is false', () => {
    const buckets = buildImportBuckets(items, false, '未分组')
    expect(buckets).toHaveLength(1)
    expect(buckets[0].items.map((i) => i.name)).toEqual(['a', 'b', 'c', 'd'])
  })
})

describe('formatCompactRepoPath & formatCompactImportRemote', () => {
  it('formats relative paths under scanned root and shortens home dir otherwise', () => {
    expect(formatCompactRepoPath('/Users/alice/Projects', '/Users/alice/Projects')).toBe('.')
    expect(
      formatCompactRepoPath('/Users/alice/Projects/team/app', '/Users/alice/Projects/'),
    ).toBe('team/app')
    expect(formatCompactRepoPath('/Users/alice/Code/monogit')).toBe('~/Code/monogit')
    expect(formatCompactRepoPath('/opt/repos/service')).toBe('/opt/repos/service')
  })

  it('extracts concise host/repo display from remote URLs', () => {
    expect(formatCompactImportRemote('https://github.com/acme/monogit.git')).toBe(
      'github.com/acme/monogit',
    )
    expect(formatCompactImportRemote('git@gitlab.com:team/core/api.git')).toBe(
      'gitlab.com/team/core/api',
    )
    expect(formatCompactImportRemote(null)).toBeNull()
  })
})

describe('buildBatchImportItems', () => {
  const items = [
    makeDiscovered('ios-app', { sourceGroup: 'Work / Mobile' }),
    makeDiscovered('cli-tool', { sourceGroup: null }),
    makeDiscovered('already', { status: 'already-added', existingRepoId: 'r-1' }),
  ]
  const selected = new Set(items.map((i) => i.path))

  it('preserves SourceTree group names when enabled', () => {
    expect(
      buildBatchImportItems({
        source: 'sourcetree',
        items,
        selectedPaths: selected,
        preserveSourceTreeGroups: true,
        groupTarget: { kind: 'existing', groupId: 'g1' },
      }),
    ).toEqual([
      {
        path: '/Users/alice/Projects/ios-app',
        name: 'ios-app',
        groupId: null,
        groupName: 'Work / Mobile',
      },
      {
        path: '/Users/alice/Projects/cli-tool',
        name: 'cli-tool',
        groupId: null,
        groupName: null,
      },
    ])
  })

  it('applies existing or new group target for folder scan or ungrouped SourceTree mode', () => {
    expect(
      buildBatchImportItems({
        source: 'folder',
        items,
        selectedPaths: selected,
        preserveSourceTreeGroups: true,
        groupTarget: { kind: 'existing', groupId: 'g1' },
      }),
    ).toEqual([
      {
        path: '/Users/alice/Projects/ios-app',
        name: 'ios-app',
        groupId: 'g1',
        groupName: null,
      },
      {
        path: '/Users/alice/Projects/cli-tool',
        name: 'cli-tool',
        groupId: 'g1',
        groupName: null,
      },
    ])

    expect(
      buildBatchImportItems({
        source: 'sourcetree',
        items,
        selectedPaths: selected,
        preserveSourceTreeGroups: false,
        groupTarget: { kind: 'new', groupName: '  Migrated  ' },
      }),
    ).toEqual([
      {
        path: '/Users/alice/Projects/ios-app',
        name: 'ios-app',
        groupId: null,
        groupName: 'Migrated',
      },
      {
        path: '/Users/alice/Projects/cli-tool',
        name: 'cli-tool',
        groupId: null,
        groupName: 'Migrated',
      },
    ])
  })
})
