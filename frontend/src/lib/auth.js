/**
 * Decide which WeChat login channel matches the current browser.
 * Service accounts work inside the WeChat client; the website app opens the
 * PC QR/quick-login flow. When both are configured, prefer the channel that
 * actually fits the current environment.
 */
export function isWechatBrowser(userAgent = '') {
  return /MicroMessenger/i.test(String(userAgent))
}

export function pickWechatChannel(providers, userAgent = '') {
  const wechat = providers?.wechat ?? {}
  if (isWechatBrowser(userAgent) && wechat.service_account) return 'service_account'
  if (wechat.website_app) return 'website_app'
  return null
}

export function wechatChannelHint(channel) {
  if (channel === 'service_account') return '在微信内确认授权'
  if (channel === 'website_app') return '用微信扫码确认登录'
  return ''
}
