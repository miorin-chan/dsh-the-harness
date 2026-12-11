/**
 * Pure wire contracts shared by the Host companion, HTTP/SSE routes,
 * built-in ACP bridge, and Web Client inspector/settings views.
 *
 * Kept strictly free of Node runtime imports and `@deepseek-ai/*` value imports
 * so browser bundles and unbundled `lib/*.js` stay dependency-free.
 *
 * @module @miorin/dsh-the-harness/protocol
 */

export const HARNESS_API_PREFIX = '/api/the-harness'
export const HARNESS_SETTINGS_PATH = `${HARNESS_API_PREFIX}/settings`
export const HARNESS_STATUS_PATH = `${HARNESS_API_PREFIX}/status`
export const HARNESS_INSPECTOR_PATH = `${HARNESS_API_PREFIX}/inspector`
export const HARNESS_DRY_RUN_PATH = `${HARNESS_API_PREFIX}/dry-run`
export const HARNESS_GOVERNANCE_PATH = `${HARNESS_API_PREFIX}/governance`
export const HARNESS_EVENTS_PATH = `${HARNESS_API_PREFIX}/events`

export const DEFAULT_PROFILE_IDS: readonly string[] = ['the-harness', 'harness']
export const DEFAULT_POLL_INTERVAL_MS = 5_000
export const MIN_POLL_INTERVAL_MS = 1_000
export const MAX_POLL_INTERVAL_MS = 60_000
export const DEFAULT_START_GUIDANCE = 'python3 -m harness.host.server'

/** Effective runtime settings persisted in the `the_harness_settings` storage domain. */
export interface HarnessCompanionSettings {
  readonly harnessCommand: string
  readonly profileIds: readonly string[]
  readonly wakeBridgeEnabled: boolean
  readonly pollIntervalMs: number
  readonly hasOverrides: boolean
}

/** Partial patch accepted by `POST /api/the-harness/settings`. */
export interface HarnessCompanionSettingsPatch {
  readonly reset?: boolean
  readonly harnessCommand?: string | null
  readonly profileIds?: readonly string[] | null
  readonly wakeBridgeEnabled?: boolean | null
  readonly pollIntervalMs?: number | null
}

export type HarnessDaemonCompatibility = 'compatible' | 'degraded' | 'offline' | 'incompatible'

export interface HarnessCliStatus {
  readonly available: boolean
  readonly command: string
  readonly version?: string
  readonly error?: string
}

export interface HarnessDaemonStatus {
  readonly online: boolean
  readonly compatibility: HarnessDaemonCompatibility
  readonly url?: string
  readonly pid?: number
  readonly version?: string
  readonly openSessions?: number
  readonly running?: boolean
  readonly idleSeconds?: number
  readonly packages?: readonly string[]
  readonly error?: string
  readonly startGuidance: string
}

export interface HarnessLinkedConversation {
  readonly id: string
  readonly title: string
  readonly profileId: string
  readonly cwd: string
  readonly acpSessionId?: string
  readonly status: string
  readonly live: boolean
}

export interface HarnessSecurityNotice {
  readonly osSandboxed: false
  readonly autoPackageInstallPossible: true
  readonly desktopScreenshotsInTrace: true
}

export interface HarnessHostStatus {
  readonly cli: HarnessCliStatus
  readonly daemon: HarnessDaemonStatus
  readonly bridge: {
    readonly acpCompanionConnected: boolean
    readonly wakeBridgeEnabled: boolean
    readonly bridgeScriptPath: string
    readonly profileSnippetYaml: string
    readonly matchedConversations: readonly HarnessLinkedConversation[]
  }
  readonly securityNotice: HarnessSecurityNotice
}

export type HarnessNodeKind = 'selector' | 'sequence' | 'parallel' | 'decorator' | 'reflex' | 'leaf'
export type HarnessEvidenceGrade = 'provisional' | 'replayed' | 'validated' | 'live'
export type HarnessDataSource = 'session-host' | 'workspace-tree' | 'library' | 'extension'

export interface HarnessNodeCdl {
  readonly achieves?: string
  readonly check?: string
}

export interface HarnessTreeNodeView {
  readonly id: string
  readonly path: string
  readonly name: string
  readonly kind: HarnessNodeKind
  readonly when: string
  readonly action: string
  readonly about?: string
  readonly started: boolean
  readonly holds?: boolean
  readonly running?: boolean
  readonly triggeredCount: number
  readonly absorbedCount: number
  readonly wakeCount: number
  readonly failedCount: number
  readonly evidence: HarnessEvidenceGrade
  readonly source: HarnessDataSource
  readonly cdl?: HarnessNodeCdl
  readonly children: readonly HarnessTreeNodeView[]
}

export interface HarnessBlackboardEntry {
  readonly key: string
  readonly value: unknown
  readonly source: 'trace' | 'library' | 'extension' | 'workspace'
  readonly updatedAt?: number
}

export interface HarnessWakeEventSummary {
  readonly at: number
  readonly conversationId?: string
  readonly trigger?: string
  readonly summary: string
}

export interface HarnessBlackboardView {
  readonly entries: readonly HarnessBlackboardEntry[]
  readonly recentWakes: readonly HarnessWakeEventSummary[]
  readonly activeWorkers: readonly string[]
}

export interface HarnessPolicyCandidateView {
  readonly id: string
  readonly name: string
  readonly section: 'reactive' | 'skills' | 'notes' | 'memory' | 'tree'
  readonly evidence: 'candidate' | 'provisional' | 'replayed' | 'validated'
  readonly replayPrecision?: number
  readonly testRuns?: number
  readonly uses?: number
  readonly filePath: string
  readonly summary: string
  readonly previewDiff?: string
}

export interface HarnessInspectorSnapshot {
  readonly status: HarnessHostStatus
  readonly tree: readonly HarnessTreeNodeView[]
  readonly stats: {
    readonly totalNodes: number
    readonly absorbedZeroToken: number
    readonly modelWakes: number
  }
  readonly blackboard: HarnessBlackboardView
  readonly libraryEntries: readonly HarnessPolicyCandidateView[]
  readonly candidates: readonly HarnessPolicyCandidateView[]
  readonly treeSourceLabel: string
  readonly activeRunId?: string
  readonly cwd?: string
}

export type HarnessTreeActionKind = 'nothing' | 'inject' | 'skill' | 'wake' | 'stop' | 'remind'

export interface HarnessDryRunRequest {
  readonly cwd?: string
  readonly conversationId?: string
  readonly runId?: string
  readonly event: string
  readonly facts: Readonly<Record<string, unknown>>
}

export interface HarnessDryRunResult {
  readonly ok: true
  readonly engine: 'upstream-cli' | 'reflex-evaluator' | 'workspace-tree'
  readonly matchedPath: readonly string[]
  readonly visitedIds: readonly string[]
  readonly action: {
    readonly kind: HarnessTreeActionKind
    readonly detail: string
  }
  readonly wouldWakeModel: boolean
  readonly explanation: string
}

export type HarnessGovernanceRequest =
  | { readonly action: 'setWakeBridge'; readonly enabled: boolean }
  | { readonly action: 'promoteCandidate'; readonly cwd: string; readonly candidateId: string }
  | { readonly action: 'rejectCandidate'; readonly cwd: string; readonly candidateId: string }

export interface HarnessGovernanceResult {
  readonly ok: true
  readonly action: HarnessGovernanceRequest['action']
  readonly message: string
  readonly wakeBridgeEnabled?: boolean
}
