/**
 * Built-in ACP v1 stdio JSON-RPC 2.0 bridge for `EvolvingLMMs-Lab/the-harness`
 * (`@lmmslab/harness` 0.87+).
 *
 * Upstream `harness 0.87.0` speaks Session Host HTTP/SSE (`DATA/host/host.json`)
 * and `harness run rpc` (JSON lines) rather than native ACP v1 stdio.
 * Pointing a `@miorin/dsh-acp-agents` profile at `node <plugin>/lib/acp-bridge.js`
 * with `idleTimeoutMs: 0` and `teardownMode: 'detach'` unlocks full interactive
 * ACP chat, `session/load` resume, permission approvals, `x-harness/*` extension
 * forwarding, and autonomous wake turns without modifying `dsh-acp-agents`.
 *
 * @module @miorin/dsh-the-harness/acp-bridge
 */

import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { HarnessAdapter, type HarnessTraceRecord, type ParsedHostAddress } from './harness-adapter.js'

const PROTOCOL_VERSION = 1

export interface AcpBridgeOptions {
  readonly input: Readable
  readonly output: Writable
  readonly adapter: HarnessAdapter
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  readonly spawnRpc?: (command: string, args: readonly string[], cwd: string) => ChildProcessWithoutNullStreams
}

interface JsonRpcMessage {
  readonly jsonrpc?: string
  readonly id?: string | number
  readonly method?: string
  readonly params?: Record<string, unknown>
  readonly result?: unknown
  readonly error?: { readonly code: number; readonly message: string }
}

interface ActivePromptState {
  readonly id: string | number
  readonly resolve: (stopReason: string) => void
  readonly reject: (error: Error) => void
  settled: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function buildConfigOptions(currentEffort = 'medium'): readonly Record<string, unknown>[] {
  return [
    {
      id: 'effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      currentValue: currentEffort,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ]
}

/**
 * Run one ACP v1 stdio bridge session over `input`/`output`.
 * Exits cleanly when `input` closes (EOF) WITHOUT closing or stopping the
 * external `the-harness` Session Host session (`teardownMode: 'detach'` safe).
 */
export async function runAcpBridge(options: AcpBridgeOptions): Promise<void> {
  const { input, output, adapter } = options
  const defaultCwd = options.cwd ?? process.cwd()
  let nextOutgoingId = 1
  const pendingClientResponses = new Map<string | number, (result: unknown) => void>()

  let sessionId: string | undefined
  let sessionCwd = defaultCwd
  let currentEffort = 'medium'
  let transport: 'http' | 'rpc' | undefined
  let hostAddress: ParsedHostAddress | undefined
  let streamAbort: AbortController | undefined
  let lastSeq = -1
  let activePrompt: ActivePromptState | undefined
  let autonomousActive = false
  let rpcChild: ChildProcessWithoutNullStreams | undefined
  let closed = false

  const writeFrame = (payload: Record<string, unknown>): void => {
    if (closed) return
    output.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`)
  }

  const sendResult = (id: string | number, result: unknown): void => {
    writeFrame({ id, result })
  }

  const sendError = (id: string | number, code: number, message: string): void => {
    writeFrame({ id, error: { code, message } })
  }

  const sendNotification = (method: string, params: Record<string, unknown>): void => {
    writeFrame({ method, params })
  }

  const sendSessionUpdate = (update: Record<string, unknown>): void => {
    if (sessionId === undefined) return
    sendNotification('session/update', { sessionId, update })
  }

  const requestClientPermission = (params: Record<string, unknown>): Promise<unknown> => {
    const id = `perm-${String(nextOutgoingId++)}`
    return new Promise(resolvePromise => {
      pendingClientResponses.set(id, resolvePromise)
      writeFrame({ id, method: 'session/request_permission', params })
    })
  }

  const handlePermissionRequest = async (record: HarnessTraceRecord): Promise<void> => {
    if (sessionId === undefined) return
    const requestId = typeof record.request_id === 'string' ? record.request_id : undefined
    const title = typeof record.title === 'string'
      ? record.title
      : typeof record.text === 'string'
        ? record.text
        : 'Approve The Harness execution step'
    const response = await requestClientPermission({
      sessionId,
      toolCall: {
        title,
        kind: 'execute',
        rawInput: record.detail ?? record,
      },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow_always', name: 'Allow for session', kind: 'allow_always' },
        { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
      ],
    })
    const outcome = isRecord(response) && isRecord(response.outcome) ? response.outcome : undefined
    const optionId = typeof outcome?.optionId === 'string' ? outcome.optionId : 'reject_once'
    const accept = optionId === 'allow_once' || optionId === 'allow_always'
    const remember = optionId === 'allow_always' ? 'session' : undefined

    if (transport === 'http' && hostAddress !== undefined) {
      await adapter.postConversationAction('confirm', {
        run: sessionId,
        accept,
        reason: accept ? '' : 'Rejected by user in DSH',
        ...remember === undefined ? {} : { remember },
        ...requestId === undefined ? {} : { request_id: requestId },
      }, hostAddress).catch(() => {})
    } else if (transport === 'rpc' && rpcChild !== undefined) {
      rpcChild.stdin.write(`${JSON.stringify({
        type: 'confirm',
        accept,
        reason: accept ? '' : 'Rejected by user in DSH',
        ...remember === undefined ? {} : { remember },
        ...requestId === undefined ? {} : { request_id: requestId },
      })}\n`)
    }
  }

  const handleTraceRecord = (record: HarnessTraceRecord): void => {
    if (typeof record.seq === 'number' && record.seq > lastSeq) {
      lastSeq = record.seq
    }
    const kind = typeof record.event === 'string'
      ? record.event
      : typeof record.kind === 'string'
        ? record.kind
        : ''
    const note = typeof record.note === 'string' ? record.note : typeof record.name === 'string' ? record.name : ''

    // 1. Forward live reactive behavior-tree state as non-standard ACP extension notifications.
    if ((kind === 'note' || note === 'reflexes') && isRecord(record.nodes)) {
      sendNotification('x-harness/reflexes', {
        sessionId,
        seq: record.seq,
        nodes: record.nodes,
      })
      return
    }
    if (kind === 'REFLEX_ACTED' || kind === 'REFLEX_FAILED' || kind === 'REACTIVE_FAULT') {
      sendNotification('x-harness/event', {
        sessionId,
        seq: record.seq,
        event: kind,
        source: record.source,
        detail: record.detail ?? record,
      })
      if (activePrompt === undefined && kind === 'REFLEX_FAILED' && !autonomousActive) {
        autonomousActive = true
        sendSessionUpdate({
          sessionUpdate: 'autonomous_turn_start',
          source: 'the-harness:bt',
          trigger: typeof record.source === 'string' ? record.source : kind,
          summary: typeof record.text === 'string' && record.text.trim() !== ''
            ? record.text.trim()
            : `Behavior tree escalated (${kind})`,
        })
      }
      return
    }

    // 2. Permission/confirmation requests.
    if (kind === 'confirmation_request' || kind === 'waiting') {
      void handlePermissionRequest(record)
      return
    }

    // 3. Model replies, thoughts, and answers.
    if (kind === 'model_reply' || kind === 'agent_message' || kind === 'finish') {
      if (activePrompt === undefined && !autonomousActive) {
        autonomousActive = true
        sendSessionUpdate({
          sessionUpdate: 'autonomous_turn_start',
          source: 'the-harness:bt',
          summary: 'Autonomous turn from The Harness Session Host',
        })
      }
      const pres = isRecord(record.presentation) ? record.presentation : undefined
      const thought = typeof pres?.thought === 'string' ? pres.thought.trim() : ''
      if (thought !== '') {
        sendSessionUpdate({
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: thought },
        })
      }
      const body = typeof pres?.body === 'string' && pres.body.trim() !== ''
        ? pres.body
        : typeof record.text === 'string'
          ? record.text
          : ''
      if (body !== '') {
        sendSessionUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: body },
        })
      }
      if (kind === 'finish' || pres?.kind === 'finish') {
        if (activePrompt !== undefined && !activePrompt.settled) {
          activePrompt.settled = true
          activePrompt.resolve('end_turn')
        } else if (autonomousActive) {
          autonomousActive = false
          sendSessionUpdate({ sessionUpdate: 'autonomous_turn_end', stopReason: 'end_turn' })
        }
      }
      return
    }

    // 4. Execution program / verifier tool updates.
    if (kind === 'program_started' || kind === 'program_finished' || kind === 'verify') {
      const callId = typeof record.program === 'string'
        ? record.program
        : `prog-${String(record.seq)}`
      const done = kind === 'program_finished' || kind === 'verify'
      sendSessionUpdate({
        sessionUpdate: done ? 'tool_call_update' : 'tool_call',
        toolCallId: callId,
        title: typeof record.title === 'string' ? record.title : (kind === 'verify' ? 'Verifier check' : `Program ${callId}`),
        kind: kind === 'verify' ? 'other' : 'execute',
        status: done ? (record.error ? 'failed' : 'completed') : 'in_progress',
        ...typeof record.answer === 'string' ? { rawOutput: record.answer } : typeof record.output === 'string' ? { rawOutput: record.output } : {},
      })
      return
    }

    // 5. Turn boundary & idle state transitions.
    if (kind === 'turn_result' || (kind === 'state' && (record.status === 'idle' || record.status === 'ended'))) {
      const stopReason = record.reason === 'interrupted' ? 'cancelled' : 'end_turn'
      if (activePrompt !== undefined && !activePrompt.settled) {
        activePrompt.settled = true
        activePrompt.resolve(stopReason)
      } else if (autonomousActive) {
        autonomousActive = false
        sendSessionUpdate({ sessionUpdate: 'autonomous_turn_end', stopReason })
      }
      return
    }

    if (kind === 'error' || kind === 'kernel_died') {
      const message = typeof record.message === 'string' ? record.message : 'The Harness reported an execution error'
      if (activePrompt !== undefined && !activePrompt.settled) {
        activePrompt.settled = true
        activePrompt.reject(new Error(message))
      } else if (autonomousActive) {
        autonomousActive = false
        sendSessionUpdate({ sessionUpdate: 'autonomous_turn_end', error: message })
      }
    }
  }

  const startHttpStream = (runId: string, after: number): void => {
    streamAbort?.abort()
    const controller = new AbortController()
    streamAbort = controller
    adapter.openRunStream(
      runId,
      after,
      {
        onRecord: handleTraceRecord,
        onEnd: () => {
          if (activePrompt !== undefined && !activePrompt.settled) {
            activePrompt.settled = true
            activePrompt.resolve('end_turn')
          } else if (autonomousActive) {
            autonomousActive = false
            sendSessionUpdate({ sessionUpdate: 'autonomous_turn_end', stopReason: 'end_turn' })
          }
        },
        onError: err => {
          if (activePrompt !== undefined && !activePrompt.settled) {
            activePrompt.settled = true
            activePrompt.reject(err)
          }
        },
      },
      controller.signal,
      hostAddress,
    )
  }

  const ensureRpcProcess = (): ChildProcessWithoutNullStreams => {
    if (rpcChild !== undefined) return rpcChild
    const command = adapter.resolvedCommand()
    const args = ['run', 'rpc', '--folder', sessionCwd]
    const child = options.spawnRpc
      ? options.spawnRpc(command, args, sessionCwd)
      : nodeSpawn(command, args, {
          cwd: sessionCwd,
          env: options.env ?? process.env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
    rpcChild = child
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    rl.on('line', line => {
      const trimmed = line.trim()
      if (trimmed === '') return
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (!isRecord(parsed)) return
        if (parsed.type === 'started' && typeof parsed.run === 'string') {
          sessionId = parsed.run
        } else if (parsed.type === 'record' && isRecord(parsed.record)) {
          handleTraceRecord({
            ...parsed.record,
            seq: typeof parsed.record.seq === 'number' ? parsed.record.seq : lastSeq + 1,
          })
        } else if (parsed.type === 'waiting') {
          void handlePermissionRequest({
            seq: lastSeq + 1,
            event: 'waiting',
            request_id: parsed.request_id,
            text: typeof parsed.what === 'string' ? parsed.what : 'Sub-agent waiting for approval',
          })
        } else if (parsed.type === 'error') {
          const message = typeof parsed.message === 'string' ? parsed.message : 'harness run rpc error'
          if (activePrompt !== undefined && !activePrompt.settled) {
            activePrompt.settled = true
            activePrompt.reject(new Error(message))
          }
        }
      } catch {
        // Ignore non-JSON stderr/stdout noise.
      }
    })
    child.on('exit', () => {
      if (rpcChild === child) rpcChild = undefined
      if (activePrompt !== undefined && !activePrompt.settled) {
        activePrompt.settled = true
        activePrompt.resolve('end_turn')
      }
    })
    return child
  }

  const handleRequest = async (msg: JsonRpcMessage): Promise<void> => {
    const id = msg.id
    const method = msg.method
    const params = isRecord(msg.params) ? msg.params : {}

    // Client response to our `session/request_permission`.
    if (method === undefined && id !== undefined) {
      const resolver = pendingClientResponses.get(id)
      if (resolver !== undefined) {
        pendingClientResponses.delete(id)
        resolver(msg.result)
      }
      return
    }

    if (method === 'session/cancel') {
      if (transport === 'http' && sessionId !== undefined && hostAddress !== undefined) {
        await adapter.postConversationAction('cancel', { run: sessionId }, hostAddress).catch(() => {})
      } else if (transport === 'rpc' && rpcChild !== undefined) {
        rpcChild.stdin.write(`${JSON.stringify({ type: 'cancel' })}\n`)
      }
      if (activePrompt !== undefined && !activePrompt.settled) {
        activePrompt.settled = true
        activePrompt.resolve('cancelled')
      }
      if (id !== undefined) sendResult(id, { ok: true })
      return
    }

    if (id === undefined || method === undefined) return

    try {
      if (method === 'initialize') {
        const cli = await adapter.probeCli()
        sendResult(id, {
          protocolVersion: PROTOCOL_VERSION,
          agentInfo: {
            name: 'the-harness',
            version: cli.version ?? '0.87.0',
          },
          agentCapabilities: {
            loadSession: true,
          },
          authMethods: [],
        })
        return
      }

      if (method === 'session/new') {
        sessionCwd = typeof params.cwd === 'string' && params.cwd.trim() !== '' ? params.cwd : defaultCwd
        const probe = await adapter.probeDaemon()
        if (probe.status.online && probe.address !== undefined) {
          hostAddress = probe.address
          transport = 'http'
          const started = await adapter.startConversation({
            frontend: 'dsh-acp',
            folder: sessionCwd,
            workspace: 'auto',
          }, hostAddress)
          sessionId = started.session ?? started.run
          lastSeq = -1
          startHttpStream(sessionId, -1)
        } else {
          transport = 'rpc'
          sessionId = `harness-rpc-${Date.now().toString(36)}`
        }
        sendResult(id, {
          sessionId,
          configOptions: buildConfigOptions(currentEffort),
        })
        return
      }

      if (method === 'session/load') {
        const requestedId = typeof params.sessionId === 'string' ? params.sessionId.trim() : ''
        if (requestedId === '') {
          sendError(id, -32602, 'session/load requires a non-empty sessionId')
          return
        }
        if (typeof params.cwd === 'string' && params.cwd.trim() !== '') sessionCwd = params.cwd
        const probe = await adapter.probeDaemon()
        if (!probe.status.online || probe.address === undefined) {
          sendError(id, -32000, 'cannot resume session: The Harness Session Host is offline')
          return
        }
        hostAddress = probe.address
        transport = 'http'
        const detail = await adapter.fetchSessionDetail(requestedId, hostAddress)
        if (detail === undefined) {
          sendError(id, -32001, `session "${requestedId}" was not found on The Harness Session Host`)
          return
        }
        // Snapshot the latest seq so historical records are NOT replayed as duplicate messages.
        const existing = await adapter.fetchRunEvents(requestedId, -1, hostAddress)
        lastSeq = existing.records.reduce((max, rec) => Math.max(max, rec.seq), -1)
        sessionId = requestedId
        startHttpStream(sessionId, lastSeq)
        sendResult(id, {
          configOptions: buildConfigOptions(currentEffort),
        })
        return
      }

      if (method === 'session/set_config_option') {
        const optionId = typeof params.configId === 'string'
          ? params.configId
          : typeof params.optionId === 'string'
            ? params.optionId
            : ''
        const value = typeof params.value === 'string' ? params.value : ''
        if (optionId !== 'effort' || !['low', 'medium', 'high'].includes(value)) {
          sendError(id, -32602, `unsupported config option "${optionId}"`)
          return
        }
        currentEffort = value
        if (transport === 'http' && sessionId !== undefined && hostAddress !== undefined) {
          await adapter.postConversationAction('model', {
            run: sessionId,
            reasoning_effort: value,
          }, hostAddress)
        } else if (transport === 'rpc' && rpcChild !== undefined) {
          rpcChild.stdin.write(`${JSON.stringify({ type: 'config', id: 'effort', value })}\n`)
        }
        sendResult(id, { configOptions: buildConfigOptions(currentEffort) })
        return
      }

      if (method === 'session/prompt') {
        if (sessionId === undefined) {
          sendError(id, -32002, 'no active session; call session/new or session/load first')
          return
        }
        if (activePrompt !== undefined && !activePrompt.settled) {
          sendError(id, -32003, 'a prompt is already running on this session')
          return
        }
        const promptBlocks = Array.isArray(params.prompt) ? params.prompt : []
        const text = promptBlocks
          .filter(isRecord)
          .map(block => (typeof block.text === 'string' ? block.text : ''))
          .join('\n')
          .trim()
        if (text === '') {
          sendError(id, -32602, 'prompt text is empty')
          return
        }

        const turnPromise = new Promise<string>((resolvePromise, rejectPromise) => {
          activePrompt = {
            id,
            resolve: resolvePromise,
            reject: rejectPromise,
            settled: false,
          }
        })

        if (transport === 'http' && hostAddress !== undefined) {
          await adapter.postConversationAction('message', {
            run: sessionId,
            text,
          }, hostAddress)
        } else {
          const child = ensureRpcProcess()
          child.stdin.write(`${JSON.stringify({ type: 'prompt', text })}\n`)
        }

        const stopReason = await turnPromise
        activePrompt = undefined
        sendResult(id, { stopReason })
        return
      }

      sendError(id, -32601, `method not found: ${method}`)
    } catch (error) {
      activePrompt = undefined
      sendError(id, -32000, error instanceof Error ? error.message : String(error))
    }
  }

  await new Promise<void>(resolveDone => {
    const rl = createInterface({ input, crlfDelay: Infinity })
    rl.on('line', line => {
      const trimmed = line.trim()
      if (trimmed === '') return
      try {
        const parsed = JSON.parse(trimmed) as JsonRpcMessage
        if (isRecord(parsed)) {
          void handleRequest(parsed)
        }
      } catch {
        // Ignore malformed lines.
      }
    })
    rl.on('close', () => {
      // Detach cleanly: close our SSE stream without stopping the external Session Host session!
      closed = true
      streamAbort?.abort()
      if (rpcChild !== undefined) {
        try {
          rpcChild.stdin.end()
        } catch {
          // Ignore stdin already closed.
        }
      }
      resolveDone()
    })
  })
}

const isDirectEntry = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(process.argv[1]).href

if (isDirectEntry) {
  const adapter = new HarnessAdapter()
  void runAcpBridge({
    input: process.stdin,
    output: process.stdout,
    adapter,
    cwd: process.cwd(),
  })
}
