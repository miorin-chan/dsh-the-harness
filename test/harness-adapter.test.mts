import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { HarnessAdapter, parseHostAddress, type HarnessTraceRecord } from '../lib/harness-adapter.js'
import { createFakeHttpTransport } from '../fixtures/fake-host-http.mts'

test('parseHostAddress accepts loopback http URLs and rejects SSRF / malformed host.json payloads', () => {
  const valid = parseHostAddress({ url: 'http://127.0.0.1:8780', token: 'secret-token', pid: 1234, version: '0.87.0' })
  assert.equal(valid.ok, true)
  if (valid.ok) {
    assert.equal(valid.value.url, 'http://127.0.0.1:8780')
    assert.equal(valid.value.token, 'secret-token')
  }

  const localhostOk = parseHostAddress({ url: 'http://localhost:8780/', token: 'abc' })
  assert.equal(localhostOk.ok, true)

  const invalidCases: readonly unknown[] = [
    null,
    'string',
    { url: 'http://127.0.0.1:8780' },
    { token: 'abc' },
    { url: 'https://127.0.0.1:8780', token: 'abc' },
    { url: 'http://169.254.169.254:80', token: 'abc' },
    { url: 'http://example.com:8780', token: 'abc' },
    { url: 'http://user:pass@127.0.0.1:8780', token: 'abc' },
    { url: 'not-a-url', token: 'abc' },
  ]
  for (const raw of invalidCases) {
    const parsed = parseHostAddress(raw)
    assert.equal(parsed.ok, false, `expected rejection for ${JSON.stringify(raw)}`)
  }
})

test('HarnessAdapter probes live Session Host HTTP/SSE, streams records, and degrades gracefully on 404/offline', async t => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-the-harness-adapter-'))
  const dataDir = join(tempRoot, 'data')
  const homeDir = join(tempRoot, 'home')
  mkdirSync(join(dataDir, 'host'), { recursive: true })
  mkdirSync(join(homeDir, 'libraries', 'demo-lib', 'reactive'), { recursive: true })
  mkdirSync(join(homeDir, 'libraries', 'demo-lib', 'candidates'), { recursive: true })
  writeFileSync(
    join(homeDir, 'libraries', 'demo-lib', 'index.json'),
    JSON.stringify({ entries: { 'reactive/watch_ci.py': { evidence: 'validated', test_runs: 4, uses: 9 } } }),
  )
  writeFileSync(join(homeDir, 'libraries', 'demo-lib', 'reactive', 'watch_ci.py'), 'def check(view): return True\n')
  writeFileSync(join(homeDir, 'libraries', 'demo-lib', 'candidates', 'draft_rule.py'), 'def draft(view): return False\n')
  t.after(() => { rmSync(tempRoot, { recursive: true, force: true }) })

  let return404ForHost = false
  const httpRequest = createFakeHttpTransport((req, res) => {
    if (req.headers['x-session-api-key'] !== 'tok-42') {
      res.writeHead(401)
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    const url = new URL(req.path, 'http://127.0.0.1')
    if (url.pathname === '/api/host') {
      if (return404ForHost) {
        res.writeHead(404)
        res.end('not found')
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        version: '0.87.0',
        pid: 4242,
        open: 1,
        running: true,
        idle_seconds: 12.5,
        packages: ['computer 0.87.0 /tmp/pkg'],
      }))
      return
    }
    if (url.pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify([
        { seq: 1, event: 'note', note: 'reflexes', nodes: { guard: 'began 2, did its work 2, did not 0' } },
      ]))
      return
    }
    if (url.pathname === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('id: 2\nevent: record\ndata: {"seq":2,"event":"REFLEX_ACTED","source":"guard"}\n\n')
      res.write('event: end\ndata: {}\n\n')
      res.end()
      return
    }
    res.writeHead(404)
    res.end()
  })

  const env = { ...process.env, HARNESS_DATA: dataDir, HARNESS_HOME: homeDir }
  const adapter = new HarnessAdapter({
    env,
    httpRequest,
    cliRunner: async () => ({ exitCode: 0, stdout: 'harness 0.87.0\n', stderr: '' }),
  })

  // 1. Offline when host.json is absent; disk libraries still readable.
  const offlineProbe = await adapter.probeDaemon()
  assert.equal(offlineProbe.status.online, false)
  assert.equal(offlineProbe.status.compatibility, 'offline')
  const diskLibs = await adapter.readLibraries()
  assert.equal(diskLibs.some(e => e.name === 'watch_ci' && e.evidence === 'validated' && e.uses === 9), true)
  assert.equal(diskLibs.some(e => e.name === 'draft_rule.py' && e.evidence === 'candidate'), true)

  // 2. Write valid host.json and verify compatible daemon probe + events + SSE stream.
  writeFileSync(
    join(dataDir, 'host', 'host.json'),
    JSON.stringify({ url: 'http://127.0.0.1:8780', token: 'tok-42', pid: 4242, version: '0.87.0' }),
  )
  const cli = await adapter.probeCli()
  assert.equal(cli.available, true)
  assert.equal(cli.version, '0.87.0')

  const onlineProbe = await adapter.probeDaemon()
  assert.equal(onlineProbe.status.online, true)
  assert.equal(onlineProbe.status.compatibility, 'compatible')
  assert.equal(onlineProbe.status.openSessions, 1)

  const ev = await adapter.fetchRunEvents('sess-1', -1, onlineProbe.address)
  assert.equal(ev.records.length, 1)
  assert.equal(ev.records[0]?.note, 'reflexes')

  const streamed: HarnessTraceRecord[] = []
  await new Promise<void>((resolve, reject) => {
    const controller = new AbortController()
    adapter.openRunStream('sess-1', 1, {
      onRecord: rec => { streamed.push(rec) },
      onEnd: () => resolve(),
      onError: reject,
    }, controller.signal, onlineProbe.address)
  })
  assert.equal(streamed.length, 1)
  assert.equal(streamed[0]?.event, 'REFLEX_ACTED')

  // 3. Simulate upstream HTTP 404 endpoint drift -> degraded mode without crashing.
  return404ForHost = true
  const degradedProbe = await adapter.probeDaemon()
  assert.equal(degradedProbe.status.online, true)
  assert.equal(degradedProbe.status.compatibility, 'degraded')

  // 4. Tampered non-loopback host.json -> rejected as incompatible.
  writeFileSync(
    join(dataDir, 'host', 'host.json'),
    JSON.stringify({ url: 'http://evil.example:8780', token: 'tok-42' }),
  )
  const rejectedProbe = await adapter.probeDaemon()
  assert.equal(rejectedProbe.status.online, false)
  assert.equal(rejectedProbe.status.compatibility, 'incompatible')
  assert.match(rejectedProbe.status.error ?? '', /non-loopback/i)
})

test('live read-only CLI probe against installed harness 0.87+ binary (when present on host)', async t => {
  const adapter = new HarnessAdapter()
  const cli = await adapter.probeCli()
  if (!cli.available) {
    t.skip('harness CLI is not installed on this machine')
    return
  }
  assert.ok(cli.version && /^\d+\.\d+\.\d+/.test(cli.version), `expected semver version, got ${String(cli.version)}`)
  const libs = await adapter.cliListLibraries()
  assert.equal(libs.ok, true, `harness library ls --json failed: ${libs.error ?? 'unknown'}`)
})
