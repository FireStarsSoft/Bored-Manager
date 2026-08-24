import { unlock } from './auth'

/**
 * Standalone entry for `./bored-manager unlock` (built to out/server/unlock.mjs).
 * Split out of index.ts so clearing a login lockout doesn't pull in and
 * evaluate the whole server - the Express app, the RPC router, module
 * discovery - just to touch one lock file.
 */
try {
  unlock()
  console.log('webUI unlocked')
  process.exit(0)
} catch (error) {
  console.error(`could not unlock webUI: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
