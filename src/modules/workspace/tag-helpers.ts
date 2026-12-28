import type { TagInfo } from '@/lib/tauri'
import type { BranchValidationResult } from './branch-helpers'
import { validateGitRefName } from './ref-validation'

/** 校验标签名是否符合 Git check-ref-format 安全规则（与 Rust 后端 `validate_tag_name` 对齐）。 */
export function validateTagNameClient(name: string): BranchValidationResult {
  return validateGitRefName(name, { strictSegments: true })
}

/** 按名称、短哈希或附注说明不区分大小写筛选标签列表。 */
export function filterTags(tags: readonly TagInfo[], query: string): TagInfo[] {
  const trimmed = query.trim().toLowerCase()
  if (!trimmed) return [...tags]
  return tags.filter(
    (tag) =>
      tag.name.toLowerCase().includes(trimmed) ||
      tag.shortHash.toLowerCase().includes(trimmed) ||
      tag.message.toLowerCase().includes(trimmed),
  )
}

/** 构建标签悬停提示文案（附注标签额外附带标签说明）。 */
export function formatTagTooltip(tag: Pick<TagInfo, 'name' | 'shortHash' | 'message'>): string {
  const header = tag.shortHash ? `${tag.name} (${tag.shortHash})` : tag.name
  const msg = tag.message.trim()
  return msg ? `${header}\n${msg}` : header
}

/** 生成完整标签引用路径，避免与同名分支发生解析歧义。 */
export function buildTagStartPointRef(tagName: string): string {
  return `refs/tags/${tagName.trim()}`
}
