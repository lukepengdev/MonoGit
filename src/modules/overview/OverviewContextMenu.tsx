import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import {
  ArrowDown,
  ArrowUp,
  Check,
  Cloud,
  Code2,
  Copy,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  HardDrive,
  Pin,
  PinOff,
  PanelTop,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Terminal,
  Trash2,
  Upload,
} from 'lucide-react'
import {
  canStepMoveGroup,
  canStepMoveRepo,
  moveRepoToGroup,
  sortRepoGroups,
  stepMoveGroup,
  stepMoveRepo,
  type SidebarReorderCommit,
} from '@/components/layout/repo-sidebar-core'
import { PlatformIcon } from '@/components/ui'
import { handleMenuRovingKeyDown } from '@/components/ui/use-menu-keyboard-nav'
import { clampContextMenuPosition } from '@/lib/desktop-behavior'
import {
  resolvePreferredEditor,
  resolvePreferredTerminal,
  useExternalTools,
} from '@/lib/external-tools'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import { PLATFORM_LABEL_KEYS, resolveEffectivePlatform } from '@/lib/repo-platform'
import type { RepoGroupRecord, RepoRecord, RepoStatusSummary } from '@/lib/tauri'
import { getRepoUnavailableReason } from './overview-helpers'

export type OverviewContextMenuState =
  | {
      kind: 'repo'
      repo: RepoRecord
      left: number
      top: number
      triggerEl: HTMLElement | null
    }
  | {
      kind: 'group'
      group: RepoGroupRecord
      left: number
      top: number
      triggerEl: HTMLElement | null
    }

export interface OverviewContextMenuProps {
  menu: OverviewContextMenuState | null
  groups: readonly RepoGroupRecord[]
  repos: readonly RepoRecord[]
  summaries?: Readonly<Record<string, RepoStatusSummary>>
  onClose: (restoreFocus: boolean) => void
  onAddRepo: (groupId?: string | null) => void
  onCloneRepo: (groupId?: string | null) => void
  onConfigureRemotes: (repo: RepoRecord) => void
  onOpenRepoGitConfig?: (repo: RepoRecord) => void
  onOpenRepoCache?: (repo: RepoRecord) => void
  onRelocateRepo?: (repo: RepoRecord) => void
  onRecheckRepo?: (repo: RepoRecord) => void
  onRemoveRepo: (repo: RepoRecord) => void
  onTogglePinRepo: (repo: RepoRecord) => void
  onCopyRepoPath: (path: string) => void
  onRevealRepoPath: (path: string) => void
  onOpenRepoInEditor?: (path: string) => void
  onOpenRepoInTerminal?: (path: string) => void
  onConfigurePlatform?: (repo: RepoRecord) => void
  onCreateGroup: (name: string) => Promise<RepoGroupRecord | null>
  onToggleGroupCollapse: (id: string, collapsed: boolean) => void
  onRequestDeleteGroup: (group: RepoGroupRecord) => void
  onReorderCommit: (commit: SidebarReorderCommit) => void
  onStartRenameGroup: (groupId: string) => void
  onOpenGroupTabs?: (group: RepoGroupRecord) => void
  onPushGroup?: (group: RepoGroupRecord) => void
}

const ITEM_CLASS =
  'type-compact focus-ring flex h-8 w-full cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--text-primary)] transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-40'
const DANGER_ITEM_CLASS =
  'type-compact focus-ring flex h-8 w-full cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--danger)] transition-[background-color,color] duration-150 hover:bg-[var(--danger-soft)]'
const SUB_ITEM_CLASS =
  'type-meta focus-ring flex h-7 w-full cursor-pointer items-center gap-2 rounded-[var(--radius-xs)] px-2 text-left text-[var(--text-secondary)] transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
const ICON_CLASS = 'h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]'

function Divider() {
  return <div className="my-1 border-t border-[var(--border-subtle)]" />
}

/**
 * 总览台仓库与分组右键菜单（自原侧栏仓库树迁移）：
 * 视口夹紧定位、方向键 / Home / End 导航、Esc 关闭并回焦，滚动 / 失焦自动关闭。
 */
export function OverviewContextMenu({
  menu,
  groups,
  repos,
  summaries,
  onClose,
  onAddRepo,
  onCloneRepo,
  onConfigureRemotes,
  onOpenRepoGitConfig,
  onOpenRepoCache,
  onRelocateRepo,
  onRecheckRepo,
  onRemoveRepo,
  onTogglePinRepo,
  onCopyRepoPath,
  onRevealRepoPath,
  onOpenRepoInEditor,
  onOpenRepoInTerminal,
  onConfigurePlatform,
  onCreateGroup,
  onToggleGroupCollapse,
  onRequestDeleteGroup,
  onReorderCommit,
  onStartRenameGroup,
  onOpenGroupTabs,
  onPushGroup,
}: OverviewContextMenuProps) {
  const { t } = useI18n()
  const { detected, editorPref, terminalPref } = useExternalTools()
  const preferredEditor = useMemo(
    () =>
      resolvePreferredEditor(
        detected.editors,
        editorPref,
        t('settings.externalTools.customOption'),
        t('settings.externalTools.systemDefault'),
      ),
    [detected.editors, editorPref, t],
  )
  const preferredTerminal = useMemo(
    () => resolvePreferredTerminal(detected.terminals, terminalPref),
    [detected.terminals, terminalPref],
  )
  const reducedMotion = useReducedMotion()
  const menuRef = useRef<HTMLDivElement>(null)
  const [adjusted, setAdjusted] = useState<{
    menu: OverviewContextMenuState
    left: number
    top: number
  } | null>(null)

  useLayoutEffect(() => {
    if (!menu) {
      setAdjusted(null)
      return
    }
    const el = menuRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const clamped = clampContextMenuPosition(
      menu.left,
      menu.top,
      el.offsetWidth || rect.width,
      Math.min(el.offsetHeight || rect.height, window.innerHeight - 16),
      window.innerWidth,
      window.innerHeight,
    )
    setAdjusted((prev) =>
      prev?.menu === menu && prev.left === clamped.left && prev.top === clamped.top
        ? prev
        : { menu, left: clamped.left, top: clamped.top },
    )
  }, [menu])

  useEffect(() => {
    if (!menu) return

    const focusTimer = window.setTimeout(() => {
      menuRef.current
        ?.querySelector<HTMLButtonElement>('[role="menuitem"]:not([disabled])')
        ?.focus()
    }, 0)

    const handlePointerDown = (event: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        onClose(false)
      }
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose(true)
        return
      }
      handleMenuRovingKeyDown(event, menuRef.current)
    }

    const handleDismiss = () => onClose(false)

    document.addEventListener('pointerdown', handlePointerDown, true)
    window.addEventListener('keydown', handleKeyDown, true)
    window.addEventListener('scroll', handleDismiss, { capture: true, passive: true })
    window.addEventListener('resize', handleDismiss, { passive: true })
    window.addEventListener('blur', handleDismiss)
    return () => {
      window.clearTimeout(focusTimer)
      document.removeEventListener('pointerdown', handlePointerDown, true)
      window.removeEventListener('keydown', handleKeyDown, true)
      window.removeEventListener('scroll', handleDismiss, true)
      window.removeEventListener('resize', handleDismiss)
      window.removeEventListener('blur', handleDismiss)
    }
  }, [menu, onClose])

  const renderRepoItems = (target: RepoRecord) => {
    const isPinned = target.pinnedAt !== null
    const isUnavailable = getRepoUnavailableReason(summaries?.[target.path]) !== null
    const { canMoveUp, canMoveDown } = canStepMoveRepo(groups, repos, target.id)
    const commitMove = (res: ReturnType<typeof stepMoveRepo>, toastMessage?: string) => {
      if (!res.changed) return
      onReorderCommit({ repoOrders: res.orderItems, nextRepos: res.repos, toastMessage })
    }

    return (
      <>
        {isUnavailable && (onRelocateRepo || onRecheckRepo) && (
          <>
            {onRelocateRepo && (
              <button
                type="button"
                role="menuitem"
                className={ITEM_CLASS}
                onClick={() => {
                  onClose(false)
                  onRelocateRepo(target)
                }}
              >
                <FolderSearch aria-hidden="true" className={ICON_CLASS} strokeWidth={1.65} />
                <span className="truncate">{t('shell.sidebar.relocateRepo')}</span>
              </button>
            )}
            {onRecheckRepo && (
              <button
                type="button"
                role="menuitem"
                className={ITEM_CLASS}
                onClick={() => {
                  onClose(false)
                  onRecheckRepo(target)
                }}
              >
                <RefreshCw aria-hidden="true" className={ICON_CLASS} strokeWidth={1.65} />
                <span className="truncate">{t('shell.sidebar.recheckRepo')}</span>
              </button>
            )}
            <Divider />
          </>
        )}
        {onOpenRepoInEditor && (
          <button
            type="button"
            role="menuitem"
            disabled={isUnavailable}
            className={ITEM_CLASS}
            onClick={() => {
              onClose(false)
              onOpenRepoInEditor(target.path)
            }}
          >
            <Code2 aria-hidden="true" className={ICON_CLASS} strokeWidth={1.65} />
            <span className="truncate">
              {t('externalTools.openInEditor', { editor: preferredEditor.name })}
            </span>
          </button>
        )}
        {onOpenRepoInTerminal && (
          <button
            type="button"
            role="menuitem"
            disabled={isUnavailable}
            className={ITEM_CLASS}
            onClick={() => {
              onClose(false)
              onOpenRepoInTerminal(target.path)
            }}
          >
            <Terminal aria-hidden="true" className={ICON_CLASS} strokeWidth={1.65} />
            <span className="truncate">
              {t('externalTools.openInTerminal', { terminal: preferredTerminal.name })}
            </span>
          </button>
        )}
        <button
          type="button"
          role="menuitem"
          disabled={isUnavailable}
          className={ITEM_CLASS}
          onClick={() => {
            onClose(false)
            onRevealRepoPath(target.path)
          }}
        >
          <FolderOpen aria-hidden="true" className={ICON_CLASS} strokeWidth={1.65} />
          <span className="truncate">{t('topbar.revealInFinder')}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className={ITEM_CLASS}
          onClick={() => {
            onClose(false)
            onCopyRepoPath(target.path)
          }}
        >
          <Copy aria-hidden="true" className={ICON_CLASS} strokeWidth={1.65} />
          <span className="truncate">{t('topbar.copyPath')}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          disabled={isUnavailable}
          className={ITEM_CLASS}
          onClick={() => {
            onClose(false)
            onConfigureRemotes(target)
          }}
        >
          <Cloud aria-hidden="true" className={ICON_CLASS} strokeWidth={1.65} />
          <span className="truncate">{t('shell.sidebar.configureRemotes')}</span>
        </button>
        {onOpenRepoGitConfig && (
          <button
            type="button"
            role="menuitem"
            disabled={isUnavailable}
            className={ITEM_CLASS}
            onClick={() => {
              onClose(false)
              onOpenRepoGitConfig(target)
            }}
          >
            <SlidersHorizontal aria-hidden="true" className={ICON_CLASS} strokeWidth={1.65} />
            <span className="truncate">{t('repoConfig.openAction')}</span>
          </button>
        )}
        {onOpenRepoCache && (
          <button
            type="button"
            role="menuitem"
            disabled={isUnavailable}
            className={ITEM_CLASS}
            onClick={() => {
              onClose(false)
              onOpenRepoCache(target)
            }}
          >
            <HardDrive aria-hidden="true" className={ICON_CLASS} strokeWidth={1.65} />
            <span className="truncate">{t('overview.context.cleanCache')}</span>
          </button>
        )}
        {onConfigurePlatform && (() => {
          const effective = resolveEffectivePlatform(target)
          return (
            <button
              type="button"
              role="menuitem"
              className={`${ITEM_CLASS} justify-between`}
              onClick={() => {
                onClose(false)
                onConfigurePlatform(target)
              }}
            >
              <span className="inline-flex min-w-0 items-center gap-2">
                <PlatformIcon
                  kind={effective.primary}
                  size={14}
                  className="text-[var(--text-tertiary)]"
                />
                <span className="truncate">{t('platform.menuAction')}</span>
              </span>
              <span className="type-meta shrink-0 text-[var(--text-tertiary)]">
                {t(PLATFORM_LABEL_KEYS[effective.primary])}
              </span>
            </button>
          )
        })()}

        <Divider />

        <button
          type="button"
          role="menuitem"
          className={ITEM_CLASS}
          onClick={() => {
            onClose(false)
            onTogglePinRepo(target)
          }}
        >
          {isPinned ? (
            <PinOff aria-hidden="true" className={ICON_CLASS} strokeWidth={1.65} />
          ) : (
            <Pin aria-hidden="true" className={ICON_CLASS} strokeWidth={1.65} />
          )}
          <span className="truncate">
            {isPinned ? t('shell.sidebar.unpinRepo') : t('shell.sidebar.pinRepo')}
          </span>
        </button>

        <Divider />

        <div className="type-meta px-2.5 py-1 text-[var(--text-tertiary)]">
          {t('shell.sidebar.moveToGroup')}
        </div>
        <div className="space-y-0.5 pl-1">
          {sortRepoGroups(groups).map((grp) => (
            <button
              key={grp.id}
              type="button"
              role="menuitem"
              className={`${SUB_ITEM_CLASS} justify-between text-[var(--text-primary)]`}
              onClick={() => {
                onClose(false)
                if (grp.collapsed) onToggleGroupCollapse(grp.id, false)
                commitMove(
                  moveRepoToGroup(groups, repos, target.id, grp.id),
                  t('shell.sidebar.repoMovedToGroupToast', { name: target.name, group: grp.name }),
                )
              }}
            >
              <span className="truncate">{grp.name}</span>
              {!isPinned && target.groupId === grp.id && (
                <Check
                  aria-hidden="true"
                  className="h-3.5 w-3.5 shrink-0 text-[var(--text-primary)]"
                  strokeWidth={1.8}
                />
              )}
            </button>
          ))}

          {(target.groupId !== null || isPinned) && (
            <button
              type="button"
              role="menuitem"
              className={SUB_ITEM_CLASS}
              onClick={() => {
                onClose(false)
                commitMove(
                  moveRepoToGroup(groups, repos, target.id, null),
                  t('shell.sidebar.repoMovedToUngroupedToast', { name: target.name }),
                )
              }}
            >
              <span className="truncate">{t('shell.sidebar.removeFromGroup')}</span>
            </button>
          )}

          <button
            type="button"
            role="menuitem"
            className={SUB_ITEM_CLASS}
            onClick={async () => {
              onClose(false)
              let index = groups.length + 1
              let candidate = t('shell.sidebar.defaultNewGroupName', { index })
              while (groups.some((g) => g.name.toLowerCase() === candidate.toLowerCase())) {
                index += 1
                candidate = t('shell.sidebar.defaultNewGroupName', { index })
              }
              const created = await onCreateGroup(candidate)
              if (!created) return
              commitMove(moveRepoToGroup([...groups, created], repos, target.id, created.id))
              onStartRenameGroup(created.id)
            }}
          >
            <Plus aria-hidden="true" className="h-3 w-3 shrink-0" strokeWidth={1.75} />
            <span className="truncate">{t('shell.sidebar.createGroupAndMove')}</span>
          </button>
        </div>

        <Divider />

        <button
          type="button"
          role="menuitem"
          disabled={!canMoveUp}
          className={`${ITEM_CLASS} justify-between`}
          onClick={() => {
            onClose(false)
            commitMove(stepMoveRepo(groups, repos, target.id, -1))
          }}
        >
          <span className="inline-flex items-center gap-2">
            <ArrowUp aria-hidden="true" className={ICON_CLASS} strokeWidth={1.65} />
            <span>{t('shell.sidebar.moveUp')}</span>
          </span>
          <span className="type-meta-mono text-[var(--text-tertiary)]">⌥↑</span>
        </button>
        <button
          type="button"
          role="menuitem"
          disabled={!canMoveDown}
          className={`${ITEM_CLASS} justify-between`}
          onClick={() => {
            onClose(false)
            commitMove(stepMoveRepo(groups, repos, target.id, 1))
          }}
        >
          <span className="inline-flex items-center gap-2">
            <ArrowDown aria-hidden="true" className={ICON_CLASS} strokeWidth={1.65} />
            <span>{t('shell.sidebar.moveDown')}</span>
          </span>
          <span className="type-meta-mono text-[var(--text-tertiary)]">⌥↓</span>
        </button>

        <Divider />

        <button
          type="button"
          role="menuitem"
          className={DANGER_ITEM_CLASS}
          onClick={() => {
            onClose(false)
            onRemoveRepo(target)
          }}
        >
          <Trash2 aria-hidden="true" className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
          <span className="truncate">{t('shell.sidebar.removeRepo')}</span>
        </button>
      </>
    )
  }

  const renderGroupItems = (target: RepoGroupRecord) => {
    const { canMoveUp, canMoveDown } = canStepMoveGroup(groups, target.id)
    const hasGroupRepos = repos.some(
      (repo) => repo.pinnedAt === null && repo.groupId === target.id,
    )
    const hasAnyGroupMembers = repos.some((repo) => repo.groupId === target.id)
    const commitMove = (delta: -1 | 1) => {
      const res = stepMoveGroup(groups, target.id, delta)
      if (!res.changed) return
      onReorderCommit({ groupIds: res.orderedGroupIds, nextGroups: res.groups })
    }

    return (
      <>
        {onOpenGroupTabs && (
          <button
            type="button"
            role="menuitem"
            disabled={!hasAnyGroupMembers}
            className={ITEM_CLASS}
            onClick={() => {
              onClose(false)
              onOpenGroupTabs(target)
            }}
          >
            <PanelTop aria-hidden="true" className={ICON_CLASS} strokeWidth={1.65} />
            <span className="truncate">{t('overview.openGroupTabs')}</span>
          </button>
        )}
        {onPushGroup && (
          <button
            type="button"
            role="menuitem"
            disabled={!hasGroupRepos}
            className={ITEM_CLASS}
            onClick={() => {
              onClose(false)
              onPushGroup(target)
            }}
          >
            <Upload aria-hidden="true" className={ICON_CLASS} strokeWidth={1.65} />
            <span className="truncate">{t('overview.pushGroup')}</span>
          </button>
        )}
        <button
          type="button"
          role="menuitem"
          className={ITEM_CLASS}
          onClick={() => {
            onClose(false)
            onAddRepo(target.id)
          }}
        >
          <FolderPlus aria-hidden="true" className={ICON_CLASS} strokeWidth={1.65} />
          <span className="truncate">{t('shell.sidebar.addRepoToGroup')}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className={ITEM_CLASS}
          onClick={() => {
            onClose(false)
            onCloneRepo(target.id)
          }}
        >
          <Cloud aria-hidden="true" className={ICON_CLASS} strokeWidth={1.65} />
          <span className="truncate">{t('shell.sidebar.cloneRepoToGroup')}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className={ITEM_CLASS}
          onClick={() => {
            onClose(false)
            onStartRenameGroup(target.id)
          }}
        >
          <span className="truncate">{t('shell.sidebar.renameGroup')}</span>
        </button>

        <Divider />

        <button
          type="button"
          role="menuitem"
          disabled={!canMoveUp}
          className={`${ITEM_CLASS} justify-between`}
          onClick={() => {
            onClose(false)
            commitMove(-1)
          }}
        >
          <span className="inline-flex items-center gap-2">
            <ArrowUp aria-hidden="true" className={ICON_CLASS} strokeWidth={1.65} />
            <span>{t('shell.sidebar.moveGroupUp')}</span>
          </span>
          <span className="type-meta-mono text-[var(--text-tertiary)]">⌥↑</span>
        </button>
        <button
          type="button"
          role="menuitem"
          disabled={!canMoveDown}
          className={`${ITEM_CLASS} justify-between`}
          onClick={() => {
            onClose(false)
            commitMove(1)
          }}
        >
          <span className="inline-flex items-center gap-2">
            <ArrowDown aria-hidden="true" className={ICON_CLASS} strokeWidth={1.65} />
            <span>{t('shell.sidebar.moveGroupDown')}</span>
          </span>
          <span className="type-meta-mono text-[var(--text-tertiary)]">⌥↓</span>
        </button>

        <Divider />

        <button
          type="button"
          role="menuitem"
          className={DANGER_ITEM_CLASS}
          onClick={() => {
            onClose(false)
            onRequestDeleteGroup(target)
          }}
        >
          <Trash2 aria-hidden="true" className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
          <span className="truncate">{t('shell.sidebar.deleteGroup')}</span>
        </button>
      </>
    )
  }

  const tree = (
    <AnimatePresence>
      {menu && (
        <motion.div
          ref={menuRef}
          role="menu"
          aria-label={
            menu.kind === 'repo'
              ? t('shell.sidebar.repoMenuAria', { name: menu.repo.name })
              : t('shell.sidebar.groupMenuAria', { name: menu.group.name })
          }
          initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
          animate={reducedMotion ? { opacity: 1 } : { opacity: 1, scale: 1 }}
          exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
          transition={reducedMotion ? motionTransitions.reduced : motionTransitions.springSnappy}
          style={{
            top: `${adjusted?.menu === menu ? adjusted.top : menu.top}px`,
            left: `${adjusted?.menu === menu ? adjusted.left : menu.left}px`,
          }}
          className="fixed z-[70] max-h-[calc(100vh-16px)] min-w-[208px] max-w-[min(260px,calc(100vw-16px))] overflow-y-auto overscroll-contain rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] p-1 shadow-[var(--shadow-elevated)] outline-none select-none"
        >
          {menu.kind === 'repo' ? renderRepoItems(menu.repo) : renderGroupItems(menu.group)}
        </motion.div>
      )}
    </AnimatePresence>
  )

  return typeof document !== 'undefined' ? createPortal(tree, document.body) : tree
}
