// @vitest-environment jsdom

/**
 * Theme and density moved to per-device storage (store.ts setTheme/setDensity)
 * so that one browser's pick stops overwriting another's. DisplayCard has to
 * read and write through those, not through updateSettings - which would
 * still round-trip to the shared settings document.
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DisplayCard } from '@/tabs/settings/DisplayCard'

const mocks = vi.hoisted(() => ({
  updateSettings: vi.fn(),
  setTheme: vi.fn(),
  setDensity: vi.fn()
}))

vi.mock('@/state/store', () => ({
  useApp: (selector: (state: unknown) => unknown) =>
    selector({
      settings: { historyWindow: 60 },
      updateSettings: mocks.updateSettings,
      theme: 'dark',
      setTheme: mocks.setTheme,
      density: 'medium',
      setDensity: mocks.setDensity
    })
}))

vi.mock('@/components/select-field', () => ({
  SelectField: ({
    value,
    onChange,
    options
  }: {
    value: string
    onChange: (v: string) => void
    options: Array<{ value: string; label: string }>
  }) => (
    <select role="combobox" value={value} onChange={(e) => onChange(e.target.value)}>
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  )
}))

describe('DisplayCard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    cleanup()
  })

  it('changes theme and density through the per-device setters, not through settings', () => {
    render(<DisplayCard />)
    // Document order matches the JSX: Theme, Density, then History window.
    const [themeSelect, densitySelect] = screen.getAllByRole('combobox')

    fireEvent.change(themeSelect, { target: { value: 'light' } })
    expect(mocks.setTheme).toHaveBeenCalledWith('light')

    fireEvent.change(densitySelect, { target: { value: 'high' } })
    expect(mocks.setDensity).toHaveBeenCalledWith('high')

    expect(mocks.updateSettings).not.toHaveBeenCalled()
  })

  it('still saves the default history window through settings, since that one stays shared', () => {
    render(<DisplayCard />)
    const [, , windowSelect] = screen.getAllByRole('combobox')

    fireEvent.change(windowSelect, { target: { value: '300' } })

    expect(mocks.updateSettings).toHaveBeenCalledWith({ historyWindow: 300 })
    expect(mocks.setTheme).not.toHaveBeenCalled()
    expect(mocks.setDensity).not.toHaveBeenCalled()
  })
})
