import { api } from '../api.js'
import { h, isAbortError, prefersReducedMotion, setChildren } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { categoryMeta, extraLabel, firstGlyph, formatDateTime, formatNumber, headlineExtra, isDrinkOrSnack } from '../lib/format.js'
import { copyText, toast } from '../lib/toast.js'
import { feedbackTotals, recommendationFeedback } from '../lib/feedback.js'
import { buildMapHref } from '../lib/map.js'
import { SOURCE_URL } from '../config.js'
import { placeCard } from '../components/placeCard.js'
import { createPager } from '../components/pager.js'
import { errorState, emptyState } from '../components/states.js'
import { refreshSession } from '../session.js'

function detailSkeleton() {
  return h('div', { class: 'detail-skeleton', 'aria-hidden': 'true' },
    h('div', { class: 'detail-skeleton-cover skel-block' }),
    h('div', { class: 'detail-skeleton-grid' },
      h('div', { class: 'panel panel--skeleton' },
        h('div', { class: 'skeleton-line skeleton-line--title' }),
        h('div', { class: 'skeleton-line' }),
        h('div', { class: 'skeleton-line' }),
        h('div', { class: 'skeleton-line skeleton-line--short' }),
      ),
      h('div', { class: 'panel panel--skeleton' },
        h('div', { class: 'skeleton-line skeleton-line--title' }),
        h('div', { class: 'skeleton-line' }),
        h('div', { class: 'skeleton-line skeleton-line--short' }),
      ),
    ),
  )
}

function metaItem(label, value, iconName) {
  if (!value) return null
  return h('div', { class: 'detail-meta-item' },
    h('span', { class: 'detail-meta-label' }, iconName ? icon(iconName, 15) : null, label),
    h('span', { class: 'detail-meta-value' }, value),
  )
}

function recommendationCard(category, recommendation, { target = false, voteControls = null } = {}) {
  const label = headlineExtra({ category, item: recommendation.item, dishes: recommendation.dishes }) || '未写品名'
  const price = isDrinkOrSnack(category) ? recommendation.price : null
  const notes = [
    ...(recommendation.notes ?? []).map((text) => h('p', { class: 'rec-note' }, text)),
    ...(recommendation.goodNotes ?? []).map((text) => h('p', { class: 'rec-note rec-note--good' }, `夯：${text}`)),
    ...(recommendation.badNotes ?? []).map((text) => h('p', { class: 'rec-note rec-note--bad' }, `拉：${text}`)),
    ...(recommendation.extraNotes ?? []).map((text) => h('p', { class: 'rec-note' }, text)),
  ]
  const hasSourceRow = Boolean(recommendation.source?.row)
  const sourceLabel = hasSourceRow
    ? `原表第 ${recommendation.source.row} 行`
    : '网站投稿（审核通过）'
  return h('article', {
    class: `rec-card${target ? ' is-target' : ''}`,
    id: `rec-${recommendation.id}`,
    dataset: { recommendation: recommendation.id },
  },
    h('header', { class: 'rec-head' },
      h('div', { class: 'rec-heading' },
        h('h3', { class: 'rec-title' }, label),
        h('p', { class: 'rec-meta' },
          recommendation.recommender
            ? h('span', { class: 'rec-by' }, `${recommendation.recommender} 推荐`)
            : h('span', { class: 'rec-by rec-by--muted' }, '群友推荐'),
          price ? h('span', { class: 'rec-price' }, `原价 ${price}`) : null,
        ),
      ),
    ),
    notes.length
      ? h('div', { class: 'rec-notes' }, ...notes)
      : h('p', { class: 'rec-note rec-note--empty' }, '这一条暂时没有更多备注。'),
    h('footer', { class: 'rec-foot' },
      voteControls,
      h('span', { class: 'rec-source' }, sourceLabel),
    ),
  )
}

function warningLinked(report) {
  const hasFoot = Boolean(report.reporter || report.sourceRow)
  const reporterLabel = report.reporter || '群友反馈'
  return h('div', { class: 'linked-warning' },
    h('div', { class: 'linked-warning-head' },
      icon('alert', 17),
      h('strong', {}, report.name),
      h('span', { class: 'pill pill--danger-soft' }, '避雷'),
    ),
    report.avoidDishes ? h('p', {}, `避雷菜：${report.avoidDishes}`) : null,
    report.feedback ? h('p', {}, report.feedback) : null,
    report.extra ? h('p', {}, report.extra) : null,
    hasFoot
      ? h('span', { class: 'linked-warning-foot' }, `—— ${reporterLabel}${report.sourceRow ? `，第 ${report.sourceRow} 行` : '（网站投稿）'}`)
      : null,
  )
}

function shareButton(label, href) {
  return h('a', { class: 'btn btn-light', href, target: '_blank', rel: 'noopener noreferrer', title: '在百度地图查看' }, icon('mapPin', 15), label)
}

const REVIEW_PAGE_SIZE = 3

function createReviewCard({
  shopId,
  reviews = [],
  sourceReviews = [],
  myReview = null,
  viewer = null,
  reviewDraft,
  onRefresh,
  navigate,
}) {
  const entries = [
    ...reviews.map((review) => ({
      id: review.id,
      author: review.userName || '群友',
      content: review.content,
      time: review.updatedAt || review.createdAt || '',
    })),
    ...sourceReviews.map((review) => ({
      id: review.id,
      author: review.userName || review.authorName || '群友',
      content: review.content,
      time: '',
    })),
  ]

  let composer = null
  if (!viewer) {
    composer = h('div', { class: 'review-login' },
      h('p', { class: 'review-login-text' }, '登录后可以写一条文字评价；每个账号每家店保留一条，可随时修改或撤回。'),
      h('a', { class: 'btn btn-soft', href: '/workspace' }, '去登录'),
    )
  } else {
    const textarea = h('textarea', {
      class: 'review-textarea',
      id: 'review-content',
      name: 'review-content',
      rows: 4,
      maxlength: 1000,
      placeholder: '写下你的真实体验……',
      'aria-label': '评价内容',
    })
    const initialContent = myReview?.content ?? ''
    textarea.value = reviewDraft?.dirty ? reviewDraft.text : initialContent
    const count = h('span', { class: 'review-count' }, `${textarea.value.length} / 1000`)
    const errorBox = h('p', { class: 'review-error', role: 'alert' })
    const saveLabel = myReview ? '保存修改' : '发布评价'
    const saveButton = h('button', { class: 'btn btn-primary', type: 'submit' }, icon('check', 16), saveLabel)
    const withdrawButton = myReview
      ? h('button', { class: 'btn btn-soft', type: 'button' }, icon('x', 16), '撤回评价')
      : null
    let busy = false

    textarea.addEventListener('input', () => {
      if (reviewDraft) {
        reviewDraft.text = textarea.value
        reviewDraft.dirty = true
      }
      count.textContent = `${textarea.value.length} / 1000`
    })

    async function run(action) {
      if (busy) return
      busy = true
      errorBox.textContent = ''
      for (const button of [saveButton, withdrawButton].filter(Boolean)) button.disabled = true
      try {
        await action()
        if (reviewDraft) {
          reviewDraft.text = ''
          reviewDraft.dirty = false
        }
        await onRefresh?.()
      } catch (error) {
        if (error?.status === 401) {
          toast('请先登录后再写文字评价', { tone: 'info' })
          if (navigate) navigate('/workspace')
          else window.location.assign('/workspace')
          return
        }
        errorBox.textContent = error?.message || '评价保存失败，请稍后再试。'
      } finally {
        busy = false
        for (const button of [saveButton, withdrawButton].filter(Boolean)) {
          if (button.isConnected) button.disabled = false
        }
      }
    }

    const form = h('form', { class: 'review-form' },
      h('label', { class: 'review-form-title', for: 'review-content' }, myReview ? '修改我的评价' : '写一条评价'),
      myReview?.status === 'hidden' ? h('p', { class: 'review-hidden-note' }, '这条评价已被管理员隐藏；修改后仍不会公开展示。') : null,
      textarea,
      h('div', { class: 'review-form-meta' }, h('span', { class: 'review-hint' }, '最多 1000 字'), count),
      errorBox,
      h('div', { class: 'review-actions' }, saveButton, withdrawButton),
    )

    form.addEventListener('submit', async (event) => {
      event.preventDefault()
      const content = textarea.value.trim()
      if (!content) {
        errorBox.textContent = '请先写点评价内容。'
        textarea.focus()
        return
      }
      await run(async () => {
        await api.saveReview(shopId, content)
        toast(myReview ? '评价已更新' : '评价已发布')
      })
    })

    withdrawButton?.addEventListener('click', async () => {
      if (!window.confirm('确定撤回这条文字评价吗？')) return
      await run(async () => {
        const result = await api.withdrawReview(shopId)
        if (!result.withdrawn) throw new Error('当前没有可撤回的评价')
        toast('已撤回评价')
      })
    })

    composer = form
  }

  let reviewPage = 1
  const reviewListRegion = h('div', { class: 'review-list-region' })

  function renderReviewPage({ scroll = false } = {}) {
    if (entries.length === 0) {
      setChildren(reviewListRegion, h('p', { class: 'review-empty' }, '还没有评价，来写第一条吧。'))
      return
    }
    const totalPages = Math.max(1, Math.ceil(entries.length / REVIEW_PAGE_SIZE))
    reviewPage = Math.min(Math.max(1, reviewPage), totalPages)
    const start = (reviewPage - 1) * REVIEW_PAGE_SIZE
    const visible = entries.slice(start, start + REVIEW_PAGE_SIZE)
    const pager = createPager({
      page: reviewPage,
      totalPages,
      onChange: (page) => {
        reviewPage = page
        renderReviewPage({ scroll: true })
      },
    })
    const head = h('div', { class: 'review-list-head' },
      h('h3', { class: 'review-list-title' }, '全部评价'),
      h('span', { class: 'review-list-count' }, `${entries.length} 条`),
      pager ? h('div', { class: 'review-list-pager' }, pager) : null,
    )
    const list = h('div', { class: 'review-list' },
      ...visible.map((entry) => h('article', { class: 'review-item' },
        h('div', { class: 'review-head' },
          h('span', { class: 'review-author' }, entry.author),
          entry.time
            ? h('time', { class: 'review-time', datetime: entry.time }, formatDateTime(entry.time))
            : null,
        ),
        h('p', { class: 'review-text' }, entry.content),
      )),
    )
    setChildren(reviewListRegion, head, list)
    if (scroll) {
      reviewListRegion.scrollIntoView({
        block: 'start',
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      })
      reviewListRegion.querySelector('.pager .pg[aria-current="page"]')?.focus({ preventScroll: true })
    }
  }
  renderReviewPage()

  return h('section', { class: 'detail-card review-card' },
    h('h2', { class: 'detail-card-title' }, '用户评价'),
    h('div', { class: 'review-composer' }, composer),
    reviewListRegion,
  )
}

function buildDetail({
  item,
  warnings = [],
  related = [],
  recommendations = [],
  reviews = [],
  sourceReviews = [],
  myReview = null,
  viewer = null,
  reviewDraft,
  onRefresh = null,
  navigate = null,
  targetRecommendationId = null,
}) {
  const meta = categoryMeta(item.category)
  const extra = item.category === 'drink' || item.category === 'snack' ? item.item : item.dishes
  const extraName = extraLabel(item.category)
  const mapUrl = buildMapHref(item)
  const recLabels = recommendations
    .map((recommendation) => headlineExtra({
      category: item.category,
      item: recommendation.item,
      dishes: recommendation.dishes,
    }))
    .filter(Boolean)
  const extraSummary = recLabels.length ? recLabels.join(' / ') : extra
  const recommenderNames = [...new Set(recommendations.map((recommendation) => recommendation.recommender).filter(Boolean))]
  const multi = recommendations.length > 1
  const hasSource = Boolean(item.source?.tab && item.source?.row)

  const breadcrumb = h('nav', { class: 'breadcrumb', 'aria-label': '面包屑' },
    h('a', { href: '/explore' }, '美食检索'),
    h('span', { class: 'breadcrumb-sep', 'aria-hidden': 'true' }, '/'),
    item.district
      ? h('a', { href: `/explore?district=${encodeURIComponent(item.district)}` }, item.district)
      : h('a', { href: `/explore?category=${encodeURIComponent(item.category)}` }, meta.label),
    h('span', { class: 'breadcrumb-sep', 'aria-hidden': 'true' }, '/'),
    h('span', { class: 'breadcrumb-current' }, item.name),
  )

  const feedback = feedbackTotals(item)

  const hero = h('header', { class: 'place-hero', dataset: { category: item.category } },
    h('div', { class: 'place-hero-copy' },
      h('p', { class: 'eyebrow eyebrow--light' }, meta.label, item.district ? ` · ${item.district}` : ''),
      h('h1', { class: 'place-title' }, item.name),
      h('div', { class: 'place-hero-tags' },
        item.warned ? h('span', { class: 'pill pill--danger' }, icon('alert', 14), '避雷') : null,
        item.recommendationCount > 1 ? h('span', { class: 'pill pill--glass' }, `${formatNumber(item.recommendationCount)} 条推荐`) : null,
        feedback.positive > 0 ? h('span', { class: 'pill pill--glass' }, icon('thumbsUp', 14), `夯 ${formatNumber(feedback.positive)}`) : null,
        feedback.negative > 0 ? h('span', { class: 'pill pill--glass' }, `拉 ${formatNumber(feedback.negative)}`) : null,
        feedback.checkins > 0 ? h('span', { class: 'pill pill--glass' }, `打卡 ${formatNumber(feedback.checkins)}`) : null,
      ),
      h('p', { class: 'place-hero-lead' }, extraSummary
        ? `${extraName}：${extraSummary}`
        : `${meta.description}。`),
      h('div', { class: 'place-actions' },
        h('button', { class: 'btn btn-light', type: 'button', onclick: () => copyText(item.name, '店名已复制') }, icon('copy', 15), '复制店名'),
        item.address
          ? h('button', { class: 'btn btn-light', type: 'button', onclick: () => copyText(item.address, '地址已复制') }, icon('copy', 15), '复制地址')
          : null,
        shareButton('地图里看看', mapUrl),
        h('button', { class: 'btn btn-light', type: 'button', onclick: () => copyText(location.href, '页面链接已复制') }, icon('share', 15), '分享'),
      ),
    ),
    h('div', { class: 'place-hero-art', 'aria-hidden': 'true' },
      h('span', { class: 'hero-glyph' }, firstGlyph(item.name)),
      icon(meta.icon, 110),
      h('span', { class: 'place-hero-art-label' }, meta.short),
    ),
  )

  const infoCard = h('section', { class: 'detail-card' },
    h('h2', { class: 'detail-card-title' }, '基本信息'),
    h('div', { class: 'detail-meta' },
      metaItem(extraName, extraSummary, 'utensils'),
      recommendations.length <= 1 && isDrinkOrSnack(item.category)
        ? metaItem('原价', item.price, 'wallet')
        : null,
      metaItem('位置 / 地址', item.address, 'mapPin'),
      metaItem('推荐人', multi
        ? (recommenderNames.length ? recommenderNames.join('、') : `${recommendations.length} 条推荐`)
        : item.recommender, 'users'),
      metaItem('分区', item.district, 'compass'),
    ),
    h('div', { class: 'detail-source' },
      icon('link', 14),
      h('span', {}, multi
        ? `原始记录：共 ${recommendations.length} 条推荐，来源见各条推荐`
        : hasSource ? `原始记录：腾讯文档「${item.source.tab}」第 ${item.source.row} 行` : '来源：网站投稿（审核通过）'),
      hasSource ? h('a', { href: SOURCE_URL, target: '_blank', rel: 'noopener noreferrer' }, '看原表', icon('external', 13)) : null,
    ),
  )

  const actionButtons = []
  let actionBusy = false
  const legacyVoteCount = (item.legacyLikes ?? 0) + (item.legacyDislikes ?? 0)

  async function runInteraction(action, fallbackError) {
    if (actionBusy) return
    actionBusy = true
    for (const node of actionButtons) node.disabled = true
    try {
      await action()
      await onRefresh?.()
    } catch (error) {
      toast(error?.message || fallbackError, { tone: 'danger' })
    } finally {
      actionBusy = false
      for (const node of actionButtons) {
        if (node.isConnected) node.disabled = false
      }
    }
  }

  function submitCheckin() {
    return runInteraction(async () => {
      const result = await api.checkinShop(item.id)
      toast(result.checkedIn ? '打卡成功' : '已取消打卡')
    }, '打卡失败，请稍后再试')
  }

  function submitVote(recommendationId, value, recommendationLabel) {
    return runInteraction(async () => {
      const result = await api.voteRecommendation(recommendationId, value)
      if (result.value === 0) toast('已取消你的评价')
      else toast(`「${recommendationLabel}」已评价为「${result.value === 1 ? '夯' : '拉'}」`)
    }, '评价失败，请稍后再试')
  }

  function checkinRow() {
    const selected = Boolean(item.checkedIn)
    const button = h('button', {
      class: `btn btn-soft vote-button vote-button--checkin${selected ? ' is-active' : ''}`,
      type: 'button',
      'data-checkin': '1',
      'aria-pressed': selected ? 'true' : 'false',
      title: '无需登录即可打卡；一人一店一次，可取消',
      onclick: () => submitCheckin(),
    }, icon('check', 16), selected ? '已打卡' : '去过打卡')
    actionButtons.push(button)
    return h('div', { class: 'vote-row' },
      button,
      h('span', { class: 'vote-note' }, '免登录即可打卡与给推荐点夯/拉；一人一店一次去过打卡，可随时取消'),
    )
  }

  function recommendationVoteButton(recommendation, value, label) {
    const feedbackForRecommendation = recommendationFeedback(recommendation)
    const count = value === 1 ? feedbackForRecommendation.positive : feedbackForRecommendation.negative
    const active = recommendation.myVote === value
    const name = value === 1 ? '夯' : '拉'
    const button = h('button', {
      class: `btn btn-soft vote-button vote-button--${value === 1 ? 'good' : 'bad'} vote-button--small${active ? ' is-active' : ''}`,
      type: 'button',
      'data-vote': String(value),
      'aria-pressed': active ? 'true' : 'false',
      'aria-label': `${label}：${name}${count > 0 ? ` ${formatNumber(count)}` : ''}${active ? '，已选' : ''}`,
      title: '无需登录即可评价这道推荐；一人一道一票，可改选或取消',
      onclick: () => submitVote(recommendation.id, value, label),
    }, icon(value === 1 ? 'thumbsUp' : 'thumbsDown', 15), name, count > 0 ? h('span', { class: 'vote-count' }, formatNumber(count)) : null)
    actionButtons.push(button)
    return button
  }

  function recommendationVoteControls(recommendation, label) {
    return h('div', { class: 'rec-vote-pair', role: 'group', 'aria-label': `评价 ${label}` },
      recommendationVoteButton(recommendation, 1, label),
      recommendationVoteButton(recommendation, -1, label),
    )
  }

  const statCard = h('section', { class: 'detail-card' },
    h('h2', { class: 'detail-card-title' }, multi ? '群友互动 · 整店' : '群友互动'),
    h('div', { class: 'detail-stats' },
      h('div', { class: 'detail-stat' }, h('strong', {}, formatNumber(feedback.positive)), h('span', {}, '夯')),
      h('div', { class: 'detail-stat' }, h('strong', {}, formatNumber(feedback.negative)), h('span', {}, '拉')),
      h('div', { class: 'detail-stat' }, h('strong', {}, formatNumber(feedback.checkins)), h('span', {}, '打卡')),
    ),
    h('p', { class: 'detail-hint' }, '夯 = 原表点赞 + 原表夯 + 网站夯；拉 = 原表拉 + 网站拉；打卡 = 夯 + 拉 + 网站去过打卡。'),
    h('p', { class: 'detail-hint' }, multi
      ? '整店合计 = 各条推荐的夯/拉相加再计入独立去过打卡；每条推荐可单独评价。'
      : '可以直接点击「去过打卡」，或在推荐记录上点夯/拉。'),
    legacyVoteCount > 0
      ? h('p', { class: 'detail-hint' }, `整店合计里包含早期整店票：夯 ${formatNumber(item.legacyLikes ?? 0)} · 拉 ${formatNumber(item.legacyDislikes ?? 0)}`)
      : null,
    item.recommendationCount > 0 ? checkinRow() : null,
  )

  const reviewCard = createReviewCard({
    shopId: item.id,
    reviews,
    sourceReviews,
    myReview,
    viewer,
    reviewDraft,
    onRefresh,
    navigate,
  })

  const recommendationSection = recommendations.length
    ? h('section', { class: 'detail-card recommendation-section' },
      h('h2', { class: 'detail-card-title' }, multi ? `${recommendations.length} 条推荐` : '推荐记录'),
      h('p', { class: 'detail-hint recommendation-intro' }, '每条推荐可免登录单独评价；一人一道一票，可改选或取消。'),
      h('div', { class: 'rec-list' },
        ...recommendations.map((recommendation) => {
          const recommendationName = headlineExtra({
            category: item.category,
            item: recommendation.item,
            dishes: recommendation.dishes,
          }) || '未写品名'
          return recommendationCard(item.category, recommendation, {
            target: recommendation.id === targetRecommendationId,
            voteControls: recommendationVoteControls(recommendation, recommendationName),
          })
        }),
      ),
    )
    : null

  const warningCard = warnings.length
    ? h('section', { class: 'detail-card detail-card--warn' },
      h('h2', { class: 'detail-card-title' }, icon('alert', 18), '相关避雷记录'),
      ...warnings.map((report) => warningLinked(report)),
    )
    : null

  const relatedSection = related.length
    ? h('section', { class: 'related-section' },
      h('div', { class: 'section-head' },
        h('div', {},
          h('h2', { class: 'section-title' }, '同类推荐'),
          h('p', { class: 'section-description' }, '同为这一带或同一板块的记录。'),
        ),
      ),
      h('div', { class: 'place-grid' }, ...related.map((entry) => placeCard(entry))),
    )
    : null

  return h('div', { class: 'place-detail-content' },
    breadcrumb,
    hero,
    h('div', { class: 'detail-layout' },
      h('div', { class: 'detail-main' }, recommendationSection, reviewCard, warningCard),
      h('aside', { class: 'detail-side' }, infoCard, statCard),
    ),
    relatedSection,
  )
}

export function render(container, ctx) {
  const pageRoot = h('div', { class: 'page container page--place' })
  container.append(pageRoot)
  const content = h('div', { class: 'place-content' }, detailSkeleton())
  pageRoot.append(content)

  let controller = null
  let cleanupAbort = null
  let focusedTarget = false
  const reviewDraft = { text: '', dirty: false }
  const targetRecommendationId = new URLSearchParams(ctx.search).get('rec')

  ctx.signal.addEventListener('abort', () => {
    cleanupAbort?.()
    cleanupAbort = null
    controller?.abort()
  }, { once: true })

  async function load({ silent = false } = {}) {
    cleanupAbort?.()
    cleanupAbort = null
    controller?.abort()
    const local = new AbortController()
    controller = local
    const onParentAbort = () => local.abort()
    if (ctx.signal.aborted) {
      local.abort()
    } else {
      ctx.signal.addEventListener('abort', onParentAbort, { once: true })
      cleanupAbort = () => ctx.signal.removeEventListener('abort', onParentAbort)
    }
    if (!silent) setChildren(content, detailSkeleton())
    try {
      const [result, viewer] = await Promise.all([
        api.item(ctx.params.id, { signal: local.signal }),
        refreshSession().catch(() => null),
      ])
      if (local.signal.aborted) return
      ctx.setTitle(`${result.item.name} · 深圳焚诀`)
      setChildren(content, buildDetail({
        ...result,
        viewer,
        reviewDraft,
        targetRecommendationId,
        navigate: ctx.navigate,
        onRefresh: () => load({ silent: true }),
      }))
      ctx.markReady?.()
      if (targetRecommendationId && !focusedTarget && !ctx.shouldRestoreScroll) {
        const target = [...content.querySelectorAll('[data-recommendation]')]
          .find((node) => node.dataset.recommendation === targetRecommendationId)
        if (target) {
          focusedTarget = true
          requestAnimationFrame(() => {
            target.scrollIntoView({
              block: 'start',
              behavior: prefersReducedMotion() ? 'auto' : 'smooth',
            })
          })
        }
      }
    } catch (error) {
      if (isAbortError(error) || local.signal.aborted) return
      if (silent) {
        toast('操作已提交，但刷新失败，请手动刷新页面。', { tone: 'info' })
        return
      }
      if (error?.status === 404) {
        setChildren(content, emptyState({
          iconName: 'compass',
          title: '找不到这条记录',
          description: '可能是链接输错了，或者这条记录已经被原表删除。',
          actionLabel: '回到美食检索',
          onAction: () => ctx.navigate('/explore'),
        }))
        ctx.markReady?.()
        return
      }
      setChildren(content, errorState({
        title: '这条记录加载失败',
        description: error?.message || '请稍后再试。',
        onRetry: () => { load() },
      }))
      ctx.markReady?.()
    } finally {
      ctx.signal.removeEventListener('abort', onParentAbort)
      if (controller === local) {
        controller = null
        cleanupAbort = null
      }
    }
  }

  load()
}
