import { describe, expect, it } from 'vitest'
import type { RepoBloatRadar, RepoCodeStats } from '@/lib/tauri'
import { buildAiSlimmingReport } from '../insights-report'

const SAMPLE_STATS: RepoCodeStats = {
  headShortHash: 'a1b2c3d',
  scannedAt: 1_760_000_000_000,
  fromCache: true,
  elapsedMs: 14,
  excludedCount: 9,
  languages: [
    {
      key: 'typescript',
      name: 'TypeScript',
      category: 'code',
      files: 84,
      sloc: 32500,
      comments: 2100,
      blanks: 3400,
      totalLines: 38000,
    },
    {
      key: 'markdown',
      name: 'Markdown',
      category: 'configDocs',
      files: 6,
      sloc: 420,
      comments: 0,
      blanks: 80,
      totalLines: 500,
    },
  ],
  largestFiles: [
    {
      path: 'src/App.tsx',
      languageKey: 'typescript',
      languageName: 'TypeScript',
      category: 'code',
      sloc: 8200,
      comments: 400,
      blanks: 900,
      totalLines: 9500,
    },
    {
      path: 'docs/GUIDE.md',
      languageKey: 'markdown',
      languageName: 'Markdown',
      category: 'configDocs',
      sloc: 420,
      comments: 0,
      blanks: 80,
      totalLines: 500,
    },
  ],
  recent30dAdded: 1200,
  recent30dDeleted: 1850,
}

const SAMPLE_RADAR: RepoBloatRadar = {
  headShortHash: 'a1b2c3d',
  scannedAt: 1_760_000_000_000,
  fromCache: false,
  elapsedMs: 42,
  churnDays: 90,
  staleDays: 90,
  churnFiles: [
    {
      path: 'src/modules/workspace/WorkspaceView.tsx',
      languageKey: 'typescript',
      languageName: 'TypeScript',
      commits: 24,
      additions: 1400,
      deletions: 920,
      lastModifiedAt: 1_760_000_000,
    },
  ],
  staleFiles: [
    {
      path: 'src/modules/legacy/OldAdapter.ts',
      languageKey: 'typescript',
      languageName: 'TypeScript',
      sloc: 640,
      totalLines: 750,
      lastModifiedAt: 1_700_000_000,
      staleDays: 185,
    },
  ],
  growthWeeks: [],
}

describe('buildAiSlimmingReport', () => {
  it('generates structured Markdown in zh-CN respecting code-only scope', () => {
    const report = buildAiSlimmingReport({
      repoName: 'MonoGit',
      branchLabel: 'main',
      scope: 'code',
      locale: 'zh-CN',
      codeStats: SAMPLE_STATS,
      radar: SAMPLE_RADAR,
    })

    expect(report).toContain('# MonoGit 代码瘦身与重构诊断报告')
    expect(report).toContain('HEAD：a1b2c3d')
    expect(report).toContain('32,500')
    expect(report).toContain('净变化 -650')
    expect(report).toContain('`src/App.tsx`')
    expect(report).not.toContain('docs/GUIDE.md')
    expect(report).toContain('`src/modules/workspace/WorkspaceView.tsx`')
    expect(report).toContain('24 commits')
    expect(report).toContain('`src/modules/legacy/OldAdapter.ts`')
    expect(report).toContain('185d stale')
  })

  it('generates localized English Markdown and includes configDocs when scope is config', () => {
    const report = buildAiSlimmingReport({
      repoName: 'MonoGit',
      branchLabel: 'feat/insights',
      scope: 'config',
      locale: 'en',
      codeStats: SAMPLE_STATS,
      radar: null,
    })

    expect(report).toContain('# MonoGit Codebase Slimming & Health Diagnosis')
    expect(report).toContain('32,920')
    expect(report).toContain('docs/GUIDE.md')
    expect(report).toContain('- None detected')
  })
})
