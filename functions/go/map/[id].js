/**
 * Cloudflare Pages Function catching `/go/map/:id`.
 * Shares the exact same Web Standard runtime as `worker/index.mjs`.
 */
import { handleCloudflareRequest } from '../../../backend/src/cloudflare.mjs'

export function onRequest(context) {
  return handleCloudflareRequest(context.request, context.env, context)
}
