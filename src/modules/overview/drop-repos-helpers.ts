import type { ClassifiedDropResult } from '@/lib/tauri'

export type DropRouteDecision =
  | { kind: 'empty'; ignoredCount: number }
  | { kind: 'single-existing'; repoId: string; name: string }
  | { kind: 'single-new'; path: string; name: string }
  | { kind: 'single-non-git'; path: string; name: string }
  | { kind: 'summary'; classified: ClassifiedDropResult }

/**
 * 决定拖放/CLI 传入路径分流动作：
 * - 单一已收录仓库：直接激活对应仓库标签；
 * - 单一未收录 Git 仓库：直接添加并打开；
 * - 单一非 Git 目录：直通 InitRepoDialog 引导就地初始化；
 * - 混合或多目录：弹出多仓库批量分类确认弹窗。
 */
export function resolveDropRouteDecision(
  classified: ClassifiedDropResult,
): DropRouteDecision {
  const { newRepos, existingRepos, nonGitDirs, ignoredFiles } = classified
  const validDirCount = newRepos.length + existingRepos.length + nonGitDirs.length

  if (validDirCount === 0) {
    return { kind: 'empty', ignoredCount: ignoredFiles.length }
  }

  if (validDirCount === 1 && ignoredFiles.length === 0) {
    if (existingRepos.length === 1) {
      return {
        kind: 'single-existing',
        repoId: existingRepos[0].repoId,
        name: existingRepos[0].name,
      }
    }
    if (newRepos.length === 1) {
      return {
        kind: 'single-new',
        path: newRepos[0].path,
        name: newRepos[0].name,
      }
    }
    if (nonGitDirs.length === 1) {
      return {
        kind: 'single-non-git',
        path: nonGitDirs[0].path,
        name: nonGitDirs[0].name,
      }
    }
  }

  return { kind: 'summary', classified }
}

/** 根据 Webview 物理像素坐标命中当前悬停的总览台分组容器 `[data-overview-group-id]`。 */
export function resolveHoveredOverviewGroupId(
  physicalX: number,
  physicalY: number,
): string | null {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return null
  }
  const dpr = window.devicePixelRatio || 1
  const cssX = physicalX / dpr
  const cssY = physicalY / dpr
  const el = document.elementFromPoint(cssX, cssY)
  const groupEl = el?.closest<HTMLElement>('[data-overview-group-id]')
  return groupEl?.dataset.overviewGroupId ?? null
}
