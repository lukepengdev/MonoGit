import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import {
  Check,
  Cloud,
  Command,
  Download,
  FolderGit2,
  GitBranch,
  Plus,
  Search,
  X,
} from 'lucide-react'
import { CapsuleBadge, Kbd, PlatformIcon, isTopMostDialog, registerOpenDialog } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import { resolveEffectivePlatform } from '@/lib/repo-platform'
import type { BranchInfo, RepoGroupRecord, RepoRecord, RepoStatusSummary } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { getRepoUnavailableLabelKey } from '@/modules/overview/overview-helpers'
import {
  buildCommandPaletteItems,
  parseCommandPaletteInput,
  type CommandPaletteActionDescriptor,
  type CommandPaletteCategory,
  type CommandPaletteItem,
  type CommandPaletteMode,
} from './command-palette-core'

export interface CommandPaletteAction extends CommandPaletteActionDescriptor {
  onExecute: () => void
}

export interface CommandPaletteProps {
  open: boolean
  mode: CommandPaletteMode
  onOpenChange: (open: boolean) => void
  repos: readonly RepoRecord[]
  groups: readonly RepoGroupRecord[]
  summaries: Readonly<Record<string, RepoStatusSummary>>
  recentRepoIds: readonly string[]
  activeRepoId: string | null
  branches: readonly BranchInfo[]
  actions: readonly CommandPaletteAction[]
  showPlatformIcons?: boolean
  onSelectRepo: (id: string) => void
  onSelectBranch: (branch: BranchInfo) => void
  onAddRepo: () => void
  onCloneRepo?: () => void
}

const CATEGORIES: readonly CommandPaletteCategory[] = ['all', 'action', 'branch', 'repo']

function HighlightedText({ text, indices }: { text: string; indices: readonly number[] }) {
  if (indices.length === 0) return <>{text}</>
  const hit = new Set(indices)
  return (
    <>
      {Array.from(text).map((ch, idx) =>
        hit.has(idx) ? (
          <mark
            key={idx}
            className="bg-transparent font-semibold text-[var(--text-primary)] underline decoration-[var(--text-tertiary)] underline-offset-[3px]"
          >
            {ch}
          </mark>
        ) : (
          <span key={idx}>{ch}</span>
        ),
      )}
    </>
  )
}

/**
 * 统一命令面板（⌘K 全部能力 / ⌘P 纯仓库快速切换）：
 * 支持 `>` 动作 / `@` 分支 / `#` 仓库前缀过滤、Tab 切换分类胶囊与全键盘导航。
 */
export function CommandPalette({
  open,
  mode,
  onOpenChange,
  repos,
  groups,
  summaries,
  recentRepoIds,
  activeRepoId,
  branches,
  actions,
  showPlatformIcons = true,
  onSelectRepo,
  onSelectBranch,
  onAddRepo,
  onCloneRepo,
}: CommandPaletteProps) {
  const { t } = useI18n()
  const reducedMotion = useReducedMotion()

  const dialogId = useId()
  const listboxId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([])
  const previousFocusRef = useRef<HTMLElement | null>(null)

  const [query, setQuery] = useState('')
  const [category, setCategory] = useState<CommandPaletteCategory>('all')
  const [activeIndex, setActiveIndex] = useState(0)
  const [keyboardNavSeq, setKeyboardNavSeq] = useState(0)

  const parsedInput = useMemo(
    () => parseCommandPaletteInput(query, category, mode),
    [category, mode, query],
  )

  const actionById = useMemo(() => {
    const map = new Map<string, CommandPaletteAction>()
    for (const action of actions) {
      map.set(action.id, action)
    }
    return map
  }, [actions])

  const items = useMemo(
    () =>
      buildCommandPaletteItems({
        mode,
        category,
        query,
        repos,
        groups,
        recentRepoIds,
        activeRepoId,
        branches,
        actions,
        labels: {
          recent: t('switcher.sectionRecent'),
          pinned: t('shell.sidebar.pinnedTitle'),
          ungrouped: t('shell.sidebar.ungroupedTitle'),
          actions: t('commandPalette.section.actions'),
          branches: t('commandPalette.section.branches'),
          repos: t('commandPalette.section.repos'),
        },
      }),
    [
      actions,
      activeRepoId,
      branches,
      category,
      groups,
      mode,
      query,
      recentRepoIds,
      repos,
      t,
    ],
  )

  const safeIndex = items.length > 0 ? Math.min(activeIndex, items.length - 1) : 0

  useLayoutEffect(() => {
    if (!open) return
    return registerOpenDialog(dialogId)
  }, [open, dialogId])

  useEffect(() => {
    if (!open) return
    previousFocusRef.current = document.activeElement as HTMLElement | null
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    setQuery('')
    setCategory('all')
    setActiveIndex(0)
    setKeyboardNavSeq(0)

    const timer = window.setTimeout(() => {
      inputRef.current?.focus()
    }, 0)

    return () => {
      window.clearTimeout(timer)
      document.body.style.overflow = prevOverflow
      previousFocusRef.current?.focus()
    }
  }, [mode, open])

  useEffect(() => {
    if (!open || keyboardNavSeq === 0) return
    itemRefs.current[safeIndex]?.scrollIntoView({ block: 'nearest' })
  }, [keyboardNavSeq, open, safeIndex])

  const close = useCallback(() => {
    onOpenChange(false)
  }, [onOpenChange])

  useEffect(() => {
    if (!open) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isTopMostDialog(dialogId) || event.defaultPrevented) return
      if (event.key === 'Escape') {
        event.preventDefault()
        close()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [open, dialogId, close])

  const executeItem = useCallback(
    (item: CommandPaletteItem) => {
      close()
      if (item.kind === 'repo' && item.repo) {
        onSelectRepo(item.repo.id)
      } else if (item.kind === 'branch' && item.branch) {
        onSelectBranch(item.branch)
      } else if (item.kind === 'action' && item.actionId) {
        actionById.get(item.actionId)?.onExecute()
      }
    },
    [actionById, close, onSelectBranch, onSelectRepo],
  )

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    }
    if (event.key === 'Tab' && mode === 'all' && !parsedInput.prefixLocked) {
      event.preventDefault()
      const idx = CATEGORIES.indexOf(category)
      const delta = event.shiftKey ? -1 : 1
      const next = CATEGORIES[(idx + delta + CATEGORIES.length) % CATEGORIES.length]
      setCategory(next)
      setActiveIndex(0)
      return
    }
    if (event.key === 'ArrowDown' && items.length > 0) {
      event.preventDefault()
      setActiveIndex((prev) => (prev + 1) % items.length)
      setKeyboardNavSeq((prev) => prev + 1)
      return
    }
    if (event.key === 'ArrowUp' && items.length > 0) {
      event.preventDefault()
      setActiveIndex((prev) => (prev - 1 + items.length) % items.length)
      setKeyboardNavSeq((prev) => prev + 1)
      return
    }
    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
      const target = items[safeIndex]
      if (!target) return
      event.preventDefault()
      executeItem(target)
    }
  }

  const backdropTransition = reducedMotion ? motionTransitions.reduced : motionTransitions.easeSoft
  const panelTransition = reducedMotion
    ? motionTransitions.reduced
    : motionTransitions.springSnappy

  itemRefs.current.length = items.length

  let lastSection: string | null | undefined

  const ariaLabel =
    mode === 'repos' ? t('switcher.ariaLabel') : t('commandPalette.ariaLabel')
  const placeholder =
    mode === 'repos' ? t('switcher.placeholder') : t('commandPalette.placeholder')

  const tree = (
    <AnimatePresence>
      {open && (
        <div className="fixed inset-0 z-50 flex items-start justify-center px-3 pt-[min(11vh,84px)]">
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={backdropTransition}
            onClick={close}
            className="fixed inset-0 bg-[var(--overlay-backdrop)] backdrop-blur-[6px]"
          />

          <motion.div
            role="dialog"
            aria-modal="true"
            aria-label={ariaLabel}
            initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -6, scale: 0.98 }}
            animate={reducedMotion ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
            exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -6, scale: 0.98 }}
            transition={panelTransition}
            className={cn(
              'relative z-10 flex w-full flex-col overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-elevated)] outline-none',
              mode === 'repos' ? 'max-w-[500px]' : 'max-w-[560px]',
            )}
          >
            {/* 搜索输入栏 */}
            <div className="flex h-12 shrink-0 items-center gap-2.5 border-b border-[var(--border-subtle)] px-4">
              <Search
                aria-hidden="true"
                className="h-4 w-4 shrink-0 text-[var(--text-tertiary)]"
                strokeWidth={1.65}
              />
              <input
                ref={inputRef}
                type="text"
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={true}
                aria-controls={listboxId}
                aria-activedescendant={
                  items[safeIndex] ? `${listboxId}-opt-${safeIndex}` : undefined
                }
                aria-label={ariaLabel}
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value)
                  setActiveIndex(0)
                }}
                onKeyDown={handleInputKeyDown}
                placeholder={placeholder}
                spellCheck={false}
                autoComplete="off"
                className="type-body min-w-0 flex-1 bg-transparent text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)] outline-none"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => {
                    setQuery('')
                    setActiveIndex(0)
                    inputRef.current?.focus()
                  }}
                  aria-label={t('overview.clearSearch')}
                  className="focus-ring inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" strokeWidth={1.75} />
                </button>
              )}
            </div>

            {/* 分类胶囊条（仅 ⌘K 模式显示） */}
            {mode === 'all' && (
              <div className="flex shrink-0 items-center gap-1 border-b border-[var(--border-subtle)] bg-[var(--surface-raised)] px-3 py-1.5">
                {CATEGORIES.map((cat) => {
                  const active = parsedInput.effectiveCategory === cat
                  return (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => {
                        setCategory(cat)
                        setActiveIndex(0)
                        inputRef.current?.focus()
                      }}
                      className={cn(
                        'type-meta focus-ring inline-flex h-6 items-center rounded-[var(--radius-pill)] border px-2.5 cursor-pointer transition-[color,background-color,border-color] duration-150',
                        active
                          ? 'border-[var(--accent)] bg-[var(--accent)] font-medium text-[var(--on-accent)]'
                          : 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                      )}
                    >
                      {t(`commandPalette.tab.${cat}` as const)}
                    </button>
                  )
                })}
                <span className="type-meta ml-auto hidden text-[var(--text-quaternary)] sm:inline">
                  {t('commandPalette.tabHint')}
                </span>
              </div>
            )}

            {/* 候选列表 */}
            <div
              id={listboxId}
              role="listbox"
              aria-label={ariaLabel}
              className="max-h-[min(440px,58vh)] overflow-y-auto overscroll-contain p-1.5"
            >
              {items.length === 0 ? (
                <div className="type-compact py-8 text-center text-[var(--text-tertiary)]">
                  {mode === 'repos'
                    ? repos.length === 0
                      ? t('switcher.emptyQuery')
                      : t('switcher.noMatches', { query: query.trim() })
                    : t('commandPalette.emptyMatches', { query: query.trim() })}
                </div>
              ) : (
                items.map((item, idx) => {
                  const showSection = item.section !== null && item.section !== lastSection
                  lastSection = item.section
                  const isHighlighted = idx === safeIndex

                  if (item.kind === 'repo' && item.repo) {
                    const repo = item.repo
                    const summary = summaries[repo.path]
                    const changeCount = summary?.changeCount ?? 0
                    const ahead = summary?.ahead ?? 0
                    const behind = summary?.behind ?? 0
                    const branch = summary?.branch ?? repo.headLabel
                    const isCurrent = repo.id === activeRepoId

                    return (
                      <div key={item.id}>
                        {showSection && (
                          <div className="type-meta px-2.5 pb-1 pt-2.5 font-medium text-[var(--text-quaternary)] first:pt-1.5">
                            {item.section}
                          </div>
                        )}
                        <button
                          ref={(el) => {
                            itemRefs.current[idx] = el
                          }}
                          id={`${listboxId}-opt-${idx}`}
                          type="button"
                          role="option"
                          aria-selected={isHighlighted}
                          title={repo.path}
                          onMouseMove={() => {
                            if (activeIndex !== idx) setActiveIndex(idx)
                          }}
                          onClick={() => executeItem(item)}
                          className={cn(
                            'focus-ring flex min-h-[34px] w-full cursor-pointer items-center gap-2.5 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left',
                            'transition-[background-color,color] duration-150',
                            isHighlighted
                              ? 'bg-[var(--selected-strong)] text-[var(--text-primary)]'
                              : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                          )}
                        >
                          {showPlatformIcons ? (
                            <PlatformIcon
                              kind={resolveEffectivePlatform(repo).primary}
                              size={14}
                              className="text-[var(--text-tertiary)]"
                            />
                          ) : (
                            <FolderGit2
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                              strokeWidth={1.65}
                            />
                          )}
                          <span
                            className={cn(
                              'type-compact min-w-0 [overflow-wrap:anywhere]',
                              isCurrent && 'font-medium text-[var(--text-primary)]',
                            )}
                          >
                            <HighlightedText text={item.title} indices={item.matchIndices} />
                          </span>

                          {item.groupLabel && (
                            <span className="type-meta shrink-0 text-[var(--text-quaternary)]">
                              {item.groupLabel}
                            </span>
                          )}

                          <span className="ml-auto flex shrink-0 items-center gap-2.5 pl-2">
                            {summary?.error ? (
                              <span
                                title={summary.error}
                                className="type-meta inline-flex items-center gap-1.5 text-[var(--danger)]"
                              >
                                <span
                                  aria-hidden="true"
                                  className="h-1.5 w-1.5 rounded-[var(--radius-pill)] bg-[var(--danger)]"
                                />
                                {t(getRepoUnavailableLabelKey(summary))}
                              </span>
                            ) : (
                              <>
                                {changeCount > 0 && (
                                  <span className="type-meta-mono inline-flex items-center gap-1 text-[var(--text-secondary)]">
                                    <span
                                      aria-hidden="true"
                                      className="h-1.5 w-1.5 rounded-[var(--radius-pill)] bg-[var(--warning)]"
                                    />
                                    {changeCount}
                                  </span>
                                )}
                                {ahead > 0 && (
                                  <span className="type-meta-mono text-[var(--text-tertiary)]">
                                    ↑{ahead}
                                  </span>
                                )}
                                {behind > 0 && (
                                  <span className="type-meta-mono text-[var(--text-tertiary)]">
                                    ↓{behind}
                                  </span>
                                )}
                                {branch && (
                                  <span className="type-meta-mono max-w-[140px] truncate text-[var(--text-tertiary)]">
                                    {branch}
                                  </span>
                                )}
                              </>
                            )}
                            <span className="inline-flex w-3.5 shrink-0 items-center justify-center">
                              {isCurrent && (
                                <Check
                                  aria-hidden="true"
                                  className="h-3.5 w-3.5 text-[var(--text-primary)]"
                                  strokeWidth={1.85}
                                />
                              )}
                            </span>
                          </span>
                        </button>
                      </div>
                    )
                  }

                  if (item.kind === 'branch' && item.branch) {
                    const branch = item.branch
                    return (
                      <div key={item.id}>
                        {showSection && (
                          <div className="type-meta px-2.5 pb-1 pt-2.5 font-medium text-[var(--text-quaternary)] first:pt-1.5">
                            {item.section}
                          </div>
                        )}
                        <button
                          ref={(el) => {
                            itemRefs.current[idx] = el
                          }}
                          id={`${listboxId}-opt-${idx}`}
                          type="button"
                          role="option"
                          aria-selected={isHighlighted}
                          onMouseMove={() => {
                            if (activeIndex !== idx) setActiveIndex(idx)
                          }}
                          onClick={() => executeItem(item)}
                          className={cn(
                            'focus-ring flex min-h-[36px] w-full cursor-pointer items-center gap-2.5 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left',
                            'transition-[background-color,color] duration-150',
                            isHighlighted
                              ? 'bg-[var(--selected-strong)] text-[var(--text-primary)]'
                              : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                          )}
                        >
                          {branch.isRemote ? (
                            <Cloud
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                              strokeWidth={1.65}
                            />
                          ) : (
                            <GitBranch
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                              strokeWidth={1.65}
                            />
                          )}
                          <div className="min-w-0 flex-1">
                            <div
                              className={cn(
                                'type-compact font-mono truncate',
                                branch.isCurrent && 'font-medium text-[var(--text-primary)]',
                              )}
                            >
                              <HighlightedText text={item.title} indices={item.matchIndices} />
                            </div>
                            {item.subtitle && (
                              <div className="type-meta truncate text-[var(--text-quaternary)]">
                                {item.subtitle}
                              </div>
                            )}
                          </div>
                          {branch.isCurrent && (
                            <Check
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 text-[var(--text-primary)]"
                              strokeWidth={1.85}
                            />
                          )}
                        </button>
                      </div>
                    )
                  }

                  return (
                    <div key={item.id}>
                      {showSection && (
                        <div className="type-meta px-2.5 pb-1 pt-2.5 font-medium text-[var(--text-quaternary)] first:pt-1.5">
                          {item.section}
                        </div>
                      )}
                      <button
                        ref={(el) => {
                          itemRefs.current[idx] = el
                        }}
                        id={`${listboxId}-opt-${idx}`}
                        type="button"
                        role="option"
                        aria-selected={isHighlighted}
                        onMouseMove={() => {
                          if (activeIndex !== idx) setActiveIndex(idx)
                        }}
                        onClick={() => executeItem(item)}
                        className={cn(
                          'focus-ring flex min-h-[36px] w-full cursor-pointer items-center gap-2.5 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left',
                          'transition-[background-color,color] duration-150',
                          isHighlighted
                            ? 'bg-[var(--selected-strong)] text-[var(--text-primary)]'
                            : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                        )}
                      >
                        <Command
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="type-compact truncate text-[var(--text-primary)]">
                            <HighlightedText text={item.title} indices={item.matchIndices} />
                          </div>
                          {item.subtitle && (
                            <div className="type-meta truncate text-[var(--text-quaternary)]">
                              {item.subtitle}
                            </div>
                          )}
                        </div>
                        {item.badge && (
                          <CapsuleBadge variant="subtle">{item.badge}</CapsuleBadge>
                        )}
                        {item.shortcut && <Kbd>{item.shortcut}</Kbd>}
                      </button>
                    </div>
                  )
                })
              )}
            </div>

            {/* 底部键盘提示与快捷添加入口 */}
            <div className="type-meta flex h-[38px] shrink-0 items-center gap-3.5 border-t border-[var(--border-subtle)] px-3.5 text-[var(--text-quaternary)] select-none">
              <span className="inline-flex items-center gap-1">
                <Kbd>↑</Kbd>
                <Kbd>↓</Kbd>
                <span>{t('switcher.hintSelect')}</span>
              </span>
              <span className="inline-flex items-center gap-1">
                <Kbd>↵</Kbd>
                <span>
                  {mode === 'repos'
                    ? t('switcher.hintOpen')
                    : t('commandPalette.hintExec')}
                </span>
              </span>
              <span className="inline-flex items-center gap-1">
                <Kbd>Esc</Kbd>
                <span>{t('switcher.hintClose')}</span>
              </span>

              <div className="ml-auto flex items-center gap-1">
                {mode === 'all' ? (
                  <span className="type-meta-mono">
                    {t('commandPalette.countItems', { count: items.length })}
                  </span>
                ) : (
                  <>
                    {onCloneRepo && (
                      <button
                        type="button"
                        onClick={() => {
                          close()
                          onCloneRepo()
                        }}
                        className="focus-ring type-meta inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-xs)] px-1.5 py-0.5 text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                      >
                        <Download aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={1.75} />
                        <span>{t('switcher.cloneRepo')}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        close()
                        onAddRepo()
                      }}
                      className="focus-ring type-meta inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-xs)] px-1.5 py-0.5 text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                    >
                      <Plus aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={1.75} />
                      <span>{t('switcher.addRepo')}</span>
                    </button>
                  </>
                )}
              </div>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  )

  return typeof document !== 'undefined' ? createPortal(tree, document.body) : tree
}
