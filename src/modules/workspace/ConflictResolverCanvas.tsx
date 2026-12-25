import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { useVirtualizer } from '@tanstack/react-virtual'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import {
  ArrowLeftRight,
  Check,
  ChevronDown,
  ChevronUp,
  Code2,
  RotateCcw,
  Terminal,
} from 'lucide-react'
import {
  Button,
  CapsuleBadge,
  Eyebrow,
  Tooltip,
  useFloatingPopover,
} from '@/components/ui'
import {
  resolvePreferredEditor,
  resolvePreferredTerminal,
  useExternalTools,
} from '@/lib/external-tools'
import { useI18n } from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import {
  isTauriRuntime,
  onRepoChanged,
  repoReadConflictBlocks,
  type ConflictContextSegment,
  type ConflictFileData,
} from '@/lib/tauri'
import { resolveRepoRefreshPlan } from './refresh-helpers'
import { codeRowHeight, useTheme } from '@/lib/theme'
import { cn } from '@/lib/utils'
import {
  buildBatchDecisions,
  buildConflictFingerprint,
  canUseBlockResolver,
  composeResolvedContent,
  countResolvedBlocks,
  findNextUnresolvedBlockId,
  getConflictBlocks,
  isExternallyCleanedConflict,
  resolveBlockLines,
  resolveTargetEditorLine,
  stepConflictBlockId,
  type ConflictBlockChoice,
  type ConflictBlockDecision,
} from './conflict-parser'
import { SegmentedControl } from './ImagePreviewParts'
import { detectLanguage, highlightCodeLine } from './syntax'

export type ConflictViewMode = 'inline' | 'split'

const CONTEXT_COLLAPSE_THRESHOLD = 12
const CONTEXT_EDGE_LINES = 4

/** 记录会话内曾出现冲突标记或从画布唤起外部编辑器的文件，供 400ms 监听回流识别外部清理态。 */
const sessionTrackedConflictFiles = new Set<string>()

function conflictSessionKey(repoPath: string, filePath: string): string {
  return `${repoPath}\0${filePath}`
}

export function markConflictFileOpenedExternally(repoPath: string, filePath: string): void {
  sessionTrackedConflictFiles.add(conflictSessionKey(repoPath, filePath))
}

export function clearTrackedConflictFile(repoPath: string, filePath: string): void {
  sessionTrackedConflictFiles.delete(conflictSessionKey(repoPath, filePath))
}

export interface UseConflictFileResult {
  data: ConflictFileData | null
  loading: boolean
  canBlockResolve: boolean
  externalEditDetected: boolean
  reload: () => void
}

/**
 * 加载并监听当前选中冲突文件的结构化冲突块：
 * - 当 `status === 'U'` 且未暂存时通过 `repoReadConflictBlocks` 解析冲突块；
 * - 响应 `worktreeStamp` 与 400ms 文件监听事件自动复检，识别外部编辑器保存后清除冲突标记的回流闭环。
 */
export function useConflictFile(
  repoPath: string,
  file: { path: string; status: string; staged: boolean; worktreeStamp?: string | null } | null,
  enabled: boolean,
): UseConflictFileResult {
  const active = Boolean(enabled && file && !file.staged && file.status === 'U')
  const filePath = active && file ? file.path : null
  const worktreeStamp = active && file ? (file.worktreeStamp ?? null) : null

  const [data, setData] = useState<ConflictFileData | null>(null)
  const [loading, setLoading] = useState(false)
  const [refreshTick, setRefreshTick] = useState(0)
  const reqSeqRef = useRef(0)
  const loadedPathRef = useRef<string | null>(null)

  const reload = useCallback(() => {
    setRefreshTick((tick) => tick + 1)
  }, [])

  useEffect(() => {
    if (!active || !repoPath || !filePath) {
      loadedPathRef.current = null
      setData(null)
      setLoading(false)
      return
    }

    let cancelled = false
    const seq = ++reqSeqRef.current
    if (loadedPathRef.current !== filePath) {
      setLoading(true)
    }

    void repoReadConflictBlocks(repoPath, filePath)
      .then((res) => {
        if (cancelled || reqSeqRef.current !== seq) return
        loadedPathRef.current = filePath
        if (res.conflictCount > 0 || res.hasConflictMarkers) {
          sessionTrackedConflictFiles.add(conflictSessionKey(repoPath, filePath))
        }
        setData(res)
      })
      .catch(() => {
        if (cancelled || reqSeqRef.current !== seq) return
        loadedPathRef.current = null
        setData(null)
      })
      .finally(() => {
        if (!cancelled && reqSeqRef.current === seq) {
          setLoading(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [active, repoPath, filePath, worktreeStamp, refreshTick])

  useEffect(() => {
    if (!active || !repoPath || !filePath || !isTauriRuntime()) return
    let unlisten: (() => void) | null = null
    let cancelled = false

    void onRepoChanged((payload) => {
      if (cancelled) return
      if (payload.path === repoPath && resolveRepoRefreshPlan(payload).conflict) {
        setRefreshTick((tick) => tick + 1)
      }
    }).then((fn) => {
      if (cancelled) {
        fn()
      } else {
        unlisten = fn
      }
    })

    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [active, repoPath, filePath])

  const hadMarkersOrOpened =
    filePath !== null && sessionTrackedConflictFiles.has(conflictSessionKey(repoPath, filePath))
  const canBlockResolve = active && canUseBlockResolver(data)
  const externalEditDetected =
    active && isExternallyCleanedConflict(data, hadMarkersOrOpened)

  return {
    data: active ? data : null,
    loading: active ? loading : false,
    canBlockResolve,
    externalEditDetected,
    reload,
  }
}

function HighlightedCodeLine({
  text,
  language,
}: {
  text: string
  language: string | null
}) {
  const html = useMemo(() => highlightCodeLine(text, language), [text, language])
  if (html) {
    return (
      <span
        className="mono-code whitespace-pre"
        dangerouslySetInnerHTML={{ __html: html }}
      />
    )
  }
  return <span className="whitespace-pre">{text || ' '}</span>
}

export interface ConflictResolverCanvasProps {
  repoPath: string
  filePath: string
  conflictData: ConflictFileData
  externalEditDetected: boolean
  mutating: boolean
  onSaveResolved: (filePath: string, content: string) => Promise<void>
  onMarkResolved: (filePath: string) => void
  onOpenInEditor: (filePath: string, line?: number, toolId?: string) => void
  onOpenInTerminal: (dirPath: string) => void
}

/**
 * 冲突块级裁决画布（MW-* 规范）：
 * - 顶部控制条展示 `CONFLICT` 眉标、已裁决进度胶囊与迷你进度条、上一处/下一处跳块、全选我方/对方、外部编辑器下拉及主保存按钮；
 * - 支持内联对比 / 左右分栏视角、单块保留我方 / 对方 / 双方（可切换先后顺序）与撤销重选，兼容 diff3 base 段；
 * - 外部编辑器保存清除冲突标记后，自动切换为 `EXTERNAL EDIT DETECTED` 绿色成功态并高亮「标记已解决」。
 */
export function ConflictResolverCanvas({
  repoPath,
  filePath,
  conflictData,
  externalEditDetected,
  mutating,
  onSaveResolved,
  onMarkResolved,
  onOpenInEditor,
  onOpenInTerminal,
}: ConflictResolverCanvasProps) {
  const { t } = useI18n()
  const { codeFontSize } = useTheme()
  const lineHeight = codeRowHeight(codeFontSize)
  const reducedMotion = useReducedMotion()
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

  const selectableEditors = useMemo(() => {
    const available = detected.editors.filter((tool) => tool.available)
    if (available.length > 0) return available
    return detected.editors.slice(0, 1)
  }, [detected.editors])

  const language = useMemo(() => detectLanguage(filePath), [filePath])
  const blocks = useMemo(() => getConflictBlocks(conflictData), [conflictData])
  const fingerprint = useMemo(() => buildConflictFingerprint(conflictData), [conflictData])

  const [viewMode, setViewMode] = useState<ConflictViewMode>('inline')
  const [decisions, setDecisions] = useState<Record<number, ConflictBlockDecision>>({})
  const [activeBlockId, setActiveBlockId] = useState<number | null>(() => blocks[0]?.id ?? null)
  const [expandedContextKeys, setExpandedContextKeys] = useState<Set<string>>(() => new Set())
  const [saving, setSaving] = useState(false)
  const [editorMenuOpen, setEditorMenuOpen] = useState(false)

  const blockRefs = useRef<Map<number, HTMLDivElement>>(new Map())
  const editorTriggerRef = useRef<HTMLButtonElement>(null)
  const editorMenuRef = useRef<HTMLDivElement>(null)
  const cleanPreviewScrollRef = useRef<HTMLDivElement>(null)
  const firstBlockIdRef = useRef<number | null>(blocks[0]?.id ?? null)
  firstBlockIdRef.current = blocks[0]?.id ?? null
  const decisionsRef = useRef(decisions)
  decisionsRef.current = decisions
  const prevFingerprintRef = useRef(fingerprint)

  const cleanPreviewLines = useMemo(() => {
    if (!externalEditDetected) return []
    return conflictData.segments
      .filter((seg): seg is ConflictContextSegment => seg.kind === 'context')
      .flatMap((seg) => seg.lines.map((text, idx) => ({ lineNo: seg.startLine + idx, text })))
  }, [conflictData.segments, externalEditDetected])

  const cleanPreviewVirtualizer = useVirtualizer({
    count: cleanPreviewLines.length,
    getScrollElement: () => cleanPreviewScrollRef.current,
    estimateSize: () => lineHeight,
    overscan: 20,
  })

  useEffect(() => {
    cleanPreviewVirtualizer.measure()
  }, [cleanPreviewVirtualizer, lineHeight])

  // 仅当文件内容指纹真实变化时重置裁决，避免 400ms 监听刷新同内容新引用时清空用户已选块
  useEffect(() => {
    if (prevFingerprintRef.current === fingerprint) return
    prevFingerprintRef.current = fingerprint
    setDecisions({})
    setActiveBlockId(firstBlockIdRef.current)
    setExpandedContextKeys(new Set())
  }, [fingerprint])

  const closeEditorMenu = useCallback((restoreFocus: boolean) => {
    setEditorMenuOpen(false)
    if (restoreFocus) {
      editorTriggerRef.current?.focus()
    }
  }, [])

  const editorMenuPos = useFloatingPopover({
    open: editorMenuOpen,
    onClose: closeEditorMenu,
    triggerRef: editorTriggerRef,
    panelRef: editorMenuRef,
    align: 'end',
    preferredSide: 'bottom',
    sideOffset: 6,
    preferredWidth: 236,
    estimatedHeight: 180,
  })

  useEffect(() => {
    if (!editorMenuOpen) return
    const timer = window.setTimeout(() => {
      editorMenuRef.current
        ?.querySelector<HTMLButtonElement>('[role="menuitem"]:not([disabled])')
        ?.focus()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [editorMenuOpen])

  const resolvedCount = useMemo(
    () => countResolvedBlocks(blocks, decisions),
    [blocks, decisions],
  )
  const totalBlocks = blocks.length
  const allResolved = totalBlocks > 0 && resolvedCount === totalBlocks
  const progressPercent = totalBlocks > 0 ? Math.round((resolvedCount / totalBlocks) * 100) : 0
  const targetLine = useMemo(
    () => resolveTargetEditorLine(conflictData, decisions, activeBlockId),
    [conflictData, decisions, activeBlockId],
  )
  const absoluteFilePath = `${repoPath}/${filePath}`

  const scrollToBlock = useCallback((blockId: number) => {
    setActiveBlockId(blockId)
    const node = blockRefs.current.get(blockId)
    if (node) {
      node.scrollIntoView({
        behavior: reducedMotion ? 'auto' : 'smooth',
        block: 'nearest',
      })
    }
  }, [reducedMotion])

  const handleStepBlock = useCallback(
    (delta: -1 | 1) => {
      const nextId = stepConflictBlockId(blocks, activeBlockId, delta)
      if (nextId !== null) {
        scrollToBlock(nextId)
      }
    },
    [blocks, activeBlockId, scrollToBlock],
  )

  const handleChooseBlock = useCallback(
    (blockId: number, choice: ConflictBlockChoice) => {
      const prev = decisionsRef.current
      const next: Record<number, ConflictBlockDecision> = {
        ...prev,
        [blockId]: {
          choice,
          bothOrder: prev[blockId]?.bothOrder ?? 'ours-first',
        },
      }
      setDecisions(next)
      const nextUnresolved = findNextUnresolvedBlockId(blocks, next, blockId)
      setActiveBlockId(nextUnresolved !== null ? nextUnresolved : blockId)
    },
    [blocks],
  )

  const handleSwapBothOrder = useCallback((blockId: number) => {
    setDecisions((prev) => {
      const current = prev[blockId]
      if (!current || current.choice !== 'both') return prev
      return {
        ...prev,
        [blockId]: {
          ...current,
          bothOrder: current.bothOrder === 'ours-first' ? 'theirs-first' : 'ours-first',
        },
      }
    })
  }, [])

  const handleResetBlock = useCallback((blockId: number) => {
    setDecisions((prev) => {
      if (!(blockId in prev)) return prev
      const next = { ...prev }
      delete next[blockId]
      return next
    })
    setActiveBlockId(blockId)
  }, [])

  const handleResolveAll = useCallback(
    (choice: 'ours' | 'theirs') => {
      setDecisions(buildBatchDecisions(blocks, choice))
    },
    [blocks],
  )

  const handleLaunchEditor = useCallback(
    (toolId?: string) => {
      markConflictFileOpenedExternally(repoPath, filePath)
      onOpenInEditor(absoluteFilePath, targetLine, toolId)
    },
    [absoluteFilePath, filePath, onOpenInEditor, repoPath, targetLine],
  )

  const handleSaveAndResolve = useCallback(async () => {
    if (!allResolved || saving || mutating) return
    setSaving(true)
    try {
      const resolvedContent = composeResolvedContent(conflictData, decisions)
      await onSaveResolved(filePath, resolvedContent)
      clearTrackedConflictFile(repoPath, filePath)
    } finally {
      setSaving(false)
    }
  }, [allResolved, conflictData, decisions, filePath, mutating, onSaveResolved, repoPath, saving])

  const handleEditorMenuKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!editorMenuRef.current) return
    const items = Array.from(
      editorMenuRef.current.querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"]:not([disabled])',
      ),
    )
    if (items.length === 0) return
    const currentIdx = items.indexOf(document.activeElement as HTMLButtonElement)
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      items[(currentIdx + 1) % items.length]?.focus()
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      items[(currentIdx - 1 + items.length) % items.length]?.focus()
    } else if (event.key === 'Home') {
      event.preventDefault()
      items[0]?.focus()
    } else if (event.key === 'End') {
      event.preventDefault()
      items[items.length - 1]?.focus()
    }
  }, [])

  const renderEditorSplitButton = () => (
    <Button
      ref={editorTriggerRef}
      variant="secondary"
      size="sm"
      disabled={mutating || saving}
      aria-haspopup="menu"
      aria-expanded={editorMenuOpen}
      leftIcon={<Code2 className="h-3.5 w-3.5" strokeWidth={1.65} />}
      onClick={() => setEditorMenuOpen((open) => !open)}
      className="h-7 gap-1.5 px-2.5 type-meta"
    >
      <span className="max-w-[140px] truncate">
        {t('workspace.conflict.openInEditor', { editor: preferredEditor.name })}
      </span>
      <ChevronDown
        aria-hidden="true"
        className={cn(
          'h-3 w-3 shrink-0 text-[var(--text-tertiary)] transition-transform duration-150',
          editorMenuOpen && 'rotate-180',
        )}
        strokeWidth={1.75}
      />
    </Button>
  )

  const editorMenuPortal =
    typeof document !== 'undefined' &&
    createPortal(
      <AnimatePresence>
        {editorMenuOpen && (
          <motion.div
            ref={editorMenuRef}
            role="menu"
            aria-label={t('workspace.conflict.editorMenuAria')}
            onKeyDown={handleEditorMenuKeyDown}
            initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: -4 }}
            animate={reducedMotion ? { opacity: 1 } : { opacity: 1, scale: 1, y: 0 }}
            exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: -4 }}
            transition={
              reducedMotion ? motionTransitions.reduced : motionTransitions.springSnappy
            }
            style={{
              top: `${editorMenuPos?.top ?? 0}px`,
              left: `${editorMenuPos?.left ?? 0}px`,
              minWidth: '224px',
              transformOrigin: editorMenuPos?.transformOrigin ?? '100% 0%',
              visibility: editorMenuPos ? 'visible' : 'hidden',
            }}
            className="fixed z-[75] rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface)] p-1 shadow-[var(--shadow-elevated)] outline-none select-none"
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                closeEditorMenu(false)
                handleLaunchEditor(undefined)
              }}
              className="type-compact focus-ring flex h-8 w-full cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2.5 text-left font-medium text-[var(--text-primary)] transition-[background-color] duration-150 hover:bg-[var(--surface-hover)]"
            >
              <Code2
                aria-hidden="true"
                className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                strokeWidth={1.65}
              />
              <span className="truncate">
                {targetLine
                  ? t('workspace.conflict.openAtLine', {
                      editor: preferredEditor.name,
                      line: targetLine,
                    })
                  : preferredEditor.name}
              </span>
            </button>

            {selectableEditors
              .filter((tool) => tool.id !== preferredEditor.toolId)
              .map((tool) => {
                const label =
                  tool.id === 'system' ? t('settings.externalTools.systemDefault') : tool.name
                return (
                  <button
                    key={tool.id}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      closeEditorMenu(false)
                      handleLaunchEditor(tool.id)
                    }}
                    className="type-compact focus-ring flex h-8 w-full cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--text-secondary)] transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                  >
                    <Code2
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                      strokeWidth={1.65}
                    />
                    <span className="truncate">{label}</span>
                  </button>
                )
              })}

            <div className="my-1 border-t border-[var(--border-subtle)]" />

            <button
              type="button"
              role="menuitem"
              onClick={() => {
                closeEditorMenu(false)
                onOpenInTerminal(repoPath)
              }}
              className="type-compact focus-ring flex h-8 w-full cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--text-secondary)] transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
            >
              <Terminal
                aria-hidden="true"
                className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]"
                strokeWidth={1.65}
              />
              <span className="truncate">
                {t('externalTools.openRepoInTerminal', { terminal: preferredTerminal.name })}
              </span>
            </button>
          </motion.div>
        )}
      </AnimatePresence>,
      document.body,
    )

  const renderContextSegment = (segment: ConflictContextSegment, segIndex: number) => {
    const key = `ctx:${segIndex}:${segment.startLine}`
    const shouldCollapse =
      segment.lines.length > CONTEXT_COLLAPSE_THRESHOLD && !expandedContextKeys.has(key)

    const renderCodeRow = (lineText: string, lineNo: number) => (
      <div
        key={`${key}:${lineNo}`}
        className="flex items-stretch font-mono"
        style={{
          minHeight: `${lineHeight}px`,
          lineHeight: `${lineHeight}px`,
          fontSize: `${codeFontSize}px`,
        }}
      >
        <span className="w-11 shrink-0 select-none border-r border-[var(--border-subtle)] pr-2.5 text-right text-[var(--text-quaternary)] tabular-nums">
          {lineNo}
        </span>
        <span className="min-w-0 flex-1 overflow-x-auto px-3 text-[var(--text-secondary)]">
          <HighlightedCodeLine text={lineText} language={language} />
        </span>
      </div>
    )

    if (!shouldCollapse) {
      return (
        <div key={key} className="py-1">
          {segment.lines.map((line, idx) => renderCodeRow(line, segment.startLine + idx))}
        </div>
      )
    }

    const headLines = segment.lines.slice(0, CONTEXT_EDGE_LINES)
    const tailLines = segment.lines.slice(segment.lines.length - CONTEXT_EDGE_LINES)
    const hiddenCount = segment.lines.length - CONTEXT_EDGE_LINES * 2
    const tailStartLine = segment.endLine - tailLines.length + 1

    return (
      <div key={key} className="py-1">
        {headLines.map((line, idx) => renderCodeRow(line, segment.startLine + idx))}
        <div className="my-1 px-3">
          <button
            type="button"
            onClick={() =>
              setExpandedContextKeys((prev) => {
                const next = new Set(prev)
                next.add(key)
                return next
              })
            }
            className="type-meta focus-ring inline-flex h-6 cursor-pointer items-center rounded-[var(--radius-xs)] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[var(--text-tertiary)] transition-[color,background-color,border-color] duration-150 hover:border-[var(--border-hover)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            {t('workspace.conflict.expandContext', { count: hiddenCount })}
          </button>
        </div>
        {tailLines.map((line, idx) => renderCodeRow(line, tailStartLine + idx))}
      </div>
    )
  }

  // 外部编辑器保存并清空冲突标记后的绿色回流态（虚拟滚动支持大文件）
  if (externalEditDetected) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-b border-[var(--success-border)] bg-[var(--success-soft)] px-3.5 py-2.5">
          <div className="min-w-0 flex-1 space-y-0.5">
            <Eyebrow className="text-[var(--success)]">EXTERNAL EDIT DETECTED</Eyebrow>
            <p className="type-compact text-[var(--text-primary)]">
              {t('workspace.conflict.externalEditDesc')}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {renderEditorSplitButton()}
            <Button
              variant="primary"
              size="sm"
              disabled={mutating}
              leftIcon={<Check className="h-3.5 w-3.5" strokeWidth={1.85} />}
              onClick={() => {
                clearTrackedConflictFile(repoPath, filePath)
                onMarkResolved(filePath)
              }}
              className="h-7 px-3 type-meta font-medium"
            >
              {t('workspace.diff.markResolved')}
            </Button>
          </div>
        </div>

        <div
          ref={cleanPreviewScrollRef}
          className="min-h-0 flex-1 overflow-auto overscroll-contain py-2"
        >
          <div
            className="relative min-w-full w-max"
            style={{ height: `${cleanPreviewVirtualizer.getTotalSize()}px` }}
          >
            {cleanPreviewVirtualizer.getVirtualItems().map((vItem) => {
              const row = cleanPreviewLines[vItem.index]
              if (!row) return null
              return (
                <div
                  key={row.lineNo}
                  className="flex items-stretch font-mono"
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    minWidth: '100%',
                    height: `${vItem.size}px`,
                    lineHeight: `${lineHeight}px`,
                    fontSize: `${codeFontSize}px`,
                    transform: `translateY(${vItem.start}px)`,
                  }}
                >
                  <span className="w-11 shrink-0 select-none border-r border-[var(--border-subtle)] pr-2.5 text-right text-[var(--text-quaternary)] tabular-nums">
                    {row.lineNo}
                  </span>
                  <span className="min-w-0 flex-1 whitespace-pre px-3 text-[var(--text-primary)]">
                    <HighlightedCodeLine text={row.text} language={language} />
                  </span>
                </div>
              )
            })}
          </div>
        </div>

        {editorMenuPortal}
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 顶部冲突块控制条 */}
      <div
        className={cn(
          'flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2.5 transition-[background-color,border-color] duration-150',
          allResolved
            ? 'border-[var(--success-border)] bg-[var(--success-soft)]'
            : 'border-[var(--warning-border)] bg-[var(--warning-soft)]',
        )}
      >
        <div className="flex flex-wrap items-center gap-2">
          <Eyebrow className={allResolved ? 'text-[var(--success)]' : 'text-[var(--warning)]'}>
            CONFLICT
          </Eyebrow>

          <CapsuleBadge
            variant="subtle"
            mono
            className="border-[var(--border)] bg-[var(--surface)] text-[var(--text-primary)]"
          >
            {t('workspace.conflict.resolvedProgress', {
              resolved: resolvedCount,
              total: totalBlocks,
            })}
          </CapsuleBadge>

          <div
            role="progressbar"
            aria-valuenow={resolvedCount}
            aria-valuemin={0}
            aria-valuemax={totalBlocks}
            aria-label={t('workspace.conflict.resolvedProgress', {
              resolved: resolvedCount,
              total: totalBlocks,
            })}
            className="h-1.5 w-16 overflow-hidden rounded-[var(--radius-pill)] bg-[var(--surface)]"
          >
            <div
              style={{ width: `${progressPercent}%` }}
              className={cn(
                'h-full rounded-[var(--radius-pill)] transition-[width,background-color] duration-200',
                allResolved ? 'bg-[var(--success)]' : 'bg-[var(--warning)]',
              )}
            />
          </div>

          {totalBlocks > 1 && (
            <div className="flex items-center gap-1">
              <Tooltip content={t('workspace.conflict.prevBlockTooltip')} side="bottom">
                <Button
                  variant="secondary"
                  size="sm"
                  aria-label={t('workspace.conflict.prevBlockTooltip')}
                  leftIcon={<ChevronUp className="h-3.5 w-3.5" strokeWidth={1.75} />}
                  onClick={() => handleStepBlock(-1)}
                  className="h-7 gap-1 px-2 type-meta"
                >
                  <span className="hidden xl:inline">{t('workspace.conflict.prevBlock')}</span>
                </Button>
              </Tooltip>
              <Tooltip content={t('workspace.conflict.nextBlockTooltip')} side="bottom">
                <Button
                  variant="secondary"
                  size="sm"
                  aria-label={t('workspace.conflict.nextBlockTooltip')}
                  leftIcon={<ChevronDown className="h-3.5 w-3.5" strokeWidth={1.75} />}
                  onClick={() => handleStepBlock(1)}
                  className="h-7 gap-1 px-2 type-meta"
                >
                  <span className="hidden xl:inline">{t('workspace.conflict.nextBlock')}</span>
                </Button>
              </Tooltip>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <SegmentedControl
            size="sm"
            ariaLabel={t('workspace.conflict.modeAria')}
            value={viewMode}
            onChange={setViewMode}
            options={[
              { value: 'inline', label: t('workspace.conflict.modeInline') },
              { value: 'split', label: t('workspace.conflict.modeSplit') },
            ]}
          />

          <Button
            variant="secondary"
            size="sm"
            disabled={mutating || saving}
            onClick={() => handleResolveAll('ours')}
            className="h-7 px-2.5 type-meta"
          >
            {t('workspace.conflict.selectAllOurs')}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={mutating || saving}
            onClick={() => handleResolveAll('theirs')}
            className="h-7 px-2.5 type-meta"
          >
            {t('workspace.conflict.selectAllTheirs')}
          </Button>

          {renderEditorSplitButton()}

          <Button
            variant="primary"
            size="sm"
            isLoading={saving}
            disabled={!allResolved || mutating || saving}
            leftIcon={<Check className="h-3.5 w-3.5" strokeWidth={1.85} />}
            onClick={() => void handleSaveAndResolve()}
            className="h-7 px-3 type-meta font-medium"
          >
            {t('workspace.conflict.saveAndMarkResolved')}
          </Button>
        </div>
      </div>

      {/* 文档流：上下文段 + 冲突块卡片 */}
      <div className="min-h-0 flex-1 overflow-auto overscroll-contain p-3 space-y-2.5">
        {conflictData.segments.map((segment, segIdx) => {
          if (segment.kind === 'context') {
            return renderContextSegment(segment, segIdx)
          }

          const decision = decisions[segment.id] ?? null
          const isResolved = decision !== null
          const isActive = activeBlockId === segment.id
          const oursTitle = t('workspace.conflict.oursLabel', {
            label: segment.oursLabel || t('workspace.conflict.defaultOurs'),
          })
          const theirsTitle = t('workspace.conflict.theirsLabel', {
            label: segment.theirsLabel || t('workspace.conflict.defaultTheirs'),
          })
          const baseTitle = segment.baseLines
            ? t('workspace.conflict.baseLabel', {
                label: segment.baseLabel || t('workspace.conflict.defaultBase'),
              })
            : null
          const resolvedLines = decision ? resolveBlockLines(segment, decision) : []

          const chosenBadgeText = !decision
            ? ''
            : decision.choice === 'ours'
              ? t('workspace.conflict.chosenOurs')
              : decision.choice === 'theirs'
                ? t('workspace.conflict.chosenTheirs')
                : decision.bothOrder === 'theirs-first'
                  ? t('workspace.conflict.chosenBothTheirsFirst')
                  : t('workspace.conflict.chosenBothOursFirst')

          return (
            <div
              key={`block:${segment.id}`}
              ref={(node) => {
                if (node) {
                  blockRefs.current.set(segment.id, node)
                } else {
                  blockRefs.current.delete(segment.id)
                }
              }}
              onClick={() => setActiveBlockId(segment.id)}
              className={cn(
                'overflow-hidden rounded-[var(--radius-control)] border bg-[var(--surface)] transition-[border-color] duration-150',
                isResolved
                  ? 'border-[var(--success-border)]'
                  : isActive
                    ? 'border-[var(--warning)]'
                    : 'border-[var(--warning-border)]',
              )}
            >
              {/* 块标题与单块裁决按钮 */}
              <div
                className={cn(
                  'flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-1.5',
                  isResolved ? 'bg-[var(--success-soft)]' : 'bg-[var(--warning-soft)]',
                )}
              >
                <span className="type-meta-mono flex items-center gap-2 font-medium text-[var(--text-primary)] tabular-nums">
                  {t('workspace.conflict.blockTitle', {
                    index: segment.id,
                    start: segment.startLine,
                    end: segment.endLine,
                  })}
                </span>

                <div className="flex flex-wrap items-center gap-1">
                  {isResolved ? (
                    <>
                      <CapsuleBadge
                        variant="success"
                        className="mr-1 border-[var(--success-border)] bg-[var(--surface)]"
                      >
                        {chosenBadgeText}
                      </CapsuleBadge>
                      {decision.choice === 'both' && (
                        <button
                          type="button"
                          disabled={mutating || saving}
                          onClick={(event) => {
                            event.stopPropagation()
                            handleSwapBothOrder(segment.id)
                          }}
                          className="type-badge focus-ring inline-flex h-6 cursor-pointer items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--border)] bg-[var(--surface)] px-2 text-[var(--text-primary)] transition-[background-color,border-color] duration-150 hover:border-[var(--border-hover)] hover:bg-[var(--surface-hover)] disabled:opacity-40"
                        >
                          <ArrowLeftRight aria-hidden="true" className="h-3 w-3" strokeWidth={1.65} />
                          <span>{t('workspace.conflict.swapOrder')}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={mutating || saving}
                        onClick={(event) => {
                          event.stopPropagation()
                          handleResetBlock(segment.id)
                        }}
                        className="type-badge focus-ring inline-flex h-6 cursor-pointer items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--border)] bg-[var(--surface)] px-2 text-[var(--text-secondary)] transition-[color,background-color,border-color] duration-150 hover:border-[var(--border-hover)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
                      >
                        <RotateCcw aria-hidden="true" className="h-3 w-3" strokeWidth={1.65} />
                        <span>{t('workspace.conflict.undoChoice')}</span>
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        disabled={mutating || saving}
                        onClick={(event) => {
                          event.stopPropagation()
                          handleChooseBlock(segment.id, 'ours')
                        }}
                        className="type-badge focus-ring inline-flex h-6 cursor-pointer items-center rounded-[var(--radius-xs)] border border-[var(--border)] bg-[var(--surface)] px-2 font-medium text-[var(--text-primary)] transition-[background-color,border-color] duration-150 hover:border-[var(--border-hover)] hover:bg-[var(--surface-hover)] disabled:opacity-40"
                      >
                        {t('workspace.conflict.keepOurs')}
                      </button>
                      <button
                        type="button"
                        disabled={mutating || saving}
                        onClick={(event) => {
                          event.stopPropagation()
                          handleChooseBlock(segment.id, 'theirs')
                        }}
                        className="type-badge focus-ring inline-flex h-6 cursor-pointer items-center rounded-[var(--radius-xs)] border border-[var(--border)] bg-[var(--surface)] px-2 font-medium text-[var(--text-primary)] transition-[background-color,border-color] duration-150 hover:border-[var(--border-hover)] hover:bg-[var(--surface-hover)] disabled:opacity-40"
                      >
                        {t('workspace.conflict.keepTheirs')}
                      </button>
                      <button
                        type="button"
                        disabled={mutating || saving}
                        onClick={(event) => {
                          event.stopPropagation()
                          handleChooseBlock(segment.id, 'both')
                        }}
                        className="type-badge focus-ring inline-flex h-6 cursor-pointer items-center rounded-[var(--radius-xs)] border border-[var(--border)] bg-[var(--surface)] px-2 font-medium text-[var(--text-primary)] transition-[background-color,border-color] duration-150 hover:border-[var(--border-hover)] hover:bg-[var(--surface-hover)] disabled:opacity-40"
                      >
                        {t('workspace.conflict.keepBoth')}
                      </button>
                    </>
                  )}
                </div>
              </div>

              {/* 块内容区：已裁决预览 / 内联对比 / 左右分栏 */}
              {isResolved ? (
                <div
                  className="overflow-x-auto bg-[var(--diff-add-line)] px-3 py-2 font-mono"
                  style={{
                    fontSize: `${codeFontSize}px`,
                    lineHeight: `${lineHeight}px`,
                  }}
                >
                  {resolvedLines.length === 0 ? (
                    <span className="type-meta font-sans text-[var(--text-tertiary)]">
                      {t('workspace.conflict.emptyResult')}
                    </span>
                  ) : (
                    resolvedLines.map((line, idx) => (
                      <div key={idx} className="flex items-baseline gap-2">
                        <span
                          aria-hidden="true"
                          className="w-3 shrink-0 select-none text-[var(--success)]"
                        >
                          +
                        </span>
                        <HighlightedCodeLine text={line} language={language} />
                      </div>
                    ))
                  )}
                </div>
              ) : viewMode === 'split' ? (
                <div>
                  <div
                    className="grid grid-cols-1 divide-y divide-[var(--border-subtle)] font-mono lg:grid-cols-2 lg:divide-x lg:divide-y-0"
                    style={{
                      fontSize: `${codeFontSize}px`,
                      lineHeight: `${lineHeight}px`,
                    }}
                  >
                    <div className="min-w-0 overflow-x-auto bg-[var(--diff-add-line)] p-2.5">
                      <div className="type-badge mb-1.5 font-mono text-[var(--success)]">
                        {oursTitle}
                      </div>
                      {segment.oursLines.length === 0 ? (
                        <div className="type-meta font-sans text-[var(--text-tertiary)]">
                          {t('workspace.conflict.emptySide')}
                        </div>
                      ) : (
                        segment.oursLines.map((line, idx) => (
                          <div key={idx}>
                            <HighlightedCodeLine text={line} language={language} />
                          </div>
                        ))
                      )}
                    </div>

                    <div className="min-w-0 overflow-x-auto bg-[var(--info-soft)] p-2.5">
                      <div className="type-badge mb-1.5 font-mono text-[var(--info)]">
                        {theirsTitle}
                      </div>
                      {segment.theirsLines.length === 0 ? (
                        <div className="type-meta font-sans text-[var(--text-tertiary)]">
                          {t('workspace.conflict.emptySide')}
                        </div>
                      ) : (
                        segment.theirsLines.map((line, idx) => (
                          <div key={idx}>
                            <HighlightedCodeLine text={line} language={language} />
                          </div>
                        ))
                      )}
                    </div>
                  </div>

                  {segment.baseLines && baseTitle && (
                    <div
                      className="overflow-x-auto border-t border-[var(--border-subtle)] bg-[var(--surface-raised)] px-3 py-2 font-mono"
                      style={{
                        fontSize: `${codeFontSize}px`,
                        lineHeight: `${lineHeight}px`,
                      }}
                    >
                      <div className="type-badge mb-1 font-mono text-[var(--text-tertiary)]">
                        {baseTitle}
                      </div>
                      {segment.baseLines.length === 0 ? (
                        <div className="type-meta font-sans text-[var(--text-tertiary)]">
                          {t('workspace.conflict.emptySide')}
                        </div>
                      ) : (
                        segment.baseLines.map((line, idx) => (
                          <div key={idx} className="text-[var(--text-secondary)]">
                            <HighlightedCodeLine text={line} language={language} />
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </div>
              ) : (
                <div
                  className="overflow-x-auto p-2.5 font-mono space-y-0.5"
                  style={{
                    fontSize: `${codeFontSize}px`,
                    lineHeight: `${lineHeight}px`,
                  }}
                >
                  <div className="type-badge rounded-[var(--radius-2xs)] bg-[var(--success-soft)] px-2 py-0.5 font-mono text-[var(--success)]">
                    {'<<<<<<< '}
                    {oursTitle}
                  </div>
                  {segment.oursLines.length === 0 ? (
                    <div className="type-meta px-2 font-sans text-[var(--text-tertiary)]">
                      {t('workspace.conflict.emptySide')}
                    </div>
                  ) : (
                    segment.oursLines.map((line, idx) => (
                      <div key={`o:${idx}`} className="bg-[var(--diff-add-line)] px-2">
                        <HighlightedCodeLine text={line} language={language} />
                      </div>
                    ))
                  )}

                  {segment.baseLines && baseTitle && (
                    <>
                      <div className="type-badge rounded-[var(--radius-2xs)] bg-[var(--surface-raised)] px-2 py-0.5 font-mono text-[var(--text-tertiary)]">
                        {'||||||| '}
                        {baseTitle}
                      </div>
                      {segment.baseLines.map((line, idx) => (
                        <div
                          key={`b:${idx}`}
                          className="bg-[var(--surface-raised)] px-2 text-[var(--text-secondary)]"
                        >
                          <HighlightedCodeLine text={line} language={language} />
                        </div>
                      ))}
                    </>
                  )}

                  <div className="type-badge px-2 font-mono text-[var(--text-quaternary)]">
                    =======
                  </div>

                  {segment.theirsLines.length === 0 ? (
                    <div className="type-meta px-2 font-sans text-[var(--text-tertiary)]">
                      {t('workspace.conflict.emptySide')}
                    </div>
                  ) : (
                    segment.theirsLines.map((line, idx) => (
                      <div key={`t:${idx}`} className="bg-[var(--info-soft)] px-2">
                        <HighlightedCodeLine text={line} language={language} />
                      </div>
                    ))
                  )}
                  <div className="type-badge rounded-[var(--radius-2xs)] bg-[var(--info-soft)] px-2 py-0.5 font-mono text-[var(--info)]">
                    {'>>>>>>> '}
                    {theirsTitle}
                  </div>
                </div>
              )}
            </div>
          )
        })}
      </div>

      {editorMenuPortal}
    </div>
  )
}
