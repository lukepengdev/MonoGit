import { useMemo } from 'react'
import { RefreshCw } from 'lucide-react'
import {
  Button,
  CardDivider,
  SectionHeader,
  Select,
  SettingCard,
  SettingRow,
  Switch,
} from '@/components/ui'
import {
  formatCommandTemplatePreview,
  resolvePreferredEditor,
  resolvePreferredTerminal,
  type ExternalEditorPreference,
  type ExternalTerminalPreference,
} from '@/lib/external-tools'
import {
  SUPPORTED_LOCALES,
  useI18n,
  type Locale,
  type LocalePreference,
} from '@/lib/i18n'
import type { DetectedExternalTools } from '@/lib/tauri'
import {
  CODE_FONT_SIZES,
  FONT_PREFERENCES,
  UI_FONT_SIZES,
  useTheme,
  type ThemeMode,
} from '@/lib/theme'

export interface GeneralSectionProps {
  macDesktop: boolean
  showPlatformIcons?: boolean
  onShowPlatformIconsChange?: (enabled: boolean) => void
  closeToTray: boolean
  hideDockWhenClosed: boolean
  onCloseToTrayChange: (enabled: boolean) => void
  onHideDockChange: (enabled: boolean) => void
  externalTools: DetectedExternalTools
  editorPref: ExternalEditorPreference
  terminalPref: ExternalTerminalPreference
  loadingExternalTools: boolean
  customEditorInput: string
  onCustomEditorInputChange: (value: string) => void
  onRefreshExternalTools: () => Promise<void>
  onSetEditorPref: (pref: ExternalEditorPreference) => Promise<void>
  onSetTerminalPref: (pref: ExternalTerminalPreference) => Promise<void>
}

/**
 * 设置弹窗 › 通用分类：
 * 外观与字体缩放、界面语言、外部编辑器/终端偏好及桌面关闭驻留行为。
 */
export function GeneralSection({
  macDesktop,
  showPlatformIcons = true,
  onShowPlatformIconsChange,
  closeToTray,
  hideDockWhenClosed,
  onCloseToTrayChange,
  onHideDockChange,
  externalTools,
  editorPref,
  terminalPref,
  loadingExternalTools,
  customEditorInput,
  onCustomEditorInputChange,
  onRefreshExternalTools,
  onSetEditorPref,
  onSetTerminalPref,
}: GeneralSectionProps) {
  const { preference, locale, systemLocale, setPreference, t } = useI18n()
  const {
    mode,
    setMode,
    uiFontSize,
    setUiFontSize,
    codeFontSize,
    setCodeFontSize,
    fontPreference,
    setFontPreference,
  } = useTheme()

  const themeOptions = useMemo(
    () => [
      { value: 'system', label: t('settings.appearance.system') },
      { value: 'light', label: t('settings.appearance.light') },
      { value: 'dark', label: t('settings.appearance.dark') },
    ],
    [t],
  )

  const fontPreferenceOptions = useMemo(
    () =>
      FONT_PREFERENCES.map((value) => ({
        value,
        label: t(`settings.font.family.${value}` as const),
      })),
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
          <SettingRow label={t('settings.font.family.label')}>
            <Select
              value={fontPreference}
              options={fontPreferenceOptions}
              ariaLabel={t('settings.font.family.label')}
              onChange={(next) => {
                if (next === 'system' || next === 'project') {
                  setFontPreference(next)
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
          {onShowPlatformIconsChange && (
            <>
              <CardDivider inset />
              <SettingRow
                label={t('settings.appearance.platformIconsLabel')}
                description={t('settings.appearance.platformIconsDesc')}
              >
                <Switch
                  checked={showPlatformIcons}
                  onCheckedChange={onShowPlatformIconsChange}
                  aria-label={t('settings.appearance.platformIconsLabel')}
                />
              </SettingRow>
            </>
          )}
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
              onClick={() => void onRefreshExternalTools()}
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
                void onSetEditorPref({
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
                    onCustomEditorInputChange(event.target.value)
                  }}
                  onBlur={() => {
                    void onSetEditorPref({
                      toolId: 'custom',
                      customCommand: customEditorInput,
                    })
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      void onSetEditorPref({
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
                void onSetTerminalPref({ toolId: next })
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
              onCheckedChange={onCloseToTrayChange}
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
                  onCheckedChange={onHideDockChange}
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
