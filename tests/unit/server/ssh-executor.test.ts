import { EventEmitter } from 'node:events'
import type { Client, ClientChannel } from 'ssh2'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SSHExecutor } from '../../../server/executors/ssh'

type ChannelCallback = (error: Error | undefined, channel: ClientChannel) => void

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve))
}

/**
 * Microtasks only. Two tests below install fake timers before connecting, and
 * the probe connect() now waits for has to be answered under those too -
 * settle() would sit on a setImmediate that never fires.
 */
async function drain(): Promise<void> {
  for (let step = 0; step < 8; step += 1) await Promise.resolve()
}

class FakeChannel extends EventEmitter {
  readonly stderr = new EventEmitter()
  readonly write = vi.fn(() => true)
  readonly end = vi.fn()
  readonly signal = vi.fn()
  readonly close = vi.fn()
  readonly destroy = vi.fn()
  readonly setWindow = vi.fn()

  asChannel(): ClientChannel {
    return this as unknown as ClientChannel
  }
}

class FakeClient extends EventEmitter {
  readonly connect = vi.fn()
  readonly end = vi.fn()
  readonly destroy = vi.fn()
  readonly execRequests: Array<{
    command: string
    options?: unknown
    callback: ChannelCallback
  }> = []
  readonly shellRequests: Array<{ callback: ChannelCallback }> = []

  exec(
    command: string,
    optionsOrCallback: unknown,
    possibleCallback?: ChannelCallback
  ): void {
    const callback =
      typeof optionsOrCallback === 'function'
        ? (optionsOrCallback as ChannelCallback)
        : possibleCallback!
    const options = typeof optionsOrCallback === 'function' ? undefined : optionsOrCallback
    this.execRequests.push({ command, ...(options === undefined ? {} : { options }), callback })
  }

  shell(_options: unknown, callback: ChannelCallback): void {
    this.shellRequests.push({ callback })
  }

  ready(): void {
    this.emit('ready')
  }

  asClient(): Client {
    return this as unknown as Client
  }
}

/**
 * The prefix every exec carries so the target answers in a locale this end can
 * parse. Assertions below go through `commandOf`, which checks it is there and
 * then hands back the command the caller actually wrote.
 */
const C_LOCALE_PREFIX = 'export LC_ALL=C LANG=C; '

function commandOf(request: { command: string }): string {
  expect(request.command.startsWith(C_LOCALE_PREFIX)).toBe(true)
  return request.command.slice(C_LOCALE_PREFIX.length)
}

/**
 * connect() ends by asking the target whether it can enforce exec timeouts
 * itself (server-core#6). Answer that probe here so the tests below start from
 * a connection whose commands go out exactly as the caller wrote them (bar the
 * locale prefix above) - which is what a target without a usable `timeout`
 * gives, and what every expectation in this file was written against.
 */
async function answerTimeoutProbe(client: FakeClient, supported: boolean): Promise<void> {
  await drain()
  const request = client.execRequests.shift()!
  const channel = new FakeChannel()
  request.callback(undefined, channel.asChannel())
  await drain()
  if (supported) channel.emit('data', Buffer.from('bm-timeout-ok'))
  // 127: the shell could not find `timeout` at all.
  channel.emit('exit', supported ? 0 : 127)
  channel.emit('close')
  await drain()
}

async function connectedExecutor(
  options: ConstructorParameters<typeof SSHExecutor>[0] = {},
  remoteTimeout = false
): Promise<{ executor: SSHExecutor; client: FakeClient }> {
  const client = new FakeClient()
  const executor = new SSHExecutor({
    connectionTimeoutMs: 100,
    channelOpenTimeoutMs: 100,
    killGraceMs: 10,
    ...options,
    clientFactory: () => client.asClient()
  })
  const connecting = executor.connect({
    mode: 'ssh',
    host: 'example.test',
    username: 'tester'
  })
  client.ready()
  await answerTimeoutProbe(client, remoteTimeout)
  await connecting
  return { executor, client }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('SSHExecutor channel and connection lifecycle', () => {
  it('treats a closed exec channel without an exit status as failure', async () => {
    const { executor, client } = await connectedExecutor()
    const result = executor.exec('true', { timeoutMs: 0 })
    await Promise.resolve()
    const channel = new FakeChannel()
    client.execRequests[0].callback(undefined, channel.asChannel())
    await settle()
    channel.emit('close')

    await expect(result).resolves.toMatchObject({
      code: 255,
      stderr: expect.stringContaining('missing SSH exit status')
    })
    await executor.dispose()
  })

  it('bounds concurrent channels and releases a permit on close', async () => {
    const { executor, client } = await connectedExecutor({
      maxChannels: 1,
      maxQueuedChannels: 2
    })
    const firstResult = executor.exec('first', { timeoutMs: 0 })
    const secondResult = executor.exec('second', { timeoutMs: 0 })
    await Promise.resolve()
    expect(client.execRequests.map(commandOf)).toEqual(['first'])

    const first = new FakeChannel()
    client.execRequests[0].callback(undefined, first.asChannel())
    await settle()
    first.emit('exit', 0)
    first.emit('close')
    await firstResult
    await settle()
    expect(client.execRequests.map(commandOf)).toEqual([
      'first',
      'second'
    ])

    const second = new FakeChannel()
    client.execRequests[1].callback(undefined, second.asChannel())
    await settle()
    second.emit('exit', 0)
    second.emit('close')
    await expect(secondResult).resolves.toMatchObject({ code: 0 })
    await executor.dispose()
  })

  it('sends TERM then KILL and reports command timeout', async () => {
    vi.useFakeTimers()
    const { executor, client } = await connectedExecutor()
    const result = executor.exec('hang', { timeoutMs: 5 })
    await Promise.resolve()
    const channel = new FakeChannel()
    client.execRequests[0].callback(undefined, channel.asChannel())

    await vi.advanceTimersByTimeAsync(5)
    expect(channel.signal).toHaveBeenCalledWith('TERM')
    await vi.advanceTimersByTimeAsync(10)
    expect(channel.signal).toHaveBeenCalledWith('KILL')
    expect(channel.close).toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(10)

    await expect(result).resolves.toMatchObject({
      code: 124,
      signal: 'KILL',
      stderr: expect.stringContaining('[timeout]')
    })
    expect(vi.getTimerCount()).toBe(0)
    await executor.dispose()
  })

  it('reports known streamed exit status and signal', async () => {
    const { executor, client } = await connectedExecutor()
    const pending = executor.stream('tail -f /tmp/log')
    await Promise.resolve()
    const channel = new FakeChannel()
    client.execRequests[0].callback(undefined, channel.asChannel())
    const handle = await pending
    const exited = vi.fn()
    handle.onExit(exited)

    channel.emit('exit', 143, 'TERM')
    channel.emit('close')

    expect(exited).toHaveBeenCalledWith(143, 'TERM')
    await executor.dispose()
  })

  it('opens streams on a pty with echo off so a piped sudo password is not echoed back', async () => {
    // streamSudo writes the sudo password to this channel's stdin. With the
    // pty's default echo on, the password comes back as channel data and ends
    // up in packages:log, which is broadcast to every connected browser.
    const { executor, client } = await connectedExecutor()
    const pending = executor.stream('sudo -S -p \'\' bash -c apt-get upgrade')
    await Promise.resolve()
    const channel = new FakeChannel()
    client.execRequests[0].callback(undefined, channel.asChannel())
    await pending

    expect(client.execRequests[0].options).toMatchObject({
      pty: { modes: { ECHO: 0 } }
    })
    await executor.dispose()
  })

  it('asks the target once whether it can enforce a timeout itself', async () => {
    const client = new FakeClient()
    const executor = new SSHExecutor({
      connectionTimeoutMs: 100,
      channelOpenTimeoutMs: 100,
      killGraceMs: 10,
      clientFactory: () => client.asClient()
    })
    const connecting = executor.connect({ mode: 'ssh', host: 'example.test', username: 'tester' })
    client.ready()
    await settle()

    expect(commandOf(client.execRequests[0])).toBe(
      `timeout -k 2 4 "\${SHELL:-/bin/sh}" -c 'echo bm-timeout-ok'`
    )
    await answerTimeoutProbe(client, true)
    await connecting

    void executor.exec('df -h | head -n 5', { timeoutMs: 5_000 })
    await settle()
    // The command the caller wrote, handed to the target's own timeout: a
    // channel close cannot stop a remote command, but SIGTERM can.
    expect(commandOf(client.execRequests[0])).toBe(
      `timeout -k 2 5 "\${SHELL:-/bin/sh}" -c 'df -h | head -n 5'`
    )
    await executor.dispose()
  })

  it('leaves commands alone when the target has no usable timeout', async () => {
    const { executor, client } = await connectedExecutor()

    void executor.exec('df -h', { timeoutMs: 5_000 })
    await settle()

    expect(commandOf(client.execRequests[0])).toBe('df -h')
    await executor.dispose()
  })

  it('runs every command on the target under the C locale', async () => {
    const { executor, client } = await connectedExecutor()

    void executor.exec('ps -o pid=,pcpu=,rss= -p 1', { timeoutMs: 0 })
    await settle()
    // Asserted verbatim, because the exact shape is the point: an env request
    // would need the target's sshd to list the variable in AcceptEnv, and a
    // bare `LC_ALL=C ` prefix would cover only the first command of a compound
    // one. Without it a target whose locale writes `12,5` reports no CPU or
    // memory at all, since every row fails the parser's regex.
    expect(client.execRequests[0].command).toBe(
      'export LC_ALL=C LANG=C; ps -o pid=,pcpu=,rss= -p 1'
    )

    const pending = executor.stream('tail -f /var/log/syslog')
    await Promise.resolve()
    client.execRequests[1].callback(undefined, new FakeChannel().asChannel())
    await pending
    expect(client.execRequests[1].command).toBe(
      'export LC_ALL=C LANG=C; tail -f /var/log/syslog'
    )

    // The interactive shell is left alone: `LC_ALL=C` there would take UTF-8
    // away from the person typing into it.
    void executor.shell(80, 24).catch(() => undefined)
    await settle()
    expect(client.shellRequests).toHaveLength(1)
    expect(client.execRequests).toHaveLength(2)

    await executor.dispose()
  })

  it('waits past the remote limit before giving up on a wrapped command', async () => {
    vi.useFakeTimers()
    const { executor, client } = await connectedExecutor({}, true)
    const result = executor.exec('hang', { timeoutMs: 1_000 })
    await Promise.resolve()
    const channel = new FakeChannel()
    client.execRequests[0].callback(undefined, channel.asChannel())

    // The target's own limit is whole seconds and has 2s of kill grace after
    // it, so giving up at 1_000 here would race it and abandon the process.
    await vi.advanceTimersByTimeAsync(1_000)
    expect(channel.signal).not.toHaveBeenCalled()

    // What the wrapper produces: `timeout` killed it, the channel closes on
    // its own, and 124 is the target's answer rather than this end's guess.
    channel.emit('exit', 124)
    channel.emit('close')
    await expect(result).resolves.toMatchObject({ code: 124 })
    expect(vi.getTimerCount()).toBe(0)
    await executor.dispose()
  })

  it('reads the target killing a wrapped command as its timeout, not a lost exit status', async () => {
    vi.useFakeTimers()
    const { executor, client } = await connectedExecutor({}, true)
    const result = executor.exec('dpkg --configure -a', { timeoutMs: 1_000 })
    await Promise.resolve()
    const channel = new FakeChannel()
    client.execRequests[0].callback(undefined, channel.asChannel())

    // The command did not go on SIGTERM, so `timeout` reached its kill stage -
    // which signals the whole process group, and SIGKILL is the one signal
    // `timeout` cannot exempt itself from. So it dies with the command, and
    // the target reports a signal where its 124 would have been.
    await vi.advanceTimersByTimeAsync(3_000)
    channel.emit('exit', null, 'SIGKILL')
    channel.emit('close')

    await expect(result).resolves.toMatchObject({
      code: 124,
      stderr: expect.stringContaining('[timeout]')
    })
    await executor.dispose()
  })

  it('still reports a command killed before its limit as a lost exit status', async () => {
    vi.useFakeTimers()
    const { executor, client } = await connectedExecutor({}, true)
    const result = executor.exec('build', { timeoutMs: 60_000 })
    await Promise.resolve()
    const channel = new FakeChannel()
    client.execRequests[0].callback(undefined, channel.asChannel())

    // Nowhere near the limit: something else killed it (the OOM killer, an
    // admin), and calling that a timeout would be a guess.
    await vi.advanceTimersByTimeAsync(2_000)
    channel.emit('exit', null, 'SIGKILL')
    channel.emit('close')

    await expect(result).resolves.toMatchObject({
      code: 255,
      stderr: expect.stringContaining('missing SSH exit status')
    })
    await executor.dispose()
  })

  it('offers the prefix a caller has to place itself, and then does not wrap twice', async () => {
    const { executor, client } = await connectedExecutor({}, true)

    expect(executor.remoteTimeoutPrefix(5_000)).toBe('timeout -k 2 5 ')

    void executor.exec(`sudo -n ${executor.remoteTimeoutPrefix(5_000)}bash -c 'df -h'`, {
      timeoutMs: 5_000,
      remoteTimeoutInCommand: true
    })
    await settle()

    expect(commandOf(client.execRequests[0])).toBe(`sudo -n timeout -k 2 5 bash -c 'df -h'`)
    await executor.dispose()
  })

  it('gives up the timeout probe the moment the connect is cancelled', async () => {
    const client = new FakeClient()
    const executor = new SSHExecutor({
      connectionTimeoutMs: 100,
      channelOpenTimeoutMs: 100,
      killGraceMs: 10,
      clientFactory: () => client.asClient()
    })
    const controller = new AbortController()
    const connecting = executor.connect(
      { mode: 'ssh', host: 'wedged.test', username: 'tester' },
      { signal: controller.signal }
    )
    client.ready()
    await drain()
    const channel = new FakeChannel()
    client.execRequests[0].callback(undefined, channel.asChannel())
    await drain()

    // The handshake is done and the session is up, so this probe is the only
    // thing left in connect() - and the user has just picked another host, or
    // pressed Disconnect. Waiting it out on a wedged target holds an
    // authenticated session open and stalls the disconnect behind it.
    controller.abort()
    await drain()

    expect(channel.signal).toHaveBeenCalledWith('TERM')
    channel.emit('close')
    await connecting
    // A probe that did not answer means commands go out unwrapped, as on any
    // target without a usable `timeout`.
    expect(executor.remoteTimeoutPrefix(5_000)).toBe('')
    await executor.dispose()
  })

  it('offers no prefix when the target cannot enforce a timeout', async () => {
    const { executor } = await connectedExecutor()

    expect(executor.remoteTimeoutPrefix(5_000)).toBe('')
    await executor.dispose()
  })

  it('notifies connection loss once for error plus close', async () => {
    const { executor, client } = await connectedExecutor()
    const lost = vi.fn()
    executor.onConnectionLost(lost)

    client.emit('error', new Error('transport failed'))
    client.emit('close')

    expect(lost).toHaveBeenCalledTimes(1)
    await executor.dispose()
  })

  it('aborts handshake cleanup and cancels queued channels on disposal', async () => {
    const handshakeClient = new FakeClient()
    const handshake = new SSHExecutor({
      clientFactory: () => handshakeClient.asClient(),
      connectionTimeoutMs: 1_000
    })
    const controller = new AbortController()
    const connecting = handshake.connect(
      { mode: 'ssh', host: 'slow.example', username: 'tester' },
      { signal: controller.signal }
    )
    controller.abort()
    await expect(connecting).rejects.toMatchObject({ name: 'AbortError' })
    expect(handshakeClient.end).toHaveBeenCalled()
    expect(handshakeClient.destroy).toHaveBeenCalled()

    const { executor, client } = await connectedExecutor({
      maxChannels: 1,
      maxQueuedChannels: 1
    })
    const first = executor.exec('first', { timeoutMs: 0 })
    await Promise.resolve()
    const channel = new FakeChannel()
    client.execRequests[0].callback(undefined, channel.asChannel())
    await settle()
    const queued = executor.exec('queued', { timeoutMs: 0 })
    await Promise.resolve()
    expect(client.execRequests).toHaveLength(1)

    const disposing = executor.dispose()
    channel.emit('close')
    await expect(first).resolves.toMatchObject({ code: 130 })
    await expect(queued).resolves.toMatchObject({ code: 130 })
    await disposing
    expect(client.execRequests).toHaveLength(1)
  })
})
