import * as React from 'react'
import type { HostKeyChallenge } from '@shared/types'
import { useApp, type SessionMachine } from '@/state/store'

export interface PendingSessionHostKey {
  machine: SessionMachine
  challenge: HostKeyChallenge
}

export interface ReconnectSessionMachine {
  pending: PendingSessionHostKey | null
  clearPending: () => void
  reconnect: (machine: SessionMachine, confirmedHostKey?: HostKeyChallenge) => Promise<void>
}

/**
 * Reconnecting a machine this browser has seen before. A local target or one
 * with a saved password can be dialled straight from its record; anything
 * else needs a password the browser never kept, so the caller is asked to put
 * up a form instead. Shared by the sidebar switcher and the Connect screen,
 * which offer the same "this session" list in different chrome.
 */
export function useReconnectSessionMachine(
  onNeedsForm: (machine: SessionMachine) => void
): ReconnectSessionMachine {
  const connect = useApp((s) => s.connect)
  const reconnectSaved = useApp((s) => s.reconnect)
  const noticeError = useApp((s) => s.noticeError)
  const [pending, setPending] = React.useState<PendingSessionHostKey | null>(null)

  const reconnect = async (
    machine: SessionMachine,
    confirmedHostKey?: HostKeyChallenge
  ): Promise<void> => {
    if (machine.mode === 'ssh' && !machine.savedId) {
      onNeedsForm(machine)
      return
    }

    try {
      const result = machine.savedId
        ? await reconnectSaved(
            machine.savedId,
            confirmedHostKey
              ? { fingerprint: confirmedHostKey.fingerprint, token: confirmedHostKey.token }
              : undefined
          )
        : await connect({ mode: 'local' })

      if (result.hostKey) {
        setPending({ machine, challenge: result.hostKey })
        return
      }
      if (result.needsCredentials) onNeedsForm(machine)
    } catch (err) {
      noticeError(err)
    }
  }

  return { pending, clearPending: () => setPending(null), reconnect }
}
