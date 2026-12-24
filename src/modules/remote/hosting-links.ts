import type { BranchInfo, CommitSummary, RemoteInfo } from '@/lib/tauri'
import { parseRemoteUrl } from './remote-helpers'

export type HostingProviderId = 'github' | 'gitlab' | 'gitee' | 'bitbucket' | 'generic'

export interface HostingProviderMeta {
  id: HostingProviderId
  label: string
}

export function detectHostingProvider(hostOrUrl: string): HostingProviderMeta {
  const parsedHost = hostOrUrl.includes('://') || hostOrUrl.includes(':')
    ? parseRemoteUrl(hostOrUrl).host
    : hostOrUrl.trim()
  const host = (parsedHost ?? hostOrUrl.trim()).toLowerCase()

  if (host.includes('github')) {
    return { id: 'github', label: 'GitHub' }
  }
  if (host.includes('gitlab')) {
    return { id: 'gitlab', label: 'GitLab' }
  }
  if (host.includes('gitee')) {
    return { id: 'gitee', label: 'Gitee' }
  }
  if (host.includes('bitbucket')) {
    return { id: 'bitbucket', label: 'Bitbucket' }
  }
  return { id: 'generic', label: parsedHost || 'Web' }
}

function encodeBranchPathSegments(branchName: string): string {
  return branchName
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/')
}

function findMatchingRemoteByPrefix(
  refName: string,
  remotes: readonly RemoteInfo[],
): RemoteInfo | null {
  const sorted = [...remotes].sort((a, b) => b.name.length - a.name.length)
  for (const remote of sorted) {
    if (refName.startsWith(`${remote.name}/`)) {
      return remote
    }
  }
  return null
}

function findDefaultWebRemote(remotes: readonly RemoteInfo[]): RemoteInfo | null {
  const defaultRemote = remotes.find((r) => r.isDefault && Boolean(r.webUrl))
  if (defaultRemote) return defaultRemote
  return remotes.find((r) => Boolean(r.webUrl)) ?? null
}

export function resolveRemoteForBranch(
  branch: BranchInfo,
  remotes: readonly RemoteInfo[],
): RemoteInfo | null {
  if (branch.isRemote) {
    const matched = branch.remoteName
      ? remotes.find((r) => r.name === branch.remoteName)
      : findMatchingRemoteByPrefix(branch.name, remotes)
    if (matched?.webUrl) return matched
  }
  if (branch.upstream) {
    const upstreamRemote = findMatchingRemoteByPrefix(branch.upstream, remotes)
    if (upstreamRemote?.webUrl) return upstreamRemote
  }
  return findDefaultWebRemote(remotes)
}

export function resolveRemoteForCommit(
  commit: Pick<CommitSummary, 'refs'>,
  remotes: readonly RemoteInfo[],
): RemoteInfo | null {
  for (const refItem of commit.refs) {
    if (refItem.kind === 'remote') {
      const matched = findMatchingRemoteByPrefix(refItem.name, remotes)
      if (matched?.webUrl) return matched
    }
  }
  return findDefaultWebRemote(remotes)
}

export function stripRemoteFromBranchName(
  branch: Pick<BranchInfo, 'name' | 'isRemote' | 'remoteName'>,
  remoteName: string,
): string {
  if (!branch.isRemote) return branch.name
  const prefix = `${branch.remoteName ?? remoteName}/`
  return branch.name.startsWith(prefix) ? branch.name.slice(prefix.length) : branch.name
}

export function buildCommitWebLink(
  remote: RemoteInfo | null | undefined,
  hash: string,
): { url: string; provider: HostingProviderMeta } | null {
  const webUrl = remote?.webUrl?.trim()
  const cleanHash = hash.trim()
  if (!remote || !webUrl || !cleanHash) return null
  const base = webUrl.replace(/\/+$/, '')
  const provider = detectHostingProvider(remote.host ?? base)

  if (provider.id === 'gitlab') {
    return { url: `${base}/-/commit/${encodeURIComponent(cleanHash)}`, provider }
  }
  if (provider.id === 'bitbucket') {
    return { url: `${base}/commits/${encodeURIComponent(cleanHash)}`, provider }
  }
  return { url: `${base}/commit/${encodeURIComponent(cleanHash)}`, provider }
}

export function buildBranchWebLink(
  remote: RemoteInfo | null | undefined,
  branchName: string,
): { url: string; provider: HostingProviderMeta } | null {
  const webUrl = remote?.webUrl?.trim()
  const cleanBranch = branchName.trim()
  if (!remote || !webUrl || !cleanBranch) return null
  const base = webUrl.replace(/\/+$/, '')
  const provider = detectHostingProvider(remote.host ?? base)
  const encoded = encodeBranchPathSegments(cleanBranch)
  if (!encoded) return null

  if (provider.id === 'gitlab') {
    return { url: `${base}/-/tree/${encoded}`, provider }
  }
  if (provider.id === 'bitbucket') {
    return { url: `${base}/src/${encoded}`, provider }
  }
  return { url: `${base}/tree/${encoded}`, provider }
}

export function buildPullRequestWebLink(
  remote: RemoteInfo | null | undefined,
  branchName: string,
): { url: string; provider: HostingProviderMeta; isMergeRequest: boolean } | null {
  const webUrl = remote?.webUrl?.trim()
  const cleanBranch = branchName.trim()
  if (!remote || !webUrl || !cleanBranch) return null
  if (cleanBranch === 'main' || cleanBranch === 'master') return null

  const base = webUrl.replace(/\/+$/, '')
  const provider = detectHostingProvider(remote.host ?? base)
  const encodedPath = encodeBranchPathSegments(cleanBranch)
  if (!encodedPath) return null

  switch (provider.id) {
    case 'github':
      return {
        url: `${base}/compare/${encodedPath}?expand=1`,
        provider,
        isMergeRequest: false,
      }
    case 'gitlab':
      return {
        url: `${base}/-/merge_requests/new?merge_request%5Bsource_branch%5D=${encodeURIComponent(cleanBranch)}`,
        provider,
        isMergeRequest: true,
      }
    case 'gitee':
      return {
        url: `${base}/pull/new/${encodedPath}`,
        provider,
        isMergeRequest: false,
      }
    case 'bitbucket':
      return {
        url: `${base}/pull-requests/new?source=${encodeURIComponent(cleanBranch)}`,
        provider,
        isMergeRequest: false,
      }
    default:
      return null
  }
}
