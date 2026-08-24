import { describe, expect, it } from 'vitest'
import { moduleHarness } from '../../helpers/module-harness'
import { GpuService } from '../../../modules/gpu/main/service'
import activateGpu from '../../../modules/gpu/main/index'

const GPU_ROW =
  '0, Test GPU, 10, 20, 100, 1000, 50, 100, 200, 50, 250, 200, 30, 1000, 2000, Enabled, 555.1'

async function withSnapshot(
  hostData: unknown = null
): Promise<{ service: GpuService; harness: ReturnType<typeof moduleHarness> }> {
  const harness = moduleHarness(
    'gpu',
    () => ({
      stdout: `${GPU_ROW}\n===PROCS===\nGPU-1, 123, worker, 64\n===UUID===\n0, GPU-1\n`,
      stderr: '',
      code: 0
    }),
    { hostData: hostData ?? null }
  )
  const service = new GpuService(harness.ctx)
  await harness.ticks[0]()
  return { service, harness }
}

describe('GPU validation', () => {
  it('refuses killProcess for pid 1, 0 and a non-number', async () => {
    const harness = moduleHarness('gpu', () => ({ stdout: '', stderr: '', code: 0 }))
    const service = new GpuService(harness.ctx)
    await expect(service.killProcess(1)).resolves.toEqual({ ok: false, error: 'invalid pid' })
    await expect(service.killProcess(0)).resolves.toEqual({ ok: false, error: 'invalid pid' })
    await expect(service.killProcess(Number.NaN)).resolves.toEqual({
      ok: false,
      error: 'invalid pid'
    })
    expect(harness.exec).not.toHaveBeenCalled()
  })

  it('refuses setPowerLimit when there is no GPU reading', async () => {
    const harness = moduleHarness('gpu', () => ({ stdout: '', stderr: '', code: 0 }))
    const service = new GpuService(harness.ctx)
    await expect(service.setPowerLimit(0, 200)).resolves.toEqual({
      ok: false,
      error: expect.stringMatching(/no GPU reading yet/i)
    })
    expect(harness.exec.mock.calls.some(([cmd]) => String(cmd).includes(' -pl '))).toBe(false)
  })

  it('enforces the reported watt range and refuses zero', async () => {
    const { service, harness } = await withSnapshot()
    await expect(service.setPowerLimit(0, 49)).resolves.toMatchObject({ ok: false })
    await expect(service.setPowerLimit(0, 300)).resolves.toMatchObject({ ok: false })
    await expect(service.setPowerLimit(0, 0)).resolves.toMatchObject({ ok: false })
    harness.exec.mockClear()
    await expect(service.setPowerLimit(0, 200)).resolves.toMatchObject({ ok: true })
    expect(harness.exec.mock.calls.some(([cmd]) => String(cmd).includes('-pl 200'))).toBe(true)
  })

  it('refuses persistence and clock changes for an unknown index', async () => {
    const { service, harness } = await withSnapshot()
    harness.exec.mockClear()
    await expect(service.setPersistence(9, true)).resolves.toMatchObject({ ok: false })
    await expect(service.lockClocks(9, 300, 1500)).resolves.toMatchObject({ ok: false })
    await expect(service.resetClocks(9)).resolves.toMatchObject({ ok: false })
    expect(harness.exec).not.toHaveBeenCalled()
  })

  it('refuses autoCapConfigure bounds and an unknown trigger', async () => {
    const harness = moduleHarness('gpu', () => ({ stdout: '', stderr: '', code: 0 }))
    const service = new GpuService(harness.ctx)
    await expect(service.autoCapConfigure(1, 'docker')).resolves.toMatchObject({ ok: false })
    await expect(service.autoCapConfigure(10, 'containers')).resolves.toMatchObject({ ok: false })
    await expect(service.autoCapConfigure(10, 'gpu')).resolves.toMatchObject({ ok: true })
  })

  it('drops garbage GPU indexes from the saved auto-cap file', () => {
    const harness = moduleHarness('gpu', () => ({ stdout: '', stderr: '', code: 0 }), {
      hostData: {
        enabled: true,
        gpus: {
          '-1': { idleCap: 100, runningCap: 200 },
          foo: { idleCap: 100, runningCap: 200 },
          '0': { idleCap: 0, runningCap: 200 }
        }
      }
    })
    const service = new GpuService(harness.ctx)
    service.applyAutoCap()
    const status = service.getAutoCapStatus()
    expect(status.enabled).toBe(false)
    expect(status.gpus).toHaveLength(0)
  })

  it('emits a structured {t, text} auto-cap log line instead of a pre-formatted string', () => {
    const harness = moduleHarness('gpu', () => ({ stdout: '', stderr: '', code: 0 }), {
      hostData: { enabled: true, trigger: 'docker', gpus: { '0': { idleCap: 100, runningCap: 200 } } }
    })
    const service = new GpuService(harness.ctx)
    harness.emit.mockClear()

    // Loading a saved config with `enabled: true` resumes the watcher, which
    // notes it - the module's one call to `note()` reachable without exec.
    service.applyAutoCap()

    const call = harness.emit.mock.calls.find(([event]) => event === 'autocaplog')
    expect(call).toBeTruthy()
    const line = call?.[1] as { t: number; text: string }
    expect(typeof line.t).toBe('number')
    expect(line.text).toContain('Auto power cap resumed')

    // AutoCapStatus.log (shared/types.ts) has no UI consumer today, so it
    // stays plain text - only the live-tailed `autocaplog` event needs the
    // timestamp, since LogBlockView formats that one client-side.
    expect(service.getAutoCapStatus().log).toEqual([line.text])
  })

  it('treats a stored unknown trigger as docker', () => {
    const harness = moduleHarness('gpu', () => ({ stdout: '', stderr: '', code: 0 }), {
      hostData: { enabled: false, trigger: 'nope', gpus: { '0': { idleCap: 100, runningCap: 200 } } }
    })
    const service = new GpuService(harness.ctx)
    service.applyAutoCap()
    expect(service.getAutoCapStatus().trigger).toBe('docker')
  })

  it('refuses autoCapStart when no GPU has caps', async () => {
    const harness = moduleHarness('gpu', () => ({ stdout: '', stderr: '', code: 0 }))
    const service = new GpuService(harness.ctx)
    await expect(service.autoCapStart()).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/No GPU has caps/)
    })
  })

  it('refuses autoCapClear for an index that is not watched', async () => {
    const harness = moduleHarness('gpu', () => ({ stdout: '', stderr: '', code: 0 }))
    const service = new GpuService(harness.ctx)
    await expect(service.autoCapClear(99)).resolves.toMatchObject({ ok: false })
  })
})

describe('what a freshly loaded page is seeded with', () => {
  it('seeds the latest reading for a "latest" stream, not the whole ring', async () => {
    // `snapshot` is declared `latest`, so an array here resolves every path the
    // GPU pages read (`available`, `gpus.0.*`) to undefined - the pages and
    // both Overview cards then render their "no GPU detected" branch until the
    // next live tick, and indefinitely when the GPU interval is paused.
    const harness = moduleHarness('gpu', () => ({
      stdout: `${GPU_ROW}
===PROCS===
===UUID===
0, GPU-1
`,
      stderr: '',
      code: 0
    }))
    const instance = activateGpu(harness.ctx)
    await harness.ticks[0]()

    const seeded = instance.snapshots?.() as { snapshot: unknown; series: unknown }

    expect(Array.isArray(seeded.snapshot)).toBe(false)
    expect(seeded.snapshot).toMatchObject({ available: true })
    // A series stream is the opposite: the renderer expects the points.
    expect(Array.isArray(seeded.series)).toBe(true)

    instance.dispose()
  })

  it('seeds nothing rather than an empty object before the first reading', () => {
    const harness = moduleHarness('gpu', () => ({ stdout: '', stderr: '', code: 0 }))
    const instance = activateGpu(harness.ctx)

    expect((instance.snapshots?.() as { snapshot: unknown }).snapshot).toBeNull()

    instance.dispose()
  })
})
