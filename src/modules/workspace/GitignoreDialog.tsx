import { useEffect, useMemo, useRef, useState } from 'react'
import { EyeOff } from 'lucide-react'
import { Button, CapsuleBadge, Dialog, Eyebrow } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import {
  formatInvokeError,
  repoGitignoreAppend,
  repoGitignorePreview,
  type GitignoreAppendResult,
  type GitignorePreviewResult,
  type GitignoreRuleKind,
  type GitignoreTarget,
  type StatusFile,
} from '@/lib/tauri'
import { cn } from '@/lib/utils'
import {
  buildFallbackGitignoreOptions,
  canSubmitGitignore,
  formatGitignoreTargetPath,
  resolveEffectiveIgnorePattern,
  validateCustomIgnorePattern,
} from './init-ignore-helpers'

export interface GitignoreDialogProps {
  open: boolean
  repoPath: string | null
  file: StatusFile | null
  onClose: () => void
  onApplied: (repoPath: string, result: GitignoreAppendResult) => void
}

/**
 * Mono 2.0 快捷忽略规则弹窗（M06）：
 * - 提供 4 档规则单选卡片（仅此文件 / 同扩展名 / 所在目录 / 自定义通配）并实时计算未跟踪文件命中数；
 * - 支持选择写入项目 `.gitignore` 或仅本机 `.git/info/exclude`（兼容 Worktree）；
 * - 确认后返回写入快照，支持外层通过撤销 Toast 一键还原。
 */
export function GitignoreDialog({
  open,
  repoPath,
  file,
  onClose,
  onApplied,
}: GitignoreDialogProps) {
  const { t } = useI18n()
  const customInputRef = useRef<HTMLInputElement>(null)
  const previewSeqRef = useRef(0)
  const lastFileRef = useRef<StatusFile | null>(null)
  if (file) {
    lastFileRef.current = file
  }
  const displayFile = file ?? lastFileRef.current

  const [ruleKind, setRuleKind] = useState<GitignoreRuleKind>('file')
  const [customPattern, setCustomPattern] = useState('')
  const [target, setTarget] = useState<GitignoreTarget>('gitignore')
  const [preview, setPreview] = useState<GitignorePreviewResult | null>(null)
  const [loadingPreview, setLoadingPreview] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const filePath = displayFile?.path ?? ''

  // 打开或切换目标文件时重置状态
  useEffect(() => {
    if (!open || !file) return
    setRuleKind('file')
    setCustomPattern(file.path)
    setTarget('gitignore')
    setPreview(null)
    setErrorMessage(null)
    setSubmitting(false)
  }, [file, open])

  // 实时请求后端预览 4 档命中数（自定义规则防抖 160ms）
  useEffect(() => {
    if (!open || !repoPath || !file) return
    const seq = ++previewSeqRef.current
    setLoadingPreview(true)
    const delay = ruleKind === 'custom' ? 160 : 0
    const timer = window.setTimeout(() => {
      void repoGitignorePreview(repoPath, file.path, customPattern)
        .then((res) => {
          if (previewSeqRef.current === seq) {
            setPreview(res)
          }
        })
        .catch(() => {
          // 保留兜底规则建议
        })
        .finally(() => {
          if (previewSeqRef.current === seq) {
            setLoadingPreview(false)
          }
        })
    }, delay)

    return () => {
      window.clearTimeout(timer)
    }
  }, [customPattern, file, open, repoPath, ruleKind])

  const options = useMemo(() => {
    if (preview && preview.options.length > 0) {
      return preview.options
    }
    return buildFallbackGitignoreOptions(filePath, customPattern)
  }, [customPattern, filePath, preview])

  // 若当前选中的档位不在可用列表中（例如切到无扩展名文件），安全回退到 file
  useEffect(() => {
    if (ruleKind === 'custom') return
    if (!options.some((opt) => opt.kind === ruleKind)) {
      setRuleKind('file')
    }
  }, [options, ruleKind])

  const effectivePattern = useMemo(
    () => resolveEffectiveIgnorePattern(ruleKind, options, customPattern),
    [customPattern, options, ruleKind],
  )

  const customValidation = useMemo(
    () => validateCustomIgnorePattern(customPattern),
    [customPattern],
  )

  const customErrorText = useMemo(() => {
    if (ruleKind !== 'custom' || customValidation.valid) return null
    switch (customValidation.reason) {
      case 'comment':
        return t('gitignore.validation.comment')
      case 'newline':
        return t('gitignore.validation.newline')
      case 'too-long':
        return t('gitignore.validation.tooLong')
      default:
        return customPattern.length > 0 ? t('gitignore.validation.empty') : null
    }
  }, [customPattern.length, customValidation, ruleKind, t])

  const canSubmit =
    Boolean(repoPath && file) &&
    canSubmitGitignore({
      ruleKind,
      options,
      customPattern,
      submitting,
    })

  const targetDisplay = formatGitignoreTargetPath(target)

  const handleApply = async () => {
    if (!canSubmit || !repoPath) return
    setSubmitting(true)
    setErrorMessage(null)
    try {
      const result = await repoGitignoreAppend(repoPath, effectivePattern, target)
      onClose()
      onApplied(repoPath, result)
    } catch (err) {
      setErrorMessage(formatInvokeError(err))
    } finally {
      setSubmitting(false)
    }
  }

  const ruleTitle = (kind: GitignoreRuleKind, pattern: string): string => {
    switch (kind) {
      case 'file':
        return t('gitignore.rule.file')
      case 'ext':
        return t('gitignore.rule.ext', { pattern })
      case 'dir':
        return t('gitignore.rule.dir', { pattern })
      case 'custom':
        return t('gitignore.rule.custom')
    }
  }

  return (
    <Dialog
      open={open && displayFile !== null}
      onOpenChange={(next) => {
        if (!next && !submitting) onClose()
      }}
      title={t('gitignore.title')}
      description={displayFile ? t('gitignore.targetFile', { path: displayFile.path }) : undefined}
      size="md"
      footer={
        <>
          <Button
            variant="secondary"
            size="md"
            disabled={submitting}
            onClick={onClose}
          >
            {t('ui.cancel')}
          </Button>
          <Button
            variant="primary"
            size="md"
            isLoading={submitting}
            disabled={!canSubmit}
            leftIcon={<EyeOff className="h-3.5 w-3.5" strokeWidth={1.75} />}
            onClick={() => void handleApply()}
          >
            {t('gitignore.submit')}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {preview?.isTracked && (
          <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-2.5">
            <Eyebrow className="text-[var(--warning)]">TRACKED FILE</Eyebrow>
            <p className="type-compact text-[var(--text-primary)]">
              {t('gitignore.trackedWarning')}
            </p>
          </div>
        )}

        {/* 4 档规则单选卡片 */}
        <div
          role="radiogroup"
          aria-label={t('gitignore.ruleGroupAria')}
          className="space-y-2"
        >
          {options.map((opt) => {
            const selected = ruleKind === opt.kind
            const isCustom = opt.kind === 'custom'
            const hitsText =
              loadingPreview && !preview
                ? t('gitignore.hitsLoading')
                : t('gitignore.hitsBadge', { count: opt.matchCount })

            return (
              <label
                key={opt.kind}
                className={cn(
                  'flex cursor-pointer items-start justify-between gap-3 rounded-[var(--radius-control)] border px-3.5 py-2.5 transition-[background-color,border-color] duration-150',
                  'has-[input[type=radio]:focus-visible]:ring-2 has-[input[type=radio]:focus-visible]:ring-[var(--focus-ring)] has-[input[type=radio]:focus-visible]:ring-offset-2 has-[input[type=radio]:focus-visible]:ring-offset-[var(--surface)]',
                  selected
                    ? 'border-[var(--border-hover)] bg-[var(--surface-raised)]'
                    : 'border-[var(--border)] bg-[var(--surface)] hover:border-[var(--border-hover)] hover:bg-[var(--surface-hover)]',
                )}
              >
                <span className="flex min-w-0 flex-1 items-start gap-2.5">
                  <input
                    type="radio"
                    name="monogit-gitignore-rule"
                    value={opt.kind}
                    checked={selected}
                    disabled={submitting}
                    onChange={() => {
                      setRuleKind(opt.kind)
                      setErrorMessage(null)
                      if (isCustom) {
                        window.setTimeout(() => customInputRef.current?.focus(), 0)
                      }
                    }}
                    className="sr-only"
                  />
                  <span
                    aria-hidden="true"
                    className={cn(
                      'mt-[3px] flex h-4 w-4 shrink-0 items-center justify-center rounded-[var(--radius-pill)] border transition-[border-color,background-color] duration-150',
                      selected
                        ? 'border-[var(--accent)] bg-[var(--accent)]'
                        : 'border-[var(--border-hover)] bg-[var(--surface)]',
                    )}
                  >
                    {selected && (
                      <span className="h-1.5 w-1.5 rounded-[var(--radius-pill)] bg-[var(--on-accent)]" />
                    )}
                  </span>

                  <span className="min-w-0 flex-1">
                    <span className="type-compact-medium block text-[var(--text-primary)]">
                      {ruleTitle(opt.kind, opt.pattern)}
                    </span>
                    {isCustom && selected ? (
                      <span className="mt-1.5 block">
                        <input
                          ref={customInputRef}
                          type="text"
                          value={customPattern}
                          aria-label={t('gitignore.rule.custom')}
                          placeholder={t('gitignore.customPlaceholder')}
                          onChange={(event) => {
                            setCustomPattern(event.target.value)
                            setErrorMessage(null)
                          }}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' && canSubmit) {
                              event.preventDefault()
                              void handleApply()
                            }
                          }}
                          spellCheck={false}
                          autoComplete="off"
                          className="type-meta-mono focus-ring h-8 w-full rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-quaternary)] transition-[border-color] duration-150 focus:border-[var(--border-hover)]"
                        />
                        {customErrorText && (
                          <span className="type-meta mt-1 block text-[var(--danger)]">
                            {customErrorText}
                          </span>
                        )}
                      </span>
                    ) : (
                      <span className="type-meta-mono block truncate text-[var(--text-tertiary)]">
                        {isCustom
                          ? customPattern.trim() || t('gitignore.customPlaceholder')
                          : opt.pattern}
                      </span>
                    )}
                  </span>
                </span>

                <CapsuleBadge variant="subtle" mono className="mt-0.5 shrink-0">
                  {hitsText}
                </CapsuleBadge>
              </label>
            )
          })}
        </div>

        {/* 写入位置胶囊分段 */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          <span className="type-compact-medium text-[var(--text-secondary)]">
            {t('gitignore.targetLabel')}
          </span>
          <div
            role="group"
            aria-label={t('gitignore.targetAria')}
            className="inline-flex h-8 items-center gap-0.5 rounded-[var(--radius-pill)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-[3px]"
          >
            {(['gitignore', 'exclude'] as const).map((item) => {
              const active = target === item
              return (
                <button
                  key={item}
                  type="button"
                  aria-pressed={active}
                  disabled={submitting}
                  onClick={() => setTarget(item)}
                  className={cn(
                    'focus-ring type-meta inline-flex h-6 cursor-pointer items-center rounded-[var(--radius-pill)] border px-2.5 transition-[color,background-color,border-color] duration-150',
                    active
                      ? 'border-[var(--border-hover)] bg-[var(--surface)] font-medium text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                      : 'border-transparent text-[var(--text-tertiary)] hover:text-[var(--text-primary)]',
                  )}
                >
                  {item === 'gitignore'
                    ? t('gitignore.target.gitignore')
                    : t('gitignore.target.exclude')}
                </button>
              )
            })}
          </div>
        </div>

        {/* 规则写入预览条 */}
        <div className="type-meta-mono rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] px-3.5 py-2 text-[var(--text-secondary)] [overflow-wrap:anywhere]">
          <span>{t('gitignore.previewPrefix', { file: targetDisplay })}</span>
          <span className="font-medium text-[var(--text-primary)]">
            {effectivePattern || '—'}
          </span>
        </div>

        {errorMessage && (
          <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3.5 py-2.5">
            <Eyebrow className="text-[var(--danger)]">ERROR</Eyebrow>
            <p className="type-compact text-[var(--text-primary)]">{errorMessage}</p>
          </div>
        )}
      </div>
    </Dialog>
  )
}
