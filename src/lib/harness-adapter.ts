/**
 * Single isolation boundary for upstream `EvolvingLMMs-Lab/the-harness`
 * (`@lmmslab/harness` 0.87+) CLI, Session Host HTTP/SSE API, and local data files.
 *
 * Every upstream URL path, header, JSON field, and CLI flag is confined to this
 * module so upstream protocol drift degrades gracefully without affecting
 * `@miorin/dsh-acp-agents` chat or delegation.
 *
 * @module @miorin/dsh-the-harness/harness-adapter
 */

import { spawn as nodeSpawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import http from 'node:http'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import {
  DEFAULT_START_GUIDANCE,
  type HarnessCliStatus,
  type HarnessDaemonStatus,
} from './protocol.js'

const MAX_READ_BYTES = 512 * 1024
const DEFAULT_HTTP_TIMEOUT_MS = 1_500
const DEFAULT_CLI_TIMEOUT_MS = 3_000
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

export interface HarnessLocalPaths {
  readonly dataDir: string
  readonly homeDir: string
  readonly hostJsonPath: string
  readonly sessionsIndexPath: string
  readonly librariesDir: string
}

export interface ParsedHostAddress {
  readonly url: string
  readonly token: string
  readonly pid?: number
  readonly version?: string
  readonly packages?: readonly string[]
}

export interface HarnessTraceRecord {
  readonly seq: number
  readonly event?: string
  readonly kind?: string
  readonly ts?: number
  readonly timestamp?: number
  readonly note?: string
  readonly name?: string
  readonly nodes?: Readonly<Record<string, string>>
  readonly text?: string
  readonly presentation?: Readonly<Record<string, unknown>>
  readonly status?: string
  readonly source?: string
  readonly detail?: Readonly<Record<string, unknown>>
  readonly [key: string]: unknown
}

export interface HarnessSessionRow {
  readonly id: string
  readonly title?: string
  readonly frontend?: string
  readonly status?: string
  readonly live?: boolean
  readonly directory?: string
  readonly created?: number
  readonly waiting?: unknown
  readonly agents?: readonly Record<string, unknown>[]
}

export interface HarnessLibraryEntryRecord {
  readonly library: string
  readonly name: string
  readonly section: 'notes' | 'memory' | 'skills' | 'reactive'
  readonly evidence: 'candidate' | 'provisional' | 'replayed' | 'validated'
  readonly filePath: string
  readonly testRuns?: number
  readonly uses?: number
  readonly summary: string
  readonly contentPreview?: string
}

export interface CliExecResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export type CliRunner = (
  command: string,
  args: readonly string[],
  options: { readonly cwd?: string; readonly timeoutMs: number; readonly env?: NodeJS.ProcessEnv },
) => Promise<CliExecResult>

export interface HarnessAdapterOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly cliRunner?: CliRunner
  readonly httpRequest?: typeof http.request
  readonly httpTimeoutMs?: number
  readonly cliTimeoutMs?: number
  readonly commandOverride?: () => string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function expandHome(input: string): string {
  if (input === '~') return homedir()
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return join(homedir(), input.slice(2))
  }
  return input
}

/** Resolve upstream `HARNESS_DATA` (`~/.harness`) and `HARNESS_HOME` (`~/.cache/harness`). */
export function resolveHarnessPaths(env: NodeJS.ProcessEnv = process.env): HarnessLocalPaths {
  const dataDir = resolve(expandHome((env.HARNESS_DATA ?? '').trim() || '~/.harness'))
  const homeDir = resolve(expandHome((env.HARNESS_HOME ?? '').trim() || '~/.cache/harness'))
  return {
    dataDir,
    homeDir,
    hostJsonPath: join(dataDir, 'host', 'host.json'),
    sessionsIndexPath: join(dataDir, 'host', 'sessions.jsonl'),
    librariesDir: join(homeDir, 'libraries'),
  }
}

/**
 * Parse and security-validate `DATA/host/host.json`.
 * Rejects any non-loopback URL to prevent SSRF via a tampered address file.
 */
export function parseHostAddress(raw: unknown): { ok: true; value: ParsedHostAddress } | { ok: false; reason: string } {
  if (!isRecord(raw)) return { ok: false, reason: 'host.json is not a JSON object' }
  const urlRaw = typeof raw.url === 'string' ? raw.url.trim() : ''
  const token = typeof raw.token === 'string' ? raw.token.trim() : ''
  if (urlRaw === '' || token === '') {
    return { ok: false, reason: 'host.json is missing url or session token' }
  }
  let parsed: URL
  try {
    parsed = new URL(urlRaw)
  } catch {
    return { ok: false, reason: `host.json url is malformed: ${urlRaw}` }
  }
  if (parsed.protocol !== 'http:') {
    return { ok: false, reason: `host.json url must use http:// on loopback, got ${parsed.protocol}` }
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return { ok: false, reason: `refusing non-loopback session host "${parsed.hostname}"` }
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, reason: 'host.json url must not contain embedded credentials' }
  }
  const normalizedUrl = `${parsed.protocol}//${parsed.host}`
  const pid = typeof raw.pid === 'number' && Number.isSafeInteger(raw.pid) ? raw.pid : undefined
  const version = typeof raw.version === 'string' && raw.version.trim() !== '' ? raw.version.trim() : undefined
  const packages = Array.isArray(raw.packages)
    ? raw.packages.filter((item): item is string => typeof item === 'string')
    : undefined
  return {
    ok: true,
    value: {
      url: normalizedUrl,
      token,
      ...pid === undefined ? {} : { pid },
      ...version === undefined ? {} : { version },
      ...packages === undefined ? {} : { packages },
    },
  }
}

/** Default argv-only subprocess runner (never invokes a shell). */
export function defaultCliRunner(
  command: string,
  args: readonly string[],
  options: { readonly cwd?: string; readonly timeoutMs: number; readonly env?: NodeJS.ProcessEnv },
): Promise<CliExecResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = nodeSpawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGTERM')
      rejectPromise(new Error(`command timed out after ${String(options.timeoutMs)}ms`))
    }, options.timeoutMs)
    timer.unref?.()

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      if (stdout.length < MAX_READ_BYTES) stdout += String(chunk).slice(0, MAX_READ_BYTES - stdout.length)
    })
    child.stderr.on('data', chunk => {
      if (stderr.length < MAX_READ_BYTES) stderr += String(chunk).slice(0, MAX_READ_BYTES - stderr.length)
    })
    child.on('error', error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      rejectPromise(error)
    })
    child.on('close', code => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise({ exitCode: code ?? 1, stdout, stderr })
    })
  })
}

export function isCompatibleUpstreamVersion(version: string | undefined): boolean {
  if (version === undefined) return false
  const match = /^(\d+)\.(\d+)\./.exec(version.trim())
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  return major === 0 && minor >= 80
}

function readTextBounded(filePath: string): string | undefined {
  try {
    const info = statSync(filePath)
    if (!info.isFile() || info.size > MAX_READ_BYTES) return undefined
    return readFileSync(filePath, 'utf8')
  } catch {
    return undefined
  }
}

function normalizeEvidence(value: unknown, isCandidate: boolean): HarnessLibraryEntryRecord['evidence'] {
  if (isCandidate) return 'candidate'
  if (value === 'validated' || value === 'replayed' || value === 'provisional') return value
  return 'provisional'
}

export class HarnessAdapter {
  private readonly env: NodeJS.ProcessEnv
  private readonly cliRunner: CliRunner
  private readonly httpRequest: typeof http.request
  private readonly httpTimeoutMs: number
  private readonly cliTimeoutMs: number
  private readonly commandOverride?: () => string

  constructor(options: HarnessAdapterOptions = {}) {
    this.env = options.env ?? process.env
    this.cliRunner = options.cliRunner ?? defaultCliRunner
    this.httpRequest = options.httpRequest ?? http.request
    this.httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS
    this.cliTimeoutMs = options.cliTimeoutMs ?? DEFAULT_CLI_TIMEOUT_MS
    this.commandOverride = options.commandOverride
  }

  paths(): HarnessLocalPaths {
    return resolveHarnessPaths(this.env)
  }

  resolvedCommand(): string {
    const configured = this.commandOverride?.().trim()
    return configured && configured !== '' ? configured : 'harness'
  }

  /** Probe local `harness --version` without mutating state or starting daemons. */
  async probeCli(): Promise<HarnessCliStatus> {
    const command = this.resolvedCommand()
    try {
      const res = await this.cliRunner(command, ['--version'], {
        timeoutMs: this.cliTimeoutMs,
        env: this.env,
      })
      const combined = `${res.stdout}\n${res.stderr}`.trim()
      if (res.exitCode !== 0) {
        return {
          available: false,
          command,
          error: combined || `exited with code ${String(res.exitCode)}`,
        }
      }
      const match = /harness\s+([0-9][0-9A-Za-z._-]*)/i.exec(combined) ?? /([0-9]+\.[0-9]+\.[0-9A-Za-z._-]*)/.exec(combined)
      const version = match?.[1]
      return {
        available: true,
        command,
        ...version === undefined ? {} : { version },
      }
    } catch (error) {
      return {
        available: false,
        command,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /** Read and validate `host.json` without connecting. */
  readHostAddress(): { ok: true; value: ParsedHostAddress } | { ok: false; missing: boolean; reason: string } {
    const hostJsonPath = this.paths().hostJsonPath
    if (!existsSync(hostJsonPath)) {
      return { ok: false, missing: true, reason: 'host.json not found' }
    }
    const text = readTextBounded(hostJsonPath)
    if (text === undefined) {
      return { ok: false, missing: false, reason: 'cannot read host.json' }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      return {
        ok: false,
        missing: false,
        reason: `invalid host.json: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    const checked = parseHostAddress(parsed)
    if (!checked.ok) return { ok: false, missing: false, reason: checked.reason }
    return { ok: true, value: checked.value }
  }

  /** Probe an existing Session Host via `GET /api/host`. Never starts or stops it. */
  async probeDaemon(): Promise<{ readonly status: HarnessDaemonStatus; readonly address?: ParsedHostAddress }> {
    const addr = this.readHostAddress()
    if (!addr.ok) {
      return {
        status: {
          online: false,
          compatibility: addr.missing ? 'offline' : 'incompatible',
          ...addr.missing ? {} : { error: addr.reason },
          startGuidance: DEFAULT_START_GUIDANCE,
        },
      }
    }
    try {
      const res = await this.requestJson(addr.value, 'GET', '/api/host')
      if (res.status === 404) {
        return {
          address: addr.value,
          status: {
            online: true,
            compatibility: 'degraded',
            url: addr.value.url,
            ...addr.value.pid === undefined ? {} : { pid: addr.value.pid },
            ...addr.value.version === undefined ? {} : { version: addr.value.version },
            error: 'Session Host returned 404 for /api/host; running in degraded read-only mode',
            startGuidance: DEFAULT_START_GUIDANCE,
          },
        }
      }
      if (res.status < 200 || res.status >= 300 || !isRecord(res.body)) {
        return {
          address: addr.value,
          status: {
            online: false,
            compatibility: 'incompatible',
            url: addr.value.url,
            error: `Session Host returned HTTP ${String(res.status)}`,
            startGuidance: DEFAULT_START_GUIDANCE,
          },
        }
      }
      const version = typeof res.body.version === 'string' ? res.body.version : addr.value.version
      const pid = typeof res.body.pid === 'number' ? res.body.pid : addr.value.pid
      const openSessions = typeof res.body.open === 'number' ? res.body.open : undefined
      const running = typeof res.body.running === 'boolean' ? res.body.running : undefined
      const idleSeconds = typeof res.body.idle_seconds === 'number' ? res.body.idle_seconds : undefined
      const packages = Array.isArray(res.body.packages)
        ? res.body.packages.filter((item): item is string => typeof item === 'string')
        : addr.value.packages
      const compatible = version === undefined || isCompatibleUpstreamVersion(version)
      return {
        address: addr.value,
        status: {
          online: true,
          compatibility: compatible ? 'compatible' : 'degraded',
          url: addr.value.url,
          ...pid === undefined ? {} : { pid },
          ...version === undefined ? {} : { version },
          ...openSessions === undefined ? {} : { openSessions },
          ...running === undefined ? {} : { running },
          ...idleSeconds === undefined ? {} : { idleSeconds },
          ...packages === undefined ? {} : { packages },
          ...compatible ? {} : { error: `Unexpected upstream version ${version}; some endpoints may degrade` },
          startGuidance: DEFAULT_START_GUIDANCE,
        },
      }
    } catch (error) {
      return {
        status: {
          online: false,
          compatibility: 'offline',
          error: error instanceof Error ? error.message : String(error),
          startGuidance: DEFAULT_START_GUIDANCE,
        },
      }
    }
  }

  /** Fetch open and historical sessions from Session Host, falling back to `sessions.jsonl`. */
  async fetchSessions(address?: ParsedHostAddress): Promise<{ readonly sessions: readonly HarnessSessionRow[]; readonly degraded?: string }> {
    const resolved = address ?? (this.readHostAddress().ok ? (this.readHostAddress() as { ok: true; value: ParsedHostAddress }).value : undefined)
    if (resolved !== undefined) {
      try {
        const res = await this.requestJson(resolved, 'GET', '/api/sessions?all=1&limit=30')
        if (res.status >= 200 && res.status < 300) {
          const rows = Array.isArray(res.body)
            ? res.body
            : isRecord(res.body) && Array.isArray(res.body.sessions)
              ? res.body.sessions
              : []
          return {
            sessions: rows.filter(isRecord).map(row => ({
              id: typeof row.id === 'string' ? row.id : String(row.run ?? ''),
              ...typeof row.title === 'string' ? { title: row.title } : {},
              ...typeof row.frontend === 'string' ? { frontend: row.frontend } : {},
              ...typeof row.status === 'string' ? { status: row.status } : {},
              ...typeof row.live === 'boolean' ? { live: row.live } : {},
              ...typeof row.directory === 'string' ? { directory: row.directory } : {},
              ...typeof row.created === 'number' ? { created: row.created } : {},
              ...row.waiting === undefined ? {} : { waiting: row.waiting },
              ...Array.isArray(row.agents) ? { agents: row.agents.filter(isRecord) } : {},
            })).filter(row => row.id !== ''),
          }
        }
        return {
          sessions: this.readOfflineSessionsIndex(),
          degraded: `GET /api/sessions returned HTTP ${String(res.status)}`,
        }
      } catch (error) {
        return {
          sessions: this.readOfflineSessionsIndex(),
          degraded: error instanceof Error ? error.message : String(error),
        }
      }
    }
    return { sessions: this.readOfflineSessionsIndex() }
  }

  /** Fetch trace events for one Session Host `run` after `afterSeq`. */
  async fetchRunEvents(
    runId: string,
    afterSeq = -1,
    address?: ParsedHostAddress,
  ): Promise<{ readonly records: readonly HarnessTraceRecord[]; readonly degraded?: string }> {
    const resolved = address ?? this.getValidAddress()
    if (resolved === undefined) return { records: [], degraded: 'Session Host is offline' }
    try {
      const res = await this.requestJson(
        resolved,
        'GET',
        `/api/events?run=${encodeURIComponent(runId)}&after=${String(afterSeq)}`,
      )
      if (res.status < 200 || res.status >= 300 || !Array.isArray(res.body)) {
        return { records: [], degraded: `GET /api/events returned HTTP ${String(res.status)}` }
      }
      const records: HarnessTraceRecord[] = res.body
        .filter(isRecord)
        .map(item => ({
          ...item,
          seq: typeof item.seq === 'number' ? item.seq : 0,
        }))
      return { records }
    } catch (error) {
      return { records: [], degraded: error instanceof Error ? error.message : String(error) }
    }
  }

  /** Fetch run metadata or session details from Session Host. */
  async fetchSessionDetail(
    sessionId: string,
    address?: ParsedHostAddress,
  ): Promise<Record<string, unknown> | undefined> {
    const resolved = address ?? this.getValidAddress()
    if (resolved === undefined) return undefined
    try {
      const res = await this.requestJson(
        resolved,
        'GET',
        `/api/sessions/show?id=${encodeURIComponent(sessionId)}&lines=0`,
      )
      if (res.status >= 200 && res.status < 300 && isRecord(res.body)) return res.body
      return undefined
    } catch {
      return undefined
    }
  }

  /** Start a new conversation on a running Session Host (used by the ACP bridge). */
  async startConversation(
    body: Readonly<Record<string, unknown>>,
    address?: ParsedHostAddress,
  ): Promise<{ readonly run: string; readonly session?: string }> {
    const resolved = address ?? this.getValidAddress()
    if (resolved === undefined) throw new Error('the-harness Session Host is offline')
    const res = await this.requestJson(resolved, 'POST', '/api/conversations', body)
    if (res.status < 200 || res.status >= 300 || !isRecord(res.body) || typeof res.body.run !== 'string') {
      throw new Error(`POST /api/conversations failed (HTTP ${String(res.status)})`)
    }
    return {
      run: res.body.run,
      ...typeof res.body.session === 'string' ? { session: res.body.session } : {},
    }
  }

  /** Post a control command to a running Session Host conversation. */
  async postConversationAction(
    action: 'message' | 'steer' | 'cancel' | 'pause' | 'resume' | 'confirm' | 'model',
    body: Readonly<Record<string, unknown>>,
    address?: ParsedHostAddress,
  ): Promise<Record<string, unknown>> {
    const resolved = address ?? this.getValidAddress()
    if (resolved === undefined) throw new Error('the-harness Session Host is offline')
    const res = await this.requestJson(resolved, 'POST', `/api/conversations/${action}`, body)
    if (res.status < 200 || res.status >= 300) {
      const detail = isRecord(res.body) && typeof res.body.error === 'string' ? `: ${res.body.error}` : ''
      throw new Error(`POST /api/conversations/${action} failed (HTTP ${String(res.status)})${detail}`)
    }
    return isRecord(res.body) ? res.body : { ok: true }
  }

  /**
   * Subscribe to Session Host `GET /api/stream?run=<runId>` SSE events.
   * Aborting `signal` only closes this client socket and never stops the daemon.
   */
  openRunStream(
    runId: string,
    afterSeq: number,
    callbacks: {
      readonly onRecord: (record: HarnessTraceRecord) => void
      readonly onEnd?: () => void
      readonly onError?: (error: Error) => void
    },
    signal: AbortSignal,
    address?: ParsedHostAddress,
  ): void {
    const resolved = address ?? this.getValidAddress()
    if (resolved === undefined) {
      callbacks.onError?.(new Error('Session Host is offline'))
      return
    }
    const target = new URL(`/api/stream?run=${encodeURIComponent(runId)}&after=${String(afterSeq)}`, resolved.url)
    const req = this.httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          'X-Session-API-Key': resolved.token,
          ...afterSeq >= 0 ? { 'Last-Event-ID': String(afterSeq) } : {},
        },
      },
      res => {
        if ((res.statusCode ?? 500) < 200 || (res.statusCode ?? 500) >= 300) {
          res.resume()
          callbacks.onError?.(new Error(`SSE stream failed with HTTP ${String(res.statusCode ?? 0)}`))
          return
        }
        res.setEncoding('utf8')
        let buffer = ''
        let currentEvent = 'message'
        let currentData: string[] = []
        const flushFrame = (): void => {
          if (currentData.length === 0) {
            currentEvent = 'message'
            return
          }
          const rawData = currentData.join('\n')
          const eventName = currentEvent
          currentEvent = 'message'
          currentData = []
          if (eventName === 'end') {
            callbacks.onEnd?.()
            return
          }
          try {
            const parsed = JSON.parse(rawData) as unknown
            if (isRecord(parsed)) {
              callbacks.onRecord({
                ...parsed,
                seq: typeof parsed.seq === 'number' ? parsed.seq : 0,
              })
            }
          } catch {
            // Ignore malformed SSE keepalive frames.
          }
        }

        res.on('data', chunk => {
          buffer += String(chunk)
          let idx = buffer.indexOf('\n')
          while (idx >= 0) {
            const line = buffer.slice(0, idx).replace(/\r$/, '')
            buffer = buffer.slice(idx + 1)
            if (line === '') {
              flushFrame()
            } else if (line.startsWith('event:')) {
              currentEvent = line.slice(6).trim()
            } else if (line.startsWith('data:')) {
              currentData.push(line.slice(5).trimStart())
            }
            idx = buffer.indexOf('\n')
          }
        })
        res.on('end', () => {
          flushFrame()
          callbacks.onEnd?.()
        })
        res.on('error', err => {
          if (!signal.aborted) callbacks.onError?.(err)
        })
      },
    )

    const onAbort = (): void => {
      req.destroy()
    }
    if (signal.aborted) {
      req.destroy()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    req.on('error', err => {
      signal.removeEventListener('abort', onAbort)
      if (!signal.aborted) callbacks.onError?.(err)
    })
    req.on('close', () => {
      signal.removeEventListener('abort', onAbort)
    })
    req.end()
  }

  /**
   * Read learned libraries from Session Host (`GET /api/libraries` + `GET /api/library`),
   * falling back to direct read-only inspection of `$HARNESS_HOME/libraries`.
   */
  async readLibraries(runId?: string, address?: ParsedHostAddress): Promise<readonly HarnessLibraryEntryRecord[]> {
    const fromFs = this.readLibrariesFromDisk()
    const resolved = address ?? this.getValidAddress()
    if (resolved === undefined) return fromFs

    try {
      const path = runId ? `/api/library?run=${encodeURIComponent(runId)}` : '/api/libraries'
      const res = await this.requestJson(resolved, 'GET', path)
      if (res.status < 200 || res.status >= 300) return fromFs
      const entries: HarnessLibraryEntryRecord[] = []
      const rawEntries = isRecord(res.body) && Array.isArray(res.body.entries)
        ? res.body.entries
        : Array.isArray(res.body)
          ? res.body
          : []
      for (const item of rawEntries) {
        if (!isRecord(item)) continue
        const name = typeof item.name === 'string' ? item.name : typeof item.file === 'string' ? item.file : ''
        if (name === '') continue
        const rawSec = typeof item.section === 'string' ? item.section : 'reactive'
        const section: HarnessLibraryEntryRecord['section'] =
          rawSec === 'notes' || rawSec === 'memory' || rawSec === 'skills' || rawSec === 'reactive'
            ? rawSec
            : 'reactive'
        const evidence = normalizeEvidence(item.evidence, item.candidate === true)
        const testRuns = typeof item.test_runs === 'number'
          ? item.test_runs
          : typeof item.tests === 'number'
            ? item.tests
            : undefined
        const uses = typeof item.uses === 'number' ? item.uses : undefined
        entries.push({
          library: typeof item.library === 'string' ? item.library : (runId ?? 'session'),
          name,
          section,
          evidence,
          filePath: typeof item.path === 'string' ? item.path : `${section}/${name}`,
          ...testRuns === undefined ? {} : { testRuns },
          ...uses === undefined ? {} : { uses },
          summary: typeof item.summary === 'string' && item.summary.trim() !== ''
            ? item.summary.trim()
            : `${section}/${name}`,
        })
      }
      return entries.length > 0 ? mergeLibraryEntries(entries, fromFs) : fromFs
    } catch {
      return fromFs
    }
  }

  /** Run `harness library ls --json` as a read-only CLI check when available. */
  async cliListLibraries(): Promise<{ readonly ok: boolean; readonly data?: unknown; readonly error?: string }> {
    const command = this.resolvedCommand()
    try {
      const res = await this.cliRunner(command, ['library', 'ls', '--json'], {
        timeoutMs: this.cliTimeoutMs,
        env: this.env,
      })
      if (res.exitCode !== 0) {
        return { ok: false, error: res.stderr.trim() || `exited with code ${String(res.exitCode)}` }
      }
      const trimmed = res.stdout.trim()
      return { ok: true, data: trimmed === '' ? [] : JSON.parse(trimmed) }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  private getValidAddress(): ParsedHostAddress | undefined {
    const addr = this.readHostAddress()
    return addr.ok ? addr.value : undefined
  }

  private readOfflineSessionsIndex(): readonly HarnessSessionRow[] {
    const text = readTextBounded(this.paths().sessionsIndexPath)
    if (text === undefined) return []
    const rows: HarnessSessionRow[] = []
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed === '') continue
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (!isRecord(parsed) || typeof parsed.id !== 'string') continue
        rows.push({
          id: parsed.id,
          ...typeof parsed.title === 'string' ? { title: parsed.title } : {},
          ...typeof parsed.frontend === 'string' ? { frontend: parsed.frontend } : {},
          ...typeof parsed.status === 'string' ? { status: parsed.status } : {},
          live: false,
          ...typeof parsed.directory === 'string' ? { directory: parsed.directory } : {},
          ...typeof parsed.created === 'number' ? { created: parsed.created } : {},
        })
      } catch {
        // Skip malformed lines.
      }
    }
    return rows.reverse().slice(0, 30)
  }

  private readLibrariesFromDisk(): readonly HarnessLibraryEntryRecord[] {
    const root = this.paths().librariesDir
    if (!existsSync(root)) return []
    const out: HarnessLibraryEntryRecord[] = []
    let libDirs: string[]
    try {
      libDirs = readdirSync(root, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
        .map(entry => entry.name)
        .sort()
    } catch {
      return []
    }

    for (const libName of libDirs.slice(0, 20)) {
      const libPath = join(root, libName)
      let indexMap: Record<string, Record<string, unknown>> = {}
      const rawIndex = readTextBounded(join(libPath, 'index.json'))
      if (rawIndex !== undefined) {
        try {
          const parsed = JSON.parse(rawIndex) as unknown
          if (isRecord(parsed)) {
            const entriesObj = isRecord(parsed.entries) ? parsed.entries : parsed
            for (const [k, v] of Object.entries(entriesObj)) {
              if (isRecord(v)) indexMap[k] = v
            }
          }
        } catch {
          indexMap = {}
        }
      }

      const sections: readonly ('reactive' | 'skills' | 'notes' | 'memory')[] = ['reactive', 'skills', 'notes', 'memory']
      for (const section of sections) {
        const secDir = join(libPath, section)
        if (!existsSync(secDir)) continue
        let files: string[]
        try {
          files = readdirSync(secDir).filter(f => f.endsWith('.py') || f.endsWith('.md')).sort()
        } catch {
          continue
        }
        for (const file of files.slice(0, 50)) {
          const relKey = `${section}/${file}`
          const meta = indexMap[relKey] ?? indexMap[file] ?? {}
          const fullPath = join(secDir, file)
          const preview = readTextBounded(fullPath)?.split(/\r?\n/).slice(0, 8).join('\n')
          out.push({
            library: libName,
            name: basename(file, file.endsWith('.py') ? '.py' : '.md'),
            section,
            evidence: normalizeEvidence(meta.evidence, false),
            filePath: fullPath,
            ...typeof meta.test_runs === 'number' ? { testRuns: meta.test_runs } : {},
            ...typeof meta.uses === 'number' ? { uses: meta.uses } : {},
            summary: typeof meta.summary === 'string' && meta.summary.trim() !== ''
              ? meta.summary.trim()
              : `${libName}/${relKey}`,
            ...preview === undefined ? {} : { contentPreview: preview },
          })
        }
      }

      const candDir = join(libPath, 'candidates')
      if (existsSync(candDir)) {
        try {
          const candFiles = readdirSync(candDir).filter(f => !f.startsWith('.')).sort()
          for (const file of candFiles.slice(0, 30)) {
            const fullPath = join(candDir, file)
            const preview = readTextBounded(fullPath)?.split(/\r?\n/).slice(0, 12).join('\n')
            if (preview === undefined) continue
            out.push({
              library: libName,
              name: file,
              section: file.endsWith('.md') ? 'notes' : 'reactive',
              evidence: 'candidate',
              filePath: fullPath,
              summary: `Candidate in ${libName}/candidates/${file}`,
              contentPreview: preview,
            })
          }
        } catch {
          // Ignore unreadable candidate dirs.
        }
      }
    }
    return out
  }

  private requestJson(
    address: ParsedHostAddress,
    method: 'GET' | 'POST',
    pathAndQuery: string,
    body?: Readonly<Record<string, unknown>>,
  ): Promise<{ readonly status: number; readonly body: unknown }> {
    return new Promise((resolvePromise, rejectPromise) => {
      const target = new URL(pathAndQuery, address.url)
      const payload = body === undefined ? undefined : JSON.stringify(body)
      const req = this.httpRequest(
        {
          hostname: target.hostname,
          port: target.port,
          path: `${target.pathname}${target.search}`,
          method,
          timeout: this.httpTimeoutMs,
          headers: {
            Accept: 'application/json',
            'X-Session-API-Key': address.token,
            ...payload === undefined ? {} : {
              'Content-Type': 'application/json',
              'Content-Length': String(Buffer.byteLength(payload)),
            },
          },
        },
        res => {
          const chunks: Buffer[] = []
          let total = 0
          res.on('data', chunk => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
            if (total < MAX_READ_BYTES) {
              const slice = buf.subarray(0, MAX_READ_BYTES - total)
              chunks.push(slice)
              total += slice.length
            }
          })
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8').trim()
            if (text === '') {
              resolvePromise({ status: res.statusCode ?? 0, body: null })
              return
            }
            try {
              resolvePromise({ status: res.statusCode ?? 0, body: JSON.parse(text) })
            } catch {
              resolvePromise({ status: res.statusCode ?? 0, body: text })
            }
          })
        },
      )
      req.on('timeout', () => {
        req.destroy(new Error(`HTTP request timed out after ${String(this.httpTimeoutMs)}ms`))
      })
      req.on('error', rejectPromise)
      if (payload !== undefined) req.write(payload)
      req.end()
    })
  }
}

function mergeLibraryEntries(
  primary: readonly HarnessLibraryEntryRecord[],
  secondary: readonly HarnessLibraryEntryRecord[],
): readonly HarnessLibraryEntryRecord[] {
  const seen = new Set(primary.map(item => `${item.library}:${item.section}:${item.name}:${item.evidence}`))
  const merged = [...primary]
  for (const item of secondary) {
    const key = `${item.library}:${item.section}:${item.name}:${item.evidence}`
    if (!seen.has(key)) {
      seen.add(key)
      merged.push(item)
    }
  }
  return merged
}
