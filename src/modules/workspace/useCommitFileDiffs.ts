import { useMemo } from 'react'
import { repoCommitDiffFile } from '@/lib/tauri'
import { useReviewFileDiffs } from './useReviewFileDiffs'

const fileKey = (path: string) => path

export function useCommitFileDiffs(
  repoPath: string,
  commitHash: string | null,
  ignoreWhitespace = false,
) {
  const commitKey = commitHash
    ? `${repoPath}\0${commitHash}\0${ignoreWhitespace ? '1' : '0'}`
    : ''
  const loadDiff = useMemo(() => {
    if (!commitHash) return null
    return (path: string) => repoCommitDiffFile(repoPath, commitHash, path, ignoreWhitespace)
  }, [repoPath, commitHash, ignoreWhitespace])
  return useReviewFileDiffs(commitKey, fileKey, loadDiff)
}
