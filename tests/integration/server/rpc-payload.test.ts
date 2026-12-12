import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { RPC_LIMITS, RpcRouter } from '../../../server/rpc'

const closeHarnesses: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const close of closeHarnesses.splice(0)) await close()
})

async function harness() {
  const server = createServer()
  const wss = new WebSocketServer({ server, maxPayload: RPC_LIMITS.maxPayload, perMessageDeflate: false })
  const router = new RpcRouter(() => {})
  let calls = 0
  router.registerHandler('module:fixture:invoke:check', (_machine, _source, file, pasted) => {
    calls++
    return { fileBytes: Buffer.byteLength(String(file)), pastedBytes: Buffer.byteLength(String(pasted)) }
  })
  wss.on('connection', socket => router.attach(socket))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const client = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`)
  closeHarnesses.push(async () => {
    client.terminate()
    for (const socket of wss.clients) socket.terminate()
    await new Promise<void>(resolve => wss.close(() => resolve()))
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  await once(client, 'open')
  function exchange(frame: string | Buffer): Promise<unknown> {
    return new Promise(resolve => {
      client.once('message', data => resolve(JSON.parse(String(data))))
      client.once('close', code => resolve({ closed: code }))
      client.send(frame)
    })
  }
  return { exchange, calls: () => calls }
}

describe('checked file forms over an actual WebSocket', () => {
  it.each([false, true])('carries a 4 MiB wrapped base64 file with a populated paste fallback: %s', async pastedToo => {
    // FileReader preserves CRLF; JSON escapes them on the wire. Both fields can
    // be populated even though the module prefers the chosen file over paste.
    const bytes = 4 * 1024 * 1024
    const text = ('A'.repeat(76) + '\r\n').repeat(Math.ceil(bytes / 78)).slice(0, bytes)
    const { exchange, calls } = await harness()
    const answer = await exchange(JSON.stringify({ kind: 'invoke', id: 1,
      channel: 'module:fixture:invoke:check', args: ['vm', 'bundle', text, pastedToo ? text : ''] }))
    expect(answer).toEqual({ kind: 'result', id: 1, value: { fileBytes: bytes, pastedBytes: pastedToo ? bytes : 0 } })
    expect(calls()).toBe(1)
  })

  it('still closes an oversized frame before dispatching a handler', async () => {
    const { exchange, calls } = await harness()
    expect(await exchange(Buffer.alloc(RPC_LIMITS.maxPayload + 1, 65))).toEqual({ closed: 1009 })
    expect(calls()).toBe(0)
  })
})
