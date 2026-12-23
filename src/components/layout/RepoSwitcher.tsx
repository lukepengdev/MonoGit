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
import { Check, Download, FolderGit2, Plus, Search, X } from 'lucide-react'
import { Kbd, isTopMostDialog, registerOpenDialog } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import type { RepoGroupRecord, RepoRecord, RepoStatusSummary } from '@/lib/tauri'
import { cn } from '@/lib/utils'
import { buildRepoSwitcherItems } from './repo-switcher-core'

export interface RepoSwitcherProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  repos: readonly RepoRecord[]
  groups: readonly RepoGroupRecord[]
  summaries: Readonly<Record<string, RepoStatusSummary>>
  recentRepoIds: readonly string[]
  activeRepoId: string | null
  onSelectRepo: (id: string) => void
  onAddRepo: () => void
  onCloneRepo?: () => void
}

function HighlightedRepoName({ name, indices }: { name: string; indices: readonly number[] }) {
  if (indices.length === 0) return <>{name}</>
  const hit = new Set(indices)
  return (
    <>
      {Array.from(name).map((ch, idx) =>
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
 * ⌘P / ⌘K Spotlight 仓库快速切换器（与方案 B 标签工作台配套的纯键盘入口）：
 * 复用 16px subpanel 浮层 + shadow-elevated，支持最近/置顶/分组结构、模糊高亮与 ⌘P ↵ 秒切上一仓库。
 */
export function RepoSwitcher({
  open,
  onOpenChange,
  repos,
  groups,
  summaries,
  recentRepoIds,
  activeRepoId,
  onSelectRepo,
  onAddRepo,
  onCloneRepo,
}: RepoSwitcherProps) {
  const { t } = useI18n()
  const reducedMotion = useReducedMotion()

  const dialogId = useId()
  const listboxId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([])
  const previousFocusRef = useRef<HTMLElement | null>(null)

  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const [keyboardNavSeq, setKeyboardNavSeq] = useState(0)

  const items = useMemo(
    () =>
      buildRepoSwitcherItems({
        repos,
        groups,
        recentRepoIds,
        activeRepoId,
        query,
        labels: {
          recent: t('switcher.sectionRecent'),
          pinned: t('shell.sidebar.pinnedTitle'),
          ungrouped: t('shell.sidebar.ungroupedTitle'),
        },
      }),
    [activeRepoId, groups, query, recentRepoIds, repos, t],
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
  }, [open])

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

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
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
      onSelectRepo(target.repo.id)
      close()
    }
  }

  const backdropTransition = reducedMotion ? motionTransitions.reduced : motionTransitions.easeSoft
  const panelTransition = reducedMotion
    ? motionTransitions.reduced
    : motionTransitions.springSnappy

  itemRefs.current.length = items.length

  let lastSection: string | null | undefined

  const tree = (
    <AnimatePresence>
      {open && (
        <div className="fixed inset-0 z-50 flex items-start justify-center px-3 pt-[min(12vh,88px)]">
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
            aria-label={t('switcher.ariaLabel')}
            initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -6, scale: 0.98 }}
            animate={reducedMotion ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
            exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -6, scale: 0.98 }}
            transition={panelTransition}
            className="relative z-10 flex w-full max-w-[500px] flex-col overflow-hidden rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-elevated)] outline-none"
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
                aria-label={t('switcher.ariaLabel')}
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value)
                  setActiveIndex(0)
                }}
                onKeyDown={handleInputKeyDown}
                placeholder={t('switcher.placeholder')}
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

            {/* 候选列表 */}
            <div
              id={listboxId}
              role="listbox"
              aria-label={t('switcher.ariaLabel')}
              className="max-h-[min(460px,60vh)] overflow-y-auto overscroll-contain p-1.5"
            >
              {repos.length === 0 ? (
                <div className="type-compact py-8 text-center text-[var(--text-tertiary)]">
                  {t('switcher.emptyQuery')}
                </div>
              ) : items.length === 0 ? (
                <div className="type-compact py-8 text-center text-[var(--text-tertiary)]">
                  {t('switcher.noMatches', { query: query.trim() })}
                </div>
              ) : (
                items.map((item, idx) => {
                  const showSection = item.section !== null && item.section !== lastSection
                  lastSection = item.section
                  const { repo } = item
                  const summary = summaries[repo.path]
                  const changeCount = summary?.changeCount ?? 0
                  const ahead = summary?.ahead ?? 0
                  const behind = summary?.behind ?? 0
                  const branch = summary?.branch ?? repo.headLabel
                  const isCurrent = repo.id === activeRepoId
                  const isHighlighted = idx === safeIndex

                  return (
                    <div key={`${item.section ?? 'search'}:${repo.id}`}>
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
                        onClick={() => {
                          onSelectRepo(repo.id)
                          close()
                        }}
                        className={cn(
                          'focus-ring flex min-h-[34px] w-full cursor-pointer items-center gap-2.5 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left',
                          'transition-[background-color,color] duration-150',
                          isHighlighted
                            ? 'bg-[var(--selected-strong)] text-[var(--text-primary)]'
                            : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                        )}
                      >
                        <FolderGit2
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.65}
                        />
                        <span
                          className={cn(
                            'type-compact min-w-0 [overflow-wrap:anywhere]',
                            isCurrent && 'font-medium text-[var(--text-primary)]',
                          )}
                        >
                          <HighlightedRepoName name={repo.name} indices={item.matchIndices} />
                        </span>

                        {item.groupLabel && (
                          <span className="type-meta shrink-0 text-[var(--text-quaternary)]">
                            {item.groupLabel}
                          </span>
                        )}

                        <span className="ml-auto flex shrink-0 items-center gap-2.5 pl-2">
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
                })
              )}
            </div>

            {/* 底部键盘提示与添加入口 */}
            <div className="type-meta flex h-[38px] shrink-0 items-center gap-3.5 border-t border-[var(--border-subtle)] px-3.5 text-[var(--text-quaternary)] select-none">
              <span className="inline-flex items-center gap-1">
                <Kbd>↑</Kbd>
                <Kbd>↓</Kbd>
                <span>{t('switcher.hintSelect')}</span>
              </span>
              <span className="inline-flex items-center gap-1">
                <Kbd>↵</Kbd>
                <span>{t('switcher.hintOpen')}</span>
              </span>
              <span className="inline-flex items-center gap-1">
                <Kbd>Esc</Kbd>
                <span>{t('switcher.hintClose')}</span>
              </span>
              <div className="ml-auto flex items-center gap-1">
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
              </div>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  )

  return typeof document !== 'undefined' ? createPortal(tree, document.body) : tree
}
