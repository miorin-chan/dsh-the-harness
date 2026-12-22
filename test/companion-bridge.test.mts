import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import type { AcpExtensionEvent, AcpSessionChangeEvent, AcpSessionsService } from '@miorin/dsh-acp-agents/companion'
import { normalizeConfig } from '../node_modules/@miorin/dsh-acp-agents/lib/config.js'
import { AcpSessionManager } from '../node_modules/@miorin/dsh-acp-agents/lib/session-manager.js'
import * as hostPlugin from '../index.js'
import { runAcpBridge } from '../lib/acp-bridge.js'
import { HarnessCompanionBridge } from '../lib/companion-bridge.js'
import { HarnessAdapter } from '../lib/harness-adapter.js'
import { HARNESS_INSPECTOR_PATH, HARNESS_STATUS_PATH } from '../lib/protocol.js'
import { HarnessSettingsStore } from '../lib/settings-store.js'
import { createFakeHttpTransport, type FakeHttpResponse } from '../fixtures/fake-host-http.mts'

function createMemoryStorage(ctx: Context) {
  const domains = new Map<string, { tables: Record<string, Record<string, unknown>>; global: unknown }>()
  const kv = {
    async open(descriptor: { name?: string }) {
      const name = descriptor?.name ?? 'default'
      let bucket = domains.get(name)
      if (bucket === undefined) {
        bucket = { tables: {}, global: null }
        domains.set(name, bucket)
      }
      return {
        async loadAll() { return structuredClone(bucket) },
        async putRecord(table: string, key: string, value: unknown) {
          bucket.tables[table] ??= {}
          bucket.tables[table][key] = structuredClone(value)
        },
        async deleteRecord(table: string, key: string) {
          if (bucket.tables[table] !== undefined) delete bucket.tables[table][key]
        },
        async writeSingle(snapshot: { tables?: Record<string, Record<string, unknown>>; global?: unknown }) {
          bucket.tables = structuredClone(snapshot.tables ?? {})
          bucket.global = structuredClone(snapshot.global ?? null)
        },
        async close() {},
      }
    },
  }
  ctx.provide('storage', { backend: { get: () => ({ kv }) } })
  const facility = new DomainFacility(ctx, { backend: 'memory' })
  ctx.provide('storageDomain', facility)
  return { domains, facility }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

interface FakeAcpConversation {
  id: string
  title: string
  profileId: string
  cwd: string
  acpSessionId: string
  status: 'idle' | 'running' | 'error'
  live: boolean
  entries: Record<string, unknown>[]
}

function createFakeAcpSessionsService(initial: FakeAcpConversation[]) {
  const conversations = new Map(initial.map(c => [c.id, c]))
  const subscribers = new Set<(change: AcpSessionChangeEvent) => void>()
  const extListeners = new Map<string, Set<(event: AcpExtensionEvent) => void>>()
  let turnCounter = 0

  const service: AcpSessionsService = {
    listSummaries: () => [...conversations.values()].map(c => ({
      id: c.id,
      title: c.title,
      profileId: c.profileId,
      profileLabel: c.profileId,
      cwd: c.cwd,
      status: c.status,
      live: c.live,
      hasSession: true,
      acpSessionId: c.acpSessionId,
      canLoadSession: true,
      pendingPermission: false,
      cancelling: false,
      updatedAt: Date.now(),
      revision: 1,
    })),
    getConversation: id => {
      const c = conversations.get(id)
      if (c === undefined) return undefined
      return {
        id: c.id,
        title: c.title,
        profileId: c.profileId,
        profileLabel: c.profileId,
        cwd: c.cwd,
        status: c.status,
        live: c.live,
        hasSession: true,
        acpSessionId: c.acpSessionId,
        canLoadSession: true,
        pendingPermission: false,
        cancelling: false,
        updatedAt: Date.now(),
        revision: 1,
        createdAt: 1,
        configOptions: [],
        pendingPermissionRequests: [],
      }
    },
    subscribe: listener => {
      subscribers.add(listener)
      return () => { subscribers.delete(listener) }
    },
    onExtension: (profileId, listener) => {
      let bucket = extListeners.get(profileId)
      if (bucket === undefined) {
        bucket = new Set()
        extListeners.set(profileId, bucket)
      }
      bucket.add(listener)
      return () => { bucket?.delete(listener) }
    },
    triggerWakePrompt: async () => {},
    beginAutonomousTurn: (id, meta) => {
      const c = conversations.get(id)
      if (!c) throw new Error('missing conversation')
      const turnId = `turn-${String(++turnCounter)}`
      c.status = 'running'
      c.entries.push({
        id: turnId,
        at: Date.now(),
        kind: 'wake',
        source: meta.source,
        ...meta.trigger === undefined ? {} : { trigger: meta.trigger },
        summary: meta.summary,
      })
      return turnId
    },
    pushAutonomousUpdate: (id, _turnId, update) => {
      const c = conversations.get(id)
      if (!c) throw new Error('missing conversation')
      if (update.sessionUpdate === 'agent_message_chunk') {
        const content = update.content as { text?: string }
        c.entries.push({ id: `msg-${String(c.entries.length)}`, at: Date.now(), kind: 'assistant', text: content.text ?? '', streaming: false })
      }
    },
    finishAutonomousTurn: async (id, _turnId, outcome) => {
      const c = conversations.get(id)
      if (!c) throw new Error('missing conversation')
      c.status = outcome?.error ? 'error' : 'idle'
    },
  }

  return {
    service,
    conversations,
    emitExtension: (profileId: string, event: AcpExtensionEvent) => {
      for (const fn of extListeners.get(profileId) ?? []) fn(event)
    },
  }
}

test('HarnessCompanionBridge caches extension reflex frames without transcript pollution and bridges background Session Host SSE wakes', async t => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-the-harness-bridge-'))
  const dataDir = join(tempRoot, 'data')
  mkdirSync(join(dataDir, 'host'), { recursive: true })
  t.after(() => { rmSync(tempRoot, { recursive: true, force: true }) })

  let streamRes: FakeHttpResponse | undefined
  let hostStopCalled = 0
  const httpRequest = createFakeHttpTransport((req, res) => {
    const url = new URL(req.path, 'http://127.0.0.1')
    if (url.pathname === '/api/host') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ version: '0.87.0', pid: 707, open: 1, running: true }))
      return
    }
    if (url.pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify([]))
      return
    }
    if (url.pathname === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      streamRes = res
      return
    }
    if (url.pathname === '/api/host/stop') {
      hostStopCalled += 1
      res.writeHead(200)
      res.end('{}')
      return
    }
    res.writeHead(404)
    res.end()
  })

  writeFileSync(
    join(dataDir, 'host', 'host.json'),
    JSON.stringify({ url: 'http://127.0.0.1:8780', token: 'wake-tok', version: '0.87.0' }),
  )

  const ctx = new Context()
  createMemoryStorage(ctx)
  const settings = new HarnessSettingsStore(ctx)
  await settings.open()
  const adapter = new HarnessAdapter({
    env: { ...process.env, HARNESS_DATA: dataDir },
    httpRequest,
    cliRunner: async () => ({ exitCode: 0, stdout: 'harness 0.87.0\n', stderr: '' }),
  })
  const bridge = new HarnessCompanionBridge(adapter, settings)
  t.after(async () => {
    bridge.dispose()
    await settings.dispose()
    await ctx.fiber.dispose()
  })

  const fakeAcp = createFakeAcpSessionsService([
    {
      id: 'conv-1',
      title: 'Daemon Session',
      profileId: 'the-harness',
      cwd: tempRoot,
      acpSessionId: 'run-wake-1',
      status: 'idle',
      live: false,
      entries: [],
    },
  ])
  bridge.attachAcpSessions(fakeAcp.service)
  await bridge.reconcileWakeStreams()
  await waitUntil(() => streamRes !== undefined)

  // 1. Extension frame populates inspector tree without mutating ACP transcript entries.
  fakeAcp.emitExtension('the-harness', {
    kind: 'notification',
    conversationId: 'conv-1',
    profileId: 'the-harness',
    cwd: tempRoot,
    acpSessionId: 'run-wake-1',
    method: 'x-harness/reflexes',
    params: {
      nodes: {
        disk_guard: 'began 3, did its work 3, did not 0',
      },
    },
  })
  const snap = await bridge.getInspectorSnapshot({ conversationId: 'conv-1' })
  assert.equal(snap.tree.length, 1)
  assert.equal(snap.tree[0]?.name, 'disk_guard')
  assert.equal(fakeAcp.conversations.get('conv-1')?.entries.length, 0, 'extension frames must not pollute transcript')

  // 2. Background Session Host SSE wake bridges cleanly into beginAutonomousTurn -> pushAutonomousUpdate -> finishAutonomousTurn.
  streamRes!.write('id: 1\nevent: record\ndata: {"seq":1,"event":"REFLEX_FAILED","source":"ci_watch","text":"CI failed twice"}\n\n')
  streamRes!.write('id: 2\nevent: record\ndata: {"seq":2,"event":"finish","text":"Diagnosed broken test in CI"}\n\n')

  await waitUntil(() => {
    const entries = fakeAcp.conversations.get('conv-1')?.entries ?? []
    return entries.length >= 2 && fakeAcp.conversations.get('conv-1')?.status === 'idle'
  })
  const entries = fakeAcp.conversations.get('conv-1')!.entries
  assert.equal(entries[0]?.kind, 'wake')
  assert.equal(entries[0]?.source, 'the-harness:bt')
  assert.equal(entries[0]?.trigger, 'ci_watch')
  assert.equal(entries[1]?.kind, 'assistant')
  assert.equal(entries[1]?.text, 'Diagnosed broken test in CI')

  // 3. Disabling wakeBridgeEnabled closes SSE watch stream without stopping the external Session Host.
  await settings.applyPatch({ wakeBridgeEnabled: false })
  await bridge.reconcileWakeStreams()
  bridge.dispose()
  assert.equal(hostStopCalled, 0, 'disposing companion bridge must never stop external Session Host')
})

test('Host apply() starts cleanly without acpSessions and dynamically links when acpSessions mounts later', async t => {
  const root = new Context()
  const routes = new Map<string, ConnectionFetchRoute>()
  root.provide('connection', {
    fetch: {
      register(route: ConnectionFetchRoute) {
        routes.set(route.path, route)
        return () => { routes.delete(route.path) }
      },
    },
  })
  root.provide('workingDirectory', { defaultDirectory: process.cwd() })
  createMemoryStorage(root)
  root.provide('logger', { warn() {}, info() {}, debug() {}, error() {} })

  const fiber = root.plugin(hostPlugin as Parameters<Context['plugin']>[0])
  await fiber
  t.after(async () => { await root.fiber.dispose() })

  // Routes work even before `acpSessions` exists.
  const statusRoute = routes.get(HARNESS_STATUS_PATH)!
  assert.ok(statusRoute)
  const beforeRes = await statusRoute.fetch(new Request(`http://dsh.local${HARNESS_STATUS_PATH}`))
  assert.equal(beforeRes.status, 200)
  const beforeJson = (await beforeRes.json()) as { status: { bridge: { acpCompanionConnected: boolean } } }
  assert.equal(beforeJson.status.bridge.acpCompanionConnected, false)

  // Dynamically mount `acpSessions` (modeling standalone `dsh-acp-agents` OR `dsh-atlas-runtime`).
  const fakeAcp = createFakeAcpSessionsService([])
  root.provide('acpSessions', fakeAcp.service)
  await new Promise(resolve => setTimeout(resolve, 20))

  const afterRes = await statusRoute.fetch(new Request(`http://dsh.local${HARNESS_STATUS_PATH}`))
  const afterJson = (await afterRes.json()) as { status: { bridge: { acpCompanionConnected: boolean } } }
  assert.equal(afterJson.status.bridge.acpCompanionConnected, true)

  const inspRoute = routes.get(HARNESS_INSPECTOR_PATH)!
  assert.equal((await inspRoute.fetch(new Request(`http://dsh.local${HARNESS_INSPECTOR_PATH}`))).status, 200)

  await fiber.dispose()
  assert.equal(routes.size, 0, 'disposing plugin fiber must unregister all routes')
})

test('real cross-package E2E: AcpSessionManager + runAcpBridge + HarnessCompanionBridge complete live prompt, extension pass-through, detach disconnect, and background wake', async t => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-the-harness-e2e-'))
  const dataDir = join(tempRoot, 'data')
  mkdirSync(join(dataDir, 'host'), { recursive: true })
  t.after(() => { rmSync(tempRoot, { recursive: true, force: true }) })

  let latestSse: FakeHttpResponse | undefined
  let streamCount = 0
  let hostStopCalls = 0
  let closeCalls = 0
  const httpRequest = createFakeHttpTransport((req, res) => {
    const url = new URL(req.path, 'http://127.0.0.1')
    if (url.pathname === '/api/host') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ version: '0.87.0', pid: 555, open: 1, running: true }))
      return
    }
    if (url.pathname === '/api/conversations' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ run: 'e2e-run-1', session: 'e2e-run-1' }))
      return
    }
    if (url.pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify([]))
      return
    }
    if (url.pathname === '/api/stream') {
      streamCount += 1
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      latestSse = res
      return
    }
    if (url.pathname === '/api/conversations/message') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      setTimeout(() => {
        latestSse?.write('id: 1\nevent: record\ndata: {"seq":1,"event":"note","note":"reflexes","nodes":{"repo_watch":"began 4, did its work 4, did not 0"}}\n\n')
        latestSse?.write('id: 2\nevent: record\ndata: {"seq":2,"event":"finish","text":"Hello from real AcpSessionManager + runAcpBridge"}\n\n')
      }, 10)
      return
    }
    if (url.pathname === '/api/conversations/close') {
      closeCalls += 1
      res.writeHead(200)
      res.end('{}')
      return
    }
    if (url.pathname === '/api/host/stop') {
      hostStopCalls += 1
      res.writeHead(200)
      res.end('{}')
      return
    }
    res.writeHead(404)
    res.end()
  })

  writeFileSync(
    join(dataDir, 'host', 'host.json'),
    JSON.stringify({ url: 'http://127.0.0.1:8780', token: 'e2e-tok', version: '0.87.0' }),
  )

  const ctx = new Context()
  ctx.provide('workingDirectory', { defaultDirectory: tempRoot })
  createMemoryStorage(ctx)
  ctx.provide('logger', { warn() {}, info() {}, debug() {}, error() {} })

  const nativeLogs = new Map<string, { type: string; data: Record<string, unknown> }[]>()
  const liveSessions = new Map<string, { id: string; cwd: string; events: { type: string; data: Record<string, unknown> }[]; append(batch: readonly unknown[]): { seq: number; type: string; data: Record<string, unknown> }[] }>()
  const getOrCreateSession = (id: string, cwd: string) => {
    let rec = liveSessions.get(id)
    if (!rec) {
      const events = nativeLogs.get(id) ?? []
      nativeLogs.set(id, events)
      rec = {
        id,
        cwd,
        events,
        append(batch) {
          const added: { seq: number; type: string; data: Record<string, unknown> }[] = []
          for (const item of batch) {
            const [type, data] = item as [string, Record<string, unknown>]
            const ev = { seq: events.length, type, data: structuredClone(data) }
            events.push(ev)
            added.push(ev)
          }
          return added
        },
      }
      liveSessions.set(id, rec)
    }
    return rec
  }
  ctx.provide('sessionData', {
    async create(id: string, meta: { cwd: string }) {
      const session = getOrCreateSession(id, meta.cwd)
      return { session, async flush() {}, async close() {} }
    },
    async open(id: string) {
      const session = getOrCreateSession(id, tempRoot)
      return { session, async flush() {}, async close() {} }
    },
  })
  ctx.provide('sessions', {
    get(id: string) { return liveSessions.get(id) },
    prepare(data: { session: ReturnType<typeof getOrCreateSession> }) { return data.session },
    enter(session: ReturnType<typeof getOrCreateSession>) {
      liveSessions.set(session.id, session)
      return () => { if (liveSessions.get(session.id) === session) liveSessions.delete(session.id) }
    },
    announce() {},
    async flush() {},
  })

  const adapter = new HarnessAdapter({
    env: { ...process.env, HARNESS_DATA: dataDir },
    httpRequest,
    cliRunner: async () => ({ exitCode: 0, stdout: 'harness 0.87.0\n', stderr: '' }),
  })

  // Spawn `runAcpBridge` in-process over PassThrough streams wrapped as a DSH SubprocessHandle.
  const spawnBridge = () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const done = runAcpBridge({ input: stdin, output: stdout, adapter, cwd: tempRoot }).then(() => {
      stdout.end()
      stderr.end()
      return { exitCode: 0, signal: null }
    })
    return {
      pid: 12345,
      stdin,
      stdout,
      stderr,
      done,
      terminate: () => { stdin.end() },
      waitForExit: async () => true,
    }
  }

  const acpConfig = normalizeConfig({
    profiles: [
      { id: 'the-harness', label: 'The Harness', command: 'node', args: ['acp-bridge.js'], idleTimeoutMs: 0, teardownMode: 'detach' },
    ],
    disposeEofGraceMs: 30,
    disposeGraceMs: 25,
  })
  const manager = new AcpSessionManager(ctx, acpConfig, spawnBridge as never)
  await manager.open()
  const acpService = manager.createCompanionService()

  const settings = new HarnessSettingsStore(ctx)
  await settings.open()
  const bridge = new HarnessCompanionBridge(adapter, settings)
  bridge.attachAcpSessions(acpService)

  t.after(async () => {
    bridge.dispose()
    await settings.dispose()
    await manager.dispose()
    await ctx.fiber.dispose()
  })

  // 1. Real AcpSessionManager creates conversation through `runAcpBridge` and receives reply + extension reflexes.
  const convId = await manager.act({
    action: 'create',
    profileId: 'the-harness',
    cwd: tempRoot,
    initialPrompt: 'hello harness',
  })
  assert.ok(convId)
  await waitUntil(() => manager.conversation(convId)?.status === 'idle')

  const afterPrompt = manager.conversation(convId)!
  assert.equal(afterPrompt.acpSessionId, 'e2e-run-1')
  assert.equal(afterPrompt.live, true)
  const firstEvents = nativeLogs.get(convId) ?? []
  const assistantText = (ev: { type: string; data: Record<string, unknown> }) =>
    ev.type === 'assistant/message'
      ? ((ev.data.message as { content?: { type: string; text?: string }[] })?.content ?? [])
          .filter(b => b.type === 'text')
          .map(b => b.text ?? '')
          .join('')
      : ''
  const userText = (ev: { type: string; data: Record<string, unknown> }) =>
    ev.type === 'user/message'
      ? ((ev.data.content as { type: string; text?: string }[] | undefined) ?? [])
          .filter(b => b.type === 'text')
          .map(b => b.text ?? '')
          .join('')
      : ''
  assert.ok(firstEvents.some(ev => ev.type === 'user/message' && userText(ev).includes('hello harness')))
  assert.ok(firstEvents.some(ev => assistantText(ev).includes('Hello from real AcpSessionManager')))

  // Companion inspector saw `x-harness/reflexes` forwarded in memory via `acpSessions.onExtension` without polluting entries.
  const snap = await bridge.getInspectorSnapshot({ conversationId: convId })
  assert.equal(snap.tree.some(n => n.name === 'repo_watch' && n.absorbedCount === 4), true)

  // 2. Disconnect with `teardownMode: 'detach'` -> stdio bridge exits cleanly without closing Session Host run.
  await manager.act({ action: 'disconnect', id: convId })
  assert.equal(manager.conversation(convId)?.live, false)
  assert.equal(closeCalls, 0)
  assert.equal(hostStopCalls, 0)

  // 3. Reconcile companion wake stream -> now that conversation is detached, bridge opens SSE stream #2.
  await bridge.reconcileWakeStreams()
  await waitUntil(() => streamCount >= 2)

  // 4. Emit background Session Host wake -> AcpSessionManager records real `kind: 'wake'` turn + assistant message.
  latestSse!.write('id: 3\nevent: record\ndata: {"seq":3,"event":"REFLEX_FAILED","source":"repo_watch","text":"Unexpected dirty tree"}\n\n')
  latestSse!.write('id: 4\nevent: record\ndata: {"seq":4,"event":"finish","text":"Inspected unexpected repo change"}\n\n')

  await waitUntil(() => {
    const conv = manager.conversation(convId)
    const events = nativeLogs.get(convId) ?? []
    return conv !== undefined
      && conv.status === 'idle'
      && events.some(e => e.type === 'user/message' && (e.data.source as { acpWake?: unknown })?.acpWake !== undefined)
      && events.some(e => assistantText(e).includes('Inspected unexpected repo change'))
  })
  const finalEvents = nativeLogs.get(convId) ?? []
  const wakeEvent = finalEvents.find(e => e.type === 'user/message' && (e.data.source as { acpWake?: { source?: string; trigger?: string } })?.acpWake !== undefined)
  const wakeMeta = (wakeEvent?.data.source as { acpWake?: { source?: string; trigger?: string } } | undefined)?.acpWake
  assert.equal(wakeMeta?.source, 'the-harness:bt')
  assert.equal(wakeMeta?.trigger, 'repo_watch')
})
