import type { RemoteInfo } from '@/lib/tauri'

export type RemoteProtocol = 'https' | 'http' | 'ssh' | 'git' | 'file' | 'other'

export interface ParsedRemoteUrl {
  normalized: string
  protocol: RemoteProtocol
  host: string | null
  repoName: string | null
  webUrl: string | null
  displayTarget: string
}

export type RemoteNameValidation =
  | { valid: true }
  | { valid: false; reason: 'empty' | 'chars' | 'syntax' | 'duplicate' }

export type RemoteUrlValidation =
  | { valid: true }
  | { valid: false; reason: 'empty' | 'unsafe' | 'invalid' }

export type FolderNameValidation =
  | { valid: true }
  | { valid: false; reason: 'empty' | 'invalid' }

const CLONE_FLAGS_WITH_VALUE = new Set([
  '--depth',
  '-b',
  '--branch',
  '-o',
  '--origin',
  '-c',
  '--config',
  '-j',
  '--jobs',
  '--filter',
  '--template',
  '--reference',
  '--reference-if-able',
  '--separate-git-dir',
  '-u',
  '--upload-pack',
  '--server-option',
  '--shallow-since',
  '--shallow-exclude',
])

/** 清理用户粘贴的远程地址（支持剥离整句 `git clone [opts] <url>` 前缀与首尾空白） */
export function normalizeRemoteUrlInput(raw: string): string {
  let trimmed = raw.trim()
  if (/^git\s+clone\s+/i.test(trimmed)) {
    const rest = trimmed.replace(/^git\s+clone\s+/i, '').trim()
    const rawTokens = rest.split(/\s+/)
    let skipNext = false
    for (const token of rawTokens) {
      if (skipNext) {
        skipNext = false
        continue
      }
      const cleaned = token.replace(/^['"]|['"]$/g, '')
      if (!cleaned) continue
      if (cleaned.startsWith('-')) {
        if (!cleaned.includes('=') && CLONE_FLAGS_WITH_VALUE.has(cleaned)) {
          skipNext = true
        }
        continue
      }
      trimmed = cleaned
      break
    }
  }
  return trimmed
}

function cleanRepoSegment(rawSegment: string): string {
  const withoutTrailing = rawSegment.replace(/\/+$/, '')
  const strippedGit = withoutTrailing.endsWith('.git')
    ? withoutTrailing.slice(0, -4)
    : withoutTrailing
  return strippedGit.replace(/\/+$/, '')
}

function extractRepoNameFromPath(pathText: string): string | null {
  const clean = cleanRepoSegment(pathText)
  if (!clean) return null
  const parts = clean.split(/[/\\]/).filter(Boolean)
  const last = parts[parts.length - 1]
  return last && last.length > 0 ? last : null
}

function stripPort(hostPort: string): string {
  if (hostPort.startsWith('[')) {
    const endIdx = hostPort.indexOf(']')
    if (endIdx !== -1) return hostPort.slice(1, endIdx)
  }
  const colonIdx = hostPort.indexOf(':')
  return colonIdx === -1 ? hostPort : hostPort.slice(0, colonIdx)
}

/** 解析任意 Git 远程地址，输出协议、Host、推导仓库名、安全网页链接与精简展示路径 */
export function parseRemoteUrl(raw: string): ParsedRemoteUrl {
  const normalized = normalizeRemoteUrlInput(raw)
  if (!normalized) {
    return {
      normalized: '',
      protocol: 'other',
      host: null,
      repoName: null,
      webUrl: null,
      displayTarget: '',
    }
  }

  const lower = normalized.toLowerCase()
  for (const [scheme, protocol] of [
    ['https://', 'https'],
    ['http://', 'http'],
    ['ssh://', 'ssh'],
    ['git://', 'git'],
  ] as const) {
    if (lower.startsWith(scheme)) {
      const rest = normalized.slice(scheme.length)
      const slashIdx = rest.search(/[/?#]/)
      const authority = slashIdx === -1 ? rest : rest.slice(0, slashIdx)
      const pathPart = slashIdx === -1 ? '' : rest.slice(slashIdx).split(/[?#]/)[0]
      const atIdx = authority.lastIndexOf('@')
      const hostPort = atIdx === -1 ? authority : authority.slice(atIdx + 1)
      const host = hostPort ? stripPort(hostPort) : null
      const repoPath = cleanRepoSegment(pathPart.replace(/^\/+/, ''))
      const repoName = extractRepoNameFromPath(repoPath)
      const canOpenWeb = Boolean(
        host && repoPath && (protocol === 'http' || protocol === 'https' || host.includes('.') || host.toLowerCase() === 'localhost'),
      )
      const webHost = protocol === 'http' || protocol === 'https' ? hostPort : host
      const webScheme = protocol === 'http' ? 'http' : 'https'
      const webUrl = canOpenWeb && webHost ? `${webScheme}://${webHost}/${repoPath}` : null
      const displayTarget = host ? (repoPath ? `${host}/${repoPath}` : host) : normalized

      return {
        normalized,
        protocol,
        host,
        repoName,
        webUrl,
        displayTarget,
      }
    }
  }

  if (lower.startsWith('file://')) {
    const filePath = normalized.slice('file://'.length)
    return {
      normalized,
      protocol: 'file',
      host: null,
      repoName: extractRepoNameFromPath(filePath),
      webUrl: null,
      displayTarget: filePath || normalized,
    }
  }

  const colonIdx = normalized.indexOf(':')
  if (colonIdx > 0 && !normalized.includes('://')) {
    const left = normalized.slice(0, colonIdx)
    const right = normalized.slice(colonIdx + 1)
    const isWindowsDrive =
      left.length === 1 && /^[a-zA-Z]$/.test(left) && (right.startsWith('\\') || right.startsWith('/'))
    if (!isWindowsDrive && !left.includes('/') && !left.includes('\\') && !/\s/.test(left)) {
      const atIdx = left.lastIndexOf('@')
      const host = (atIdx === -1 ? left : left.slice(atIdx + 1)).trim() || null
      const repoPath = cleanRepoSegment(right.replace(/^\/+/, ''))
      const repoName = extractRepoNameFromPath(repoPath)
      const canOpenWeb = Boolean(
        host && repoPath && (host.includes('.') || host.toLowerCase() === 'localhost'),
      )
      return {
        normalized,
        protocol: 'ssh',
        host,
        repoName,
        webUrl: canOpenWeb && host ? `https://${host}/${repoPath}` : null,
        displayTarget: host ? (repoPath ? `${host}/${repoPath}` : host) : normalized,
      }
    }
  }

  const isLocalLike =
    normalized.startsWith('/') ||
    normalized.startsWith('./') ||
    normalized.startsWith('../') ||
    normalized.startsWith('~/') ||
    /^[a-zA-Z]:[\\/]/.test(normalized)

  return {
    normalized,
    protocol: isLocalLike ? 'file' : 'other',
    host: null,
    repoName: extractRepoNameFromPath(normalized),
    webUrl: null,
    displayTarget: normalized,
  }
}

/** 判断剪贴板文本是否为可自动识别填入的 Git 远程仓库地址（仅匹配网络/SCP 风格地址） */
export function looksLikeGitRemoteUrl(raw: string): boolean {
  const cleaned = normalizeRemoteUrlInput(raw)
  if (!cleaned || cleaned.length > 512 || /[\r\n\s]/.test(cleaned)) {
    return false
  }
  const validation = validateRemoteUrlClient(cleaned)
  if (!validation.valid) return false

  const lower = cleaned.toLowerCase()
  if (/^(https?|ssh|git):\/\/[^/]+\/.+/.test(lower)) {
    return true
  }
  if (/^[^\s/:\\@]+@[^\s/:\\]+:[^\s]+$/.test(cleaned)) {
    return true
  }
  return false
}

/** 校验远端名称（与后端 Git ref-format 校验保持一致） */
export function validateRemoteNameClient(
  name: string,
  existingNames: readonly string[] = [],
  ignoreName?: string | null,
): RemoteNameValidation {
  const trimmed = name.trim()
  if (!trimmed) {
    return { valid: false, reason: 'empty' }
  }
  if (
    trimmed === '@' ||
    trimmed.startsWith('-') ||
    trimmed.startsWith('/') ||
    trimmed.endsWith('/') ||
    trimmed.endsWith('.') ||
    trimmed.endsWith('.lock') ||
    trimmed.includes('..') ||
    trimmed.includes('@{') ||
    trimmed.includes('//')
  ) {
    return { valid: false, reason: 'syntax' }
  }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f\s~^:?*[\\]/.test(trimmed)) {
    return { valid: false, reason: 'chars' }
  }
  if (existingNames.some((n) => n === trimmed && n !== ignoreName)) {
    return { valid: false, reason: 'duplicate' }
  }
  return { valid: true }
}

/** 校验远程 URL（拦截参数注入与 `ext::` / `fd::` 等危险传输协议） */
export function validateRemoteUrlClient(rawUrl: string): RemoteUrlValidation {
  const trimmed = normalizeRemoteUrlInput(rawUrl)
  if (!trimmed) {
    return { valid: false, reason: 'empty' }
  }
  // eslint-disable-next-line no-control-regex
  if (trimmed.startsWith('-') || /[\x00-\x1f\x7f\r\n]/.test(trimmed)) {
    return { valid: false, reason: 'unsafe' }
  }
  const lower = trimmed.toLowerCase()
  if (
    lower.startsWith('ext::') ||
    lower.startsWith('fd::') ||
    lower.includes('::ext::') ||
    lower.includes('::fd::')
  ) {
    return { valid: false, reason: 'unsafe' }
  }
  for (const scheme of ['https://', 'http://', 'ssh://', 'git://']) {
    if (lower.startsWith(scheme)) {
      const rest = trimmed.slice(scheme.length)
      if (!rest || /\s/.test(trimmed)) {
        return { valid: false, reason: 'invalid' }
      }
      const authority = rest.split('/')[0] ?? ''
      const atIdx = authority.lastIndexOf('@')
      const host = atIdx === -1 ? authority : authority.slice(atIdx + 1)
      return host.length > 0 ? { valid: true } : { valid: false, reason: 'invalid' }
    }
  }
  if (lower.startsWith('file://')) {
    return trimmed.slice('file://'.length).trim().length > 0
      ? { valid: true }
      : { valid: false, reason: 'invalid' }
  }
  const colonIdx = trimmed.indexOf(':')
  if (colonIdx > 0 && !trimmed.includes('://')) {
    const left = trimmed.slice(0, colonIdx)
    const right = trimmed.slice(colonIdx + 1)
    const isWindowsDrive =
      left.length === 1 && /^[a-zA-Z]$/.test(left) && (right.startsWith('\\') || right.startsWith('/'))
    if (!isWindowsDrive) {
      if (/\s/.test(trimmed) || !right.trim() || left.includes('/') || left.includes('\\')) {
        return { valid: false, reason: 'invalid' }
      }
      return { valid: true }
    }
  }
  return { valid: true }
}

export type RemoteUrlValidationErrorKey =
  | 'remote.validation.urlEmpty'
  | 'remote.validation.urlUnsafe'
  | 'remote.validation.urlInvalid'

/** 将远程 URL 校验结果映射为对应的国际化错误文案 key */
export function getRemoteUrlValidationErrorKey(
  validation: RemoteUrlValidation,
  rawInput?: string,
): RemoteUrlValidationErrorKey | null {
  if ((rawInput !== undefined && !rawInput.trim()) || validation.valid) {
    return null
  }
  if (validation.reason === 'unsafe') return 'remote.validation.urlUnsafe'
  if (validation.reason === 'invalid') return 'remote.validation.urlInvalid'
  return 'remote.validation.urlEmpty'
}

/** 校验克隆目标文件夹名 */
export function validateFolderNameClient(name: string): FolderNameValidation {
  const trimmed = name.trim()
  if (!trimmed) {
    return { valid: false, reason: 'empty' }
  }
  // eslint-disable-next-line no-control-regex
  if (trimmed === '.' || trimmed === '..' || trimmed.startsWith('-') || /[/\\:\x00-\x1f\x7f]/.test(trimmed)) {
    return { valid: false, reason: 'invalid' }
  }
  return { valid: true }
}

/** 按当前已有远端推算默认新远端名（无远端 → origin；有 origin 无 upstream → upstream） */
export function suggestDefaultRemoteName(
  existingRemotes: readonly Pick<RemoteInfo, 'name'>[],
): string {
  const names = new Set(existingRemotes.map((r) => r.name))
  if (names.size === 0 || !names.has('origin')) return 'origin'
  if (!names.has('upstream')) return 'upstream'
  return ''
}

/** 生成用于侧栏/卡片的精简远端地址显示 */
export function formatCompactRemoteTarget(
  remote: Pick<RemoteInfo, 'fetchUrl' | 'host'>,
): string {
  const parsed = parseRemoteUrl(remote.fetchUrl)
  if (parsed.displayTarget) return parsed.displayTarget
  return remote.host ?? remote.fetchUrl
}

/** 提取 HTTPS 鉴权弹窗所需的主机标识 */
export function extractRemoteHostForAuth(url: string): string {
  const parsed = parseRemoteUrl(url)
  return parsed.host ?? (url.trim() || 'remote')
}
