import { PanelLeft, Search, WrapText } from 'lucide-react'
import { Button, Tooltip } from '@/components/ui'
import { useI18n } from '@/lib/i18n'
import { appendShortcutHint, useShortcuts } from '@/lib/shortcuts'
import { cn } from '@/lib/utils'

export interface DiffToolbarActionsProps {
  ignoreWhitespace: boolean
  onToggleIgnoreWhitespace: () => void
  wordWrap: boolean
  onToggleWordWrap: () => void
  /** 是否渲染查找按钮（默认 true；Stash 在不可查找时隐藏） */
  showFind?: boolean
  findActive?: boolean
  findDisabled?: boolean
  /** 若显式传入则在查找按钮上输出 aria-pressed */
  findPressed?: boolean
  onOpenFind: () => void
  drawerOpen: boolean
  onToggleDrawer: () => void
}

/** 计算专职审阅顶栏与抽屉底栏共用的快捷键提示文案 */
export function useReviewShortcutHints() {
  const { locale, t } = useI18n()
  const shortcuts = useShortcuts()

  const prevFileTooltip = appendShortcutHint(
    t('review.prevFileTooltip'),
    shortcuts.format('reviewPrevFile'),
    locale,
  )
  const nextFileTooltip = appendShortcutHint(
    t('review.nextFileTooltip'),
    shortcuts.format('reviewNextFile'),
    locale,
  )
  const findTooltip = appendShortcutHint(
    t('diff.find.openTooltip'),
    shortcuts.format('diffFind'),
    locale,
  )
  const toggleDrawerTooltip = appendShortcutHint(
    t('review.toggleDrawerTooltip'),
    shortcuts.format('reviewToggleDrawer'),
    locale,
  )
  const prevFileShortcut = shortcuts.format('reviewPrevFile')
  const nextFileShortcut = shortcuts.format('reviewNextFile')
  const jumpFileShortcut =
    prevFileShortcut && nextFileShortcut
      ? prevFileShortcut === '⌥↑' && nextFileShortcut === '⌥↓'
        ? '⌥↑↓'
        : `${prevFileShortcut}/${nextFileShortcut}`
      : prevFileShortcut || nextFileShortcut
  const drawerShortcut = shortcuts.format('reviewToggleDrawer')
  const jumpFileHintLabel = jumpFileShortcut
    ? t('review.shortcut.jumpFile', { shortcut: jumpFileShortcut })
    : t('review.shortcut.jumpFilePlain')
  const toggleDrawerHintLabel = drawerShortcut
    ? t('review.shortcut.toggleDrawer', { shortcut: drawerShortcut })
    : t('review.shortcut.toggleDrawerPlain')

  return {
    prevFileTooltip,
    nextFileTooltip,
    findTooltip,
    toggleDrawerTooltip,
    jumpFileHintLabel,
    toggleDrawerHintLabel,
  }
}

/** 专职审阅 48px 顶栏右侧共用的 `-w` / 软换行 / 页内查找 / 抽屉显隐动作组 */
export function DiffToolbarActions({
  ignoreWhitespace,
  onToggleIgnoreWhitespace,
  wordWrap,
  onToggleWordWrap,
  showFind = true,
  findActive = false,
  findDisabled = false,
  findPressed,
  onOpenFind,
  drawerOpen,
  onToggleDrawer,
}: DiffToolbarActionsProps) {
  const { t } = useI18n()
  const { findTooltip, toggleDrawerTooltip } = useReviewShortcutHints()

  return (
    <>
      <Tooltip content={t('diff.displayOptions.ignoreWhitespace')} side="bottom">
        <Button
          variant={ignoreWhitespace ? 'secondary' : 'ghost'}
          size="sm"
          aria-pressed={ignoreWhitespace}
          aria-label={t('diff.displayOptions.ignoreWhitespace')}
          onClick={onToggleIgnoreWhitespace}
          className="type-meta-mono h-7 px-2"
        >
          -w
        </Button>
      </Tooltip>

      <Tooltip content={t('diff.displayOptions.wordWrap')} side="bottom">
        <Button
          variant={wordWrap ? 'secondary' : 'ghost'}
          size="icon-sm"
          aria-pressed={wordWrap}
          aria-label={t('diff.displayOptions.wordWrap')}
          onClick={onToggleWordWrap}
          className="h-7 w-7"
        >
          <WrapText className="h-3.5 w-3.5" strokeWidth={1.65} />
        </Button>
      </Tooltip>

      {showFind && (
        <Tooltip content={findTooltip} side="bottom">
          <Button
            variant={findActive ? 'secondary' : 'ghost'}
            size="icon-sm"
            aria-pressed={findPressed}
            aria-label={findTooltip}
            disabled={findDisabled}
            onClick={onOpenFind}
            className="h-7 w-7"
          >
            <Search className="h-3.5 w-3.5" strokeWidth={1.65} />
          </Button>
        </Tooltip>
      )}

      <Tooltip content={toggleDrawerTooltip} side="bottom">
        <Button
          variant="secondary"
          size="icon-sm"
          className={cn(
            'h-7 w-7',
            !drawerOpen && 'border-[var(--border-hover)] bg-[var(--selected)]',
          )}
          aria-pressed={drawerOpen}
          aria-label={toggleDrawerTooltip}
          onClick={onToggleDrawer}
        >
          <PanelLeft className="h-3.5 w-3.5" strokeWidth={1.65} />
        </Button>
      </Tooltip>
    </>
  )
}
