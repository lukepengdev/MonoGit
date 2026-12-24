import type { ReflogEntry } from '@/lib/tauri'

export type ReflogFilter = 'all' | 'orphaned' | 'reset' | 'rebase' | 'amend' | 'checkout'

export const REFLOG_FILTERS: readonly ReflogFilter[] = [
  'all',
  'orphaned',
  'reset',
  'rebase',
  'amend',
  'checkout',
]

export function matchesReflogFilter(entry: ReflogEntry, filter: ReflogFilter): boolean {
  switch (filter) {
    case 'all':
      return true
    case 'orphaned':
      return entry.isOrphaned
    case 'reset':
    case 'rebase':
    case 'amend':
    case 'checkout':
      return entry.action === filter
  }
}

export function filterReflogEntries(
  entries: readonly ReflogEntry[],
  filter: ReflogFilter,
): ReflogEntry[] {
  if (filter === 'all') return [...entries]
  return entries.filter((entry) => matchesReflogFilter(entry, filter))
}

export function countReflogFilters(
  entries: readonly ReflogEntry[],
): Record<ReflogFilter, number> {
  const counts: Record<ReflogFilter, number> = {
    all: entries.length,
    orphaned: 0,
    reset: 0,
    rebase: 0,
    amend: 0,
    checkout: 0,
  }
  for (const entry of entries) {
    if (entry.isOrphaned) counts.orphaned += 1
    if (entry.action === 'reset') counts.reset += 1
    else if (entry.action === 'rebase') counts.rebase += 1
    else if (entry.action === 'amend') counts.amend += 1
    else if (entry.action === 'checkout') counts.checkout += 1
  }
  return counts
}

export function reflogActionBadgeVariant(
  action: string,
): 'danger' | 'warning' | 'success' | 'info' | 'subtle' {
  switch (action) {
    case 'reset':
      return 'danger'
    case 'rebase':
    case 'amend':
      return 'warning'
    case 'commit':
    case 'merge':
      return 'success'
    case 'cherry-pick':
    case 'pull':
      return 'info'
    default:
      return 'subtle'
  }
}

export function suggestRecoverBranchName(shortHash: string): string {
  const clean = shortHash.trim().replace(/[^a-zA-Z0-9._-]/g, '')
  return clean ? `recover/${clean}` : 'recover/commit'
}
