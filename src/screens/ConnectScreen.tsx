import * as React from 'react'
import { RotateCw } from 'lucide-react'
import { useApp, type SessionMachine } from '@/state/store'
import { machineEndpoint, machineLabel } from '@/lib/machine-format'
import { useReconnectSessionMachine } from '@/lib/session-reconnect'
import { sshFingerprint } from '@/lib/ssh-fingerprint'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { ConnectForm } from '@/components/connect-form'

export function ConnectScreen(): React.JSX.Element | null {
  const hasConnectedActiveMachine = useApp(
    (state) =>
      state.activeMachineId != null &&
      state.machines.some(
        (machine) => machine.machineId === state.activeMachineId && machine.connected
      )
  )
  const machines = useApp((s) => s.machines) ?? []
  const sessionMachines = useApp((s) => s.sessionMachines) ?? []
  const connecting = useApp((s) => s.connecting)

  const [initialMachine, setInitialMachine] = React.useState<SessionMachine | undefined>()
  const { pending, clearPending, reconnect } = useReconnectSessionMachine(setInitialMachine)

  const connectedIds = React.useMemo(
    () => new Set(machines.filter((machine) => machine.connected).map((m) => m.machineId)),
    [machines]
  )
  // Everything this browser tab has connected to before, minus whatever the
  // pool already answers for - the same "not connected right now" list the
  // sidebar switcher shows once a machine is up, surfaced here too because
  // that sidebar does not exist until one is.
  const disconnected = React.useMemo(
    () => sessionMachines.filter((machine) => !connectedIds.has(machine.machineId)),
    [connectedIds, sessionMachines]
  )

  if (hasConnectedActiveMachine) return null

  const challenge = pending?.challenge

  return (
    <div className="flex h-full items-center justify-center overflow-y-auto bg-background p-6">
      <div className="w-full max-w-md">
        <div className="mb-6 text-center">
          <h1 className="text-2xl font-bold tracking-tight">
            Bored <span className="text-metric-gpu">Manager</span>
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Monitor a Linux machine: CPU, memory, network and disk, its packages
            and a terminal
          </p>
        </div>

        <ConnectForm initial={initialMachine} />

        {disconnected.length > 0 && (
          <div className="mt-4">
            <div className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              This session
            </div>
            <div className="flex flex-col gap-1.5">
              {disconnected.map((machine) => (
                <Card
                  key={machine.machineId}
                  className="flex flex-row items-center gap-1 p-1 pl-3"
                >
                  <div className="min-w-0 flex-1 py-1">
                    <div className="truncate text-sm">{machineLabel(machine)}</div>
                    <div className="truncate text-xs text-muted-foreground">
                      {machineEndpoint(machine)}
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Reconnect ${machineLabel(machine)}`}
                    disabled={connecting}
                    onClick={() => void reconnect(machine)}
                  >
                    <RotateCw aria-hidden />
                  </Button>
                </Card>
              ))}
            </div>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={challenge != null}
        onOpenChange={(open) => !open && clearPending()}
        title={challenge?.kind === 'changed' ? 'SSH host key changed' : 'Unknown SSH host key'}
        confirmLabel="Trust this host"
        destructive={challenge?.kind === 'changed'}
        message={
          challenge && (
            <>
              {challenge.kind === 'changed'
                ? 'The key this machine presented is not the one stored from last time. Someone may be intercepting the connection.'
                : 'This is the first time this app has seen this host. Compare the fingerprint with the machine before trusting it.'}
              <div className="mt-2 font-medium">
                {challenge.host}:{challenge.port}
              </div>
              <div className="mt-1 break-all font-mono text-xs">
                {sshFingerprint(challenge.fingerprint)}
              </div>
            </>
          )
        }
        onConfirm={() => {
          const machine = pending?.machine
          const confirmed = pending?.challenge
          clearPending()
          if (machine && confirmed) void reconnect(machine, confirmed)
        }}
      />
    </div>
  )
}
