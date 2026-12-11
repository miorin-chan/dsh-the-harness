import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { runAcpBridge } from '../lib/acp-bridge.js'
import { HarnessAdapter } from '../lib/harness-adapter.js'
import { createFakeHttpTransport, type FakeHttpResponse } from '../fixtures/fake-host-http.mts'

interface JsonRpcFrame {
  readonly id?: string | number
  readonly method?: string
  readonly params?: Record<string, unknown>
  readonly result?: Record<string, unknown>
  readonly error?: { readonly code: number; readonly message: string }
}

test('built-in ACP v1 bridge supports initialize, session/new, prompt, permission confirm, extension notifications, autonomous wake, detach EOF, and session/load', async t => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-the-harness-acp-'))
  const dataDir = join(tempRoot, 'data')
  mkdirSync(join(dataDir, 'host'), { recursive: true })
  t.after(() => { rmSync(tempRoot, { recursive: true, force: true }) })

  let sseRes: FakeHttpResponse | undefined
  let closeCalls = 0
  let hostStopCalls = 0
  const confirmed: Record<string, unknown>[] = []
  const historyRecords: Record<string, unknown>[] = [
    { seq: 1, event: 'model_reply', text: 'old history that must not replay on load' },
  ]

  const httpRequest = createFakeHttpTransport((req, res) => {
    const url = new URL(req.path, 'http://127.0.0.1')
    const body = req.body.trim() !== '' ? JSON.parse(req.body) as Record<string, unknown> : {}
    if (url.pathname === '/api/host') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ version: '0.87.0', pid: 99, open: 1, running: true }))
      return
    }
    if (url.pathname === '/api/conversations' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ run: 'sess-harness-1', session: 'sess-harness-1' }))
      return
    }
    if (url.pathname === '/api/sessions/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ id: 'sess-harness-1', status: 'idle', live: true }))
      return
    }
    if (url.pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(historyRecords))
      return
    }
    if (url.pathname === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      sseRes = res
      return
    }
    if (url.pathname === '/api/conversations/message') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      setTimeout(() => {
        sseRes?.write('id: 2\nevent: record\ndata: {"seq":2,"event":"note","note":"reflexes","nodes":{"guard":"began 1, did its work 1, did not 0"}}\n\n')
        sseRes?.write('id: 3\nevent: record\ndata: {"seq":3,"event":"confirmation_request","request_id":"req-1","title":"Click Apply button"}\n\n')
      }, 10)
      return
    }
    if (url.pathname === '/api/conversations/confirm') {
      confirmed.push(body)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      setTimeout(() => {
        sseRes?.write('id: 4\nevent: record\ndata: {"seq":4,"event":"model_reply","presentation":{"kind":"finish","thought":"verified","body":"Done via Harness"}}\n\n')
      }, 10)
      return
    }
    if (url.pathname === '/api/conversations/close') {
      closeCalls += 1
      res.writeHead(200)
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (url.pathname === '/api/host/stop') {
      hostStopCalls += 1
      res.writeHead(200)
      res.end(JSON.stringify({ ok: true }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  writeFileSync(
    join(dataDir, 'host', 'host.json'),
    JSON.stringify({ url: 'http://127.0.0.1:8780', token: 'bridge-tok', version: '0.87.0' }),
  )

  const adapter = new HarnessAdapter({
    env: { ...process.env, HARNESS_DATA: dataDir },
    httpRequest,
    cliRunner: async () => ({ exitCode: 0, stdout: 'harness 0.87.0\n', stderr: '' }),
  })

  const input = new PassThrough()
  const output = new PassThrough()
  const received: JsonRpcFrame[] = []
  const waiters = new Map<string | number, (frame: JsonRpcFrame) => void>()

  createInterface({ input: output, crlfDelay: Infinity }).on('line', line => {
    const frame = JSON.parse(line) as JsonRpcFrame
    received.push(frame)
    if (frame.method === 'session/request_permission' && frame.id !== undefined) {
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: { outcome: { optionId: 'allow_once' } } })}\n`)
      return
    }
    if (frame.id !== undefined && waiters.has(frame.id)) {
      const resolve = waiters.get(frame.id)!
      waiters.delete(frame.id)
      resolve(frame)
    }
  })

  const bridgeDone = runAcpBridge({ input, output, adapter, cwd: tempRoot })
  const rpc = (id: number, method: string, params: Record<string, unknown> = {}) =>
    new Promise<JsonRpcFrame>(resolve => {
      waiters.set(id, resolve)
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })

  // 1. initialize -> advertises loadSession: true.
  const initRes = await rpc(1, 'initialize', { protocolVersion: 1 })
  assert.equal((initRes.result?.agentCapabilities as { loadSession?: boolean })?.loadSession, true)

  // 2. session/new -> attaches to Session Host.
  const newRes = await rpc(2, 'session/new', { cwd: tempRoot })
  assert.equal(newRes.result?.sessionId, 'sess-harness-1')

  // 3. session/prompt -> streams reflexes notification, permission roundtrip, thought + message chunks.
  const promptRes = await rpc(3, 'session/prompt', {
    sessionId: 'sess-harness-1',
    prompt: [{ type: 'text', text: 'run check' }],
  })
  assert.equal(promptRes.result?.stopReason, 'end_turn')
  assert.equal(confirmed.length, 1)
  assert.equal(confirmed[0]?.accept, true)
  assert.equal(confirmed[0]?.request_id, 'req-1')
  assert.equal(received.some(f => f.method === 'x-harness/reflexes'), true)
  assert.equal(
    received.some(f => f.method === 'session/update' && (f.params?.update as { sessionUpdate?: string })?.sessionUpdate === 'agent_message_chunk'),
    true,
  )

  // 4. Unsolicited background wake from Session Host while idle -> autonomous_turn_start / chunk / autonomous_turn_end.
  sseRes?.write('id: 5\nevent: record\ndata: {"seq":5,"event":"REFLEX_FAILED","source":"ci_watch","text":"Build broke"}\n\n')
  sseRes?.write('id: 6\nevent: record\ndata: {"seq":6,"event":"finish","text":"Auto-triaged build failure"}\n\n')
  await new Promise(resolve => setTimeout(resolve, 30))
  const updates = received
    .filter(f => f.method === 'session/update')
    .map(f => (f.params?.update as { sessionUpdate?: string })?.sessionUpdate)
  assert.ok(updates.includes('autonomous_turn_start'))
  assert.ok(updates.includes('autonomous_turn_end'))

  // 5. Detach cleanly on stdin EOF without closing the remote Session Host conversation or stopping the host.
  input.end()
  await bridgeDone
  assert.equal(closeCalls, 0, 'detach EOF must not close remote Session Host conversation')
  assert.equal(hostStopCalls, 0, 'detach EOF must not stop Session Host daemon')

  // 6. Verify session/load reconnects cleanly without replaying seq 1 history.
  const input2 = new PassThrough()
  const output2 = new PassThrough()
  const received2: JsonRpcFrame[] = []
  const waiters2 = new Map<string | number, (frame: JsonRpcFrame) => void>()
  createInterface({ input: output2, crlfDelay: Infinity }).on('line', line => {
    const frame = JSON.parse(line) as JsonRpcFrame
    received2.push(frame)
    if (frame.id !== undefined && waiters2.has(frame.id)) {
      const resolve = waiters2.get(frame.id)!
      waiters2.delete(frame.id)
      resolve(frame)
    }
  })
  const bridgeDone2 = runAcpBridge({ input: input2, output: output2, adapter, cwd: tempRoot })
  const rpc2 = (id: number, method: string, params: Record<string, unknown> = {}) =>
    new Promise<JsonRpcFrame>(resolve => {
      waiters2.set(id, resolve)
      input2.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  await rpc2(1, 'initialize', { protocolVersion: 1 })
  const loadRes = await rpc2(2, 'session/load', { sessionId: 'sess-harness-1', cwd: tempRoot })
  assert.ok(Array.isArray(loadRes.result?.configOptions))
  assert.equal(
    received2.some(f => f.method === 'session/update' && JSON.stringify(f.params).includes('old history')),
    false,
    'session/load must not replay historical messages',
  )
  input2.end()
  await bridgeDone2
})
