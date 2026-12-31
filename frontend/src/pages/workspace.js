import { api } from '../api.js'
import { h, isAbortError, prefersReducedMotion, setChildren } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { CATEGORY_META, categoryMeta, formatDateTime } from '../lib/format.js'
import { copyText, toast } from '../lib/toast.js'
import { errorState, skeletonBlock } from '../components/states.js'
import { createPager } from '../components/pager.js'
import { getUser, loginWithInvite, logout, refreshSession, roleLabel } from '../session.js'
import { isWechatBrowser, pickWechatChannel, wechatChannelHint } from '../lib/auth.js'

const CATEGORY_KEYS = Object.keys(CATEGORY_META)
const BRAND_CATEGORIES = new Set(['drink', 'snack'])
const KIND_LABELS = {
  new_shop: '新店 + 推荐',
  recommendation: '补充推荐',
  report: '避雷报告',
}
const ROLE_OPTIONS = [['member', '成员'], ['reviewer', '审核员'], ['admin', '管理员']]
const USER_PAGE_SIZE = 10
const WECHAT_BOUND_LABELS = {
  service_account: '微信内',
  website_app: '网站扫码',
}
const WECHAT_ERROR_MESSAGES = {
  state_invalid: '微信登录状态已失效，请重新发起登录。',
  wechat_not_configured: '微信登录暂未配置。',
  access_denied: '微信授权未完成，请重试。',
  wechat_exchange_failed: '微信授权校验失败，请稍后再试。',
  invalid_invite: '邀请码无效或已失效。',
  account_inactive: '账号已停用，请联系管理员。',
  wechat_identity_conflict: '该微信关联了多个账号或已绑定其他身份，请联系管理员。',
  wechat_already_bound: '该账号已绑定微信，请直接用微信登录，或先登录后绑定。',
  wechat_account_in_use: '这个微信已绑定其他账号。',
  wechat_unionid_in_use: '这个微信已关联其他账号。',
  bind_session_mismatch: '登录状态发生变化，请重新登录后再绑定。',
  wechat_failed: '微信登录失败，请重试。',
}

function wechatErrorMessage(code) {
  return WECHAT_ERROR_MESSAGES[code] || '微信登录未完成，请重试。'
}

const STATUS_LABELS = {
  pending: '待审核',
  approved: '已通过',
  rejected: '已拒绝',
  withdrawn: '已撤回',
}
const TARGET_KIND_LABELS = {
  shop: '具体店铺',
  brand: '品牌级提醒',
  area: '范围级提醒',
}

function field(labelText, control, hint = '', wide = false) {
  return h('label', { class: `ws-field${wide ? ' ws-field--wide' : ''}` },
    h('span', { class: 'ws-field-label' }, labelText),
    control,
    hint ? h('span', { class: 'ws-hint' }, hint) : null,
  )
}

function textInput(name, options = {}) {
  return h('input', {
    class: 'ws-input',
    name,
    type: 'text',
    autocomplete: 'off',
    ...options,
  })
}

function textArea(name, options = {}) {
  return h('textarea', {
    class: 'ws-textarea',
    name,
    rows: 3,
    ...options,
  })
}

function selectInput(name, options, optionsList) {
  return h('select', { class: 'ws-input', name, ...options },
    ...optionsList.map(([value, label]) => h('option', { value }, label)),
  )
}

function lines(value) {
  return String(value ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
}

function noteLine(value) {
  return value && value.length ? value.join('；') : '—'
}

function shopOptionLabel(shop) {
  return `${shop.name} · ${categoryMeta(shop.category).label}${shop.district ? ` · ${shop.district}` : ' · 品牌级'}`
}

function actionCard(title, description, children) {
  return h('section', { class: 'detail-card workspace-card' },
    h('div', { class: 'ws-card-head' },
      h('h2', { class: 'detail-card-title' }, title),
      description ? h('p', { class: 'ws-hint' }, description) : null,
    ),
    ...children,
  )
}

function metaRow(label, value) {
  if (value === null || value === undefined || value === '') return null
  return h('li', { class: 'ws-meta-row' },
    h('span', { class: 'ws-meta-label' }, label),
    h('span', { class: 'ws-meta-value' }, value),
  )
}

function describePayload(submission) {
  const payload = submission.payload ?? {}
  const rows = []
  if (submission.kind === 'new_shop') {
    const shop = payload.shop ?? {}
    const rec = payload.recommendation ?? {}
    rows.push(
      metaRow('店铺', shop.name),
      metaRow('分类', categoryMeta(shop.category).label),
      metaRow('区域', shop.district || '未填'),
      metaRow('地址', shop.address || '—'),
      metaRow('范围', shop.scope === 'brand' ? '品牌级（无具体地址）' : '门店/分店'),
      metaRow('推荐', rec.extra),
      metaRow('价格', rec.price),
      metaRow('备注', noteLine([...(rec.notes ?? []), ...(rec.goodNotes ?? []), ...(rec.badNotes ?? []), ...(rec.extraNotes ?? [])])),
    )
  } else if (submission.kind === 'recommendation') {
    rows.push(
      metaRow('店铺', payload.shopName || payload.shopId || '—'),
      metaRow('推荐', payload.extra),
      metaRow('价格', payload.price),
      metaRow('备注', noteLine([...(payload.notes ?? []), ...(payload.goodNotes ?? []), ...(payload.badNotes ?? []), ...(payload.extraNotes ?? [])])),
    )
  } else if (submission.kind === 'report') {
    rows.push(
      metaRow('类型', TARGET_KIND_LABELS[payload.targetKind] || payload.targetKind || '—'),
      metaRow('目标', payload.targetLabel || payload.shopId || '—'),
      metaRow('地址', payload.address),
      metaRow('避雷菜', payload.avoidDishes),
      metaRow('反馈', payload.feedback),
      metaRow('补充', payload.extra),
    )
  }
  return h('ul', { class: 'ws-meta-list' }, ...rows.filter(Boolean))
}

function statusLabel(status) {
  return STATUS_LABELS[status] || status || '未知'
}

function submissionCard(submission, { allowReview = false, onReviewed = null } = {}) {
  const isPending = submission.status === 'pending'
  const reviewForm = allowReview && isPending
    ? (() => {
        const note = textInput('reviewNote', { placeholder: '审核备注（可选）', maxlength: 500 })
        const errorBox = h('p', { class: 'ws-error', role: 'alert' })
        const approve = h('button', { class: 'btn btn-primary', type: 'button' }, icon('check', 16), '通过')
        const reject = h('button', { class: 'btn btn-soft', type: 'button' }, icon('x', 16), '拒绝')
        let busy = false
        async function decide(decision) {
          if (busy) return
          busy = true
          errorBox.textContent = ''
          approve.disabled = true
          reject.disabled = true
          try {
            await api.reviewSubmission(submission.id, decision, note.value)
            toast(decision === 'approve' ? '已通过审核' : '已拒绝该投稿')
            await onReviewed?.()
          } catch (error) {
            errorBox.textContent = error?.message || '审核失败，请稍后再试。'
            approve.disabled = false
            reject.disabled = false
            busy = false
          }
        }
        approve.addEventListener('click', () => decide('approve'))
        reject.addEventListener('click', () => decide('reject'))
        return h('div', { class: 'ws-review-box' },
          field('审核备注', note, '', true),
          h('div', { class: 'ws-actions' }, approve, reject),
          errorBox,
        )
      })()
    : null

  const decision = submission.reviewerName
    ? h('p', { class: 'ws-hint' }, `审核：${submission.reviewerName} · ${formatDateTime(submission.reviewedAt)}${submission.decisionNote ? ` · ${submission.decisionNote}` : ''}`)
    : null

  return h('article', { class: 'ws-item' },
    h('div', { class: 'ws-item-head' },
      h('div', { class: 'ws-item-title' },
        h('span', { class: 'ws-kind' }, KIND_LABELS[submission.kind] || submission.kind),
        h('span', { class: `ws-status ws-status--${submission.status}` }, statusLabel(submission.status)),
      ),
      h('span', { class: 'ws-hint' }, `${submission.submitterName || '未知用户'} · ${formatDateTime(submission.createdAt)}`),
    ),
    describePayload(submission),
    decision,
    reviewForm,
  )
}

function loginCard(providers = { wechat: {} }, authError = '', { onLoggedIn } = {}) {
  const errorBox = h('p', { class: 'ws-error', role: 'alert' })
  if (authError) errorBox.textContent = wechatErrorMessage(authError)
  const codeInput = textInput('code', {
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder: '邀请码',
  })
  const wechatConfig = providers?.wechat ?? {}
  const channel = pickWechatChannel(providers, navigator.userAgent)
  const inWechat = isWechatBrowser(navigator.userAgent)
  const serviceOnlyHint = !channel && wechatConfig.service_account && !wechatConfig.website_app && !inWechat
    ? '微信登录需要在微信客户端内打开本页；也可以先用邀请码登录。'
    : ''
  const inviteButton = h('button', {
    class: channel ? 'btn btn-soft' : 'btn btn-primary',
    type: 'submit',
  }, icon('users', 16), '用邀请码登录')
  const wechatButton = channel
    ? h('button', { class: 'btn btn-primary', type: 'button' }, icon('link', 16), '微信登录')
    : null
  const form = h('form', { class: 'ws-form ws-form--single' },
    field('邀请码', codeInput, '直接登录时填写；用微信登录时也填这里，可绑定对应角色。', true),
    channel ? h('p', { class: 'ws-hint' }, `微信登录：${wechatChannelHint(channel)}。`) : null,
    serviceOnlyHint ? h('p', { class: 'ws-hint' }, serviceOnlyHint) : null,
    h('div', { class: 'ws-actions' }, wechatButton, inviteButton),
    errorBox,
  )
  let busy = false
  const buttons = () => [wechatButton, inviteButton].filter(Boolean)

  function setBusy(next) {
    busy = next
    for (const item of buttons()) item.disabled = next
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (busy) return
    const code = codeInput.value.trim()
    if (!code) {
      errorBox.textContent = '请输入邀请码。'
      codeInput.focus()
      return
    }
    errorBox.textContent = ''
    setBusy(true)
    try {
      await loginWithInvite(code)
      toast('登录成功')
      await onLoggedIn?.()
    } catch (error) {
      errorBox.textContent = error?.message || '登录失败，请检查邀请码。'
      setBusy(false)
    }
  })

  wechatButton?.addEventListener('click', async () => {
    if (busy) return
    errorBox.textContent = ''
    setBusy(true)
    try {
      const result = await api.startWechat({
        channel,
        inviteCode: codeInput.value.trim(),
      })
      window.location.assign(result.url)
    } catch (error) {
      errorBox.textContent = error?.message || '微信登录发起失败，请稍后再试。'
      setBusy(false)
    }
  })

  return actionCard('登录', '浏览、打卡和给推荐点夯/拉不需要登录；写文字评价、投稿、审核和管理账号需要登录。', [form])
}

function bindForm({ form, button, errorBox, payload, request, onSubmitted }) {
  let busy = false
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (busy) return
    busy = true
    errorBox.textContent = ''
    button.disabled = true
    try {
      await request(payload())
      form.reset()
      toast('已提交，等待审核')
      await onSubmitted?.()
    } catch (error) {
      errorBox.textContent = error?.message || '提交失败，请稍后再试。'
      button.disabled = false
      busy = false
    }
  })
}

function newShopForm(meta, { onSubmitted } = {}) {
  const category = selectInput('category', {}, CATEGORY_KEYS.map((key) => [key, CATEGORY_META[key].label]))
  const district = selectInput('district', {}, [['', '未指定'], ...(meta.districts ?? []).map((entry) => [entry.name, entry.name])])
  const districtField = field('区域', district)
  const scope = selectInput('scope', {}, [['branch', '门店 / 分店'], ['brand', '品牌级（饮品/零食，无具体地址）']])
  const brandOption = scope.querySelector('option[value="brand"]')
  const address = textInput('address', { placeholder: '例如：福保地铁站附近' })
  const addressField = field('地址', address, '品牌级可以留空。', true)

  function syncShopScope() {
    const allowBrand = BRAND_CATEGORIES.has(category.value)
    if (brandOption) brandOption.disabled = !allowBrand
    if (!allowBrand && scope.value === 'brand') scope.value = 'branch'
    const isBrand = scope.value === 'brand'
    addressField.hidden = isBrand
    address.disabled = isBrand
    districtField.hidden = isBrand
    district.disabled = isBrand
    if (isBrand) district.value = ''
  }

  category.addEventListener('change', syncShopScope)
  scope.addEventListener('change', syncShopScope)

  const extra = textInput('extra', { required: true, placeholder: '例如：招牌牛肉饭 / 金桔柠檬' })
  const form = h('form', { class: 'ws-form' },
    field('店铺名称', textInput('name', { required: true, maxlength: 120, placeholder: '例如：XX 肠粉' }), '', true),
    field('分类', category),
    districtField,
    field('范围', scope),
    addressField,
    field('推荐菜 / 品名 / 主要业务', extra, '审核通过后会成为店铺的第一条推荐。', true),
    field('价格', textInput('price', { placeholder: '例如：12 元 / 人均 30' })),
    field('备注与推荐理由（每行一条）', textArea('notes', { placeholder: '写一句真实的推荐理由' }), '', true),
  )
  form.addEventListener('reset', () => queueMicrotask(syncShopScope))
  syncShopScope()

  const errorBox = h('p', { class: 'ws-error', role: 'alert' })
  const button = h('button', { class: 'btn btn-primary', type: 'submit' }, icon('sparkle', 16), '提交新店')
  form.append(h('div', { class: 'ws-actions' }, button), errorBox)
  bindForm({
    form, button, errorBox,
    payload: () => {
      const data = new FormData(form)
      const nextScope = data.get('scope')
      return {
        shop: {
          name: data.get('name'),
          category: data.get('category'),
          district: nextScope === 'brand' ? null : (data.get('district') || null),
          address: nextScope === 'brand' ? null : (data.get('address') || null),
          scope: nextScope,
        },
        recommendation: {
          extra: data.get('extra'),
          price: data.get('price'),
          notes: lines(data.get('notes')),
        },
      }
    },
    request: (payload) => api.createSubmission('new_shop', payload),
    onSubmitted,
  })
  return form
}

function shopSelect(options, name = 'shopId') {
  return selectInput(name, { required: true },
    [['', '请选择店铺'], ...(options.shops ?? [])
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
      .map((shop) => [shop.id, shopOptionLabel(shop)])],
  )
}

function recommendationForm(options, { onSubmitted } = {}) {
  const form = h('form', { class: 'ws-form' },
    field('店铺', shopSelect(options), '只列出普通可检索店铺；黑榜-only 店铺不在普通推荐入口。', true),
    field('推荐菜 / 品名 / 主要业务', textInput('extra', { required: true, placeholder: '例如：新出的芒果冰' }), '', true),
    field('价格', textInput('price', { placeholder: '例如：18 元' })),
    field('备注与推荐理由（每行一条）', textArea('notes', { placeholder: '写一句真实的推荐理由' }), '', true),
  )
  const errorBox = h('p', { class: 'ws-error', role: 'alert' })
  const button = h('button', { class: 'btn btn-primary', type: 'submit' }, icon('thumbsUp', 16), '提交推荐')
  form.append(h('div', { class: 'ws-actions' }, button), errorBox)
  bindForm({
    form, button, errorBox,
    payload: () => {
      const data = new FormData(form)
      return {
        shopId: data.get('shopId'),
        extra: data.get('extra'),
        price: data.get('price'),
        notes: lines(data.get('notes')),
      }
    },
    request: (payload) => api.createSubmission('recommendation', payload),
    onSubmitted,
  })
  return form
}

function reportForm(options, { onSubmitted } = {}) {
  const targetKind = selectInput('targetKind', {}, Object.entries(TARGET_KIND_LABELS))
  const shopField = field('店铺', shopSelect(options), '', true)
  const targetLabelInput = textInput('targetLabel', { placeholder: '例如：深圳所有某连锁 / 某地铁站附近' })
  const targetLabelField = field('品牌 / 范围名称', targetLabelInput, '', true)
  const targetAddressInput = textInput('address', { placeholder: '例如：地铁站所有的新疆烧烤' })
  const targetAddressField = field('范围说明（可选）', targetAddressInput, '', true)
  const shopControl = shopField.querySelector('select')

  const syncTarget = () => {
    const shop = targetKind.value === 'shop'
    shopField.hidden = !shop
    targetLabelField.hidden = shop
    targetAddressField.hidden = shop
    shopControl.disabled = !shop
    shopControl.required = shop
    targetLabelInput.disabled = shop
    targetLabelInput.required = !shop
    targetAddressInput.disabled = shop
  }
  targetKind.addEventListener('change', syncTarget)

  const form = h('form', { class: 'ws-form' },
    field('提醒类型', targetKind),
    shopField,
    targetLabelField,
    targetAddressField,
    field('避雷菜（可选）', textInput('avoidDishes', { placeholder: '例如：某道菜' }), '', true),
    field('具体反馈', textArea('feedback', { placeholder: '写清楚发生了什么；证据越具体越好' }), '', true),
    field('补充（可选）', textArea('extra', { placeholder: '价格、时间、同行人数等' }), '', true),
  )
  form.addEventListener('reset', () => queueMicrotask(syncTarget))
  syncTarget()

  const errorBox = h('p', { class: 'ws-error', role: 'alert' })
  const button = h('button', { class: 'btn btn-primary', type: 'submit' }, icon('alert', 16), '提交避雷')
  form.append(h('div', { class: 'ws-actions' }, button), errorBox)
  bindForm({
    form, button, errorBox,
    payload: () => {
      const data = new FormData(form)
      const kind = data.get('targetKind')
      return {
        targetKind: kind,
        shopId: kind === 'shop' ? data.get('shopId') : undefined,
        targetLabel: kind === 'shop' ? undefined : data.get('targetLabel'),
        address: kind === 'shop' ? undefined : data.get('address'),
        avoidDishes: data.get('avoidDishes'),
        feedback: data.get('feedback'),
        extra: data.get('extra'),
      }
    },
    request: (payload) => api.createSubmission('report', payload),
    onSubmitted,
  })
  return form
}

function detailsBlock(title, summaryText, form, open = false) {
  return h('details', { class: 'ws-details', open },
    h('summary', {},
      h('span', { class: 'ws-details-title' }, title),
      h('span', { class: 'ws-details-summary' }, summaryText),
    ),
    h('div', { class: 'ws-details-body' }, form),
  )
}

function contributeSection(meta, options, { onSubmitted } = {}) {
  return actionCard('投稿 / 补充', '新店、推荐和避雷都会先进入审核；审核通过后才会进入公开页面。', [
    detailsBlock('新增店铺', '带上第一条推荐', newShopForm(meta, { onSubmitted }), true),
    detailsBlock('补充推荐', '给已有店铺再加一条群友记录', recommendationForm(options, { onSubmitted })),
    detailsBlock('避雷报告', '给具体店铺或品牌/范围提醒', reportForm(options, { onSubmitted })),
  ])
}

function reviewSection(submissions, { onReviewed } = {}) {
  const pending = submissions.filter((submission) => submission.status === 'pending')
  const items = pending.length
    ? pending.map((submission) => submissionCard(submission, { allowReview: true, onReviewed }))
    : [h('p', { class: 'ws-hint' }, '目前没有待审核的投稿。')]
  return actionCard(`待审核（${pending.length}）`, '审核通过后会进入公开页面；审核动作会写入审计日志。', [
    h('div', { class: 'ws-list' }, ...items),
  ])
}

function mySubmissionsSection(user, submissions) {
  const mine = submissions.filter((submission) => submission.submitterId === user.id)
  const items = mine.length
    ? mine.map((submission) => submissionCard(submission))
    : [h('p', { class: 'ws-hint' }, '你还没有投稿。')]
  return actionCard(`我的投稿（${mine.length}）`, '', [h('div', { class: 'ws-list' }, ...items)])
}

function inviteStatusText(invite) {
  if (!invite) return '没有备用登录码'
  let stateText = '有效'
  if (!invite.active) {
    stateText = '已失效'
  } else if (invite.expiresAt) {
    const expiresMs = Date.parse(invite.expiresAt)
    if (!Number.isFinite(expiresMs)) stateText = '已失效'
    else if (expiresMs <= Date.now()) stateText = '已过期'
  }
  return `${invite.label || '登录码'} · ${stateText}${invite.lastUsedAt ? ` · 最近使用 ${formatDateTime(invite.lastUsedAt)}` : ''}`
}

function isInviteUsable(invite) {
  if (!invite?.active) return false
  if (!invite.expiresAt) return true
  const expiresMs = Date.parse(invite.expiresAt)
  return Number.isFinite(expiresMs) && expiresMs > Date.now()
}

function createCopyButton(code, idleText = '复制登录码', toastText = '登录码已复制') {
  const label = h('span', {}, idleText)
  return h('button', {
    class: 'btn btn-soft',
    type: 'button',
    onclick: async () => {
      const ok = await copyText(code, toastText)
      label.textContent = ok ? '已复制' : '请手动选中复制'
    },
  }, icon('copy', 16), label)
}

function userList(users, { onRoleChange = null, onResetCode = null, onError = null } = {}) {
  if (!users.length) return h('p', { class: 'ws-hint' }, '还没有用户。')
  return h('ul', { class: 'ws-user-list' },
    ...users.map((user) => {
      const controlNodes = []
      if (onRoleChange) {
        const roleSelect = selectInput('role', { 'aria-label': `设置 ${user.displayName} 的角色` }, ROLE_OPTIONS)
        roleSelect.value = user.role
        const saveRole = h('button', { class: 'btn btn-soft', type: 'button' }, '保存角色')
        let rowBusy = false
        saveRole.addEventListener('click', async () => {
          if (rowBusy) return
          rowBusy = true
          saveRole.disabled = true
          try {
            await onRoleChange(user.id, roleSelect.value)
          } catch (error) {
            onError?.(error)
            saveRole.disabled = false
            rowBusy = false
          }
        })
        controlNodes.push(roleSelect, saveRole)
      }
      if (onResetCode) {
        const hasActiveCode = isInviteUsable(user.invite)
        const actionLabel = hasActiveCode ? '重置登录码' : '生成登录码'
        const resetButton = h('button', {
          class: 'btn btn-soft',
          type: 'button',
          'aria-label': `${actionLabel}：${user.displayName}`,
        }, icon('clock', 15), actionLabel)
        let resetBusy = false
        resetButton.addEventListener('click', async () => {
          if (resetBusy) return
          if (hasActiveCode && !window.confirm('重置后原来的登录码会立即失效，确定继续吗？')) return
          resetBusy = true
          resetButton.disabled = true
          try {
            await onResetCode(user)
          } catch (error) {
            onError?.(error)
            if (resetButton.isConnected) {
              resetButton.disabled = false
              resetBusy = false
            }
          }
        })
        controlNodes.push(resetButton)
      }
      const controls = controlNodes.length
        ? h('div', { class: 'ws-user-controls' }, ...controlNodes)
        : null
      return h('li', { class: 'ws-user' },
        h('div', { class: 'ws-user-main' },
          h('strong', {}, user.displayName),
          h('span', { class: `ws-role ws-role--${user.role}` }, roleLabel(user.role)),
        ),
        h('span', { class: 'ws-hint' }, inviteStatusText(user.invite)),
        controls,
      )
    }),
  )
}

function adminUsersSection(users, viewerId = null, { signal, onOwnRoleChanged } = {}) {
  const result = h('div', { class: 'ws-code-result', 'aria-live': 'polite' })
  const listError = h('p', { class: 'ws-error', role: 'alert' })
  const userListBox = h('div', { class: 'ws-user-list-box' })
  const errorBox = h('p', { class: 'ws-error', role: 'alert' })
  let currentUsers = users
  let currentPage = 1
  const button = h('button', { class: 'btn btn-primary', type: 'submit' }, icon('users', 16), '生成用户与邀请码')
  const form = h('form', { class: 'ws-form' },
    field('显示名称', textInput('displayName', { required: true, maxlength: 80, placeholder: '例如：群友小王' })),
    field('角色', selectInput('role', {}, ROLE_OPTIONS)),
    field('邀请码备注（可选）', textInput('label', { maxlength: 200, placeholder: '例如：2026 秋季审核员' })),
    h('div', { class: 'ws-actions' }, button),
    errorBox,
  )

  function showCodePanel(title, code, hint) {
    result.replaceChildren(
      h('div', { class: 'ws-code-panel' },
        h('p', { class: 'ws-code-title' }, title),
        h('code', { class: 'ws-code', tabindex: '0' }, code),
        h('div', { class: 'ws-actions' }, createCopyButton(code)),
        h('p', { class: 'ws-hint' }, hint),
      ),
    )
  }

  async function changeRole(userId, role) {
    listError.textContent = ''
    await api.adminUpdateUserRole(userId, role)
    toast('角色已更新')
    if (userId === viewerId) {
      await onOwnRoleChanged?.()
      return
    }
    const next = await api.adminUsers({ signal })
    if (!signal?.aborted) renderUserList(next.users ?? [])
  }

  async function resetUserLoginCode(targetUser) {
    listError.textContent = ''
    const generated = await api.adminResetLoginCode(targetUser.id)
    showCodePanel(
      `${targetUser.displayName} · 登录码`,
      generated.inviteCode,
      '旧登录码已失效；新码只显示这一次，请现在保存并交给对方。',
    )
    try {
      const next = await api.adminUsers({ signal })
      if (!signal?.aborted) renderUserList(next.users ?? [])
    } catch {
      listError.textContent = '登录码已重置，但用户列表刷新失败；请刷新页面查看最新状态。'
    }
  }

  function renderUserList(nextUsers, { scrollToList = false } = {}) {
    currentUsers = nextUsers
    const totalPages = Math.max(1, Math.ceil(currentUsers.length / USER_PAGE_SIZE))
    currentPage = Math.min(Math.max(1, currentPage), totalPages)
    const start = (currentPage - 1) * USER_PAGE_SIZE
    const pageUsers = currentUsers.slice(start, start + USER_PAGE_SIZE)
    const pager = createPager({
      page: currentPage,
      totalPages,
      onChange: (page) => {
        currentPage = page
        renderUserList(currentUsers, { scrollToList: true })
      },
    })
    const summary = currentUsers.length
      ? h('p', { class: 'ws-hint ws-user-summary' }, `共 ${currentUsers.length} 位成员 · 第 ${currentPage} / ${totalPages} 页`)
      : null
    setChildren(
      userListBox,
      summary,
      userList(pageUsers, {
        onRoleChange: changeRole,
        onResetCode: resetUserLoginCode,
        onError: (error) => { listError.textContent = error?.message || '操作失败，请稍后再试。' },
      }),
      pager ? h('div', { class: 'ws-user-pager' }, pager) : null,
    )
    if (scrollToList) {
      userListBox.scrollIntoView({
        block: 'start',
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      })
      userListBox.querySelector('.pager .pg[aria-current="page"]')?.focus({ preventScroll: true })
    }
  }

  renderUserList(users)

  let busy = false
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (busy) return
    busy = true
    errorBox.textContent = ''
    button.disabled = true
    try {
      const data = new FormData(form)
      const created = await api.adminCreateUser({
        displayName: data.get('displayName'),
        role: data.get('role'),
        label: data.get('label') || '',
      })
      showCodePanel(
        `${created.user.displayName} · ${roleLabel(created.user.role)}`,
        created.inviteCode,
        '登录码明文只显示这一次；刷新页面后不能再次查看。请现在保存并交给对方。',
      )
      form.reset()
      try {
        const next = await api.adminUsers({ signal })
        if (!signal?.aborted) renderUserList(next.users ?? [])
      } catch {
        // The code has already been issued; the list can refresh on the next page load.
      }
      button.disabled = false
      busy = false
    } catch (error) {
      errorBox.textContent = error?.message || '创建失败，请稍后再试。'
      button.disabled = false
      busy = false
    }
  })

  return actionCard('用户与登录码', '管理员可以创建角色账号、修改已有用户的角色，也可以为用户生成或重置登录码；至少保留一名管理员。', [
    form,
    result,
    h('h3', { class: 'ws-subheading' }, '已有用户'),
    userListBox,
    listError,
  ])
}

function accountCard(user, providers = { wechat: {} }, authError = '', { onLoggedOut } = {}) {
  const errorBox = h('p', { class: 'ws-error', role: 'alert' })
  if (authError) errorBox.textContent = wechatErrorMessage(authError)
  const button = h('button', { class: 'btn btn-soft', type: 'button' }, icon('arrowLeft', 16), '退出登录')
  let busy = false
  button.addEventListener('click', async () => {
    if (busy) return
    busy = true
    button.disabled = true
    errorBox.textContent = ''
    try {
      await logout()
      toast('已退出登录')
      await onLoggedOut?.()
    } catch (error) {
      errorBox.textContent = error?.message || '退出失败，请稍后再试。'
      button.disabled = false
      busy = false
    }
  })

  const wechatConfig = providers?.wechat ?? {}
  const configured = Boolean(wechatConfig.service_account || wechatConfig.website_app)
  const boundChannels = user.wechatChannels ?? []
  const channel = pickWechatChannel(providers, navigator.userAgent)
  const boundText = boundChannels.length
    ? boundChannels.map((item) => WECHAT_BOUND_LABELS[item] || item).join('、')
    : ''

  let wechatSection = null
  if (configured) {
    const parts = [h('h3', { class: 'ws-subheading' }, '微信登录')]
    if (boundText) parts.push(h('p', { class: 'ws-hint' }, `已绑定：${boundText}`))
    if (channel) {
      if (boundChannels.includes(channel)) {
        parts.push(h('p', { class: 'ws-hint' }, `当前环境可用的微信登录已绑定（${wechatChannelHint(channel)}）。`))
      } else {
        const bindButton = h('button', { class: 'btn btn-soft', type: 'button' }, icon('link', 16), '绑定微信')
        let bindBusy = false
        bindButton.addEventListener('click', async () => {
          if (bindBusy) return
          bindBusy = true
          bindButton.disabled = true
          errorBox.textContent = ''
          try {
            const result = await api.startWechat({ channel, mode: 'bind' })
            window.location.assign(result.url)
          } catch (error) {
            errorBox.textContent = error?.message || '发起绑定失败，请稍后再试。'
            bindButton.disabled = false
            bindBusy = false
          }
        })
        parts.push(
          h('p', { class: 'ws-hint' }, `当前环境可使用：${wechatChannelHint(channel)}。`),
          h('div', { class: 'ws-actions' }, bindButton),
        )
      }
    } else if (wechatConfig.service_account) {
      parts.push(h('p', { class: 'ws-hint' }, '微信登录需要在微信客户端内打开本页。'))
    }
    wechatSection = h('div', { class: 'ws-account-section' }, ...parts)
  }

  let hasLoginCode = Boolean(user.hasLoginCode)
  const codeStatus = h('p', { class: 'ws-hint' },
    hasLoginCode
      ? '已启用备用登录码；如果忘记，可以在这里重置，旧码会立即失效。'
      : '未生成备用登录码。需要时再生成，生成后只显示一次。')
  const codeButton = h('button', { class: 'btn btn-soft', type: 'button' }, icon('clock', 16), hasLoginCode ? '重置备用登录码' : '生成备用登录码')
  const codeResult = h('div', { class: 'ws-code-result', 'aria-live': 'polite' })
  let codeBusy = false
  codeButton.addEventListener('click', async () => {
    if (codeBusy) return
    if (hasLoginCode && !window.confirm('重置后原来的备用登录码会立即失效，确定继续吗？')) return
    codeBusy = true
    codeButton.disabled = true
    errorBox.textContent = ''
    try {
      const generated = await api.generateLoginCode()
      hasLoginCode = true
      codeStatus.textContent = '已启用备用登录码；如果忘记，可以在这里重置，旧码会立即失效。'
      codeButton.replaceChildren(icon('clock', 16), '重置备用登录码')
      codeResult.replaceChildren(
        h('div', { class: 'ws-code-panel' },
          h('p', { class: 'ws-code-title' }, '备用登录码'),
          h('code', { class: 'ws-code', tabindex: '0' }, generated.inviteCode),
          h('div', { class: 'ws-actions' }, createCopyButton(generated.inviteCode)),
          h('p', { class: 'ws-hint' }, '这个登录码只显示这一次；刷新后不能再次查看。请保存好，或在忘记时重新生成。'),
        ),
      )
    } catch (error) {
      errorBox.textContent = error?.message || '生成备用登录码失败，请稍后再试。'
    } finally {
      codeBusy = false
      if (codeButton.isConnected) codeButton.disabled = false
    }
  })
  const fallbackSection = h('div', { class: 'ws-account-section' },
    h('h3', { class: 'ws-subheading' }, '备用登录码'),
    codeStatus,
    h('div', { class: 'ws-actions' }, codeButton),
    codeResult,
  )

  return h('section', { class: 'detail-card workspace-card ws-account-card' },
    h('div', { class: 'ws-account-top' },
      h('span', { class: 'ws-avatar', 'aria-hidden': 'true' }, icon('users', 22)),
      h('div', { class: 'ws-account-main' },
        h('h2', { class: 'detail-card-title' }, user.displayName),
        h('p', { class: 'ws-hint' }, `${roleLabel(user.role)} · 账号正常`),
      ),
      h('div', { class: 'ws-account-actions' }, button),
    ),
    errorBox,
    wechatSection,
    fallbackSection,
  )
}

function adminReviewsSection(reviews, { signal } = {}) {
  const errorBox = h('p', { class: 'ws-error', role: 'alert' })
  const listBox = h('div', { class: 'ws-list' })

  function reviewStatusLabel(status) {
    return status === 'hidden' ? '已隐藏' : '公开'
  }

  function reviewCard(review) {
    const button = h('button', {
      class: 'btn btn-soft',
      type: 'button',
    }, icon(review.status === 'hidden' ? 'check' : 'x', 16), review.status === 'hidden' ? '恢复公开' : '隐藏')
    let busy = false
    button.addEventListener('click', async () => {
      if (busy) return
      busy = true
      button.disabled = true
      errorBox.textContent = ''
      try {
        await api.setReviewVisibility(review.id, review.status === 'visible')
        const next = await api.adminReviews({ signal })
        if (!signal?.aborted) renderList(next.reviews ?? [])
      } catch (error) {
        errorBox.textContent = error?.message || '修改评价状态失败，请稍后再试。'
        button.disabled = false
        busy = false
      }
    })
    return h('article', { class: 'ws-item' },
      h('div', { class: 'ws-item-head' },
        h('div', { class: 'ws-item-title' },
          h('span', { class: 'ws-kind' }, '用户评价'),
          h('span', { class: `ws-status ws-status--${review.status}` }, reviewStatusLabel(review.status)),
        ),
        h('span', { class: 'ws-hint' }, `${review.userName || '未知用户'} · ${formatDateTime(review.updatedAt)}`),
      ),
      h('p', { class: 'ws-hint' }, h('a', { href: `/place/${encodeURIComponent(review.shopId)}` }, review.shopName)),
      h('p', { class: 'ws-review-content' }, review.content),
      h('div', { class: 'ws-actions' }, button),
    )
  }

  function renderList(items) {
    setChildren(listBox, ...(items.length
      ? items.map(reviewCard)
      : [h('p', { class: 'ws-hint' }, '还没有用户评价。')]))
  }

  renderList(reviews)
  return actionCard(`用户评价（${reviews.length}）`, '立即公开；隐藏只影响公开页面，作者仍能看到并修改。', [listBox, errorBox])
}

function workspaceBody(user, meta, options, submissions, users, reviews, providers, syncCard, authError, callbacks) {
  const sections = [accountCard(user, providers, authError, { onLoggedOut: callbacks.onLoggedOut })]
  if (user.role === 'admin') {
    if (syncCard) sections.push(syncCard)
    sections.push(adminUsersSection(users, user.id, {
      signal: callbacks.signal,
      onOwnRoleChanged: callbacks.onFullReload,
    }))
    sections.push(adminReviewsSection(reviews, { signal: callbacks.signal }))
  }
  if (user.role === 'admin' || user.role === 'reviewer') {
    sections.push(reviewSection(submissions, { onReviewed: callbacks.onChanged }))
  }
  sections.push(contributeSection(meta, options, { onSubmitted: callbacks.onChanged }))
  sections.push(mySubmissionsSection(user, submissions))
  return sections
}

function loadingBlock() {
  return h('div', { class: 'ws-loading' }, skeletonBlock({ lines: 4 }), skeletonBlock({ lines: 4 }))
}

export function render(container, ctx) {
  const pageRoot = h('div', { class: 'page container page--workspace' })
  const body = h('div', { class: 'ws-body' }, loadingBlock())
  container.append(pageRoot)
  pageRoot.append(
    h('header', { class: 'subpage-head' },
      h('p', { class: 'eyebrow' }, '群友工作台'),
      h('h1', {}, '登录 / 工作台'),
      h('p', { class: 'page-lead' }, '浏览、打卡和给推荐点夯/拉随便逛，不用登录。写文字评价、投稿、审核和管理账号在这里。'),
    ),
    body,
  )

  let loadSeq = 0
  let loadController = null
  let cleanupLoadAbort = null

  ctx.signal.addEventListener('abort', () => {
    cleanupLoadAbort?.()
    cleanupLoadAbort = null
    loadController?.abort()
  }, { once: true })

  function nextLoadController() {
    cleanupLoadAbort?.()
    cleanupLoadAbort = null
    loadController?.abort()
    const local = new AbortController()
    loadController = local
    const onParentAbort = () => local.abort()
    if (ctx.signal.aborted) {
      local.abort()
    } else {
      ctx.signal.addEventListener('abort', onParentAbort, { once: true })
      cleanupLoadAbort = () => ctx.signal.removeEventListener('abort', onParentAbort)
    }
    return {
      signal: local.signal,
      cleanup: () => {
        ctx.signal.removeEventListener('abort', onParentAbort)
        if (loadController === local) {
          loadController = null
          cleanupLoadAbort = null
        }
      },
    }
  }

  async function load({ silent = false } = {}) {
    if (ctx.signal.aborted) return
    const seq = ++loadSeq
    const { signal, cleanup } = nextLoadController()
    if (!silent) setChildren(body, loadingBlock())
    try {
      await refreshSession({ throwOnError: true })
      if (signal.aborted || seq !== loadSeq) return
      const user = getUser()
      const authError = new URL(window.location.href).searchParams.get('wechat_error') || ''
      if (!user) {
        let providers = { wechat: {} }
        try {
          providers = await api.authProviders({ signal })
        } catch (error) {
          if (isAbortError(error) || signal.aborted || seq !== loadSeq) return
        }
        if (signal.aborted || seq !== loadSeq) return
        setChildren(body, loginCard(providers, authError, {
          onLoggedIn: async () => {
            if (ctx.signal.aborted) return
            if (window.location.pathname !== '/workspace' || window.location.search) {
              ctx.syncUrl('/workspace', { replace: true })
            }
            await load()
          },
        }))
        ctx.markReady?.()
        return
      }
      const isAdmin = user.role === 'admin'
      const [meta, options, submissionsResult, userResult, reviewsResult, providerResult, syncBundle] = await Promise.all([
        api.meta({ signal }),
        api.shopOptions({ signal }),
        api.submissions({}, { signal }),
        isAdmin ? api.adminUsers({ signal }) : Promise.resolve({ users: [] }),
        isAdmin ? api.adminReviews({ signal }) : Promise.resolve({ reviews: [] }),
        api.authProviders({ signal }).catch((error) => {
          if (isAbortError(error) || signal.aborted) throw error
          return { wechat: {} }
        }),
        isAdmin
          ? Promise.all([
              import('../components/adminSyncCard.js'),
              api.adminSyncStatus({ signal }).then(
                (data) => ({ data, error: null }),
                (error) => {
                  if (isAbortError(error) || signal.aborted) throw error
                  return { data: null, error }
                },
              ),
            ])
          : Promise.resolve(null),
      ])
      if (signal.aborted || seq !== loadSeq) return
      const syncCard = syncBundle ? syncBundle[0].createAdminSyncCard(syncBundle[1], { signal: ctx.signal }) : null
      setChildren(body, ...workspaceBody(
        user,
        meta,
        options,
        submissionsResult.submissions ?? [],
        userResult.users ?? [],
        reviewsResult.reviews ?? [],
        providerResult,
        syncCard,
        authError,
        {
          signal: ctx.signal,
          onChanged: () => load({ silent: true }),
          onFullReload: () => load(),
          onLoggedOut: () => load(),
        },
      ))
      ctx.markReady?.()
    } catch (error) {
      if (isAbortError(error) || signal.aborted || seq !== loadSeq) return
      if (silent) {
        toast('操作已完成，但刷新工作台失败，请手动刷新页面。', { tone: 'info' })
        return
      }
      setChildren(body, errorState({
        title: '工作台加载失败',
        description: error?.message || '请稍后再试。',
        onRetry: () => { load() },
      }))
      ctx.markReady?.()
    } finally {
      cleanup()
    }
  }

  load()
}
