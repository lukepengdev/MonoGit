import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  Check,
  Copy,
  Cpu,
  GitBranch,
  Keyboard,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Terminal,
  X,
  type LucideIcon,
} from 'lucide-react'
import {
  Button,
  CapsuleBadge,
  CardDivider,
  ConfirmDialog,
  EmptyState,
  Eyebrow,
  SectionHeader,
  Select,
  SettingCard,
  SettingRow,
  Switch,
  Tooltip,
  isTopMostDialog,
  registerOpenDialog,
  useToast,
} from '@/components/ui'
import {
  DESKTOP_CLOSE_TO_TRAY_KEY,
  DESKTOP_HIDE_DOCK_WHEN_CLOSED_KEY,
  getCloseToTrayPreference,
  getHideDockWhenClosedPreference,
  isMacDesktopPlatform,
  parseBooleanPreference,
  writeLocalBoolPreference,
} from '@/lib/desktop-behavior'
import {
  formatCommandTemplatePreview,
  resolvePreferredEditor,
  resolvePreferredTerminal,
  useExternalTools,
} from '@/lib/external-tools'
import {
  SUPPORTED_LOCALES,
  useI18n,
  type Locale,
  type LocalePreference,
} from '@/lib/i18n'
import { motionTransitions } from '@/lib/motion'
import {
  SHORTCUT_DEFINITIONS,
  isRecordingShortcut,
  useShortcuts,
} from '@/lib/shortcuts'
import {
  appInfo,
  cliToolInstall,
  cliToolStatus,
  cliToolUninstall,
  copyText,
  formatInvokeError,
  gitEnvironment,
  isTauriRuntime,
  kvGet,
  kvSet,
  repoGitConfigGet,
  repoGitConfigSet,
  runCacheClear,
  runCacheStats,
  type AppInfo,
  type CliToolStatus,
  type GitEnvironment,
  type RepoGitConfig,
  type RunCacheStats,
} from '@/lib/tauri'
import { formatByteSize } from '@/modules/runner/run-config'
import { CODE_FONT_SIZES, UI_FONT_SIZES, useTheme, type ThemeMode } from '@/lib/theme'
import { cn } from '@/lib/utils'
import { GitConfigForm } from '@/modules/workspace/GitConfigForm'
import {
  buildUpdateConfigRequest,
  countDirtyConfigFields,
  countRepoConfigOverrides,
  EMPTY_CONFIG_FORM_VALUES,
  extractFormValuesForScope,
  type RepoConfigFormValues,
} from '@/modules/workspace/repo-config-helpers'
import {
  AUTO_FETCH_INTERVAL_KV_KEY,
  AUTO_FETCH_INTERVAL_OPTIONS,
  parseAutoFetchIntervalMinutes,
  readInitialAutoFetchIntervalMinutes,
  writeLocalAutoFetchIntervalMinutes,
  type AutoFetchIntervalMinutes,
} from '@/modules/workspace/refresh-helpers'
import { ShortcutsSection } from './ShortcutsSection'

export type SettingsSectionId = 'general' | 'git' | 'shortcuts' | 'environment'

export interface SettingsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  activeSection: SettingsSectionId
  onSectionChange: (section: SettingsSectionId) => void
  gitEnv: GitEnvironment | null
  onGitEnvRefresh: () => Promise<void>
  activeRepoName?: string | null
  activeRepoConfig?: RepoGitConfig | null
  onOpenActiveRepoConfig?: () => void
  onGlobalGitConfigSaved?: (config: RepoGitConfig) => void
  updater?: {
    phase: 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'up-to-date' | 'error'
    latestVersion: string | null
    autoCheck: boolean
    onCheckUpdates: () => void
    onToggleAutoCheck: (enabled: boolean) => void
  }
}

interface SettingsSearchItem {
  id: string
  section: SettingsSectionId
  sectionLabel: string
  title: string
  description: string
  keywords: string[]
}

const SECTION_ICONS: Record<SettingsSectionId, LucideIcon> = {
  general: SlidersHorizontal,
  git: GitBranch,
  shortcuts: Keyboard,
  environment: Cpu,
}

/**
 * MonoGit 居中双栏设置弹窗（⌘,）：
 * 左栏搜索与分类导航，右栏承载通用设置、全局 Git 配置（~/.gitconfig）、快捷键与环境诊断。
 */
export function SettingsDialog({
  open,
  onOpenChange,
  activeSection,
  onSectionChange,
  gitEnv,
  onGitEnvRefresh,
  activeRepoName = null,
  activeRepoConfig = null,
  onOpenActiveRepoConfig,
  onGlobalGitConfigSaved,
  updater,
}: SettingsDialogProps) {
  const {
    preference,
    locale,
    systemLocale,
    setPreference,
    t,
  } = useI18n()
  const { mode, setMode, uiFontSize, setUiFontSize, codeFontSize, setCodeFontSize } = useTheme()
  const shortcuts = useShortcuts()
  const { toast } = useToast()
  const tRef = useRef(t)
  tRef.current = t
  const reducedMotion = useReducedMotion()
  const desktopRuntime = isTauriRuntime()
  const macDesktop = isMacDesktopPlatform()

  const dialogId = useId()
  const headingId = `${dialogId}-heading`
  const panelRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const mobileSearchInputRef = useRef<HTMLInputElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  const [searchQuery, setSearchQuery] = useState('')
  const [closeToTray, setCloseToTray] = useState(() => getCloseToTrayPreference())
  const [hideDockWhenClosed, setHideDockWhenClosed] = useState(() =>
    getHideDockWhenClosedPreference(),
  )
  const [autoFetchInterval, setAutoFetchInterval] = useState<AutoFetchIntervalMinutes>(() =>
    readInitialAutoFetchIntervalMinutes(),
  )
  const [envInfo, setEnvInfo] = useState<AppInfo | null>(null)
  const [refreshingGit, setRefreshingGit] = useState(false)
  const [localGitEnv, setLocalGitEnv] = useState<GitEnvironment | null>(gitEnv)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [cacheStats, setCacheStats] = useState<RunCacheStats | null>(null)
  const [loadingCacheStats, setLoadingCacheStats] = useState(false)
  const [clearingCache, setClearingCache] = useState(false)
  const [confirmClearCacheOpen, setConfirmClearCacheOpen] = useState(false)
  const [cliStatus, setCliStatus] = useState<CliToolStatus | null>(null)
  const [cliMutating, setCliMutating] = useState(false)
  const [cliFallbackSuggested, setCliFallbackSuggested] = useState(false)
  const [cliFeedbackMsg, setCliFeedbackMsg] = useState<string | null>(null)
  const [globalConfig, setGlobalConfig] = useState<RepoGitConfig | null>(null)
  const [globalInitial, setGlobalInitial] = useState<RepoConfigFormValues>(
    EMPTY_CONFIG_FORM_VALUES,
  )
  const [globalValues, setGlobalValues] = useState<RepoConfigFormValues>(
    EMPTY_CONFIG_FORM_VALUES,
  )
  const [loadingGlobalConfig, setLoadingGlobalConfig] = useState(false)
  const [savingGlobalConfig, setSavingGlobalConfig] = useState(false)
  const [bridgeGuardOpen, setBridgeGuardOpen] = useState(false)
  const {
    detected: externalTools,
    editorPref,
    terminalPref,
    loading: loadingExternalTools,
    refreshTools: refreshExternalTools,
    setEditorPref,
    setTerminalPref,
  } = useExternalTools()
  const [customEditorInput, setCustomEditorInput] = useState(() => editorPref.customCommand)

  useEffect(() => {
    setCustomEditorInput(editorPref.customCommand)
  }, [editorPref.customCommand])

  useEffect(() => {
    if (editorPref.toolId !== 'custom') return
    if (customEditorInput.trim() === editorPref.customCommand.trim()) return
    const timer = window.setTimeout(() => {
      void setEditorPref({
        toolId: 'custom',
        customCommand: customEditorInput,
      })
    }, 300)
    return () => window.clearTimeout(timer)
  }, [customEditorInput, editorPref.customCommand, editorPref.toolId, setEditorPref])

  useEffect(() => {
    setLocalGitEnv(gitEnv)
  }, [gitEnv])

  useEffect(() => {
    if (!open) {
      setSearchQuery('')
      return
    }
    let active = true
    void appInfo()
      .then((info) => {
        if (active) setEnvInfo(info)
      })
      .catch(() => {
        // ignore in preview
      })

    if (desktopRuntime) {
      setLoadingCacheStats(true)
      void runCacheStats()
        .then((stats) => {
          if (active) setCacheStats(stats)
        })
        .catch(() => {})
        .finally(() => {
          if (active) setLoadingCacheStats(false)
        })

      setCliFallbackSuggested(false)
      setCliFeedbackMsg(null)
      void cliToolStatus()
        .then((st) => {
          if (active) setCliStatus(st)
        })
        .catch(() => {})
    }

    if (desktopRuntime) {
      void Promise.all([
        kvGet(DESKTOP_CLOSE_TO_TRAY_KEY),
        kvGet(DESKTOP_HIDE_DOCK_WHEN_CLOSED_KEY),
        kvGet(AUTO_FETCH_INTERVAL_KV_KEY),
      ])
        .then(([closeEntry, hideDockEntry, autoFetchEntry]) => {
          if (!active) return
          if (closeEntry) {
            const val = parseBooleanPreference(closeEntry.value, true)
            setCloseToTray(val)
            writeLocalBoolPreference(DESKTOP_CLOSE_TO_TRAY_KEY, val)
          }
          if (hideDockEntry) {
            const val = parseBooleanPreference(hideDockEntry.value, false)
            setHideDockWhenClosed(val)
            writeLocalBoolPreference(DESKTOP_HIDE_DOCK_WHEN_CLOSED_KEY, val)
          }
          if (autoFetchEntry) {
            const mins = parseAutoFetchIntervalMinutes(autoFetchEntry.value)
            setAutoFetchInterval(mins)
            writeLocalAutoFetchIntervalMinutes(mins)
          }
        })
        .catch(() => {
          // keep localStorage fallback
        })
    }

    return () => {
      active = false
    }
  }, [open, desktopRuntime])

  useEffect(() => {
    if (!open) {
      setBridgeGuardOpen(false)
      return
    }
    let active = true
    setLoadingGlobalConfig(true)
    void repoGitConfigGet('')
      .then((res) => {
        if (!active) return
        setGlobalConfig(res)
        const next = extractFormValuesForScope(res, 'global')
        setGlobalInitial(next)
        setGlobalValues(next)
      })
      .catch((err) => {
        if (active) {
          toast({
            title: tRef.current('error.actionFailed'),
            description: formatInvokeError(err),
            variant: 'danger',
          })
        }
      })
      .finally(() => {
        if (active) setLoadingGlobalConfig(false)
      })

    return () => {
      active = false
    }
  }, [open, toast])

  useLayoutEffect(() => {
    if (!open) return
    return registerOpenDialog(dialogId)
  }, [open, dialogId])

  useEffect(() => {
    if (!open) return
    previousFocusRef.current = document.activeElement as HTMLElement | null
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const timer = window.setTimeout(() => panelRef.current?.focus(), 0)
    return () => {
      window.clearTimeout(timer)
      document.body.style.overflow = prevOverflow
      previousFocusRef.current?.focus()
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        !isTopMostDialog(dialogId) ||
        event.defaultPrevented ||
        event.isComposing ||
        shortcuts.isRecording ||
        isRecordingShortcut()
      ) {
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        if (searchQuery.trim() !== '') {
          setSearchQuery('')
        } else if (!savingGlobalConfig) {
          onOpenChange(false)
        }
        return
      }
      if (shortcuts.matches('settingsSearch', event)) {
        event.preventDefault()
        const targetInput =
          searchInputRef.current && searchInputRef.current.offsetParent !== null
            ? searchInputRef.current
            : mobileSearchInputRef.current
        targetInput?.focus()
        targetInput?.select()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [open, dialogId, searchQuery, savingGlobalConfig, onOpenChange, shortcuts])

  const handleCloseToTrayChange = useCallback((enabled: boolean) => {
    setCloseToTray(enabled)
    writeLocalBoolPreference(DESKTOP_CLOSE_TO_TRAY_KEY, enabled)
    void kvSet(DESKTOP_CLOSE_TO_TRAY_KEY, enabled ? 'true' : 'false', true).catch(() => {})
  }, [])

  const handleHideDockChange = useCallback((enabled: boolean) => {
    setHideDockWhenClosed(enabled)
    writeLocalBoolPreference(DESKTOP_HIDE_DOCK_WHEN_CLOSED_KEY, enabled)
    void kvSet(DESKTOP_HIDE_DOCK_WHEN_CLOSED_KEY, enabled ? 'true' : 'false', true).catch(
      () => {},
    )
  }, [])

  const handleAutoFetchIntervalChange = useCallback((raw: string) => {
    const mins = parseAutoFetchIntervalMinutes(raw)
    setAutoFetchInterval(mins)
    writeLocalAutoFetchIntervalMinutes(mins)
    void kvSet(AUTO_FETCH_INTERVAL_KV_KEY, String(mins), true).catch(() => {})
  }, [])

  const handleRefreshCacheStats = async () => {
    setLoadingCacheStats(true)
    try {
      const stats = await runCacheStats()
      setCacheStats(stats)
    } catch {
      // ignore
    } finally {
      setLoadingCacheStats(false)
    }
  }

  const handleConfirmClearCache = async () => {
    setClearingCache(true)
    try {
      const freed = await runCacheClear('all')
      setConfirmClearCacheOpen(false)
      toast({
        title: t('settings.env.runCacheClearedToast', { size: formatByteSize(freed) }),
        variant: 'neutral',
        duration: 2400,
      })
      await handleRefreshCacheStats()
    } catch (err) {
      toast({
        title: t('workspace.toast.operationFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    } finally {
      setClearingCache(false)
    }
  }

  const handleRefreshGit = async () => {
    setRefreshingGit(true)
    try {
      await onGitEnvRefresh()
      const fresh = await gitEnvironment()
      setLocalGitEnv(fresh)
    } finally {
      setRefreshingGit(false)
    }
  }

  const handleCopy = async (key: string, label: string, value: string) => {
    try {
      await copyText(value)
      setCopiedKey(key)
      toast({ title: t('settings.env.copySuccess', { label }), variant: 'success', duration: 2200 })
      window.setTimeout(() => {
        setCopiedKey((cur) => (cur === key ? null : cur))
      }, 1800)
    } catch (err) {
      toast({
        title: t('error.actionFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    }
  }

  const globalDirtyCount = useMemo(
    () => countDirtyConfigFields(globalInitial, globalValues),
    [globalInitial, globalValues],
  )
  const activeRepoOverrideCount = useMemo(
    () => countRepoConfigOverrides(activeRepoConfig),
    [activeRepoConfig],
  )

  const handleDiscardGlobalConfig = () => {
    setGlobalValues(globalInitial)
    setBridgeGuardOpen(false)
  }

  const persistGlobalConfig = async (afterSave?: () => void) => {
    const req = buildUpdateConfigRequest('global', globalInitial, globalValues)
    if (!req) {
      afterSave?.()
      return
    }
    setSavingGlobalConfig(true)
    try {
      const updated = await repoGitConfigSet('', req)
      setGlobalConfig(updated)
      const next = extractFormValuesForScope(updated, 'global')
      setGlobalInitial(next)
      setGlobalValues(next)
      setBridgeGuardOpen(false)
      toast({
        title: t('settings.git.globalSavedToast'),
        variant: 'success',
        duration: 2400,
      })
      onGlobalGitConfigSaved?.(updated)
      afterSave?.()
    } catch (err) {
      toast({
        title: t('error.actionFailed'),
        description: formatInvokeError(err),
        variant: 'danger',
      })
    } finally {
      setSavingGlobalConfig(false)
    }
  }

  const handleTryOpenActiveRepoConfig = () => {
    if (!onOpenActiveRepoConfig) return
    if (globalDirtyCount > 0) {
      setBridgeGuardOpen(true)
      return
    }
    onOpenChange(false)
    onOpenActiveRepoConfig()
  }

  const sections = useMemo<
    readonly { id: SettingsSectionId; label: string; description: string }[]
  >(
    () => [
      {
        id: 'general',
        label: t('settings.cat.general.label'),
        description: t('settings.cat.general.desc'),
      },
      {
        id: 'git',
        label: t('settings.cat.git.label'),
        description: t('settings.cat.git.desc'),
      },
      {
        id: 'shortcuts',
        label: t('settings.cat.shortcuts.label'),
        description: t('settings.cat.shortcuts.desc'),
      },
      {
        id: 'environment',
        label: t('settings.cat.environment.label'),
        description: t('settings.cat.environment.desc'),
      },
    ],
    [t],
  )

  const searchItems = useMemo<readonly SettingsSearchItem[]>(
    () => [
      {
        id: 'appearance',
        section: 'general',
        sectionLabel: t('settings.cat.general.label'),
        title: t('settings.appearance.label'),
        description: t('settings.appearance.desc'),
        keywords: ['theme', 'dark', 'light', '主题', '深色', '浅色', '外观'],
      },
      {
        id: 'font-size',
        section: 'general',
        sectionLabel: t('settings.cat.general.label'),
        title: t('settings.font.ui.label'),
        description: t('settings.font.code.label'),
        keywords: ['font', 'size', 'code', 'zoom', '字体', '字号', '代码', '缩放'],
      },
      {
        id: 'language',
        section: 'general',
        sectionLabel: t('settings.cat.general.label'),
        title: t('settings.language.label'),
        description: t('settings.language.sectionTitle'),
        keywords: ['language', 'chinese', 'english', '语言', '中文', '英文'],
      },
      {
        id: 'externalTools',
        section: 'general',
        sectionLabel: t('settings.cat.general.label'),
        title: t('settings.externalTools.sectionTitle'),
        description: t('settings.externalTools.editorDesc'),
        keywords: [
          'external',
          'editor',
          'ide',
          'cursor',
          'vscode',
          'zed',
          'winc',
          'xcode',
          'sublime',
          'android studio',
          'deveco',
          'terminal',
          'iterm',
          'warp',
          'ghostty',
          '外部工具',
          '编辑器',
          '终端',
          '自定义命令',
        ],
      },
      {
        id: 'closeToTray',
        section: 'general',
        sectionLabel: t('settings.cat.general.label'),
        title: t('settings.desktop.closeToTrayTitle'),
        description: t('settings.desktop.closeToTrayDesc'),
        keywords: ['tray', 'close', 'background', '托盘', '后台', '关闭'],
      },
      {
        id: 'gitIdentity',
        section: 'git',
        sectionLabel: t('settings.cat.git.label'),
        title: `${t('repoConfig.identitySection')} (${t('repoConfig.nameLabel')} / ${t('repoConfig.emailLabel')})`,
        description: t('settings.git.searchIdentityDesc'),
        keywords: [
          'git',
          'global',
          'user.name',
          'user.email',
          'author',
          'identity',
          'email',
          'name',
          '全局',
          '身份',
          '署名',
          '邮箱',
          '用户名',
        ],
      },
      {
        id: 'gitWorkflow',
        section: 'git',
        sectionLabel: t('settings.cat.git.label'),
        title: `${t('repoConfig.pullRebaseLabel')} · ${t('repoConfig.autocrlfLabel')}`,
        description: t('settings.git.searchWorkflowDesc'),
        keywords: [
          'git',
          'pull.rebase',
          'rebase',
          'merge',
          'core.autocrlf',
          'autocrlf',
          'crlf',
          'lf',
          '拉取',
          '变基',
          '换行',
          '行尾',
        ],
      },
      {
        id: 'gitSigning',
        section: 'git',
        sectionLabel: t('settings.cat.git.label'),
        title: t('repoConfig.gpgsignLabel'),
        description: t('settings.git.searchSigningDesc'),
        keywords: [
          'git',
          'commit.gpgsign',
          'gpg',
          'ssh',
          'signing',
          'signingkey',
          '签名',
          '密钥',
        ],
      },
      {
        id: 'gitAutoFetch',
        section: 'git',
        sectionLabel: t('settings.cat.git.label'),
        title: t('settings.git.autoFetchLabel'),
        description: t('settings.git.autoFetchDesc'),
        keywords: [
          'git',
          'fetch',
          'auto',
          'remote',
          'sync',
          'background',
          '自动获取',
          '远端',
          '远程',
          '同步',
        ],
      },
      {
        id: 'shortcutsOverview',
        section: 'shortcuts',
        sectionLabel: t('settings.cat.shortcuts.label'),
        title: t('settings.cat.shortcuts.label'),
        description: t('settings.cat.shortcuts.desc'),
        keywords: ['shortcut', 'hotkey', 'keybinding', 'keyboard', '快捷键', '按键', '热键'],
      },
      ...SHORTCUT_DEFINITIONS.map((def) => {
        const formatted = shortcuts.format(def.id) || t('settings.shortcuts.unassigned')
        return {
          id: `shortcut-${def.id}`,
          section: 'shortcuts' as const,
          sectionLabel: t('settings.cat.shortcuts.label'),
          title: t(def.labelKey),
          description: formatted,
          keywords: [
            'shortcut',
            'hotkey',
            '快捷键',
            formatted.toLowerCase(),
            def.id.toLowerCase(),
          ],
        }
      }),
      {
        id: 'gitCli',
        section: 'environment',
        sectionLabel: t('settings.cat.environment.label'),
        title: t('settings.env.gitSection'),
        description: t('settings.cat.environment.desc'),
        keywords: ['git', 'cli', 'version', 'path', '版本', '路径'],
      },
      {
        id: 'sqlite',
        section: 'environment',
        sectionLabel: t('settings.cat.environment.label'),
        title: t('settings.env.dbPathLabel'),
        description: t('settings.env.appSection'),
        keywords: ['sqlite', 'db', 'database', '数据库', '版本'],
      },
      {
        id: 'appUpdates',
        section: 'environment',
        sectionLabel: t('settings.cat.environment.label'),
        title: t('settings.env.updateCheckLabel'),
        description: t('settings.env.updateAutoLabel'),
        keywords: ['update', 'release', 'version', 'upgrade', '更新', '版本', '升级'],
      },
      {
        id: 'runCache',
        section: 'environment',
        sectionLabel: t('settings.cat.environment.label'),
        title: t('settings.env.runCacheSection'),
        description: t('settings.env.runCacheLabel'),
        keywords: ['cache', 'deriveddata', 'spm', 'cargo', 'worktree', '缓存', '构建'],
      },
      {
        id: 'commandLine',
        section: 'environment',
        sectionLabel: t('settings.cat.environment.label'),
        title: t('settings.env.cliSection'),
        description: t('settings.env.cliLabel'),
        keywords: ['cli', 'monogit', 'terminal', 'command', 'path', '命令行', '终端', '唤起'],
      },
    ],
    [shortcuts, t],
  )

  const trimmedQuery = searchQuery.trim().toLowerCase()
  const isSearching = trimmedQuery.length > 0
  const searchResults = useMemo(() => {
    if (!isSearching) return []
    return searchItems.filter(
      (item) =>
        item.title.toLowerCase().includes(trimmedQuery) ||
        item.description.toLowerCase().includes(trimmedQuery) ||
        item.keywords.some((kw) => kw.includes(trimmedQuery)),
    )
  }, [isSearching, searchItems, trimmedQuery])

  const autoFetchOptions = useMemo(
    () =>
      AUTO_FETCH_INTERVAL_OPTIONS.map((mins) => ({
        value: String(mins),
        label:
          mins === 0
            ? t('settings.git.autoFetchOff')
            : t('settings.git.autoFetchMinutes', { minutes: mins }),
      })),
    [t],
  )

  const themeOptions = useMemo(
    () => [
      { value: 'system', label: t('settings.appearance.system') },
      { value: 'light', label: t('settings.appearance.light') },
      { value: 'dark', label: t('settings.appearance.dark') },
    ],
    [t],
  )

  const uiFontSizeOptions = useMemo(
    () =>
      UI_FONT_SIZES.map((value) => ({
        value,
        label: t(`settings.font.ui.${value}` as const),
      })),
    [t],
  )

  const codeFontSizeOptions = useMemo(
    () => CODE_FONT_SIZES.map((size) => ({ value: String(size), label: `${size} px` })),
    [],
  )

  const languageOptions = useMemo(
    () => [
      { value: 'system', label: t('settings.language.followSystem') },
      ...SUPPORTED_LOCALES.map((loc: Locale) => ({
        value: loc,
        label: t(`settings.language.autonym.${loc}`),
      })),
    ],
    [t],
  )

  const autoResolvedEditor = useMemo(
    () =>
      resolvePreferredEditor(
        externalTools.editors,
        { toolId: 'auto', customCommand: '' },
        t('settings.externalTools.customOption'),
        t('settings.externalTools.systemDefault'),
      ),
    [externalTools.editors, t],
  )

  const activeResolvedEditor = useMemo(
    () =>
      resolvePreferredEditor(
        externalTools.editors,
        { toolId: editorPref.toolId, customCommand: customEditorInput },
        t('settings.externalTools.customOption'),
        t('settings.externalTools.systemDefault'),
      ),
    [customEditorInput, editorPref.toolId, externalTools.editors, t],
  )

  const autoResolvedTerminal = useMemo(
    () => resolvePreferredTerminal(externalTools.terminals, { toolId: 'auto' }),
    [externalTools.terminals],
  )

  const editorOptions = useMemo(
    () => [
      {
        value: 'auto',
        label: t('settings.externalTools.autoOption', { name: autoResolvedEditor.name }),
      },
      ...externalTools.editors.map((tool) => ({
        value: tool.id,
        label: tool.id === 'system' ? t('settings.externalTools.systemDefault') : tool.name,
        description: tool.available
          ? t('settings.externalTools.detectedSuffix')
          : t('settings.externalTools.notInstalledSuffix'),
      })),
      {
        value: 'custom',
        label: t('settings.externalTools.customOption'),
      },
    ],
    [autoResolvedEditor.name, externalTools.editors, t],
  )

  const terminalOptions = useMemo(
    () => [
      {
        value: 'auto',
        label: t('settings.externalTools.autoOption', { name: autoResolvedTerminal.name }),
      },
      ...externalTools.terminals.map((tool) => ({
        value: tool.id,
        label: tool.name,
        description: tool.available
          ? t('settings.externalTools.detectedSuffix')
          : t('settings.externalTools.notInstalledSuffix'),
      })),
    ],
    [autoResolvedTerminal.name, externalTools.terminals, t],
  )

  const activeEditorCommandTemplate =
    editorPref.toolId === 'custom'
      ? customEditorInput.trim()
      : activeResolvedEditor.commandPreview
  const expandedCommandExample = useMemo(
    () => formatCommandTemplatePreview(activeEditorCommandTemplate),
    [activeEditorCommandTemplate],
  )

  const activeDescriptor = sections.find((s) => s.id === activeSection) ?? sections[0]
  const transition = reducedMotion ? motionTransitions.reduced : motionTransitions.easeSoft

  const renderRightContent = () => {
    if (isSearching) {
      return (
        <div className="flex-1 space-y-4 overflow-y-auto px-4 py-5 sm:px-6">
          {searchResults.length === 0 ? (
            <EmptyState
              eyebrow="NO MATCHES"
              title={t('settings.search.emptyTitle')}
              description={t('settings.search.emptyDescription')}
              className="rounded-[var(--radius-subpanel)]"
            />
          ) : (
            <SettingCard className="rounded-[var(--radius-subpanel)]">
              {searchResults.map((item, idx) => (
                <div key={item.id}>
                  {idx > 0 && <CardDivider inset />}
                  <div className="flex items-center justify-between gap-4 px-5 py-3.5 transition-[background-color] duration-150 hover:bg-[var(--surface-hover)]">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="type-body-medium text-[var(--text-primary)]">
                          {item.title}
                        </span>
                        <CapsuleBadge variant="subtle">{item.sectionLabel}</CapsuleBadge>
                      </div>
                      <p className="type-meta mt-0.5 truncate text-[var(--text-tertiary)]">
                        {item.description}
                      </p>
                    </div>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        setSearchQuery('')
                        onSectionChange(item.section)
                      }}
                    >
                      <span className="inline-flex items-center gap-1.5">
                        <span>{t('settings.search.goTo')}</span>
                        <ArrowRight aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={1.65} />
                      </span>
                    </Button>
                  </div>
                </div>
              ))}
            </SettingCard>
          )}
        </div>
      )
    }

    if (activeSection === 'general') {
      return (
        <div className="flex-1 space-y-5 overflow-y-auto px-4 py-5 sm:px-6">
          <div>
            <SectionHeader eyebrow="APPEARANCE" title={t('settings.appearance.sectionTitle')} />
            <SettingCard className="rounded-[var(--radius-subpanel)]">
              <SettingRow
                label={t('settings.appearance.label')}
                description={t('settings.appearance.desc')}
              >
                <Select
                  value={mode}
                  options={themeOptions}
                  ariaLabel={t('settings.appearance.label')}
                  onChange={(next) => {
                    if (next === 'system' || next === 'light' || next === 'dark') {
                      setMode(next as ThemeMode)
                    }
                  }}
                  className="w-full sm:w-44"
                />
              </SettingRow>
              <CardDivider inset />
              <SettingRow label={t('settings.font.ui.label')}>
                <Select
                  value={uiFontSize}
                  options={uiFontSizeOptions}
                  ariaLabel={t('settings.font.ui.label')}
                  onChange={(next) => {
                    if (next === 'small' || next === 'default' || next === 'large') {
                      setUiFontSize(next)
                    }
                  }}
                  className="w-full sm:w-44"
                />
              </SettingRow>
              <CardDivider inset />
              <SettingRow label={t('settings.font.code.label')}>
                <Select
                  value={String(codeFontSize)}
                  options={codeFontSizeOptions}
                  ariaLabel={t('settings.font.code.label')}
                  onChange={(next) => setCodeFontSize(Number(next))}
                  className="w-full sm:w-44"
                />
              </SettingRow>
            </SettingCard>
          </div>

          <div>
            <SectionHeader eyebrow="LANGUAGE" title={t('settings.language.sectionTitle')} />
            <SettingCard className="rounded-[var(--radius-subpanel)]">
              <SettingRow
                label={t('settings.language.label')}
                description={
                  preference === 'system'
                    ? t('settings.language.systemDesc', {
                        resolved: t(`settings.language.autonym.${systemLocale}`),
                      })
                    : t('settings.language.fixedDesc', {
                        resolved: t(`settings.language.autonym.${locale}`),
                      })
                }
              >
                <Select
                  value={preference}
                  options={languageOptions}
                  ariaLabel={t('settings.language.ariaLabel')}
                  onChange={(next) => {
                    if (next === 'system' || next === 'zh-CN' || next === 'en') {
                      setPreference(next as LocalePreference)
                    }
                  }}
                  className="w-full sm:w-44"
                />
              </SettingRow>
            </SettingCard>
          </div>

          <div>
            <SectionHeader
              eyebrow="EXTERNAL TOOLS"
              title={t('settings.externalTools.sectionTitle')}
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  isLoading={loadingExternalTools}
                  leftIcon={<RefreshCw className="h-3.5 w-3.5" strokeWidth={1.65} />}
                  onClick={() => void refreshExternalTools()}
                >
                  {t('settings.externalTools.rescan')}
                </Button>
              }
            />
            <SettingCard className="rounded-[var(--radius-subpanel)]">
              <SettingRow
                label={t('settings.externalTools.editorLabel')}
                description={t('settings.externalTools.editorDesc')}
              >
                <Select
                  value={editorPref.toolId}
                  options={editorOptions}
                  ariaLabel={t('settings.externalTools.editorLabel')}
                  onChange={(next) => {
                    void setEditorPref({
                      toolId: next,
                      customCommand: customEditorInput,
                    })
                  }}
                  className="w-full sm:w-52"
                />
              </SettingRow>

              {editorPref.toolId === 'custom' && (
                <>
                  <CardDivider inset />
                  <SettingRow
                    label={t('settings.externalTools.customCommandLabel')}
                    description={t('settings.externalTools.customCommandDesc')}
                  >
                    <input
                      type="text"
                      value={customEditorInput}
                      onChange={(event) => {
                        const nextValue = event.target.value
                        setCustomEditorInput(nextValue)
                      }}
                      onBlur={() => {
                        void setEditorPref({
                          toolId: 'custom',
                          customCommand: customEditorInput,
                        })
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          void setEditorPref({
                            toolId: 'custom',
                            customCommand: customEditorInput,
                          })
                        }
                      }}
                      aria-label={t('settings.externalTools.customCommandLabel')}
                      placeholder={t('settings.externalTools.customCommandPlaceholder')}
                      spellCheck={false}
                      className="type-meta-mono focus-ring h-9 w-full rounded-[var(--radius-control)] border border-[var(--border)] bg-[var(--surface-raised)] px-3 text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-quaternary)] transition-[border-color] duration-150 hover:border-[var(--border-hover)] sm:w-64"
                    />
                  </SettingRow>
                </>
              )}

              <CardDivider inset />

              <SettingRow
                label={t('settings.externalTools.terminalLabel')}
                description={t('settings.externalTools.terminalDesc')}
              >
                <Select
                  value={terminalPref.toolId}
                  options={terminalOptions}
                  ariaLabel={t('settings.externalTools.terminalLabel')}
                  onChange={(next) => {
                    void setTerminalPref({ toolId: next })
                  }}
                  className="w-full sm:w-52"
                />
              </SettingRow>

              <CardDivider inset />

              <SettingRow label={t('settings.externalTools.previewLabel')}>
                <span
                  title={expandedCommandExample || undefined}
                  className="type-meta-mono min-w-0 max-w-full truncate text-[var(--text-secondary)] sm:max-w-[300px]"
                >
                  {activeEditorCommandTemplate || t('settings.externalTools.previewEmpty')}
                </span>
              </SettingRow>
            </SettingCard>
          </div>

          <div>
            <SectionHeader eyebrow="DESKTOP BEHAVIOR" title={t('settings.desktop.sectionTitle')} />
            <SettingCard className="rounded-[var(--radius-subpanel)]">
              <SettingRow
                label={t('settings.desktop.closeToTrayTitle')}
                description={t('settings.desktop.closeToTrayDesc')}
              >
                <Switch
                  checked={closeToTray}
                  onCheckedChange={handleCloseToTrayChange}
                  aria-label={t('settings.desktop.closeToTrayTitle')}
                />
              </SettingRow>

              {macDesktop && (
                <>
                  <CardDivider inset />
                  <SettingRow
                    label={t('settings.desktop.hideDockTitle')}
                    description={
                      closeToTray
                        ? t('settings.desktop.hideDockDesc')
                        : t('settings.desktop.hideDockNeedTray')
                    }
                  >
                    <Switch
                      checked={hideDockWhenClosed}
                      disabled={!closeToTray}
                      onCheckedChange={handleHideDockChange}
                      aria-label={t('settings.desktop.hideDockTitle')}
                    />
                  </SettingRow>
                </>
              )}
            </SettingCard>
          </div>
        </div>
      )
    }

    if (activeSection === 'git') {
      return (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="flex-1 space-y-5 overflow-y-auto px-4 py-5 sm:px-6">
            {activeRepoName && onOpenActiveRepoConfig && (
              <div className="space-y-3 rounded-[var(--radius-subpanel)] border border-[var(--border)] bg-[var(--bg)] p-4">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Eyebrow>ACTIVE REPO</Eyebrow>
                      <span className="type-compact-medium text-[var(--text-primary)]">
                        {activeRepoName}
                      </span>
                      <CapsuleBadge
                        variant={activeRepoOverrideCount > 0 ? 'info' : 'subtle'}
                      >
                        {activeRepoOverrideCount > 0
                          ? t('repoConfig.overrideCountBadge', {
                              count: activeRepoOverrideCount,
                            })
                          : t('repoConfig.inheritAllBadge')}
                      </CapsuleBadge>
                    </div>
                    <p className="type-meta text-[var(--text-tertiary)]">
                      {t('settings.git.bridgeDesc', { name: activeRepoName })}
                    </p>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={savingGlobalConfig}
                    onClick={handleTryOpenActiveRepoConfig}
                    className="shrink-0"
                  >
                    <span className="inline-flex items-center gap-1">
                      <span>{t('settings.git.bridgeAction')}</span>
                      <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.65} />
                    </span>
                  </Button>
                </div>

                {bridgeGuardOpen && globalDirtyCount > 0 && (
                  <div className="flex flex-col gap-3 rounded-[var(--radius-control)] border border-[var(--warning-border)] bg-[var(--warning-soft)] p-3.5 sm:flex-row sm:items-center sm:justify-between">
                    <div className="flex min-w-0 items-start gap-2.5">
                      <AlertTriangle
                        aria-hidden="true"
                        className="mt-0.5 h-4 w-4 shrink-0 text-[var(--warning)]"
                        strokeWidth={1.75}
                      />
                      <div className="min-w-0 space-y-0.5">
                        <p className="type-compact-medium text-[var(--text-primary)]">
                          {t('settings.git.unsavedBridgeGuardTitle', {
                            count: globalDirtyCount,
                          })}
                        </p>
                        <p className="type-meta text-[var(--text-secondary)]">
                          {t('settings.git.unsavedBridgeGuardDesc')}
                        </p>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={savingGlobalConfig}
                        onClick={() => setBridgeGuardOpen(false)}
                      >
                        {t('repoConfig.guardContinue')}
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={savingGlobalConfig}
                        onClick={() => {
                          handleDiscardGlobalConfig()
                          onOpenChange(false)
                          onOpenActiveRepoConfig()
                        }}
                      >
                        {t('repoConfig.guardDiscardAndGo')}
                      </Button>
                      <Button
                        variant="primary"
                        size="sm"
                        isLoading={savingGlobalConfig}
                        onClick={() =>
                          void persistGlobalConfig(() => {
                            onOpenChange(false)
                            onOpenActiveRepoConfig()
                          })
                        }
                      >
                        {t('repoConfig.guardSaveAndGo')}
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="space-y-2">
              <SectionHeader eyebrow="REMOTE SYNC" title={t('settings.git.autoFetchSection')} />
              <SettingCard className="rounded-[var(--radius-subpanel)]">
                <SettingRow
                  label={t('settings.git.autoFetchLabel')}
                  description={t('settings.git.autoFetchDesc')}
                >
                  <Select
                    value={String(autoFetchInterval)}
                    options={autoFetchOptions}
                    ariaLabel={t('settings.git.autoFetchLabel')}
                    onChange={handleAutoFetchIntervalChange}
                    className="w-full sm:w-44"
                  />
                </SettingRow>
              </SettingCard>
            </div>

            <GitConfigForm
              scope="global"
              config={globalConfig}
              values={globalValues}
              disabled={savingGlobalConfig}
              loading={loadingGlobalConfig && !globalConfig}
              onChange={setGlobalValues}
            />
          </div>

          <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-[var(--border-subtle)] bg-[var(--bg)] px-4 py-3 sm:px-6">
            <div>
              {globalDirtyCount > 0 ? (
                <CapsuleBadge variant="warning">
                  {t('settings.git.unsavedCount', { count: globalDirtyCount })}
                </CapsuleBadge>
              ) : (
                <span className="type-meta text-[var(--text-tertiary)]">
                  {t('settings.git.globalSynced')}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                disabled={globalDirtyCount === 0 || savingGlobalConfig}
                onClick={handleDiscardGlobalConfig}
              >
                {t('settings.git.discardChanges')}
              </Button>
              <Button
                variant="primary"
                size="sm"
                isLoading={savingGlobalConfig}
                disabled={loadingGlobalConfig || globalDirtyCount === 0}
                onClick={() => void persistGlobalConfig()}
              >
                {t('settings.git.saveGlobalAction')}
              </Button>
            </div>
          </div>
        </div>
      )
    }

    if (activeSection === 'shortcuts') {
      return <ShortcutsSection open={open} />
    }

    return (
      <div className="flex-1 space-y-5 overflow-y-auto px-4 py-5 sm:px-6">
        <div>
          <SectionHeader
            eyebrow="GIT CLI"
            title={t('settings.env.gitSection')}
            action={
              <Button
                variant="secondary"
                size="sm"
                isLoading={refreshingGit}
                leftIcon={<RefreshCw className="h-3.5 w-3.5" strokeWidth={1.65} />}
                onClick={() => void handleRefreshGit()}
              >
                {t('settings.env.gitRefresh')}
              </Button>
            }
          />
          <SettingCard className="rounded-[var(--radius-subpanel)]">
            <SettingRow
              label={t('settings.env.gitStatusLabel')}
              description={localGitEnv?.message}
            >
              {localGitEnv ? (
                <CapsuleBadge variant={localGitEnv.available ? 'success' : 'warning'} dot>
                  {localGitEnv.available
                    ? t('settings.env.gitReadyBadge')
                    : t('settings.env.gitUnavailableBadge')}
                </CapsuleBadge>
              ) : (
                <CapsuleBadge variant="subtle" dot>
                  {t('settings.env.gitCheckingBadge')}
                </CapsuleBadge>
              )}
            </SettingRow>

            <CardDivider inset />

            <SettingRow label={t('settings.env.gitVersionLabel')}>
              <span className="type-meta-mono text-[var(--text-secondary)]">
                {localGitEnv?.version ?? t('settings.env.unknown')}
              </span>
            </SettingRow>

            <CardDivider inset />

            <SettingRow label={t('settings.env.gitPathLabel')}>
              <span
                title={localGitEnv?.executablePath ?? undefined}
                className="type-meta-mono min-w-0 max-w-full truncate text-[var(--text-secondary)] sm:max-w-[300px]"
              >
                {localGitEnv?.executablePath ?? t('settings.env.unknown')}
              </span>
            </SettingRow>
          </SettingCard>
        </div>

        <div>
          <SectionHeader eyebrow="RUNTIME" title={t('settings.env.appSection')} />
          <SettingCard className="rounded-[var(--radius-subpanel)]">
            <SettingRow label={t('settings.env.runtimeLabel')}>
              <CapsuleBadge variant={desktopRuntime ? 'success' : 'subtle'} dot>
                {desktopRuntime ? t('runtime.desktop') : t('runtime.browser')}
              </CapsuleBadge>
            </SettingRow>

            <CardDivider inset />

            <SettingRow label={t('settings.env.versionLabel')}>
              <span className="type-meta-mono tabular-nums text-[var(--text-secondary)]">
                v{envInfo?.version ?? '0.4.2'}
              </span>
            </SettingRow>

            {updater && (
              <>
                <CardDivider inset />
                <SettingRow
                  label={t('settings.env.updateCheckLabel')}
                  description={
                    updater.phase === 'available' || updater.phase === 'ready'
                      ? t('settings.env.updateAvailableDesc', {
                          version: `v${(updater.latestVersion ?? '').replace(/^[vV]+/, '')}`,
                        })
                      : updater.phase === 'up-to-date'
                        ? t('settings.env.updateUpToDateDesc')
                        : t('settings.env.updateCheckDesc')
                  }
                >
                  <div className="flex items-center gap-2">
                    {(updater.phase === 'available' || updater.phase === 'ready') &&
                      updater.latestVersion && (
                        <CapsuleBadge variant="info" mono>
                          ↑ v{updater.latestVersion.replace(/^[vV]+/, '')}
                        </CapsuleBadge>
                      )}
                    <Button
                      variant="secondary"
                      size="sm"
                      isLoading={updater.phase === 'checking'}
                      onClick={updater.onCheckUpdates}
                    >
                      {t('settings.env.updateCheckBtn')}
                    </Button>
                  </div>
                </SettingRow>

                <CardDivider inset />

                <SettingRow
                  label={t('settings.env.updateAutoLabel')}
                  description={t('settings.env.updateAutoDesc')}
                >
                  <Switch
                    checked={updater.autoCheck}
                    onCheckedChange={updater.onToggleAutoCheck}
                    aria-label={t('settings.env.updateAutoLabel')}
                  />
                </SettingRow>
              </>
            )}

            <CardDivider inset />

            <SettingRow label={t('settings.env.dbPathLabel')}>
              <div className="flex min-w-0 max-w-full items-center gap-2">
                <span
                  title={envInfo?.dbPath ?? undefined}
                  className="type-meta-mono min-w-0 flex-1 truncate text-[var(--text-secondary)] sm:flex-initial sm:max-w-[240px]"
                >
                  {envInfo?.dbPath ?? 'monogit.sqlite'}
                </span>
                {envInfo?.dbPath && (
                  <Button
                    variant="secondary"
                    size="sm"
                    leftIcon={
                      copiedKey === 'dbPath' ? (
                        <Check className="h-3.5 w-3.5" strokeWidth={1.75} />
                      ) : (
                        <Copy className="h-3.5 w-3.5" strokeWidth={1.65} />
                      )
                    }
                    onClick={() =>
                      void handleCopy('dbPath', t('settings.env.dbPathLabel'), envInfo.dbPath)
                    }
                  >
                    {copiedKey === 'dbPath' ? t('settings.env.copied') : t('settings.env.copy')}
                  </Button>
                )}
              </div>
            </SettingRow>
          </SettingCard>
        </div>

        {desktopRuntime && (
          <div>
            <SectionHeader eyebrow="COMMAND LINE" title={t('settings.env.cliSection')} />
            <SettingCard className="rounded-[var(--radius-subpanel)]">
              <SettingRow
                label={t('settings.env.cliLabel')}
                description={
                  cliStatus?.installed && cliStatus.installPath
                    ? t('settings.env.cliInstalledDesc', { path: cliStatus.installPath })
                    : t('settings.env.cliNotInstalledDesc', {
                        path: cliStatus?.recommendedPath ?? '/usr/local/bin/monogit',
                      })
                }
              >
                <div className="flex flex-wrap items-center gap-2">
                  <CapsuleBadge
                    variant={
                      cliStatus?.installed
                        ? cliStatus.managedByMonogit
                          ? 'success'
                          : 'warning'
                        : 'subtle'
                    }
                    dot
                  >
                    {cliStatus?.installed
                      ? cliStatus.managedByMonogit
                        ? t('settings.env.cliBadgeInstalled')
                        : t('settings.env.cliBadgeUnmanaged')
                      : t('settings.env.cliBadgeNotInstalled')}
                  </CapsuleBadge>
                  {cliStatus?.installed ? (
                    <Button
                      variant="destructive"
                      size="sm"
                      disabled={cliMutating || !cliStatus.managedByMonogit}
                      isLoading={cliMutating}
                      onClick={() => {
                        setCliMutating(true)
                        setCliFeedbackMsg(null)
                        void cliToolUninstall()
                          .then((next) => {
                            setCliStatus(next)
                            setCliFallbackSuggested(false)
                            toast({
                              title: t('settings.env.cliUninstalledToast'),
                              variant: 'neutral',
                              duration: 2200,
                            })
                          })
                          .catch((err) => {
                            toast({
                              title: t('error.actionFailed'),
                              description: formatInvokeError(err),
                              variant: 'danger',
                            })
                          })
                          .finally(() => setCliMutating(false))
                      }}
                    >
                      {t('settings.env.cliUninstallBtn')}
                    </Button>
                  ) : (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={cliMutating}
                      isLoading={cliMutating}
                      leftIcon={<Terminal className="h-3.5 w-3.5" strokeWidth={1.65} />}
                      onClick={() => {
                        setCliMutating(true)
                        setCliFeedbackMsg(null)
                        void cliToolInstall(false)
                          .then((res) => {
                            setCliStatus(res.status)
                            if (res.permissionDenied) {
                              setCliFallbackSuggested(true)
                              setCliFeedbackMsg(res.message)
                            } else {
                              setCliFallbackSuggested(false)
                              toast({
                                title: res.message,
                                variant: 'success',
                                duration: 2400,
                              })
                            }
                          })
                          .catch((err) => {
                            toast({
                              title: t('error.actionFailed'),
                              description: formatInvokeError(err),
                              variant: 'danger',
                            })
                          })
                          .finally(() => setCliMutating(false))
                      }}
                    >
                      {t('settings.env.cliInstallBtn')}
                    </Button>
                  )}
                </div>
              </SettingRow>

              {cliFallbackSuggested && (
                <>
                  <CardDivider inset />
                  <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                    <p className="type-compact min-w-0 flex-1 text-[var(--warning)]">
                      {cliFeedbackMsg || t('settings.env.cliPermissionFallbackDesc')}
                    </p>
                    <Button
                      variant="primary"
                      size="sm"
                      isLoading={cliMutating}
                      onClick={() => {
                        setCliMutating(true)
                        void cliToolInstall(true)
                          .then((res) => {
                            setCliStatus(res.status)
                            setCliFallbackSuggested(false)
                            setCliFeedbackMsg(null)
                            toast({
                              title: res.message,
                              variant: 'success',
                              duration: 2600,
                            })
                          })
                          .catch((err) => {
                            toast({
                              title: t('error.actionFailed'),
                              description: formatInvokeError(err),
                              variant: 'danger',
                            })
                          })
                          .finally(() => setCliMutating(false))
                      }}
                    >
                      {t('settings.env.cliInstallUserDirBtn')}
                    </Button>
                  </div>
                </>
              )}

              {cliStatus?.installed && cliStatus.pathExportHint && (
                <>
                  <CardDivider inset />
                  <SettingRow
                    label={t('settings.env.cliPathHintLabel')}
                    description={t('settings.env.cliPathHintDesc')}
                  >
                    <Button
                      variant="secondary"
                      size="sm"
                      leftIcon={
                        copiedKey === 'cliPathHint' ? (
                          <Check className="h-3.5 w-3.5" strokeWidth={1.75} />
                        ) : (
                          <Copy className="h-3.5 w-3.5" strokeWidth={1.65} />
                        )
                      }
                      onClick={() =>
                        void handleCopy(
                          'cliPathHint',
                          'PATH',
                          cliStatus.pathExportHint ?? '',
                        )
                      }
                    >
                      {copiedKey === 'cliPathHint'
                        ? t('settings.env.copied')
                        : t('settings.env.cliCopyExportBtn')}
                    </Button>
                  </SettingRow>
                </>
              )}

              <CardDivider inset />

              <SettingRow
                label={t('settings.env.cliUsageLabel')}
                description={t('settings.env.cliUsageDesc')}
              >
                <div className="flex items-center gap-2">
                  <code className="type-meta-mono rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-raised)] px-2.5 py-1 text-[var(--text-primary)]">
                    monogit .
                  </code>
                  <Button
                    variant="secondary"
                    size="sm"
                    leftIcon={
                      copiedKey === 'cliUsage' ? (
                        <Check className="h-3.5 w-3.5" strokeWidth={1.75} />
                      ) : (
                        <Copy className="h-3.5 w-3.5" strokeWidth={1.65} />
                      )
                    }
                    onClick={() =>
                      void handleCopy('cliUsage', 'monogit .', 'monogit .')
                    }
                  >
                    {copiedKey === 'cliUsage' ? t('settings.env.copied') : t('settings.env.copy')}
                  </Button>
                </div>
              </SettingRow>
            </SettingCard>
          </div>
        )}

        {desktopRuntime && (
          <div>
            <SectionHeader
              eyebrow="RUN CACHE"
              title={t('settings.env.runCacheSection')}
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  isLoading={loadingCacheStats}
                  leftIcon={<RefreshCw className="h-3.5 w-3.5" strokeWidth={1.65} />}
                  onClick={() => void handleRefreshCacheStats()}
                >
                  {t('settings.env.runCacheRefresh')}
                </Button>
              }
            />
            <SettingCard className="rounded-[var(--radius-subpanel)]">
              <SettingRow
                label={t('settings.env.runCacheLabel')}
                description={
                  cacheStats && cacheStats.totalBytes > 0
                    ? t('settings.env.runCacheDesc', {
                        derived: formatByteSize(cacheStats.derivedDataBytes),
                        entries: cacheStats.derivedDataEntries,
                        spm: formatByteSize(cacheStats.spmBytes),
                        cargo: formatByteSize(cacheStats.cargoBytes),
                      })
                    : t('settings.env.runCacheEmpty')
                }
              >
                <div className="flex items-center gap-2.5">
                  <span className="type-meta-mono tabular-nums text-[var(--text-secondary)]">
                    {formatByteSize(cacheStats?.totalBytes ?? 0)}
                  </span>
                  <Button
                    variant="destructive"
                    size="sm"
                    disabled={!cacheStats || cacheStats.totalBytes === 0 || clearingCache}
                    onClick={() => setConfirmClearCacheOpen(true)}
                  >
                    {t('settings.env.runCacheClear')}
                  </Button>
                </div>
              </SettingRow>
            </SettingCard>
          </div>
        )}
      </div>
    )
  }

  const dialogTree = (
    <AnimatePresence>
      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-6">
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={transition}
            onClick={() => {
              if (!savingGlobalConfig) onOpenChange(false)
            }}
            className="fixed inset-0 bg-[var(--overlay-backdrop)] backdrop-blur-[6px]"
          />

          <motion.div
            ref={panelRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={headingId}
            tabIndex={-1}
            initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.97 }}
            animate={reducedMotion ? { opacity: 1 } : { opacity: 1, scale: 1 }}
            exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.97 }}
            transition={transition}
            className="relative z-10 flex h-[min(600px,85vh)] w-full max-w-[820px] flex-col overflow-hidden rounded-[var(--radius-dialog)] border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-elevated)] outline-none md:flex-row"
          >
            {/* 桌面端左栏（224px）：搜索 + 分类导航 + 版本锚点 */}
            <aside className="hidden w-[224px] shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg)] select-none md:flex">
              <div className="p-3 pb-2">
                <div className="relative flex items-center">
                  <Search
                    aria-hidden="true"
                    className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-[var(--text-tertiary)]"
                    strokeWidth={1.75}
                  />
                  <input
                    ref={searchInputRef}
                    type="text"
                    value={searchQuery}
                    onChange={(event) => setSearchQuery(event.target.value)}
                    placeholder={t('settings.search.placeholder')}
                    aria-label={t('settings.search.ariaLabel')}
                    className="type-compact focus-ring h-8 w-full rounded-[var(--radius-pill)] border border-[var(--border)] bg-[var(--surface)] pl-8 pr-8 text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)] transition-[border-color] duration-150 hover:border-[var(--border-hover)]"
                  />
                  {isSearching && (
                    <div className="absolute right-1.5">
                      <Tooltip content={t('settings.search.clear')} side="bottom">
                        <button
                          type="button"
                          onClick={() => {
                            setSearchQuery('')
                            searchInputRef.current?.focus()
                          }}
                          aria-label={t('settings.search.clear')}
                          className="focus-ring inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-[var(--radius-pill)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                        >
                          <X className="h-3 w-3" strokeWidth={1.85} />
                        </button>
                      </Tooltip>
                    </div>
                  )}
                </div>
              </div>

              <nav
                aria-label={t('settings.nav.ariaLabel')}
                className="flex-1 space-y-1 overflow-y-auto px-2.5 py-1.5"
              >
                <Eyebrow className="px-2.5 pt-1">SETTINGS</Eyebrow>
                <ul className="space-y-0.5" role="list">
                  {sections.map((item) => {
                    const Icon = SECTION_ICONS[item.id]
                    const active = !isSearching && activeSection === item.id
                    return (
                      <li key={item.id}>
                        <button
                          type="button"
                          onClick={() => {
                            setSearchQuery('')
                            onSectionChange(item.id)
                          }}
                          aria-current={active ? 'page' : undefined}
                          className={cn(
                            'focus-ring flex h-8 w-full cursor-pointer items-center gap-2 rounded-[var(--radius-control)] border px-2.5 text-left transition-[color,background-color,border-color] duration-150',
                            active
                              ? 'type-compact-medium border-[var(--border)] bg-[var(--surface)] text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                              : 'type-compact border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                          )}
                        >
                          <Icon
                            aria-hidden="true"
                            strokeWidth={1.65}
                            className={cn(
                              'h-4 w-4 shrink-0',
                              active ? 'text-[var(--text-primary)]' : 'text-[var(--text-tertiary)]',
                            )}
                          />
                          <span className="min-w-0 flex-1 truncate">{item.label}</span>
                          {item.id === 'git' && globalDirtyCount > 0 && (
                            <CapsuleBadge variant="warning" mono>
                              {globalDirtyCount}
                            </CapsuleBadge>
                          )}
                        </button>
                      </li>
                    )
                  })}
                </ul>
              </nav>

              <div className="mt-auto border-t border-[var(--border-subtle)] px-3 py-2.5">
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('')
                    onSectionChange('environment')
                  }}
                  aria-label={t('settings.footerRuntimeAria')}
                  className="focus-ring flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-control)] px-2 py-1.5 text-left transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)]"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      aria-hidden="true"
                      className={cn(
                        'h-2 w-2 shrink-0 rounded-[var(--radius-pill)]',
                        localGitEnv?.available ? 'bg-[var(--success)]' : 'bg-[var(--text-tertiary)]',
                      )}
                    />
                    <span className="type-meta truncate text-[var(--text-secondary)]">
                      {desktopRuntime ? t('runtime.desktop') : t('runtime.browser')}
                    </span>
                  </span>
                  <span className="type-meta-mono tabular-nums text-[var(--text-tertiary)]">
                    v{envInfo?.version ?? '0.4.2'}
                  </span>
                </button>
              </div>
            </aside>

            {/* 窄屏顶部切换条与搜索框（<768px，MW-L1） */}
            <div className="flex shrink-0 flex-col gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg)] px-4 py-2.5 md:hidden">
              <div
                role="tablist"
                aria-label={t('settings.nav.ariaLabel')}
                className="flex items-center gap-1 overflow-x-auto whitespace-nowrap"
              >
                {sections.map((item) => {
                  const active = !isSearching && activeSection === item.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => {
                        setSearchQuery('')
                        onSectionChange(item.id)
                      }}
                      className={cn(
                        'focus-ring inline-flex h-7 shrink-0 cursor-pointer items-center rounded-[var(--radius-pill)] border px-3 transition-[color,background-color,border-color] duration-150',
                        active
                          ? 'type-meta border-[var(--border-hover)] bg-[var(--surface)] font-medium text-[var(--text-primary)] shadow-[var(--shadow-subtle)]'
                          : 'type-meta border-transparent bg-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                      )}
                    >
                      <span>{item.label}</span>
                      {item.id === 'git' && globalDirtyCount > 0 && (
                        <CapsuleBadge variant="warning" mono className="ml-1.5">
                          {globalDirtyCount}
                        </CapsuleBadge>
                      )}
                    </button>
                  )
                })}
              </div>

              <div className="relative flex items-center">
                <Search
                  aria-hidden="true"
                  className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-[var(--text-tertiary)]"
                  strokeWidth={1.75}
                />
                <input
                  ref={mobileSearchInputRef}
                  type="text"
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  placeholder={t('settings.search.placeholder')}
                  aria-label={t('settings.search.ariaLabel')}
                  className="type-compact focus-ring h-8 w-full rounded-[var(--radius-pill)] border border-[var(--border)] bg-[var(--surface)] pl-8 pr-8 text-[var(--text-primary)] placeholder:text-[var(--text-quaternary)] transition-[border-color] duration-150 hover:border-[var(--border-hover)]"
                />
                {isSearching && (
                  <div className="absolute right-1.5">
                    <Tooltip content={t('settings.search.clear')} side="bottom">
                      <button
                        type="button"
                        onClick={() => {
                          setSearchQuery('')
                          mobileSearchInputRef.current?.focus()
                        }}
                        aria-label={t('settings.search.clear')}
                        className="focus-ring inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-[var(--radius-pill)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                      >
                        <X className="h-3 w-3" strokeWidth={1.85} />
                      </button>
                    </Tooltip>
                  </div>
                )}
              </div>
            </div>

            {/* 右栏内容视图 */}
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--surface)]">
              <div className="flex shrink-0 items-center justify-between gap-4 border-b border-[var(--border-subtle)] px-4 py-4 sm:px-6">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 id={headingId} className="type-dialog-title truncate text-[var(--text-primary)]">
                      {isSearching ? t('settings.search.resultsTitle') : activeDescriptor.label}
                    </h2>
                    {isSearching && (
                      <CapsuleBadge variant="subtle" mono>
                        {t('settings.search.countBadge', { count: searchResults.length })}
                      </CapsuleBadge>
                    )}
                  </div>
                  <p className="type-meta mt-0.5 max-w-[65ch] truncate text-[var(--text-tertiary)]">
                    {isSearching
                      ? t('settings.search.resultsDescription', {
                          query: searchQuery.trim(),
                          count: searchResults.length,
                        })
                      : activeDescriptor.description}
                  </p>
                </div>

                <Tooltip content={t('settings.closeTooltip')} side="left">
                  <button
                    type="button"
                    disabled={savingGlobalConfig}
                    onClick={() => onOpenChange(false)}
                    aria-label={t('settings.closeAria')}
                    className="focus-ring inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-sm)] text-[var(--text-tertiary)] transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <X className="h-4 w-4" strokeWidth={1.65} />
                  </button>
                </Tooltip>
              </div>

              {renderRightContent()}
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  )

  return (
    <>
      {typeof document !== 'undefined' ? createPortal(dialogTree, document.body) : dialogTree}
      <ConfirmDialog
        open={confirmClearCacheOpen}
        onOpenChange={(next) => {
          if (!clearingCache) setConfirmClearCacheOpen(next)
        }}
        title={t('settings.env.runCacheConfirmTitle')}
        description={t('settings.env.runCacheConfirmDesc')}
        confirmText={t('settings.env.runCacheClear')}
        destructive
        isLoading={clearingCache}
        onConfirm={() => void handleConfirmClearCache()}
      />
    </>
  )
}
