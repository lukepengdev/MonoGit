import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { FileUp } from 'lucide-react'
import {
  Button,
  CapsuleBadge,
  Dialog,
  EmptyState,
  Eyebrow,
  Switch,
  useToast,
} from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import {
  formatInvokeError,
  openPatchFileDialog,
  repoApplyPatch,
  repoApplyPatchPreview,
  type PatchApplyResult,
  type PatchPreviewResult,
} from '@/lib/tauri'

export interface ApplyPatchDialogProps {
  open: boolean
  repoPath: string | null
  initialPatchPath?: string | null
  onOpenChange: (open: boolean) => void
  onApplied: (result: PatchApplyResult) => Promise<void> | void
}

function formatPatchBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

/**
 * 本地 `.patch` / `.diff` 补丁预检与应用弹窗：
 * 支持文件选择、影响文件与增删行数预检、`--3way` 三方容错及 `--reverse` 反向撤回。
 */
export function ApplyPatchDialog({
  open,
  repoPath,
  initialPatchPath = null,
  onOpenChange,
  onApplied,
}: ApplyPatchDialogProps) {
  const { t } = useI18n()
  const { toast } = useToast()
  const threeWayLabelId = useId()
  const reverseLabelId = useId()
  const reqSeqRef = useRef(0)

  const [patchPath, setPatchPath] = useState<string | null>(null)
  const [preview, setPreview] = useState<PatchPreviewResult | null>(null)
  const [loadingPreview, setLoadingPreview] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [threeWay, setThreeWay] = useState(true)
  const [reverse, setReverse] = useState(false)
  const [applying, setApplying] = useState(false)

  const loadPreview = useCallback(
    async (targetPath: string) => {
      if (!repoPath) return
      const seq = ++reqSeqRef.current
      setPatchPath(targetPath)
      setLoadingPreview(true)
      setPreviewError(null)
      try {
        const res = await repoApplyPatchPreview(repoPath, targetPath)
        if (reqSeqRef.current === seq) {
          setPreview(res)
        }
      } catch (err) {
        if (reqSeqRef.current === seq) {
          setPreview(null)
          setPreviewError(formatInvokeError(err))
        }
      } finally {
        if (reqSeqRef.current === seq) {
          setLoadingPreview(false)
        }
      }
    },
    [repoPath],
  )

  useEffect(() => {
    if (!open) {
      reqSeqRef.current += 1
      return
    }
    setThreeWay(true)
    setReverse(false)
    setPreview(null)
    setPreviewError(null)
    if (initialPatchPath) {
      void loadPreview(initialPatchPath)
    } else {
      setPatchPath(null)
    }
  }, [initialPatchPath, loadPreview, open])

  const handleChooseFile = async () => {
    const picked = await openPatchFileDialog()
    if (picked) {
      await loadPreview(picked)
    }
  }

  const handleApply = async () => {
    if (!repoPath || !patchPath) return
    setApplying(true)
    try {
      const result = await repoApplyPatch(repoPath, patchPath, threeWay, reverse)
      toast({
        title: result.hasConflicts
          ? t('patch.appliedConflictToast')
          : t('patch.appliedToast'),
        description: result.summary,
        variant: result.hasConflicts ? 'warning' : 'success',
        duration: 3200,
      })
      await onApplied(result)
      onOpenChange(false)
    } catch (err) {
      toast({
        title: t('error.actionFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    } finally {
      setApplying(false)
    }
  }

  const canSubmit = Boolean(repoPath && patchPath && preview && !loadingPreview && !applying)

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!applying) onOpenChange(next)
      }}
      title={t('patch.applyTitle')}
      size="md"
      footer={
        <>
          <Button
            variant="secondary"
            size="md"
            disabled={applying}
            onClick={() => onOpenChange(false)}
          >
            {t('ui.cancel')}
          </Button>
          <Button
            variant="primary"
            size="md"
            isLoading={applying}
            disabled={!canSubmit}
            onClick={() => void handleApply()}
          >
            {threeWay && preview && !preview.canApplyCleanly
              ? t('patch.applyWithThreeWaySubmit')
              : t('patch.applySubmit')}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-3 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3.5 py-2.5">
          <div className="min-w-0 flex-1">
            <div className="type-meta-mono truncate text-[var(--text-primary)]">
              {patchPath || t('patch.chooseFileTitle')}
            </div>
            {preview && (
              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                <span className="type-meta-mono text-[var(--text-tertiary)]">
                  {formatPatchBytes(preview.byteSize)}
                </span>
                {preview.isMailboxPatch && (
                  <CapsuleBadge variant="subtle">{t('patch.mailboxBadge')}</CapsuleBadge>
                )}
                <CapsuleBadge variant={preview.canApplyCleanly ? 'success' : 'warning'}>
                  {preview.canApplyCleanly
                    ? t('patch.cleanBadge')
                    : t('patch.conflictHintBadge')}
                </CapsuleBadge>
              </div>
            )}
          </div>

          <Button
            variant="secondary"
            size="sm"
            disabled={applying}
            leftIcon={<FileUp className="h-3.5 w-3.5" strokeWidth={1.65} />}
            onClick={() => void handleChooseFile()}
          >
            {patchPath ? t('patch.reselectFileButton') : t('patch.selectFileButton')}
          </Button>
        </div>

        {loadingPreview ? (
          <div className="py-8 text-center type-compact text-[var(--text-tertiary)]">
            {t('patch.loadingPreview')}
          </div>
        ) : previewError ? (
          <EmptyState
            variant="embedded"
            eyebrow="PATCH ERROR"
            title={t('error.actionFailed')}
            description={previewError}
          />
        ) : preview ? (
          <>
            <div className="overflow-hidden rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)]">
              <div className="border-b border-[var(--border-subtle)] px-3.5 py-2">
                <Eyebrow>{t('patch.filesHeader', { count: preview.files.length })}</Eyebrow>
              </div>
              {preview.files.length === 0 ? (
                <div className="px-3.5 py-4 type-meta text-[var(--text-tertiary)]">
                  {t('patch.noFilesHint')}
                </div>
              ) : (
                <ul className="max-h-[168px] divide-y divide-[var(--border-subtle)] overflow-y-auto overscroll-contain">
                  {preview.files.map((file) => (
                    <li
                      key={file.path}
                      className="flex items-center justify-between gap-3 px-3.5 py-2"
                    >
                      <span className="type-meta-mono min-w-0 flex-1 truncate text-[var(--text-primary)]">
                        {file.path}
                      </span>
                      {(file.additions !== null || file.deletions !== null) && (
                        <span className="type-meta-mono flex shrink-0 items-center gap-1.5 tabular-nums">
                          {file.additions !== null && (
                            <span className="text-[var(--success)]">+{file.additions}</span>
                          )}
                          {file.deletions !== null && (
                            <span className="text-[var(--danger)]">−{file.deletions}</span>
                          )}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {preview.checkError && (
              <div className="space-y-1 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-2.5">
                <Eyebrow className="text-[var(--warning)]">
                  {t('patch.previewErrorLabel')}
                </Eyebrow>
                <p className="type-meta-mono whitespace-pre-wrap break-words text-[var(--text-primary)]">
                  {preview.checkError}
                </p>
              </div>
            )}

            <div className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)]">
              <div className="flex items-center justify-between gap-4 px-3.5 py-3">
                <div className="min-w-0 flex-1">
                  <label
                    id={threeWayLabelId}
                    className="type-compact-medium block text-[var(--text-primary)]"
                  >
                    {t('patch.threeWayLabel')}
                  </label>
                  <p className="type-meta mt-0.5 text-[var(--text-tertiary)]">
                    {t('patch.threeWayDesc')}
                  </p>
                </div>
                <Switch
                  checked={threeWay}
                  disabled={applying}
                  onCheckedChange={setThreeWay}
                  aria-labelledby={threeWayLabelId}
                />
              </div>

              <div className="flex items-center justify-between gap-4 px-3.5 py-3">
                <div className="min-w-0 flex-1">
                  <label
                    id={reverseLabelId}
                    className="type-compact-medium block text-[var(--text-primary)]"
                  >
                    {t('patch.reverseLabel')}
                  </label>
                  <p className="type-meta mt-0.5 text-[var(--text-tertiary)]">
                    {t('patch.reverseDesc')}
                  </p>
                </div>
                <Switch
                  checked={reverse}
                  disabled={applying}
                  onCheckedChange={setReverse}
                  aria-labelledby={reverseLabelId}
                />
              </div>
            </div>
          </>
        ) : null}
      </div>
    </Dialog>
  )
}
