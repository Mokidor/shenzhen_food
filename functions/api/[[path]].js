/**
 * Cloudflare Pages Function catching `/api` and `/api/*`.
 * Shares the exact same Web Standard runtime as `worker/index.mjs`.
 */
import { handleCloudflareRequest } from '../../backend/src/cloudflare.mjs'

export function onRequest(context) {
  return handleCloudflareRequest(context.request, context.env, context)
}
