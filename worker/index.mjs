/**
 * Cloudflare Workers entry point (with Static Assets, D1, optional R2, and Cron Trigger).
 */
import { handleCloudflareRequest, handleCloudflareScheduled } from '../backend/src/cloudflare.mjs'

export default {
  async fetch(request, env, ctx) {
    return handleCloudflareRequest(request, env, ctx)
  },

  async scheduled(controller, env, ctx) {
    return handleCloudflareScheduled(controller, env, ctx)
  },
}
