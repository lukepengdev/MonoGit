import { useMemo } from 'react'
import { repoStashDiffFile, type StashFileChange } from '@/lib/tauri'
import { useReviewFileDiffs } from './useReviewFileDiffs'

export function stashFileDiffKey(file: Pick<StashFileChange, 'path' | 'isUntracked'>): string {
  return `${file.isUntracked ? 'u' : 't'}:${file.path}`
}

export function useStashFileDiffs(
  repoPath: string,
  stashKey: string | null,
  reference: string | null,
  ignoreWhitespace = false,
) {
  // 增删储藏会改变同一对象的 stash@{n}，旧编号的在途请求可能已指向另一对象。
  const sessionKey = stashKey && reference
    ? `${repoPath}\0${stashKey}\0${reference}\0${ignoreWhitespace ? '1' : '0'}`
    : ''
  const loadDiff = useMemo(() => {
    if (!reference) return null
    return (file: StashFileChange) =>
      repoStashDiffFile(
        repoPath, reference, file.path, file.isUntracked, file.origPath, ignoreWhitespace,
      )
  }, [repoPath, reference, ignoreWhitespace])
  return useReviewFileDiffs(sessionKey, stashFileDiffKey, loadDiff)
}
