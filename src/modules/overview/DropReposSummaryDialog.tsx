import { useEffect, useMemo, useRef, useState } from 'react'
import { FolderGit2, FolderPlus, GitBranch } from 'lucide-react'
import {
  Button,
  CapsuleBadge,
  Dialog,
  Eyebrow,
  Select,
  type SelectOption,
} from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import type {
  ClassifiedDropResult,
  DropNewRepoCandidate,
  RepoGroupRecord,
} from '@/lib/tauri'
import { cn } from '@/lib/utils'

const UNGROUPED_VALUE = '__ungrouped__'

export interface DropReposSummaryDialogProps {
  open: boolean
  classified: ClassifiedDropResult | null
  groups: readonly RepoGroupRecord[]
  initialGroupId: string | null
  mutating: boolean
  onClose: () => void
  onImportNewRepos: (
    candidates: DropNewRepoCandidate[],
    groupId: string | null,
    openFirst: boolean,
  ) => Promise<void>
  onOpenExistingRepo: (repoId: string) => void
  onInitNonGitDir: (dirPath: string, groupId: string | null) => void
}

export function DropReposSummaryDialog({
  open,
  classified,
  groups,
  initialGroupId,
  mutating,
  onClose,
  onImportNewRepos,
  onOpenExistingRepo,
  onInitNonGitDir,
}: DropReposSummaryDialogProps) {
  const { t } = useI18n()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set())
  const [groupValue, setGroupValue] = useState(UNGROUPED_VALUE)
  const [openFirst, setOpenFirst] = useState(true)

  useEffect(() => {
    if (!open || !classified) return
    setSelectedPaths(new Set(classified.newRepos.map((r) => r.path)))
    setGroupValue(initialGroupId ?? UNGROUPED_VALUE)
    setOpenFirst(true)
  }, [open, classified, initialGroupId])

  const groupOptions = useMemo<SelectOption[]>(
    () => [
      { value: UNGROUPED_VALUE, label: t('overview.drop.ungroupedOption') },
      ...groups.map((g) => ({ value: g.id, label: g.name })),
    ],
    [groups, t],
  )

  const newRepos = classified?.newRepos ?? []
  const existingRepos = classified?.existingRepos ?? []
  const nonGitDirs = classified?.nonGitDirs ?? []
  const ignoredFiles = classified?.ignoredFiles ?? []

  const selectedCandidates = newRepos.filter((item) => selectedPaths.has(item.path))
  const targetGroupId = groupValue === UNGROUPED_VALUE ? null : groupValue

  const toggleCandidate = (path: string) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  return (
    <Dialog
      open={open && classified !== null}
      onOpenChange={(next) => {
        if (!next && !mutating) onClose()
      }}
      title={t('overview.drop.dialogTitle')}
      description={t('overview.drop.dialogDesc', {
        newCount: newRepos.length,
        existingCount: existingRepos.length,
        nonGitCount: nonGitDirs.length,
      })}
      size="md"
      initialFocusRef={cancelRef}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <label className="flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={openFirst}
              disabled={mutating || selectedCandidates.length === 0}
              onChange={(e) => setOpenFirst(e.target.checked)}
              className="focus-ring h-4 w-4 rounded-[var(--radius-2xs)] accent-[var(--accent)]"
            />
            <span className="type-compact text-[var(--text-secondary)]">
              {t('overview.drop.openFirstLabel')}
            </span>
          </label>
          <div className="flex items-center gap-2">
            <Button
              ref={cancelRef}
              variant="secondary"
              size="md"
              disabled={mutating}
              onClick={onClose}
            >
              {t('ui.cancel')}
            </Button>
            {newRepos.length > 0 && (
              <Button
                variant="primary"
                size="md"
                isLoading={mutating}
                disabled={mutating || selectedCandidates.length === 0}
                onClick={() => {
                  void onImportNewRepos(selectedCandidates, targetGroupId, openFirst)
                }}
              >
                {t('overview.drop.importAction', { count: selectedCandidates.length })}
              </Button>
            )}
          </div>
        </div>
      }
    >
      {classified && (
        <div className="space-y-4">
          {newRepos.length > 0 && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Eyebrow>
                  {t('overview.drop.newSection', { count: newRepos.length })}
                </Eyebrow>
                <div className="flex items-center gap-2">
                  <span className="type-meta text-[var(--text-tertiary)]">
                    {t('overview.drop.targetGroupLabel')}
                  </span>
                  <div className="w-[168px]">
                    <Select
                      options={groupOptions}
                      value={groupValue}
                      disabled={mutating}
                      ariaLabel={t('overview.drop.targetGroupLabel')}
                      onChange={setGroupValue}
                      triggerClassName="h-8 rounded-[var(--radius-sm)] px-2.5 type-compact"
                    />
                  </div>
                </div>
              </div>

              <div className="max-h-[200px] divide-y divide-[var(--border-subtle)] overflow-y-auto rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)]">
                {newRepos.map((item) => {
                  const checked = selectedPaths.has(item.path)
                  return (
                    <label
                      key={item.path}
                      className={cn(
                        'flex cursor-pointer items-center gap-3 px-3 py-2.5 transition-[background-color] duration-150 hover:bg-[var(--surface-hover)]',
                        mutating && 'pointer-events-none opacity-45',
                      )}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={mutating}
                        onChange={() => toggleCandidate(item.path)}
                        className="focus-ring h-4 w-4 shrink-0 rounded-[var(--radius-2xs)] accent-[var(--accent)]"
                      />
                      <FolderGit2
                        aria-hidden="true"
                        className="h-4 w-4 shrink-0 text-[var(--text-tertiary)]"
                        strokeWidth={1.65}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="type-compact-medium truncate text-[var(--text-primary)]">
                            {item.name}
                          </span>
                          {item.headLabel && (
                            <span className="type-meta-mono inline-flex items-center gap-1 text-[var(--text-tertiary)]">
                              <GitBranch className="h-3 w-3" strokeWidth={1.65} />
                              {item.headLabel}
                            </span>
                          )}
                        </div>
                        <div className="type-meta-mono truncate text-[var(--text-quaternary)]">
                          {item.path}
                        </div>
                      </div>
                    </label>
                  )
                })}
              </div>
            </div>
          )}

          {existingRepos.length > 0 && (
            <div className="space-y-2">
              <Eyebrow>
                {t('overview.drop.existingSection', { count: existingRepos.length })}
              </Eyebrow>
              <div className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)]">
                {existingRepos.map((item) => (
                  <div
                    key={item.repoId}
                    className="flex items-center justify-between gap-3 px-3 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="type-compact-medium truncate text-[var(--text-primary)]">
                          {item.name}
                        </span>
                        <CapsuleBadge variant="subtle">
                          {t('overview.drop.alreadyAddedBadge')}
                        </CapsuleBadge>
                      </div>
                      <div className="type-meta-mono truncate text-[var(--text-quaternary)]">
                        {item.path}
                      </div>
                    </div>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={mutating}
                      onClick={() => {
                        onClose()
                        onOpenExistingRepo(item.repoId)
                      }}
                    >
                      {t('overview.drop.openExistingBtn')}
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {nonGitDirs.length > 0 && (
            <div className="space-y-2">
              <Eyebrow>
                {t('overview.drop.nonGitSection', { count: nonGitDirs.length })}
              </Eyebrow>
              <div className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)]">
                {nonGitDirs.map((dir) => (
                  <div
                    key={dir.path}
                    className="flex items-center justify-between gap-3 px-3 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="type-compact-medium truncate text-[var(--text-primary)]">
                        {dir.name}
                      </div>
                      <div className="type-meta-mono truncate text-[var(--text-quaternary)]">
                        {dir.path}
                      </div>
                    </div>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={mutating}
                      leftIcon={<FolderPlus className="h-3.5 w-3.5" strokeWidth={1.65} />}
                      onClick={() => {
                        onClose()
                        onInitNonGitDir(dir.path, targetGroupId)
                      }}
                    >
                      {t('overview.drop.initNonGitBtn')}
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {ignoredFiles.length > 0 && (
            <p className="type-meta text-[var(--text-tertiary)]">
              {t('overview.drop.ignoredHint', { count: ignoredFiles.length })}
            </p>
          )}
        </div>
      )}
    </Dialog>
  )
}
