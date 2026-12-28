import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { Check, Minus, Search, X } from 'lucide-react'
import { Button, CapsuleBadge, Dialog, Eyebrow } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import type { BranchInfo, PullStrategy, RemoteInfo, TagInfo } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { isProtectedPushBranch } from './rebase-helpers'
import {
  buildPullCommandPreview,
  buildPushSelectionSummary,
  buildSyncConfirmContent,
  computeSelectAllState,
  detectMultipleRemotes,
  filterPushableBranches,
  formatRepoDisplay,
  getDefaultSelectedPushBranches,
  getForcePushGuardState,
  getSinglePushForceGuardState,
  hasNonDefaultUpstreamDisplay,
  isBranchDiverged,
  isNoRemoteBlockedSync,
  resolveDefaultSelectedPushRemotes,
  sortPushableBranches,
  togglePushRemoteSelection,
  toggleRangeBranchSelection,
  toggleSelectAllVisible,
  type SyncAction,
  type SyncConfirmContent,
  type SyncConfirmOptions,
  type SyncContext,
} from './sync-helpers'

const BRANCH_ROW_HEIGHT = 36
const BRANCH_LIST_MAX_HEIGHT = 268

export interface SyncConfirmDialogProps {
  action: SyncAction | null
  context: SyncContext | null
  branches?: readonly BranchInfo[]
  tags?: readonly TagInfo[]
  remotes?: readonly RemoteInfo[]
  defaultPushRemotes?: readonly string[]
  defaultPullStrategy?: PullStrategy
  onCancel: () => void
  onConfirm: (
    action: SyncAction,
    selectedBranches?: string[],
    pushTags?: boolean,
    targetRemotes?: string[],
    options?: SyncConfirmOptions,
  ) => void
  onConfigureRemotes?: () => void
}

function MonoCheckbox({ state }: { state: 'none' | 'partial' | 'all' }) {
  const checked = state !== 'none'
  return (
    <span
      aria-hidden="true"
      className={cn(
        'inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[var(--radius-xs)] border transition-[background-color,border-color,color] duration-150',
        checked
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

function ForcePushGuardSection({
  showForceOption,
  forceWithLease,
  onForceWithLeaseChange,
  blockedByProtected,
  protectedBranchListText,
}: {
  showForceOption: boolean
  forceWithLease: boolean
  onForceWithLeaseChange: (next: boolean) => void
  blockedByProtected: boolean
  protectedBranchListText: string
}) {
  const { t } = useI18n()

  return (
    <>
      {showForceOption && (
        <label className="flex cursor-pointer items-start gap-2.5 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-2.5">
          <input
            type="checkbox"
            checked={forceWithLease}
            onChange={(event) => onForceWithLeaseChange(event.target.checked)}
            className="focus-ring mt-0.5 h-4 w-4 shrink-0 rounded-[var(--radius-2xs)] accent-[var(--danger)]"
          />
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="type-compact-medium text-[var(--text-primary)]">
              {t('sync.push.forceWithLeaseTitle')}
            </div>
            <p className="type-meta text-[var(--text-secondary)]">
              {t('sync.push.forceWithLeaseDesc')}
            </p>
          </div>
        </label>
      )}

      {blockedByProtected && (
        <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3.5 py-2.5">
          <Eyebrow className="text-[var(--danger)]">PROTECTED BRANCH</Eyebrow>
          <p className="type-compact text-[var(--text-primary)]">
            {t('sync.push.protectedBlockedDesc', {
              branches: protectedBranchListText,
            })}
          </p>
        </div>
      )}
    </>
  )
}

interface MultiPushConfirmBodyProps {
  remoteSelectorSection: ReactNode
  sortedLocalBranches: readonly BranchInfo[]
  filteredBranches: readonly BranchInfo[]
  query: string
  onQueryChange: (next: string) => void
  searchInputRef: RefObject<HTMLInputElement>
  listScrollRef: RefObject<HTMLDivElement>
  selectAllState: 'none' | 'partial' | 'all'
  selectedNames: ReadonlySet<string>
  visibleSelectedCount: number
  selectedBranchInfos: readonly BranchInfo[]
  isDetached: boolean
  hasMultipleRemotes: boolean
  showRemoteSelector: boolean
  selectedRemoteNames: readonly string[]
  canPushTags: boolean
  tagsCount: number
  pushTags: boolean
  onTogglePushTags: () => void
  effectivePushTags: boolean
  selectionSummary: ReturnType<typeof buildPushSelectionSummary>
  showForceOption: boolean
  forceWithLease: boolean
  onForceWithLeaseChange: (next: boolean) => void
  effectiveForceWithLease: boolean
  blockedByProtected: boolean
  protectedBranchListText: string
  virtualizer: ReturnType<typeof useVirtualizer<HTMLDivElement, Element>>
  onToggleBranch: (index: number, shiftKey: boolean) => void
  onToggleSelectAll: () => void
  onClearSelection: () => void
}

function MultiPushConfirmBody({
  remoteSelectorSection,
  sortedLocalBranches,
  filteredBranches,
  query,
  onQueryChange,
  searchInputRef,
  listScrollRef,
  selectAllState,
  selectedNames,
  visibleSelectedCount,
  selectedBranchInfos,
  isDetached,
  hasMultipleRemotes,
  showRemoteSelector,
  selectedRemoteNames,
  canPushTags,
  tagsCount,
  pushTags,
  onTogglePushTags,
  effectivePushTags,
  selectionSummary,
  showForceOption,
  forceWithLease,
  onForceWithLeaseChange,
  effectiveForceWithLease,
  blockedByProtected,
  protectedBranchListText,
  virtualizer,
  onToggleBranch,
  onToggleSelectAll,
  onClearSelection,
}: MultiPushConfirmBodyProps) {
  const { t } = useI18n()

  return (
    <div className="space-y-3">
      {remoteSelectorSection}
      <div className="overflow-hidden rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)]">
        {sortedLocalBranches.length > 1 && (
          <div className="flex h-9 items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface)] px-3">
            <Search
              aria-hidden="true"
              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
              strokeWidth={1.65}
            />
            <input
              ref={searchInputRef}
              type="text"
              value={query}
              onChange={(event) => onQueryChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && query.length > 0) {
                  event.preventDefault()
                  event.stopPropagation()
                  onQueryChange('')
                }
              }}
              placeholder={t('sync.push.searchPlaceholder')}
              aria-label={t('sync.push.searchPlaceholder')}
              className="type-compact min-w-0 flex-1 bg-transparent text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)] outline-none"
            />
            {query.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  onQueryChange('')
                  searchInputRef.current?.focus()
                }}
                aria-label={t('sync.push.clearSearch')}
                className="focus-ring inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <X className="h-3.5 w-3.5" strokeWidth={1.75} />
              </button>
            )}
          </div>
        )}

        <div className="flex h-9 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3">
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
            disabled={filteredBranches.length === 0}
            onClick={onToggleSelectAll}
            className="focus-ring inline-flex min-w-0 items-center gap-2.5 rounded-[var(--radius-xs)] py-0.5 text-left text-[var(--text-primary)] transition-opacity duration-150 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
          >
            <MonoCheckbox state={selectAllState} />
            <span className="type-compact-medium truncate">
              {query.trim() ? t('sync.push.selectFiltered') : t('sync.push.selectAll')}
            </span>
          </button>

          <div className="flex shrink-0 items-center gap-2">
            {selectedNames.size > 0 && visibleSelectedCount === 0 && (
              <button
                type="button"
                onClick={onClearSelection}
                className="focus-ring type-meta rounded-[var(--radius-xs)] px-1.5 py-0.5 text-[var(--text-secondary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                {t('sync.push.clearSelection')}
              </button>
            )}
            <span className="type-meta-mono tabular-nums text-[var(--text-tertiary)]">
              {t('sync.push.selectedCount', {
                selected: selectedNames.size,
                total: sortedLocalBranches.length,
              })}
            </span>
          </div>
        </div>

        {filteredBranches.length === 0 ? (
          <div className="flex h-[104px] items-center justify-center bg-[var(--surface)] px-4 text-center">
            <span className="type-compact text-[var(--text-tertiary)]">
              {t('branch.empty')}
            </span>
          </div>
        ) : (
          <div
            ref={listScrollRef}
            role="group"
            aria-label={t('sync.confirm.pushBranchesTitle')}
            style={{
              height: Math.min(
                filteredBranches.length * BRANCH_ROW_HEIGHT + 8,
                BRANCH_LIST_MAX_HEIGHT,
              ),
            }}
            className="overflow-y-auto overscroll-contain bg-[var(--surface)]"
          >
            <div
              className="relative w-full"
              style={{ height: `${virtualizer.getTotalSize()}px` }}
            >
              {virtualizer.getVirtualItems().map((vItem) => {
                const branch = filteredBranches[vItem.index]
                if (!branch) return null
                const checked = selectedNames.has(branch.name)
                const isCurrent = branch.isCurrent && !isDetached
                const showUpstream = hasNonDefaultUpstreamDisplay(
                  branch,
                  hasMultipleRemotes,
                )
                const isUnpublished = !branch.upstream
                const isDiverged = isBranchDiverged(branch)
                const isProtected = isProtectedPushBranch(branch)

                return (
                  <div
                    key={branch.name}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      height: `${vItem.size}px`,
                      transform: `translateY(${vItem.start}px)`,
                    }}
                    className="flex items-center px-1.5"
                  >
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={checked}
                      onClick={(event) =>
                        onToggleBranch(vItem.index, event.shiftKey)
                      }
                      className={cn(
                        'focus-ring flex h-[34px] w-full items-center justify-between gap-2.5 rounded-[var(--radius-sm)] px-2 text-left cursor-pointer',
                        'transition-[background-color,color] duration-150',
                        checked
                          ? 'bg-[var(--selected)] text-[var(--text-primary)]'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-2.5">
                        <MonoCheckbox state={checked ? 'all' : 'none'} />
                        <span
                          className={cn(
                            'type-compact truncate font-mono',
                            checked && 'font-medium text-[var(--text-primary)]',
                          )}
                        >
                          {branch.name}
                        </span>
                        {isCurrent && (
                          <CapsuleBadge variant="subtle" className="shrink-0">
                            {t('branch.currentBadge')}
                          </CapsuleBadge>
                        )}
                        {isProtected && showForceOption && (
                          <CapsuleBadge variant="subtle" className="shrink-0">
                            {t('sync.push.protectedBadge')}
                          </CapsuleBadge>
                        )}
                      </span>

                      <span className="flex shrink-0 items-center gap-1.5">
                        {showUpstream && branch.upstream && (
                          <span className="type-meta-mono max-w-[140px] truncate text-[var(--text-tertiary)]">
                            → {branch.upstream}
                          </span>
                        )}
                        {isUnpublished && (
                          <CapsuleBadge variant="dashed" className="shrink-0">
                            {t('sync.push.unpublishedBadge')}
                          </CapsuleBadge>
                        )}
                        {isDiverged ? (
                          <CapsuleBadge variant="warning" mono className="shrink-0">
                            {t('sync.push.divergedBadge', {
                              ahead: branch.ahead,
                              behind: branch.behind,
                            })}
                          </CapsuleBadge>
                        ) : (
                          <>
                            {branch.ahead > 0 && (
                              <span className="type-meta-mono tabular-nums text-[var(--info)]">
                                ↑{branch.ahead}
                              </span>
                            )}
                            {branch.behind > 0 && (
                              <span className="type-meta-mono tabular-nums text-[var(--warning)]">
                                ↓{branch.behind}
                              </span>
                            )}
                          </>
                        )}
                      </span>
                    </button>
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </div>

      {canPushTags && (
        <button
          type="button"
          role="checkbox"
          aria-checked={pushTags}
          onClick={onTogglePushTags}
          className={cn(
            'focus-ring flex h-9 w-full items-center gap-2.5 rounded-[var(--radius-control)] border px-3 text-left cursor-pointer',
            'transition-[background-color,border-color,color] duration-150',
            pushTags
              ? 'border-[var(--border-hover)] bg-[var(--selected)] text-[var(--text-primary)]'
              : 'border-[var(--border)] bg-[var(--surface-raised)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
          )}
        >
          <MonoCheckbox state={pushTags ? 'all' : 'none'} />
          <span className="type-compact-medium truncate">
            {showRemoteSelector && selectedRemoteNames.length > 1
              ? t('sync.push.alsoPushTagsToSelected', { count: tagsCount })
              : t('sync.push.alsoPushTags', { count: tagsCount })}
          </span>
        </button>
      )}

      {selectedBranchInfos.length === 0 ? (
        effectivePushTags ? (
          <div className="flex items-center justify-between gap-3 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] px-3.5 py-2.5">
            <span className="type-compact-medium min-w-0 truncate text-[var(--text-primary)]">
              {showRemoteSelector && selectedRemoteNames.length > 0
                ? t('sync.push.tagsOnlyToRemotes', {
                    count: tagsCount,
                    remotes: selectedRemoteNames.join(' · '),
                  })
                : t('sync.push.tagsOnlySummary', { count: tagsCount })}
            </span>
          </div>
        ) : (
          <p className="type-compact px-1 text-[var(--text-tertiary)]">
            {selectionSummary.primaryText}
          </p>
        )
      ) : (
        <div className="flex items-center justify-between gap-3 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] px-3.5 py-2.5">
          <span
            className={cn(
              'min-w-0 truncate text-[var(--text-primary)]',
              selectedBranchInfos.length === 1
                ? 'type-meta-mono'
                : 'type-compact-medium',
            )}
          >
            {selectionSummary.primaryText}
          </span>
          {selectionSummary.secondaryText && (
            <span className="type-meta shrink-0 text-[var(--text-tertiary)]">
              {selectionSummary.secondaryText}
            </span>
          )}
        </div>
      )}

      <ForcePushGuardSection
        showForceOption={showForceOption}
        forceWithLease={forceWithLease}
        onForceWithLeaseChange={onForceWithLeaseChange}
        blockedByProtected={blockedByProtected}
        protectedBranchListText={protectedBranchListText}
      />

      {selectionSummary.warning && !effectiveForceWithLease && (
        <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-2.5">
          <Eyebrow className="text-[var(--warning)]">NOTE</Eyebrow>
          <p className="type-compact text-[var(--text-primary)]">
            {selectionSummary.warning}
          </p>
        </div>
      )}
    </div>
  )
}

interface SingleSyncConfirmBodyProps {
  remoteSelectorSection: ReactNode
  content: SyncConfirmContent
  displayAction: SyncAction | null
  repoName: string
  isPullMode: boolean
  pullStrategy: PullStrategy
  onPullStrategyChange: (next: PullStrategy) => void
  pullStrategyOptions: readonly { id: PullStrategy; label: string; desc: string }[]
  activePullStrategyMeta: { id: PullStrategy; label: string; desc: string }
  pullAutostash: boolean
  onPullAutostashChange: (next: boolean) => void
  rememberPullStrategy: boolean
  onRememberPullStrategyChange: (next: boolean) => void
  showForceOption: boolean
  forceWithLease: boolean
  onForceWithLeaseChange: (next: boolean) => void
  effectiveForceWithLease: boolean
  blockedByProtected: boolean
  protectedBranchListText: string
}

function SingleSyncConfirmBody({
  remoteSelectorSection,
  content,
  displayAction,
  repoName,
  isPullMode,
  pullStrategy,
  onPullStrategyChange,
  pullStrategyOptions,
  activePullStrategyMeta,
  pullAutostash,
  onPullAutostashChange,
  rememberPullStrategy,
  onRememberPullStrategyChange,
  showForceOption,
  forceWithLease,
  onForceWithLeaseChange,
  effectiveForceWithLease,
  blockedByProtected,
  protectedBranchListText,
}: SingleSyncConfirmBodyProps) {
  const { t } = useI18n()

  return (
    <div className="space-y-3.5">
      {remoteSelectorSection}
      <dl className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)]">
        {content.rows.map((row) => (
          <div
            key={row.label}
            className="flex items-start justify-between gap-4 px-3.5 py-2.5"
          >
            <dt className="type-compact shrink-0 text-[var(--text-tertiary)]">
              {row.label}
            </dt>
            <dd
              className={cn(
                'min-w-0 break-words text-right text-[var(--text-primary)]',
                row.mono ? 'type-meta-mono tabular-nums' : 'type-compact-medium',
              )}
            >
              {row.value}
            </dd>
          </div>
        ))}
      </dl>

      {isPullMode && (
        <>
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="type-compact-medium text-[var(--text-secondary)]">
                {t('sync.pull.strategyLabel')}
              </span>
              <span className="type-meta-mono truncate text-[var(--text-tertiary)]">
                {buildPullCommandPreview(pullStrategy, pullAutostash)}
              </span>
            </div>

            <div
              role="radiogroup"
              aria-label={t('sync.pull.strategyLabel')}
              className="grid grid-cols-3 gap-1 rounded-[var(--radius-pill)] border border-[var(--border-subtle)] bg-[var(--surface-raised)] p-1"
            >
              {pullStrategyOptions.map((option) => {
                const active = pullStrategy === option.id
                return (
                  <button
                    key={option.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => onPullStrategyChange(option.id)}
                    className={cn(
                      'focus-ring type-meta h-7 cursor-pointer truncate rounded-[var(--radius-pill)] px-2 transition-[background-color,color,border-color] duration-150',
                      active
                        ? 'border border-[var(--border-hover)] bg-[var(--surface)] font-medium text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                        : 'border border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    {option.label}
                  </button>
                )
              })}
            </div>

            <p className="type-meta text-[var(--text-secondary)]">
              {activePullStrategyMeta.desc}
            </p>
          </div>

          <div className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-raised)]">
            <label className="flex cursor-pointer items-center justify-between gap-3 px-3.5 py-2.5">
              <span className="type-compact text-[var(--text-primary)]">
                {t('sync.pull.autostashLabel')}
              </span>
              <input
                type="checkbox"
                checked={pullAutostash}
                onChange={(event) => onPullAutostashChange(event.target.checked)}
                className="focus-ring h-4 w-4 shrink-0 rounded-[var(--radius-2xs)] accent-[var(--accent)]"
              />
            </label>
            <label className="flex cursor-pointer items-center justify-between gap-3 px-3.5 py-2.5">
              <span className="type-compact text-[var(--text-primary)]">
                {t('sync.pull.rememberStrategyLabel', {
                  repo: repoName,
                })}
              </span>
              <input
                type="checkbox"
                checked={rememberPullStrategy}
                onChange={(event) =>
                  onRememberPullStrategyChange(event.target.checked)
                }
                className="focus-ring h-4 w-4 shrink-0 rounded-[var(--radius-2xs)] accent-[var(--accent)]"
              />
            </label>
          </div>
        </>
      )}

      {displayAction === 'push' && (
        <ForcePushGuardSection
          showForceOption={showForceOption}
          forceWithLease={forceWithLease}
          onForceWithLeaseChange={onForceWithLeaseChange}
          blockedByProtected={blockedByProtected}
          protectedBranchListText={protectedBranchListText}
        />
      )}

      {content.warning &&
        !(isPullMode && pullAutostash) &&
        !(displayAction === 'push' && effectiveForceWithLease) && (
          <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-2.5">
            <Eyebrow className="text-[var(--warning)]">NOTE</Eyebrow>
            <p className="type-compact text-[var(--text-primary)]">{content.warning}</p>
          </div>
        )}
    </div>
  )
}

/**
 * 顶栏 获取 / 拉取 / 推送 二次确认弹窗（MW-L3 / MW-L4）：
 * - 默认焦点落在「取消」按钮以防止误回车触发远端操作；
 * - 推送模式在存在本地分支时提供可筛选、全选、Shift 区间多选的虚拟滚动分支列表。
 */
export function SyncConfirmDialog({
  action,
  context,
  branches = [],
  tags = [],
  remotes,
  defaultPushRemotes,
  defaultPullStrategy = 'merge',
  onCancel,
  onConfirm,
  onConfigureRemotes,
}: SyncConfirmDialogProps) {
  const { t } = useI18n()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const listScrollRef = useRef<HTMLDivElement>(null)

  const lastActionRef = useRef<SyncAction | null>(null)
  const lastContextRef = useRef<SyncContext | null>(null)
  const lastBranchesRef = useRef<readonly BranchInfo[]>([])
  const lastRemotesRef = useRef<readonly RemoteInfo[] | undefined>(undefined)
  const lastContentRef = useRef<SyncConfirmContent | null>(null)

  const open = action !== null && context !== null
  if (open) {
    lastActionRef.current = action
    lastContextRef.current = context
    lastBranchesRef.current = branches
    lastRemotesRef.current = remotes
  }

  const displayAction = action ?? lastActionRef.current
  const displayContext = context ?? lastContextRef.current
  const displayBranches = open ? branches : lastBranchesRef.current
  const displayRemotes = open ? remotes : lastRemotesRef.current

  const [selectedNames, setSelectedNames] = useState<Set<string>>(() => new Set())
  const [selectedRemoteNames, setSelectedRemoteNames] = useState<string[]>([])
  const [query, setQuery] = useState('')
  const [pushTags, setPushTags] = useState(false)
  const [pullStrategy, setPullStrategy] = useState<PullStrategy>(defaultPullStrategy)
  const [pullAutostash, setPullAutostash] = useState(false)
  const [rememberPullStrategy, setRememberPullStrategy] = useState(false)
  const [forceWithLease, setForceWithLease] = useState(false)
  const hasUserInteractedRef = useRef(false)
  const lastClickedIndexRef = useRef<number | null>(null)
  const wasOpenRef = useRef(false)

  const sortedLocalBranches = useMemo(() => {
    if (displayAction !== 'push') return []
    return sortPushableBranches(displayBranches, Boolean(displayContext?.isDetached))
  }, [displayAction, displayBranches, displayContext?.isDetached])

  const hasMultipleRemotes = useMemo(() => {
    if (displayAction !== 'push') return false
    return detectMultipleRemotes(displayBranches)
  }, [displayAction, displayBranches])

  const noRemoteMode = isNoRemoteBlockedSync(displayAction, displayRemotes)
  const showRemoteSelector =
    !noRemoteMode && displayAction === 'push' && (displayRemotes?.length ?? 0) >= 2
  const isMultiPushMode = !noRemoteMode && displayAction === 'push' && sortedLocalBranches.length > 0

  useEffect(() => {
    const becameOpen = open && !wasOpenRef.current
    wasOpenRef.current = open
    if (!open) return

    if (becameOpen) {
      setQuery('')
      setPushTags(false)
      setForceWithLease(false)
      setPullStrategy(defaultPullStrategy)
      setPullAutostash(false)
      setRememberPullStrategy(false)
      hasUserInteractedRef.current = false
      lastClickedIndexRef.current = null
      if (action === 'push') {
        const defaults = getDefaultSelectedPushBranches(
          sortedLocalBranches,
          Boolean(context?.isDetached),
        )
        setSelectedNames(new Set(defaults))
        if (remotes && remotes.length >= 2) {
          setSelectedRemoteNames(
            resolveDefaultSelectedPushRemotes(remotes, defaultPushRemotes),
          )
        } else {
          setSelectedRemoteNames([])
        }
      } else {
        setSelectedNames(new Set())
        setSelectedRemoteNames([])
      }
      return
    }

    if (action !== 'push') return

    const validNames = new Set(sortedLocalBranches.map((branch) => branch.name))
    setSelectedNames((prev) => {
      if (!hasUserInteractedRef.current && prev.size === 0) {
        const defaults = getDefaultSelectedPushBranches(
          sortedLocalBranches,
          Boolean(context?.isDetached),
        )
        return defaults.length > 0 ? new Set(defaults) : prev
      }
      let changed = false
      const next = new Set<string>()
      for (const name of prev) {
        if (validNames.has(name)) {
          next.add(name)
        } else {
          changed = true
        }
      }
      return changed ? next : prev
    })

    if (remotes && remotes.length >= 2) {
      const validRemoteSet = new Set(remotes.map((r) => r.name))
      setSelectedRemoteNames((prev) => {
        const filtered = prev.filter((name) => validRemoteSet.has(name))
        return filtered.length === prev.length ? prev : filtered
      })
    } else {
      setSelectedRemoteNames([])
    }
  }, [
    action,
    context?.isDetached,
    defaultPullStrategy,
    defaultPushRemotes,
    open,
    remotes,
    sortedLocalBranches,
  ])

  const filteredBranches = useMemo(
    () => filterPushableBranches(sortedLocalBranches, query),
    [sortedLocalBranches, query],
  )

  const selectAllState = useMemo(
    () => computeSelectAllState(filteredBranches, selectedNames),
    [filteredBranches, selectedNames],
  )

  const visibleSelectedCount = useMemo(
    () =>
      filteredBranches.reduce(
        (count, branch) => (selectedNames.has(branch.name) ? count + 1 : count),
        0,
      ),
    [filteredBranches, selectedNames],
  )

  const selectedBranchInfos = useMemo(
    () => sortedLocalBranches.filter((branch) => selectedNames.has(branch.name)),
    [sortedLocalBranches, selectedNames],
  )

  const orderedSelectedNames = useMemo(
    () => selectedBranchInfos.map((branch) => branch.name),
    [selectedBranchInfos],
  )

  const selectionSummary = useMemo(
    () =>
      buildPushSelectionSummary(
        selectedBranchInfos,
        t,
        showRemoteSelector ? selectedRemoteNames : undefined,
      ),
    [selectedBranchInfos, selectedRemoteNames, showRemoteSelector, t],
  )

  const multiForceGuard = useMemo(
    () =>
      getForcePushGuardState({
        selectedBranches: selectedBranchInfos,
        forceWithLease,
      }),
    [selectedBranchInfos, forceWithLease],
  )

  const singleForceGuard = useMemo(
    () =>
      getSinglePushForceGuardState({
        context: displayAction === 'push' && !isMultiPushMode ? displayContext : null,
        forceWithLease,
      }),
    [displayAction, displayContext, forceWithLease, isMultiPushMode],
  )

  const showForceOption = isMultiPushMode
    ? multiForceGuard.showForceOption
    : singleForceGuard.showForceOption
  const effectiveForceWithLease = isMultiPushMode
    ? multiForceGuard.effectiveForceWithLease
    : singleForceGuard.effectiveForceWithLease
  const blockedByProtected = isMultiPushMode
    ? multiForceGuard.blockedByProtected
    : singleForceGuard.blockedByProtected
  const protectedBranchListText = isMultiPushMode
    ? multiForceGuard.protectedBranches.map((b) => b.name).join(', ')
    : (singleForceGuard.protectedName ?? '')

  useEffect(() => {
    if (!showForceOption && forceWithLease) {
      setForceWithLease(false)
    }
  }, [showForceOption, forceWithLease])

  const virtualizer = useVirtualizer({
    count: isMultiPushMode ? filteredBranches.length : 0,
    getScrollElement: () => listScrollRef.current,
    estimateSize: () => BRANCH_ROW_HEIGHT,
    overscan: 8,
    paddingStart: 4,
    paddingEnd: 4,
  })

  useEffect(() => {
    if (!open || !isMultiPushMode) return
    virtualizer.measure()
  }, [open, isMultiPushMode, filteredBranches.length, virtualizer])

  useEffect(() => {
    lastClickedIndexRef.current = null
    if (listScrollRef.current) {
      listScrollRef.current.scrollTop = 0
    }
  }, [query])

  const currentContent =
    !isMultiPushMode && displayAction && displayContext
      ? buildSyncConfirmContent(displayAction, displayContext, t)
      : null
  if (currentContent) {
    lastContentRef.current = currentContent
  }
  const content = currentContent ?? lastContentRef.current

  const handleToggleBranch = (index: number, shiftKey: boolean) => {
    hasUserInteractedRef.current = true
    setSelectedNames((prev) =>
      toggleRangeBranchSelection(
        filteredBranches,
        prev,
        shiftKey ? lastClickedIndexRef.current : null,
        index,
      ),
    )
    lastClickedIndexRef.current = index
  }

  const handleToggleSelectAll = () => {
    hasUserInteractedRef.current = true
    lastClickedIndexRef.current = null
    setSelectedNames((prev) => toggleSelectAllVisible(filteredBranches, prev))
  }

  const handleClearSelection = () => {
    hasUserInteractedRef.current = true
    lastClickedIndexRef.current = null
    setSelectedNames(new Set())
  }

  const handleToggleRemote = (remoteName: string) => {
    setSelectedRemoteNames((prev) =>
      togglePushRemoteSelection(displayRemotes ?? [], prev, remoteName),
    )
  }

  const handleToggleAllRemotes = () => {
    const allNames = (displayRemotes ?? []).map((r) => r.name)
    if (allNames.length === 0) return
    setSelectedRemoteNames((prev) => (prev.length === allNames.length ? [] : allNames))
  }

  const isPullMode = !noRemoteMode && displayAction === 'pull'
  const canPushTags = isMultiPushMode && tags.length > 0
  const effectivePushTags = canPushTags && pushTags
  const hasMissingRemoteSelection = showRemoteSelector && selectedRemoteNames.length === 0
  const confirmDisabled = noRemoteMode
    ? !onConfigureRemotes
    : blockedByProtected ||
      hasMissingRemoteSelection ||
      (isMultiPushMode && orderedSelectedNames.length === 0 && !effectivePushTags)
  const useDestructiveConfirm =
    !noRemoteMode &&
    displayAction === 'push' &&
    effectiveForceWithLease &&
    !blockedByProtected
  const confirmLabel = noRemoteMode
    ? t('sync.noRemote.configureAction')
    : useDestructiveConfirm
      ? showRemoteSelector && selectedRemoteNames.length > 1
        ? t('sync.push.forceConfirmRemotes', { count: selectedRemoteNames.length })
        : isMultiPushMode && orderedSelectedNames.length > 1
          ? t('sync.push.forceConfirmCount', { count: orderedSelectedNames.length })
          : t('sync.push.forceConfirmSingle')
      : showRemoteSelector && selectedRemoteNames.length > 1
        ? t('sync.push.confirmRemotes', { count: selectedRemoteNames.length })
        : isMultiPushMode
          ? orderedSelectedNames.length === 0 && effectivePushTags
            ? t('sync.push.confirmTagsOnly')
            : orderedSelectedNames.length > 1
              ? t('sync.push.confirmCount', { count: orderedSelectedNames.length })
              : t('topbar.push')
          : (content?.confirmLabel ?? t('ui.confirm'))

  const pullStrategyOptions: {
    id: PullStrategy
    label: string
    desc: string
  }[] = useMemo(
    () => [
      {
        id: 'merge',
        label: t('sync.pull.strategyMerge'),
        desc: t('sync.pull.strategyMergeDesc'),
      },
      {
        id: 'rebase',
        label: t('sync.pull.strategyRebase'),
        desc: t('sync.pull.strategyRebaseDesc'),
      },
      {
        id: 'ff-only',
        label: t('sync.pull.strategyFfOnly'),
        desc: t('sync.pull.strategyFfOnlyDesc'),
      },
    ],
    [t],
  )
  const activePullStrategyMeta =
    pullStrategyOptions.find((opt) => opt.id === pullStrategy) ?? pullStrategyOptions[0]

  const remoteSelectorSection = showRemoteSelector && displayRemotes && (
    <div className="space-y-2 rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="type-compact-medium text-[var(--text-secondary)]">
          {t('sync.push.targetRemotesLabel')}
        </span>
        {displayRemotes.length >= 3 && (
          <button
            type="button"
            onClick={handleToggleAllRemotes}
            className="focus-ring type-meta cursor-pointer rounded-[var(--radius-xs)] px-1.5 py-0.5 text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            {t('sync.push.selectAllRemotes')}
          </button>
        )}
      </div>

      <div
        role="group"
        aria-label={t('sync.push.targetRemotesLabel')}
        className="flex flex-wrap gap-1.5"
      >
        {displayRemotes.map((remote) => {
          const checked = selectedRemoteNames.includes(remote.name)
          return (
            <button
              key={remote.name}
              type="button"
              role="checkbox"
              aria-checked={checked}
              onClick={() => handleToggleRemote(remote.name)}
              className={cn(
                'focus-ring inline-flex min-h-7 max-w-full cursor-pointer items-center gap-1.5 rounded-[var(--radius-pill)] border px-2.5 py-1 text-left transition-[background-color,border-color,color] duration-150',
                checked
                  ? 'border-transparent bg-[var(--accent)] text-[var(--on-accent)]'
                  : 'border-[var(--border)] bg-[var(--surface)] text-[var(--text-secondary)] hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]',
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  'inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[var(--radius-pill)] border',
                  checked
                    ? 'border-transparent bg-[var(--on-accent)]/20 text-[var(--on-accent)]'
                    : 'border-[var(--border-hover)] text-transparent',
                )}
              >
                <Check className="h-2.5 w-2.5" strokeWidth={2.4} />
              </span>
              <span className="type-compact-medium truncate font-mono">
                {remote.name}
              </span>
              {remote.host && (
                <span
                  className={cn(
                    'type-meta truncate font-mono',
                    checked ? 'opacity-75' : 'text-[var(--text-quaternary)]',
                  )}
                >
                  {remote.host}
                </span>
              )}
            </button>
          )
        })}
      </div>

      {hasMissingRemoteSelection && (
        <p className="type-meta text-[var(--danger)]">
          {t('sync.push.emptyRemoteSelectionHint')}
        </p>
      )}
    </div>
  )

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel()
      }}
      title={
        noRemoteMode
          ? t('sync.noRemote.title')
          : isMultiPushMode
            ? t('sync.confirm.pushBranchesTitle')
            : (content?.title ?? '')
      }
      description={
        (noRemoteMode || isMultiPushMode) && displayContext
          ? formatRepoDisplay(displayContext)
          : undefined
      }
      size={
        noRemoteMode
          ? 'sm'
          : isMultiPushMode || showRemoteSelector || isPullMode
            ? 'md'
            : 'sm'
      }
      initialFocusRef={cancelRef}
      footer={
        <>
          <Button
            ref={cancelRef}
            variant="secondary"
            size="md"
            onClick={onCancel}
          >
            {t('ui.cancel')}
          </Button>
          <Button
            variant={useDestructiveConfirm ? 'destructive' : 'primary'}
            size="md"
            disabled={confirmDisabled}
            onClick={() => {
              if (!action) return
              if (noRemoteMode) {
                onCancel()
                onConfigureRemotes?.()
                return
              }
              if (blockedByProtected || hasMissingRemoteSelection) return
              const targetRemotesArg = showRemoteSelector
                ? selectedRemoteNames
                : undefined
              if (isMultiPushMode) {
                if (orderedSelectedNames.length === 0 && !effectivePushTags) return
                onConfirm(
                  'push',
                  orderedSelectedNames,
                  effectivePushTags,
                  targetRemotesArg,
                  effectiveForceWithLease ? { forceWithLease: true } : undefined,
                )
              } else if (action === 'pull') {
                onConfirm('pull', undefined, undefined, undefined, {
                  pullStrategy,
                  pullAutostash,
                  rememberPullStrategy,
                })
              } else if (action === 'push') {
                onConfirm(
                  'push',
                  undefined,
                  undefined,
                  targetRemotesArg,
                  effectiveForceWithLease ? { forceWithLease: true } : undefined,
                )
              } else {
                onConfirm(action)
              }
            }}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      {noRemoteMode ? (
        <div className="space-y-2 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-4 py-3">
          <Eyebrow className="text-[var(--warning)]">REMOTE</Eyebrow>
          <p className="type-compact text-[var(--text-primary)]">
            {t('sync.noRemote.desc', { name: displayContext?.repoName ?? '' })}
          </p>
        </div>
      ) : isMultiPushMode ? (
        <MultiPushConfirmBody
          remoteSelectorSection={remoteSelectorSection}
          sortedLocalBranches={sortedLocalBranches}
          filteredBranches={filteredBranches}
          query={query}
          onQueryChange={setQuery}
          searchInputRef={searchInputRef}
          listScrollRef={listScrollRef}
          selectAllState={selectAllState}
          selectedNames={selectedNames}
          visibleSelectedCount={visibleSelectedCount}
          selectedBranchInfos={selectedBranchInfos}
          isDetached={Boolean(displayContext?.isDetached)}
          hasMultipleRemotes={hasMultipleRemotes}
          showRemoteSelector={showRemoteSelector}
          selectedRemoteNames={selectedRemoteNames}
          canPushTags={canPushTags}
          tagsCount={tags.length}
          pushTags={pushTags}
          onTogglePushTags={() => setPushTags((prev) => !prev)}
          effectivePushTags={effectivePushTags}
          selectionSummary={selectionSummary}
          showForceOption={showForceOption}
          forceWithLease={forceWithLease}
          onForceWithLeaseChange={setForceWithLease}
          effectiveForceWithLease={effectiveForceWithLease}
          blockedByProtected={blockedByProtected}
          protectedBranchListText={protectedBranchListText}
          virtualizer={virtualizer}
          onToggleBranch={handleToggleBranch}
          onToggleSelectAll={handleToggleSelectAll}
          onClearSelection={handleClearSelection}
        />
      ) : (
        content && (
          <SingleSyncConfirmBody
            remoteSelectorSection={remoteSelectorSection}
            content={content}
            displayAction={displayAction}
            repoName={displayContext?.repoName ?? ''}
            isPullMode={isPullMode}
            pullStrategy={pullStrategy}
            onPullStrategyChange={setPullStrategy}
            pullStrategyOptions={pullStrategyOptions}
            activePullStrategyMeta={activePullStrategyMeta}
            pullAutostash={pullAutostash}
            onPullAutostashChange={setPullAutostash}
            rememberPullStrategy={rememberPullStrategy}
            onRememberPullStrategyChange={setRememberPullStrategy}
            showForceOption={showForceOption}
            forceWithLease={forceWithLease}
            onForceWithLeaseChange={setForceWithLease}
            effectiveForceWithLease={effectiveForceWithLease}
            blockedByProtected={blockedByProtected}
            protectedBranchListText={protectedBranchListText}
          />
        )
      )}
    </Dialog>
  )
}
