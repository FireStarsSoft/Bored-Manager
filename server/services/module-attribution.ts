import { AsyncLocalStorage } from 'async_hooks'

/**
 * Which module's code the current task started in, as "<id> on <machineId>".
 *
 * A module that forgets a `.catch` produces an `unhandledRejection` on some
 * later tick, long after the stack that would have named it is gone. The
 * process-level handler in server/index.ts deliberately logs and carries on
 * (one tab's module must not take every user's server down), which makes the
 * log line the only lead - and "somebody forgot a catch" with no name is not
 * much of one. AsyncLocalStorage follows promise chains, so a promise created
 * anywhere inside a module entry point still carries this label when the
 * rejection finally surfaces in that handler.
 *
 * ModulesHost wraps every place it hands control to module code - activate,
 * dispose, RPC handlers, poller ticks, snapshots, refreshSlow, applyPollers,
 * onConfigChange - so module authors get the attribution without doing
 * anything, and code the host runs for itself stays unlabelled.
 */
const moduleTask = new AsyncLocalStorage<string>()

/** Run one module entry point under its attribution label. */
export function runAsModule<T>(label: string, fn: () => T): T {
  return moduleTask.run(label, fn)
}

/** The label of the module task this code is running under, if any. */
export function currentModuleAttribution(): string | undefined {
  return moduleTask.getStore()
}
