import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const INSTALL_SCRIPT = join(__dirname, '../../../install.sh')

/**
 * What `install.sh --refresh` keeps from data/ when it reinstalls the folder.
 * auth-lock.json holds the login lockout (server/auth.ts) and .bak is the
 * recovery copy private-file.ts falls back to; dropping them would lift every
 * lockout, which only `bored-manager unlock` may do. data/sessions/ is
 * deliberately not kept: --refresh says it deletes sessions.
 */
const KEPT = [
  'data/user-settings',
  'data/users',
  'data/secret.key',
  'data/known-hosts.json',
  'data/connections.json',
  'data/module-data',
  'data/auth-lock.json',
  'data/auth-lock.json.bak'
]

/** install.sh is a bash script that stops and replaces an install, so it is read as text. */
function keepItems(script: string): string[] {
  const match = /^KEEP_ITEMS=\(\n([\s\S]*?)^\)/m.exec(script)
  if (!match) throw new Error('install.sh has no KEEP_ITEMS array')
  return match[1]
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
    .sort()
}

describe('install.sh --refresh keeps user data', () => {
  it('KEEP_ITEMS lists every kept data entry', () => {
    expect(keepItems(readFileSync(INSTALL_SCRIPT, 'utf8'))).toEqual([...KEPT].sort())
  })

  it('keeps the login lockout state and its recovery copy', () => {
    const items = keepItems(readFileSync(INSTALL_SCRIPT, 'utf8'))
    expect(items).toContain('data/auth-lock.json')
    expect(items).toContain('data/auth-lock.json.bak')
  })
})
