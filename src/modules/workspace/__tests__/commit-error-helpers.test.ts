import { describe, expect, it } from 'vitest'
import { formatCombinedCommitLogs, shouldShowBypassRetry } from '../commit-error-helpers'

describe('commit error helpers', () => {
  it('combines stderr and stdout cleanly and gates bypass retry', () => {
    const detail = {
      exitCode: 1,
      summary: 'pre-commit failed',
      stderr: 'husky - pre-commit script failed',
      stdout: 'eslint error on line 42',
      isHookError: true,
      canBypassWithNoVerify: true,
    }
    expect(formatCombinedCommitLogs(detail)).toBe(
      'husky - pre-commit script failed\n\neslint error on line 42',
    )
    expect(shouldShowBypassRetry(detail)).toBe(true)
    expect(
      shouldShowBypassRetry({
        ...detail,
        canBypassWithNoVerify: false,
      }),
    ).toBe(false)
    expect(shouldShowBypassRetry(null)).toBe(false)
  })
})
