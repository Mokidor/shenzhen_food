import { api } from '../api.js'
import { h, isAbortError, prefersReducedMotion, setChildren } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { categoryMeta, formatNumber, headlineExtra, truncate } from '../lib/format.js'
import { feedbackTotals } from '../lib/feedback.js'

let activePicker = null
let bodyLockCount = 0
let previousBodyOverflow = ''

function lockBody() {
  if (bodyLockCount === 0) previousBodyOverflow = document.body.style.overflow
  bodyLockCount += 1
  document.body.style.overflow = 'hidden'
}

function unlockBody() {
  bodyLockCount = Math.max(0, bodyLockCount - 1)
  if (bodyLockCount === 0) document.body.style.overflow = previousBodyOverflow
}

function sleep(ms) {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

function focusableElements(root) {
  return [...root.querySelectorAll('a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])')]
    .filter((node) => !node.closest('[hidden]') && node.getClientRects().length > 0)
}

/**
 * Open the "今天吃什么" picker. The module is loaded on demand from the home
 * page so the modal code stays out of the first-screen JavaScript budget.
 * @param {{trigger?: HTMLElement|null, meta?: object|null, signal?: AbortSignal|null}} options
 */
export function openRandomPicker({ trigger = null, meta = null, signal = null } = {}) {
  if (activePicker) {
    activePicker.focus()
    return
  }
  if (signal?.aborted) return

  const opener = trigger instanceof HTMLElement ? trigger : (document.activeElement instanceof HTMLElement ? document.activeElement : null)
  lockBody()

  let closed = false
  let filtersReady = false
  let drawing = false
  let metaController = null
  let drawController = null
  let category = 'all'
  let district = ''
  let lastId = ''
  let filterButtons = []
  let categoryGroup = null
  let districtGroup = null
  let filterRegion = null
  let resultRegion = null
  let drawButton = null
  let drawLabel = null
  let dialog = null
  let overlay = null

  function message(iconName, text, className = 'rp-empty') {
    return h('p', { class: className }, icon(iconName, 18), h('span', {}, text))
  }

  function setResult(...nodes) {
    setChildren(resultRegion, ...nodes)
  }

  function setBusy(busy) {
    drawing = busy
    for (const button of filterButtons) button.disabled = busy
    if (drawButton) drawButton.disabled = busy || !filtersReady
    if (resultRegion) {
      if (busy) resultRegion.setAttribute('aria-busy', 'true')
      else resultRegion.removeAttribute('aria-busy')
    }
  }

  function syncChips() {
    for (const button of filterButtons) {
      const inCategoryGroup = Boolean(button.closest('[data-group="category"]'))
      const active = inCategoryGroup
        ? button.dataset.value === category
        : button.dataset.value === (district || 'all')
      button.classList.toggle('is-active', active)
      button.setAttribute('aria-pressed', active ? 'true' : 'false')
    }
  }

  function showPlaceholder() {
    lastId = ''
    setResult(message('sparkle', '点下面的按钮，看看今天该翻谁的牌。'))
    if (drawLabel && !drawing) drawLabel.textContent = '开始抽'
  }

  function showLoading() {
    setResult(h('p', { class: 'rp-loading' },
      h('span', { class: 'rp-spinner', 'aria-hidden': 'true' }),
      h('span', {}, '正在翻菜单…'),
    ))
  }

  function updateDistrictVisibility() {
    if (!districtGroup) return
    const visible = category === 'all' || category === 'food'
    districtGroup.hidden = !visible
    if (!visible) district = ''
  }

  function selectFilter(group, value) {
    if (drawing) return
    if (group === 'category') {
      category = value
      if (value !== 'all' && value !== 'food') district = ''
    } else if (group === 'district') {
      district = value === 'all' ? '' : value
    }
    syncChips()
    updateDistrictVisibility()
    showPlaceholder()
  }

  function buildFilters(source) {
    const categories = [
      { value: 'all', label: '全部类别' },
      ...(source.categories ?? []).map((entry) => ({
        value: entry.key,
        label: entry.label || categoryMeta(entry.key).label,
      })),
    ]
    const districts = [
      { value: 'all', label: '全部区域' },
      ...(source.districts ?? [])
        .filter((entry) => Number(entry.count) > 0)
        .map((entry) => ({ value: entry.name, label: entry.name })),
    ]

    filterButtons = []
    const makeChip = (option, group) => {
      const button = h('button', {
        class: 'chip rp-chip',
        type: 'button',
        dataset: { value: option.value },
        'aria-pressed': 'false',
        onclick: () => selectFilter(group, option.value),
      }, option.label)
      filterButtons.push(button)
      return button
    }
    categoryGroup = h('div', {
      class: 'rp-group',
      dataset: { group: 'category' },
      role: 'group',
      'aria-label': '类别',
    },
      h('span', { class: 'rp-label' }, '类别'),
      h('div', { class: 'rp-chips' }, ...categories.map((option) => makeChip(option, 'category'))),
    )
    districtGroup = h('div', {
      class: 'rp-group',
      dataset: { group: 'district' },
      role: 'group',
      'aria-label': '区域',
    },
      h('span', { class: 'rp-label' }, '区域'),
      h('div', { class: 'rp-chips' }, ...districts.map((option) => makeChip(option, 'district'))),
    )
    setChildren(filterRegion, categoryGroup, districtGroup)
    filtersReady = true
    syncChips()
    updateDistrictVisibility()
    drawButton.disabled = drawing
  }

  function renderCard(item) {
    const category = categoryMeta(item.category)
    const dish = headlineExtra({ category: item.category, item: item.item, dishes: item.dishes })
    const feedback = feedbackTotals(item)
    const location = item.district || (item.scope === 'brand' ? '品牌店' : '门店')
    const address = item.address ? truncate(item.address, 44) : ''
    const metaLine = [location, address].filter(Boolean).join(' · ')
    const href = `/place/${encodeURIComponent(item.id)}${item.primaryRecommendationId ? `?rec=${encodeURIComponent(item.primaryRecommendationId)}` : ''}`
    const tags = h('div', { class: 'rp-card-tags' },
      h('span', { class: 'rp-tag' }, category.label),
      item.warned
        ? h('span', { class: 'rp-tag rp-tag--warn' }, icon('alert', 12), '有避雷记录')
        : null,
      h('span', { class: 'rp-tag rp-tag--soft' }, `${formatNumber(item.recommendationCount)} 条推荐`),
    )
    return h('article', { class: 'rp-card', dataset: { shopId: item.id } },
      tags,
      h('h3', { class: 'rp-card-name' }, item.name),
      dish ? h('p', { class: 'rp-card-dish' }, dish) : null,
      metaLine ? h('p', { class: 'rp-card-meta' }, icon('mapPin', 13), metaLine) : null,
      item.snippet ? h('p', { class: 'rp-card-snippet' }, truncate(item.snippet, 120)) : null,
      h('p', { class: 'rp-card-stats' },
        h('span', {}, icon('thumbsUp', 13), `夯 ${formatNumber(feedback.positive)}`),
      ),
      h('div', { class: 'rp-card-actions' },
        h('a', {
          class: 'btn btn-primary rp-card-link',
          href,
          onclick: () => close(),
        }, '去这家看看', icon('arrowRight', 15)),
      ),
    )
  }

  async function draw() {
    if (!filtersReady || drawing || closed) return
    drawController?.abort()
    const controller = new AbortController()
    drawController = controller
    setBusy(true)
    drawLabel.textContent = '抽选中…'
    showLoading()
    const startedAt = performance.now()

    try {
      const result = await api.randomItem({ category, district, exclude: lastId }, { signal: controller.signal })
      if (closed || controller.signal.aborted) return

      const minimumWait = prefersReducedMotion() ? 0 : 620
      const remaining = Math.max(0, minimumWait - (performance.now() - startedAt))
      if (remaining > 0) await sleep(remaining)
      if (closed || controller.signal.aborted) return

      if (!result.item) {
        lastId = ''
        setResult(message('compass', '这个范围没有可抽的店，换个类别或区域试试。'))
        drawLabel.textContent = '再抽一次'
        return
      }

      lastId = result.item.id
      setResult(renderCard(result.item))
      drawLabel.textContent = '再抽一次'
    } catch (error) {
      if (closed || isAbortError(error) || controller.signal.aborted) return
      setResult(message('alert', error?.message || '抽选失败，请再试一次。'))
      drawLabel.textContent = '再试一次'
    } finally {
      if (drawController === controller) drawController = null
      if (!closed) setBusy(false)
    }
  }

  function failMeta() {
    filtersReady = false
    setChildren(filterRegion, message('alert', '分类没准备好，关掉再开一次试试。'))
    drawButton.disabled = true
  }

  async function loadMeta() {
    showPlaceholder()
    setChildren(filterRegion, h('p', { class: 'rp-loading' },
      h('span', { class: 'rp-spinner', 'aria-hidden': 'true' }),
      h('span', {}, '正在准备分类…'),
    ))
    drawButton.disabled = true
    metaController = new AbortController()
    try {
      const nextMeta = await api.meta({ signal: metaController.signal })
      if (closed || metaController.signal.aborted) return
      buildFilters(nextMeta)
    } catch (error) {
      if (closed || isAbortError(error) || metaController.signal.aborted) return
      failMeta()
    }
  }

  const onRouteAbort = () => close({ immediate: true })

  function close({ immediate = false } = {}) {
    if (closed) return
    closed = true
    metaController?.abort()
    drawController?.abort()
    signal?.removeEventListener('abort', onRouteAbort)
    document.removeEventListener('keydown', onKeydown)
    window.removeEventListener('popstate', onPopstate)
    overlay.classList.remove('is-open')
    if (opener?.isConnected) opener.setAttribute('aria-expanded', 'false')
    if (activePicker === instance) activePicker = null

    const finish = () => {
      overlay.remove()
      unlockBody()
      if (!activePicker && opener?.isConnected) {
        opener.focus({ preventScroll: true })
      }
    }
    if (immediate || prefersReducedMotion()) finish()
    else window.setTimeout(finish, 240)
  }

  function onKeydown(event) {
    if (event.key === 'Escape') {
      event.preventDefault()
      close()
      return
    }
    if (event.key !== 'Tab') return
    const items = focusableElements(dialog)
    if (items.length === 0) {
      event.preventDefault()
      return
    }
    const first = items[0]
    const last = items[items.length - 1]
    if (!dialog.contains(document.activeElement)) {
      event.preventDefault()
      first.focus()
    } else if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  function onPopstate() {
    close({ immediate: true })
  }

  const closeButton = h('button', {
    class: 'icon-button rp-close',
    type: 'button',
    'aria-label': '关闭今天吃什么',
    onclick: () => close(),
  }, icon('x', 18))

  filterRegion = h('div', { class: 'rp-filters' })
  resultRegion = h('div', { class: 'rp-result', 'aria-live': 'polite' })
  drawLabel = h('span', {}, '开始抽')
  drawButton = h('button', {
    class: 'btn btn-primary rp-draw',
    type: 'button',
    disabled: true,
    onclick: draw,
  }, icon('sparkle', 16), drawLabel)

  dialog = h('section', {
    class: 'random-dialog',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-labelledby': 'random-picker-title',
    'aria-describedby': 'random-picker-desc',
    tabindex: '-1',
  },
    h('button', {
      class: 'rp-handle',
      type: 'button',
      'aria-label': '收起今天吃什么',
      onclick: () => close(),
    }, h('span', { class: 'rp-handle-bar' })),
    h('header', { class: 'rp-head' },
      h('div', { class: 'rp-head-copy' },
        h('p', { class: 'rp-eyebrow' }, '选择困难症急救'),
        h('h2', { class: 'rp-title', id: 'random-picker-title' }, '今天吃什么？'),
        h('p', { class: 'rp-lead', id: 'random-picker-desc' }, '可以全选，也可以只挑一个类别和区域，让群友的推荐替你决定。'),
      ),
      closeButton,
    ),
    filterRegion,
    resultRegion,
    h('div', { class: 'rp-actions' },
      drawButton,
      h('span', { class: 'rp-hint' }, '随机从当前范围抽一家，满意就出发。'),
    ),
  )
  overlay = h('div', {
    class: 'random-picker',
    onmousedown: (event) => {
      if (event.target === overlay) close()
    },
  }, dialog)

  const instance = {
    focus: () => closeButton.focus({ preventScroll: true }),
    close,
  }
  activePicker = instance
  if (opener?.isConnected) opener.setAttribute('aria-expanded', 'true')
  document.body.append(overlay)
  signal?.addEventListener('abort', onRouteAbort, { once: true })
  document.addEventListener('keydown', onKeydown)
  window.addEventListener('popstate', onPopstate)
  showPlaceholder()
  requestAnimationFrame(() => overlay.classList.add('is-open'))
  closeButton.focus({ preventScroll: true })
  if (meta) buildFilters(meta)
  else loadMeta()
}
