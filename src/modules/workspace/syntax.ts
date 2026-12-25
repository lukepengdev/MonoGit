import hljs from 'highlight.js/lib/core'
import bash from 'highlight.js/lib/languages/bash'
import c from 'highlight.js/lib/languages/c'
import cpp from 'highlight.js/lib/languages/cpp'
import css from 'highlight.js/lib/languages/css'
import go from 'highlight.js/lib/languages/go'
import ini from 'highlight.js/lib/languages/ini'
import java from 'highlight.js/lib/languages/java'
import javascript from 'highlight.js/lib/languages/javascript'
import json from 'highlight.js/lib/languages/json'
import kotlin from 'highlight.js/lib/languages/kotlin'
import markdown from 'highlight.js/lib/languages/markdown'
import python from 'highlight.js/lib/languages/python'
import rust from 'highlight.js/lib/languages/rust'
import sql from 'highlight.js/lib/languages/sql'
import swift from 'highlight.js/lib/languages/swift'
import typescript from 'highlight.js/lib/languages/typescript'
import xml from 'highlight.js/lib/languages/xml'
import yaml from 'highlight.js/lib/languages/yaml'

hljs.registerLanguage('typescript', typescript)
hljs.registerLanguage('javascript', javascript)
hljs.registerLanguage('rust', rust)
hljs.registerLanguage('python', python)
hljs.registerLanguage('json', json)
hljs.registerLanguage('css', css)
hljs.registerLanguage('xml', xml)
hljs.registerLanguage('bash', bash)
hljs.registerLanguage('markdown', markdown)
hljs.registerLanguage('yaml', yaml)
hljs.registerLanguage('ini', ini)
hljs.registerLanguage('sql', sql)
hljs.registerLanguage('swift', swift)
hljs.registerLanguage('kotlin', kotlin)
hljs.registerLanguage('java', java)
hljs.registerLanguage('go', go)
hljs.registerLanguage('c', c)
hljs.registerLanguage('cpp', cpp)

const EXT_LANG_MAP: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  rs: 'rust',
  py: 'python',
  json: 'json',
  jsonc: 'json',
  css: 'css',
  scss: 'css',
  html: 'xml',
  htm: 'xml',
  xml: 'xml',
  svg: 'xml',
  plist: 'xml',
  storyboard: 'xml',
  xib: 'xml',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  md: 'markdown',
  mdx: 'markdown',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'ini',
  ini: 'ini',
  conf: 'ini',
  sql: 'sql',
  swift: 'swift',
  kt: 'kotlin',
  kts: 'kotlin',
  java: 'java',
  go: 'go',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  m: 'cpp',
  mm: 'cpp',
}

const MAX_HIGHLIGHT_LINE_LEN = 600
export const MAX_HIGHLIGHT_CACHE_ENTRIES = 2000

const highlightCache = new Map<string, string | null>()

export function detectLanguage(filePath: string): string | null {
  const base = filePath.split('/').pop()?.toLowerCase() ?? ''
  if (!base) return null
  if (base === 'dockerfile') return 'bash'
  const dotIdx = base.lastIndexOf('.')
  if (dotIdx === -1) return null
  const ext = base.slice(dotIdx + 1)
  return EXT_LANG_MAP[ext] ?? null
}

/**
 * 为单行代码生成安全转义的高亮 HTML；超长行或未知语言返回 null 并回退至纯文本渲染。
 */
export function highlightCodeLine(code: string, language: string | null): string | null {
  if (!language || code.length > MAX_HIGHLIGHT_LINE_LEN || code.trim().length === 0) {
    return null
  }
  const cacheKey = `${language}\0${code}`
  const cached = highlightCache.get(cacheKey)
  if (cached !== undefined) {
    highlightCache.delete(cacheKey)
    highlightCache.set(cacheKey, cached)
    return cached
  }

  let result: string | null = null
  try {
    result = hljs.highlight(code, { language, ignoreIllegals: true }).value
  } catch {
    result = null
  }

  if (highlightCache.size >= MAX_HIGHLIGHT_CACHE_ENTRIES) {
    const oldestKey = highlightCache.keys().next().value
    if (oldestKey !== undefined) {
      highlightCache.delete(oldestKey)
    }
  }
  highlightCache.set(cacheKey, result)
  return result
}

/** 清空语法高亮缓存（窗口退居后台或测试重置时调用）。 */
export function clearHighlightCache(): void {
  highlightCache.clear()
}

export function getHighlightCacheSizeForTest(): number {
  return highlightCache.size
}
