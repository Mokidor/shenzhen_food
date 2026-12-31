import { api } from '../api.js'
import { h, isAbortError, setChildren } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { formatDate, formatDateTime, formatNumber } from '../lib/format.js'
import { syncStatusLabel } from '../lib/syncSummary.js'
import { SOURCE_URL } from '../config.js'
import { errorState, skeletonBlock } from '../components/states.js'

const TAB_KIND_LABELS = {
  overview: '总览',
  insights: '数据总结',
  tips: '省钱',
  interactions: '互动',
  warnings: '避雷',
  'places-district': '区域',
  'places-outside': '市外',
  'places-entertainment': '休闲',
  'places-drink': '饮品',
  'places-snack': '零食',
  'places-empty': '空表',
}

function sourceCard(meta, stats) {
  const summaryNote = meta.summaryNote || stats.about?.summaryNote || ''
  const sourceUrl = meta.source?.url || SOURCE_URL
  const lastSyncedAt = meta.source?.lastSyncedAt || meta.source?.importedAt
  const syncStatusText = meta.source?.lastSyncStatus ? syncStatusLabel(meta.source.lastSyncStatus) : ''
  return h('section', { class: 'about-card about-card--source' },
    h('div', { class: 'about-card-head' },
      h('div', {},
        h('p', { class: 'eyebrow' }, '数据来源'),
        h('h2', { class: 'about-card-title' }, meta.source?.title || meta.site?.title || '深圳焚诀'),
        h('p', { class: 'about-card-text' }, '一张由群友共同维护的深圳本地美食腾讯文档，网页支持定时自动增量同步，将其整理为可检索视图。'),
      ),
      h('span', { class: 'about-seal' }, '群友共创'),
    ),
    h('div', { class: 'about-source-rows' },
      h('div', { class: 'source-row' },
        icon('clock', 16),
        h('span', {}, '快照导出'),
        h('strong', {}, formatDate(meta.source?.exportedAt)),
      ),
      h('div', { class: 'source-row' },
        icon('sparkle', 16),
        h('span', {}, '最近同步'),
        h('strong', {}, syncStatusText ? `${formatDateTime(lastSyncedAt)} · ${syncStatusText}` : formatDateTime(lastSyncedAt)),
      ),
      h('div', { class: 'source-row' },
        icon('store', 16),
        h('span', {}, '页面收录'),
        h('strong', {}, `${formatNumber(meta.totals?.items)} 家店铺`),
      ),
      h('div', { class: 'source-row' },
        icon('alert', 16),
        h('span', {}, '避雷快照'),
        h('strong', {}, `${formatNumber(meta.totals?.warnings)} 条`),
      ),
      h('div', { class: 'source-row' },
        icon('store', 16),
        h('span', {}, '推荐记录'),
        h('strong', {}, `${formatNumber(meta.totals?.recommendations)} 条`),
      ),
    ),
    summaryNote
      ? h('p', { class: 'source-quote' }, icon('quote', 16), summaryNote)
      : null,
    h('div', { class: 'about-card-actions' },
      h('a', { class: 'btn btn-primary', href: sourceUrl, target: '_blank', rel: 'noopener noreferrer' },
        '打开腾讯文档原表', icon('external', 15)),
      h('a', { class: 'btn btn-soft', href: '/explore' }, '回到美食检索'),
    ),
  )
}

function pipelineCard() {
  const steps = [
    { label: '腾讯文档', note: '群友维护的原始表格' },
    { label: '内容哈希检测', note: '定时轮询，无变更零写入' },
    { label: '增量同步 SQLite / D1', note: '保留社区、审核与游客打卡' },
    { label: 'API 服务', note: 'Node HTTP 或 Cloudflare Workers / Pages Functions' },
    { label: '前端页面', note: 'frontend/src/* 原生 ES Modules' },
  ]
  return h('section', { class: 'about-card' },
    h('div', { class: 'about-card-head' },
      h('div', {},
        h('p', { class: 'eyebrow' }, '怎么来的'),
        h('h2', { class: 'about-card-title' }, '一条可复现的自动同步数据链'),
      ),
    ),
    h('ol', { class: 'pipeline' },
      ...steps.map((step, index) => h('li', { class: 'pipeline-step' },
        h('span', { class: 'pipeline-number' }, String(index + 1).padStart(2, '0')),
        h('span', { class: 'pipeline-label' }, step.label),
        h('span', { class: 'pipeline-note' }, step.note),
      )),
    ),
    h('p', { class: 'about-card-text' }, '同一家店铺的多条推荐会归并到店铺；每条推荐可单独投夯/拉，整店汇总夯、拉与独立去过打卡，避雷记录按店铺归组。支持 GitHub Actions 定时同步、Cloudflare Workers Cron（付费计划）、本地服务定时轮询以及管理员在工作台手动触发增量同步；原表无变更时不写库，更新时保留全部社区与游客数据。'),
  )
}

function qualityCard(stats) {
  const quality = stats.quality ?? {}
  const qualityIssues = stats.about?.qualityIssues ?? []
  const metrics = [
    { label: '缺地址', value: quality.missingAddress },
    { label: '缺推荐菜 / 品名', value: quality.missingDishOrItem },
    { label: '缺推荐人', value: quality.missingRecommender },
    { label: '未填店名', value: quality.unnamedPlaces },
    { label: '避雷重复', value: quality.duplicateWarningReports },
  ]
  return h('section', { class: 'about-card' },
    h('div', { class: 'about-card-head' },
      h('div', {},
        h('p', { class: 'eyebrow' }, '数据质量'),
        h('h2', { class: 'about-card-title' }, '原表里的小毛病，页面先替你收拾'),
      ),
    ),
    h('div', { class: 'quality-grid quality-grid--about' },
      ...metrics.map((metric) => h('div', { class: 'quality-item' },
        h('strong', {}, formatNumber(metric.value)),
        h('span', {}, metric.label),
      )),
    ),
    qualityIssues.length > 0
      ? h('div', { class: 'about-notes' },
        h('h3', {}, '原表维护者记录的问题'),
        h('ul', { class: 'note-list' },
          ...qualityIssues.map((issue) => h('li', {},
            h('strong', {}, issue.issue),
            issue.scope ? h('span', {}, issue.scope) : null,
            issue.suggestion ? h('em', {}, `建议：${issue.suggestion}`) : null,
          )),
        ),
      )
      : null,
  )
}

function profileCard(stats) {
  return h('section', { class: 'about-card' },
    h('div', { class: 'about-card-head' },
      h('div', {},
        h('p', { class: 'eyebrow' }, '内容画像'),
        h('h2', { class: 'about-card-title' }, '大家都在推荐什么'),
      ),
    ),
    h('div', { class: 'profile-list' },
      ...(stats.about?.contentProfile ?? []).map((profile) => h('div', { class: 'profile-row' },
        h('strong', {}, profile.category),
        h('span', {}, profile.examples),
      )),
    ),
  )
}

function nextStepsCard(stats) {
  const steps = stats.about?.nextSteps ?? []
  return h('section', { class: 'about-card' },
    h('div', { class: 'about-card-head' },
      h('div', {},
        h('p', { class: 'eyebrow' }, '下一步'),
        h('h2', { class: 'about-card-title' }, '如果继续维护这张表'),
      ),
    ),
    h('ol', { class: 'next-step-list' },
      ...steps.map((step) => h('li', {}, step.text)),
    ),
    h('div', { class: 'refresh-box' },
      h('p', {}, '自动同步与手动更新：'),
      h('pre', {}, h('code', {}, 'pnpm fetch:sheet\npnpm sync:db')),
      h('p', { class: 'refresh-note' }, '线上已支持定时自动增量同步（GitHub Actions 定时同步至 D1 / 付费 Workers Cron / Node 环境变量 SZMS_SYNC_INTERVAL_HOURS），管理员也可在「登录 / 工作台」点击立即检查并同步。手动运行 pnpm sync:db 会先自动备份并保留社区、评价与打卡数据；仅全新空库时使用 pnpm build:db。'),
    ),
  )
}

function tabsCard(meta) {
  const tabs = meta.source?.tabs ?? []
  return h('section', { class: 'about-card about-card--tabs' },
    h('div', { class: 'about-card-head' },
      h('div', {},
        h('p', { class: 'eyebrow' }, '子表一览'),
        h('h2', { class: 'about-card-title' }, `原始文档的 ${tabs.length} 个子表`),
      ),
    ),
    h('div', { class: 'tab-grid' },
      ...tabs.map((tab) => h('div', { class: 'tab-chip' },
        h('span', { class: 'tab-kind' }, TAB_KIND_LABELS[tab.kind] ?? '子表'),
        h('strong', {}, tab.name),
        h('small', {}, `${formatNumber(tab.cells)} 个单元格`),
      )),
    ),
  )
}

export function render(container, ctx) {
  const pageRoot = h('div', { class: 'page container page--about' })
  const content = h('div', { class: 'about-content' }, skeletonBlock({ lines: 6 }))
  container.append(pageRoot)

  pageRoot.append(
    h('header', { class: 'subpage-head' },
      h('p', { class: 'eyebrow' }, '数据说明'),
      h('h1', {}, '关于这份数据'),
      h('p', { class: 'page-lead' }, '这份网页把腾讯文档「深圳焚诀」整理成可检索的快照：来源、口径、质量和下一步，都摊开给你看。'),
    ),
    content,
  )

  async function load() {
    setChildren(content, skeletonBlock({ lines: 6 }))
    try {
      const [meta, stats] = await Promise.all([
        api.meta({ signal: ctx.signal }),
        api.stats({ signal: ctx.signal }),
      ])
      if (ctx.signal.aborted) return
      setChildren(content,
        h('div', { class: 'about-grid' },
          sourceCard(meta, stats),
          pipelineCard(),
          qualityCard(stats),
          profileCard(stats),
          nextStepsCard(stats),
          tabsCard(meta),
        ),
      )
      ctx.markReady?.()
    } catch (error) {
      if (isAbortError(error) || ctx.signal.aborted) return
      setChildren(content, errorState({
        title: '数据说明加载失败',
        description: error?.message || '请稍后再试。',
        onRetry: () => { load() },
      }))
      ctx.markReady?.()
    }
  }

  load()
}
