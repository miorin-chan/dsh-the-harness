/**
 * Zero-socket in-memory `http.request` transport for deterministic, sandbox-safe
 * tests of `HarnessAdapter`, `acp-bridge`, and `HarnessCompanionBridge`.
 */

import { EventEmitter } from 'node:events'
import type http from 'node:http'
import { PassThrough } from 'node:stream'

export interface FakeHttpRequest {
  readonly method: string
  readonly path: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
}

export interface FakeHttpResponse {
  writeHead(statusCode: number, headers?: Record<string, string>): void
  write(chunk: string): void
  end(chunk?: string): void
}

export function createFakeHttpTransport(
  handler: (req: FakeHttpRequest, res: FakeHttpResponse) => void,
): typeof http.request {
  return ((options: http.RequestOptions, callback?: (res: http.IncomingMessage) => void) => {
    const reqEmitter = new EventEmitter() as http.ClientRequest & EventEmitter
    const chunks: string[] = []
    let destroyed = false
    const rawHeaders = (options.headers ?? {}) as Record<string, unknown>
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (v !== undefined) headers[k.toLowerCase()] = String(v)
    }
    const resStream = new PassThrough() as unknown as http.IncomingMessage & PassThrough
    resStream.statusCode = 200
    resStream.headers = {}

    let callbackFired = false
    const fireCallback = (): void => {
      if (callbackFired || destroyed) return
      callbackFired = true
      callback?.(resStream)
    }

    const fakeRes: FakeHttpResponse = {
      writeHead(statusCode: number, resHeaders?: Record<string, string>) {
        resStream.statusCode = statusCode
        if (resHeaders) {
          for (const [k, v] of Object.entries(resHeaders)) {
            resStream.headers[k.toLowerCase()] = v
          }
        }
        fireCallback()
      },
      write(chunk: string) {
        fireCallback()
        if (!destroyed) resStream.write(chunk)
      },
      end(chunk?: string) {
        fireCallback()
        if (!destroyed) {
          if (chunk !== undefined) resStream.end(chunk)
          else resStream.end()
        }
      },
    }

    reqEmitter.write = ((chunk: unknown) => {
      chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'))
      return true
    }) as http.ClientRequest['write']

    reqEmitter.destroy = ((error?: Error) => {
      destroyed = true
      resStream.destroy()
      if (error !== undefined) reqEmitter.emit('error', error)
      reqEmitter.emit('close')
      return reqEmitter
    }) as http.ClientRequest['destroy']

    reqEmitter.end = ((chunk?: unknown) => {
      if (chunk !== undefined && typeof chunk !== 'function') {
        chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'))
      }
      queueMicrotask(() => {
        if (destroyed) return
        handler(
          {
            method: (options.method ?? 'GET').toUpperCase(),
            path: options.path ?? '/',
            headers,
            body: chunks.join(''),
          },
          fakeRes,
        )
      })
      return reqEmitter
    }) as http.ClientRequest['end']

    return reqEmitter
  }) as unknown as typeof http.request
}
