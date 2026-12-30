/**
 * WeChat OAuth client for two independent login channels:
 * - service_account: OAuth inside the WeChat client, using a certified service account
 * - website_app: QR / quick login on the WeChat Open Platform website app
 *
 * AppIDs and secrets come only from server-side configuration. No secret is
 * returned to the browser. Exchanging a code is the only network call made
 * during login; nothing is stored except the resulting WeChat identity.
 */
const AUTHORIZE_URL = {
  service_account: 'https://open.weixin.qq.com/connect/oauth2/authorize',
  website_app: 'https://open.weixin.qq.com/connect/qrconnect',
}
const API_BASE = 'https://api.weixin.qq.com'

function channelConfig(channel, configs) {
  return channel === 'service_account' ? configs.serviceAccount : configs.websiteApp
}

function ensureConfigured(channel, configs) {
  if (!Object.prototype.hasOwnProperty.call(AUTHORIZE_URL, channel)) {
    throw new Error('不支持的微信登录通道')
  }
  const config = channelConfig(channel, configs)
  if (!config?.appId || !config?.appSecret) {
    throw new Error('微信登录通道尚未配置')
  }
  return config
}

export function createWechatClient({
  serviceAccount = {},
  websiteApp = {},
  fetchImpl = globalThis.fetch,
} = {}) {
  const configs = { serviceAccount, websiteApp }

  function channels() {
    return {
      service_account: Boolean(serviceAccount.appId && serviceAccount.appSecret),
      website_app: Boolean(websiteApp.appId && websiteApp.appSecret),
    }
  }

  function authorizationUrl({ channel, state, redirectUri }) {
    const config = ensureConfigured(channel, configs)
    const params = new URLSearchParams({
      appid: config.appId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: channel === 'service_account' ? 'snsapi_userinfo' : 'snsapi_login',
      state,
      lang: 'zh_CN',
    })
    return `${AUTHORIZE_URL[channel]}?${params.toString()}#wechat_redirect`
  }

  async function exchangeCode({ channel, code }) {
    const config = ensureConfigured(channel, configs)
    const tokenUrl = new URL('/sns/oauth2/access_token', API_BASE)
    tokenUrl.searchParams.set('appid', config.appId)
    tokenUrl.searchParams.set('secret', config.appSecret)
    tokenUrl.searchParams.set('code', code)
    tokenUrl.searchParams.set('grant_type', 'authorization_code')

    const tokenResponse = await fetchImpl(tokenUrl, { signal: AbortSignal.timeout(10000) })
    const token = await tokenResponse.json().catch(() => null)
    if (!tokenResponse.ok || !token?.openid) {
      const error = new Error(token?.errmsg || '微信授权码换取失败')
      error.code = 'wechat_exchange_failed'
      throw error
    }

    let nickname = null
    let avatarUrl = null
    let unionid = token.unionid || null
    try {
      const userUrl = new URL('/sns/userinfo', API_BASE)
      userUrl.searchParams.set('access_token', token.access_token)
      userUrl.searchParams.set('openid', token.openid)
      userUrl.searchParams.set('lang', 'zh_CN')
      const userResponse = await fetchImpl(userUrl, { signal: AbortSignal.timeout(10000) })
      const info = await userResponse.json().catch(() => null)
      if (userResponse.ok && info && !info.errcode) {
        nickname = info.nickname || null
        avatarUrl = info.headimgurl || null
        unionid = unionid || info.unionid || null
      }
    } catch {
      // Login only needs OpenID. A profile fetch failure must not block entry.
    }

    return {
      appId: config.appId,
      openid: token.openid,
      unionid,
      nickname,
      avatarUrl,
    }
  }

  return { channels, authorizationUrl, exchangeCode }
}
