import { useId } from 'react'
import {
  AppWindow,
  BookOpen,
  Command,
  FolderGit2,
  Globe,
  Layers,
  Package,
  Server,
  Terminal,
} from 'lucide-react'
import type { RepoPlatformKind } from '@/lib/tauri'
import { cn } from '@/lib/utils'

export interface PlatformIconProps {
  kind: RepoPlatformKind
  size?: number
  className?: string
}

/**
 * Mono 2.0 极简单色仓库平台图标（严格使用 currentColor，禁止彩色或阴影）：
 * 通用工程隐喻复用 lucide-react，特定平台使用校准后的 24×24 本地内联矢量轮廓。
 */
export function PlatformIcon({ kind, size = 14, className }: PlatformIconProps) {
  const sharedClass = cn('shrink-0', className)

  switch (kind) {
    case 'ios':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          aria-hidden="true"
          className={sharedClass}
        >
          <path
            fill="currentColor"
            d="M12.2 6.2C12.1 4.4 13.4 2.7 15.3 2.4C15.5 4.2 14.1 6.0 12.2 6.2ZM12.0 7.6C10.5 7.6 9.55 6.65 8.1 6.65C5.75 6.65 4.1 8.55 4.1 11.7C4.1 14.9 5.95 21.1 8.45 21.1C9.65 21.1 10.4 20.15 12.0 20.15C13.6 20.15 14.2 21.1 15.5 21.1C17.25 21.1 18.7 18.6 19.55 16.1A3.75 3.75 0 0 1 19.0 9.1C18.1 7.5 16.7 6.65 15.2 6.65C13.8 6.65 13.0 7.6 12.0 7.6Z"
          />
        </svg>
      )
    case 'macos':
      return <Command aria-hidden="true" size={size} className={sharedClass} strokeWidth={1.75} />
    case 'android':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          aria-hidden="true"
          className={sharedClass}
        >
          <path
            fill="currentColor"
            fillRule="evenodd"
            d="M3.8 18.2A8.2 8.2 0 0 1 20.2 18.2ZM9.95 14.3a1.15 1.15 0 1 0-2.3 0a1.15 1.15 0 1 0 2.3 0ZM16.35 14.3a1.15 1.15 0 1 0-2.3 0a1.15 1.15 0 1 0 2.3 0Z"
          />
          <path
            fill="none"
            stroke="currentColor"
            strokeWidth={1.85}
            strokeLinecap="round"
            d="M7.4 6.2L9.2 9.4M16.6 6.2L14.8 9.4"
          />
        </svg>
      )
    case 'harmony':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          aria-hidden="true"
          className={sharedClass}
        >
          <circle
            cx="12"
            cy="10.2"
            r="5.6"
            fill="none"
            stroke="currentColor"
            strokeWidth={2.1}
          />
          <line
            x1="7.4"
            y1="19.3"
            x2="16.6"
            y2="19.3"
            stroke="currentColor"
            strokeWidth={2.1}
            strokeLinecap="round"
          />
        </svg>
      )
    case 'desktop':
      return <AppWindow aria-hidden="true" size={size} className={sharedClass} strokeWidth={1.65} />
    case 'web':
      return <Globe aria-hidden="true" size={size} className={sharedClass} strokeWidth={1.65} />
    case 'cross-platform':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          aria-hidden="true"
          className={sharedClass}
        >
          <path
            fill="none"
            stroke="currentColor"
            strokeWidth={1.75}
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M10.5 15.5H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2h11a2 2 0 0 1 2 2v1"
          />
          <rect
            x="13"
            y="9.5"
            width="8"
            height="11"
            rx="1.8"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.75}
          />
          <line
            x1="16"
            y1="17.8"
            x2="18"
            y2="17.8"
            stroke="currentColor"
            strokeWidth={1.75}
            strokeLinecap="round"
          />
        </svg>
      )
    case 'miniprogram':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          aria-hidden="true"
          className={sharedClass}
        >
          <circle
            cx="12"
            cy="12"
            r="9"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.75}
          />
          <path
            fill="none"
            stroke="currentColor"
            strokeWidth={1.75}
            strokeLinecap="round"
            d="M9.5 14.5a2.3 2.3 0 1 1 2.3-2.3v-.4a2.3 2.3 0 1 1 2.3 2.3"
          />
        </svg>
      )
    case 'backend':
      return <Server aria-hidden="true" size={size} className={sharedClass} strokeWidth={1.65} />
    case 'sdk':
      return <Package aria-hidden="true" size={size} className={sharedClass} strokeWidth={1.65} />
    case 'cli':
      return <Terminal aria-hidden="true" size={size} className={sharedClass} strokeWidth={1.75} />
    case 'docs':
      return <BookOpen aria-hidden="true" size={size} className={sharedClass} strokeWidth={1.65} />
    case 'monorepo':
      return <Layers aria-hidden="true" size={size} className={sharedClass} strokeWidth={1.65} />
    case 'generic':
    default:
      return <FolderGit2 aria-hidden="true" size={size} className={sharedClass} strokeWidth={1.65} />
  }
}

export interface MonoGitAppIconProps {
  size?: number
  className?: string
}

/**
 * MonoGit 单色应用标志微缩版（对应 src-tauri/icons/icon.png 的圆角方框 + 分叉枝干）：
 * 通过 SVG <mask> 真镂空保证浅/深双主题自适应，专用于顶部「总览」常驻标签。
 */
export function MonoGitAppIcon({ size = 14, className }: MonoGitAppIconProps) {
  const maskId = useId()

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={cn('shrink-0', className)}
    >
      <defs>
        <mask id={maskId}>
          <rect x="2" y="2" width="20" height="20" rx="5.5" fill="white" />
          <path
            d="M9 8.5V15.5M9 14.5C9 12 15 12.2 15 9.8"
            stroke="black"
            strokeWidth={2.1}
            strokeLinecap="round"
            fill="none"
          />
          <circle cx="9" cy="7.5" r="2.6" fill="black" />
          <circle cx="9" cy="16.5" r="2.6" fill="black" />
          <circle cx="15" cy="9.5" r="2.6" fill="black" />
          <circle cx="9" cy="7.5" r="1.05" fill="white" />
          <circle cx="9" cy="16.5" r="1.05" fill="white" />
          <circle cx="15" cy="9.5" r="1.05" fill="white" />
        </mask>
      </defs>
      <rect
        x="2"
        y="2"
        width="20"
        height="20"
        rx="5.5"
        fill="currentColor"
        mask={`url(#${maskId})`}
      />
    </svg>
  )
}
