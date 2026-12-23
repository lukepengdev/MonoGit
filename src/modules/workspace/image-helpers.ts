import type { CommitFileChange, FileBlobSource, StashFileChange, StatusFile } from '@/lib/tauri'

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  apng: 'image/apng',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
}

/** 适应模式下矢量图与小尺寸图标的最大放大倍数 */
export const MAX_IMAGE_UPSCALE = 8

export interface ImageSource {
  kind: FileBlobSource
  path: string
  hash?: string
  /** 内容标识：相同标识视为相同内容可复用缓存；空字符串表示不可缓存 */
  contentKey: string
}

export interface ImageSourcePair {
  before: ImageSource | null
  after: ImageSource | null
}

export type ImageChangeBucket = 'added' | 'modified' | 'deleted'

export interface ImageSize {
  width: number
  height: number
}

export function imageExtension(path: string): string | null {
  const name = path.slice(path.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return null
  const ext = name.slice(dot + 1).toLowerCase()
  return ext in IMAGE_MIME ? ext : null
}

export function isImagePath(path: string): boolean {
  return imageExtension(path) !== null
}

export function isVectorImage(path: string): boolean {
  return imageExtension(path) === 'svg'
}

export function imageMimeType(path: string): string {
  return IMAGE_MIME[imageExtension(path) ?? ''] ?? 'application/octet-stream'
}

export function imageFormatLabel(path: string): string {
  return (imageExtension(path) ?? '').toUpperCase()
}

/** 工作区变更的图片前后版本：已暂存对比 HEAD → 暂存区，未暂存对比暂存区 → 工作区；冲突文件不预览 */
export function resolveWorkingImageSources(file: StatusFile): ImageSourcePair | null {
  if (!isImagePath(file.path) || file.status === 'U') return null

  if (file.staged) {
    return {
      before:
        file.status === 'A'
          ? null
          : { kind: 'head', path: file.origPath ?? file.path, contentKey: file.headOid ?? '' },
      after:
        file.status === 'D'
          ? null
          : { kind: 'index', path: file.path, contentKey: file.indexOid ?? '' },
    }
  }

  if (file.status === '?') {
    return {
      before: null,
      after: { kind: 'worktree', path: file.path, contentKey: file.worktreeStamp ?? '' },
    }
  }

  return {
    before: { kind: 'index', path: file.path, contentKey: file.indexOid ?? '' },
    after:
      file.status === 'D'
        ? null
        : { kind: 'worktree', path: file.path, contentKey: file.worktreeStamp ?? '' },
  }
}

/** 历史提交的图片前后版本：第一父提交 → 当前提交（提交内容不可变，以哈希作缓存标识） */
export function resolveCommitImageSources(
  file: CommitFileChange,
  hash: string,
): ImageSourcePair | null {
  if (!isImagePath(file.path)) return null
  return {
    before:
      file.status === 'A'
        ? null
        : { kind: 'parent', path: file.origPath ?? file.path, hash, contentKey: hash },
    after: file.status === 'D' ? null : { kind: 'commit', path: file.path, hash, contentKey: hash },
  }
}

/** 储藏条目的图片前后版本：父提交 → 储藏提交（或 ^3 未跟踪文件），优先以对象哈希作缓存标识 */
export function resolveStashImageSources(
  file: StashFileChange,
  reference: string,
  hash: string,
): ImageSourcePair | null {
  if (!isImagePath(file.path)) return null
  const contentKey = hash || reference
  if (file.isUntracked) {
    return {
      before: null,
      after: {
        kind: 'stash-untracked',
        path: file.path,
        hash: reference,
        contentKey,
      },
    }
  }
  return {
    before:
      file.status === 'A'
        ? null
        : {
            kind: 'stash-parent',
            path: file.origPath ?? file.path,
            hash: reference,
            contentKey,
          },
    after:
      file.status === 'D'
        ? null
        : {
            kind: 'stash',
            path: file.path,
            hash: reference,
            contentKey,
          },
  }
}

/** 区间对比（Compare Refs）的图片前后版本：baseRef（或 merge-base） → headRef */
export function resolveCompareImageSources(
  file: CommitFileChange,
  baseObjectRef: string,
  headObjectRef: string,
): ImageSourcePair | null {
  if (!isImagePath(file.path)) return null
  return {
    before:
      file.status === 'A'
        ? null
        : {
            kind: 'ref',
            path: file.origPath ?? file.path,
            hash: baseObjectRef,
            contentKey: `ref:${baseObjectRef}`,
          },
    after:
      file.status === 'D'
        ? null
        : {
            kind: 'ref',
            path: file.path,
            hash: headObjectRef,
            contentKey: `ref:${headObjectRef}`,
          },
  }
}

export function imageChangeBucket(status: string): ImageChangeBucket {
  if (status === 'A' || status === '?') return 'added'
  if (status === 'D') return 'deleted'
  return 'modified'
}

/** 等比放入画布的统一缩放比例（多图共用同一比例以如实反映尺寸差异），无有效尺寸时返回 1 */
export function computeFitScale(
  sizes: readonly (ImageSize | null)[],
  boxWidth: number,
  boxHeight: number,
  maxUpscale = MAX_IMAGE_UPSCALE,
): number {
  let scale = maxUpscale
  let found = false
  for (const size of sizes) {
    if (!size || size.width <= 0 || size.height <= 0) continue
    found = true
    scale = Math.min(scale, boxWidth / size.width, boxHeight / size.height)
  }
  if (!found) return 1
  return Math.max(scale, 0.01)
}

export function formatImageBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function formatSizeDelta(before: number, after: number): string {
  if (before <= 0) return ''
  const pct = Math.round(((after - before) / before) * 1000) / 10
  if (pct === 0) return '±0%'
  return `${pct > 0 ? '+' : '−'}${Math.abs(pct)}%`
}

export function formatDimensions(size: ImageSize): string {
  return `${size.width}×${size.height}`
}

export function formatDimensionChange(before: ImageSize | null, after: ImageSize | null): string {
  if (before && after) {
    const a = formatDimensions(before)
    const b = formatDimensions(after)
    return a === b ? b : `${a} → ${b}`
  }
  const only = after ?? before
  return only ? formatDimensions(only) : ''
}

export function stepIndex(index: number, delta: number, total: number): number {
  if (total <= 0) return -1
  return (((index + delta) % total) + total) % total
}
