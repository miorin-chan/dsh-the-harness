/**
 * Authenticated HTTP + SSE routes (`/api/the-harness/*`) registered on DSH's
 * `connection.fetch` router.
 *
 * Strictly enforces input validation (atomic HTTP 400 on malformed payloads) and
 * keeps governance actions (`setWakeBridge`, `promoteCandidate`, `rejectCandidate`)
 * human-only via authenticated UI routes (never registered as model tools).
 *
 * @module @miorin/dsh-the-harness/routes
 */

import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import type { HarnessCompanionBridge } from './companion-bridge.js'
import {
  HARNESS_DRY_RUN_PATH,
  HARNESS_EVENTS_PATH,
  HARNESS_GOVERNANCE_PATH,
  HARNESS_INSPECTOR_PATH,
  HARNESS_SETTINGS_PATH,
  HARNESS_STATUS_PATH,
  type HarnessDryRunRequest,
  type HarnessGovernanceRequest,
} from './protocol.js'
import { HarnessSettingsStore, HarnessSettingsValidationError } from './settings-store.js'
import { applyWorkspaceCandidateAction } from './tree-inspector.js'

const MAX_BODY_BYTES = 128 * 1024

interface ConnectionLike {
  readonly fetch: {
    register(route: ConnectionFetchRoute): () => void
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  })
}

function errorResponse(code: string, message: string, status: number): Response {
  return jsonResponse({ ok: false, error: { code, message } }, status)
}

async function readJsonBody(request: Request): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  let text: string
  try {
    text = await request.text()
  } catch {
    return { ok: false, response: errorResponse('invalid-body', 'could not read request body', 400) }
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) {
    return { ok: false, response: errorResponse('payload-too-large', 'request body exceeds limit', 413) }
  }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false, response: errorResponse('invalid-json', 'request body must be valid JSON', 400) }
  }
}

function parseDryRunRequest(raw: unknown): HarnessDryRunRequest | string {
  if (!isPlainObject(raw)) return 'dry-run payload must be a JSON object'
  const event = typeof raw.event === 'string' ? raw.event.trim() : ''
  if (event === '' || event.length > 128) return 'event must be a non-empty string (<= 128 chars)'
  if (raw.facts !== undefined && !isPlainObject(raw.facts)) return 'facts must be a plain JSON object'
  const cwd = typeof raw.cwd === 'string' && raw.cwd.trim() !== '' ? raw.cwd.trim() : undefined
  const conversationId = typeof raw.conversationId === 'string' && raw.conversationId.trim() !== ''
    ? raw.conversationId.trim()
    : undefined
  const runId = typeof raw.runId === 'string' && raw.runId.trim() !== '' ? raw.runId.trim() : undefined
  return {
    event,
    facts: isPlainObject(raw.facts) ? raw.facts : {},
    ...cwd === undefined ? {} : { cwd },
    ...conversationId === undefined ? {} : { conversationId },
    ...runId === undefined ? {} : { runId },
  }
}

function parseGovernanceRequest(raw: unknown): HarnessGovernanceRequest | string {
  if (!isPlainObject(raw)) return 'governance payload must be a JSON object'
  if (raw.action === 'setWakeBridge') {
    if (typeof raw.enabled !== 'boolean') return 'setWakeBridge requires boolean enabled'
    return { action: 'setWakeBridge', enabled: raw.enabled }
  }
  if (raw.action === 'promoteCandidate' || raw.action === 'rejectCandidate') {
    const cwd = typeof raw.cwd === 'string' ? raw.cwd.trim() : ''
    const candidateId = typeof raw.candidateId === 'string' ? raw.candidateId.trim() : ''
    if (cwd === '' || candidateId === '') return `${raw.action} requires non-empty cwd and candidateId`
    return { action: raw.action, cwd, candidateId }
  }
  return 'unsupported governance action'
}

export function registerHarnessRoutes(
  connection: ConnectionLike,
  settings: HarnessSettingsStore,
  bridge: HarnessCompanionBridge,
  ready: Promise<void> = Promise.resolve(),
): () => void {
  const activeStreams = new Set<() => void>()

  const routes: readonly ConnectionFetchRoute[] = [
    {
      path: HARNESS_SETTINGS_PATH,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      async fetch(request: Request): Promise<Response> {
        await ready
        if (request.method === 'GET') {
          return jsonResponse({ ok: true, settings: settings.view() })
        }
        if (request.method !== 'POST') {
          return errorResponse('method-not-allowed', 'only GET and POST are allowed', 405)
        }
        const parsed = await readJsonBody(request)
        if (!parsed.ok) return parsed.response
        try {
          const updated = await settings.applyPatch(parsed.value)
          return jsonResponse({ ok: true, settings: updated })
        } catch (error) {
          if (error instanceof HarnessSettingsValidationError) {
            return errorResponse(error.code, error.message, 400)
          }
          return errorResponse('settings-error', error instanceof Error ? error.message : String(error), 500)
        }
      },
    },
    {
      path: HARNESS_STATUS_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      async fetch(request: Request): Promise<Response> {
        await ready
        if (request.method !== 'GET') {
          return errorResponse('method-not-allowed', 'only GET is allowed', 405)
        }
        const status = await bridge.getStatus()
        return jsonResponse({ ok: true, status })
      },
    },
    {
      path: HARNESS_INSPECTOR_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      async fetch(request: Request): Promise<Response> {
        await ready
        if (request.method !== 'GET') {
          return errorResponse('method-not-allowed', 'only GET is allowed', 405)
        }
        const url = new URL(request.url, 'http://dsh.local')
        const cwd = url.searchParams.get('cwd') ?? undefined
        const conversationId = url.searchParams.get('conversationId') ?? undefined
        const runId = url.searchParams.get('runId') ?? undefined
        const snapshot = await bridge.getInspectorSnapshot({
          ...cwd ? { cwd } : {},
          ...conversationId ? { conversationId } : {},
          ...runId ? { runId } : {},
        })
        return jsonResponse({ ok: true, snapshot })
      },
    },
    {
      path: HARNESS_DRY_RUN_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request: Request): Promise<Response> {
        await ready
        if (request.method !== 'POST') {
          return errorResponse('method-not-allowed', 'only POST is allowed', 405)
        }
        const parsed = await readJsonBody(request)
        if (!parsed.ok) return parsed.response
        const validated = parseDryRunRequest(parsed.value)
        if (typeof validated === 'string') {
          return errorResponse('invalid-dry-run', validated, 400)
        }
        const result = await bridge.runDryRun(validated)
        return jsonResponse(result)
      },
    },
    {
      path: HARNESS_GOVERNANCE_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request: Request): Promise<Response> {
        await ready
        if (request.method !== 'POST') {
          return errorResponse('method-not-allowed', 'only POST is allowed', 405)
        }
        const parsed = await readJsonBody(request)
        if (!parsed.ok) return parsed.response
        const validated = parseGovernanceRequest(parsed.value)
        if (typeof validated === 'string') {
          return errorResponse('invalid-governance', validated, 400)
        }
        try {
          if (validated.action === 'setWakeBridge') {
            const updated = await settings.applyPatch({ wakeBridgeEnabled: validated.enabled })
            return jsonResponse({
              ok: true,
              action: validated.action,
              wakeBridgeEnabled: updated.wakeBridgeEnabled,
              message: updated.wakeBridgeEnabled
                ? 'Autonomous wake bridge enabled'
                : 'Autonomous wake bridge paused',
            })
          }
          const outcome = applyWorkspaceCandidateAction(
            validated.cwd,
            validated.candidateId,
            validated.action === 'promoteCandidate' ? 'promote' : 'reject',
          )
          return jsonResponse({
            ok: true,
            action: validated.action,
            message: outcome.message,
          })
        } catch (error) {
          return errorResponse('governance-error', error instanceof Error ? error.message : String(error), 400)
        }
      },
    },
    {
      path: HARNESS_EVENTS_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      async fetch(request: Request): Promise<Response> {
        await ready
        if (request.method !== 'GET') {
          return errorResponse('method-not-allowed', 'only GET is allowed', 405)
        }
        const encoder = new TextEncoder()
        let closed = false
        let unsub: (() => void) | undefined
        let keepalive: ReturnType<typeof setInterval> | undefined

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const close = (): void => {
              if (closed) return
              closed = true
              activeStreams.delete(close)
              unsub?.()
              unsub = undefined
              if (keepalive !== undefined) {
                clearInterval(keepalive)
                keepalive = undefined
              }
              try {
                controller.close()
              } catch {
                // Already closed.
              }
            }
            activeStreams.add(close)
            const push = (event: string, data: unknown): void => {
              if (closed) return
              try {
                controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
              } catch {
                close()
              }
            }
            push('ready', { ok: true, at: Date.now() })
            unsub = bridge.subscribe(() => {
              push('change', { at: Date.now() })
            })
            keepalive = setInterval(() => {
              if (!closed) {
                try {
                  controller.enqueue(encoder.encode(': keepalive\n\n'))
                } catch {
                  close()
                }
              }
            }, 25_000)
            keepalive.unref?.()
            request.signal?.addEventListener('abort', close, { once: true })
          },
          cancel() {
            closed = true
            unsub?.()
            if (keepalive !== undefined) clearInterval(keepalive)
          },
        })

        return new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
          },
        })
      },
    },
  ]

  const disposers = routes.map(route => connection.fetch.register(route))
  return () => {
    for (const close of [...activeStreams]) close()
    activeStreams.clear()
    for (const dispose of disposers.reverse()) dispose()
  }
}
