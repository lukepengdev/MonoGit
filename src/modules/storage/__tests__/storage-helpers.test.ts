import { describe, expect, it } from 'vitest'
import {
  formatStorageBytes,
  type CacheCleanResult,
  type CacheEntryItem,
  type GitGcResult,
  type OverviewCacheScanResult,
  type PrunableWorktreeItem,
  type RepoCacheScanResult,
} from '@/lib/cache-api'
import { tForLocale } from '@/lib/i18n/locales'
import {
  STORAGE_DORMANT_SECONDS,
  STORAGE_LARGE_REPO_BYTES,
  buildCleanConfirmDescription,
  buildCleanResultToast,
  buildGitGcToast,
  collectOverviewStaleItems,
  computeOverviewStorageStats,
  computeStorageBarSegments,
  countStorageRepoFilters,
  filterAndSortRepoCaches,
  getRepoBuildCacheBytes,
  getRepoBuildCacheItems,
  groupItemsByWorktree,
  isRepoCleanableInOverview,
  isRepoDormant,
  selectSafeTargets,
  summarizeCleanSelection,
  summarizeStaleSelection,
} from '../storage-helpers'

const NOW_SEC = 1_760_000_000

function makeEntry(patch: Partial<CacheEntryItem> = {}): CacheEntryItem {
  const absPath = patch.absPath ?? '/repos/demo/target'
  const repoPath = patch.repoPath !== undefined ? patch.repoPath : '/repos/demo'
  return {
    id: patch.id ?? absPath,
    repoPath,
    worktreePath: patch.worktreePath !== undefined ? patch.worktreePath : repoPath,
    worktreeLabel: patch.worktreeLabel !== undefined ? patch.worktreeLabel : 'main',
    isLinkedWorktree: patch.isLinkedWorktree ?? false,
    absPath,
    displayPath: patch.displayPath ?? 'target',
    ruleId: patch.ruleId ?? 'rust-target',
    ecosystem: patch.ecosystem ?? 'rust',
    tier: patch.tier ?? 'build-artifact',
    logicalBytes: patch.logicalBytes ?? 1_000,
    diskBytes: patch.diskBytes ?? 1_000,
    reclaimableBytes: patch.reclaimableBytes ?? 1_000,
    sharedHardlinkBytes: patch.sharedHardlinkBytes ?? 0,
    hasSharedHardlinks: patch.hasSharedHardlinks ?? false,
    unignoredWarning: patch.unignoredWarning ?? false,
    rebuildHint: patch.rebuildHint ?? 'cargo build',
    fileCount: patch.fileCount ?? 10,
  }
}

function makeRepo(patch: Partial<RepoCacheScanResult> = {}): RepoCacheScanResult {
  const repoPath = patch.repoPath ?? '/repos/demo'
  const repoName = patch.repoName ?? 'demo'
  return {
    repoPath,
    repoName,
    lastCommitAt: patch.lastCommitAt !== undefined ? patch.lastCommitAt : NOW_SEC - 3600,
    totalDiskBytes: patch.totalDiskBytes ?? 10_000,
    gitDirBytes: patch.gitDirBytes ?? 1_000,
    sourceBytes: patch.sourceBytes ?? 4_000,
    buildReclaimableBytes: patch.buildReclaimableBytes ?? 3_000,
    externalReclaimableBytes: patch.externalReclaimableBytes ?? 1_000,
    dependencyReclaimableBytes: patch.dependencyReclaimableBytes ?? 1_000,
    totalReclaimableBytes: patch.totalReclaimableBytes ?? 5_000,
    totalLogicalBytes: patch.totalLogicalBytes ?? 5_000,
    worktreeCount: patch.worktreeCount ?? 1,
    hasActiveRun: patch.hasActiveRun ?? false,
    items: patch.items ?? [],
    prunableWorktrees: patch.prunableWorktrees ?? [],
    scannedAt: patch.scannedAt ?? NOW_SEC,
    elapsedMs: patch.elapsedMs ?? 25,
    error: patch.error !== undefined ? patch.error : null,
  }
}

describe('formatStorageBytes', () => {
  it('formats zero, bytes, KB, MB, and GB to contract precision', () => {
    expect(formatStorageBytes(0)).toBe('0 B')
    expect(formatStorageBytes(-10)).toBe('0 B')
    expect(formatStorageBytes(Number.NaN)).toBe('0 B')
    expect(formatStorageBytes(512)).toBe('512 B')
    expect(formatStorageBytes(Math.round(12.4 * 1024))).toBe('12.4 KB')
    expect(formatStorageBytes(Math.round(340.5 * 1024 * 1024))).toBe('340.5 MB')
    expect(formatStorageBytes(Math.round(3.82 * 1024 * 1024 * 1024))).toBe('3.82 GB')
  })
})

describe('isRepoDormant', () => {
  it('detects dormancy based on lastCommitAt > 30 days', () => {
    expect(
      isRepoDormant(
        makeRepo({ lastCommitAt: NOW_SEC - STORAGE_DORMANT_SECONDS - 1 }),
        NOW_SEC,
      ),
    ).toBe(true)

    expect(
      isRepoDormant(
        makeRepo({ lastCommitAt: NOW_SEC - STORAGE_DORMANT_SECONDS }),
        NOW_SEC,
      ),
    ).toBe(false)

    expect(
      isRepoDormant(makeRepo({ lastCommitAt: NOW_SEC - 86_400 }), NOW_SEC),
    ).toBe(false)
  })

  it('falls back to lastOpenedMs when lastCommitAt is null', () => {
    const oldOpenedMs = (NOW_SEC - STORAGE_DORMANT_SECONDS - 60) * 1000
    const recentOpenedMs = (NOW_SEC - 5 * 86_400) * 1000

    expect(
      isRepoDormant(makeRepo({ lastCommitAt: null }), NOW_SEC, oldOpenedMs),
    ).toBe(true)

    expect(
      isRepoDormant(makeRepo({ lastCommitAt: null }), NOW_SEC, recentOpenedMs),
    ).toBe(false)

    expect(isRepoDormant(makeRepo({ lastCommitAt: null }), NOW_SEC)).toBe(false)
    expect(isRepoDormant(makeRepo({ lastCommitAt: null }), NOW_SEC, 0)).toBe(false)
  })
})

describe('filterAndSortRepoCaches', () => {
  const alpha = makeRepo({
    repoPath: '/work/alpha',
    repoName: 'Alpha',
    lastCommitAt: NOW_SEC - 5 * 86_400,
    buildReclaimableBytes: 500_000,
    externalReclaimableBytes: 0,
    dependencyReclaimableBytes: 0,
    totalReclaimableBytes: 500_000,
  })
  const beta = makeRepo({
    repoPath: '/work/beta-core',
    repoName: 'Beta',
    lastCommitAt: NOW_SEC - 45 * 86_400,
    buildReclaimableBytes: STORAGE_LARGE_REPO_BYTES,
    externalReclaimableBytes: 0,
    dependencyReclaimableBytes: 0,
    totalReclaimableBytes: STORAGE_LARGE_REPO_BYTES,
  })
  const gamma = makeRepo({
    repoPath: '/work/gamma',
    repoName: 'Gamma',
    lastCommitAt: null,
    buildReclaimableBytes: STORAGE_LARGE_REPO_BYTES - 1,
    externalReclaimableBytes: 0,
    dependencyReclaimableBytes: 0,
    totalReclaimableBytes: STORAGE_LARGE_REPO_BYTES - 1,
  })
  const delta = makeRepo({
    repoPath: '/work/delta',
    repoName: 'Delta',
    lastCommitAt: NOW_SEC - 2 * 86_400,
    buildReclaimableBytes: STORAGE_LARGE_REPO_BYTES - 500,
    externalReclaimableBytes: 500,
    dependencyReclaimableBytes: 0,
    totalReclaimableBytes: STORAGE_LARGE_REPO_BYTES,
  })
  const depsOnly = makeRepo({
    repoPath: '/work/deps-only',
    repoName: 'DepsOnly',
    lastCommitAt: NOW_SEC - 60 * 86_400,
    buildReclaimableBytes: 0,
    externalReclaimableBytes: 0,
    dependencyReclaimableBytes: 2 * STORAGE_LARGE_REPO_BYTES,
    totalReclaimableBytes: 2 * STORAGE_LARGE_REPO_BYTES,
  })
  const zeroCache = makeRepo({
    repoPath: '/work/zero',
    repoName: 'Zero',
    lastCommitAt: NOW_SEC - 60 * 86_400,
    buildReclaimableBytes: 0,
    externalReclaimableBytes: 0,
    dependencyReclaimableBytes: 0,
    totalReclaimableBytes: 0,
  })
  const broken = makeRepo({
    repoPath: '/work/broken',
    repoName: 'Broken',
    buildReclaimableBytes: 500_000,
    externalReclaimableBytes: 0,
    error: 'missing dir',
  })

  const lastOpenedMap: Record<string, number> = {
    [gamma.repoPath]: (NOW_SEC - 40 * 86_400) * 1000,
  }

  it('hides zero-build, dependency-only, and errored repos and sorts by build cache descending', () => {
    const input = [gamma, depsOnly, alpha, zeroCache, delta, broken, beta]
    const result = filterAndSortRepoCaches(input, '', 'all', lastOpenedMap, NOW_SEC)
    expect(result.map((r) => r.repoName)).toEqual(['Beta', 'Delta', 'Gamma', 'Alpha'])
    expect(input.map((r) => r.repoName)).toEqual([
      'Gamma',
      'DepsOnly',
      'Alpha',
      'Zero',
      'Delta',
      'Broken',
      'Beta',
    ])
    expect(isRepoCleanableInOverview(depsOnly)).toBe(false)
    expect(isRepoCleanableInOverview(zeroCache)).toBe(false)
    expect(isRepoCleanableInOverview(broken)).toBe(false)
    expect(getRepoBuildCacheBytes(delta)).toBe(STORAGE_LARGE_REPO_BYTES)
  })

  it('filters by query against repoName and repoPath case-insensitively', () => {
    const byName = filterAndSortRepoCaches(
      [alpha, beta, gamma],
      '  ALP ',
      'all',
      lastOpenedMap,
      NOW_SEC,
    )
    expect(byName.map((r) => r.repoName)).toEqual(['Alpha'])

    const byPath = filterAndSortRepoCaches(
      [alpha, beta, gamma],
      'beta-core',
      'all',
      lastOpenedMap,
      NOW_SEC,
    )
    expect(byPath.map((r) => r.repoName)).toEqual(['Beta'])
  })

  it('filters stale and large cleanable repositories accurately by build cache bytes', () => {
    const stale = filterAndSortRepoCaches(
      [alpha, beta, gamma, delta, depsOnly, zeroCache],
      '',
      'stale',
      lastOpenedMap,
      NOW_SEC,
    )
    expect(stale.map((r) => r.repoName)).toEqual(['Beta', 'Gamma'])

    const large = filterAndSortRepoCaches(
      [alpha, beta, gamma, delta, depsOnly, zeroCache],
      '',
      'large',
      lastOpenedMap,
      NOW_SEC,
    )
    expect(large.map((r) => r.repoName)).toEqual(['Beta', 'Delta'])

    expect(
      countStorageRepoFilters(
        [alpha, beta, gamma, delta, depsOnly, zeroCache, broken],
        lastOpenedMap,
        NOW_SEC,
      ),
    ).toEqual({
      all: 4,
      stale: 2,
      large: 2,
    })
  })
})

describe('selectSafeTargets & build cache filtering', () => {
  const buildOk = makeEntry({
    id: 'build-ok',
    repoPath: '/repos/one',
    absPath: '/repos/one/target',
    tier: 'build-artifact',
    unignoredWarning: false,
    reclaimableBytes: 2048,
  })
  const externalOk = makeEntry({
    id: 'ext-ok',
    repoPath: '/repos/one',
    worktreePath: null,
    absPath: '/Users/me/Library/Developer/Xcode/DerivedData/One-abc',
    tier: 'external-attributed',
    unignoredWarning: false,
    reclaimableBytes: 1024,
  })
  const zeroBuild = makeEntry({
    id: 'build-zero',
    repoPath: '/repos/one',
    absPath: '/repos/one/dist',
    tier: 'build-artifact',
    reclaimableBytes: 0,
  })
  const depsOk = makeEntry({
    id: 'deps-ok',
    repoPath: '/repos/one',
    absPath: '/repos/one/node_modules',
    tier: 'dependency',
    unignoredWarning: false,
  })
  const unignoredBuild = makeEntry({
    id: 'build-unignored',
    repoPath: '/repos/one',
    absPath: '/repos/one/build',
    tier: 'build-artifact',
    unignoredWarning: true,
  })
  const activeRunBuild = makeEntry({
    id: 'active-build',
    repoPath: '/repos/running',
    absPath: '/repos/running/target',
    tier: 'build-artifact',
    unignoredWarning: false,
  })
  const unselectedBuild = makeEntry({
    id: 'other-build',
    repoPath: '/repos/other',
    absPath: '/repos/other/dist',
    tier: 'build-artifact',
    unignoredWarning: false,
  })

  const repoOne = makeRepo({
    repoPath: '/repos/one',
    repoName: 'one',
    hasActiveRun: false,
    items: [buildOk, externalOk, zeroBuild, depsOk, unignoredBuild],
  })
  const repoRunning = makeRepo({
    repoPath: '/repos/running',
    repoName: 'running',
    hasActiveRun: true,
    items: [activeRunBuild],
  })
  const repoOther = makeRepo({
    repoPath: '/repos/other',
    repoName: 'other',
    hasActiveRun: false,
    items: [unselectedBuild],
  })

  it('selects only build-artifact & external-attributed non-unignored targets from non-running selected repos', () => {
    const targets = selectSafeTargets(
      [repoOne, repoRunning, repoOther],
      new Set(['/repos/one', '/repos/running']),
    )
    expect(targets).toEqual([
      {
        absPath: '/repos/one/target',
        repoPath: '/repos/one',
        worktreePath: '/repos/one',
        tier: 'build-artifact',
      },
      {
        absPath: '/Users/me/Library/Developer/Xcode/DerivedData/One-abc',
        repoPath: '/repos/one',
        worktreePath: null,
        tier: 'external-attributed',
      },
    ])
  })

  it('filters overview build items to exclude dependencies and 0-byte items', () => {
    expect(getRepoBuildCacheItems(repoOne).map((i) => i.id)).toEqual([
      'build-ok',
      'ext-ok',
      'build-unignored',
    ])
  })
})

describe('computeStorageBarSegments', () => {
  it('computes exact proportional percentages summing to <= 100%', () => {
    const segments = computeStorageBarSegments({
      totalDiskBytes: 1000,
      sourceBytes: 400,
      gitDirBytes: 100,
      buildReclaimableBytes: 250,
      externalReclaimableBytes: 150,
      dependencyReclaimableBytes: 100,
    })

    expect(segments).toEqual({
      sourcePct: 40,
      gitDirPct: 10,
      buildPct: 25,
      externalPct: 15,
      dependencyPct: 10,
      totalBytes: 1000,
    })
  })

  it('handles prime / repeating divisions without exceeding 100%', () => {
    const segments = computeStorageBarSegments({
      totalDiskBytes: 3,
      sourceBytes: 1,
      gitDirBytes: 1,
      buildReclaimableBytes: 1,
      externalReclaimableBytes: 0,
      dependencyReclaimableBytes: 0,
    })
    const sum =
      segments.sourcePct +
      segments.gitDirPct +
      segments.buildPct +
      segments.externalPct +
      segments.dependencyPct
    expect(sum).toBeGreaterThan(99.99)
    expect(sum).toBeLessThanOrEqual(100)
  })

  it('uses max(totalDiskBytes, partSum) when external caches exceed local totalDiskBytes', () => {
    const segments = computeStorageBarSegments({
      totalDiskBytes: 500,
      sourceBytes: 300,
      gitDirBytes: 200,
      buildReclaimableBytes: 0,
      externalReclaimableBytes: 500,
      dependencyReclaimableBytes: 0,
    })
    expect(segments.totalBytes).toBe(1000)
    expect(segments.sourcePct).toBe(30)
    expect(segments.gitDirPct).toBe(20)
    expect(segments.externalPct).toBe(50)
  })

  it('returns zero segments when all sizes are zero', () => {
    expect(
      computeStorageBarSegments({
        totalDiskBytes: 0,
        sourceBytes: 0,
        gitDirBytes: 0,
        buildReclaimableBytes: 0,
        externalReclaimableBytes: 0,
        dependencyReclaimableBytes: 0,
      }),
    ).toEqual({
      sourcePct: 0,
      gitDirPct: 0,
      buildPct: 0,
      externalPct: 0,
      dependencyPct: 0,
      totalBytes: 0,
    })
  })
})

describe('grouping, KPI aggregation, and confirmation descriptions', () => {
  it('groups items by worktree with main worktree first and linked worktrees after', () => {
    const linked = makeEntry({
      id: 'linked',
      worktreePath: '/repos/demo-wt-feat',
      worktreeLabel: 'feat/ui',
      isLinkedWorktree: true,
      absPath: '/repos/demo-wt-feat/target',
      reclaimableBytes: 500,
    })
    const mainDeps = makeEntry({
      id: 'main-deps',
      worktreePath: '/repos/demo',
      worktreeLabel: 'main',
      isLinkedWorktree: false,
      absPath: '/repos/demo/node_modules',
      tier: 'dependency',
      reclaimableBytes: 900,
    })
    const mainBuild = makeEntry({
      id: 'main-build',
      worktreePath: '/repos/demo',
      worktreeLabel: 'main',
      isLinkedWorktree: false,
      absPath: '/repos/demo/dist',
      tier: 'build-artifact',
      reclaimableBytes: 200,
    })

    const groups = groupItemsByWorktree([linked, mainDeps, mainBuild])
    expect(groups).toHaveLength(2)
    expect(groups[0].isLinkedWorktree).toBe(false)
    expect(groups[0].items.map((i) => i.id)).toEqual(['main-build', 'main-deps'])
    expect(groups[0].totalReclaimableBytes).toBe(1100)
    expect(groups[1].isLinkedWorktree).toBe(true)
    expect(groups[1].worktreeLabel).toBe('feat/ui')
  })

  it('aggregates lightweight overview KPI stats and unifies stale worktrees & orphan caches', () => {
    const wt1: PrunableWorktreeItem = {
      id: 'wt-1',
      repoPath: '/r/old',
      repoName: 'old',
      worktreePath: '/tmp/wt-1',
      worktreeLabel: 'wt-1',
      branch: 'feat/a',
      agent: 'codex',
      pruneReason: 'gitdir file points to non-existent location',
    }
    const wt2: PrunableWorktreeItem = {
      id: 'wt-2',
      repoPath: '/r/old',
      repoName: 'old',
      worktreePath: '/tmp/wt-2',
      worktreeLabel: 'wt-2',
      branch: null,
      agent: 'linked',
      pruneReason: null,
    }

    const overview: OverviewCacheScanResult = {
      repos: [
        makeRepo({
          repoPath: '/r/old',
          lastCommitAt: NOW_SEC - 40 * 86_400,
          buildReclaimableBytes: 500,
          externalReclaimableBytes: 200,
          dependencyReclaimableBytes: 9_000,
          totalReclaimableBytes: 9_700,
        }),
        makeRepo({
          repoPath: '/r/fresh',
          lastCommitAt: NOW_SEC - 100,
          buildReclaimableBytes: 100,
          externalReclaimableBytes: 50,
          dependencyReclaimableBytes: 0,
          totalReclaimableBytes: 150,
        }),
        makeRepo({
          repoPath: '/r/deps-only-dormant',
          lastCommitAt: NOW_SEC - 60 * 86_400,
          buildReclaimableBytes: 0,
          externalReclaimableBytes: 0,
          dependencyReclaimableBytes: 2_000,
          totalReclaimableBytes: 2_000,
        }),
      ],
      orphanDerivedData: [
        {
          id: 'dd-1',
          absPath: '/Users/me/Library/Developer/Xcode/DerivedData/Gone-1',
          dirName: 'Gone-1',
          workspacePath: '/gone/Gone.xcodeproj',
          diskBytes: 400,
          reclaimableBytes: 400,
          fileCount: 12,
          lastModifiedAt: NOW_SEC,
        },
      ],
      orphanRunnerCaches: [
        {
          id: 'rc-1',
          absPath: '/Users/me/Library/Application Support/run-cache/cargo/gone-2',
          dirName: 'gone-2',
          category: 'cargo',
          diskBytes: 800,
          reclaimableBytes: 800,
          fileCount: 20,
          lastModifiedAt: NOW_SEC,
        },
      ],
      prunableWorktrees: [wt1, wt2],
      totalBuildReclaimableBytes: 600,
      totalExternalReclaimableBytes: 250,
      totalDependencyReclaimableBytes: 11_000,
      totalOrphanBytes: 1_200,
      totalGitDirBytes: 100,
      scannedAt: NOW_SEC,
      elapsedMs: 12,
      cancelled: false,
    }

    const stats = computeOverviewStorageStats(overview, {}, NOW_SEC)
    expect(stats).toEqual({
      buildReclaimableBytes: 850,
      cleanableRepoCount: 2,
      dormantReclaimableBytes: 700,
      dormantRepoCount: 1,
      orphanCacheBytes: 1200,
      orphanCacheCount: 2,
      prunableWorktreeCount: 2,
    })

    const staleItems = collectOverviewStaleItems(overview)
    expect(staleItems.map((item) => item.id)).toEqual(['wt-1', 'wt-2', 'rc-1', 'dd-1'])

    const summary = summarizeStaleSelection([staleItems[0], staleItems[2]], overview.prunableWorktrees)
    expect(summary).toEqual({
      pruneRepoPaths: ['/r/old'],
      effectivePruneCount: 2,
      cacheTargets: [
        {
          absPath: '/Users/me/Library/Application Support/run-cache/cargo/gone-2',
          repoPath: null,
          worktreePath: null,
          tier: 'external-attributed',
        },
      ],
      cacheCount: 1,
      estimatedFreedBytes: 800,
    })
  })

  it('summarizes clean selection with hardlink, dependency, and unignored notices', () => {
    const items = [
      makeEntry({
        id: '1',
        absPath: '/r/node_modules',
        tier: 'dependency',
        reclaimableBytes: 1024,
        sharedHardlinkBytes: 4096,
        hasSharedHardlinks: true,
        unignoredWarning: true,
        rebuildHint: 'pnpm install',
      }),
    ]
    const summary = summarizeCleanSelection(items)
    expect(summary).toEqual({
      count: 1,
      estimatedFreedBytes: 1024,
      hasHardlinks: true,
      totalSharedHardlinkBytes: 4096,
      hasDependencies: true,
      hasUnignored: true,
      sampleHints: ['pnpm install'],
    })

    const enDesc = buildCleanConfirmDescription(summary, formatStorageBytes, (key, params) =>
      tForLocale('en', key, params),
    )
    expect(enDesc).toContain('1.0 KB')
    expect(enDesc).toContain('pnpm install')
    expect(enDesc).toContain('4.0 KB')
    expect(enDesc).toContain('reinstall packages')
    expect(enDesc).toContain('.gitignore')
  })

  it('builds clean result and git gc toast messages accurately', () => {
    const tr = (key: Parameters<typeof tForLocale>[1], params?: Record<string, string | number>) =>
      tForLocale('en', key, params)

    const okRes: CacheCleanResult = {
      succeededCount: 2,
      failedCount: 0,
      freedBytes: 2048,
      outcomes: [],
    }
    expect(buildCleanResultToast(okRes, formatStorageBytes, tr)).toEqual({
      title: 'Cleaned 2 item(s), freed 2.0 KB',
      variant: 'success',
    })

    const partialRes: CacheCleanResult = {
      succeededCount: 1,
      failedCount: 1,
      freedBytes: 1024,
      outcomes: [],
    }
    expect(buildCleanResultToast(partialRes, formatStorageBytes, tr)).toEqual({
      title: 'Cleaned 1 item(s) (1.0 KB freed), 1 failed',
      variant: 'warning',
    })

    const failRes: CacheCleanResult = {
      succeededCount: 0,
      failedCount: 1,
      freedBytes: 0,
      outcomes: [{ absPath: '/a', ok: false, freedBytes: 0, error: 'Active run' }],
    }
    expect(buildCleanResultToast(failRes, formatStorageBytes, tr)).toEqual({
      title: 'Cleanup failed: Active run',
      variant: 'danger',
    })

    const gcFreed: GitGcResult = {
      repoPath: '/r',
      beforeBytes: 4096,
      afterBytes: 1024,
      freedBytes: 3072,
    }
    expect(buildGitGcToast(gcFreed, formatStorageBytes, tr)).toEqual({
      title: 'git gc freed 3.0 KB (4.0 KB → 1.0 KB)',
      variant: 'success',
    })

    const gcCompact: GitGcResult = {
      repoPath: '/r',
      beforeBytes: 1024,
      afterBytes: 1024,
      freedBytes: 0,
    }
    expect(buildGitGcToast(gcCompact, formatStorageBytes, tr)).toEqual({
      title: '.git is already compact (1.0 KB)',
      variant: 'neutral',
    })
  })
})
