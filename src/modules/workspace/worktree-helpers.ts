import type { WorktreeInfo } from '@/lib/tauri'

/** 将分支名或工作树名称清洗为适合目录名的短标识。 */
export function sanitizeWorktreeSlug(input: string): string {
  const cleaned = input
    .trim()
    .replace(/[/\\:\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned || 'wt'
}

/** 基于主仓库目录推荐同级 `*-worktrees/<slug>` 默认路径。 */
export function suggestWorktreePath(mainRepoPath: string, nameOrBranch: string): string {
  const normalized = mainRepoPath.replace(/[/\\]+$/, '')
  const sep = normalized.includes('\\') && !normalized.includes('/') ? '\\' : '/'
  const parts = normalized.split(/[/\\]/).filter(Boolean)
  const repoName = parts[parts.length - 1] ?? 'repo'
  const parentParts = parts.slice(0, -1)
  const hasLeadingSlash = normalized.startsWith('/')
  const parentPath =
    (hasLeadingSlash ? '/' : '') + parentParts.join(sep)
  const slug = sanitizeWorktreeSlug(nameOrBranch)
  const baseDir = parentPath
    ? `${parentPath}${sep}${repoName}-worktrees`
    : `${repoName}-worktrees`
  return `${baseDir}${sep}${slug}`
}

/** 生成顶栏 Worktree 胶囊展示的紧凑标题。 */
export function formatWorktreeShortLabel(wt: Pick<WorktreeInfo, 'agent' | 'name' | 'branch' | 'shortHead' | 'isMain' | 'isDetached'>): string {
  if (wt.isMain) {
    return wt.name
  }
  if (wt.agent === 'codex') {
    return `Codex · ${wt.name}`
  }
  if (wt.branch) {
    return wt.name
  }
  return `${wt.name} · ${wt.shortHead}`
}
