/**
 * A v4 UUID that works on every origin this app is actually opened from.
 *
 * `crypto.randomUUID` is gated on a secure context: it exists on `https://`
 * and on `http://localhost`, and is simply absent on `http://192.168.1.5:5173`.
 * Every id in the client — cell ids, action ids, run ids — was minted through
 * it, so on a plain-http LAN address the first click of Add cell threw before
 * `dispatch` ran and nothing at all happened. `crypto.getRandomValues` has no
 * such gate, so the fallback assembles the same v4 layout from it by hand.
 */
export function uuid(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()

  const bytes = crypto.getRandomValues(new Uint8Array(16))
  // Version nibble (4) and variant bits (10xx), per RFC 4122 §4.4.
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80

  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
