import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { Context } from '@deepseek-ai/cordis'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import type { AcpActiveSessionService, AcpActiveSessionSnapshot } from '@miorin/dsh-acp-agents/companion'
import React, { createElement, type ComponentType } from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { HarnessCompanionBridge } from '../lib/companion-bridge.js'
import { HarnessAdapter } from '../lib/harness-adapter.js'
import {
  HARNESS_DRY_RUN_PATH,
  HARNESS_GOVERNANCE_PATH,
  HARNESS_SETTINGS_PATH,
} from '../lib/protocol.js'
import { registerHarnessRoutes } from '../lib/routes.js'
import { HarnessSettingsStore } from '../lib/settings-store.js'
import { inspectorLabels, settingsLabels } from '../src/client/locales.ts'

const nodeRequire = createRequire(import.meta.url)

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

function loadBuiltClientModule(): {
  readonly inject: readonly string[]
  readonly apply: (ctx: unknown) => void
  readonly AcpCompanionOverlay: ComponentType<Record<string, unknown>>
} {
  const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const code = readFileSync(join(pkgRoot, 'client.js'), 'utf8')
  const jsxRuntime = nodeRequire('react/jsx-runtime') as unknown

  const primitivesStub = {
    Button: (props: Record<string, unknown>) => createElement('button', {
      type: 'button',
      disabled: props.disabled,
      onClick: props.onClick,
      'aria-label': props['aria-label'],
    }, props.children as React.ReactNode),
    Input: (props: Record<string, unknown>) => createElement('input', {
      id: props.id,
      value: props.value,
      placeholder: props.placeholder,
      onChange: props.onChange,
      onBlur: props.onBlur,
    }),
    Switch: (props: Record<string, unknown>) => createElement('input', {
      type: 'checkbox',
      'aria-label': props.label,
      checked: Boolean(props.checked),
      disabled: Boolean(props.disabled),
      onChange: () => { (props.onChange as ((v: boolean) => void) | undefined)?.(!props.checked) },
    }),
    SegmentedControl: (props: Record<string, unknown>) => {
      const options = (props.options as { value: string; label: string }[] | undefined) ?? []
      return createElement(
        'div',
        { role: 'tablist', 'aria-label': props.label },
        options.map(opt => createElement('button', {
          key: opt.value,
          type: 'button',
          role: 'tab',
          'aria-selected': opt.value === props.value,
          onClick: () => { (props.onChange as ((v: string) => void) | undefined)?.(opt.value) },
        }, opt.label)),
      )
    },
    StateDot: (props: Record<string, unknown>) => createElement('span', { 'data-state-dot': props.state }),
    IconCloseOutlineRegular: () => createElement('span', null, 'x'),
    IconRefreshOutlineRegular: () => createElement('span', null, 'r'),
  }

  let loadedFactory: ((req: (id: string) => unknown) => Record<string, unknown>) | undefined
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(entry: { factory: (req: (id: string) => unknown) => Record<string, unknown> }) {
          loadedFactory = entry.factory
        },
      },
    },
    console,
    setTimeout,
    clearTimeout,
    AbortController,
    URLSearchParams,
    fetch: (...args: unknown[]) => (globalThis.fetch as (...a: unknown[]) => unknown)(...args),
    EventSource: undefined,
    navigator: globalThis.navigator,
    document: undefined,
  }
  vm.runInNewContext(code, sandbox)
  assert.ok(loadedFactory, 'client.js must register a __ModuleLoader__ factory')
  const mod = loadedFactory(id => {
    if (id === 'react') return React
    if (id === 'react/jsx-runtime') return jsxRuntime
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitivesStub
    throw new Error(`unexpected client external require: ${id}`)
  })
  return mod as unknown as {
    readonly inject: readonly string[]
    readonly apply: (ctx: unknown) => void
    readonly AcpCompanionOverlay: ComponentType<Record<string, unknown>>
  }
}

test('HTTP routes validate settings, dry-run, and governance payloads with paired valid & atomic HTTP 400 rejections', async t => {
  const ctx = new Context()
  createMemoryStorage(ctx)
  const settings = new HarnessSettingsStore(ctx)
  await settings.open()
  const adapter = new HarnessAdapter({
    cliRunner: async () => ({ exitCode: 0, stdout: 'harness 0.87.0\n', stderr: '' }),
  })
  const bridge = new HarnessCompanionBridge(adapter, settings)
  const routes = new Map<string, ConnectionFetchRoute>()
  const disposeRoutes = registerHarnessRoutes({
    fetch: {
      register(route) {
        routes.set(route.path, route)
        return () => { routes.delete(route.path) }
      },
    },
  }, settings, bridge)
  t.after(async () => {
    disposeRoutes()
    bridge.dispose()
    await settings.dispose()
    await ctx.fiber.dispose()
  })

  const post = (path: string, body: string) =>
    routes.get(path)!.fetch(new Request(`http://dsh.local${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    }))

  // 1. Settings valid update + reset.
  const okPatch = await post(HARNESS_SETTINGS_PATH, JSON.stringify({
    wakeBridgeEnabled: false,
    profileIds: ['the-harness', 'custom-bt'],
    pollIntervalMs: 3000,
    harnessCommand: '/opt/bin/harness',
  }))
  assert.equal(okPatch.status, 200)
  const patched = (await okPatch.json()) as { ok: boolean; settings: { wakeBridgeEnabled: boolean; pollIntervalMs: number; hasOverrides: boolean } }
  assert.equal(patched.ok, true)
  assert.equal(patched.settings.wakeBridgeEnabled, false)
  assert.equal(patched.settings.pollIntervalMs, 3000)
  assert.equal(patched.settings.hasOverrides, true)

  // Paired invalid settings payloads -> atomic 400, no state mutation.
  const invalidSettings: readonly string[] = [
    '{broken-json',
    '[]',
    JSON.stringify({ unknownField: 1 }),
    JSON.stringify({ wakeBridgeEnabled: 'no' }),
    JSON.stringify({ pollIntervalMs: 100 }),
    JSON.stringify({ pollIntervalMs: 999_999 }),
    JSON.stringify({ profileIds: [] }),
    JSON.stringify({ profileIds: ['bad profile!'] }),
    JSON.stringify({ harnessCommand: 'bad\ncommand' }),
    JSON.stringify({ wakeBridgeEnabled: true, pollIntervalMs: -5 }), // partial invalid -> atomic reject
  ]
  for (const body of invalidSettings) {
    const res = await post(HARNESS_SETTINGS_PATH, body)
    assert.equal(res.status, 400, `expected 400 for settings body: ${body}`)
  }
  assert.equal(settings.wakeBridgeEnabled(), false, 'rejected partial patch must not mutate wakeBridgeEnabled')

  // Reset restores defaults cleanly.
  const resetRes = await post(HARNESS_SETTINGS_PATH, JSON.stringify({ reset: true }))
  assert.equal(resetRes.status, 200)
  assert.equal(settings.wakeBridgeEnabled(), true)
  assert.equal(settings.view().hasOverrides, false)

  // 2. Dry-run valid & invalid payloads.
  const dryOk = await post(HARNESS_DRY_RUN_PATH, JSON.stringify({ event: 'tick', facts: { ok: true } }))
  assert.equal(dryOk.status, 200)
  assert.equal(((await dryOk.json()) as { ok: boolean }).ok, true)

  for (const body of ['{bad', JSON.stringify({ event: '' }), JSON.stringify({ event: 'tick', facts: [] })]) {
    assert.equal((await post(HARNESS_DRY_RUN_PATH, body)).status, 400)
  }

  // 3. Governance valid & invalid payloads.
  const govOk = await post(HARNESS_GOVERNANCE_PATH, JSON.stringify({ action: 'setWakeBridge', enabled: false }))
  assert.equal(govOk.status, 200)
  assert.equal(settings.wakeBridgeEnabled(), false)

  for (const body of [
    JSON.stringify({ action: 'setWakeBridge', enabled: 'false' }),
    JSON.stringify({ action: 'unknownAction' }),
    JSON.stringify({ action: 'promoteCandidate', cwd: '', candidateId: 'x' }),
  ]) {
    assert.equal((await post(HARNESS_GOVERNANCE_PATH, body)).status, 400)
  }
})

test('all 8 locale JSON files and UI dictionaries maintain exact key parity', () => {
  const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const locales = ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'] as const

  for (const lang of locales) {
    const meta = JSON.parse(readFileSync(join(pkgRoot, 'locale', `${lang}.json`), 'utf8')) as {
      meta?: { title?: string; description?: string; detail?: string }
    }
    assert.ok(meta.meta?.title && meta.meta.title.trim().length > 0, `locale/${lang}.json title`)
    assert.ok(meta.meta?.description && meta.meta.description.trim().length > 0, `locale/${lang}.json description`)
    const detail = lang === 'en' ? 'docs/DETAIL.md' : lang === 'zh' ? 'docs/DETAIL.zh.md' : undefined
    assert.equal(meta.meta?.detail, detail, `locale/${lang}.json detail`)
  }

  const enInspectorKeys = Object.keys(inspectorLabels.en).sort()
  const enSettingsKeys = Object.keys(settingsLabels.en).sort()
  for (const lang of locales) {
    assert.deepEqual(Object.keys(inspectorLabels[lang]).sort(), enInspectorKeys)
    assert.deepEqual(Object.keys(settingsLabels[lang]).sort(), enSettingsKeys)
  }
})

test('built client.js registers detail settings, right-sidebar tab, and gates AcpCompanionOverlay to configured Harness profiles', async t => {
  const globals = globalThis as Record<string, unknown>
  const prevAct = globals.IS_REACT_ACT_ENVIRONMENT
  const prevFetch = globals.fetch
  globals.IS_REACT_ACT_ENVIRONMENT = true
  globals.fetch = async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.includes(HARNESS_SETTINGS_PATH)) {
      return Response.json({
        ok: true,
        settings: {
          harnessCommand: '',
          profileIds: ['the-harness', 'harness'],
          wakeBridgeEnabled: true,
          pollIntervalMs: 5000,
          hasOverrides: false,
        },
      })
    }
    return Response.json({
      ok: true,
      status: {
        cli: { available: true, command: 'harness', version: '0.87.0' },
        daemon: { online: false, compatibility: 'offline', startGuidance: 'python3 -m harness.host.server' },
        bridge: {
          acpCompanionConnected: true,
          wakeBridgeEnabled: true,
          bridgeScriptPath: '/tmp/acp-bridge.js',
          profileSnippetYaml: '- id: the-harness',
          matchedConversations: [],
        },
        securityNotice: { osSandboxed: false, autoPackageInstallPossible: true, desktopScreenshotsInTrace: true },
      },
      snapshot: {
        status: {
          cli: { available: true, command: 'harness', version: '0.87.0' },
          daemon: { online: false, compatibility: 'offline', startGuidance: 'python3 -m harness.host.server' },
          bridge: {
            acpCompanionConnected: true,
            wakeBridgeEnabled: true,
            bridgeScriptPath: '/tmp/acp-bridge.js',
            profileSnippetYaml: '- id: the-harness',
            matchedConversations: [],
          },
          securityNotice: { osSandboxed: false, autoPackageInstallPossible: true, desktopScreenshotsInTrace: true },
        },
        tree: [],
        stats: { totalNodes: 0, absorbedZeroToken: 0, modelWakes: 0 },
        blackboard: { entries: [], recentWakes: [], activeWorkers: [] },
        libraryEntries: [],
        candidates: [],
        treeSourceLabel: 'none',
      },
    })
  }
  t.after(() => {
    globals.IS_REACT_ACT_ENVIRONMENT = prevAct
    globals.fetch = prevFetch
  })

  const clientMod = loadBuiltClientModule()
  assert.deepEqual([...clientMod.inject], ['slots', 'locale'])

  const registeredSlots = new Map<string, ComponentType<Record<string, unknown>>>()
  const registeredLocales = new Set<string>()
  const registeredTabs = new Set<string>()
  const effects: (() => void)[] = []

  let activeSnapshot: AcpActiveSessionSnapshot = { panelActive: false, view: 'none' }
  const snapshotListeners = new Set<() => void>()
  const activeSessionService: AcpActiveSessionService = {
    getSnapshot: () => activeSnapshot,
    subscribe: fn => {
      snapshotListeners.add(fn)
      return () => { snapshotListeners.delete(fn) }
    },
  }
  const emitSnapshot = (next: AcpActiveSessionSnapshot) => {
    activeSnapshot = next
    for (const fn of snapshotListeners) fn()
  }

  const fakeCtx = {
    locale: {
      register(ns: string) {
        registeredLocales.add(ns)
        return () => { registeredLocales.delete(ns) }
      },
      bind: () => (key: string) => key,
    },
    slots: {
      inject: (_name: string, register: () => () => void) => register(),
      register(opts: { name: string; key?: string; id?: string }, component: ComponentType<Record<string, unknown>>) {
        const key = `${opts.name}:${opts.key ?? opts.id ?? ''}`
        registeredSlots.set(key, component)
        return () => { registeredSlots.delete(key) }
      },
    },
    effect(fn: () => () => void) {
      effects.push(fn())
    },
    inject(deps: string[], fn: (scope: Record<string, unknown>) => void) {
      if (deps.includes('sidebarRightTabs')) {
        fn({
          sidebarRightTabs: {
            register(def: { id: string }) {
              registeredTabs.add(def.id)
              return () => { registeredTabs.delete(def.id) }
            },
          },
          effect: (cb: () => () => void) => { effects.push(cb()) },
        })
      }
      if (deps.includes('acpActiveSession')) {
        fn({
          acpActiveSession: activeSessionService,
          effect: (cb: () => () => void) => { effects.push(cb()) },
        })
      }
    },
  }

  clientMod.apply(fakeCtx)
  assert.equal(registeredLocales.has('dsh-the-harness'), true)
  assert.equal(registeredLocales.has('dsh-the-harness-settings'), true)
  assert.equal(registeredTabs.has('dsh-the-harness'), true)
  assert.equal(registeredSlots.has('plugins.bundle.config:@miorin/dsh-the-harness'), true)
  assert.equal(registeredSlots.has('sidebar.right.pane.tab:dsh-the-harness'), true)
  assert.equal(registeredSlots.has('shell.overlay:dsh-the-harness-acp-inspector'), true)

  // 1. Detail-page config returns null in summary view, renders controls in page view.
  const SettingsComp = registeredSlots.get('plugins.bundle.config:@miorin/dsh-the-harness')!
  let settingsTree!: ReactTestRenderer
  await act(async () => {
    settingsTree = create(createElement(SettingsComp, { view: 'summary', t: (k: string) => k }))
  })
  assert.equal(settingsTree.toJSON(), null)
  await act(async () => {
    settingsTree.update(createElement(SettingsComp, { view: 'page', t: (k: string) => k }))
  })
  assert.ok(settingsTree.toJSON() !== null)
  await act(async () => { settingsTree.unmount() })

  // 2. AcpCompanionOverlay renders nothing when panelActive:false or on unrelated profile ('codex'),
  //    and shows toggle pill + drawer when focused on 'the-harness'.
  const OverlayComp = registeredSlots.get('shell.overlay:dsh-the-harness-acp-inspector')!
  let overlayTree!: ReactTestRenderer
  await act(async () => {
    overlayTree = create(createElement(OverlayComp, {}))
  })
  assert.equal(overlayTree.toJSON(), null, 'must stay hidden when acp-sessions is inactive')

  await act(async () => {
    emitSnapshot({ panelActive: true, view: 'conversation', conversationId: 'c1', profileId: 'codex', cwd: '/tmp', status: 'idle', live: true })
  })
  assert.equal(overlayTree.toJSON(), null, 'must stay hidden for unrelated ACP profile codex')

  await act(async () => {
    emitSnapshot({ panelActive: true, view: 'conversation', conversationId: 'c2', profileId: 'the-harness', cwd: '/tmp', status: 'idle', live: true })
  })
  const pill = overlayTree.root.findByProps({ 'data-the-harness-overlay-pill': 'true' })
  assert.ok(pill, 'pill must appear when viewing a configured the-harness profile')

  const pillBtn = pill.findByType('button')
  await act(async () => {
    pillBtn.props.onClick()
  })
  const drawer = overlayTree.root.findByProps({ 'data-the-harness-drawer': 'true' })
  assert.ok(drawer, 'clicking pill must open the right-edge inspector drawer')
  await act(async () => { overlayTree.unmount() })

  // 3. Disposing all effects cleans up every locale, tab, and slot registration.
  for (const dispose of effects.reverse()) dispose()
  assert.equal(registeredLocales.size, 0)
  assert.equal(registeredTabs.size, 0)
  assert.equal(registeredSlots.size, 0)
})
