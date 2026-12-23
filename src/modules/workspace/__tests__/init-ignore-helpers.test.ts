import { describe, expect, it } from 'vitest'
import type { InitPathCheck } from '@/lib/tauri'
import {
  buildFallbackGitignoreOptions,
  buildInitPreviewSummary,
  canSubmitGitignore,
  canSubmitInitRepo,
  formatGitignoreTargetPath,
  resolveEffectiveIgnorePattern,
  validateCustomIgnorePattern,
  validateInitBranchName,
} from '../init-ignore-helpers'

describe('init-ignore-helpers', () => {
  describe('validateInitBranchName', () => {
    it('accepts standard branch names including slashes', () => {
      expect(validateInitBranchName('main')).toEqual({ valid: true })
      expect(validateInitBranchName('master')).toEqual({ valid: true })
      expect(validateInitBranchName('develop')).toEqual({ valid: true })
      expect(validateInitBranchName('release/v1.0')).toEqual({ valid: true })
    })

    it('rejects empty and unsafe git ref names', () => {
      expect(validateInitBranchName('   ')).toEqual({ valid: false, reason: 'empty' })
      expect(validateInitBranchName('-main')).toEqual({ valid: false, reason: 'invalid' })
      expect(validateInitBranchName('feat..bar')).toEqual({ valid: false, reason: 'invalid' })
      expect(validateInitBranchName('feat bar')).toEqual({ valid: false, reason: 'invalid' })
      expect(validateInitBranchName('branch.lock')).toEqual({ valid: false, reason: 'invalid' })
      expect(validateInitBranchName('@')).toEqual({ valid: false, reason: 'invalid' })
      expect(validateInitBranchName('feat~1')).toEqual({ valid: false, reason: 'invalid' })
    })
  })

  describe('canSubmitInitRepo', () => {
    const emptyCheck: InitPathCheck = {
      path: '/tmp/demo',
      status: 'empty',
      fileCount: 0,
      hasGitignore: false,
      hasReadme: false,
      existingRepoId: null,
    }

    it('allows empty and existing-files directories when branch is valid', () => {
      expect(
        canSubmitInitRepo({
          path: '/tmp/demo',
          pathCheck: emptyCheck,
          checkingPath: false,
          branchName: 'main',
          submitting: false,
        }),
      ).toBe(true)

      expect(
        canSubmitInitRepo({
          path: '/tmp/demo',
          pathCheck: { ...emptyCheck, status: 'existing-files', fileCount: 12 },
          checkingPath: false,
          branchName: 'develop',
          submitting: false,
        }),
      ).toBe(true)
    })

    it('blocks already-git, missing dir, invalid branch, or busy states', () => {
      expect(
        canSubmitInitRepo({
          path: '/tmp/demo',
          pathCheck: { ...emptyCheck, status: 'already-git' },
          checkingPath: false,
          branchName: 'main',
          submitting: false,
        }),
      ).toBe(false)

      expect(
        canSubmitInitRepo({
          path: '/tmp/demo',
          pathCheck: { ...emptyCheck, status: 'not-found' },
          checkingPath: false,
          branchName: 'main',
          submitting: false,
        }),
      ).toBe(false)

      expect(
        canSubmitInitRepo({
          path: '/tmp/demo',
          pathCheck: emptyCheck,
          checkingPath: true,
          branchName: 'main',
          submitting: false,
        }),
      ).toBe(false)

      expect(
        canSubmitInitRepo({
          path: '/tmp/demo',
          pathCheck: emptyCheck,
          checkingPath: false,
          branchName: '-bad',
          submitting: false,
        }),
      ).toBe(false)
    })
  })

  describe('buildInitPreviewSummary', () => {
    it('composes accurate artifact summary and respects existing files', () => {
      expect(
        buildInitPreviewSummary({
          branchName: 'main',
          template: 'node',
          templateLabel: 'Node / TypeScript',
          createReadme: true,
          hasExistingGitignore: false,
          hasExistingReadme: false,
          appendTag: '追加',
        }),
      ).toBe('.git/ (HEAD → main) · .gitignore (Node / TypeScript) · README.md')

      expect(
        buildInitPreviewSummary({
          branchName: 'master',
          template: 'rust',
          templateLabel: 'Rust',
          createReadme: true,
          hasExistingGitignore: true,
          hasExistingReadme: true,
          appendTag: '追加',
        }),
      ).toBe('.git/ (HEAD → master) · .gitignore (Rust, 追加)')

      expect(
        buildInitPreviewSummary({
          branchName: 'main',
          template: 'none',
          templateLabel: '无',
          createReadme: false,
          hasExistingGitignore: false,
          hasExistingReadme: false,
          appendTag: '追加',
        }),
      ).toBe('.git/ (HEAD → main)')
    })
  })

  describe('validateCustomIgnorePattern', () => {
    it('accepts valid patterns and blocks empty, comments, and multiline injection', () => {
      expect(validateCustomIgnorePattern('scripts/tmp-*.mjs')).toEqual({ valid: true })
      expect(validateCustomIgnorePattern('\\#hashfile')).toEqual({ valid: true })
      expect(validateCustomIgnorePattern('   ')).toEqual({ valid: false, reason: 'empty' })
      expect(validateCustomIgnorePattern('# comment')).toEqual({ valid: false, reason: 'comment' })
      expect(validateCustomIgnorePattern('a.log\nb.log')).toEqual({
        valid: false,
        reason: 'newline',
      })
      expect(validateCustomIgnorePattern('a'.repeat(513))).toEqual({
        valid: false,
        reason: 'too-long',
      })
    })
  })

  describe('buildFallbackGitignoreOptions & submission helpers', () => {
    it('generates 4 tiers for nested files with extensions', () => {
      const opts = buildFallbackGitignoreOptions('tmp/cache/a.json', 'scripts/*.mjs')
      expect(opts.map((o) => o.kind)).toEqual(['file', 'ext', 'dir', 'custom'])
      expect(opts[0].pattern).toBe('tmp/cache/a.json')
      expect(opts[1].pattern).toBe('*.json')
      expect(opts[2].pattern).toBe('tmp/cache/')
      expect(opts[3].pattern).toBe('scripts/*.mjs')

      expect(resolveEffectiveIgnorePattern('dir', opts, '')).toBe('tmp/cache/')
      expect(resolveEffectiveIgnorePattern('custom', opts, '  *.tmp  ')).toBe('*.tmp')
      expect(formatGitignoreTargetPath('gitignore')).toBe('.gitignore')
      expect(formatGitignoreTargetPath('exclude')).toBe('.git/info/exclude')
    })

    it('omits dir for root files and ext for dotfiles', () => {
      const rootLog = buildFallbackGitignoreOptions('debug.log', '')
      expect(rootLog.map((o) => o.kind)).toEqual(['file', 'ext', 'custom'])
      expect(rootLog[0].pattern).toBe('/debug.log')

      const dotfile = buildFallbackGitignoreOptions('.env', '')
      expect(dotfile.map((o) => o.kind)).toEqual(['file', 'custom'])
      expect(dotfile[0].pattern).toBe('/.env')
    })

    it('guards custom submit on empty or comment rule', () => {
      const opts = buildFallbackGitignoreOptions('tmp/cache/a.json', '')
      expect(
        canSubmitGitignore({
          ruleKind: 'dir',
          options: opts,
          customPattern: '',
          submitting: false,
        }),
      ).toBe(true)
      expect(
        canSubmitGitignore({
          ruleKind: 'custom',
          options: opts,
          customPattern: '',
          submitting: false,
        }),
      ).toBe(false)
      expect(
        canSubmitGitignore({
          ruleKind: 'custom',
          options: opts,
          customPattern: '# invalid',
          submitting: false,
        }),
      ).toBe(false)
      expect(
        canSubmitGitignore({
          ruleKind: 'custom',
          options: opts,
          customPattern: '*.tmp',
          submitting: false,
        }),
      ).toBe(true)
    })
  })
})
