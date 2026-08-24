/** The common shape the sidebar switcher and the Connect screen both format. */
export interface MachineSummary {
  machineId: string
  mode?: 'local' | 'ssh'
  label?: string
  host?: string
  port?: number
  username?: string
}

/** A human label for a machine: its saved name, else user@host, else its id. */
export function machineLabel(machine: MachineSummary): string {
  const label = machine.label?.trim()
  if (label) return label
  if (machine.mode === 'local') return 'Local machine'
  if (machine.host) return machine.username ? `${machine.username}@${machine.host}` : machine.host
  return machine.machineId
}

/** Where a machine actually is - user@host:port, or just the host for local. */
export function machineEndpoint(machine: MachineSummary): string {
  if (machine.mode === 'local') return machine.host ?? 'Local machine'
  if (!machine.host) return 'SSH machine'
  const host = machine.username ? `${machine.username}@${machine.host}` : machine.host
  return machine.port ? `${host}:${machine.port}` : host
}
