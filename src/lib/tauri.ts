import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { getCurrentWebview, type DragDropEvent } from '@tauri-apps/api/webview'
import {
  readText as readClipboardTextPlugin,
  writeText as writeClipboardText,
} from '@tauri-apps/plugin-clipboard-manager'
import { open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog'
import { openUrl, revealItemInDir } from '@tauri-apps/plugin-opener'
import { t } from '@/lib/i18n/locales'
import type { Locale } from '@/lib/i18n/types'

export interface AppInfo {
  name: string
  version: string
  dbPath: string
  dataDir: string
}

export interface KvEntry {
  value: string
  isRaw: boolean
}

export interface GitEnvironment {
  available: boolean
  version: string | null
  executablePath: string | null
  message: string
}

export type RepoPlatformKind =
  | 'ios'
  | 'macos'
  | 'android'
  | 'harmony'
  | 'desktop'
  | 'web'
  | 'cross-platform'
  | 'miniprogram'
  | 'backend'
  | 'sdk'
  | 'cli'
  | 'docs'
  | 'monorepo'
  | 'generic'

export interface RepoPlatformInfo {
  primary: RepoPlatformKind
  subPlatforms: RepoPlatformKind[]
  framework: string | null
}

export interface RepoRecord {
  id: string
  path: string
  name: string
  headLabel: string | null
  groupId: string | null
  sortOrder: number
  pinnedAt: number | null
  lastOpenedAt: number
  createdAt: number
  platformAuto?: RepoPlatformInfo | null
  platformOverride?: RepoPlatformKind | null
}

export interface RepoGroupRecord {
  id: string
  name: string
  sortOrder: number
  collapsed: boolean
  createdAt: number
  updatedAt: number
}

export interface RepoOrderItem {
  id: string
  groupId: string | null
  sortOrder: number
  pinnedAt: number | null
}

export interface StatusFile {
  path: string
  origPath: string | null
  status: string
  staged: boolean
  /** 增删行数（二进制、冲突或超大未跟踪文件为 null） */
  additions?: number | null
  deletions?: number | null
  /** 内容标识（图片预览缓存使用）：HEAD / 暂存区对象哈希与工作区文件戳 */
  headOid?: string | null
  indexOid?: string | null
  worktreeStamp?: string | null
}

export type InProgressOpKind = 'merge' | 'cherry-pick' | 'revert' | 'rebase'

export interface RebaseProgress {
  currentStep: number
  totalSteps: number
  onto: string
  branchName: string | null
  currentCommit: string | null
  currentSubject: string | null
  isInteractive?: boolean
  currentAction?: string | null
}

export type InteractiveRebaseAction = 'pick' | 'reword' | 'squash' | 'fixup' | 'drop'

export interface InteractiveRebaseCommitItem {
  hash: string
  shortHash: string
  subject: string
  body: string
  authorName: string
  authoredAt: number
  parentCount: number
  isPushed: boolean
}

export interface InteractiveRebasePreview {
  baseHash: string | null
  baseShortHash: string | null
  isRoot: boolean
  currentBranch: string
  currentHeadShortHash: string
  isDetached: boolean
  isProtectedBranch: boolean
  dirtyCount: number
  hasMergeCommits: boolean
  mergeCommitCount: number
  commits: InteractiveRebaseCommitItem[]
}

export interface InteractiveRebasePlanEntry {
  hash: string
  action: InteractiveRebaseAction
  customMessage?: string | null
}

export interface InProgressOperation {
  kind: InProgressOpKind
  head: string
  message: string | null
  rebaseProgress?: RebaseProgress | null
}

export interface RebasePreview {
  ontoRef: string
  ontoHash: string
  ontoShortHash: string
  ontoSubject: string
  currentBranch: string
  currentHeadShortHash: string
  isDetached: boolean
  isSameAsHead: boolean
  isAlreadyAncestor: boolean
  commitsToReplay: number
  pushedCommitsCount: number
  ontoAheadCount: number
  dirtyCount: number
  isProtectedBranch: boolean
}

export type PullStrategy = 'merge' | 'rebase' | 'ff-only'

export interface HeadCommitInfo {
  hash: string
  shortHash: string
  subject: string
  body: string
  parentCount: number
  isMerge: boolean
  isPushed: boolean
  timestamp?: number | null
}

export interface RepoStatus {
  branch: string
  isDetached: boolean
  isInitialCommit: boolean
  isMerging: boolean
  mergeHead: string | null
  mergeMessage: string | null
  inProgressOp?: InProgressOperation | null
  headCommit?: HeadCommitInfo | null
  upstream: string | null
  ahead: number
  behind: number
  staged: StatusFile[]
  unstaged: StatusFile[]
}

export interface UndoCommitResult {
  undoneHash: string
  undoneShortHash: string
  message: string
  wasRootCommit: boolean
}

export type ResetMode = 'soft' | 'mixed' | 'hard'

export interface ResetPreview {
  targetHash: string
  targetShortHash: string
  targetSubject: string
  currentBranch: string
  currentHeadShortHash: string
  isSameAsHead: boolean
  isTargetAncestor: boolean
  commitsToRewind: number
  pushedCommitsCount: number
  dirtyCount: number
}

export interface CommitOpResult {
  action: string
  summary: string
  hasConflicts: boolean
  conflictedFiles: string[]
  pendingCommit: boolean
}

export type DiffLineKind = 'context' | 'add' | 'delete' | 'noNewline'

export interface DiffLine {
  kind: DiffLineKind
  oldLine: number | null
  newLine: number | null
  content: string
}

export interface DiffHunk {
  id: string
  header: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  rawPatch: string
  lines: DiffLine[]
}

export interface FileDiff {
  path: string
  origPath: string | null
  staged: boolean
  isUntracked: boolean
  isBinary: boolean
  tooLarge: boolean
  byteSize: number
  additions: number
  deletions: number
  fileHeader: string
  hunks: DiffHunk[]
  oldMode?: string
  newMode?: string
  eolChange?: 'lf-to-crlf' | 'crlf-to-lf'
}

export interface FileLinesRangeResult {
  lines: string[]
  totalLines: number
  startLine: number
  endLine: number
}

export interface CommitResult {
  hash: string
  branch: string
}

export type HunkAction = 'stage' | 'unstage' | 'discard'

export interface CommitRef {
  name: string
  kind: 'head' | 'local' | 'remote' | 'tag'
}

export interface TagInfo {
  name: string
  commitHash: string
  shortHash: string
  isAnnotated: boolean
  message: string
  taggerName: string
  createdAt: number
}

export interface CommitSummary {
  hash: string
  shortHash: string
  parents: string[]
  authorName: string
  authorEmail: string
  authoredAt: number
  subject: string
  body: string
  refs: CommitRef[]
  signatureStatus?: string | null
  signatureSigner?: string | null
  signatureKey?: string | null
}

export interface ReflogEntry {
  index: number
  selector: string
  hash: string
  shortHash: string
  action: string
  rawAction: string
  message: string
  commitSubject: string
  authorName: string
  authorEmail: string
  authoredAt: number
  recordedAt: number
  isCurrentHead: boolean
  isOrphaned: boolean
}

export interface ReflogPage {
  targetRef: string
  entries: ReflogEntry[]
  hasMore: boolean
  nextSkip: number
}

export interface ConfigValueDetail {
  local: string | null
  global: string | null
  effective: string | null
  source: 'local' | 'global' | 'system' | 'unset'
}

export interface RepoGitConfig {
  userName: ConfigValueDetail
  userEmail: ConfigValueDetail
  pullRebase: ConfigValueDetail
  coreAutocrlf: ConfigValueDetail
  commitGpgsign: ConfigValueDetail
  gpgFormat: ConfigValueDetail
  userSigningkey: ConfigValueDetail
}

export interface UpdateRepoGitConfigRequest {
  scope: 'local' | 'global'
  userName?: string | null
  userEmail?: string | null
  pullRebase?: string | null
  coreAutocrlf?: string | null
  commitGpgsign?: string | null
}

export type RawDiffScope =
  | 'working-file'
  | 'staged-file'
  | 'working-all'
  | 'staged-all'
  | 'all-changes'
  | 'commit'

export interface PatchExportResult {
  outputPath: string
  byteSize: number
}

export interface PatchPreviewFile {
  path: string
  additions: number | null
  deletions: number | null
}

export interface PatchPreviewResult {
  patchPath: string
  byteSize: number
  isMailboxPatch: boolean
  canApplyCleanly: boolean
  checkError: string | null
  files: PatchPreviewFile[]
}

export interface PatchApplyResult {
  applied: boolean
  hasConflicts: boolean
  summary: string
}

export interface CommitErrorPayload {
  exitCode: number | null
  summary: string
  stdout: string
  stderr: string
  isHookError: boolean
  canBypassWithNoVerify: boolean
}

export type CompareMode = 'three-dot' | 'two-dot'

export interface CompareSummary {
  baseRef: string
  headRef: string
  mode: CompareMode
  baseShortHash: string
  headShortHash: string
  mergeBaseHash: string | null
  mergeBaseShortHash: string | null
  commits: CommitSummary[]
  commitsTruncated: boolean
  files: CommitFileChange[]
}

export interface CommitLogPage {
  commits: CommitSummary[]
  hasMore: boolean
  nextSkip: number
}

export type CodeStatCategory = 'code' | 'configDocs'

export interface RepoLanguageStat {
  key: string
  name: string
  category: CodeStatCategory
  files: number
  sloc: number
  comments: number
  blanks: number
  totalLines: number
}

export interface RepoLargestFileStat {
  path: string
  languageKey: string
  languageName: string
  category: CodeStatCategory
  sloc: number
  comments: number
  blanks: number
  totalLines: number
}

export interface RepoCodeStats {
  headShortHash: string | null
  scannedAt: number
  fromCache: boolean
  elapsedMs: number
  excludedCount: number
  languages: RepoLanguageStat[]
  largestFiles: RepoLargestFileStat[]
  recent30dAdded: number
  recent30dDeleted: number
}

export interface ActivityHeatmapDay {
  date: string
  commits: number
  additions: number
  deletions: number
}

export interface RepoActivityHeatmap {
  headShortHash: string | null
  scannedAt: number
  fromCache: boolean
  elapsedMs: number
  totalCommits: number
  currentStreakDays: number
  longestStreakDays: number
  activeDays: number
  days: ActivityHeatmapDay[]
  hourlyCounts: number[]
  detectedEmails: string[]
}

export interface OverviewAuthorEmailStat {
  email: string
  commits: number
  isConfigured: boolean
}

export interface RepoOverviewStatRow {
  repoPath: string
  primaryLanguageKey: string | null
  primaryLanguageName: string | null
  secondaryLanguageName: string | null
  sloc: number
  totalFiles: number
  recent30dAdded: number
  recent30dDeleted: number
  recent30dNet: number
  error: string | null
}

export interface OverviewGlobalInsights {
  scannedAt: number
  elapsedMs: number
  cacheHits: number
  repoCount: number
  totalCommits: number
  currentStreakDays: number
  longestStreakDays: number
  todayCommits: number
  totalSloc: number
  totalFiles: number
  recent30dAdded: number
  recent30dDeleted: number
  days: ActivityHeatmapDay[]
  hourlyCounts: number[]
  authorEmails: OverviewAuthorEmailStat[]
  repos: RepoOverviewStatRow[]
}

export interface GlobalDayCommitItem {
  repoPath: string
  hash: string
  shortHash: string
  subject: string
  authorEmail: string
  timeHm: string
  additions: number
  deletions: number
}

export interface RepoChurnFileStat {
  path: string
  languageKey: string
  languageName: string
  commits: number
  additions: number
  deletions: number
  lastModifiedAt: number
}

export interface RepoStaleFileStat {
  path: string
  languageKey: string
  languageName: string
  sloc: number
  totalLines: number
  lastModifiedAt: number
  staleDays: number
}

export interface RepoGrowthWeekPoint {
  weekLabel: string
  weekEndDate: string
  estimatedSloc: number
  delta: number
  commits: number
}

export interface RepoBloatRadar {
  headShortHash: string | null
  scannedAt: number
  fromCache: boolean
  elapsedMs: number
  churnDays: number
  staleDays: number
  churnFiles: RepoChurnFileStat[]
  staleFiles: RepoStaleFileStat[]
  growthWeeks: RepoGrowthWeekPoint[]
}

export type LogSearchMode = 'all' | 'subject' | 'author' | 'path' | 'pickaxe'

export interface FileHistoryEntry {
  hash: string
  shortHash: string
  parents: string[]
  authorName: string
  authorEmail: string
  authoredAt: number
  subject: string
  body: string
  refs: CommitRef[]
  pathAtCommit: string
  origPath: string | null
  status: string
  additions: number | null
  deletions: number | null
}

export interface FileHistoryPage {
  entries: FileHistoryEntry[]
  hasMore: boolean
  nextSkip: number
}

export interface FileSnapshotResult {
  hash: string
  filePath: string
  content: string
  lineCount: number
  byteSize: number
  isBinary: boolean
  tooLarge: boolean
  notFound: boolean
}

export interface BlameLine {
  lineNumber: number
  content: string
  commitHash: string
  shortHash: string
  author: string
  authorEmail: string
  authoredAt: number
  summary: string
  isUncommitted: boolean
  previousCommit: string | null
  previousFilename: string | null
}

export interface FileBlameResult {
  filePath: string
  rev: string | null
  lines: BlameLine[]
  isBinary: boolean
  tooLarge: boolean
  byteSize: number
}

export interface CommitFileChange {
  path: string
  origPath: string | null
  status: string
  additions: number | null
  deletions: number | null
}

export interface BranchInfo {
  name: string
  isCurrent: boolean
  isRemote: boolean
  remoteName: string | null
  isMerged: boolean
  upstream: string | null
  ahead: number
  behind: number
  commitHash: string
  commitSubject: string
  worktreePath: string | null
  worktreeAgent: string | null
}

export type MergeStrategy = 'default' | 'no-ff' | 'ff-only' | 'squash'

export interface MergeResult {
  action: string
  summary: string
  hasConflicts: boolean
  conflictedFiles: string[]
  pendingCommit: boolean
}

export interface MergePreview {
  targetRef: string
  targetHash: string
  targetShortHash: string
  targetSubject: string
  currentHeadHash: string | null
  alreadyMerged: boolean
  canFastForward: boolean
  incomingCount: number
  headAheadCount: number
  mergeBaseShortHash: string | null
}

export type ConflictResolution = 'ours' | 'theirs' | 'mark-resolved'

export interface ConflictContextSegment {
  kind: 'context'
  startLine: number
  endLine: number
  lines: string[]
}

export interface ConflictBlockSegment {
  kind: 'conflict'
  id: number
  startLine: number
  endLine: number
  oursLabel: string
  baseLabel: string | null
  theirsLabel: string
  oursLines: string[]
  baseLines: string[] | null
  theirsLines: string[]
}

export type ConflictSegment = ConflictContextSegment | ConflictBlockSegment

export interface ConflictFileData {
  path: string
  exists: boolean
  isBinary: boolean
  tooLarge: boolean
  byteSize: number
  lineEnding: string
  trailingNewline: boolean
  hasConflictMarkers: boolean
  hasMalformedMarkers: boolean
  conflictCount: number
  totalLines: number
  oursLabel: string | null
  theirsLabel: string | null
  segments: ConflictSegment[]
}

export interface ExternalToolInfo {
  id: string
  name: string
  kind: 'editor' | 'terminal'
  available: boolean
  commandPreview: string
  executablePath: string | null
}

export interface DetectedExternalTools {
  editors: ExternalToolInfo[]
  terminals: ExternalToolInfo[]
}

export interface NativeIdeInfo {
  id: string
  name: string
  targetPath: string
  available: boolean
}

export type ProjectKind =
  | 'xcode-ios'
  | 'xcode-macos'
  | 'android'
  | 'harmony'
  | 'tauri'
  | 'web'
  | 'custom'

export type RunPhase =
  | 'bootstrapping'
  | 'installing-deps'
  | 'building'
  | 'installing'
  | 'launching'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'stopped'

export interface RunTargetOption {
  id: string
  label: string
  description: string | null
  isDefault: boolean
}

export interface RunProfile {
  kind: ProjectKind
  label: string
  entryPath: string
  targets: RunTargetOption[]
  defaultTarget: string | null
  packageManager: string | null
  devPort: number | null
  suggestedSyncFiles: string[]
  missingDepsHint: string | null
  signingReady: boolean | null
}

export interface RepoRunInspection {
  mainRepoPath: string
  worktreePath: string
  profiles: RunProfile[]
  primaryKind: ProjectKind | null
  nativeIde: NativeIdeInfo | null
  suggestedSyncFiles: string[]
}

export interface RunDevice {
  id: string
  displayName: string
  platform: string
  kind: string
  state: string
  osVersion: string | null
  transport: string | null
  hardwareUdid: string | null
  emulatorName: string | null
}

export interface RunRequest {
  mainRepoPath: string
  worktreePath: string
  worktreeLabel?: string | null
  branch?: string | null
  projectKind: ProjectKind
  targetName?: string | null
  deviceId?: string | null
  hardwareUdid?: string | null
  deviceKind?: string | null
  deviceLabel?: string | null
  emulatorName?: string | null
  syncFiles: string[]
  autoInstallDeps: boolean
  useSharedCache: boolean
  customCommand?: string | null
}

export interface RunLogLine {
  seq: number
  stream: string
  text: string
  level: string
}

export interface RunSessionSnapshot {
  runId: string
  mainRepoPath: string
  worktreePath: string
  worktreeLabel: string
  branch: string | null
  projectKind: ProjectKind
  targetName: string | null
  deviceId: string | null
  deviceLabel: string | null
  runtimeDeviceId: string | null
  runtimeDeviceKind: string | null
  emulatorName: string | null
  launchedBundleId: string | null
  launchedPid: number | null
  emulatorRunning: boolean
  phase: RunPhase
  detectedUrl: string | null
  errorMessage: string | null
  errorHint: string | null
  startedAtMs: number
  endedAtMs: number | null
  commandPreview: string
  isActive: boolean
}

export interface RunEventPayload {
  session: RunSessionSnapshot
  appendedLogs: RunLogLine[]
}

export interface RunLogsResponse {
  session: RunSessionSnapshot
  logs: RunLogLine[]
}

export interface RunCacheStats {
  rootPath: string
  totalBytes: number
  spmBytes: number
  derivedDataBytes: number
  cargoBytes: number
  derivedDataEntries: number
}

export interface BootstrapSyncReport {
  copied: string[]
  skippedExisting: string[]
  missingInMain: string[]
}

export type WorktreeAgent = 'main' | 'codex' | 'antigravity' | 'claude' | 'cursor' | 'linked'
export type WorktreeAddMode = 'new-branch' | 'existing-branch' | 'detach'

export interface WorktreeInfo {
  path: string
  rawPath: string
  name: string
  agent: WorktreeAgent
  head: string
  shortHead: string
  branch: string | null
  isMain: boolean
  isDetached: boolean
  isBare: boolean
  isLocked: boolean
  lockReason: string | null
  isPrunable: boolean
  pruneReason: string | null
  exists: boolean
  changeCount: number
  isDirty: boolean
  aheadOfMain?: number
  isMergedIntoMain?: boolean
  mainBranch?: string | null
}

export interface WorktreeRemoveOptions {
  unlockIfLocked?: boolean
  deleteBranch?: boolean
  forceDeleteBranch?: boolean
}

export interface WorktreeRemoveResult {
  worktreeRemoved: boolean
  branchDeleted: boolean
  branchName: string | null
  branchDeleteError: string | null
  freedCacheBytes: number
}

export interface WorktreeMergeCleanupResult {
  mergeResult: MergeResult
  mainBranch: string
  sourceBranch: string
  worktreeRemoved: boolean
  branchDeleted: boolean
  branchDeleteError: string | null
  freedCacheBytes: number
}

export interface SyncResult {
  action: string
  summary: string
}

export interface PushBranchFailure {
  branch: string
  reason: string
}

export interface PushBranchesResult {
  action: string
  pushed: string[]
  upToDate: string[]
  failed: PushBranchFailure[]
  summary: string
}

export interface StashEntry {
  index: number
  reference: string
  hash: string
  shortHash: string
  message: string
  branch: string
  createdAt: number
}

export interface StashFileChange extends CommitFileChange {
  isUntracked: boolean
}

export type StashPushMode = 'all' | 'keep-index' | 'staged'

export interface StashPushOptions {
  message?: string
  includeUntracked?: boolean
  mode?: StashPushMode
  paths?: string[]
}

export interface StashApplyResult {
  reference: string
  conflicts: boolean
  dropped: boolean
  summary: string
}

export type RepoChangeScope = 'worktree' | 'index' | 'refs' | 'config'

export interface RepoChangedEvent {
  path: string
  kind: string
  scopes?: RepoChangeScope[]
}

export interface AutoFetchUpdatedEvent {
  changedPaths: string[]
  fetchedCount: number
}

export type RepoErrorKind = 'missing' | 'not-git' | 'other'

export interface RepoStatusSummary {
  path: string
  branch: string | null
  isDetached: boolean
  upstream: string | null
  ahead: number
  behind: number
  changeCount: number
  lastCommitAt: number | null
  hasRemote: boolean
  error: string | null
  errorKind?: RepoErrorKind | null
}

export type RemoteErrorKind =
  | 'auth-required'
  | 'ssh-key-rejected'
  | 'host-key-unverified'
  | 'repo-not-found'
  | 'network-error'
  | 'invalid-input'
  | 'cancelled'
  | 'unknown'

export interface RemoteInfo {
  name: string
  fetchUrl: string
  pushUrl: string | null
  protocol: string
  host: string | null
  webUrl: string | null
  isDefault: boolean
  trackedBranchCount: number
}

export interface RemoteProbeResult {
  reachable: boolean
  defaultBranch: string | null
  branches: string[]
  latencyMs: number
  errorKind: RemoteErrorKind | null
  errorMessage: string | null
}

export interface RemoteAuthInput {
  username: string
  secret: string
  saveToKeychain: boolean
}

export interface CloneRepoRequest {
  url: string
  parentDir: string
  folderName: string
  branch?: string | null
  depth?: number | null
  recurseSubmodules: boolean
  groupId?: string | null
}

export interface CloneStartResult {
  taskId: string
  targetPath: string
}

export interface CloneProgressEvent {
  taskId: string
  phase: string
  percent: number | null
  message: string
  errorKind: RemoteErrorKind | null
  repo: RepoRecord | null
}

export type ClonePathStatus =
  | 'available'
  | 'empty-dir'
  | 'non-empty'
  | 'not-a-dir'
  | 'parent-missing'
  | 'invalid'

export interface ClonePathCheck {
  targetPath: string
  status: ClonePathStatus
  existingRepoId: string | null
}

export type ImportCandidateStatus = 'available' | 'already-added' | 'missing' | 'not-git'

export interface DiscoveredRepo {
  path: string
  name: string
  branch: string | null
  primaryRemoteName: string | null
  primaryRemoteUrl: string | null
  hasRemote: boolean
  sourceGroup: string | null
  status: ImportCandidateStatus
  existingRepoId: string | null
}

export interface ScanFolderResult {
  rootPath: string
  maxDepth: number
  truncated: boolean
  items: DiscoveredRepo[]
}

export interface SourceTreeScanResult {
  detected: boolean
  plistPath: string
  items: DiscoveredRepo[]
  skippedNonGitCount: number
}

export interface BatchImportItem {
  path: string
  name?: string | null
  groupId?: string | null
  groupName?: string | null
}

export interface BatchImportFailure {
  path: string
  reason: string
}

export interface BatchImportResult {
  importedRepos: RepoRecord[]
  createdGroups: RepoGroupRecord[]
  skippedExistingCount: number
  failed: BatchImportFailure[]
}

const BROWSER_KV_PREFIX = 'monogit.kv.'
const BROWSER_REPOS_KEY = 'monogit.repos'
const BROWSER_REPO_GROUPS_KEY = 'monogit.repoGroups'

/** 检测当前是否运行在 Tauri 2 桌面宿主内 */
export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

function readBrowserKv(key: string): KvEntry | null {
  try {
    const serialized = localStorage.getItem(`${BROWSER_KV_PREFIX}${key}`)
    if (serialized === null) return null
    const parsed = JSON.parse(serialized) as Partial<KvEntry>
    if (typeof parsed.value !== 'string' || typeof parsed.isRaw !== 'boolean') {
      return null
    }
    return { value: parsed.value, isRaw: parsed.isRaw }
  } catch {
    return null
  }
}

function writeBrowserKv(key: string, value: string, isRaw: boolean): void {
  try {
    localStorage.setItem(`${BROWSER_KV_PREFIX}${key}`, JSON.stringify({ value, isRaw }))
  } catch {
    // 浏览器隐私模式存储不可用时静默降级
  }
}

function readAllBrowserKv(): Record<string, KvEntry> {
  const result: Record<string, KvEntry> = {}
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const storageKey = localStorage.key(i)
      if (!storageKey || !storageKey.startsWith(BROWSER_KV_PREFIX)) continue
      const key = storageKey.slice(BROWSER_KV_PREFIX.length)
      const entry = readBrowserKv(key)
      if (entry) result[key] = entry
    }
  } catch {
    // ignore
  }
  return result
}

function deleteBrowserKv(key: string): void {
  try {
    localStorage.removeItem(`${BROWSER_KV_PREFIX}${key}`)
  } catch {
    // ignore
  }
}

function readBrowserRepos(): RepoRecord[] {
  try {
    const raw = localStorage.getItem(BROWSER_REPOS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.map((item, idx) => {
      const record = item as Partial<RepoRecord>
      return {
        id: String(record.id ?? `preview-${idx}`),
        path: String(record.path ?? ''),
        name: String(record.name ?? ''),
        headLabel: record.headLabel ?? null,
        groupId: typeof record.groupId === 'string' ? record.groupId : null,
        sortOrder: typeof record.sortOrder === 'number' ? record.sortOrder : idx,
        pinnedAt: typeof record.pinnedAt === 'number' ? record.pinnedAt : null,
        lastOpenedAt: typeof record.lastOpenedAt === 'number' ? record.lastOpenedAt : 0,
        createdAt: typeof record.createdAt === 'number' ? record.createdAt : 0,
      }
    })
  } catch {
    return []
  }
}

function writeBrowserRepos(repos: RepoRecord[]): void {
  try {
    localStorage.setItem(BROWSER_REPOS_KEY, JSON.stringify(repos))
  } catch {
    // ignore
  }
}

function readBrowserRepoGroups(): RepoGroupRecord[] {
  try {
    const raw = localStorage.getItem(BROWSER_REPO_GROUPS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.map((item, idx) => {
      const group = item as Partial<RepoGroupRecord>
      return {
        id: String(group.id ?? `group-${idx}`),
        name: String(group.name ?? ''),
        sortOrder: typeof group.sortOrder === 'number' ? group.sortOrder : idx,
        collapsed: Boolean(group.collapsed),
        createdAt: typeof group.createdAt === 'number' ? group.createdAt : 0,
        updatedAt: typeof group.updatedAt === 'number' ? group.updatedAt : 0,
      }
    })
  } catch {
    return []
  }
}

function writeBrowserRepoGroups(groups: RepoGroupRecord[]): void {
  try {
    localStorage.setItem(BROWSER_REPO_GROUPS_KEY, JSON.stringify(groups))
  } catch {
    // ignore
  }
}

export async function appInfo(): Promise<AppInfo> {
  if (!isTauriRuntime()) {
    return {
      name: 'MonoGit',
      version: '0.5.2',
      dbPath: t('runtime.browserDbPath'),
      dataDir: t('runtime.browserDataDir'),
    }
  }
  return invoke<AppInfo>('app_info')
}

export async function setAppLocale(locale: Locale): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('set_app_locale', { locale })
}

export async function setTraySettingsAccelerator(accelerator: string | null): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('set_tray_settings_accelerator', { accelerator })
}

export async function kvGet(key: string): Promise<KvEntry | null> {
  if (!isTauriRuntime()) {
    return readBrowserKv(key)
  }
  return invoke<KvEntry | null>('kv_get', { key })
}

export async function kvSet(key: string, value: string, isRaw: boolean): Promise<void> {
  if (!isTauriRuntime()) {
    writeBrowserKv(key, value, isRaw)
    return
  }
  await invoke<void>('kv_set', { key, value, isRaw })
}

export async function kvGetAll(): Promise<Record<string, KvEntry>> {
  if (!isTauriRuntime()) {
    return readAllBrowserKv()
  }
  return invoke<Record<string, KvEntry>>('kv_get_all')
}

export async function kvDelete(key: string): Promise<void> {
  if (!isTauriRuntime()) {
    deleteBrowserKv(key)
    return
  }
  await invoke<void>('kv_delete', { key })
}

export async function gitEnvironment(): Promise<GitEnvironment> {
  if (!isTauriRuntime()) {
    return {
      available: false,
      version: null,
      executablePath: null,
      message: t('runtime.browserGitMessage'),
    }
  }
  return invoke<GitEnvironment>('git_environment')
}

export async function repoList(): Promise<RepoRecord[]> {
  if (!isTauriRuntime()) {
    return readBrowserRepos()
  }
  return invoke<RepoRecord[]>('repo_list')
}

export async function repoAdd(path: string, groupId?: string | null): Promise<RepoRecord> {
  if (!isTauriRuntime()) {
    const trimmed = path.trim()
    const name = trimmed.split('/').filter(Boolean).pop() ?? trimmed
    const now = Date.now()
    const existing = readBrowserRepos()
    const prev = existing.find((item) => item.path === trimmed)
    const targetGroupId = groupId ?? null
    const minUngrouped = existing
      .filter((item) => item.pinnedAt === null && item.groupId === null)
      .reduce((min, item) => Math.min(min, item.sortOrder), 1)
    const maxInGroup = targetGroupId
      ? existing
          .filter((item) => item.pinnedAt === null && item.groupId === targetGroupId)
          .reduce((max, item) => Math.max(max, item.sortOrder), -1)
      : 0

    const record: RepoRecord = prev
      ? {
          ...prev,
          name,
          lastOpenedAt: now,
          groupId: targetGroupId ?? prev.groupId,
          pinnedAt: targetGroupId ? null : prev.pinnedAt,
          sortOrder: targetGroupId
            ? maxInGroup + 1
            : prev.groupId === null && prev.pinnedAt === null
              ? minUngrouped - 1
              : prev.sortOrder,
        }
      : {
          id: `preview-${now}`,
          path: trimmed,
          name,
          headLabel: 'main',
          groupId: targetGroupId,
          sortOrder: targetGroupId ? maxInGroup + 1 : minUngrouped - 1,
          pinnedAt: null,
          lastOpenedAt: now,
          createdAt: now,
        }
    writeBrowserRepos([record, ...existing.filter((item) => item.path !== trimmed)])
    return record
  }
  return invoke<RepoRecord>('repo_add', { path, groupId: groupId ?? null })
}

export async function repoScanFolder(
  rootPath: string,
  maxDepth?: number,
): Promise<ScanFolderResult> {
  if (!isTauriRuntime()) {
    return {
      rootPath,
      maxDepth: maxDepth ?? 4,
      truncated: false,
      items: [],
    }
  }
  return invoke<ScanFolderResult>('repo_scan_folder', {
    rootPath,
    maxDepth: maxDepth ?? null,
  })
}

export async function repoScanSourcetree(
  plistPath?: string | null,
): Promise<SourceTreeScanResult> {
  if (!isTauriRuntime()) {
    return {
      detected: false,
      plistPath: plistPath ?? '~/Library/Application Support/SourceTree/browser.plist',
      items: [],
      skippedNonGitCount: 0,
    }
  }
  return invoke<SourceTreeScanResult>('repo_scan_sourcetree', {
    plistPath: plistPath ?? null,
  })
}

export async function repoImportBatch(
  items: readonly BatchImportItem[],
): Promise<BatchImportResult> {
  if (!isTauriRuntime()) {
    const importedRepos: RepoRecord[] = []
    for (const item of items) {
      const added = await repoAdd(item.path, item.groupId ?? null)
      importedRepos.push(added)
    }
    return {
      importedRepos,
      createdGroups: [],
      skippedExistingCount: 0,
      failed: [],
    }
  }
  return invoke<BatchImportResult>('repo_import_batch', { items })
}

export async function repoRemove(id: string): Promise<void> {
  if (!isTauriRuntime()) {
    const remaining = readBrowserRepos().filter((item) => item.id !== id)
    writeBrowserRepos(remaining)
    return
  }
  await invoke<void>('repo_remove', { id })
}

export async function repoRelocate(id: string, path: string): Promise<RepoRecord> {
  if (!isTauriRuntime()) {
    const trimmed = path.trim()
    const repos = readBrowserRepos()
    const target = repos.find((item) => item.id === id)
    if (!target || !trimmed) {
      throw new Error(t('error.actionFailed'))
    }
    const duplicate = repos.find((item) => item.id !== id && item.path === trimmed)
    if (duplicate) {
      throw new Error(
        t('repoMissing.duplicatePathError', { name: duplicate.name }),
      )
    }
    const name = trimmed.split(/[\\/]/).filter(Boolean).pop() || trimmed
    const updated: RepoRecord = {
      ...target,
      path: trimmed,
      name,
      lastOpenedAt: Date.now(),
    }
    writeBrowserRepos(repos.map((item) => (item.id === id ? updated : item)))
    return updated
  }
  return invoke<RepoRecord>('repo_relocate', { id, path })
}

export async function repoSuggestRelocateDir(path: string): Promise<string | null> {
  if (!isTauriRuntime()) {
    return null
  }
  return invoke<string | null>('repo_suggest_relocate_dir', { path })
}

export async function repoSetPinned(id: string, pinned: boolean): Promise<RepoRecord> {
  if (!isTauriRuntime()) {
    const repos = readBrowserRepos()
    const target = repos.find((item) => item.id === id)
    if (!target) {
      throw new Error(t('error.actionFailed'))
    }
    const minSort = repos
      .filter((item) => (pinned ? item.pinnedAt !== null : item.pinnedAt === null && item.groupId === target.groupId))
      .reduce((min, item) => Math.min(min, item.sortOrder), 1)
    const updated: RepoRecord = {
      ...target,
      pinnedAt: pinned ? Date.now() : null,
      sortOrder: minSort - 1,
    }
    writeBrowserRepos(repos.map((item) => (item.id === id ? updated : item)))
    return updated
  }
  return invoke<RepoRecord>('repo_set_pinned', { id, pinned })
}

export async function repoSetPlatform(
  id: string,
  platform: RepoPlatformKind | null,
): Promise<RepoRecord> {
  if (!isTauriRuntime()) {
    const repos = readBrowserRepos()
    const target = repos.find((item) => item.id === id)
    if (!target) {
      throw new Error(t('error.actionFailed'))
    }
    const updated: RepoRecord = {
      ...target,
      platformOverride: platform,
    }
    writeBrowserRepos(repos.map((item) => (item.id === id ? updated : item)))
    return updated
  }
  return invoke<RepoRecord>('repo_set_platform', { id, platform })
}

export async function repoDetectPlatforms(
  ids?: readonly string[],
  force?: boolean,
): Promise<RepoRecord[]> {
  if (!isTauriRuntime()) {
    return []
  }
  return invoke<RepoRecord[]>('repo_detect_platforms', {
    ids: ids ? [...ids] : null,
    force: force ?? false,
  })
}

export async function repoGroupList(): Promise<RepoGroupRecord[]> {
  if (!isTauriRuntime()) {
    return readBrowserRepoGroups().sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt)
  }
  return invoke<RepoGroupRecord[]>('repo_group_list')
}

export async function repoGroupCreate(name: string): Promise<RepoGroupRecord> {
  if (!isTauriRuntime()) {
    const trimmed = name.trim()
    const groups = readBrowserRepoGroups()
    if (!trimmed || groups.some((g) => g.name.toLowerCase() === trimmed.toLowerCase())) {
      throw new Error(t('error.actionFailed'))
    }
    const now = Date.now()
    const maxOrder = groups.reduce((max, g) => Math.max(max, g.sortOrder), -1)
    const created: RepoGroupRecord = {
      id: `group-${now}`,
      name: trimmed,
      sortOrder: maxOrder + 1,
      collapsed: false,
      createdAt: now,
      updatedAt: now,
    }
    writeBrowserRepoGroups([...groups, created])
    return created
  }
  return invoke<RepoGroupRecord>('repo_group_create', { name })
}

export async function repoGroupRename(id: string, name: string): Promise<RepoGroupRecord> {
  if (!isTauriRuntime()) {
    const trimmed = name.trim()
    const groups = readBrowserRepoGroups()
    const target = groups.find((g) => g.id === id)
    if (!target || !trimmed || groups.some((g) => g.id !== id && g.name.toLowerCase() === trimmed.toLowerCase())) {
      throw new Error(t('error.actionFailed'))
    }
    const updated: RepoGroupRecord = { ...target, name: trimmed, updatedAt: Date.now() }
    writeBrowserRepoGroups(groups.map((g) => (g.id === id ? updated : g)))
    return updated
  }
  return invoke<RepoGroupRecord>('repo_group_rename', { id, name })
}

export async function repoGroupToggleCollapse(id: string, collapsed: boolean): Promise<void> {
  if (!isTauriRuntime()) {
    const groups = readBrowserRepoGroups()
    writeBrowserRepoGroups(
      groups.map((g) => (g.id === id ? { ...g, collapsed, updatedAt: Date.now() } : g)),
    )
    return
  }
  await invoke<void>('repo_group_toggle_collapse', { id, collapsed })
}

export async function repoGroupDelete(id: string): Promise<void> {
  if (!isTauriRuntime()) {
    writeBrowserRepoGroups(readBrowserRepoGroups().filter((g) => g.id !== id))
    const repos = readBrowserRepos()
    let nextOrder = repos
      .filter((r) => r.pinnedAt === null && r.groupId === null)
      .reduce((max, r) => Math.max(max, r.sortOrder), -1) + 1
    const updatedRepos = repos.map((r) => {
      if (r.groupId !== id) return r
      if (r.pinnedAt !== null) return { ...r, groupId: null }
      const next = { ...r, groupId: null, sortOrder: nextOrder }
      nextOrder += 1
      return next
    })
    writeBrowserRepos(updatedRepos)
    return
  }
  await invoke<void>('repo_group_delete', { id })
}

export async function repoReorder(
  groupIds: string[],
  repoOrders: RepoOrderItem[],
): Promise<void> {
  if (!isTauriRuntime()) {
    const now = Date.now()
    const orderById = new Map(groupIds.map((gid, idx) => [gid, idx]))
    writeBrowserRepoGroups(
      readBrowserRepoGroups().map((g) =>
        orderById.has(g.id)
          ? { ...g, sortOrder: orderById.get(g.id)!, updatedAt: now }
          : g,
      ),
    )
    const repoMap = new Map(repoOrders.map((item) => [item.id, item]))
    writeBrowserRepos(
      readBrowserRepos().map((r) => {
        const next = repoMap.get(r.id)
        return next
          ? { ...r, groupId: next.groupId, sortOrder: next.sortOrder, pinnedAt: next.pinnedAt }
          : r
      }),
    )
    return
  }
  await invoke<void>('repo_reorder', { groupIds, repoOrders })
}

export async function repoStatus(path: string): Promise<RepoStatus> {
  if (!isTauriRuntime()) {
    return {
      branch: 'main',
      isDetached: false,
      isInitialCommit: false,
      isMerging: false,
      mergeHead: null,
      mergeMessage: null,
      inProgressOp: null,
      headCommit: null,
      upstream: null,
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
    }
  }
  return invoke<RepoStatus>('repo_status', { path })
}

/** 批量读取总览台与仓库标签使用的轻量状态摘要（单仓失败以 error 字段返回） */
export async function repoStatusSummary(paths: string[]): Promise<RepoStatusSummary[]> {
  if (!isTauriRuntime()) {
    return paths.map((path) => ({
      path,
      branch: null,
      isDetached: false,
      upstream: null,
      ahead: 0,
      behind: 0,
      changeCount: 0,
      lastCommitAt: null,
      hasRemote: false,
      error: null,
    }))
  }
  return invoke<RepoStatusSummary[]>('repo_status_summary', { paths })
}

export async function repoDiffFile(
  path: string,
  filePath: string,
  staged: boolean,
  isUntracked: boolean,
  ignoreWhitespace = false,
): Promise<FileDiff> {
  if (!isTauriRuntime()) {
    return {
      path: filePath,
      origPath: null,
      staged,
      isUntracked,
      isBinary: false,
      tooLarge: false,
      byteSize: 0,
      additions: 0,
      deletions: 0,
      fileHeader: '',
      hunks: [],
    }
  }
  return invoke<FileDiff>('repo_diff_file', {
    path,
    filePath,
    staged,
    isUntracked,
    ignoreWhitespace,
  })
}

export async function repoStage(path: string, paths: string[]): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_stage', { path, paths })
}

export type FileBlobSource =
  | 'worktree'
  | 'index'
  | 'head'
  | 'commit'
  | 'parent'
  | 'ref'
  | 'stash'
  | 'stash-parent'
  | 'stash-untracked'

/** 读取指定来源的文本文件区间行（1-indexed 闭区间，单次最多 200 行） */
export async function repoFileLinesRange(
  path: string,
  filePath: string,
  source: FileBlobSource,
  startLine: number,
  endLine: number,
  hash?: string | null,
): Promise<FileLinesRangeResult> {
  if (!isTauriRuntime()) {
    return {
      lines: [],
      totalLines: 0,
      startLine: 1,
      endLine: 0,
    }
  }
  return invoke<FileLinesRangeResult>('repo_file_lines_range', {
    path,
    filePath,
    source,
    hash: hash ?? null,
    startLine,
    endLine,
  })
}

/** 读取指定来源的文件原始字节（图片预览）；commit / parent 来源需携带提交哈希 */
export async function repoFileBlob(
  path: string,
  filePath: string,
  source: FileBlobSource,
  hash?: string,
): Promise<ArrayBuffer> {
  if (!isTauriRuntime()) {
    return new ArrayBuffer(0)
  }
  return invoke<ArrayBuffer>('repo_file_blob', {
    path,
    filePath,
    source,
    hash: hash ?? null,
  })
}

export async function repoUnstage(path: string, paths: string[]): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_unstage', { path, paths })
}

export async function repoDiscard(
  path: string,
  trackedPaths: string[],
  untrackedPaths: string[],
): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_discard', {
    path,
    trackedPaths,
    untrackedPaths,
  })
}

export async function repoApplyHunk(
  path: string,
  fileHeader: string,
  hunkRawPatch: string,
  action: HunkAction,
): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_apply_hunk', {
    path,
    fileHeader,
    hunkRawPatch,
    action,
  })
}

export async function repoCommit(
  path: string,
  message: string,
  noVerify = false,
): Promise<CommitResult> {
  if (!isTauriRuntime()) {
    return { hash: 'preview', branch: 'main' }
  }
  return invoke<CommitResult>('repo_commit', { path, message, noVerify })
}

export async function repoCommitAmend(
  path: string,
  message: string,
  noVerify = false,
): Promise<CommitResult> {
  if (!isTauriRuntime()) {
    return { hash: 'preview', branch: 'main' }
  }
  return invoke<CommitResult>('repo_commit_amend', { path, message, noVerify })
}

export async function repoReflog(
  path: string,
  targetRef: string | null,
  skip: number,
  limit = 100,
): Promise<ReflogPage> {
  if (!isTauriRuntime()) {
    return {
      targetRef: targetRef ?? 'HEAD',
      entries: [],
      hasMore: false,
      nextSkip: 0,
    }
  }
  return invoke<ReflogPage>('repo_reflog', { path, targetRef, skip, limit })
}

export async function repoGitConfigGet(path: string): Promise<RepoGitConfig> {
  if (!isTauriRuntime()) {
    const empty: ConfigValueDetail = {
      local: null,
      global: null,
      effective: null,
      source: 'unset',
    }
    return {
      userName: empty,
      userEmail: empty,
      pullRebase: empty,
      coreAutocrlf: empty,
      commitGpgsign: empty,
      gpgFormat: empty,
      userSigningkey: empty,
    }
  }
  return invoke<RepoGitConfig>('repo_git_config_get', { path })
}

export async function repoGitConfigSet(
  path: string,
  request: UpdateRepoGitConfigRequest,
): Promise<RepoGitConfig> {
  if (!isTauriRuntime()) {
    return repoGitConfigGet(path)
  }
  return invoke<RepoGitConfig>('repo_git_config_set', { path, request })
}

export async function repoGetRawDiff(
  path: string,
  scope: RawDiffScope,
  filePath?: string | null,
  hash?: string | null,
): Promise<string> {
  if (!isTauriRuntime()) {
    return ''
  }
  return invoke<string>('repo_get_raw_diff', {
    path,
    scope,
    filePath: filePath ?? null,
    hash: hash ?? null,
  })
}

export async function repoExportPatch(
  path: string,
  outputPath: string,
  scope: RawDiffScope,
  filePath?: string | null,
  hash?: string | null,
): Promise<PatchExportResult> {
  if (!isTauriRuntime()) {
    return { outputPath, byteSize: 0 }
  }
  return invoke<PatchExportResult>('repo_export_patch', {
    path,
    outputPath,
    scope,
    filePath: filePath ?? null,
    hash: hash ?? null,
  })
}

export async function repoApplyPatchPreview(
  path: string,
  patchPath: string,
): Promise<PatchPreviewResult> {
  if (!isTauriRuntime()) {
    return {
      patchPath,
      byteSize: 0,
      isMailboxPatch: false,
      canApplyCleanly: false,
      checkError: null,
      files: [],
    }
  }
  return invoke<PatchPreviewResult>('repo_apply_patch_preview', { path, patchPath })
}

export async function repoApplyPatch(
  path: string,
  patchPath: string,
  threeWay = false,
  reverse = false,
): Promise<PatchApplyResult> {
  if (!isTauriRuntime()) {
    return { applied: false, hasConflicts: false, summary: '' }
  }
  return invoke<PatchApplyResult>('repo_apply_patch', {
    path,
    patchPath,
    threeWay,
    reverse,
  })
}

export async function repoUndoLastCommit(path: string): Promise<UndoCommitResult> {
  if (!isTauriRuntime()) {
    return {
      undoneHash: 'preview',
      undoneShortHash: 'preview',
      message: '',
      wasRootCommit: false,
    }
  }
  return invoke<UndoCommitResult>('repo_undo_last_commit', { path })
}

export async function repoResetPreview(
  path: string,
  targetHash: string,
): Promise<ResetPreview> {
  if (!isTauriRuntime()) {
    return {
      targetHash,
      targetShortHash: targetHash.slice(0, 7),
      targetSubject: '',
      currentBranch: 'main',
      currentHeadShortHash: 'preview',
      isSameAsHead: false,
      isTargetAncestor: true,
      commitsToRewind: 0,
      pushedCommitsCount: 0,
      dirtyCount: 0,
    }
  }
  return invoke<ResetPreview>('repo_reset_preview', { path, targetHash })
}

export async function repoReset(
  path: string,
  targetHash: string,
  mode: ResetMode,
): Promise<SyncResult> {
  if (!isTauriRuntime()) {
    return { action: 'reset', summary: '' }
  }
  return invoke<SyncResult>('repo_reset', { path, targetHash, mode })
}

export async function repoRevert(
  path: string,
  hash: string,
  options?: { mainline?: number | null; noCommit?: boolean },
): Promise<CommitOpResult> {
  if (!isTauriRuntime()) {
    return {
      action: 'revert',
      summary: '',
      hasConflicts: false,
      conflictedFiles: [],
      pendingCommit: Boolean(options?.noCommit),
    }
  }
  return invoke<CommitOpResult>('repo_revert', {
    path,
    hash,
    mainline: options?.mainline ?? null,
    noCommit: options?.noCommit ?? false,
  })
}

export async function repoRevertAbort(path: string): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_revert_abort', { path })
}

export async function repoCherryPick(
  path: string,
  hash: string,
  options?: { mainline?: number | null; noCommit?: boolean; appendOrigin?: boolean },
): Promise<CommitOpResult> {
  if (!isTauriRuntime()) {
    return {
      action: 'cherry-pick',
      summary: '',
      hasConflicts: false,
      conflictedFiles: [],
      pendingCommit: Boolean(options?.noCommit),
    }
  }
  return invoke<CommitOpResult>('repo_cherry_pick', {
    path,
    hash,
    mainline: options?.mainline ?? null,
    noCommit: options?.noCommit ?? false,
    appendOrigin: options?.appendOrigin ?? false,
  })
}

export async function repoCherryPickAbort(path: string): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_cherry_pick_abort', { path })
}

export async function repoLogPage(
  path: string,
  skip: number,
  limit = 100,
  currentOnly = false,
): Promise<CommitLogPage> {
  if (!isTauriRuntime()) {
    return { commits: [], hasMore: false, nextSkip: skip }
  }
  return invoke<CommitLogPage>('repo_log_page', {
    path,
    skip,
    limit,
    currentOnly,
  })
}

export interface RepoLogSearchOptions {
  query: string
  mode: LogSearchMode
  sinceDays?: number | null
  hideMerges?: boolean
  currentOnly?: boolean
  dateYmd?: string | null
  skip?: number
  limit?: number
}

export async function repoLogSearch(
  path: string,
  options: RepoLogSearchOptions,
): Promise<CommitLogPage> {
  const skip = options.skip ?? 0
  const limit = options.limit ?? 100
  if (!isTauriRuntime()) {
    return { commits: [], hasMore: false, nextSkip: skip }
  }
  return invoke<CommitLogPage>('repo_log_search', {
    path,
    query: options.query,
    mode: options.mode,
    sinceDays: options.sinceDays ?? null,
    hideMerges: options.hideMerges ?? false,
    currentOnly: options.currentOnly ?? false,
    dateYmd: options.dateYmd ?? null,
    skip,
    limit,
  })
}

export interface RepoCodeStatsOptions {
  includeUntracked?: boolean
  forceRefresh?: boolean
}

export async function repoCodeStats(
  path: string,
  options?: RepoCodeStatsOptions,
): Promise<RepoCodeStats> {
  if (!isTauriRuntime()) {
    return {
      headShortHash: null,
      scannedAt: Date.now(),
      fromCache: false,
      elapsedMs: 0,
      excludedCount: 0,
      languages: [],
      largestFiles: [],
      recent30dAdded: 0,
      recent30dDeleted: 0,
    }
  }
  return invoke<RepoCodeStats>('repo_code_stats', {
    path,
    includeUntracked: options?.includeUntracked ?? true,
    forceRefresh: options?.forceRefresh ?? false,
  })
}

export interface RepoActivityHeatmapOptions {
  days?: number
  includeMerges?: boolean
  authorEmails?: string[] | null
  forceRefresh?: boolean
}

export async function repoActivityHeatmap(
  path: string,
  options?: RepoActivityHeatmapOptions,
): Promise<RepoActivityHeatmap> {
  if (!isTauriRuntime()) {
    return {
      headShortHash: null,
      scannedAt: Date.now(),
      fromCache: false,
      elapsedMs: 0,
      totalCommits: 0,
      currentStreakDays: 0,
      longestStreakDays: 0,
      activeDays: 0,
      days: [],
      hourlyCounts: Array.from({ length: 24 }, () => 0),
      detectedEmails: [],
    }
  }
  return invoke<RepoActivityHeatmap>('repo_activity_heatmap', {
    path,
    days: options?.days ?? 365,
    includeMerges: options?.includeMerges ?? true,
    authorEmails: options?.authorEmails ?? null,
    forceRefresh: options?.forceRefresh ?? false,
  })
}

export interface OverviewGlobalInsightsOptions {
  days?: number | null
  year?: number | null
  authorEmails?: string[] | null
  includeAllAuthors?: boolean
  includeMerges?: boolean
  forceRefresh?: boolean
}

export async function overviewGlobalInsights(
  repoPaths: readonly string[],
  options?: OverviewGlobalInsightsOptions,
): Promise<OverviewGlobalInsights> {
  if (!isTauriRuntime()) {
    return {
      scannedAt: Date.now(),
      elapsedMs: 0,
      cacheHits: 0,
      repoCount: repoPaths.length,
      totalCommits: 0,
      currentStreakDays: 0,
      longestStreakDays: 0,
      todayCommits: 0,
      totalSloc: 0,
      totalFiles: 0,
      recent30dAdded: 0,
      recent30dDeleted: 0,
      days: [],
      hourlyCounts: Array.from({ length: 24 }, () => 0),
      authorEmails: [],
      repos: [],
    }
  }
  return invoke<OverviewGlobalInsights>('overview_global_insights', {
    repoPaths: [...repoPaths],
    days: options?.days ?? null,
    year: options?.year ?? null,
    authorEmails: options?.authorEmails ?? null,
    includeAllAuthors: options?.includeAllAuthors ?? false,
    includeMerges: options?.includeMerges ?? true,
    forceRefresh: options?.forceRefresh ?? false,
  })
}

export interface OverviewDayCommitsOptions {
  authorEmails?: string[] | null
  includeAllAuthors?: boolean
  includeMerges?: boolean
}

export async function overviewDayCommits(
  repoPaths: readonly string[],
  dateYmd: string,
  options?: OverviewDayCommitsOptions,
): Promise<GlobalDayCommitItem[]> {
  if (!isTauriRuntime()) {
    return []
  }
  return invoke<GlobalDayCommitItem[]>('overview_day_commits', {
    repoPaths: [...repoPaths],
    dateYmd,
    authorEmails: options?.authorEmails ?? null,
    includeAllAuthors: options?.includeAllAuthors ?? false,
    includeMerges: options?.includeMerges ?? true,
  })
}

export interface RepoBloatRadarOptions {
  churnDays?: number
  staleDays?: number
  staleMinSloc?: number
  growthWeeks?: number
  forceRefresh?: boolean
}

export async function repoBloatRadar(
  path: string,
  options?: RepoBloatRadarOptions,
): Promise<RepoBloatRadar> {
  if (!isTauriRuntime()) {
    return {
      headShortHash: null,
      scannedAt: Date.now(),
      fromCache: false,
      elapsedMs: 0,
      churnDays: options?.churnDays ?? 90,
      staleDays: options?.staleDays ?? 90,
      churnFiles: [],
      staleFiles: [],
      growthWeeks: [],
    }
  }
  return invoke<RepoBloatRadar>('repo_bloat_radar', {
    path,
    churnDays: options?.churnDays ?? 90,
    staleDays: options?.staleDays ?? 90,
    staleMinSloc: options?.staleMinSloc ?? 200,
    growthWeeks: options?.growthWeeks ?? 12,
    forceRefresh: options?.forceRefresh ?? false,
  })
}

export async function repoFileHistory(
  path: string,
  filePath: string,
  skip = 0,
  limit = 100,
): Promise<FileHistoryPage> {
  if (!isTauriRuntime()) {
    return { entries: [], hasMore: false, nextSkip: skip }
  }
  return invoke<FileHistoryPage>('repo_file_history', {
    path,
    filePath,
    skip,
    limit,
  })
}

export async function repoFileAtCommit(
  path: string,
  hash: string,
  filePath: string,
): Promise<FileSnapshotResult> {
  if (!isTauriRuntime()) {
    return {
      hash,
      filePath,
      content: '',
      lineCount: 0,
      byteSize: 0,
      isBinary: false,
      tooLarge: false,
      notFound: false,
    }
  }
  return invoke<FileSnapshotResult>('repo_file_at_commit', {
    path,
    hash,
    filePath,
  })
}

export async function repoRestoreFileFromCommit(
  path: string,
  hash: string,
  filePath: string,
): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_restore_file_from_commit', {
    path,
    hash,
    filePath,
  })
}

export async function repoFileBlame(
  path: string,
  filePath: string,
  rev?: string | null,
): Promise<FileBlameResult> {
  if (!isTauriRuntime()) {
    return {
      filePath,
      rev: rev ?? null,
      lines: [],
      isBinary: false,
      tooLarge: false,
      byteSize: 0,
    }
  }
  return invoke<FileBlameResult>('repo_file_blame', {
    path,
    filePath,
    rev: rev ?? null,
  })
}

export async function repoCommitFiles(
  path: string,
  hash: string,
): Promise<CommitFileChange[]> {
  if (!isTauriRuntime()) {
    return []
  }
  return invoke<CommitFileChange[]>('repo_commit_files', { path, hash })
}

export async function repoCommitDiffFile(
  path: string,
  hash: string,
  filePath: string,
  ignoreWhitespace = false,
): Promise<FileDiff> {
  if (!isTauriRuntime()) {
    return {
      path: filePath,
      origPath: null,
      staged: false,
      isUntracked: false,
      isBinary: false,
      tooLarge: false,
      byteSize: 0,
      additions: 0,
      deletions: 0,
      fileHeader: '',
      hunks: [],
    }
  }
  return invoke<FileDiff>('repo_commit_diff_file', {
    path,
    hash,
    filePath,
    ignoreWhitespace,
  })
}

export async function repoCompareSummary(
  path: string,
  baseRef: string,
  headRef: string,
  mode: CompareMode = 'three-dot',
): Promise<CompareSummary> {
  if (!isTauriRuntime()) {
    return {
      baseRef,
      headRef,
      mode,
      baseShortHash: '0000000',
      headShortHash: '0000000',
      mergeBaseHash: null,
      mergeBaseShortHash: null,
      commits: [],
      commitsTruncated: false,
      files: [],
    }
  }
  return invoke<CompareSummary>('repo_compare_summary', {
    path,
    baseRef,
    headRef,
    mode,
  })
}

export async function repoCompareDiffFile(
  path: string,
  baseRef: string,
  headRef: string,
  filePath: string,
  mode: CompareMode = 'three-dot',
  origPath?: string | null,
  ignoreWhitespace = false,
): Promise<FileDiff> {
  if (!isTauriRuntime()) {
    return {
      path: filePath,
      origPath: origPath ?? null,
      staged: false,
      isUntracked: false,
      isBinary: false,
      tooLarge: false,
      byteSize: 0,
      additions: 0,
      deletions: 0,
      fileHeader: '',
      hunks: [],
    }
  }
  return invoke<FileDiff>('repo_compare_diff_file', {
    path,
    baseRef,
    headRef,
    filePath,
    mode,
    origPath: origPath ?? null,
    ignoreWhitespace,
  })
}

export async function repoBranches(path: string): Promise<BranchInfo[]> {
  if (!isTauriRuntime()) {
    return [
      {
        name: 'main',
        isCurrent: true,
        isRemote: false,
        remoteName: null,
        isMerged: false,
        upstream: null,
        ahead: 0,
        behind: 0,
        commitHash: 'preview',
        commitSubject: '',
        worktreePath: null,
        worktreeAgent: null,
      },
    ]
  }
  return invoke<BranchInfo[]>('repo_branches', { path })
}

export async function repoCheckout(path: string, branch: string): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_checkout', { path, branch })
}

export async function repoCreateBranch(
  path: string,
  name: string,
  startPoint?: string,
  checkout = true,
): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_create_branch', {
    path,
    name,
    startPoint: startPoint ?? null,
    checkout,
  })
}

export async function repoRenameBranch(
  path: string,
  oldName: string,
  newName: string,
): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_rename_branch', { path, oldName, newName })
}

export async function repoDeleteBranch(
  path: string,
  name: string,
  force = false,
): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_delete_branch', { path, name, force })
}

export async function repoCheckoutRemoteBranch(
  path: string,
  remoteBranch: string,
  localName?: string,
): Promise<string> {
  if (!isTauriRuntime()) {
    return localName?.trim() || remoteBranch.replace(/^[^/]+\//, '')
  }
  return invoke<string>('repo_checkout_remote_branch', {
    path,
    remoteBranch,
    localName: localName ?? null,
  })
}

export async function repoDeleteRemoteBranch(
  path: string,
  remoteBranch: string,
  auth?: RemoteAuthInput | null,
): Promise<SyncResult> {
  if (!isTauriRuntime()) {
    return { action: 'delete-remote-branch', summary: '' }
  }
  return invoke<SyncResult>('repo_delete_remote_branch', {
    path,
    remoteBranch,
    auth: auth ?? null,
  })
}

export async function repoPushBranch(
  path: string,
  branch: string,
  auth?: RemoteAuthInput | null,
): Promise<SyncResult> {
  if (!isTauriRuntime()) {
    return { action: 'push', summary: '' }
  }
  return invoke<SyncResult>('repo_push_branch', { path, branch, auth: auth ?? null })
}

export async function repoPushBranches(
  path: string,
  branches: string[],
  options?: RepoPushOptions,
): Promise<PushBranchesResult> {
  if (!isTauriRuntime()) {
    return { action: 'push', pushed: [...branches], upToDate: [], failed: [], summary: '' }
  }
  return invoke<PushBranchesResult>('repo_push_branches', {
    path,
    branches,
    remote: options?.remote ?? null,
    setUpstream: options?.setUpstream ?? null,
    forceWithLease: options?.forceWithLease ?? null,
    auth: options?.auth ?? null,
  })
}

export async function repoCheckoutCommit(path: string, hash: string): Promise<string> {
  if (!isTauriRuntime()) {
    return hash.slice(0, 7)
  }
  return invoke<string>('repo_checkout_commit', { path, hash })
}

export async function repoMerge(
  path: string,
  target: string,
  strategy: MergeStrategy = 'default',
  noCommit = false,
): Promise<MergeResult> {
  if (!isTauriRuntime()) {
    return {
      action: 'merge',
      summary: '',
      hasConflicts: false,
      conflictedFiles: [],
      pendingCommit: false,
    }
  }
  return invoke<MergeResult>('repo_merge', { path, target, strategy, noCommit })
}

export async function repoMergePreview(path: string, target: string): Promise<MergePreview> {
  if (!isTauriRuntime()) {
    return {
      targetRef: target,
      targetHash: '',
      targetShortHash: target.slice(0, 7),
      targetSubject: '',
      currentHeadHash: null,
      alreadyMerged: false,
      canFastForward: true,
      incomingCount: 0,
      headAheadCount: 0,
      mergeBaseShortHash: null,
    }
  }
  return invoke<MergePreview>('repo_merge_preview', { path, target })
}

export async function repoMergeCandidates(
  path: string,
  sourceRef: string | null,
  skip: number,
  limit: number,
): Promise<CommitLogPage> {
  if (!isTauriRuntime()) {
    return { commits: [], hasMore: false, nextSkip: skip }
  }
  return invoke<CommitLogPage>('repo_merge_candidates', {
    path,
    sourceRef: sourceRef ?? null,
    skip,
    limit,
  })
}

export async function repoResolveConflict(
  path: string,
  filePath: string,
  resolution: ConflictResolution,
): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_resolve_conflict', { path, filePath, resolution })
}

export async function repoReadConflictBlocks(
  path: string,
  filePath: string,
): Promise<ConflictFileData> {
  if (!isTauriRuntime()) {
    return {
      path: filePath,
      exists: false,
      isBinary: false,
      tooLarge: false,
      byteSize: 0,
      lineEnding: '\n',
      trailingNewline: true,
      hasConflictMarkers: false,
      hasMalformedMarkers: false,
      conflictCount: 0,
      totalLines: 0,
      oursLabel: null,
      theirsLabel: null,
      segments: [],
    }
  }
  return invoke<ConflictFileData>('repo_read_conflict_blocks', { path, filePath })
}

export async function repoWriteResolvedFile(
  path: string,
  filePath: string,
  content: string,
  stageAfter: boolean,
): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_write_resolved_file', {
    path,
    filePath,
    content,
    stageAfter,
  })
}

export async function detectExternalTools(): Promise<DetectedExternalTools> {
  if (!isTauriRuntime()) {
    return {
      editors: [
        {
          id: 'cursor',
          name: 'Cursor',
          kind: 'editor',
          available: true,
          commandPreview: 'cursor --goto {file}:{line}',
          executablePath: null,
        },
        {
          id: 'vscode',
          name: 'VS Code',
          kind: 'editor',
          available: true,
          commandPreview: 'code --goto {file}:{line}',
          executablePath: null,
        },
        {
          id: 'system',
          name: 'System Default',
          kind: 'editor',
          available: true,
          commandPreview: 'open {file}',
          executablePath: null,
        },
      ],
      terminals: [
        {
          id: 'iterm2',
          name: 'iTerm2',
          kind: 'terminal',
          available: true,
          commandPreview: 'open -a iTerm {dir}',
          executablePath: null,
        },
        {
          id: 'terminal',
          name: 'Terminal.app',
          kind: 'terminal',
          available: true,
          commandPreview: 'open -a Terminal {dir}',
          executablePath: null,
        },
      ],
    }
  }
  return invoke<DetectedExternalTools>('detect_external_tools')
}

export async function openInExternalEditor(options: {
  filePath: string
  line?: number | null
  toolId?: string | null
  customCommand?: string | null
}): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('open_in_external_editor', {
    filePath: options.filePath,
    line: options.line ?? null,
    toolId: options.toolId ?? null,
    customCommand: options.customCommand ?? null,
  })
}

export async function openInTerminal(options: {
  dirPath: string
  toolId?: string | null
}): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('open_in_terminal', {
    dirPath: options.dirPath,
    toolId: options.toolId ?? null,
  })
}

export async function openInNativeIde(dirPath: string): Promise<NativeIdeInfo | null> {
  if (!isTauriRuntime()) return null
  return invoke<NativeIdeInfo>('open_in_native_ide', { dirPath })
}

export async function runInspectProject(
  mainRepoPath: string,
  worktreePath: string,
): Promise<RepoRunInspection> {
  if (!isTauriRuntime()) {
    return {
      mainRepoPath,
      worktreePath,
      profiles: [],
      primaryKind: null,
      nativeIde: null,
      suggestedSyncFiles: [],
    }
  }
  return invoke<RepoRunInspection>('run_inspect_project', {
    mainRepoPath,
    worktreePath,
  })
}

export async function runListDevices(
  projectKind: ProjectKind,
  worktreePath: string,
  mainRepoPath: string,
): Promise<RunDevice[]> {
  if (!isTauriRuntime()) {
    if (projectKind === 'xcode-ios') {
      return [
        {
          id: 'preview-sim-1',
          displayName: 'iPhone 17 Pro',
          platform: 'ios',
          kind: 'simulator',
          state: 'booted',
          osVersion: '26.0',
          transport: 'local',
          hardwareUdid: 'preview-sim-1',
          emulatorName: 'iPhone 17 Pro',
        },
      ]
    }
    return [
      {
        id: 'local',
        displayName: 'Local Machine',
        platform: 'local',
        kind: 'local',
        state: 'connected',
        osVersion: null,
        transport: 'local',
        hardwareUdid: null,
        emulatorName: null,
      },
    ]
  }
  return invoke<RunDevice[]>('run_list_devices', {
    projectKind,
    worktreePath,
    mainRepoPath,
  })
}

export async function runStart(request: RunRequest): Promise<RunSessionSnapshot> {
  if (!isTauriRuntime()) {
    throw new Error(t('error.actionFailed'))
  }
  return invoke<RunSessionSnapshot>('run_start', { request })
}

export async function runStop(runId: string): Promise<boolean> {
  if (!isTauriRuntime()) return false
  return invoke<boolean>('run_stop', { runId })
}

export async function runListSessions(): Promise<RunSessionSnapshot[]> {
  if (!isTauriRuntime()) return []
  return invoke<RunSessionSnapshot[]>('run_list_sessions')
}

export async function runGetLogs(runId: string): Promise<RunLogsResponse | null> {
  if (!isTauriRuntime()) return null
  return invoke<RunLogsResponse | null>('run_get_logs', { runId })
}

export async function runRemoveSession(runId: string): Promise<boolean> {
  if (!isTauriRuntime()) return false
  return invoke<boolean>('run_remove_session', { runId })
}

export async function runClearSessions(): Promise<number> {
  if (!isTauriRuntime()) return 0
  return invoke<number>('run_clear_sessions')
}

export async function runStopDeviceApp(runId: string): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('run_stop_device_app', { runId })
}

export async function runShutdownEmulator(params: {
  projectKind: ProjectKind
  deviceId: string
  emulatorName?: string | null
  worktreePath: string
  mainRepoPath: string
}): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('run_shutdown_emulator', {
    projectKind: params.projectKind,
    deviceId: params.deviceId,
    emulatorName: params.emulatorName ?? null,
    worktreePath: params.worktreePath,
    mainRepoPath: params.mainRepoPath,
  })
}

export async function runSyncWorktreeFiles(
  mainRepoPath: string,
  worktreePath: string,
  relPaths: string[],
  overwrite: boolean,
): Promise<BootstrapSyncReport> {
  if (!isTauriRuntime()) {
    return { copied: [], skippedExisting: [], missingInMain: [] }
  }
  return invoke<BootstrapSyncReport>('run_sync_worktree_files', {
    mainRepoPath,
    worktreePath,
    relPaths,
    overwrite,
  })
}

export async function runCacheStats(): Promise<RunCacheStats> {
  if (!isTauriRuntime()) {
    return {
      rootPath: '',
      totalBytes: 0,
      spmBytes: 0,
      derivedDataBytes: 0,
      cargoBytes: 0,
      derivedDataEntries: 0,
    }
  }
  return invoke<RunCacheStats>('run_cache_stats')
}

export async function runCacheClear(
  scope?: 'all' | 'derived-data' | 'spm' | 'cargo',
): Promise<number> {
  if (!isTauriRuntime()) return 0
  return invoke<number>('run_cache_clear', { scope: scope ?? null })
}

export async function repoMergeAbort(path: string): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_merge_abort', { path })
}

export async function repoRebasePreview(
  path: string,
  onto: string,
): Promise<RebasePreview> {
  if (!isTauriRuntime()) {
    return {
      ontoRef: onto,
      ontoHash: '',
      ontoShortHash: onto.slice(0, 7),
      ontoSubject: '',
      currentBranch: 'main',
      currentHeadShortHash: '0000000',
      isDetached: false,
      isSameAsHead: false,
      isAlreadyAncestor: false,
      commitsToReplay: 0,
      pushedCommitsCount: 0,
      ontoAheadCount: 0,
      dirtyCount: 0,
      isProtectedBranch: false,
    }
  }
  return invoke<RebasePreview>('repo_rebase_preview', { path, onto })
}

export async function repoRebase(
  path: string,
  onto: string,
  autostash = false,
): Promise<CommitOpResult> {
  if (!isTauriRuntime()) {
    return {
      action: 'rebase',
      summary: '',
      hasConflicts: false,
      conflictedFiles: [],
      pendingCommit: false,
    }
  }
  return invoke<CommitOpResult>('repo_rebase', { path, onto, autostash })
}

export async function repoRebaseContinue(path: string): Promise<CommitOpResult> {
  if (!isTauriRuntime()) {
    return {
      action: 'rebase-continue',
      summary: '',
      hasConflicts: false,
      conflictedFiles: [],
      pendingCommit: false,
    }
  }
  return invoke<CommitOpResult>('repo_rebase_continue', { path })
}

export async function repoRebaseSkip(path: string): Promise<CommitOpResult> {
  if (!isTauriRuntime()) {
    return {
      action: 'rebase-skip',
      summary: '',
      hasConflicts: false,
      conflictedFiles: [],
      pendingCommit: false,
    }
  }
  return invoke<CommitOpResult>('repo_rebase_skip', { path })
}

export async function repoRebaseAbort(path: string): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_rebase_abort', { path })
}

export async function repoInteractiveRebasePreview(
  path: string,
  startCommitHash: string,
): Promise<InteractiveRebasePreview> {
  if (!isTauriRuntime()) {
    return {
      baseHash: null,
      baseShortHash: null,
      isRoot: false,
      currentBranch: 'main',
      currentHeadShortHash: '0000000',
      isDetached: false,
      isProtectedBranch: false,
      dirtyCount: 0,
      hasMergeCommits: false,
      mergeCommitCount: 0,
      commits: [],
    }
  }
  return invoke<InteractiveRebasePreview>('repo_interactive_rebase_preview', {
    path,
    startCommitHash,
  })
}

export async function repoInteractiveRebase(
  path: string,
  baseHash: string | null,
  isRoot: boolean,
  entries: InteractiveRebasePlanEntry[],
  autostash = false,
): Promise<CommitOpResult> {
  if (!isTauriRuntime()) {
    return {
      action: 'interactive-rebase',
      summary: '',
      hasConflicts: false,
      conflictedFiles: [],
      pendingCommit: false,
    }
  }
  return invoke<CommitOpResult>('repo_interactive_rebase', {
    path,
    baseHash,
    isRoot,
    entries,
    autostash,
  })
}

export async function repoFetch(
  path: string,
  options?: { remote?: string | null; auth?: RemoteAuthInput | null },
): Promise<SyncResult> {
  if (!isTauriRuntime()) {
    return { action: 'fetch', summary: '' }
  }
  return invoke<SyncResult>('repo_fetch', {
    path,
    remote: options?.remote ?? null,
    auth: options?.auth ?? null,
  })
}

export interface RepoPullOptions {
  strategy?: PullStrategy
  autostash?: boolean
  auth?: RemoteAuthInput | null
}

export async function repoPull(
  path: string,
  options?: RepoPullOptions,
): Promise<SyncResult> {
  if (!isTauriRuntime()) {
    return { action: 'pull', summary: '' }
  }
  return invoke<SyncResult>('repo_pull', {
    path,
    strategy: options?.strategy ?? null,
    autostash: options?.autostash ?? null,
    auth: options?.auth ?? null,
  })
}

export interface RepoPushOptions {
  remote?: string | null
  setUpstream?: boolean
  forceWithLease?: boolean
  auth?: RemoteAuthInput | null
}

export async function repoPush(
  path: string,
  options?: RepoPushOptions & { expectedBranch?: string | null },
): Promise<SyncResult> {
  if (!isTauriRuntime()) {
    return { action: 'push', summary: '' }
  }
  return invoke<SyncResult>('repo_push', {
    path,
    expectedBranch: options?.expectedBranch ?? null,
    remote: options?.remote ?? null,
    setUpstream: options?.setUpstream ?? null,
    forceWithLease: options?.forceWithLease ?? null,
    auth: options?.auth ?? null,
  })
}

export async function repoStashList(path: string): Promise<StashEntry[]> {
  if (!isTauriRuntime()) {
    return []
  }
  return invoke<StashEntry[]>('repo_stash_list', { path })
}

export async function repoStashPush(
  path: string,
  options?: StashPushOptions,
): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_stash_push', {
    path,
    message: options?.message ?? null,
    includeUntracked: options?.includeUntracked ?? true,
    mode: options?.mode ?? 'all',
    paths: options?.paths?.length ? options.paths : null,
  })
}

export async function repoStashApply(
  path: string,
  reference: string,
  restoreIndex = false,
): Promise<StashApplyResult> {
  if (!isTauriRuntime()) {
    return { reference, conflicts: false, dropped: false, summary: '' }
  }
  return invoke<StashApplyResult>('repo_stash_apply', {
    path,
    reference,
    restoreIndex,
  })
}

export async function repoStashPop(
  path: string,
  reference: string,
  restoreIndex = false,
): Promise<StashApplyResult> {
  if (!isTauriRuntime()) {
    return { reference, conflicts: false, dropped: true, summary: '' }
  }
  return invoke<StashApplyResult>('repo_stash_pop', {
    path,
    reference,
    restoreIndex,
  })
}

export async function repoStashDrop(path: string, reference: string): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_stash_drop', { path, reference })
}

export async function repoStashClear(path: string): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_stash_clear', { path })
}

export async function repoStashBranch(
  path: string,
  reference: string,
  branchName: string,
): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_stash_branch', { path, reference, branchName })
}

export async function repoStashFiles(
  path: string,
  reference: string,
): Promise<StashFileChange[]> {
  if (!isTauriRuntime()) {
    return []
  }
  return invoke<StashFileChange[]>('repo_stash_files', { path, reference })
}

export async function repoStashDiffFile(
  path: string,
  reference: string,
  filePath: string,
  isUntracked: boolean,
  origPath?: string | null,
  ignoreWhitespace = false,
): Promise<FileDiff> {
  if (!isTauriRuntime()) {
    return {
      path: filePath,
      origPath: origPath ?? null,
      staged: false,
      isUntracked,
      isBinary: false,
      tooLarge: false,
      byteSize: 0,
      additions: 0,
      deletions: 0,
      fileHeader: '',
      hunks: [],
    }
  }
  return invoke<FileDiff>('repo_stash_diff_file', {
    path,
    reference,
    filePath,
    isUntracked,
    origPath: origPath ?? null,
    ignoreWhitespace,
  })
}

export async function repoStashRestoreFile(
  path: string,
  reference: string,
  filePath: string,
  isUntracked: boolean,
): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_stash_restore_file', {
    path,
    reference,
    filePath,
    isUntracked,
  })
}

export async function repoWatchStart(path: string): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_watch_start', { path })
}

export async function repoWatchStop(): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_watch_stop')
}

export async function repoAutoFetchSetTargets(
  paths: string[],
  activePath: string | null,
): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_auto_fetch_set_targets', { paths, activePath })
}

export async function repoAutoFetchSetPaused(paused: boolean): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_auto_fetch_set_paused', { paused })
}

export async function repoWorktrees(path: string): Promise<WorktreeInfo[]> {
  if (!isTauriRuntime()) {
    const trimmed = path.trim()
    const name = trimmed.split('/').filter(Boolean).pop() ?? trimmed
    return [
      {
        path: trimmed,
        rawPath: trimmed,
        name,
        agent: 'main',
        head: 'preview',
        shortHead: 'preview',
        branch: 'main',
        isMain: true,
        isDetached: false,
        isBare: false,
        isLocked: false,
        lockReason: null,
        isPrunable: false,
        pruneReason: null,
        exists: true,
        changeCount: 0,
        isDirty: false,
      },
    ]
  }
  return invoke<WorktreeInfo[]>('repo_worktrees', { path })
}

export async function repoWorktreeAdd(
  path: string,
  targetPath: string,
  mode: WorktreeAddMode,
  branchName?: string,
  startPoint?: string,
): Promise<WorktreeInfo> {
  if (!isTauriRuntime()) {
    const trimmed = targetPath.trim()
    const name = trimmed.split('/').filter(Boolean).pop() ?? trimmed
    return {
      path: trimmed,
      rawPath: trimmed,
      name,
      agent: 'linked',
      head: 'preview',
      shortHead: 'preview',
      branch: mode === 'detach' ? null : (branchName ?? null),
      isMain: false,
      isDetached: mode === 'detach',
      isBare: false,
      isLocked: false,
      lockReason: null,
      isPrunable: false,
      pruneReason: null,
      exists: true,
      changeCount: 0,
      isDirty: false,
    }
  }
  return invoke<WorktreeInfo>('repo_worktree_add', {
    path,
    targetPath,
    mode,
    branchName: branchName ?? null,
    startPoint: startPoint ?? null,
  })
}

export async function repoWorktreeRemove(
  path: string,
  worktreePath: string,
  force = false,
  options?: WorktreeRemoveOptions,
): Promise<WorktreeRemoveResult> {
  if (!isTauriRuntime()) {
    return {
      worktreeRemoved: true,
      branchDeleted: false,
      branchName: null,
      branchDeleteError: null,
      freedCacheBytes: 0,
    }
  }
  return invoke<WorktreeRemoveResult>('repo_worktree_remove', {
    path,
    worktreePath,
    force,
    unlockIfLocked: options?.unlockIfLocked ?? null,
    deleteBranch: options?.deleteBranch ?? null,
    forceDeleteBranch: options?.forceDeleteBranch ?? null,
  })
}

export async function repoWorktreeLock(
  path: string,
  worktreePath: string,
  reason?: string | null,
): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_worktree_lock', {
    path,
    worktreePath,
    reason: reason ?? null,
  })
}

export async function repoWorktreeUnlock(path: string, worktreePath: string): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_worktree_unlock', { path, worktreePath })
}

export async function repoWorktreeMergeAndCleanup(params: {
  mainRepoPath: string
  worktreePath: string
  strategy: MergeStrategy
  squashCommitMessage?: string | null
  removeWorktree: boolean
  deleteBranch: boolean
}): Promise<WorktreeMergeCleanupResult> {
  if (!isTauriRuntime()) {
    return {
      mergeResult: {
        action: 'merge',
        summary: '',
        hasConflicts: false,
        conflictedFiles: [],
        pendingCommit: false,
      },
      mainBranch: 'main',
      sourceBranch: '',
      worktreeRemoved: params.removeWorktree,
      branchDeleted: params.deleteBranch,
      branchDeleteError: null,
      freedCacheBytes: 0,
    }
  }
  return invoke<WorktreeMergeCleanupResult>('repo_worktree_merge_and_cleanup', {
    mainRepoPath: params.mainRepoPath,
    worktreePath: params.worktreePath,
    strategy: params.strategy,
    squashCommitMessage: params.squashCommitMessage ?? null,
    removeWorktree: params.removeWorktree,
    deleteBranch: params.deleteBranch,
  })
}

export async function repoWorktreePrune(path: string): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_worktree_prune', { path })
}

export async function repoTags(path: string): Promise<TagInfo[]> {
  if (!isTauriRuntime()) {
    return []
  }
  return invoke<TagInfo[]>('repo_tags', { path })
}

export async function repoCreateTag(
  path: string,
  name: string,
  target?: string,
  message?: string,
  force = false,
): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_create_tag', {
    path,
    name,
    target: target ?? null,
    message: message ?? null,
    force,
  })
}

export async function repoDeleteTag(path: string, name: string): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_delete_tag', { path, name })
}

export async function repoPushTag(
  path: string,
  name: string,
  auth?: RemoteAuthInput | null,
): Promise<SyncResult> {
  if (!isTauriRuntime()) {
    return { action: 'push-tag', summary: '' }
  }
  return invoke<SyncResult>('repo_push_tag', { path, name, auth: auth ?? null })
}

export async function repoPushTags(
  path: string,
  options?: Pick<RepoPushOptions, 'remote' | 'auth'>,
): Promise<SyncResult> {
  if (!isTauriRuntime()) {
    return { action: 'push-tags', summary: '' }
  }
  return invoke<SyncResult>('repo_push_tags', {
    path,
    remote: options?.remote ?? null,
    auth: options?.auth ?? null,
  })
}

export async function repoDeleteRemoteTag(
  path: string,
  name: string,
  auth?: RemoteAuthInput | null,
): Promise<SyncResult> {
  if (!isTauriRuntime()) {
    return { action: 'delete-remote-tag', summary: '' }
  }
  return invoke<SyncResult>('repo_delete_remote_tag', { path, name, auth: auth ?? null })
}

export async function repoCommitDetail(
  path: string,
  hash: string,
): Promise<CommitSummary | null> {
  if (!isTauriRuntime()) {
    return null
  }
  return invoke<CommitSummary | null>('repo_commit_detail', { path, hash })
}

export async function repoRemotes(path: string): Promise<RemoteInfo[]> {
  if (!isTauriRuntime()) {
    return []
  }
  return invoke<RemoteInfo[]>('repo_remotes', { path })
}

export async function repoRemoteAdd(params: {
  path: string
  name: string
  url: string
  pushUrl?: string | null
  fetchAfter?: boolean
  auth?: RemoteAuthInput | null
}): Promise<RemoteInfo> {
  if (!isTauriRuntime()) {
    return {
      name: params.name,
      fetchUrl: params.url,
      pushUrl: params.pushUrl ?? null,
      protocol: params.url.startsWith('http') ? 'https' : 'ssh',
      host: null,
      webUrl: null,
      isDefault: params.name === 'origin',
      trackedBranchCount: 0,
    }
  }
  return invoke<RemoteInfo>('repo_remote_add', {
    path: params.path,
    name: params.name,
    url: params.url,
    pushUrl: params.pushUrl ?? null,
    fetchAfter: params.fetchAfter ?? false,
    auth: params.auth ?? null,
  })
}

export async function repoRemoteUpdate(params: {
  path: string
  oldName: string
  newName: string
  fetchUrl: string
  pushUrl?: string | null
}): Promise<RemoteInfo> {
  if (!isTauriRuntime()) {
    return {
      name: params.newName,
      fetchUrl: params.fetchUrl,
      pushUrl: params.pushUrl ?? null,
      protocol: params.fetchUrl.startsWith('http') ? 'https' : 'ssh',
      host: null,
      webUrl: null,
      isDefault: params.newName === 'origin',
      trackedBranchCount: 0,
    }
  }
  return invoke<RemoteInfo>('repo_remote_update', {
    path: params.path,
    oldName: params.oldName,
    newName: params.newName,
    fetchUrl: params.fetchUrl,
    pushUrl: params.pushUrl ?? null,
  })
}

export async function repoRemoteRemove(path: string, name: string): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('repo_remote_remove', { path, name })
}

export async function repoRemoteProbe(
  url: string,
  repoPath?: string | null,
  auth?: RemoteAuthInput | null,
): Promise<RemoteProbeResult> {
  if (!isTauriRuntime()) {
    return {
      reachable: false,
      defaultBranch: null,
      branches: [],
      latencyMs: 0,
      errorKind: 'network-error',
      errorMessage: t('runtime.browserGitMessage'),
    }
  }
  return invoke<RemoteProbeResult>('repo_remote_probe', {
    url,
    repoPath: repoPath ?? null,
    auth: auth ?? null,
  })
}

export async function repoCloneCheckPath(
  parentDir: string,
  folderName: string,
): Promise<ClonePathCheck> {
  if (!isTauriRuntime()) {
    const cleanDir = parentDir.replace(/[/\\]+$/, '')
    const cleanFolder = folderName.trim()
    return {
      targetPath: cleanDir && cleanFolder ? `${cleanDir}/${cleanFolder}` : '',
      status: cleanDir && cleanFolder ? 'available' : 'invalid',
      existingRepoId: null,
    }
  }
  return invoke<ClonePathCheck>('repo_clone_check_path', { parentDir, folderName })
}

export async function defaultCloneDir(): Promise<string | null> {
  if (!isTauriRuntime()) {
    return null
  }
  return invoke<string | null>('default_clone_dir')
}

export async function repoCloneStart(
  request: CloneRepoRequest,
  auth?: RemoteAuthInput | null,
): Promise<CloneStartResult> {
  if (!isTauriRuntime()) {
    throw new Error(t('runtime.browserGitMessage'))
  }
  return invoke<CloneStartResult>('repo_clone_start', {
    request,
    auth: auth ?? null,
  })
}

export async function repoCloneCancel(taskId: string): Promise<boolean> {
  if (!isTauriRuntime()) {
    return false
  }
  return invoke<boolean>('repo_clone_cancel', { taskId })
}

export type InitPathStatus =
  | 'empty'
  | 'existing-files'
  | 'already-git'
  | 'not-found'
  | 'not-a-dir'
  | 'invalid'

export interface InitPathCheck {
  path: string
  status: InitPathStatus
  fileCount: number
  hasGitignore: boolean
  hasReadme: boolean
  existingRepoId: string | null
}

export type GitignoreTemplateId = 'none' | 'node' | 'rust' | 'python' | 'swift' | 'macos'

export interface RepoInitRequest {
  path: string
  defaultBranch?: string
  gitignoreTemplate?: GitignoreTemplateId
  createReadme?: boolean
  initialCommit?: boolean
  groupId?: string | null
}

export type GitignoreRuleKind = 'file' | 'ext' | 'dir' | 'custom'
export type GitignoreTarget = 'gitignore' | 'exclude'

export interface GitignoreRulePreview {
  kind: GitignoreRuleKind
  pattern: string
  matchCount: number
  matchedFiles: string[]
}

export interface GitignorePreviewResult {
  filePath: string
  isTracked: boolean
  totalUntrackedCount: number
  options: GitignoreRulePreview[]
}

export interface GitignoreUndoSnapshot {
  target: GitignoreTarget
  pattern: string
  existedBefore: boolean
  previousByteLen: number
  appendedText: string
}

export interface GitignoreAppendResult {
  target: GitignoreTarget
  targetDisplayPath: string
  pattern: string
  alreadyPresent: boolean
  snapshot: GitignoreUndoSnapshot
}

export async function repoInitCheckPath(path: string): Promise<InitPathCheck> {
  const trimmed = path.trim()
  if (!isTauriRuntime()) {
    return {
      path: trimmed,
      status: trimmed ? 'empty' : 'invalid',
      fileCount: 0,
      hasGitignore: false,
      hasReadme: false,
      existingRepoId: null,
    }
  }
  return invoke<InitPathCheck>('repo_init_check_path', { path: trimmed })
}

export async function repoInit(request: RepoInitRequest): Promise<RepoRecord> {
  if (!isTauriRuntime()) {
    throw new Error(t('runtime.browserGitMessage'))
  }
  return invoke<RepoRecord>('repo_init', {
    path: request.path,
    defaultBranch: request.defaultBranch ?? 'main',
    gitignoreTemplate: request.gitignoreTemplate ?? 'none',
    createReadme: request.createReadme ?? false,
    initialCommit: request.initialCommit ?? false,
    groupId: request.groupId ?? null,
  })
}

export async function repoGitignorePreview(
  repoPath: string,
  filePath: string,
  customPattern?: string | null,
): Promise<GitignorePreviewResult> {
  if (!isTauriRuntime()) {
    return {
      filePath,
      isTracked: false,
      totalUntrackedCount: 0,
      options: [],
    }
  }
  return invoke<GitignorePreviewResult>('repo_gitignore_preview', {
    repoPath,
    filePath,
    customPattern: customPattern ?? null,
  })
}

export async function repoGitignoreAppend(
  repoPath: string,
  pattern: string,
  target: GitignoreTarget,
): Promise<GitignoreAppendResult> {
  if (!isTauriRuntime()) {
    throw new Error(t('runtime.browserGitMessage'))
  }
  return invoke<GitignoreAppendResult>('repo_gitignore_append', {
    repoPath,
    pattern,
    target,
  })
}

export async function repoGitignoreUndo(
  repoPath: string,
  snapshot: GitignoreUndoSnapshot,
): Promise<void> {
  if (!isTauriRuntime()) {
    throw new Error(t('runtime.browserGitMessage'))
  }
  await invoke<void>('repo_gitignore_undo', {
    repoPath,
    snapshot,
  })
}

export async function onCloneProgress(
  handler: (payload: CloneProgressEvent) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return () => {}
  }
  return listen<CloneProgressEvent>('monogit://clone-progress', (event) => {
    handler(event.payload)
  })
}

export async function onRepoChanged(
  handler: (payload: RepoChangedEvent) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return () => {}
  }
  return listen<RepoChangedEvent>('monogit://repo-changed', (event) => {
    handler(event.payload)
  })
}

export async function onAutoFetchUpdated(
  handler: (payload: AutoFetchUpdatedEvent) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return () => {}
  }
  return listen<AutoFetchUpdatedEvent>('monogit://auto-fetch-updated', (event) => {
    handler(event.payload)
  })
}

export async function onOpenSettings(handler: () => void): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return () => {}
  }
  return listen('monogit://open-settings', () => {
    handler()
  })
}

export async function onFlushDrafts(handler: () => void): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return () => {}
  }
  return listen('monogit://flush-drafts', () => {
    handler()
  })
}

export async function onRunEvent(
  handler: (payload: RunEventPayload) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return () => {}
  }
  return listen<RunEventPayload>('monogit://run-event', (event) => {
    handler(event.payload)
  })
}

export async function openDirectoryDialog(
  title?: string,
  defaultPath?: string | null,
): Promise<string | null> {
  if (!isTauriRuntime()) {
    return null
  }
  const selected = await openDialog({
    directory: true,
    multiple: false,
    title: title ?? t('dialog.chooseRepoTitle'),
    ...(defaultPath ? { defaultPath } : {}),
  })
  return typeof selected === 'string' ? selected : null
}

export async function openPlistFileDialog(title?: string): Promise<string | null> {
  if (!isTauriRuntime()) {
    return null
  }
  const selected = await openDialog({
    directory: false,
    multiple: false,
    title: title ?? t('overview.import.choosePlistTitle'),
    filters: [{ name: 'SourceTree Bookmarks', extensions: ['plist'] }],
  })
  return typeof selected === 'string' ? selected : null
}

export async function openPatchFileDialog(title?: string): Promise<string | null> {
  if (!isTauriRuntime()) {
    return null
  }
  const selected = await openDialog({
    directory: false,
    multiple: false,
    title: title ?? t('patch.chooseFileTitle'),
    filters: [{ name: 'Patch', extensions: ['patch', 'diff'] }],
  })
  return typeof selected === 'string' ? selected : null
}

export async function savePatchFileDialog(
  defaultName: string,
  title?: string,
): Promise<string | null> {
  if (!isTauriRuntime()) {
    return null
  }
  const selected = await saveDialog({
    defaultPath: defaultName,
    title: title ?? t('patch.saveFileTitle'),
    filters: [{ name: 'Patch', extensions: ['patch', 'diff'] }],
  })
  return typeof selected === 'string' ? selected : null
}

export async function revealInFileManager(path: string): Promise<void> {
  if (!isTauriRuntime()) return
  await revealItemInDir(path)
}

export async function openExternalUrl(url: string): Promise<void> {
  const trimmed = url.trim()
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new Error(t('error.actionFailed'))
  }
  if (isTauriRuntime()) {
    await openUrl(trimmed)
    return
  }
  if (typeof window !== 'undefined') {
    window.open(trimmed, '_blank', 'noopener,noreferrer')
  }
}

export async function readClipboardText(): Promise<string | null> {
  try {
    if (isTauriRuntime()) {
      const value = await readClipboardTextPlugin()
      return typeof value === 'string' ? value : null
    }
    if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
      return await navigator.clipboard.readText()
    }
    return null
  } catch {
    return null
  }
}

export async function copyText(text: string): Promise<void> {
  if (isTauriRuntime()) {
    await writeClipboardText(text)
    return
  }
  if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
    throw new Error(t('error.actionFailed'))
  }
  await navigator.clipboard.writeText(text)
}

export interface DropNewRepoCandidate {
  path: string
  name: string
  headLabel: string | null
}

export interface DropExistingRepoMatch {
  path: string
  repoId: string
  name: string
}

export interface DropNonGitDir {
  path: string
  name: string
}

export interface ClassifiedDropResult {
  newRepos: DropNewRepoCandidate[]
  existingRepos: DropExistingRepoMatch[]
  nonGitDirs: DropNonGitDir[]
  ignoredFiles: string[]
}

export interface CliToolStatus {
  installed: boolean
  installPath: string | null
  managedByMonogit: boolean
  inPath: boolean
  appExecutable: string
  recommendedPath: string
  userFallbackPath: string
  pathExportHint: string | null
}

export interface CliInstallResult {
  status: CliToolStatus
  permissionDenied: boolean
  message: string
}

export type WebviewDragDropPayload = DragDropEvent

export async function repoClassifyPaths(paths: string[]): Promise<ClassifiedDropResult> {
  if (!isTauriRuntime()) {
    return { newRepos: [], existingRepos: [], nonGitDirs: [], ignoredFiles: [] }
  }
  return invoke<ClassifiedDropResult>('repo_classify_paths', { paths })
}

export async function takePendingCliPaths(): Promise<string[]> {
  if (!isTauriRuntime()) return []
  return invoke<string[]>('take_pending_cli_paths')
}

export async function cliToolStatus(): Promise<CliToolStatus> {
  if (!isTauriRuntime()) {
    return {
      installed: false,
      installPath: null,
      managedByMonogit: false,
      inPath: false,
      appExecutable: '',
      recommendedPath: '/usr/local/bin/monogit',
      userFallbackPath: '~/.local/bin/monogit',
      pathExportHint: null,
    }
  }
  return invoke<CliToolStatus>('cli_tool_status')
}

export async function cliToolInstall(preferUserDir = false): Promise<CliInstallResult> {
  if (!isTauriRuntime()) {
    throw new Error(t('error.actionFailed'))
  }
  return invoke<CliInstallResult>('cli_tool_install', { preferUserDir })
}

export async function cliToolUninstall(): Promise<CliToolStatus> {
  if (!isTauriRuntime()) {
    throw new Error(t('error.actionFailed'))
  }
  return invoke<CliToolStatus>('cli_tool_uninstall')
}

export function onCliOpenPaths(handler: (paths: string[]) => void): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return Promise.resolve(() => {})
  }
  return listen<string[]>('monogit://cli-open-paths', (event) => {
    handler(Array.isArray(event.payload) ? event.payload : [])
  })
}

export function onWebviewDragDrop(
  handler: (event: WebviewDragDropPayload) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return Promise.resolve(() => {})
  }
  return getCurrentWebview().onDragDropEvent((event) => {
    handler(event.payload)
  })
}

export interface UpdateReleaseNotes {
  added: string[]
  improved: string[]
  fixed: string[]
  raw: string
}

export interface UpdateCheckResult {
  available: boolean
  currentVersion: string
  latestVersion: string
  publishedAt: string | null
  releaseUrl: string
  downloadUrl: string | null
  assetName: string | null
  assetSize: number | null
  mode: 'plugin' | 'github-dmg' | string
  notes: UpdateReleaseNotes
}

export interface UpdateDownloadProgress {
  downloadedBytes: number
  totalBytes: number | null
  percent: number | null
  phase: 'downloading' | 'verifying' | 'ready' | 'cancelled' | string
}

export interface UpdateInstallResult {
  mode: 'plugin' | 'github-dmg' | string
  relaunched: boolean
  openedInstallerPath: string | null
}

export async function appCheckUpdate(): Promise<UpdateCheckResult> {
  if (!isTauriRuntime()) {
    return {
      available: false,
      currentVersion: '0.5.2',
      latestVersion: '0.5.2',
      publishedAt: null,
      releaseUrl: 'https://github.com/lukepengdev/MonoGit/releases',
      downloadUrl: null,
      assetName: null,
      assetSize: null,
      mode: 'github-dmg',
      notes: { added: [], improved: [], fixed: [], raw: '' },
    }
  }
  return invoke<UpdateCheckResult>('app_check_update')
}

export async function appDownloadUpdate(): Promise<UpdateDownloadProgress> {
  if (!isTauriRuntime()) {
    throw new Error(t('error.actionFailed'))
  }
  return invoke<UpdateDownloadProgress>('app_download_update')
}

export async function appCancelUpdateDownload(): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('app_cancel_update_download')
}

export async function appInstallAndRelaunch(): Promise<UpdateInstallResult> {
  if (!isTauriRuntime()) {
    throw new Error(t('error.actionFailed'))
  }
  return invoke<UpdateInstallResult>('app_install_and_relaunch')
}

export function onUpdateProgress(
  handler: (progress: UpdateDownloadProgress) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return Promise.resolve(() => {})
  }
  return listen<UpdateDownloadProgress>('monogit://update-progress', (event) => {
    handler(event.payload)
  })
}

export function onOpenUpdater(handler: () => void): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return Promise.resolve(() => {})
  }
  return listen('monogit://open-updater', () => {
    handler()
  })
}

const ERR_TAG_REGEX = /^\[\[MONOGIT_ERR:([a-z-]+)\]\]([\s\S]*)$/
const REPO_ERR_TAG_REGEX = /^\[\[MONOGIT_REPO_ERR:([a-z-]+)\]\]([\s\S]*)$/
const COMMIT_ERR_TAG_REGEX = /^\[\[MONOGIT_COMMIT_ERR:([\s\S]+)\]\]$/

function extractRawInvokeMessage(err: unknown): string | null {
  if (typeof err === 'string' && err.trim().length > 0) return err
  if (err instanceof Error && err.message.trim().length > 0) return err.message
  if (typeof err === 'object' && err !== null && 'message' in err) {
    const message = (err as { message?: unknown }).message
    if (typeof message === 'string' && message.trim().length > 0) return message
  }
  return null
}

/** 解析提交/Hook 结构化错误输出 */
export function parseCommitInvokeError(err: unknown): CommitErrorPayload | null {
  const raw = extractRawInvokeMessage(err)
  if (!raw) return null
  const match = raw.match(COMMIT_ERR_TAG_REGEX)
  if (!match) return null
  try {
    const parsed = JSON.parse(match[1]) as Partial<CommitErrorPayload>
    if (typeof parsed.summary !== 'string') return null
    return {
      exitCode: typeof parsed.exitCode === 'number' ? parsed.exitCode : null,
      summary: parsed.summary,
      stdout: typeof parsed.stdout === 'string' ? parsed.stdout : '',
      stderr: typeof parsed.stderr === 'string' ? parsed.stderr : '',
      isHookError: Boolean(parsed.isHookError),
      canBypassWithNoVerify: Boolean(parsed.canBypassWithNoVerify),
    }
  } catch {
    return null
  }
}

/** 解析本地仓库路径/有效性结构化错误（missing / not-git / other） */
export function parseRepoInvokeError(err: unknown): {
  kind: RepoErrorKind | null
  message: string
} {
  const raw = extractRawInvokeMessage(err)
  if (!raw) {
    return { kind: null, message: t('error.actionFailed') }
  }
  const match = raw.match(REPO_ERR_TAG_REGEX)
  if (match) {
    const tag = match[1]
    const kind: RepoErrorKind | null =
      tag === 'missing' || tag === 'not-git' || tag === 'other' ? tag : null
    const body = match[2].trim() || t('error.actionFailed')
    return { kind, message: body }
  }
  return { kind: null, message: raw }
}

/** 解析远端调用错误，剥离结构化错误标签前缀并提取错误类型 */
export function parseRemoteInvokeError(err: unknown): {
  kind: RemoteErrorKind | null
  message: string
} {
  const commitDetail = parseCommitInvokeError(err)
  if (commitDetail) {
    return { kind: null, message: commitDetail.summary }
  }
  const raw = extractRawInvokeMessage(err)
  if (!raw) {
    return { kind: null, message: t('error.actionFailed') }
  }
  const repoMatch = raw.match(REPO_ERR_TAG_REGEX)
  if (repoMatch) {
    return { kind: null, message: repoMatch[2].trim() || t('error.actionFailed') }
  }
  const match = raw.match(ERR_TAG_REGEX)
  if (match) {
    const kind = match[1] as RemoteErrorKind
    const body = match[2].trim() || t('error.actionFailed')
    return { kind, message: body }
  }
  return { kind: null, message: raw }
}

/** 统一提取 Tauri/JS 异常的可读文案 */
export function formatInvokeError(err: unknown): string {
  return parseRemoteInvokeError(err).message
}
