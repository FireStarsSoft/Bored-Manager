/**
 * The gap between this browser's clock and the server's, learned from
 * `push:hello` when each socket opens (see store.ts's `init`). `now()` stands
 * in for `Date.now()` wherever an age/duration is computed against a
 * server-issued timestamp, so a browser clock sitting minutes off from the
 * server's does not turn into a wrong "Ns ago" or duration label.
 */
let offsetMs = 0

export function setServerOffset(offset: number): void {
  offsetMs = offset
}

/** The server's own idea of "now", as best this browser can tell. */
export function now(): number {
  return Date.now() + offsetMs
}
