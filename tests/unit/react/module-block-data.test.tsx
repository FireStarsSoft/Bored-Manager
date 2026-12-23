// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChartBlock, SectionBlock } from '@shared/module-ui'
import type { ModuleManifest } from '@shared/modules'
import { DEFAULT_SETTINGS } from '@shared/types'

vi.hoisted(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {}
    })
  })
})

const chartMocks = vi.hoisted(() => ({
  sparkline: vi.fn((_props: unknown) => null),
  detail: vi.fn((_props: unknown) => null)
}))

vi.mock('@/components/charts', () => ({
  Sparkline: chartMocks.sparkline,
  DetailChart: chartMocks.detail
}))

const apiMocks = vi.hoisted(() => ({ query: vi.fn(async () => []) }))

vi.mock('@/lib/api', () => ({ api: { history: { query: apiMocks.query } } }))

const moduleMocks = vi.hoisted(() => ({ call: vi.fn() }))

vi.mock('@/lib/modules', async () => {
  const actual = await vi.importActual<typeof import('@/lib/modules')>('@/lib/modules')
  return { ...actual, moduleCall: moduleMocks.call }
})

import { pushLatest, pushSeries, clearModuleBus } from '../../../src/lib/module-bus'
import { useModuleSpecs } from '../../../src/lib/module-registry'
import { useApp } from '../../../src/state/store'
import { BlockData } from '../../../src/modules/binding'
import { ChartBlockView } from '../../../src/modules/blocks/ChartBlock'
import { StatBlockView } from '../../../src/modules/blocks/StatBlock'
import { SectionBlockView } from '../../../src/modules/blocks/SectionBlock'
import { TooltipProvider } from '../../../src/components/ui/tooltip'

const manifest = {
  apiVersion: 2,
  id: 'probe',
  name: 'Probe',
  version: '1.0.0',
  description: 'Test module.',
  author: 'tests',
  entries: { main: 'main/index.ts' },
  streams: [
    { event: 'snapshot', kind: 'latest' },
    { event: 'series', kind: 'series' }
  ]
} as ModuleManifest

beforeEach(() => {
  clearModuleBus()
  useModuleSpecs.setState({
    list: [{ id: 'probe', manifest, pages: {}, widgets: {}, pageProblems: {}, widgetProblems: {} }]
  })
  chartMocks.sparkline.mockClear()
  chartMocks.detail.mockClear()
  moduleMocks.call.mockReset()
})

afterEach(() => cleanup())

it('keeps an unread measurement out of both the stat value and its sparkline', () => {
  const now = Date.now()
  pushLatest('probe', 'snapshot', { bound: null })
  for (const point of [{ t: now - 2000, bound: 7 }, { t: now - 1000, bound: null }, { t: now, bound: 0 }])
    pushSeries('probe', 'series', point)
  render(<StatBlockView block={{ type: 'stat', label: 'Bound', format: 'number',
    source: { kind: 'stream', event: 'snapshot', path: 'bound' },
    spark: { source: { kind: 'stream', event: 'series' }, key: 'bound' } }}
    ctx={{ moduleId: 'probe', machineId: 'a', visible: true, compact: false, windowSec: 60 }} />)
  expect(screen.getByText('—')).toBeInTheDocument()
  const points = (chartMocks.sparkline.mock.calls.at(-1)?.[0] as { data: Array<{ t: number; v?: number }> }).data
  expect(points.map(point => point.v)).toEqual([7, undefined, 0])
})

describe('module block data isolation', () => {
  it('does not re-render a stream source when core system metrics change', () => {
    const renders = vi.fn()
    render(
      <BlockData
        moduleId="probe"
        source={{ kind: 'stream', event: 'snapshot' }}
        opts={{ visible: true }}
      >
        {({ value }) => {
          renders(value)
          return <span>{String((value as { label?: string } | null)?.label ?? 'empty')}</span>
        }}
      </BlockData>
    )

    act(() => pushLatest('probe', 'snapshot', { label: 'ready' }))
    expect(screen.getByText('ready')).toBeTruthy()
    renders.mockClear()

    act(() => {
      useApp.setState({ system: [{ t: Date.now() }] as never })
    })
    expect(renders).not.toHaveBeenCalled()
  })

  it('does not mount a recharts surface while a chart block is hidden', () => {
    const block = {
      type: 'chart',
      kind: 'area',
      source: { kind: 'stream', event: 'snapshot' },
      series: [{ key: 'value', label: 'Value' }]
    } as ChartBlock

    render(
      <ChartBlockView
        block={block}
        ctx={{
          moduleId: 'probe',
          visible: false,
          windowSec: 60,
          compact: false
        }}
      />
    )

    expect(chartMocks.sparkline).not.toHaveBeenCalled()
    expect(chartMocks.detail).not.toHaveBeenCalled()
  })

  it('truncates a stream-kind series chart to the requested window instead of the whole live ring', () => {
    const now = Date.now()
    pushSeries('probe', 'series', { t: now - 5 * 60 * 1000, v: 1 } as { t: number })
    pushSeries('probe', 'series', { t: now - 30_000, v: 2 } as { t: number })
    pushSeries('probe', 'series', { t: now, v: 3 } as { t: number })

    render(
      <ChartBlockView
        block={{
          type: 'chart',
          kind: 'area',
          source: { kind: 'stream', event: 'series' },
          series: [{ key: 'v', label: 'V' }]
        } as ChartBlock}
        ctx={{ moduleId: 'probe', visible: true, windowSec: 60, compact: false }}
      />
    )

    const props = chartMocks.detail.mock.calls.at(-1)?.[0] as unknown as { data: Array<{ v: number }> }
    expect(props.data.map((p) => p.v)).toEqual([2, 3])
  })

  it("resolves a history source's live tail from its declared liveEvent and projects to just t + keys", () => {
    const now = Date.now()
    pushSeries('probe', 'series', { t: now, value: 42, extra: 99 } as { t: number })

    let seen: unknown
    render(
      <BlockData
        moduleId="probe"
        source={{ kind: 'history', stream: 'probe', keys: ['value'], liveEvent: 'series' }}
        opts={{ visible: true, windowSec: 60 }}
      >
        {({ value }) => {
          seen = value
          return null
        }}
      </BlockData>
    )

    // `extra` is not in `keys`, so it must not reach the chart - and the
    // stream is not connected in this test, so this is the live tail alone.
    expect(seen).toEqual([{ t: now, value: 42 }])
  })

  it("forwards a chart block's declared kind and stacked flag to the chart primitive", () => {
    const block = {
      type: 'chart',
      kind: 'bar',
      stacked: true,
      source: { kind: 'stream', event: 'snapshot' },
      series: [{ key: 'value', label: 'Value' }]
    } as ChartBlock

    render(
      <ChartBlockView
        block={block}
        ctx={{ moduleId: 'probe', visible: true, windowSec: 60, compact: true }}
      />
    )

    const props = chartMocks.sparkline.mock.calls.at(-1)?.[0] as unknown as { kind: string; stacked: boolean }
    expect(props.kind).toBe('bar')
    expect(props.stacked).toBe(true)
  })

  it('forces the archive query for a module history source even at a window inside the live ring', async () => {
    apiMocks.query.mockClear()
    useApp.setState({
      activeMachineId: 'm1',
      machines: [{ machineId: 'm1', revision: 0 }] as never,
      status: { connected: true } as never,
      settings: { ...DEFAULT_SETTINGS, history: { enabled: true, retentionHours: 6, maxStorageMB: 200 } } as never
    })

    render(
      <BlockData
        moduleId="probe"
        source={{ kind: 'history', stream: 'probe', keys: ['value'] }}
        opts={{ visible: true, windowSec: 60 }}
      >
        {() => null}
      </BlockData>
    )

    // A module's own history has no live tail below the ring window unless a
    // caller already emitted samples this session - so even a 60s window has
    // to go through the archive (the server answers it from its RAM ring).
    // `windowSec` goes over the wire now, not a client-computed fromMs/toMs -
    // the server works out `to = Date.now()` itself (see HelloPayload).
    await waitFor(() => expect(apiMocks.query).toHaveBeenCalledWith('m1', 'probe', 60, 600))
  })

  it('keeps a live module-history point that is old by the wall clock but is its ring\'s own newest', async () => {
    apiMocks.query.mockClear()
    useApp.setState({
      activeMachineId: 'm1',
      machines: [{ machineId: 'm1', revision: 0 }] as never,
      status: { connected: true } as never,
      settings: { ...DEFAULT_SETTINGS, history: { enabled: true, retentionHours: 6, maxStorageMB: 200 } } as never
    })

    // Far behind Date.now() - a feed that stalled, or a browser clock running
    // fast - but the only (so also the newest) point this ring has ever seen.
    // The archive mock resolves empty, so the windowed value comes straight
    // from this live point; the old `Date.now() - windowSec*1000` cutoff
    // would have excluded it outright.
    act(() => pushSeries('probe', 'series', { t: 1_000, value: 42 } as never))

    const values: unknown[] = []
    render(
      <BlockData
        moduleId="probe"
        source={{ kind: 'history', stream: 'probe', keys: ['value'] }}
        opts={{ visible: true, windowSec: 60 }}
      >
        {({ value }) => {
          values.push(value)
          return null
        }}
      </BlockData>
    )

    await waitFor(() => {
      const last = values.at(-1) as Array<{ value?: number }>
      expect(last.some((p) => p.value === 42)).toBe(true)
    })
  })

  it("resolves a section's slowAt from a stream and feeds it to the age label instead of \"never\"", () => {
    const now = Date.now()
    pushLatest('probe', 'snapshot', { t: now })

    const block = {
      type: 'section',
      title: 'Machines',
      slowTarget: 'probe',
      slowAt: { kind: 'stream', event: 'snapshot', path: 't' },
      blocks: []
    } as SectionBlock

    render(
      <TooltipProvider>
        <SectionBlockView
          block={block}
          ctx={{ moduleId: 'probe', visible: true, windowSec: 60, compact: false }}
        />
      </TooltipProvider>
    )

    expect(screen.queryByText('never')).toBeNull()
    expect(screen.getByText(/ago$/)).toBeTruthy()
  })

  it('shows "never" for a slowTarget section that declares no slowAt', () => {
    const block = {
      type: 'section',
      title: 'Machines',
      slowTarget: 'probe',
      blocks: []
    } as SectionBlock

    render(
      <TooltipProvider>
        <SectionBlockView
          block={block}
          ctx={{ moduleId: 'probe', visible: true, windowSec: 60, compact: false }}
        />
      </TooltipProvider>
    )

    expect(screen.getByText('never')).toBeTruthy()
  })
})

describe('invoke source', () => {
  beforeEach(() => {
    useApp.setState({
      activeMachineId: 'm1',
      machines: [{ machineId: 'm1', revision: 0 }] as never
    })
  })

  it('keeps the last resolved value on screen while a refetch is in flight, instead of blanking it', async () => {
    let resolveSecond: (v: unknown) => void = () => {}
    moduleMocks.call.mockResolvedValueOnce('first').mockImplementationOnce(
      () => new Promise((resolve) => { resolveSecond = resolve })
    )

    let refetch: () => void = () => {}
    const seen: unknown[] = []
    render(
      <BlockData
        moduleId="probe"
        source={{ kind: 'invoke', method: 'readValue' }}
        opts={{ visible: true }}
      >
        {(data) => {
          seen.push(data.value)
          refetch = data.refetch
          return null
        }}
      </BlockData>
    )

    await waitFor(() => expect(seen.at(-1)).toBe('first'))
    const seenAtFirst = seen.length

    act(() => refetch())
    // The refetch's own call has not resolved yet - the value already on
    // screen must not be blanked out for the round trip.
    expect(seen.at(-1)).toBe('first')

    await act(async () => {
      resolveSecond('second')
      await Promise.resolve()
    })

    await waitFor(() => expect(seen.at(-1)).toBe('second'))
    expect(seen.slice(seenAtFirst)).not.toContain(undefined)
  })

  it('toasts a repeated identical invoke failure once, but toasts again when the message changes', async () => {
    const notice = vi.fn()
    useApp.setState({ showNotice: notice } as never)
    moduleMocks.call.mockRejectedValue(new Error('boom'))

    let refetch: () => void = () => {}
    const errors: Array<string | undefined> = []
    render(
      <BlockData
        moduleId="probe"
        source={{ kind: 'invoke', method: 'readValue' }}
        opts={{ visible: true }}
      >
        {(data) => {
          errors.push(data.error)
          refetch = data.refetch
          return null
        }}
      </BlockData>
    )

    await waitFor(() => expect(errors.at(-1)).toBe('probe.readValue: boom'))
    expect(notice).toHaveBeenCalledTimes(1)

    act(() => refetch())
    await waitFor(() => expect(moduleMocks.call).toHaveBeenCalledTimes(2))
    // Same message as last time - no second toast for the repeat.
    expect(notice).toHaveBeenCalledTimes(1)

    moduleMocks.call.mockRejectedValue(new Error('different'))
    act(() => refetch())
    await waitFor(() => expect(errors.at(-1)).toBe('probe.readValue: different'))
    expect(notice).toHaveBeenCalledTimes(2)
  })
})
