import { api } from '../api.js'
import { h, isAbortError, setChildren } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { formatDateTime } from '../lib/format.js'
import { formatSyncError, formatSyncSummary, shortHash, syncStatusLabel, syncStatusTone } from '../lib/syncSummary.js'
import { toast } from '../lib/toast.js'

function metaRow(label, value) {
  if (value === null || value === undefined || value === '') return null
  return h('li', { class: 'ws-meta-row' },
    h('span', { class: 'ws-meta-label' }, label),
    h('span', { class: 'ws-meta-value' }, value),
  )
}

/**
 * Admin-only Tencent Docs incremental sync card. Dynamically imported from
 * workspace.js only when user.role === 'admin' so non-admin bundles and the
 * 90 KB initial JS budget stay lean.
 */
export function createAdminSyncCard(initialResult, { signal } = {}) {
  let currentInfo = initialResult?.data ?? null
  let busy = false

  const panel = h('div', { class: 'ws-sync-panel' })
  const statusBox = h('p', { class: 'ws-success ws-sync-feedback', role: 'status' })
  const errorBox = h('p', { class: 'ws-error ws-sync-feedback', role: 'alert' })
  const triggerLabel = h('span', {}, '立即检查并同步')
  const triggerButton = h('button', {
    class: 'btn btn-primary',
    type: 'button',
    'data-sync-action': 'trigger',
  }, icon('sparkle', 16), triggerLabel)
  const refreshButton = h('button', {
    class: 'btn btn-soft',
    type: 'button',
    'data-sync-action': 'refresh',
  }, icon('clock', 16), '刷新状态')

  function syncButtons() {
    const running = busy || Boolean(currentInfo?.inProgress)
    triggerButton.disabled = running
    refreshButton.disabled = busy
    triggerLabel.textContent = running ? '同步检查中…' : '立即检查并同步'
  }

  function renderPanel() {
    if (!currentInfo) {
      setChildren(panel, h('p', { class: 'ws-hint' }, '暂时未能获取同步状态，可点击「刷新状态」重试。'))
      syncButtons()
      return
    }
    const status = currentInfo.lastStatus ?? null
    const inProgress = Boolean(currentInfo.inProgress)
    const tone = syncStatusTone(status, { inProgress })
    const summaryText = formatSyncSummary(currentInfo.lastSummary)
    const envNotes = [
      currentInfo.r2Configured ? 'R2 快照归档已连接' : '未配置 R2',
      currentInfo.cookieConfigured ? '已配置文档 Cookie' : '匿名公开读取',
    ].join(' · ')

    setChildren(panel,
      h('div', { class: 'ws-sync-head' },
        h('span', { class: 'ws-kind' }, `文档 ${currentInfo.docId || '—'}`),
        h('span', { class: `ws-status ws-status--sync-${tone}`, 'data-sync-status': tone },
          syncStatusLabel(status, { inProgress })),
      ),
      h('ul', { class: 'ws-meta-list' },
        metaRow('定时自动同步', currentInfo.autoSyncEnabled ? '已开启' : '未开启（可手动检查或通过 GitHub Actions / Cron 触发）'),
        metaRow('最近检查', formatDateTime(currentInfo.lastCheckedAt)),
        metaRow('最近更新', formatDateTime(currentInfo.lastSyncedAt)),
        metaRow('内容哈希', shortHash(currentInfo.sourceContentHash)),
        metaRow('最近摘要', summaryText || '—'),
        metaRow('运行能力', envNotes),
        currentInfo.lastError ? metaRow('最近错误', currentInfo.lastError) : null,
      ),
    )
    syncButtons()
  }

  async function refreshStatus({ silent = false } = {}) {
    if (busy) return
    busy = true
    if (!silent) {
      errorBox.textContent = ''
      statusBox.textContent = ''
    }
    syncButtons()
    try {
      const next = await api.adminSyncStatus({ signal })
      if (signal?.aborted) return
      currentInfo = next
      if (!silent) statusBox.textContent = '同步状态已刷新。'
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) return
      errorBox.textContent = formatSyncError(error)
    } finally {
      busy = false
      if (!signal?.aborted) renderPanel()
    }
  }

  async function triggerSync() {
    if (busy || currentInfo?.inProgress) return
    busy = true
    errorBox.textContent = ''
    statusBox.textContent = '正在拉取腾讯文档并比对内容哈希…'
    syncButtons()
    try {
      const result = await api.adminTriggerSync({})
      if (signal?.aborted) return
      const unchanged = result.status === 'unchanged' || result.skipped
      if (unchanged) {
        statusBox.textContent = '检查完成：腾讯文档内容未变化（0 次写库）。'
        toast('腾讯文档内容未变化，无需更新')
      } else {
        const summaryText = formatSyncSummary(result.summary)
        statusBox.textContent = `同步完成：${summaryText || '源数据已增量更新'}。`
        toast('腾讯文档增量同步完成')
      }
      try {
        const refreshed = await api.adminSyncStatus({ signal })
        if (!signal?.aborted) currentInfo = refreshed
      } catch {
        currentInfo = {
          ...(currentInfo ?? {}),
          docId: result.docId ?? currentInfo?.docId,
          inProgress: false,
          sourceContentHash: result.contentHash ?? currentInfo?.sourceContentHash ?? null,
          lastCheckedAt: result.checkedAt ?? currentInfo?.lastCheckedAt ?? null,
          lastSyncedAt: result.syncedAt ?? currentInfo?.lastSyncedAt ?? null,
          lastStatus: result.status ?? currentInfo?.lastStatus ?? null,
          lastSummary: result.summary ?? currentInfo?.lastSummary ?? null,
          lastError: null,
        }
      }
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) return
      const message = formatSyncError(error)
      statusBox.textContent = ''
      errorBox.textContent = message
      toast(message, { tone: 'danger' })
      if (error?.status === 409) {
        try {
          const refreshed = await api.adminSyncStatus({ signal })
          if (!signal?.aborted) currentInfo = refreshed
        } catch { /* keep existing status */ }
      }
    } finally {
      busy = false
      if (!signal?.aborted) renderPanel()
    }
  }

  triggerButton.addEventListener('click', () => triggerSync())
  refreshButton.addEventListener('click', () => refreshStatus())

  if (initialResult?.error) {
    errorBox.textContent = formatSyncError(initialResult.error)
  }
  renderPanel()

  return h('section', { class: 'detail-card workspace-card', dataset: { adminSync: 'true' } },
    h('div', { class: 'ws-card-head' },
      h('h2', { class: 'detail-card-title' }, '腾讯文档自动同步'),
      h('p', { class: 'ws-hint' }, '按内容哈希做增量检测：原表无变更时 0 次写库，有更新时仅写入差异并保留全部社区、审核与游客打卡数据。'),
    ),
    panel,
    h('div', { class: 'ws-sync-actions' }, triggerButton, refreshButton),
    statusBox,
    errorBox,
  )
}
