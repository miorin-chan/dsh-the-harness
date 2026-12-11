/**
 * Host-side companion coordinator bridging `@miorin/dsh-acp-agents` (`acpSessions`)
 * with the local `the-harness` Session Host and workspace behavior-tree assets.
 *
 * Responsibilities:
 * 1. Subscribe to `acpSessions.onExtension(profileId, ...)` to keep an in-memory
 *    reflex/blackboard cache without touching the persisted ACP transcript.
 * 2. Monitor Session Host SSE streams for matching detached/hibernated ACP
 *    conversations when `wakeBridgeEnabled` is on, bridging background wakes
 *    via `beginAutonomousTurn` -> `pushAutonomousUpdate` -> `finishAutonomousTurn`.
 * 3. Assemble `HarnessHostStatus`, `HarnessInspectorSnapshot`, and zero-side-effect
 *    `HarnessDryRunResult` payloads for the authenticated `/api/the-harness/*` routes.
 * 4. Strictly never start orphan daemons or stop an external Session Host on dispose.
 *
 * @module @miorin/dsh-the-harness/companion-bridge
 */

import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AcpExtensionEvent, AcpSessionsService } from '@miorin/dsh-acp-agents/companion'
import type { HarnessAdapter, HarnessTraceRecord, ParsedHostAddress } from './harness-adapter.js'
import {
  type HarnessBlackboardEntry,
  type HarnessDryRunRequest,
  type HarnessDryRunResult,
  type HarnessHostStatus,
  type HarnessInspectorSnapshot,
  type HarnessLinkedConversation,
  type HarnessPolicyCandidateView,
  type HarnessWakeEventSummary,
} from './protocol.js'
import type { HarnessSettingsStore } from './settings-store.js'
import { buildTreeBundle, runDryRunEvaluation } from './tree-inspector.js'

const MAX_BLACKBOARD_ENTRIES = 64
const MAX_RECENT_WAKES = 20

interface ExtensionCache {
  digest?: Record<string, string>
  blackboard: HarnessBlackboardEntry[]
  recentWakes: HarnessWakeEventSummary[]
}

interface WatchedStream {
  readonly runId: string
  readonly abort: AbortController
  activeTurnId?: string
  lastSeq: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function buildProfileSnippetYaml(bridgeScriptPath: string): string {
  return [
    '- id: the-harness',
    '  label: The Harness',
    '  command: node',
    `  args: ['${bridgeScriptPath}']`,
    '  idleTimeoutMs: 0',
    '  teardownMode: detach',
    '  permission: reject',
    '  sessionPermission: ask',
  ].join('\n')
}

export class HarnessCompanionBridge {
  private acpSessions: AcpSessionsService | undefined
  private acpUnsubs: (() => void)[] = []
  private readonly extCaches = new Map<string, ExtensionCache>()
  private readonly streams = new Map<string, WatchedStream>()
  private readonly subscribers = new Set<() => void>()
  private readonly settingsUnsub: () => void
  private pollTimer: ReturnType<typeof setInterval> | undefined
  private disposed = false
  private readonly bridgeScriptPath: string

  constructor(
    private readonly adapter: HarnessAdapter,
    private readonly settings: HarnessSettingsStore,
    options?: {
      readonly bridgeScriptPath?: string
      readonly defaultCwd?: () => string
    },
  ) {
    const here = dirname(fileURLToPath(import.meta.url))
    this.bridgeScriptPath = options?.bridgeScriptPath ?? resolve(join(here, 'acp-bridge.js'))
    this.defaultCwd = options?.defaultCwd
    this.settingsUnsub = this.settings.subscribe(() => {
      if (this.disposed) return
      this.resubscribeAcp()
      this.reconcilePollTimer()
      void this.reconcileWakeStreams()
      this.emitChange()
    })
  }

  private readonly defaultCwd?: () => string

  /** Subscribe to companion state changes (for SSE `/api/the-harness/events`). */
  subscribe(listener: () => void): () => void {
    this.subscribers.add(listener)
    return () => {
      this.subscribers.delete(listener)
    }
  }

  /** Attach the optional Host `acpSessions` service from `@miorin/dsh-acp-agents`. */
  attachAcpSessions(service: AcpSessionsService): () => void {
    if (this.disposed) return () => {}
    this.detachAcpSessions()
    this.acpSessions = service
    this.resubscribeAcp()
    this.reconcilePollTimer()
    void this.reconcileWakeStreams()
    this.emitChange()
    return () => {
      if (this.acpSessions === service) {
        this.detachAcpSessions()
        this.emitChange()
      }
    }
  }

  /** Cleanly release timers, SSE clients, and ACP subscriptions without stopping external Session Host. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.settingsUnsub()
    this.detachAcpSessions()
    this.stopAllStreams()
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer)
      this.pollTimer = undefined
    }
    this.extCaches.clear()
    this.subscribers.clear()
  }

  /** Build live status snapshot (CLI, Session Host daemon, linked ACP sessions, setup snippet). */
  async getStatus(): Promise<HarnessHostStatus> {
    const [cli, daemonProbe] = await Promise.all([
      this.adapter.probeCli(),
      this.adapter.probeDaemon(),
    ])
    const matched = this.listMatchedConversations()
    return {
      cli,
      daemon: daemonProbe.status,
      bridge: {
        acpCompanionConnected: this.acpSessions !== undefined,
        wakeBridgeEnabled: this.settings.wakeBridgeEnabled(),
        bridgeScriptPath: this.bridgeScriptPath,
        profileSnippetYaml: buildProfileSnippetYaml(this.bridgeScriptPath),
        matchedConversations: matched,
      },
      securityNotice: {
        osSandboxed: false,
        autoPackageInstallPossible: true,
        desktopScreenshotsInTrace: true,
      },
    }
  }

  /** Build the complete 4-section inspector snapshot for a conversation, run, or workspace directory. */
  async getInspectorSnapshot(query: {
    readonly cwd?: string
    readonly conversationId?: string
    readonly runId?: string
  } = {}): Promise<HarnessInspectorSnapshot> {
    const [cli, daemonProbe] = await Promise.all([
      this.adapter.probeCli(),
      this.adapter.probeDaemon(),
    ])
    const matched = this.listMatchedConversations()
    const linked = query.conversationId
      ? matched.find(c => c.id === query.conversationId) ?? this.conversationSummary(query.conversationId)
      : matched[0]
    const resolvedCwd = query.cwd?.trim() || linked?.cwd || this.defaultCwd?.()
    const resolvedRunId = query.runId?.trim() || linked?.acpSessionId

    let traceRecords: readonly HarnessTraceRecord[] = []
    let daemonStatus = daemonProbe.status
    if (daemonProbe.status.online && daemonProbe.address !== undefined && resolvedRunId !== undefined) {
      const ev = await this.adapter.fetchRunEvents(resolvedRunId, -1, daemonProbe.address)
      traceRecords = ev.records
      if (ev.degraded !== undefined && daemonStatus.compatibility === 'compatible') {
        daemonStatus = {
          ...daemonStatus,
          compatibility: 'degraded',
          error: ev.degraded,
        }
      }
    }

    const libraries = await this.adapter.readLibraries(resolvedRunId, daemonProbe.address)
    const ext = linked ? this.extCaches.get(linked.id) : undefined
    const bundle = buildTreeBundle({
      traceRecords,
      ...ext?.digest === undefined ? {} : { extensionDigest: ext.digest },
      ...ext === undefined ? {} : { extensionBlackboard: ext.blackboard, extensionWakes: ext.recentWakes },
      libraries,
      cwd: resolvedCwd,
    })

    const libraryEntries: HarnessPolicyCandidateView[] = []
    const candidates: HarnessPolicyCandidateView[] = [...bundle.workspaceCandidates]
    for (const entry of libraries) {
      const view: HarnessPolicyCandidateView = {
        id: `${entry.library}:${entry.section}:${entry.name}`,
        name: entry.name,
        section: entry.section,
        evidence: entry.evidence,
        ...entry.testRuns === undefined ? {} : { testRuns: entry.testRuns },
        ...entry.uses === undefined ? {} : { uses: entry.uses },
        filePath: entry.filePath,
        summary: entry.summary,
        ...entry.contentPreview === undefined ? {} : { previewDiff: entry.contentPreview },
      }
      if (entry.evidence === 'candidate') candidates.push(view)
      else libraryEntries.push(view)
    }

    const status: HarnessHostStatus = {
      cli,
      daemon: daemonStatus,
      bridge: {
        acpCompanionConnected: this.acpSessions !== undefined,
        wakeBridgeEnabled: this.settings.wakeBridgeEnabled(),
        bridgeScriptPath: this.bridgeScriptPath,
        profileSnippetYaml: buildProfileSnippetYaml(this.bridgeScriptPath),
        matchedConversations: matched,
      },
      securityNotice: {
        osSandboxed: false,
        autoPackageInstallPossible: true,
        desktopScreenshotsInTrace: true,
      },
    }

    return {
      status,
      tree: bundle.nodes,
      stats: {
        totalNodes: countNodes(bundle.nodes),
        absorbedZeroToken: bundle.absorbedZeroToken,
        modelWakes: bundle.modelWakes,
      },
      blackboard: {
        entries: bundle.blackboardEntries,
        recentWakes: bundle.recentWakes,
        activeWorkers: bundle.activeWorkers,
      },
      libraryEntries,
      candidates,
      treeSourceLabel: bundle.sourceLabel,
      ...resolvedRunId === undefined ? {} : { activeRunId: resolvedRunId },
      ...resolvedCwd === undefined ? {} : { cwd: resolvedCwd },
    }
  }

  /** Execute a 0-Token, zero-side-effect Dry-Run against the resolved tree bundle. */
  async runDryRun(request: HarnessDryRunRequest): Promise<HarnessDryRunResult> {
    const matched = this.listMatchedConversations()
    const linked = request.conversationId
      ? matched.find(c => c.id === request.conversationId) ?? this.conversationSummary(request.conversationId)
      : matched[0]
    const resolvedCwd = request.cwd?.trim() || linked?.cwd || this.defaultCwd?.()
    const resolvedRunId = request.runId?.trim() || linked?.acpSessionId

    const daemonProbe = await this.adapter.probeDaemon()
    let traceRecords: readonly HarnessTraceRecord[] = []
    if (daemonProbe.status.online && daemonProbe.address !== undefined && resolvedRunId !== undefined) {
      const ev = await this.adapter.fetchRunEvents(resolvedRunId, -1, daemonProbe.address)
      traceRecords = ev.records
    }
    const libraries = await this.adapter.readLibraries(resolvedRunId, daemonProbe.address)
    const ext = linked ? this.extCaches.get(linked.id) : undefined
    const bundle = buildTreeBundle({
      traceRecords,
      ...ext?.digest === undefined ? {} : { extensionDigest: ext.digest },
      libraries,
      cwd: resolvedCwd,
    })
    return runDryRunEvaluation(bundle, request)
  }

  /** Force a reconciliation pass of Session Host SSE wake streams (also exposed for deterministic tests). */
  async reconcileWakeStreams(): Promise<void> {
    if (this.disposed) return
    if (this.acpSessions === undefined || !this.settings.wakeBridgeEnabled()) {
      this.stopAllStreams()
      return
    }
    const probe = await this.adapter.probeDaemon()
    if (!probe.status.online || probe.address === undefined) {
      this.stopAllStreams()
      return
    }

    const targets = new Map<string, { readonly conversationId: string; readonly runId: string }>()
    for (const conv of this.listMatchedConversations()) {
      // Only watch detached/hibernated conversations with an existing Session Host `acpSessionId`;
      // live stdio-bridged sessions stream autonomous turns directly through `lib/acp-bridge.js`.
      if (!conv.live && conv.acpSessionId !== undefined && conv.acpSessionId !== '') {
        targets.set(conv.id, { conversationId: conv.id, runId: conv.acpSessionId })
      }
    }

    for (const [convId, stream] of [...this.streams]) {
      const target = targets.get(convId)
      if (target === undefined || target.runId !== stream.runId) {
        stream.abort.abort()
        this.streams.delete(convId)
      }
    }

    for (const [convId, target] of targets) {
      if (this.streams.has(convId)) continue
      await this.startWakeStream(convId, target.runId, probe.address)
    }
  }

  private async startWakeStream(conversationId: string, runId: string, address: ParsedHostAddress): Promise<void> {
    const existing = await this.adapter.fetchRunEvents(runId, -1, address)
    const initialSeq = existing.records.reduce((max, rec) => Math.max(max, rec.seq), -1)
    if (this.disposed || this.streams.has(conversationId)) return

    const abort = new AbortController()
    const state: WatchedStream = { runId, abort, lastSeq: initialSeq }
    this.streams.set(conversationId, state)

    this.adapter.openRunStream(
      runId,
      initialSeq,
      {
        onRecord: record => {
          this.handleStreamWakeRecord(conversationId, state, record, address)
        },
        onEnd: () => {
          if (state.activeTurnId !== undefined && this.acpSessions !== undefined) {
            const turnId = state.activeTurnId
            state.activeTurnId = undefined
            void this.acpSessions.finishAutonomousTurn(conversationId, turnId, { stopReason: 'end_turn' }).catch(() => {})
          }
          if (this.streams.get(conversationId) === state) this.streams.delete(conversationId)
        },
        onError: () => {
          if (state.activeTurnId !== undefined && this.acpSessions !== undefined) {
            const turnId = state.activeTurnId
            state.activeTurnId = undefined
            void this.acpSessions.finishAutonomousTurn(conversationId, turnId, {
              error: 'Lost connection to The Harness Session Host stream',
            }).catch(() => {})
          }
          if (this.streams.get(conversationId) === state) this.streams.delete(conversationId)
        },
      },
      abort.signal,
      address,
    )
  }

  private handleStreamWakeRecord(
    conversationId: string,
    state: WatchedStream,
    record: HarnessTraceRecord,
    address: ParsedHostAddress,
  ): void {
    if (this.disposed || !this.settings.wakeBridgeEnabled() || this.acpSessions === undefined) return
    if (typeof record.seq === 'number' && record.seq > state.lastSeq) state.lastSeq = record.seq

    const kind = typeof record.event === 'string'
      ? record.event
      : typeof record.kind === 'string'
        ? record.kind
        : ''
    const note = typeof record.note === 'string' ? record.note : typeof record.name === 'string' ? record.name : ''

    if ((kind === 'note' || note === 'reflexes') && isRecord(record.nodes)) {
      this.recordExtensionDigest(conversationId, record.nodes)
      this.emitChange()
      return
    }

    const ensureTurn = (trigger: string | undefined, summary: string): string | undefined => {
      if (state.activeTurnId !== undefined) return state.activeTurnId
      if (this.acpSessions === undefined) return undefined
      try {
        const turnId = this.acpSessions.beginAutonomousTurn(conversationId, {
          source: 'the-harness:bt',
          ...trigger === undefined ? {} : { trigger },
          summary,
          onCancel: () => {
            void this.adapter.postConversationAction('cancel', { run: state.runId }, address).catch(() => {})
          },
        })
        state.activeTurnId = turnId
        this.recordWakeSummary(conversationId, trigger, summary)
        this.emitChange()
        return turnId
      } catch {
        return undefined
      }
    }

    if (kind === 'REFLEX_FAILED' || kind === 'REACTIVE_FAULT') {
      const trigger = typeof record.source === 'string' ? record.source : kind
      const summary = typeof record.text === 'string' && record.text.trim() !== ''
        ? record.text.trim()
        : `Behavior tree escalated (${trigger})`
      ensureTurn(trigger, summary)
      return
    }

    if (kind === 'model_reply' || kind === 'agent_message' || kind === 'finish') {
      const pres = isRecord(record.presentation) ? record.presentation : undefined
      const turnId = ensureTurn(
        typeof record.trigger === 'string' ? record.trigger : undefined,
        typeof record.summary === 'string' && record.summary.trim() !== ''
          ? record.summary.trim()
          : 'Autonomous wake from The Harness Session Host',
      )
      if (turnId === undefined) return
      const thought = typeof pres?.thought === 'string' ? pres.thought.trim() : ''
      if (thought !== '') {
        try {
          this.acpSessions.pushAutonomousUpdate(conversationId, turnId, {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: thought },
          })
        } catch {
          // Turn may have been cancelled by the user.
        }
      }
      const body = typeof pres?.body === 'string' && pres.body.trim() !== ''
        ? pres.body
        : typeof record.text === 'string'
          ? record.text
          : ''
      if (body !== '') {
        try {
          this.acpSessions.pushAutonomousUpdate(conversationId, turnId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: body },
          })
        } catch {
          // Turn may have been cancelled by the user.
        }
      }
      if (kind === 'finish' || pres?.kind === 'finish') {
        state.activeTurnId = undefined
        void this.acpSessions.finishAutonomousTurn(conversationId, turnId, { stopReason: 'end_turn' }).catch(() => {})
        this.emitChange()
      }
      return
    }

    if (kind === 'program_started' || kind === 'program_finished' || kind === 'verify') {
      const turnId = state.activeTurnId
      if (turnId === undefined) return
      const callId = typeof record.program === 'string' ? record.program : `prog-${String(record.seq)}`
      const done = kind === 'program_finished' || kind === 'verify'
      try {
        this.acpSessions.pushAutonomousUpdate(conversationId, turnId, {
          sessionUpdate: done ? 'tool_call_update' : 'tool_call',
          toolCallId: callId,
          title: typeof record.title === 'string' ? record.title : `Program ${callId}`,
          kind: 'execute',
          status: done ? (record.error ? 'failed' : 'completed') : 'in_progress',
        })
      } catch {
        // Ignore if turn already closed.
      }
      return
    }

    if (kind === 'turn_result' || (kind === 'state' && (record.status === 'idle' || record.status === 'ended'))) {
      if (state.activeTurnId !== undefined) {
        const turnId = state.activeTurnId
        state.activeTurnId = undefined
        const stopReason = record.reason === 'interrupted' ? 'cancelled' : 'end_turn'
        void this.acpSessions.finishAutonomousTurn(conversationId, turnId, { stopReason }).catch(() => {})
        this.emitChange()
      }
      return
    }

    if ((kind === 'error' || kind === 'kernel_died') && state.activeTurnId !== undefined) {
      const turnId = state.activeTurnId
      state.activeTurnId = undefined
      const message = typeof record.message === 'string' ? record.message : 'The Harness autonomous turn failed'
      void this.acpSessions.finishAutonomousTurn(conversationId, turnId, { error: message }).catch(() => {})
      this.emitChange()
    }
  }

  private handleExtensionEvent(event: AcpExtensionEvent): void {
    const convId = event.conversationId
    if (event.kind === 'notification') {
      if (event.method === 'x-harness/reflexes' && isRecord(event.params) && isRecord(event.params.nodes)) {
        this.recordExtensionDigest(convId, event.params.nodes)
        this.emitChange()
      } else if (event.method === 'x-harness/blackboard' && isRecord(event.params)) {
        const cache = this.ensureExtCache(convId)
        for (const [key, value] of Object.entries(event.params)) {
          this.upsertBlackboard(cache, { key, value, source: 'extension', updatedAt: Date.now() })
        }
        this.emitChange()
      } else if (event.method === 'x-harness/event' && isRecord(event.params)) {
        const evName = typeof event.params.event === 'string' ? event.params.event : 'event'
        if (evName === 'REFLEX_FAILED' || evName === 'REACTIVE_FAULT') {
          const trigger = typeof event.params.source === 'string' ? event.params.source : evName
          this.recordWakeSummary(convId, trigger, `Extension event ${evName}`)
        }
        this.emitChange()
      }
      return
    }

    // Unhandled or `_meta`-carrying `session/update` frame.
    if (event.sessionUpdate === 'x-harness/reflexes' && isRecord(event.update.nodes)) {
      this.recordExtensionDigest(convId, event.update.nodes)
      this.emitChange()
    } else if (event.meta !== undefined && isRecord(event.meta.blackboard)) {
      const cache = this.ensureExtCache(convId)
      for (const [key, value] of Object.entries(event.meta.blackboard)) {
        this.upsertBlackboard(cache, { key, value, source: 'extension', updatedAt: Date.now() })
      }
      this.emitChange()
    }
  }

  private ensureExtCache(conversationId: string): ExtensionCache {
    let cache = this.extCaches.get(conversationId)
    if (cache === undefined) {
      cache = { blackboard: [], recentWakes: [] }
      this.extCaches.set(conversationId, cache)
    }
    return cache
  }

  private recordExtensionDigest(conversationId: string, rawNodes: Readonly<Record<string, unknown>>): void {
    const cache = this.ensureExtCache(conversationId)
    const digest: Record<string, string> = {}
    for (const [k, v] of Object.entries(rawNodes)) {
      if (typeof v === 'string') digest[k] = v
    }
    cache.digest = digest
  }

  private upsertBlackboard(cache: ExtensionCache, entry: HarnessBlackboardEntry): void {
    const idx = cache.blackboard.findIndex(item => item.key === entry.key)
    if (idx >= 0) cache.blackboard[idx] = entry
    else cache.blackboard.push(entry)
    if (cache.blackboard.length > MAX_BLACKBOARD_ENTRIES) {
      cache.blackboard.splice(0, cache.blackboard.length - MAX_BLACKBOARD_ENTRIES)
    }
  }

  private recordWakeSummary(conversationId: string, trigger: string | undefined, summary: string): void {
    const cache = this.ensureExtCache(conversationId)
    cache.recentWakes.unshift({
      at: Date.now(),
      conversationId,
      ...trigger === undefined ? {} : { trigger },
      summary,
    })
    if (cache.recentWakes.length > MAX_RECENT_WAKES) {
      cache.recentWakes.length = MAX_RECENT_WAKES
    }
  }

  private listMatchedConversations(): readonly HarnessLinkedConversation[] {
    if (this.acpSessions === undefined) return []
    const allowed = new Set(this.settings.profileIds())
    return this.acpSessions
      .listSummaries()
      .filter(summary => allowed.has(summary.profileId))
      .map(summary => ({
        id: summary.id,
        title: summary.title,
        profileId: summary.profileId,
        cwd: summary.cwd,
        ...summary.acpSessionId === undefined ? {} : { acpSessionId: summary.acpSessionId },
        status: summary.status,
        live: summary.live,
      }))
  }

  private conversationSummary(id: string): HarnessLinkedConversation | undefined {
    const view = this.acpSessions?.getConversation(id)
    if (view === undefined) return undefined
    return {
      id: view.id,
      title: view.title,
      profileId: view.profileId,
      cwd: view.cwd,
      ...view.acpSessionId === undefined ? {} : { acpSessionId: view.acpSessionId },
      status: view.status,
      live: view.live,
    }
  }

  private resubscribeAcp(): void {
    for (const off of this.acpUnsubs) {
      try {
        off()
      } catch {
        // Ignore teardown errors.
      }
    }
    this.acpUnsubs = []
    if (this.acpSessions === undefined || this.disposed) return

    this.acpUnsubs.push(this.acpSessions.subscribe(change => {
      if (change.kind === 'deleted') {
        this.extCaches.delete(change.id)
        const stream = this.streams.get(change.id)
        if (stream !== undefined) {
          stream.abort.abort()
          this.streams.delete(change.id)
        }
      }
      void this.reconcileWakeStreams()
      this.emitChange()
    }))

    for (const profileId of this.settings.profileIds()) {
      this.acpUnsubs.push(this.acpSessions.onExtension(profileId, event => {
        this.handleExtensionEvent(event)
      }))
    }
  }

  private detachAcpSessions(): void {
    for (const off of this.acpUnsubs) {
      try {
        off()
      } catch {
        // Ignore teardown errors.
      }
    }
    this.acpUnsubs = []
    this.acpSessions = undefined
    this.stopAllStreams()
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer)
      this.pollTimer = undefined
    }
  }

  private stopAllStreams(): void {
    for (const stream of this.streams.values()) {
      stream.abort.abort()
    }
    this.streams.clear()
  }

  private reconcilePollTimer(): void {
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer)
      this.pollTimer = undefined
    }
    if (this.disposed || this.acpSessions === undefined) return
    const intervalMs = this.settings.pollIntervalMs()
    this.pollTimer = setInterval(() => {
      void this.reconcileWakeStreams()
    }, intervalMs)
    this.pollTimer.unref?.()
  }

  private emitChange(): void {
    for (const listener of [...this.subscribers]) {
      try {
        listener()
      } catch {
        // Ignore observer errors.
      }
    }
  }
}

function countNodes(nodes: readonly { readonly children: readonly unknown[] }[]): number {
  let total = 0
  for (const node of nodes) {
    total += 1
    total += countNodes(node.children as readonly { readonly children: readonly unknown[] }[])
  }
  return total
}
