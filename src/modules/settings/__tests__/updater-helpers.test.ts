import { describe, expect, it } from 'vitest'
import type { UpdateCheckResult } from '@/lib/tauri'
import {
  formatDownloadProgressText,
  formatVersionTag,
  shouldShowUpdatePill,
} from '../updater-helpers'

function makeCheck(overrides: Partial<UpdateCheckResult> = {}): UpdateCheckResult {
  return {
    available: true,
    currentVersion: '0.4.2',
    latestVersion: '0.4.3',
    publishedAt: null,
    releaseUrl: 'https://github.com/lukepengdev/MonoGit/releases',
    downloadUrl: 'https://example.com/MonoGit_0.4.3.dmg',
    assetName: 'MonoGit_0.4.3.dmg',
    assetSize: 2048,
    mode: 'github-dmg',
    notes: { added: [], improved: [], fixed: [], raw: '' },
    ...overrides,
  }
}

describe('updater-helpers', () => {
  it('formats version tags, progress strings, and pill visibility with ignored version check', () => {
    expect(formatVersionTag('0.4.3')).toBe('v0.4.3')
    expect(formatVersionTag('v1.0.0')).toBe('v1.0.0')

    expect(shouldShowUpdatePill('available', makeCheck(), null)).toBe(true)
    expect(shouldShowUpdatePill('available', makeCheck(), '0.4.3')).toBe(false)
    expect(shouldShowUpdatePill('available', makeCheck(), 'v0.4.3')).toBe(false)
    expect(shouldShowUpdatePill('ready', makeCheck(), '0.4.3')).toBe(true)
    expect(shouldShowUpdatePill('up-to-date', makeCheck({ available: false }), null)).toBe(false)

    expect(
      formatDownloadProgressText({
        downloadedBytes: 1024,
        totalBytes: 2048,
        percent: 50,
        phase: 'downloading',
      }),
    ).toContain('(50%)')
  })
})
