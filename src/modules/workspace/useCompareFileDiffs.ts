import { useCallback, useRef } from 'react'
import { repoCompareDiffFile, type CompareMode } from '@/lib/tauri'
import { buildCompareSessionKey } from './compare-helpers'
import { useReviewFileDiffs } from './useReviewFileDiffs'

const fileKey = (path: string) => path

export function useCompareFileDiffs(
  repoPath: string,
  baseRef: string,
  headRef: string,
  mode: CompareMode,
  ignoreWhitespace = false,
  origPathByPath?: ReadonlyMap<string, string | null>,
  revisionKey = '',
) {
  const compareKey =
    repoPath && baseRef && headRef
      ? `${buildCompareSessionKey(repoPath, baseRef, headRef, mode, ignoreWhitespace)}\0${revisionKey}`
      : ''
  const origMapRef = useRef(origPathByPath)
  origMapRef.current = origPathByPath
  const loadDiff = useCallback(
    (path: string) => repoCompareDiffFile(
      repoPath, baseRef, headRef, path, mode, origMapRef.current?.get(path) ?? null, ignoreWhitespace,
    ),
    [repoPath, baseRef, headRef, mode, ignoreWhitespace],
  )
  return useReviewFileDiffs(compareKey, fileKey, loadDiff)
}
