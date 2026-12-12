/** ssh2 persists SHA-256 as hex; OpenSSH displays the same digest as unpadded base64. */
export function sshFingerprint(hex: string): string {
  if (!/^[0-9a-f]{64}$/i.test(hex)) return 'Invalid SSH fingerprint'
  const bytes = hex.match(/../g)!.map(byte => String.fromCharCode(parseInt(byte, 16))).join('')
  return `SHA256:${btoa(bytes).replace(/=+$/, '')}`
}
