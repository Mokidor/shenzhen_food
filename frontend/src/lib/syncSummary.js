const STATUS_LABELS = {
  synced: '已同步更新',
  unchanged: '已是最新（无变更）',
  error: '同步失败',
}

export function syncStatusLabel(status, { inProgress = false } = {}) {
  if (inProgress) return '同步中'
  return STATUS_LABELS[status] ?? '尚未记录'
}

export function syncStatusTone(status, { inProgress = false } = {}) {
  if (inProgress) return 'running'
  if (status === 'synced') return 'synced'
  if (status === 'unchanged') return 'unchanged'
  if (status === 'error') return 'error'
  return 'idle'
}

export function shortHash(hash, length = 12) {
  const value = String(hash ?? '').trim()
  if (!value) return '—'
  return value.length <= length ? value : value.slice(0, length)
}

function groupPart(label, stats) {
  if (!stats || typeof stats !== 'object') return ''
  const inserted = Number(stats.inserted ?? 0) || 0
  const updated = Number(stats.updated ?? 0) || 0
  const hidden = Number(stats.hidden ?? 0) || 0
  const pieces = []
  if (inserted > 0) pieces.push(`新增 ${inserted}`)
  if (updated > 0) pieces.push(`更新 ${updated}`)
  if (hidden > 0) pieces.push(`隐藏 ${hidden}`)
  return pieces.length ? `${label}：${pieces.join(' / ')}` : ''
}

/**
 * Format a sync diff summary returned by /api/admin/sync.
 */
export function formatSyncSummary(summary) {
  if (!summary || typeof summary !== 'object') return ''
  const parts = [
    groupPart('店铺', summary.shops),
    groupPart('推荐', summary.recommendations),
    groupPart('避雷', summary.reports),
  ].filter(Boolean)
  const statements = Number(summary.statementCount ?? 0) || 0
  if (parts.length === 0) {
    return statements > 0 ? `元数据更新（${statements} 条语句）` : '无内容变更'
  }
  if (statements > 0) parts.push(`共 ${statements} 条写入`)
  return parts.join(' · ')
}

export function formatSyncError(error) {
  const code = error?.payload?.error?.code
  if (code === 'sync_in_progress') {
    return error?.message || '已有同步任务正在执行，请稍后再试。'
  }
  if (code === 'sync_conflict' || error?.status === 409) {
    return error?.message || '检测到并发同步冲突，数据已由其他任务更新，请刷新状态后重试。'
  }
  if (code === 'sync_mass_hide_blocked') {
    return error?.message || '本次同步会大面积隐藏原表店铺，已自动中止保护数据。'
  }
  if (code === 'sync_batch_too_large' || error?.status === 422) {
    return error?.message || '本次差异超出单次在线同步预算，请使用 GitHub Actions 或 CLI export-d1 完成同步。'
  }
  return error?.message || '同步失败，请稍后再试。'
}
