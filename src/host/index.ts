/**
 * Host half of `@miorin/dsh-the-harness`.
 *
 * Keeps startup non-blocking: attaches `storageDomain` and `workingDirectory`
 * lazily when present, registers authenticated `/api/the-harness/*` routes on
 * `connection`, and dynamically links with `@miorin/dsh-acp-agents`'s optional
 * `acpSessions` Cordis service whenever it is active (standalone or via Runtime Atlas).
 *
 * Never spawns orphan daemons and never stops a user's external `harness` Session Host.
 *
 * @module @miorin/dsh-the-harness
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-working-directory'
import type { AcpSessionsService } from '@miorin/dsh-acp-agents/companion'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerFetchRoute } from '@miorin/dsh-http-bridge/host'
import { HarnessCompanionBridge } from '../lib/companion-bridge.js'
import { HarnessAdapter } from '../lib/harness-adapter.js'
import { registerHarnessRoutes } from '../lib/routes.js'
import { HarnessSettingsStore } from '../lib/settings-store.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    acpSessions: AcpSessionsService
  }
}

export const name = 'dsh-the-harness'

function readDefaultCwd(ctx: Context): string {
  const wd = (ctx as { get?: (key: string) => unknown }).get?.('workingDirectory') as
    | { readonly defaultDirectory?: string }
    | undefined
  return typeof wd?.defaultDirectory === 'string' && wd.defaultDirectory.trim() !== ''
    ? wd.defaultDirectory
    : process.cwd()
}

export function apply(ctx: Context): void {
  const settings = new HarnessSettingsStore(ctx)
  const ready = settings.open()
  const adapter = new HarnessAdapter({
    commandOverride: () => settings.harnessCommand(),
  })
  const here = dirname(fileURLToPath(import.meta.url))
  const bridgeScriptPath = resolve(join(here, 'lib', 'acp-bridge.js'))
  const bridge = new HarnessCompanionBridge(adapter, settings, {
    bridgeScriptPath,
    defaultCwd: () => readDefaultCwd(ctx),
  })

  ctx.effect(() => () => {
    bridge.dispose()
    return settings.dispose()
  }, 'dsh-the-harness: host lifecycle')

  ctx.inject(['connection'], scope => {
    scope.effect(() => {
      const lifetime = new AbortController()
      const bridgeDisposers: Array<() => Promise<void>> = []
      const disposeRoutes = registerHarnessRoutes({
        fetch: {
          register(route) {
            const dispose = registerFetchRoute(scope.connection, {
              path: route.path,
              methods: route.methods,
              requestBody: route.requestBody,
              description: `dsh-the-harness: ${route.path}`,
              signal: lifetime.signal,
              handle: request => route.fetch(request),
            })
            bridgeDisposers.push(dispose)
            return () => { void dispose() }
          },
        },
      }, settings, bridge, ready)
      return async () => {
        lifetime.abort()
        disposeRoutes()
        await Promise.allSettled(bridgeDisposers.map(dispose => dispose()))
      }
    }, 'dsh-the-harness: routes')
  })

  // Dynamically attach to `@miorin/dsh-acp-agents`'s Host companion service whenever active.
  ctx.inject(['acpSessions'], scope => {
    scope.effect(() => bridge.attachAcpSessions(scope.acpSessions), 'dsh-the-harness: acpSessions bridge')
  })
}
