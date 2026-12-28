export type RefValidationReason = 'empty' | 'syntax' | 'chars' | null

export interface RefValidationResult {
  valid: boolean
  reason: RefValidationReason
}

export interface ValidateGitRefNameOptions {
  /** 是否严格校验每一级路径段（禁止前导 `.`、`/.`、空段与段级 `.lock` 后缀；标签校验启用）。 */
  strictSegments?: boolean
}

/** 校验 Git 引用名（分支 / 标签）基础语法与禁用字符，按配置严格保持错误判定顺序。 */
export function validateGitRefName(
  name: string,
  options?: ValidateGitRefNameOptions,
): RefValidationResult {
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
    trimmed.includes('//') ||
    (options?.strictSegments && (trimmed.startsWith('.') || trimmed.includes('/.')))
  ) {
    return { valid: false, reason: 'syntax' }
  }

  if (options?.strictSegments) {
    const segments = trimmed.split('/')
    if (segments.some((seg) => !seg || seg.startsWith('.') || seg.endsWith('.lock'))) {
      return { valid: false, reason: 'syntax' }
    }
  }

  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i)
    const ch = trimmed[i]
    if (
      code <= 0x1f ||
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
      return { valid: false, reason: 'chars' }
    }
  }

  return { valid: true, reason: null }
}
