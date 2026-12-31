import { api } from '../api.js'
import { h, isAbortError, setChildren } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { CATEGORY_META, formatNumber } from '../lib/format.js'
import { summarizeDistrictBoard } from '../lib/districtBoard.js'
import { countRoll } from '../components/countRoll.js'
import { createAutocomplete } from '../components/autocomplete.js'
import { errorState } from '../components/states.js'

function statPlaceholder(label) {
  return h('div', { class: 'home-stat' },
    h('span', { class: 'home-stat-label' }, label),
    h('span', { class: 'home-stat-value' }, '—'),
  )
}

function mastheadSection(ctx, { onPick } = {}) {
  const stats = h('div', { class: 'home-stats', 'aria-label': '站点实时概览' },
    statPlaceholder('收录店铺'),
    statPlaceholder('覆盖区域'),
    statPlaceholder('群友贡献人'),
    statPlaceholder('避雷提醒'),
  )

  const input = h('input', {
    type: 'search',
    name: 'q',
    placeholder: '搜店名、菜名、地址，比如「潮汕牛肉」',
    'aria-label': '搜索深圳美食',
    enterkeyhint: 'search',
    autocomplete: 'off',
    spellcheck: 'false',
  })

  function submitSearch(raw) {
    const q = String(raw ?? '').trim()
    ctx.navigate(q ? `/explore?q=${encodeURIComponent(q)}` : '/explore')
  }

  const form = h('form', {
    class: 'search-box search-box--masthead',
    role: 'search',
    onsubmit: (event) => {
      event.preventDefault()
      submitSearch(input.value)
    },
  },
  h('div', { class: 'search-field' },
    icon('search', 19, 'search-leading'),
    input,
    h('button', { class: 'search-submit', type: 'submit' }, icon('search', 16), h('span', {}, '搜一下')),
  ))

  createAutocomplete({
    input,
    host: form,
    signal: ctx.signal,
    ariaLabel: '搜索深圳美食',
    onSelect: (suggestion) => {
      submitSearch(suggestion.value ?? suggestion.label ?? suggestion.name ?? input.value)
    },
  })

  const quickTerms = ['潮汕', '自助', '烧烤', '麻辣烫', '火锅']
  const pickerButton = h('button', {
    class: 'chip chip--quick chip--quick-picker',
    type: 'button',
    'aria-label': '今天吃什么，帮我抽一家',
    'aria-haspopup': 'dialog',
    'aria-expanded': 'false',
    onclick: (event) => onPick?.(event.currentTarget),
  }, icon('sparkle', 13), '今天吃什么')

  const quickRow = h('div', { class: 'home-quick-row' },
    h('span', { class: 'home-quick-label' }, '热搜'),
    ...quickTerms.map((term) => h('button', {
      class: 'chip chip--quick',
      type: 'button',
      onclick: () => ctx.navigate(`/explore?q=${encodeURIComponent(term)}`),
    }, term)),
    pickerButton,
    h('a', { class: 'home-warn-link', href: '/warnings' }, icon('alert', 14), h('span', {}, '先避个雷'), icon('arrowRight', 13)),
  )

  const masthead = h('section', { class: 'home-masthead', 'aria-labelledby': 'districts-page-title' },
    h('div', { class: 'home-masthead-top' },
      h('div', { class: 'home-masthead-copy' },
        h('p', { class: 'eyebrow' }, h('span', { class: 'eyebrow-dot' }), '区域分布 · 深圳本地美食库'),
        h('h1', { id: 'districts-page-title', class: 'home-masthead-title' }, '深圳各区美食分布'),
        h('p', { class: 'home-masthead-lead' }, '一眼看清深圳各行政区收录热度与占比；点击任意区域直达检索页，无需登录即可打卡评价。'),
      ),
      stats,
    ),
    h('div', { class: 'home-search-bar' }, form, quickRow),
  )

  return { masthead, stats }
}

function sectionHead({ id, title, description, action }) {
  return h('div', { class: 'section-head' },
    h('div', {},
      h('h2', { class: 'section-title', id }, title),
      description ? h('p', { class: 'section-description' }, description) : null,
    ),
    action ?? null,
  )
}

function districtBoardSkeleton() {
  return h('div', { class: 'home-loading-board', role: 'status', 'aria-live': 'polite' },
    h('span', { class: 'sr-only' }, '正在加载区域分布…'),
    h('div', { class: 'district-board-grid', 'aria-hidden': 'true' },
      ...Array.from({ length: 10 }, () => h('div', { class: 'district-tile district-tile--skeleton' },
        h('div', { class: 'skeleton-line skeleton-line--short' }),
        h('div', { class: 'skeleton-line skeleton-line--title' }),
        h('div', { class: 'skeleton-line skeleton-line--tiny' }),
      )),
    ),
  )
}

function districtTile(district) {
  const empty = district.count === 0
  return h('a', {
    class: 'district-tile',
    href: `/explore?district=${encodeURIComponent(district.name)}`,
    dataset: {
      density: district.density,
      empty: empty ? 'true' : 'false',
    },
  },
  h('div', { class: 'district-tile-top' },
    h('span', { class: 'district-tile-name' }, district.name),
    district.isTop
      ? h('span', { class: 'district-tile-badge' }, '最热')
      : h('span', { class: 'district-tile-share' }, empty ? '待补充' : `占 ${district.share}%`),
  ),
  h('div', { class: 'district-tile-metric' },
    empty
      ? h('span', { class: 'district-tile-empty' }, '暂无收录')
      : h('span', { class: 'district-tile-count' },
        h('strong', {}, formatNumber(district.count)),
        h('small', {}, '家'),
      ),
    district.isTop ? h('span', { class: 'district-tile-sub' }, `占 ${district.share}%`) : null,
  ),
  h('div', { class: 'district-tile-bar', 'aria-hidden': 'true' },
    h('span', { class: 'district-tile-fill', style: { '--bar': `${district.ratio}%` } }),
  ),
  )
}

function districtExtraCard(district) {
  const empty = district.count === 0
  return h('a', {
    class: 'district-extra-card',
    href: `/explore?district=${encodeURIComponent(district.name)}`,
    dataset: { empty: empty ? 'true' : 'false' },
  },
  h('span', { class: 'district-extra-main' },
    h('strong', { class: 'district-extra-name' }, district.name),
    h('span', { class: 'district-extra-note' }, district.note),
  ),
  h('span', { class: 'district-extra-right' },
    h('span', { class: 'district-extra-count' }, empty ? '暂无收录' : `${formatNumber(district.count)} 家`),
    icon('arrowRight', 14, 'district-extra-arrow'),
  ),
  )
}

function districtBoardSection(meta) {
  const board = summarizeDistrictBoard(meta.districts)
  const actions = h('div', { class: 'district-board-actions' },
    h('a', { class: 'text-link', href: '/explore?category=food' }, '全部美食', icon('arrowRight', 14)),
    h('a', { class: 'text-link text-link--muted', href: '/explore' }, '全部检索', icon('arrowRight', 14)),
  )

  return h('section', { class: 'home-section district-board', 'aria-labelledby': 'districts-board-title' },
    sectionHead({
      id: 'districts-board-title',
      title: '按区域逛',
      description: board.totalUrbanPlaces > 0
        ? `深圳 ${formatNumber(board.coveredUrbanCount)} 个行政区共收录 ${formatNumber(board.totalUrbanPlaces)} 家美食店；点击任意区域直接筛选。`
        : '点击任意区域查看收录记录。',
      action: actions,
    }),
    h('div', { class: 'district-board-grid' },
      ...board.urban.map((district) => districtTile(district)),
    ),
    board.extended.length > 0
      ? h('div', { class: 'district-extended' },
        h('span', { class: 'district-extended-label' }, '周边与合作区'),
        h('div', { class: 'district-extra-grid' },
          ...board.extended.map((district) => districtExtraCard(district)),
        ),
      )
      : null,
  )
}

function nonDistrictCategorySection(meta) {
  const categories = (meta.categories ?? []).filter((category) => category.key !== 'food')
  if (categories.length === 0) return null
  return h('section', { class: 'home-section home-section--compact', 'aria-labelledby': 'non-district-categories-title' },
    sectionHead({
      id: 'non-district-categories-title',
      title: '不按区分区的板块',
      description: '饮品甜品、零食饮料与休闲娱乐，按品牌或品类直接逛。',
    }),
    h('div', { class: 'category-strip' },
      ...categories.map((category) => {
        const metaInfo = CATEGORY_META[category.key] ?? CATEGORY_META.food
        return h('a', {
          class: 'category-strip-card',
          href: `/explore?category=${encodeURIComponent(category.key)}`,
          dataset: { category: category.key },
        },
        h('span', { class: 'category-icon' }, icon(metaInfo.icon, 24)),
        h('span', { class: 'category-strip-body' },
          h('span', { class: 'category-strip-head' },
            h('strong', { class: 'category-strip-name' }, metaInfo.label),
            h('span', { class: 'category-count' }, `${formatNumber(category.count)} 家`),
          ),
          h('span', { class: 'category-desc' }, category.description || metaInfo.description),
        ),
        h('span', { class: 'category-strip-arrow' }, icon('arrowRight', 15)),
        )
      }),
    ),
  )
}

function fillMastheadStats(statsEl, stats, meta) {
  const board = summarizeDistrictBoard(meta.districts)
  const values = [
    { label: '收录店铺', value: stats.totals.places, unit: '家' },
    { label: '覆盖区域', value: board.coveredUrbanCount, unit: '区' },
    { label: '群友贡献人', value: stats.totals.contributors, unit: '位' },
    { label: '避雷提醒', value: stats.totals.warnings, unit: '条' },
  ]
  setChildren(statsEl, ...values.map((item) => h('div', { class: 'home-stat' },
    h('span', { class: 'home-stat-label' }, item.label),
    h('span', { class: 'home-stat-value' },
      countRoll(item.value),
      h('small', {}, item.unit),
    ),
  )))
}

export function render(container, ctx) {
  let loadedMeta = null
  let pickerModulePromise = null
  const openPicker = async (trigger) => {
    try {
      pickerModulePromise ??= import('../components/randomPicker.js')
      const module = await pickerModulePromise
      module.openRandomPicker({ trigger, meta: loadedMeta, signal: ctx.signal })
    } catch (error) {
      console.error('[szms] random picker failed:', error)
    }
  }

  const pageRoot = h('div', { class: 'page container page--districts' })
  const { masthead, stats: mastheadStats } = mastheadSection(ctx, { onPick: openPicker })
  const content = h('div', { class: 'districts-content' }, districtBoardSkeleton())
  pageRoot.append(masthead, content)
  container.append(pageRoot)

  const load = async () => {
    setChildren(content, districtBoardSkeleton())
    try {
      const [meta, stats] = await Promise.all([
        api.meta({ signal: ctx.signal }),
        api.stats({ signal: ctx.signal }),
      ])
      if (ctx.signal.aborted) return
      loadedMeta = meta
      fillMastheadStats(mastheadStats, stats, meta)
      setChildren(content,
        ...[districtBoardSection(meta), nonDistrictCategorySection(meta)].filter(Boolean),
      )
      ctx.setTitle('区域分布 · 深圳焚诀')
      ctx.markReady?.()
    } catch (error) {
      if (isAbortError(error) || ctx.signal.aborted) return
      setChildren(content, errorState({
        title: '区域分布暂时没能加载出来',
        description: error?.message || '请稍后重试。',
        onRetry: () => { load() },
      }))
      ctx.markReady?.()
    }
  }

  load()
}
