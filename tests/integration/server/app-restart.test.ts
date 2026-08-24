import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Router } from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionController } from '../../../server/sessions'
import { FakeWebSocket } from '../../helpers/fake-websocket'
import { createTestTempDir, type TestTempDir } from '../../helpers/temp-dir'

/**
 * `app:info`'s `supervised` flag and `app:restart`'s delegation to whatever
 * restart implementation the caller wired in - see server/index.ts, which
 * picks between a systemd exit and launchDetachedReplacement based on the
 * same INVOCATION_ID env var this reads.
 */

let temp: TestTempDir
let previousRoot: string | undefined
let previousInvocation: string | undefined

interface Harness {
  socket: FakeWebSocket
}

async function harness(restart?: () => void): Promise<Harness> {
  const { RpcRouter } = await import('../../../server/rpc')
  const ipc = await import('../../../server/ipc')
  const router = new RpcRouter()
  const sessions = {
    get: vi.fn(async () => null),
    touch: vi.fn(async () => true),
    revokeSession: vi.fn(async () => undefined),
    revokeUsername: vi.fn(async () => undefined)
  } as unknown as SessionController
  ipc.registerRpc(router, Router(), sessions, restart)

  const socket = new FakeWebSocket()
  router.attach(socket.asWebSocket())
  return { socket }
}

function replies(socket: FakeWebSocket): Array<Record<string, unknown>> {
  return socket.frames().filter((frame): frame is Record<string, unknown> => {
    const kind = (frame as { kind?: unknown }).kind
    return kind === 'result' || kind === 'error'
  })
}

beforeEach(() => {
  vi.resetModules()
  temp = createTestTempDir('app-restart')
  previousRoot = process.env['BM_APP_ROOT']
  previousInvocation = process.env['INVOCATION_ID']
  process.env['BM_APP_ROOT'] = temp.path
  mkdirSync(join(temp.path, 'data'), { recursive: true })
  writeFileSync(join(temp.path, 'package.json'), JSON.stringify({ version: '1.0.0' }))
})

afterEach(async () => {
  try {
    const ipc = await import('../../../server/ipc')
    await ipc.cleanClose()
  } catch {
    /* a test that never imported ipc has nothing to close */
  }
  vi.resetModules()
  temp.cleanup()
  if (previousRoot === undefined) delete process.env['BM_APP_ROOT']
  else process.env['BM_APP_ROOT'] = previousRoot
  if (previousInvocation === undefined) delete process.env['INVOCATION_ID']
  else process.env['INVOCATION_ID'] = previousInvocation
})

describe('app:info', () => {
  it('reports supervised: false with no INVOCATION_ID', async () => {
    delete process.env['INVOCATION_ID']
    const { socket } = await harness()
    socket.emitJson({ kind: 'invoke', id: 1, channel: 'app:info', args: [] })
    await vi.waitFor(() => expect(replies(socket)).toHaveLength(1))
    expect(replies(socket)[0]).toMatchObject({ kind: 'result', value: { supervised: false } })
  })

  it('reports supervised: true under a systemd INVOCATION_ID', async () => {
    process.env['INVOCATION_ID'] = 'unit-test-invocation'
    const { socket } = await harness()
    socket.emitJson({ kind: 'invoke', id: 1, channel: 'app:info', args: [] })
    await vi.waitFor(() => expect(replies(socket)).toHaveLength(1))
    expect(replies(socket)[0]).toMatchObject({ kind: 'result', value: { supervised: true } })
  })
})

describe('app:restart', () => {
  it('delegates to the injected restart implementation exactly once', async () => {
    const restart = vi.fn()
    const { socket } = await harness(restart)
    socket.emitJson({ kind: 'invoke', id: 1, channel: 'app:restart', args: [] })
    await vi.waitFor(() => expect(replies(socket)).toHaveLength(1))
    expect(replies(socket)[0]).toMatchObject({ kind: 'result' })
    expect(restart).toHaveBeenCalledTimes(1)
  })

  it('falls back to the exitCode+SIGTERM trick when nobody provides one', async () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)
    const previousExitCode = process.exitCode
    try {
      const { socket } = await harness()
      socket.emitJson({ kind: 'invoke', id: 1, channel: 'app:restart', args: [] })
      await vi.waitFor(() => expect(replies(socket)).toHaveLength(1))
      expect(process.exitCode).toBe(1)
      // The real fallback delays the kill by 200ms; give it real time to fire.
      await vi.waitFor(() => expect(killSpy).toHaveBeenCalledWith(process.pid, 'SIGTERM'), {
        timeout: 1000
      })
    } finally {
      killSpy.mockRestore()
      process.exitCode = previousExitCode
    }
  })
})
