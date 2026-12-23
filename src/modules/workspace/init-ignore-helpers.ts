import type {
  GitignoreRuleKind,
  GitignoreRulePreview,
  GitignoreTarget,
  GitignoreTemplateId,
  InitPathCheck,
} from '@/lib/tauri'

export const GITIGNORE_TEMPLATE_IDS: readonly GitignoreTemplateId[] = [
  'none',
  'node',
  'rust',
  'python',
  'swift',
  'macos',
]

export const DEFAULT_INIT_BRANCHES = ['main', 'master'] as const

const MAX_IGNORE_PATTERN_CHARS = 512

export interface BranchValidationResult {
  valid: boolean
  reason?: 'empty' | 'invalid'
}

/** 校验初始化默认分支名（与后端 `validate_branch_name` 规则对齐） */
export function validateInitBranchName(raw: string): BranchValidationResult {
  const trimmed = raw.trim()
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
    return { valid: false, reason: 'invalid' }
  }

  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i)
    const ch = trimmed[i]
    if (
      code < 0x20 ||
      code === 0x7f ||
      /\s/.test(ch) ||
      ch === '~' ||
      ch === '^' ||
      ch === ':' ||
      ch === '?' ||
      ch === '*' ||
      ch === '[' ||
      ch === '\\'
    ) {
      return { valid: false, reason: 'invalid' }
    }
  }

  return { valid: true }
}

/** 判断初始化仓库弹窗是否满足提交条件 */
export function canSubmitInitRepo(params: {
  path: string
  pathCheck: InitPathCheck | null
  checkingPath: boolean
  branchName: string
  submitting: boolean
}): boolean {
  if (params.submitting || params.checkingPath) return false
  if (!params.path.trim()) return false
  if (!validateInitBranchName(params.branchName).valid) return false
  if (!params.pathCheck) return false
  return params.pathCheck.status === 'empty' || params.pathCheck.status === 'existing-files'
}

/** 生成初始化弹窗底部即将创建项的单行预览摘要 */
export function buildInitPreviewSummary(params: {
  branchName: string
  template: GitignoreTemplateId
  templateLabel: string
  createReadme: boolean
  hasExistingGitignore: boolean
  hasExistingReadme: boolean
  appendTag: string
}): string {
  const branch = params.branchName.trim() || 'main'
  const parts: string[] = [`.git/ (HEAD → ${branch})`]
  if (params.template !== 'none') {
    const suffix = params.hasExistingGitignore
      ? `${params.templateLabel}, ${params.appendTag}`
      : params.templateLabel
    parts.push(`.gitignore (${suffix})`)
  }
  if (params.createReadme && !params.hasExistingReadme) {
    parts.push('README.md')
  }
  return parts.join(' · ')
}

export interface PatternValidationResult {
  valid: boolean
  reason?: 'empty' | 'comment' | 'newline' | 'too-long'
}

/** 校验单条自定义 `.gitignore` 规则，阻止换行注入与注释空行 */
export function validateCustomIgnorePattern(raw: string): PatternValidationResult {
  if (/[\r\n\0]/.test(raw)) {
    return { valid: false, reason: 'newline' }
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    return { valid: false, reason: 'empty' }
  }
  if (trimmed.length > MAX_IGNORE_PATTERN_CHARS) {
    return { valid: false, reason: 'too-long' }
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) {
      return { valid: false, reason: 'newline' }
    }
  }
  if (trimmed.startsWith('#')) {
    return { valid: false, reason: 'comment' }
  }
  return { valid: true }
}

function escapeLiteralGitignorePath(relPath: string): string {
  let out = ''
  for (let i = 0; i < relPath.length; i += 1) {
    const ch = relPath[i]
    if ((i === 0 && (ch === '#' || ch === '!')) || /[*?[\]\\]/.test(ch)) {
      out += '\\'
    }
    out += ch
  }
  return out
}

/** 生成本地兜底的 4 档规则建议（用于后端预检尚未返回时的即时占位） */
export function buildFallbackGitignoreOptions(
  filePath: string,
  customPattern: string,
): GitignoreRulePreview[] {
  const normalized = filePath.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '')
  const slashIdx = normalized.lastIndexOf('/')
  const parent = slashIdx > 0 ? normalized.slice(0, slashIdx) : ''
  const fileName = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized
  const dotIdx = fileName.lastIndexOf('.')
  const ext = dotIdx > 0 && dotIdx + 1 < fileName.length ? fileName.slice(dotIdx + 1) : null

  const escapedFull = escapeLiteralGitignorePath(normalized)
  const filePattern = normalized.includes('/') ? escapedFull : `/${escapedFull}`

  const options: GitignoreRulePreview[] = [
    {
      kind: 'file',
      pattern: filePattern,
      matchCount: normalized ? 1 : 0,
      matchedFiles: normalized ? [normalized] : [],
    },
  ]

  if (ext) {
    const safeExt = ext.startsWith('#') || ext.startsWith('!') ? `\\${ext}` : ext
    options.push({
      kind: 'ext',
      pattern: `*.${safeExt}`,
      matchCount: 1,
      matchedFiles: normalized ? [normalized] : [],
    })
  }

  if (parent) {
    options.push({
      kind: 'dir',
      pattern: `${escapeLiteralGitignorePath(parent)}/`,
      matchCount: 1,
      matchedFiles: normalized ? [normalized] : [],
    })
  }

  options.push({
    kind: 'custom',
    pattern: customPattern.trim(),
    matchCount: 0,
    matchedFiles: [],
  })

  return options
}

/** 解析当前选中的实际待写入忽略规则 */
export function resolveEffectiveIgnorePattern(
  ruleKind: GitignoreRuleKind,
  options: readonly GitignoreRulePreview[],
  customPattern: string,
): string {
  if (ruleKind === 'custom') {
    return customPattern.trim()
  }
  return options.find((item) => item.kind === ruleKind)?.pattern ?? ''
}

/** 返回忽略目标对应的展示路径 */
export function formatGitignoreTargetPath(target: GitignoreTarget): string {
  return target === 'exclude' ? '.git/info/exclude' : '.gitignore'
}

/** 判断快捷忽略弹窗是否允许提交 */
export function canSubmitGitignore(params: {
  ruleKind: GitignoreRuleKind
  options: readonly GitignoreRulePreview[]
  customPattern: string
  submitting: boolean
}): boolean {
  if (params.submitting) return false
  const effective = resolveEffectiveIgnorePattern(
    params.ruleKind,
    params.options,
    params.customPattern,
  )
  return validateCustomIgnorePattern(effective).valid
}
