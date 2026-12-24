import type { CommitErrorPayload } from '@/lib/tauri'

export function formatCombinedCommitLogs(detail: CommitErrorPayload): string {
  const stderr = detail.stderr.trim()
  const stdout = detail.stdout.trim()
  if (stderr && stdout) {
    if (stderr === stdout) return stderr
    return `${stderr}\n\n${stdout}`
  }
  return stderr || stdout || detail.summary
}

export function shouldShowBypassRetry(detail: CommitErrorPayload | null): boolean {
  return Boolean(detail?.canBypassWithNoVerify)
}
