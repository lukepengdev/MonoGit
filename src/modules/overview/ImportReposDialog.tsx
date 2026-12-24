import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import {
  AlertCircle,
  Check,
  FileCode2,
  FolderOpen,
  FolderSearch,
  GitBranch,
  Loader2,
  Minus,
  RefreshCw,
  Search,
  X,
} from 'lucide-react'
import { Button, CapsuleBadge, Dialog, Select, Switch, Tooltip, type SelectOption } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import {
  formatInvokeError,
  openDirectoryDialog,
  openPlistFileDialog,
  repoImportBatch,
  repoScanFolder,
  repoScanSourcetree,
  type BatchImportResult,
  type DiscoveredRepo,
  type RepoGroupRecord,
  type ScanFolderResult,
  type SourceTreeScanResult,
} from '@/lib/tauri'
import { cn } from '@/lib/utils'
import {
  buildBatchImportItems,
  buildImportBuckets,
  computeBatchSelectState,
  computeDefaultImportSelection,
  filterImportItems,
  formatCompactImportRemote,
  formatCompactRepoPath,
  partitionImportItems,
  toggleBatchRangeSelection,
  toggleBatchSelectIds,
  type ImportFilterMode,
  type ImportGroupTarget,
  type ImportSourceTab,
} from './import-repos-helpers'

const UNGROUPED_GROUP_VALUE = '__UNGROUPED__'
const NEW_GROUP_VALUE = '__NEW_GROUP__'

export interface ImportReposDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  groups: readonly RepoGroupRecord[]
  onImported: (result: BatchImportResult) => Promise<void> | void
}

function MonoCheckbox({
  state,
  disabled = false,
}: {
  state: 'none' | 'partial' | 'all'
  disabled?: boolean
}) {
  const checked = state !== 'none'
  return (
    <span
      aria-hidden="true"
      className={cn(
        'inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[var(--radius-xs)] border transition-[background-color,border-color,color,opacity] duration-150',
        disabled
          ? 'border-[var(--border)] bg-[var(--surface-raised)] text-[var(--text-quaternary)] opacity-60'
          : checked
            ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]'
            : 'border-[var(--border-hover)] bg-[var(--surface)] text-transparent',
      )}
    >
      {state === 'all' ? (
        <Check className="h-3 w-3" strokeWidth={2.25} />
      ) : state === 'partial' ? (
        <Minus className="h-3 w-3" strokeWidth={2.25} />
      ) : null}
    </span>
  )
}

/**
 * 批量导入仓库弹窗（MW-L3 / MWP4–MWP5）：
 * - 统一承载「从 SourceTree 导入（自动识别 browser.plist 与分组）」与「扫描本地文件夹」；
 * - 默认全扫出且仅勾选「可导入且已配远端」仓库，纯本地仓可手动勾选，已添加仓自动去重置灰；
 * - 支持 Shift 区间连选、搜索过滤与保留/指定分组。
 */
export function ImportReposDialog({
  open,
  onOpenChange,
  groups,
  onImported,
}: ImportReposDialogProps) {
  const { t } = useI18n()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const newGroupInputRef = useRef<HTMLInputElement>(null)
  const lastClickedIndexRef = useRef<number | null>(null)
  const sourceTreeSeqRef = useRef(0)
  const folderSeqRef = useRef(0)

  const [sourceTab, setSourceTab] = useState<ImportSourceTab>('sourcetree')
  const [sourceTreeLoading, setSourceTreeLoading] = useState(false)
  const [sourceTreeResult, setSourceTreeResult] = useState<SourceTreeScanResult | null>(null)
  const [sourceTreeError, setSourceTreeError] = useState<string | null>(null)
  const [customPlistPath, setCustomPlistPath] = useState<string | null>(null)

  const [folderLoading, setFolderLoading] = useState(false)
  const [folderResult, setFolderResult] = useState<ScanFolderResult | null>(null)
  const [folderError, setFolderError] = useState<string | null>(null)
  const [folderPath, setFolderPath] = useState('')

  const [preserveSourceTreeGroups, setPreserveSourceTreeGroups] = useState(true)
  const [query, setQuery] = useState('')
  const [filterMode, setFilterMode] = useState<ImportFilterMode>('all')
  const [sourceTreeSelected, setSourceTreeSelected] = useState<Set<string>>(() => new Set())
  const [folderSelected, setFolderSelected] = useState<Set<string>>(() => new Set())

  const [groupTargetSelect, setGroupTargetSelect] = useState<string>(UNGROUPED_GROUP_VALUE)
  const [newGroupName, setNewGroupName] = useState('')
  const [importing, setImporting] = useState(false)
  const [importError, setImportError] = useState<string | null>(null)

  const runSourceTreeScan = useCallback(
    async (plistPath: string | null, autoSwitchIfMissing: boolean) => {
      const seq = ++sourceTreeSeqRef.current
      setSourceTreeLoading(true)
      setSourceTreeError(null)
      try {
        const res = await repoScanSourcetree(plistPath)
        if (sourceTreeSeqRef.current !== seq) return
        setSourceTreeResult(res)
        setSourceTreeSelected(computeDefaultImportSelection(res.items))
        lastClickedIndexRef.current = null
        if (autoSwitchIfMissing && !res.detected) {
          setSourceTab('folder')
        }
      } catch (err) {
        if (sourceTreeSeqRef.current !== seq) return
        setSourceTreeResult(null)
        setSourceTreeError(formatInvokeError(err))
      } finally {
        if (sourceTreeSeqRef.current === seq) {
          setSourceTreeLoading(false)
        }
      }
    },
    [],
  )

  const runFolderScan = useCallback(async (targetDir: string) => {
    const trimmed = targetDir.trim()
    if (!trimmed) return
    const seq = ++folderSeqRef.current
    setFolderLoading(true)
    setFolderError(null)
    try {
      const res = await repoScanFolder(trimmed)
      if (folderSeqRef.current !== seq) return
      setFolderResult(res)
      setFolderPath(res.rootPath)
      setFolderSelected(computeDefaultImportSelection(res.items))
      lastClickedIndexRef.current = null
    } catch (err) {
      if (folderSeqRef.current !== seq) return
      setFolderResult(null)
      setFolderError(formatInvokeError(err))
    } finally {
      if (folderSeqRef.current === seq) {
        setFolderLoading(false)
      }
    }
  }, [])

  // 弹窗打开时重置状态并自动探测本机 SourceTree 书签
  useEffect(() => {
    if (!open) {
      sourceTreeSeqRef.current += 1
      folderSeqRef.current += 1
      return
    }
    setSourceTab('sourcetree')
    setSourceTreeResult(null)
    setSourceTreeError(null)
    setCustomPlistPath(null)
    setFolderResult(null)
    setFolderError(null)
    setFolderLoading(false)
    setFolderPath('')
    setPreserveSourceTreeGroups(true)
    setQuery('')
    setFilterMode('all')
    setSourceTreeSelected(new Set())
    setFolderSelected(new Set())
    setGroupTargetSelect(UNGROUPED_GROUP_VALUE)
    setNewGroupName('')
    setImporting(false)
    setImportError(null)
    lastClickedIndexRef.current = null

    void runSourceTreeScan(null, true)
  }, [open, runSourceTreeScan])

  useEffect(() => {
    lastClickedIndexRef.current = null
  }, [sourceTab, query, filterMode])

  useEffect(() => {
    if (groupTargetSelect === NEW_GROUP_VALUE) {
      const timer = window.setTimeout(() => newGroupInputRef.current?.focus(), 0)
      return () => window.clearTimeout(timer)
    }
  }, [groupTargetSelect])

  const currentItems = useMemo<readonly DiscoveredRepo[]>(() => {
    if (sourceTab === 'sourcetree') {
      return sourceTreeResult?.items ?? []
    }
    return folderResult?.items ?? []
  }, [folderResult, sourceTab, sourceTreeResult])

  const currentSelected = sourceTab === 'sourcetree' ? sourceTreeSelected : folderSelected
  const setCurrentSelected =
    sourceTab === 'sourcetree' ? setSourceTreeSelected : setFolderSelected

  const currentRootPath = sourceTab === 'folder' ? folderResult?.rootPath ?? null : null
  const showGrouped = sourceTab === 'sourcetree' && preserveSourceTreeGroups

  const withRemoteCount = useMemo(
    () => currentItems.filter((item) => item.hasRemote).length,
    [currentItems],
  )
  const totalAvailableCount = useMemo(
    () => currentItems.filter((item) => item.status === 'available').length,
    [currentItems],
  )

  const filteredItems = useMemo(
    () => filterImportItems(currentItems, query, filterMode),
    [currentItems, filterMode, query],
  )
  const { regular, unavailable } = useMemo(
    () => partitionImportItems(filteredItems),
    [filteredItems],
  )
  const buckets = useMemo(
    () => buildImportBuckets(regular, showGrouped, t('shell.sidebar.ungroupedTitle')),
    [regular, showGrouped, t],
  )

  const visibleAvailablePaths = useMemo(
    () =>
      buckets
        .flatMap((bucket) => bucket.items)
        .filter((item) => item.status === 'available')
        .map((item) => item.path),
    [buckets],
  )

  const visibleIndexByPath = useMemo(() => {
    const map = new Map<string, number>()
    visibleAvailablePaths.forEach((path, idx) => map.set(path, idx))
    return map
  }, [visibleAvailablePaths])

  const selectAllState = useMemo(
    () => computeBatchSelectState(visibleAvailablePaths, currentSelected),
    [currentSelected, visibleAvailablePaths],
  )

  const groupOptions = useMemo<SelectOption[]>(
    () => [
      { value: UNGROUPED_GROUP_VALUE, label: t('remote.clone.ungroupedOption') },
      ...groups.map((g) => ({ value: g.id, label: g.name })),
      { value: NEW_GROUP_VALUE, label: t('overview.import.newGroupOption') },
    ],
    [groups, t],
  )

  const groupTarget = useMemo<ImportGroupTarget>(() => {
    if (groupTargetSelect === NEW_GROUP_VALUE) {
      return { kind: 'new', groupName: newGroupName }
    }
    if (groupTargetSelect === UNGROUPED_GROUP_VALUE) {
      return { kind: 'ungrouped' }
    }
    return { kind: 'existing', groupId: groupTargetSelect }
  }, [groupTargetSelect, newGroupName])

  const payloadItems = useMemo(
    () =>
      buildBatchImportItems({
        source: sourceTab,
        items: currentItems,
        selectedPaths: currentSelected,
        preserveSourceTreeGroups,
        groupTarget,
      }),
    [currentItems, currentSelected, groupTarget, preserveSourceTreeGroups, sourceTab],
  )

  const needsManualGroupTarget = sourceTab === 'folder' || !preserveSourceTreeGroups
  const newGroupInvalid =
    needsManualGroupTarget &&
    groupTargetSelect === NEW_GROUP_VALUE &&
    newGroupName.trim().length === 0
  const canSubmit = payloadItems.length > 0 && !importing && !newGroupInvalid

  const handleToggleAll = () => {
    setCurrentSelected((prev) => toggleBatchSelectIds(visibleAvailablePaths, prev))
  }

  const handleToggleBucket = (bucketPaths: readonly string[]) => {
    setCurrentSelected((prev) => toggleBatchSelectIds(bucketPaths, prev))
  }

  const handleToggleRow = (repo: DiscoveredRepo, event: MouseEvent<HTMLButtonElement>) => {
    if (repo.status !== 'available') return
    const idx = visibleIndexByPath.get(repo.path)
    if (idx === undefined) return
    setCurrentSelected((prev) =>
      toggleBatchRangeSelection(
        visibleAvailablePaths,
        prev,
        event.shiftKey ? lastClickedIndexRef.current : null,
        idx,
      ),
    )
    lastClickedIndexRef.current = idx
  }

  const handlePickFolder = async () => {
    const picked = await openDirectoryDialog(t('overview.import.chooseFolderTitle'))
    if (!picked) return
    setFolderPath(picked)
    setImportError(null)
    void runFolderScan(picked)
  }

  const handlePickPlist = async () => {
    const picked = await openPlistFileDialog(t('overview.import.choosePlistTitle'))
    if (!picked) return
    setCustomPlistPath(picked)
    setImportError(null)
    setSourceTab('sourcetree')
    void runSourceTreeScan(picked, false)
  }

  const handleConfirmImport = async () => {
    if (!canSubmit) return
    setImporting(true)
    setImportError(null)
    try {
      const result = await repoImportBatch(payloadItems)
      onOpenChange(false)
      await onImported(result)
    } catch (err) {
      setImportError(formatInvokeError(err))
    } finally {
      setImporting(false)
    }
  }

  const renderRepoRow = (item: DiscoveredRepo) => {
    const isAvailable = item.status === 'available'
    const isSelected = isAvailable && currentSelected.has(item.path)
    const compactPath = formatCompactRepoPath(item.path, currentRootPath)
    const compactRemote = formatCompactImportRemote(item.primaryRemoteUrl)

    return (
      <button
        key={item.path}
        type="button"
        role="checkbox"
        aria-checked={isAvailable ? isSelected : false}
        disabled={!isAvailable || importing}
        onClick={(event) => handleToggleRow(item, event)}
        className={cn(
          'focus-ring flex min-h-[48px] w-full items-center justify-between gap-3 px-3 py-2 text-left transition-[background-color,opacity] duration-150',
          isAvailable
            ? 'cursor-pointer hover:bg-[var(--surface-hover)]'
            : 'cursor-default opacity-60',
        )}
      >
        <span className="flex min-w-0 flex-1 items-center gap-2.5">
          <MonoCheckbox
            state={!isAvailable ? 'none' : isSelected ? 'all' : 'none'}
            disabled={!isAvailable}
          />
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-2">
              <span className="type-compact-medium truncate text-[var(--text-primary)]">
                {item.name}
              </span>
              {item.branch && (
                <span className="type-meta-mono inline-flex min-w-0 shrink-0 items-center gap-1 text-[var(--text-tertiary)]">
                  <GitBranch aria-hidden="true" className="h-3 w-3 shrink-0" strokeWidth={1.65} />
                  <span className="max-w-[140px] truncate">{item.branch}</span>
                </span>
              )}
            </span>
            <span
              title={item.path}
              className="type-meta-mono mt-0.5 block truncate text-[var(--text-tertiary)]"
            >
              {compactPath}
            </span>
          </span>
        </span>

        <span className="flex shrink-0 items-center gap-2">
          {item.status === 'already-added' ? (
            <CapsuleBadge variant="muted">{t('overview.import.alreadyAddedBadge')}</CapsuleBadge>
          ) : item.hasRemote && compactRemote ? (
            <span
              title={item.primaryRemoteUrl ?? undefined}
              className="type-meta-mono max-w-[200px] truncate text-[var(--text-tertiary)]"
            >
              {compactRemote}
            </span>
          ) : (
            <CapsuleBadge variant="dashed">{t('overview.import.localOnlyBadge')}</CapsuleBadge>
          )}
        </span>
      </button>
    )
  }

  const isLoading = sourceTab === 'sourcetree' ? sourceTreeLoading : folderLoading

  const footer = (
    <div className="flex w-full flex-wrap items-center justify-between gap-3">
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
        {needsManualGroupTarget ? (
          <>
            <span className="type-meta shrink-0 text-[var(--text-tertiary)]">
              {t('overview.import.targetGroupLabel')}
            </span>
            <Select
              ariaLabel={t('overview.import.targetGroupLabel')}
              options={groupOptions}
              value={groupTargetSelect}
              disabled={importing}
              onChange={(val) => setGroupTargetSelect(val)}
              className="w-[164px]"
            />
            {groupTargetSelect === NEW_GROUP_VALUE && (
              <input
                ref={newGroupInputRef}
                type="text"
                value={newGroupName}
                disabled={importing}
                onChange={(event) => setNewGroupName(event.target.value)}
                placeholder={t('shell.sidebar.groupNamePlaceholder')}
                aria-label={t('shell.sidebar.groupNameAria')}
                className="type-compact focus-ring h-9 w-[156px] rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)] transition-[border-color] duration-150 focus:border-[var(--border-hover)]"
              />
            )}
          </>
        ) : (
          <span className="type-meta text-[var(--text-tertiary)]">
            {t('overview.import.preserveGroupsHint')}
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <Button
          ref={cancelRef}
          variant="secondary"
          size="md"
          disabled={importing}
          onClick={() => onOpenChange(false)}
        >
          {t('ui.cancel')}
        </Button>
        <Button
          variant="primary"
          size="md"
          isLoading={importing}
          disabled={!canSubmit}
          onClick={() => void handleConfirmImport()}
        >
          {t('overview.import.confirmAction', { count: payloadItems.length })}
        </Button>
      </div>
    </div>
  )

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && importing) return
        onOpenChange(next)
      }}
      title={t('overview.import.title')}
      description={t('overview.import.description')}
      size="lg"
      initialFocusRef={cancelRef}
      footer={footer}
    >
      <div className="space-y-4">
        {/* 来源切换 */}
        <div
          role="tablist"
          aria-label={t('overview.import.sourceAria')}
          className="inline-flex h-9 w-full items-center gap-0.5 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-[3px]"
        >
          {(
            [
              {
                id: 'sourcetree' as const,
                label: t('overview.import.sourceSourcetree'),
                icon: FileCode2,
                count: sourceTreeResult?.detected ? sourceTreeResult.items.length : null,
              },
              {
                id: 'folder' as const,
                label: t('overview.import.sourceFolder'),
                icon: FolderSearch,
                count: folderResult ? folderResult.items.length : null,
              },
            ] as const
          ).map((tab) => {
            const active = sourceTab === tab.id
            const Icon = tab.icon
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                disabled={importing}
                onClick={() => {
                  setImportError(null)
                  setSourceTab(tab.id)
                }}
                className={cn(
                  'focus-ring inline-flex h-7 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-[var(--radius-sm)] border px-3 transition-[color,background-color,border-color] duration-150',
                  active
                    ? 'type-compact-medium border-[var(--border)] bg-[var(--surface)] text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                    : 'type-compact border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                )}
              >
                <Icon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
                <span>{tab.label}</span>
                {tab.count !== null && (
                  <span className="type-badge font-mono tabular-nums text-[var(--text-quaternary)]">
                    {tab.count}
                  </span>
                )}
              </button>
            )
          })}
        </div>

        {/* 来源控制栏 */}
        {sourceTab === 'sourcetree' ? (
          sourceTreeLoading ? (
            <div className="type-compact flex items-center gap-2 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 py-2.5 text-[var(--text-secondary)]">
              <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" strokeWidth={1.75} />
              <span>{t('overview.import.scanningSourcetree')}</span>
            </div>
          ) : sourceTreeError ? (
            <div className="space-y-3 rounded-[var(--radius-control)] border border-[var(--danger-border)] bg-[var(--danger-soft)] p-3.5">
              <div className="flex items-start gap-2 text-[var(--danger)]">
                <AlertCircle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.75} />
                <p className="type-compact [overflow-wrap:anywhere]">{sourceTreeError}</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="secondary" size="sm" onClick={() => void handlePickPlist()}>
                  {t('overview.import.choosePlist')}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setSourceTab('folder')}>
                  {t('overview.import.switchToFolder')}
                </Button>
              </div>
            </div>
          ) : sourceTreeResult?.detected ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 py-2">
              <div className="flex min-w-0 items-center gap-3">
                <div className="flex items-center gap-2">
                  <Switch
                    id="import-preserve-st-groups"
                    checked={preserveSourceTreeGroups}
                    disabled={importing}
                    onCheckedChange={setPreserveSourceTreeGroups}
                    aria-label={t('overview.import.preserveGroups')}
                  />
                  <label
                    htmlFor="import-preserve-st-groups"
                    className="type-compact-medium cursor-pointer text-[var(--text-primary)] select-none"
                  >
                    {t('overview.import.preserveGroups')}
                  </label>
                </div>
                <span
                  title={sourceTreeResult.plistPath}
                  className="type-meta-mono hidden min-w-0 truncate text-[var(--text-quaternary)] sm:inline"
                >
                  {formatCompactRepoPath(sourceTreeResult.plistPath)}
                </span>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={importing}
                  onClick={() => void handlePickPlist()}
                >
                  {t('overview.import.chooseOtherPlist')}
                </Button>
                <Tooltip content={t('overview.import.rescan')} side="top">
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8 rounded-[var(--radius-sm)]"
                    aria-label={t('overview.import.rescan')}
                    disabled={importing}
                    onClick={() => void runSourceTreeScan(customPlistPath, false)}
                  >
                    <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.65} />
                  </Button>
                </Tooltip>
              </div>
            </div>
          ) : (
            <div className="space-y-3 rounded-[var(--radius-subpanel)] border border-dashed border-[var(--border-hover)] bg-[var(--surface)] px-5 py-6 text-center">
              <p className="type-body-medium text-[var(--text-primary)]">
                {t('overview.import.sourcetreeNotFoundTitle')}
              </p>
              <p className="type-compact mx-auto max-w-[440px] text-[var(--text-tertiary)]">
                {t('overview.import.sourcetreeNotFoundDesc')}
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                <Button variant="secondary" size="sm" onClick={() => void handlePickPlist()}>
                  {t('overview.import.choosePlist')}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setSourceTab('folder')}>
                  {t('overview.import.switchToFolder')}
                </Button>
              </div>
            </div>
          )
        ) : (
          <div className="space-y-2.5">
            <div className="flex items-center gap-2">
              <div className="flex h-9 min-w-0 flex-1 items-center rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3">
                <input
                  type="text"
                  value={folderPath}
                  disabled={importing || folderLoading}
                  onChange={(event) => setFolderPath(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && folderPath.trim()) {
                      event.preventDefault()
                      void runFolderScan(folderPath)
                    }
                  }}
                  aria-label={t('overview.import.folderPathAria')}
                  placeholder={t('overview.import.folderPlaceholder')}
                  spellCheck={false}
                  autoComplete="off"
                  className="type-code min-w-0 w-full bg-transparent text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)] outline-none"
                />
              </div>
              <Button
                variant="secondary"
                size="md"
                disabled={importing || folderLoading}
                leftIcon={<FolderOpen className="h-4 w-4" strokeWidth={1.65} />}
                onClick={() => void handlePickFolder()}
                className="shrink-0"
              >
                {t('overview.import.chooseFolder')}
              </Button>
              {folderPath.trim() && (
                <Tooltip content={t('overview.import.rescan')} side="top">
                  <Button
                    variant="secondary"
                    size="icon"
                    aria-label={t('overview.import.rescan')}
                    disabled={importing || folderLoading}
                    onClick={() => void runFolderScan(folderPath)}
                  >
                    <RefreshCw
                      className={cn('h-4 w-4', folderLoading && 'animate-spin')}
                      strokeWidth={1.65}
                    />
                  </Button>
                </Tooltip>
              )}
            </div>

            {folderLoading && (
              <div className="type-compact flex items-center gap-2 text-[var(--text-tertiary)]">
                <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" strokeWidth={1.75} />
                <span>{t('overview.import.scanningFolder')}</span>
              </div>
            )}

            {folderError && (
              <div className="type-compact rounded-[var(--radius-control)] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3 py-2 text-[var(--danger)] [overflow-wrap:anywhere]">
                {folderError}
              </div>
            )}

            {folderResult?.truncated && (
              <div className="type-meta rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3 py-2 text-[var(--warning)]">
                {t('overview.import.truncatedHint', { count: folderResult.items.length })}
              </div>
            )}

            {!folderLoading && !folderResult && !folderError && (
              <div className="space-y-3 rounded-[var(--radius-subpanel)] border border-dashed border-[var(--border-hover)] bg-[var(--surface)] px-5 py-6 text-center">
                <p className="type-body-medium text-[var(--text-primary)]">
                  {t('overview.import.folderEmptyTitle')}
                </p>
                <p className="type-compact mx-auto max-w-[440px] text-[var(--text-tertiary)]">
                  {t('overview.import.folderEmptyDesc')}
                </p>
                <div className="pt-1">
                  <Button
                    variant="secondary"
                    size="sm"
                    leftIcon={<FolderOpen className="h-3.5 w-3.5" strokeWidth={1.65} />}
                    onClick={() => void handlePickFolder()}
                  >
                    {t('overview.import.chooseFolder')}
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* 候选仓库筛选与列表 */}
        {!isLoading && currentItems.length > 0 && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex h-8 min-w-[180px] flex-1 items-center gap-2 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-2.5 text-[var(--text-tertiary)] transition-[border-color] duration-150 focus-within:border-[var(--border-hover)]">
                <Search aria-hidden="true" className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
                <input
                  ref={searchInputRef}
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape' && query) {
                      event.preventDefault()
                      event.stopPropagation()
                      setQuery('')
                    }
                  }}
                  placeholder={t('overview.import.searchPlaceholder')}
                  aria-label={t('overview.import.searchPlaceholder')}
                  spellCheck={false}
                  autoComplete="off"
                  className="type-compact min-w-0 flex-1 bg-transparent text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)] outline-none [&::-webkit-search-cancel-button]:hidden"
                />
                {query && (
                  <button
                    type="button"
                    onClick={() => {
                      setQuery('')
                      searchInputRef.current?.focus()
                    }}
                    aria-label={t('overview.clearSearch')}
                    className="focus-ring inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-pill)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3 w-3" strokeWidth={1.75} />
                  </button>
                )}
              </label>

              <div
                role="group"
                aria-label={t('overview.import.filterAria')}
                className="inline-flex h-8 items-center gap-0.5 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-[3px]"
              >
                {(
                  [
                    { id: 'all' as const, label: t('overview.import.filterAll'), count: currentItems.length },
                    {
                      id: 'with-remote' as const,
                      label: t('overview.import.filterWithRemote'),
                      count: withRemoteCount,
                    },
                  ] as const
                ).map((opt) => {
                  const active = filterMode === opt.id
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setFilterMode(opt.id)}
                      className={cn(
                        'focus-ring inline-flex h-6 cursor-pointer items-center gap-1 rounded-[var(--radius-sm)] border px-2 transition-[color,background-color,border-color] duration-150',
                        active
                          ? 'type-meta font-medium border-[var(--border)] bg-[var(--surface)] text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                          : 'type-meta border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                      )}
                    >
                      <span>{opt.label}</span>
                      <span className="type-badge font-mono tabular-nums text-[var(--text-quaternary)]">
                        {opt.count}
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>

            {visibleAvailablePaths.length > 0 && (
              <div className="flex items-center justify-between gap-3 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 py-2">
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={
                    selectAllState === 'all'
                      ? true
                      : selectAllState === 'partial'
                        ? 'mixed'
                        : false
                  }
                  disabled={importing}
                  onClick={handleToggleAll}
                  className="focus-ring flex cursor-pointer items-center gap-2.5 rounded-[var(--radius-xs)] text-left"
                >
                  <MonoCheckbox state={selectAllState} />
                  <span className="type-compact-medium text-[var(--text-primary)]">
                    {t('overview.import.selectAll')}
                  </span>
                </button>
                <span className="type-meta-mono tabular-nums text-[var(--text-tertiary)]">
                  {t('overview.import.selectedCount', {
                    selected: payloadItems.length,
                    total: totalAvailableCount,
                  })}
                </span>
              </div>
            )}

            {filteredItems.length === 0 ? (
              <div className="type-compact rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)] px-4 py-8 text-center text-[var(--text-tertiary)]">
                {t('overview.import.noFilterMatches')}
              </div>
            ) : (
              <div className="space-y-3">
                {showGrouped ? (
                  buckets.map((bucket) => {
                    const bucketAvailablePaths = bucket.items
                      .filter((item) => item.status === 'available')
                      .map((item) => item.path)
                    const bucketState = computeBatchSelectState(
                      bucketAvailablePaths,
                      currentSelected,
                    )
                    return (
                      <div
                        key={bucket.key}
                        className="overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)]"
                      >
                        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-raised)] px-3 py-1.5">
                          {bucketAvailablePaths.length > 0 ? (
                            <button
                              type="button"
                              role="checkbox"
                              aria-checked={
                                bucketState === 'all'
                                  ? true
                                  : bucketState === 'partial'
                                    ? 'mixed'
                                    : false
                              }
                              disabled={importing}
                              onClick={() => handleToggleBucket(bucketAvailablePaths)}
                              className="focus-ring flex cursor-pointer items-center gap-2 rounded-[var(--radius-xs)] text-left"
                            >
                              <MonoCheckbox state={bucketState} />
                              <span className="type-meta font-medium text-[var(--text-secondary)]">
                                {bucket.label}
                              </span>
                            </button>
                          ) : (
                            <span className="type-meta font-medium text-[var(--text-secondary)]">
                              {bucket.label}
                            </span>
                          )}
                          <span className="type-meta-mono tabular-nums text-[var(--text-quaternary)]">
                            {bucket.items.length}
                          </span>
                        </div>
                        <div className="divide-y divide-[var(--border-subtle)]">
                          {bucket.items.map(renderRepoRow)}
                        </div>
                      </div>
                    )
                  })
                ) : regular.length > 0 ? (
                  <div className="overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)]">
                    <div className="divide-y divide-[var(--border-subtle)]">
                      {regular.map(renderRepoRow)}
                    </div>
                  </div>
                ) : null}

                {unavailable.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="type-meta font-medium text-[var(--text-tertiary)]">
                        {t('overview.import.unavailableSection')}
                      </span>
                      <span className="type-meta-mono tabular-nums text-[var(--text-quaternary)]">
                        {unavailable.length}
                      </span>
                    </div>
                    <div className="overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)]">
                      <div className="divide-y divide-[var(--border-subtle)]">
                        {unavailable.map((item) => (
                          <div
                            key={item.path}
                            className="flex min-h-[42px] items-center justify-between gap-3 px-3 py-2 opacity-65"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="type-compact-medium truncate text-[var(--text-secondary)]">
                                {item.name}
                              </div>
                              <div
                                title={item.path}
                                className="type-meta-mono truncate text-[var(--text-tertiary)]"
                              >
                                {formatCompactRepoPath(item.path, currentRootPath)}
                              </div>
                            </div>
                            <CapsuleBadge
                              variant={item.status === 'missing' ? 'warning' : 'subtle'}
                            >
                              {item.status === 'missing'
                                ? t('overview.import.missingBadge')
                                : t('overview.import.notGitBadge')}
                            </CapsuleBadge>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {!isLoading &&
          currentItems.length === 0 &&
          ((sourceTab === 'sourcetree' && sourceTreeResult?.detected) ||
            (sourceTab === 'folder' && folderResult !== null)) && (
            <div className="type-compact rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)] px-4 py-8 text-center text-[var(--text-tertiary)]">
              {sourceTab === 'sourcetree'
                ? t('overview.import.sourcetreeEmpty')
                : t('overview.import.folderNoRepos')}
            </div>
          )}

        {importError && (
          <div className="type-compact rounded-[var(--radius-control)] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3 py-2 text-[var(--danger)] [overflow-wrap:anywhere]">
            {importError}
          </div>
        )}
      </div>
    </Dialog>
  )
}
