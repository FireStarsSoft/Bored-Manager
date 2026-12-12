// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { SearchSelect } from '@/components/search-select'
import { SelectField } from '@/components/select-field'

afterEach(cleanup)

const many = Array.from({ length: 21 }, (_, i) => ({ value: `w${i}`, label: `Port ${i}` }))

describe('SearchSelect', () => {
  it('shows the placeholder for an empty value and keeps its accessible name', () => {
    render(<SearchSelect aria-label="WAN" value="" onChange={() => {}} options={many} />)
    const box = screen.getByRole('combobox', { name: 'WAN' })
    expect(box).toHaveTextContent('Select…')
  })

  it('keeps a <label>-given name while showing the placeholder', () => {
    render(<><label htmlFor="wan">Uplink</label><SearchSelect id="wan" value="" onChange={() => {}} options={[]} /></>)
    expect(screen.getByRole('combobox', { name: 'Uplink' })).toHaveTextContent('Select…')
  })

  it('shows the label of an empty-valued option when one exists', () => {
    render(<SearchSelect aria-label="WAN" value="" onChange={() => {}} options={[{ value: '', label: 'None' }, ...many]} />)
    expect(screen.getByRole('combobox', { name: 'WAN' })).toHaveTextContent('None')
  })

  it('still shows an unknown non-empty value as itself', () => {
    render(<SearchSelect aria-label="WAN" value="w99" onChange={() => {}} options={many} />)
    expect(screen.getByRole('combobox', { name: 'WAN' })).toHaveTextContent('w99')
  })

  it('shows the value of a selected option whose label is empty', () => {
    render(<SearchSelect aria-label="WAN" value="eth1" onChange={() => {}} options={[{ value: 'eth1', label: '' }, ...many]} />)
    expect(screen.getByRole('combobox', { name: 'WAN' })).toHaveTextContent('eth1')
  })
})

describe('SelectField', () => {
  it('passes size to the searchable form', () => {
    render(<SelectField aria-label="WAN" size="sm" value="w1" onChange={() => {}} options={many} />)
    expect(screen.getByRole('combobox', { name: 'WAN' })).toHaveAttribute('data-size', 'sm')
  })

  it('keeps the default size on the searchable form when none is given', () => {
    render(<SelectField aria-label="WAN" value="w1" onChange={() => {}} options={many} />)
    expect(screen.getByRole('combobox', { name: 'WAN' })).toHaveAttribute('data-size', 'default')
  })
})
