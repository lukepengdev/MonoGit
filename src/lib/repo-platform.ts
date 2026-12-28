import type { MessageKey } from '@/lib/i18n'
import type { RepoPlatformInfo, RepoPlatformKind, RepoRecord } from '@/lib/tauri'

export const REPO_PLATFORM_KINDS: readonly RepoPlatformKind[] = [
  'ios',
  'macos',
  'android',
  'harmony',
  'desktop',
  'web',
  'cross-platform',
  'miniprogram',
  'backend',
  'sdk',
  'cli',
  'docs',
  'monorepo',
  'generic',
]

export const SHOW_PLATFORM_ICONS_KV_KEY = 'appearance.showPlatformIcons'
const SHOW_PLATFORM_ICONS_STORAGE_KEY = 'monogit.showPlatformIcons'

export function parseShowPlatformIcons(raw: string | null | undefined): boolean {
  if (raw === '0' || raw === 'false') return false
  return true
}

export function readInitialShowPlatformIcons(): boolean {
  try {
    if (typeof localStorage === 'undefined') return true
    return parseShowPlatformIcons(localStorage.getItem(SHOW_PLATFORM_ICONS_STORAGE_KEY))
  } catch {
    return true
  }
}

export function writeLocalShowPlatformIcons(enabled: boolean): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(SHOW_PLATFORM_ICONS_STORAGE_KEY, enabled ? '1' : '0')
    }
  } catch {
    // 忽略无存储环境或配额错误
  }
}

export const PLATFORM_LABEL_KEYS: Record<RepoPlatformKind, MessageKey> = {
  ios: 'platform.kind.ios',
  macos: 'platform.kind.macos',
  android: 'platform.kind.android',
  harmony: 'platform.kind.harmony',
  desktop: 'platform.kind.desktop',
  web: 'platform.kind.web',
  'cross-platform': 'platform.kind.cross-platform',
  miniprogram: 'platform.kind.miniprogram',
  backend: 'platform.kind.backend',
  sdk: 'platform.kind.sdk',
  cli: 'platform.kind.cli',
  docs: 'platform.kind.docs',
  monorepo: 'platform.kind.monorepo',
  generic: 'platform.kind.generic',
}

export const PLATFORM_SEARCH_KEYWORDS: Record<RepoPlatformKind, readonly string[]> = {
  ios: ['ios', 'apple', 'iphone', 'ipad', 'swift', 'swiftui', 'xcode', '苹果'],
  macos: ['macos', 'mac', 'osx', 'apple', 'cocoa', 'swiftui', '桌面苹果', '苹果'],
  android: ['android', '安卓', 'kotlin', 'java', 'gradle', 'jetpack', 'compose'],
  harmony: ['harmony', 'harmonyos', '鸿蒙', 'arkts', 'arkui', 'deveco', 'ohpm', 'openharmony'],
  desktop: ['desktop', '桌面', 'tauri', 'electron', 'wails', 'qt'],
  web: ['web', '网页', '前端', 'vite', 'react', 'vue', 'next', 'nuxt', 'html', 'frontend'],
  'cross-platform': [
    'cross-platform',
    'cross',
    '跨端',
    '多端',
    'flutter',
    'react native',
    'expo',
    'kmp',
    'uniapp',
    'taro',
    'capacitor',
    'maui',
  ],
  miniprogram: ['miniprogram', 'mini', 'wechat', '小程序', '微信', '支付宝'],
  backend: [
    'backend',
    'server',
    'api',
    '后端',
    '后台',
    '服务',
    'go',
    'nestjs',
    'spring',
    'fastapi',
    'django',
    'docker',
  ],
  sdk: ['sdk', 'lib', 'library', 'package', 'plugin', '库', '组件', '插件', '扩展'],
  cli: ['cli', 'tool', 'script', '命令行', '工具', '脚手架', '脚本'],
  docs: ['docs', 'doc', 'markdown', 'wiki', '文档', '规范', '笔记'],
  monorepo: ['monorepo', 'fullstack', 'workspace', '复合', '全栈', '多模块'],
  generic: ['generic', 'git', '通用', '未识别'],
}

export interface ResolvedRepoPlatform {
  primary: RepoPlatformKind
  isManual: boolean
  auto: RepoPlatformInfo | null
  subPlatforms: readonly RepoPlatformKind[]
  framework: string | null
}

export function resolveEffectivePlatform(
  repo: Pick<RepoRecord, 'platformAuto' | 'platformOverride'>,
): ResolvedRepoPlatform {
  const auto = repo.platformAuto ?? null
  if (repo.platformOverride) {
    return {
      primary: repo.platformOverride,
      isManual: true,
      auto,
      subPlatforms: [],
      framework: null,
    }
  }
  if (auto) {
    return {
      primary: auto.primary,
      isManual: false,
      auto,
      subPlatforms: auto.subPlatforms ?? [],
      framework: auto.framework ?? null,
    }
  }
  return {
    primary: 'generic',
    isManual: false,
    auto: null,
    subPlatforms: [],
    framework: null,
  }
}

export function getPlatformSearchText(
  repo: Pick<RepoRecord, 'platformAuto' | 'platformOverride'>,
): string {
  const effective = resolveEffectivePlatform(repo)
  const parts: string[] = [...PLATFORM_SEARCH_KEYWORDS[effective.primary]]
  for (const sub of effective.subPlatforms) {
    parts.push(...PLATFORM_SEARCH_KEYWORDS[sub])
  }
  if (effective.framework) {
    parts.push(effective.framework)
  }
  return parts.join(' ').toLowerCase()
}
