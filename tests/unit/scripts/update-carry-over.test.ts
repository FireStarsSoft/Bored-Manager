import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const UPDATE_SCRIPT = join(__dirname, '../../../scripts/update.sh')

/**
 * What the in-app update must carry from the backup into the new folder.
 * auth-lock.json holds the login lockout (server/auth.ts); dropping it on an
 * update would lift every lockout, which only `bored-manager unlock` may do.
 */
const CARRIED = [
  'connections.json',
  'user-settings',
  'users',
  'secret.key',
  'module-data',
  'known-hosts.json',
  'auth-lock.json',
  'auth-lock.json.bak',
  'sessions'
]

/**
 * scripts/update.sh is run by the app after it quits and calls systemctl, so it
 * is read as text here; scripts/verify-lifecycle.sh is what runs it for real.
 */
function updateScript(): string {
  return readFileSync(UPDATE_SCRIPT, 'utf8')
}

/** Names that step 5 copies out of "$BACKUP_DIR/data/<name>" into "$APP_DIR/data/". */
function restoredFromBackup(script: string): string[] {
  const start = script.indexOf('# --- 5. ')
  const end = script.indexOf('# --- 5b. ')
  if (start < 0 || end < start) throw new Error('scripts/update.sh has no step 5 section')
  const section = script.slice(start, end)
  const names = new Set<string>()
  const copy = /^[ \t]*cp -[af] "\$BACKUP_DIR\/data\/([^"/]+)\/?\.?"\s+"\$APP_DIR\/data\/\1\/?"/gm
  for (const match of section.matchAll(copy)) names.add(match[1])
  return [...names].sort()
}

describe('scripts/update.sh carries user data over', () => {
  it('step 5 restores every carried data entry from the backup', () => {
    expect(restoredFromBackup(updateScript())).toEqual([...CARRIED].sort())
  })

  it('restores the login lockout state (data/auth-lock.json)', () => {
    expect(restoredFromBackup(updateScript())).toContain('auth-lock.json')
  })

  it('the header comment lists every carried entry', () => {
    const header = updateScript().split('\nset -euo pipefail')[0]
    const listed = new Set((header.match(/data\/[\w.-]+/g) ?? []).map((t) => t.slice(5).replace(/\.+$/, '')))
    const missing = CARRIED.filter((name) => !listed.has(name))
    expect(missing).toEqual([])
  })
})
