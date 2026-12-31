/**
 * Web Standard cryptographic helpers compatible with both Cloudflare Workers/Pages
 * and Node 22.13+/24 without importing node:crypto.
 */

const ENCODER = new TextEncoder()

function bytesToHex(bytes) {
  let out = ''
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0')
  }
  return out
}

function bytesToBase64Url(bytes) {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i])
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

/**
 * Compute lowercase hexadecimal SHA-256 digest of a UTF-8 string.
 * Bit-for-bit identical to node:crypto createHash('sha256').update(value).digest('hex').
 * @param {string} value
 * @returns {Promise<string>}
 */
export async function sha256Hex(value) {
  const data = ENCODER.encode(String(value))
  const digest = await globalThis.crypto.subtle.digest('SHA-256', data)
  return bytesToHex(new Uint8Array(digest))
}

/**
 * Generate cryptographically random base64url string from byteLength random bytes.
 * @param {number} byteLength
 * @returns {string}
 */
export function randomBase64Url(byteLength) {
  const bytes = new Uint8Array(byteLength)
  globalThis.crypto.getRandomValues(bytes)
  return bytesToBase64Url(bytes)
}

export function newInviteCode() {
  return `szms-${randomBase64Url(24)}`
}

export function newSessionToken() {
  return randomBase64Url(32)
}

export function newId(prefix) {
  return `${prefix}-${globalThis.crypto.randomUUID()}`
}
