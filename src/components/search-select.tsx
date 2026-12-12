import * as React from 'react'
import { Check, ChevronsUpDown } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { cn } from '@/lib/utils'
import type { SelectOption } from './select-field'

/**
 * Keyboard navigation is cmdk's; remote search and paging are controlled by the caller.
 * An empty value shows the placeholder; a selected option whose label is empty shows its value.
 */
export function SearchSelect<T extends string>({ value, onChange, options, className, disabled, id, size,
  'aria-label': label, search, onSearchChange, onOpenChange, footer, loading = false
}: {
  value: T; onChange: (value: T) => void; options: SelectOption<T>[]; className?: string
  disabled?: boolean; id?: string; size?: 'sm' | 'default'; 'aria-label'?: string; search?: string
  onSearchChange?: (search: string) => void; onOpenChange?: (open: boolean) => void
  footer?: React.ReactNode; loading?: boolean
}): React.JSX.Element {
  const [open, setOpen] = React.useState(false)
  const [last, setLast] = React.useState<SelectOption<T>>()
  const selected = options.find(o => o.value === value)
  React.useEffect(() => { if (selected) setLast(selected) }, [selected])
  const setOpened = (next: boolean): void => { setOpen(next); onOpenChange?.(next) }
  const shown = selected?.label || (last?.value === value ? last.label : '') || value
  return <Popover open={open} onOpenChange={setOpened}>
    <PopoverTrigger asChild>
      <Button type="button" id={id} role="combobox" aria-expanded={open} aria-label={label} disabled={disabled}
        variant="outline" size={size} className={cn('justify-between font-normal', className)}>
        <span className={cn('truncate', !shown && 'text-muted-foreground')}>{shown || 'Select…'}</span>
        <ChevronsUpDown aria-hidden className="ml-2 size-3.5 shrink-0" />
      </Button>
    </PopoverTrigger>
    <PopoverContent className="w-[max(16rem,var(--radix-popover-trigger-width))] p-0" align="start">
      <Command shouldFilter={!onSearchChange}>
        <CommandInput aria-label={`Search ${label ?? 'options'}`} placeholder="Search…" value={search} onValueChange={onSearchChange} />
        <CommandList aria-busy={loading}>
          <CommandEmpty>{loading ? 'Loading…' : 'No matches'}</CommandEmpty>
          {options.map(option => <CommandItem key={option.value} value={option.value || '__empty_option__'} keywords={[option.label]}
            onSelect={() => { onChange(option.value); setLast(option); setOpened(false) }}>
            <Check aria-hidden className={cn('size-3.5', value !== option.value && 'invisible')} />{option.label}
          </CommandItem>)}
        </CommandList>
      </Command>
      {footer}
    </PopoverContent>
  </Popover>
}
