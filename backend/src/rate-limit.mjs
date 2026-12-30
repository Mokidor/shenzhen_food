/**
 * Pure Web Standard per-IP sliding-window rate limiter and optional Cloudflare
 * Turnstile verification (zero node:* imports, zero D1 writes when rate-limited).
 */

const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'

/**
 * Extract best-effort client IP from trusted proxy headers.
 * - `cf-connecting-ip` is trusted ONLY when `trustCfHeaders: true` (Cloudflare Workers/Pages
 *   or an origin explicitly behind Cloudflare).
 * - When `trustForwardedFor: true`, uses the RIGHTMOST `x-forwarded-for` entry (appended by
 *   the trusted reverse proxy, never the client-spoofable leftmost entry).
 *
 * @param {Request} request
 * @param {{ trustCfHeaders?: boolean, trustForwardedFor?: boolean }} [options]
 */
export function extractClientIp(request, { trustCfHeaders = false, trustForwardedFor = false } = {}) {
  if (trustCfHeaders) {
    const cfIp = String(request.headers.get('cf-connecting-ip') ?? '').trim()
    if (cfIp) return cfIp
  }
  if (trustForwardedFor) {
    const xff = String(request.headers.get('x-forwarded-for') ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
    if (xff.length > 0) return xff[xff.length - 1]
  }
  return 'unknown'
}

/**
 * Bounded in-memory sliding-window rate limiter.
 * Blocks excessive bursts before any database write is executed.
 */
export function createRateLimiter({ maxBuckets = 2000 } = {}) {
  const buckets = new Map()

  function pruneOldest(nowMs, maxWindowMs) {
    for (const [key, entry] of buckets.entries()) {
      if (entry.timestamps.length === 0 || nowMs - entry.timestamps[entry.timestamps.length - 1] > maxWindowMs) {
        buckets.delete(key)
      }
      if (buckets.size < maxBuckets) break
    }
    while (buckets.size >= maxBuckets) {
      const oldest = buckets.keys().next().value
      if (oldest === undefined) break
      buckets.delete(oldest)
    }
  }

  /**
   * Consume 1 slot for `key` within `windowMs` if under `limit`.
   * @param {string} key
   * @param {{ limit: number, windowMs: number, nowMs?: number }} rule
   */
  function consume(key, { limit, windowMs, nowMs = Date.now() }) {
    if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(windowMs) || windowMs <= 0) {
      return { allowed: true, remaining: Infinity, retryAfterSeconds: 0 }
    }
    const cutoff = nowMs - windowMs
    let entry = buckets.get(key)
    if (!entry) {
      if (buckets.size >= maxBuckets) pruneOldest(nowMs, windowMs)
      entry = { timestamps: [] }
      buckets.set(key, entry)
    } else {
      // Refresh LRU ordering.
      buckets.delete(key)
      buckets.set(key, entry)
    }

    const active = entry.timestamps.filter((ts) => ts > cutoff)
    entry.timestamps = active

    if (active.length >= limit) {
      const retryMs = Math.max(1000, active[0] + windowMs - nowMs)
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.ceil(retryMs / 1000),
      }
    }

    active.push(nowMs)
    return {
      allowed: true,
      remaining: Math.max(0, limit - active.length),
      retryAfterSeconds: 0,
    }
  }

  function clear() {
    buckets.clear()
  }

  return { consume, clear }
}

/**
 * Optional Cloudflare Turnstile server-side token verification.
 * Fails closed on missing token, HTTP error, or network error.
 */
export async function verifyTurnstileToken({
  secretKey,
  token,
  remoteIp = '',
  fetchImpl = globalThis.fetch,
  timeoutMs = 5000,
}) {
  if (!secretKey) return { ok: true, skipped: true }
  const cleanToken = typeof token === 'string' ? token.trim() : ''
  if (!cleanToken) return { ok: false, code: 'turnstile_required', message: '请先完成人机验证' }

  const form = new URLSearchParams({
    secret: secretKey,
    response: cleanToken,
  })
  if (remoteIp && remoteIp !== 'unknown') {
    form.set('remoteip', remoteIp)
  }

  try {
    const response = await fetchImpl(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) {
      return { ok: false, code: 'turnstile_failed', message: '人机验证服务暂不可用，请稍后重试' }
    }
    const result = await response.json().catch(() => null)
    if (result?.success === true) return { ok: true, skipped: false }
    return { ok: false, code: 'turnstile_failed', message: '人机验证未通过，请重试' }
  } catch {
    return { ok: false, code: 'turnstile_failed', message: '人机验证超时，请稍后重试' }
  }
}
