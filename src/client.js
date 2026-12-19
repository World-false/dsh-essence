// Browser half of the Slim bundle, loaded by DSH's client module registry.
window.__ModuleLoader__.load({
  id: 'dsh-slim',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'slim'
    const isSlimPreset = preset => preset === 'slim-standard' || preset === 'slim'
    const WAIT_LABEL = '正在压缩上一轮记忆，完成后自动继续'
    const PAGE_SIZE = 20
    const ACTIVE_STATUSES = new Set(['waiting', 'compressing', 'retrying'])

    const STYLES = [
      '.slim-compression-view { height: 100%; overflow-y: auto; box-sizing: border-box; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); }',
      '.slim-compression-page { width: 100%; max-width: 960px; margin: 0 auto; padding: 20px 24px calc(var(--dsh-composer-height, 152px) + 36px); box-sizing: border-box; }',
      '.slim-cv-page-header { margin: 0 0 18px; }',
      '.slim-cv-title { margin: 0; font: var(--dsw-font-m-18); color: var(--dsw-alias-label-primary); }',
      '.slim-cv-subtitle { margin: 4px 0 0; font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-secondary); }',
      '.slim-cv-section { margin-top: 22px; }',
      '.slim-cv-section-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 10px; }',
      '.slim-cv-section-title { margin: 0; font: var(--dsw-font-s-strong-14); color: var(--dsw-alias-label-primary); }',
      '.slim-cv-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xxs-12); }',
      '.slim-cv-meta-item { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }',
      '.slim-cv-card { box-sizing: border-box; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); }',
      '.slim-cv-current-card { padding: 14px 16px 16px; }',
      '.slim-cv-current-card > .slim-cv-meta { margin-bottom: 12px; }',
      '.slim-cv-memory-box { box-sizing: border-box; padding: 14px 16px; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1); }',
      '.slim-cv-memory-text { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font: var(--dsw-font-s-14); line-height: 1.75; color: var(--dsw-alias-label-primary); user-select: text; cursor: text; }',
      '.slim-cv-memory-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 8px; }',
      '.slim-cv-memory-title { margin: 0; color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xxs-12); }',
      '.slim-cv-button { display: inline-flex; flex: none; align-items: center; justify-content: center; gap: 5px; min-height: 26px; padding: 0 10px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; font: var(--dsw-font-xxs-12); transition: color 160ms ease, background-color 160ms ease, border-color 160ms ease, transform 120ms ease; }',
      '.slim-cv-button:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover); }',
      '.slim-cv-button:focus-visible { outline: 1px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }',
      '.slim-cv-button:active { background: var(--dsw-alias-bg-layer-2); transform: scale(0.97); }',
      '.slim-cv-copy-btn[data-copy-state="copied"] { color: var(--dsw-alias-state-success-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 40%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent); }',
      '.slim-cv-copy-btn[data-copy-state="failed"] { color: var(--dsw-alias-state-error-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 35%, transparent); }',
      '.slim-cv-copy-icon { width: 13px; height: 13px; flex: none; display: inline-flex; align-items: center; justify-content: center; transition: transform 200ms cubic-bezier(0.34, 1.56, 0.64, 1), opacity 160ms ease; }',
      '.slim-cv-copy-btn[data-copy-state="copied"] .slim-cv-copy-icon { animation: slim-copy-pop 240ms cubic-bezier(0.34, 1.56, 0.64, 1); }',
      '@keyframes slim-copy-pop { 0% { transform: scale(0.65); opacity: 0.4; } 100% { transform: scale(1); opacity: 1; } }',
      '.slim-cv-copy-wrap { display: inline-flex; align-items: center; gap: 6px; }',
      '.slim-cv-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }',
      '.slim-cv-empty { box-sizing: border-box; padding: 32px 20px; border: 0.5px dashed var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); text-align: center; }',
      '.slim-cv-empty-title { margin: 0 0 4px; font: var(--dsw-font-s-strong-14); color: var(--dsw-alias-label-primary); }',
      '.slim-cv-empty-body { margin: 0; font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-secondary); }',
      '.slim-cv-loading { display: flex; align-items: center; gap: 8px; padding: 14px 2px; color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xxs-12); }',
      '.slim-cv-spinner { width: 12px; height: 12px; box-sizing: border-box; border: 1.5px solid var(--dsw-alias-border-l2); border-top-color: var(--dsw-alias-brand-primary); border-radius: 50%; animation: slim-cv-spin 800ms linear infinite; }',
      '@keyframes slim-cv-spin { to { transform: rotate(360deg); } }',
      '.slim-cv-error { box-sizing: border-box; padding: 8px 10px; border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, transparent); border-radius: var(--dsw-radius-sm); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent); color: var(--dsw-alias-state-error-primary); font: var(--dsw-font-xxs-12); white-space: pre-wrap; overflow-wrap: anywhere; }',
      '.slim-cv-error-inline { display: block; margin-top: 2px; color: var(--dsw-alias-state-error-primary); font: var(--dsw-font-xxs-12); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      '.slim-cv-records { display: flex; flex-direction: column; gap: 8px; }',
      '.slim-cv-record { overflow: hidden; }',
      '.slim-cv-record-head { display: flex; align-items: center; gap: 12px; width: 100%; box-sizing: border-box; padding: 12px 14px; border: 0; border-radius: var(--dsw-radius-md); background: transparent; color: inherit; cursor: pointer; text-align: left; }',
      '.slim-cv-record-head:hover { background: var(--dsw-alias-interactive-bg-hover); }',
      '.slim-cv-record-head:focus-visible { outline: 1px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -1px; }',
      '.slim-cv-record-main { flex: 1; min-width: 0; }',
      '.slim-cv-record-top { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; }',
      '.slim-cv-turn { font: var(--dsw-font-s-strong-14); color: var(--dsw-alias-label-primary); }',
      '.slim-cv-kind { display: inline-flex; align-items: center; padding: 1px 7px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 999px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xxs-12); white-space: nowrap; }',
      '.slim-cv-kind[data-kind="active"] { color: var(--dsw-alias-brand-primary); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 30%, transparent); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, transparent); }',
      '.slim-cv-metrics { display: flex; flex-wrap: wrap; gap: 4px 14px; margin-top: 6px; color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xxs-12); }',
      '.slim-cv-metric { display: inline-flex; align-items: baseline; gap: 4px; white-space: nowrap; }',
      '.slim-cv-metric-label { color: var(--dsw-alias-label-tertiary); }',
      '.slim-cv-chevron { flex: none; width: 16px; height: 16px; color: var(--dsw-alias-label-tertiary); transition: transform 120ms ease; }',
      '.slim-cv-record-head[aria-expanded="true"] .slim-cv-chevron { transform: rotate(180deg); }',
      '.slim-cv-record-body { display: flex; flex-direction: column; gap: 14px; padding: 14px 16px 16px; border-top: 0.5px solid var(--dsw-alias-border-l1); }',
      '.slim-cv-details { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px 18px; }',
      '.slim-cv-detail-label { margin-bottom: 2px; color: var(--dsw-alias-label-tertiary); font: var(--dsw-font-xxs-12); }',
      '.slim-cv-detail-value { color: var(--dsw-alias-label-primary); font: var(--dsw-font-s-14); overflow-wrap: anywhere; }',
      '.slim-cv-status { position: relative; overflow: hidden; display: inline-flex; align-items: center; gap: 5px; padding: 1px 8px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 999px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xxs-12); white-space: nowrap; }',
      '.slim-cv-status-dot { width: 6px; height: 6px; flex: none; border-radius: 50%; background: currentColor; }',
      '.slim-cv-status-spinner { width: 10px; height: 10px; flex: none; box-sizing: border-box; border: 1.5px solid color-mix(in srgb, currentColor 28%, transparent); border-top-color: currentColor; border-radius: 50%; animation: slim-cv-spin 850ms linear infinite; }',
      '.slim-cv-status[data-status="compressing"]::after, .slim-cv-status[data-status="waiting"]::after, .slim-cv-status[data-status="retrying"]::after { content: ""; position: absolute; inset: 0; pointer-events: none; background: linear-gradient(105deg, transparent 20%, color-mix(in srgb, currentColor 14%, transparent) 50%, transparent 80%); transform: translateX(-100%); animation: slim-shimmer 2.1s ease-in-out infinite; }',
      '@keyframes slim-shimmer { 0% { transform: translateX(-100%); } 100% { transform: translateX(100%); } }',
      '.slim-cv-status[data-status="success"] { color: var(--dsw-alias-state-success-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 30%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 8%, transparent); }',
      '.slim-cv-status[data-status="failed"] { color: var(--dsw-alias-state-error-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent); }',
      '.slim-cv-status[data-status="retrying"] { color: var(--dsw-alias-state-warn-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 30%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, transparent); }',
      '.slim-cv-status[data-status="compressing"] { color: var(--dsw-alias-brand-primary); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 30%, transparent); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, transparent); }',
      '.slim-cv-status[data-status="waiting"] { color: var(--dsw-alias-label-secondary); }',
      '.slim-cv-status[data-status="cancelled"], .slim-cv-status[data-status="interrupted"] { color: var(--dsw-alias-label-tertiary); }',
      '.slim-cv-status[data-status="compressing"] .slim-cv-status-dot { animation: slim-cv-pulse 900ms ease-in-out infinite; }',
      '@keyframes slim-cv-pulse { 50% { opacity: 0.35; } }',
      '.slim-cv-load-more { display: flex; justify-content: center; margin-top: 12px; }',
      '.slim-cv-notice { margin: 0; color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xxs-12); }',
      '@media (max-width: 720px) { .slim-compression-page { padding: 16px 12px calc(var(--dsh-composer-height, 152px) + 28px); } .slim-cv-current-card { padding: 12px; } .slim-cv-memory-box { padding: 12px; } .slim-cv-record-head { padding: 10px 12px; } .slim-cv-record-body { padding: 12px; } }',
      '@media (prefers-reduced-motion: reduce) { .slim-cv-spinner, .slim-cv-status-spinner, .slim-cv-status[data-status="compressing"] .slim-cv-status-dot, .slim-cv-status[data-status="compressing"]::after, .slim-cv-status[data-status="waiting"]::after, .slim-cv-status[data-status="retrying"]::after, .slim-cv-copy-btn[data-copy-state="copied"] .slim-cv-copy-icon { animation: none; } .slim-cv-status[data-status="compressing"]::after, .slim-cv-status[data-status="waiting"]::after, .slim-cv-status[data-status="retrying"]::after { opacity: 0; } .slim-cv-chevron, .slim-cv-button, .slim-cv-copy-icon { transition: none; } }',
    ].join('\n')

    const WAIT_STYLES = [
      '.slim-wait-bar { position: relative; overflow: hidden; display: inline-flex; align-items: center; gap: 6px; max-width: 100%; padding: 2px 10px 2px 8px; border-radius: 999px; border: 0.5px solid color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 26%, transparent); background: color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 8%, transparent); color: var(--dsw-alias-label-secondary, currentColor); font-size: 12px; line-height: 1.5; }',
      '.slim-wait-bar::after { content: ""; position: absolute; inset: 0; pointer-events: none; background: linear-gradient(105deg, transparent 20%, color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 16%, transparent) 50%, transparent 80%); transform: translateX(-100%); animation: slim-wait-shimmer 2.2s ease-in-out infinite; }',
      '.slim-wait-spinner { width: 11px; height: 11px; flex: none; box-sizing: border-box; border: 1.5px solid color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 28%, transparent); border-top-color: var(--dsw-alias-brand-primary, currentColor); border-radius: 50%; animation: slim-wait-spin 850ms linear infinite; }',
      '.slim-wait-text { position: relative; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }',
      '@keyframes slim-wait-spin { to { transform: rotate(360deg); } }',
      '@keyframes slim-wait-shimmer { 0% { transform: translateX(-100%); } 100% { transform: translateX(100%); } }',
      '@media (prefers-reduced-motion: reduce) { .slim-wait-bar::after, .slim-wait-spinner { animation: none; } .slim-wait-bar::after { opacity: 0; } }',
    ].join('\n')

    const SETTINGS_STYLES = [
      '.slim-settings { display: flex; flex-direction: column; gap: 20px; color: var(--dsw-alias-label-primary); max-width: 680px; }',
      '.slim-settings-header { margin: 0; }',
      '.slim-settings-title { margin: 0; font: var(--dsw-font-m-18); color: var(--dsw-alias-label-primary); }',
      '.slim-settings-subtitle { margin: 4px 0 0; font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-secondary); line-height: 1.6; }',
      '.slim-settings-group { display: flex; flex-direction: column; gap: 8px; }',
      '.slim-settings-group-title { margin: 0; font: var(--dsw-font-s-strong-14); color: var(--dsw-alias-label-primary); }',
      '.slim-settings-card { box-sizing: border-box; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); overflow: hidden; }',
      '.slim-settings-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 14px 16px; }',
      '.slim-settings-row + .slim-settings-row { border-top: 0.5px solid var(--dsw-alias-border-l1); }',
      '.slim-settings-row-text { flex: 1; min-width: 0; }',
      '.slim-settings-row-label { font: var(--dsw-font-s-14); font-weight: 500; color: var(--dsw-alias-label-primary); }',
      '.slim-settings-row-desc { margin-top: 3px; font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-secondary); line-height: 1.55; }',
      '.slim-settings-hint { margin: 0; padding: 0 2px; font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); line-height: 1.6; }',
      '.slim-settings-error { box-sizing: border-box; padding: 8px 12px; border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, transparent); border-radius: var(--dsw-radius-sm); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent); color: var(--dsw-alias-state-error-primary); font: var(--dsw-font-xxs-12); }',
      '.slim-switch { position: relative; flex: none; width: 40px; height: 22px; padding: 0; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 999px; background: var(--dsw-alias-border-l3, var(--dsw-alias-bg-layer-3, color-mix(in srgb, var(--dsw-alias-label-tertiary, #888) 28%, transparent))); cursor: pointer; transition: background-color 220ms cubic-bezier(0.22, 1, 0.36, 1), border-color 220ms ease, box-shadow 180ms ease; }',
      '.slim-switch[aria-checked="true"] { background: var(--dsw-alias-brand-primary); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 80%, transparent); }',
      '.slim-switch:focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary)); outline-offset: 2px; }',
      '.slim-switch:disabled { opacity: 0.55; cursor: not-allowed; }',
      '.slim-switch-thumb { position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 999px; background: var(--dsw-alias-switch-thumb, #ffffff); box-shadow: 0 1px 2px rgba(0, 0, 0, 0.22); transition: transform 240ms cubic-bezier(0.34, 1.45, 0.64, 1), background-color 200ms ease, width 140ms ease, left 140ms ease; }',
      '.slim-switch[aria-checked="true"] .slim-switch-thumb { transform: translateX(18px); background: var(--dsw-alias-label-primary-foreground, #ffffff); }',
      '.slim-switch:not(:disabled):active .slim-switch-thumb { width: 19px; }',
      '.slim-switch[aria-checked="true"]:not(:disabled):active .slim-switch-thumb { transform: translateX(15px); }',
      '@media (prefers-reduced-motion: reduce) { .slim-switch, .slim-switch-thumb { transition: none; } }',
    ].join('\n')

    const ZH = {
      'view.compression': '压缩',
      'page.title': '压缩记忆',
      'page.subtitle': '查看当前会话的历史摘要、自动压缩记忆，以及每次压缩的执行情况。',
      'compaction.title': '历史摘要（主动压缩）',
      'compaction.emptyTitle': '尚未执行主动压缩',
      'compaction.emptyBody': '输入 /compact 可将已积累的历史对话整合为固定历史摘要，释放上下文空间。',
      'current.title': '自动压缩记忆',
      'current.covers': '覆盖至第 {turn} 轮',
      'current.updated': '更新于 {time}',
      'current.chars': '{count} 字符',
      'current.emptyTitle': '还没有自动压缩记忆',
      'current.emptyBody': '完成一轮对话后，Slim 会自动压缩并在这里显示当前使用的工作记忆。',
      'current.emptyAfterCompactionTitle': '主动压缩后暂无新的自动记忆',
      'current.emptyAfterCompactionBody': '上述历史摘要已覆盖至第 {turn} 轮；下一轮对话结束后将从头累积新的自动压缩记忆。',
      'copy.action': '复制',
      'copy.copied': '已复制',
      'copy.failed': '复制失败',
      'records.title': '压缩记录',
      'records.count': '共 {count} 条',
      'records.emptyTitle': '还没有压缩记录',
      'records.emptyBody': '每次压缩完成后会在这里留下记录；旧会话不会补生成历史数据。',
      'records.loading': '正在读取压缩记录…',
      'records.error': '读取失败，正在自动重试。',
      'records.loadMore': '加载更多（剩余 {count} 条）',
      'records.nonSlimTitle': '当前会话未使用 Slim 预设',
      'records.nonSlimBody': 'Slim 的压缩记录仅适用于 Slim 会话。',
      'status.waiting': '等待中',
      'status.compressing': '压缩中',
      'status.retrying': '重试中',
      'status.success': '成功',
      'status.failed': '失败',
      'status.cancelled': '已取消',
      'status.interrupted': '已中断',
      'kind.auto': '自动记忆',
      'kind.active': '主动摘要',
      'metric.duration': '耗时',
      'metric.input': '输入',
      'metric.output': '输出',
      'metric.retries': '重试',
      'metric.chars': '字符',
      'metric.times': '{count} 次',
      'duration.ms': '{value} 毫秒',
      'duration.seconds': '{value} 秒',
      'duration.minutes': '{value} 分钟',
      'record.turn': '第 {turn} 轮',
      'record.toggleExpand': '展开第 {turn} 轮压缩记录',
      'record.toggleCollapse': '收起第 {turn} 轮压缩记录',
      'record.activeToggleExpand': '展开第 {turn} 轮主动压缩记录',
      'record.activeToggleCollapse': '收起第 {turn} 轮主动压缩记录',
      'record.statusLabel': '状态',
      'record.reasonLabel': '触发方式',
      'record.reason.turn': '本轮结束自动压缩',
      'record.reason.catchUp': '补齐未压缩轮次',
      'record.reason.manual': '手动 /compact',
      'record.reason.active': '主动压缩 /compact',
      'record.reason.unknown': '—',
      'record.attemptsLabel': '尝试次数',
      'record.retriesLabel': '重试次数',
      'record.chunkCountLabel': '分批数',
      'record.inputLabel': '输入字符',
      'record.outputLabel': '输出字符',
      'record.updatedLabel': '最近更新',
      'record.finishedLabel': '完成时间',
      'record.errorLabel': '失败原因',
      'record.lastErrorLabel': '上次失败',
      'record.lastFailure': '上次失败：{message}',
      'record.memoryTitle': '第 {turn} 轮完成后的完整记忆',
      'record.activeSummaryTitle': '截至第 {turn} 轮的历史摘要',
      'record.memoryLoading': '正在读取完整记忆…',
      'record.memoryMissing': '没有找到这一轮保存的完整记忆。',
      'record.memoryEmpty': '这一轮尚未生成可查看的完整记忆。',
      'record.memoryError': '完整记忆读取失败。',
      'record.noMemory': '这一轮尚未成功压缩，暂无完整记忆。',
      'record.failedImpactWithMemory': '这一轮压缩未完成，暂无本轮完整记忆。当前有效记忆仍覆盖至第 {turn} 轮，原始对话记录已完整保留，不影响继续正常对话。',
      'record.failedImpactEmpty': '这一轮压缩未完成，当前尚无已提交的有效记忆。原始对话记录已完整保留，不影响继续正常对话。',
      'record.activeFailedImpact': '本次主动压缩未完成，原有历史摘要、自动记忆与原始对话记录均已保留，不影响继续正常对话。',
      'notice.autoFailedWithMemory': '第 {turn} 轮自动压缩失败（{reason}）。记忆覆盖至第 {covered} 轮，原文已保留。',
      'notice.autoFailedEmpty': '第 {turn} 轮自动压缩失败（{reason}）。尚无可用记忆，原文已保留。',
      'notice.contextLimit': '上下文过长，可尝试 /compact',
      'notice.outputLimit': '模型输出被截断',
      'notice.dismiss': '知道了',
      'live.now': '实时',
      'live.saved': '已保存',
      'error.unknown': '读取失败',
      'settings.nav': 'Slim',
      'settings.title': 'Slim 设置',
      'settings.subtitle': '管理新建会话的 Slim 预设显示与自动压缩时机。',
      'settings.presetsTitle': '新建会话预设',
      'settings.presetPtcLabel': 'slim-ptc',
      'settings.presetPtcDesc': '在新建会话的预设列表中显示 slim-ptc（代码工具编排模式）。',
      'settings.presetStandardLabel': 'slim-标准',
      'settings.presetStandardDesc': '在新建会话的预设列表中显示 slim-标准（直接工具调用模式）。',
      'settings.presetsHint': '关闭某个预设后仅在新建会话的预设列表中隐藏它，已创建的旧会话不受影响（记忆、历史回查与压缩页仍正常使用）。若当前软件默认预设正是已隐藏的 Slim 预设，未指定预设的新建会话仍会使用它，请在软件预设设置中另选默认预设。若当前已打开空白会话的预设列表未刷新，请新建会话或重启软件。',
      'settings.compressionTitle': '自动压缩策略',
      'settings.delayLabel': '延迟一轮再压缩',
      'settings.delayDesc': '开启后，始终多保留最近 1 个已结束有效轮次的完整工具过程，直到下一有效轮次结束后再后台压缩它。手动执行 /compact 不受影响。',
      'settings.loading': '正在读取 Slim 设置…',
      'settings.loadError': '读取 Slim 设置失败，当前显示默认值。',
      'settings.saveError': '保存 Slim 设置失败，请稍后重试。',
    }

    const EN = {
      'view.compression': 'Compression',
      'page.title': 'Compression memory',
      'page.subtitle': 'Inspect this session’s historical summary, automatic compression memory, and compression history.',
      'compaction.title': 'Historical summary (active /compact)',
      'compaction.emptyTitle': 'No historical summary yet',
      'compaction.emptyBody': 'Run /compact to consolidate accumulated history into a fixed historical summary and free context space.',
      'current.title': 'Automatic compression memory',
      'current.covers': 'Covers through turn {turn}',
      'current.updated': 'Updated {time}',
      'current.chars': '{count} characters',
      'current.emptyTitle': 'No automatic compression memory yet',
      'current.emptyBody': 'After a round completes, Slim compresses it automatically and shows the current working memory here.',
      'current.emptyAfterCompactionTitle': 'No new automatic memory since active compaction',
      'current.emptyAfterCompactionBody': 'The historical summary above covers through turn {turn}. Fresh working memory will accumulate starting next turn.',
      'copy.action': 'Copy',
      'copy.copied': 'Copied',
      'copy.failed': 'Copy failed',
      'records.title': 'Compression history',
      'records.count': '{count} records',
      'records.emptyTitle': 'No compression history yet',
      'records.emptyBody': 'Each completed compression will appear here. Older sessions do not backfill history.',
      'records.loading': 'Loading compression history…',
      'records.error': 'Could not load history. Retrying automatically.',
      'records.loadMore': 'Load more ({count} remaining)',
      'records.nonSlimTitle': 'This session does not use the Slim preset',
      'records.nonSlimBody': 'Slim compression history applies only to Slim sessions.',
      'status.waiting': 'Waiting',
      'status.compressing': 'Compressing',
      'status.retrying': 'Retrying',
      'status.success': 'Succeeded',
      'status.failed': 'Failed',
      'status.cancelled': 'Cancelled',
      'status.interrupted': 'Interrupted',
      'kind.auto': 'Auto memory',
      'kind.active': 'Historical summary',
      'metric.duration': 'Duration',
      'metric.input': 'Input',
      'metric.output': 'Output',
      'metric.retries': 'Retries',
      'metric.chars': 'chars',
      'metric.times': '{count}×',
      'duration.ms': '{value} ms',
      'duration.seconds': '{value} s',
      'duration.minutes': '{value} min',
      'record.turn': 'Turn {turn}',
      'record.toggleExpand': 'Expand compression record for turn {turn}',
      'record.toggleCollapse': 'Collapse compression record for turn {turn}',
      'record.activeToggleExpand': 'Expand active compaction record for turn {turn}',
      'record.activeToggleCollapse': 'Collapse active compaction record for turn {turn}',
      'record.statusLabel': 'Status',
      'record.reasonLabel': 'Triggered by',
      'record.reason.turn': 'Automatic compression after the turn',
      'record.reason.catchUp': 'Catch-up for an uncompressed round',
      'record.reason.manual': 'Manual /compact',
      'record.reason.active': 'Active compaction /compact',
      'record.reason.unknown': '—',
      'record.attemptsLabel': 'Attempts',
      'record.retriesLabel': 'Retries',
      'record.chunkCountLabel': 'Batches',
      'record.inputLabel': 'Input characters',
      'record.outputLabel': 'Output characters',
      'record.updatedLabel': 'Last updated',
      'record.finishedLabel': 'Finished',
      'record.errorLabel': 'Failure reason',
      'record.lastErrorLabel': 'Previous failure',
      'record.lastFailure': 'Last failure: {message}',
      'record.memoryTitle': 'Full memory after turn {turn}',
      'record.activeSummaryTitle': 'Historical summary through turn {turn}',
      'record.memoryLoading': 'Loading full memory…',
      'record.memoryMissing': 'No saved full memory was found for this turn.',
      'record.memoryEmpty': 'This turn has not produced a viewable full memory yet.',
      'record.memoryError': 'Could not load the full memory.',
      'record.noMemory': 'This turn has not succeeded yet, so there is no full memory.',
      'record.failedImpactWithMemory': 'This turn did not finish compressing, so it has no full memory. Current valid memory still covers through turn {turn}, verbatim conversation records remain intact, and normal chat is unaffected.',
      'record.failedImpactEmpty': 'This turn did not finish compressing and no valid memory is committed yet. Verbatim conversation records remain intact and normal chat is unaffected.',
      'record.activeFailedImpact': 'Active compaction did not complete. Existing historical summary, automatic memory, and verbatim history remain intact.',
      'notice.autoFailedWithMemory': 'Turn {turn} auto-compression failed ({reason}). Valid memory still covers through turn {covered}; raw history is intact. See the Compression tab for details.',
      'notice.autoFailedEmpty': 'Turn {turn} auto-compression failed ({reason}). No memory committed yet; raw history is intact. See the Compression tab for details.',
      'notice.contextLimit': 'context too long, try /compact',
      'notice.outputLimit': 'model output was truncated',
      'notice.dismiss': 'Dismiss',
      'live.now': 'Live',
      'live.saved': 'Saved',
      'error.unknown': 'Could not load',
      'settings.nav': 'Slim',
      'settings.title': 'Slim settings',
      'settings.subtitle': 'Manage Slim preset visibility for new sessions and automatic compression timing.',
      'settings.presetsTitle': 'New-session presets',
      'settings.presetPtcLabel': 'slim-ptc',
      'settings.presetPtcDesc': 'Show slim-ptc (code-orchestrated tool mode) in the new-session preset list.',
      'settings.presetStandardLabel': 'slim-标准',
      'settings.presetStandardDesc': 'Show slim-标准 (direct tool-calling mode) in the new-session preset list.',
      'settings.presetsHint': 'Turning off a preset only hides it from the new-session preset list. Existing sessions continue to work normally (memory, history lookup, and the Compression tab are unaffected). If a hidden Slim preset is still your default preset, new sessions created without choosing a preset will keep using it—select another default preset in app preset settings. Open a new session or restart if an already-open blank session picker has not refreshed.',
      'settings.compressionTitle': 'Automatic compression',
      'settings.delayLabel': 'Delay compression by one turn',
      'settings.delayDesc': 'Keep the most recent completed effective turn intact in full until the next effective turn finishes, then compress it in the background. Manual /compact is unaffected.',
      'settings.loading': 'Loading Slim settings…',
      'settings.loadError': 'Could not load Slim settings; showing defaults.',
      'settings.saveError': 'Could not save Slim settings. Please try again.',
    }

    function errorText(error) {
      if (error && typeof error.message === 'string' && error.message.length > 0) return error.message
      return String(error || '')
    }

    function formatNumber(value) {
      return Number.isFinite(value) ? Number(value).toLocaleString() : '—'
    }

    function formatDateTime(value) {
      if (!Number.isFinite(value) || value <= 0) return '—'
      try { return new Date(value).toLocaleString() } catch { return new Date(value).toISOString() }
    }

    function formatDuration(ms, t) {
      if (!Number.isFinite(ms) || ms < 0) return '—'
      if (ms < 1000) return t('duration.ms', { value: Math.round(ms) })
      if (ms < 60000) return t('duration.seconds', { value: (ms / 1000).toFixed(ms < 10000 ? 1 : 0) })
      return t('duration.minutes', { value: (ms / 60000).toFixed(1) })
    }

    function elapsedOf(record, now) {
      if (!record) return 0
      const base = Number.isFinite(record.durationMs) ? record.durationMs : 0
      if (record.status === 'compressing' && Number.isFinite(record.activeStartedAt)) {
        return base + Math.max(0, now - record.activeStartedAt)
      }
      return base
    }

    function recordKind(record) {
      return record?.kind === 'active' || record?.reason === 'active' ? 'active' : 'auto'
    }

    function recordKey(record) {
      return recordKind(record) === 'active' ? 'active:' + record.seq : String(record.seq)
    }

    function reasonLabel(record, t) {
      if (record.reason === 'turn') return t('record.reason.turn')
      if (record.reason === 'catch-up') return t('record.reason.catchUp')
      if (record.reason === 'active') return t('record.reason.active')
      if (record.reason === 'manual') return t('record.reason.manual')
      return t('record.reason.unknown')
    }

    async function copyText(text) {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(text)
          return true
        }
      } catch {
        // Fall through to the selection-based copy path.
      }
      try {
        if (typeof document === 'undefined') return false
        const area = document.createElement('textarea')
        area.value = text
        area.setAttribute('readonly', '')
        area.style.position = 'fixed'
        area.style.top = '-1000px'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        const ok = document.execCommand('copy')
        area.remove()
        return ok
      } catch {
        return false
      }
    }

    function CopyIcon({ copied }) {
      if (copied) {
        return h('svg', { className: 'slim-cv-copy-icon', viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
          h('path', { d: 'M3.2 8.4l3.1 3.1 6.5-6.6', stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        )
      }
      return h('svg', { className: 'slim-cv-copy-icon', viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('rect', { x: 5.5, y: 5.5, width: 7.5, height: 7.5, rx: 1.5, stroke: 'currentColor', strokeWidth: 1.3 }),
        h('path', { d: 'M10.5 5.5V4a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }),
      )
    }

    function CopyButton({ text, t }) {
      const [state, setState] = React.useState('idle')
      const timer = React.useRef(null)
      React.useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])
      async function onClick() {
        const ok = await copyText(text)
        setState(ok ? 'copied' : 'failed')
        if (timer.current) clearTimeout(timer.current)
        timer.current = setTimeout(() => { setState('idle') }, 1800)
      }
      const label = state === 'copied' ? t('copy.copied') : state === 'failed' ? t('copy.failed') : t('copy.action')
      return h('span', { className: 'slim-cv-copy-wrap' },
        h('button', {
          type: 'button',
          className: 'slim-cv-button slim-cv-copy-btn',
          'data-copy-state': state,
          onClick,
          title: label,
        },
        h(CopyIcon, { copied: state === 'copied' }),
        h('span', null, label)),
        h('span', { className: 'slim-cv-sr-only', 'aria-live': 'polite' }, state === 'copied' ? t('copy.copied') : ''),
      )
    }

    function StatusPill({ status, t }) {
      const spinning = status === 'compressing' || status === 'retrying'
      return h('span', { className: 'slim-cv-status', 'data-status': status },
        h('span', { className: spinning ? 'slim-cv-status-spinner' : 'slim-cv-status-dot', 'aria-hidden': 'true' }),
        t('status.' + status),
      )
    }

    function KindBadge({ kind, t }) {
      const normalized = kind === 'active' ? 'active' : 'auto'
      return h('span', { className: 'slim-cv-kind', 'data-kind': normalized }, t('kind.' + normalized))
    }

    function Chevron() {
      return h('svg', { className: 'slim-cv-chevron', viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: 'M4 6l4 4 4-4', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      )
    }

    function EmptyState({ title, body }) {
      return h('div', { className: 'slim-cv-empty' },
        h('p', { className: 'slim-cv-empty-title' }, title),
        h('p', { className: 'slim-cv-empty-body' }, body),
      )
    }

    function LoadingLine({ label }) {
      return h('div', { className: 'slim-cv-loading', role: 'status' },
        h('span', { className: 'slim-cv-spinner', 'aria-hidden': 'true' }),
        h('span', null, label),
      )
    }

    function Metric({ label, value }) {
      return h('span', { className: 'slim-cv-metric' },
        h('span', { className: 'slim-cv-metric-label' }, label),
        h('span', null, value),
      )
    }

    function Detail({ label, value }) {
      return h('div', null,
        h('div', { className: 'slim-cv-detail-label' }, label),
        h('div', { className: 'slim-cv-detail-value' }, value),
      )
    }

    function readDismissedLocal(sessionId) {
      try {
        const raw = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('slim:dismissed:' + sessionId) : null
        return raw ? new Set(JSON.parse(raw)) : new Set()
      } catch {
        return new Set()
      }
    }

    function writeDismissedLocal(sessionId, set) {
      try {
        if (typeof sessionStorage !== 'undefined') {
          sessionStorage.setItem('slim:dismissed:' + sessionId, JSON.stringify([...set].slice(-50)))
        }
      } catch {
        // Ignore storage restrictions.
      }
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), 'dsh-slim: compression view locale')
      const t = ctx.locale.bind(NS)

      function WaitNotice({ sessionId, useSession, useProjection }) {
        const running = useSession(session => session.running)
        const preset = useProjection('agentPreset')
        const latest = useProjection('turnOutline')?.at(-1)
        // DSH opens the turn before pre-step, then publishes its prompt when
        // pre-step returns. Confirm the actual wait with the host before showing it.
        const turn = running && isSlimPreset(preset) && latest?.prompt === '' ? latest.turn : null
        const [visible, setVisible] = React.useState(null)
        React.useEffect(() => {
          setVisible(null)
          if (!sessionId || !turn || turn < 2) return
          const controller = new AbortController()
          const { signal } = controller
          let timer
          let checks = 0
          async function check() {
            try {
              const result = await ctx.connection.rpc.call('/dsh-slim', 'waiting', { sessionId, turn }, signal)
              if (signal.aborted) return
              const waiting = result.ok && result.value === true
              setVisible(waiting ? { sessionId, turn } : null)
              if (waiting || ++checks < 3) timer = setTimeout(check, 600)
            } catch {
              if (!signal.aborted) setVisible(null)
            }
          }
          timer = setTimeout(check, 350)
          return () => {
            controller.abort()
            clearTimeout(timer)
          }
        }, [sessionId, turn])
        if (visible?.sessionId !== sessionId || visible?.turn !== turn) return null
        return h('span', {
          role: 'status', title: WAIT_LABEL, className: 'slim-wait-bar',
        },
        h('style', null, WAIT_STYLES),
        h('span', { className: 'slim-wait-spinner', 'aria-hidden': 'true' }),
        h('span', { className: 'slim-wait-text' }, WAIT_LABEL))
      }

      // One-time conversation UI notice when automatic compression finally fails.
      function FailureNotice({ sessionId, useSession, useProjection }) {
        const running = useSession(session => session.running)
        const preset = useProjection('agentPreset')
        const isSlim = !preset || isSlimPreset(preset)
        const [notice, setNotice] = React.useState(null)
        const dismissedRef = React.useRef({ sessionId: null, ids: new Set() })
        if (dismissedRef.current.sessionId !== sessionId) {
          dismissedRef.current = { sessionId, ids: sessionId ? readDismissedLocal(sessionId) : new Set() }
        }

        React.useEffect(() => {
          setNotice(null)
          if (!sessionId || !isSlim) return undefined
          const controller = new AbortController()
          const { signal } = controller
          let stopped = false
          let timer = null

          async function poll() {
            try {
              const result = await ctx.connection.rpc.call('/dsh-slim', 'compressionNotice', { sessionId }, signal)
              if (stopped || signal.aborted) return
              const next = result?.ok ? result.value?.notice ?? null : null
              if (next && dismissedRef.current.ids.has(next.id)) {
                setNotice(null)
              } else {
                setNotice(next)
              }
            } catch {
              // Ignore transient polling errors.
            } finally {
              if (!stopped) timer = setTimeout(poll, running ? 2000 : 4000)
            }
          }
          void poll()
          return () => {
            stopped = true
            if (timer) clearTimeout(timer)
            controller.abort()
          }
        }, [sessionId, isSlim, running])

        if (!notice || !isSlim) return null

        function dismiss() {
          const id = notice.id
          dismissedRef.current.ids.add(id)
          writeDismissedLocal(sessionId, dismissedRef.current.ids)
          setNotice(null)
          void ctx.connection.rpc.call('/dsh-slim', 'dismissCompressionNotice', { sessionId, id }).catch(() => {})
        }

        const reason = notice.errorCode === 'CONTEXT_WINDOW_EXCEEDED' ? t('notice.contextLimit')
          : notice.errorCode === 'MAX_TOKENS' ? t('notice.outputLimit')
            : notice.errorMessage || notice.errorCode
        const text = t(notice.coveredThroughTurn ? 'notice.autoFailedWithMemory' : 'notice.autoFailedEmpty',
          { turn: notice.turn, reason, covered: notice.coveredThroughTurn })

        return h('span', {
          role: 'alert',
          title: text,
          style: {
            display: 'inline-flex', alignItems: 'center', gap: 8, maxWidth: '100%',
            padding: '3px 8px', borderRadius: 6, fontSize: 12,
            color: 'var(--dsw-alias-state-error-primary, #c62828)',
            background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #c62828) 8%, transparent)',
            border: '0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary, #c62828) 30%, transparent)',
          },
        },
        h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, text),
        h('button', {
          type: 'button',
          'aria-label': t('notice.dismiss'),
          onClick: dismiss,
          style: {
            flex: 'none', padding: '1px 6px', fontSize: 11, cursor: 'pointer',
            borderRadius: 4, border: '0.5px solid currentColor', background: 'transparent', color: 'inherit',
          },
        }, t('notice.dismiss')))
      }

      // A row sequence can be reused after withdrawal and regeneration.
      // A numeric presentation revision alone is not a content identity.
      const recordVersion = row => (row.historyDigest ? row.historyDigest + ':' + row.revision : row.revision) + ':' + recordKind(row)

      function CompressionView({ sessionId, useSession, useProjection, t }) {
        const preset = useProjection('agentPreset')
        const nonSlim = typeof preset === 'string' && preset.length > 0 && !isSlimPreset(preset)
        const running = useSession(snapshot => snapshot.running)
        const runningRef = React.useRef(false)
        runningRef.current = running
        const lifecycleRef = React.useRef(null)
        const [state, setState] = React.useState({
          sessionId: null, loading: true, error: null, overview: null, current: null, compaction: null, records: [],
        })
        const [expanded, setExpanded] = React.useState(() => new Set())
        const [summaries, setSummaries] = React.useState({})
        const [visibleCount, setVisibleCount] = React.useState(PAGE_SIZE)
        const [now, setNow] = React.useState(Date.now())

        React.useEffect(() => {
          setState({ sessionId, loading: true, error: null, overview: null, current: null, compaction: null, records: [] })
          setExpanded(new Set())
          setSummaries({})
          setVisibleCount(PAGE_SIZE)
          setNow(Date.now())
          if (nonSlim) return undefined
          const controller = new AbortController()
          lifecycleRef.current = controller
          let stopped = false
          let timer = null
          let active = false
          let lastHistory = -1
          let lastCurrent = -1

          async function call(method, payload) {
            return ctx.connection.rpc.call('/dsh-slim', method, payload, controller.signal)
          }

          async function refresh() {
            try {
              const overviewResult = await call('compressionOverview', { sessionId })
              if (stopped) return
              if (!overviewResult?.ok) throw new Error(overviewResult?.error?.message || t('error.unknown'))
              const overview = overviewResult.value
              active = overview.active === true
              const historyChanged = lastHistory !== overview.revision
              const memoryChanged = lastCurrent !== overview.currentRevision
              // Don't keep displaying a retired value while its replacement
              // RPC is pending or failing. Only discard the changed section.
              if ((lastHistory !== -1 && historyChanged) || (lastCurrent !== -1 && memoryChanged)) {
                setState(previous => previous.sessionId !== sessionId ? previous : {
                  ...previous, ...(historyChanged ? { records: [] } : {}),
                  ...(memoryChanged ? { current: null, compaction: null } : {}),
                })
              }
              let records
              let nextHistory = lastHistory
              if (historyChanged) {
                const recordsResult = await call('compressionRecords', { sessionId })
                if (stopped) return
                if (!recordsResult?.ok) throw new Error(recordsResult?.error?.message || t('error.unknown'))
                records = recordsResult.value.records
                nextHistory = recordsResult.value.revision
                const wanted = new Map(records.filter(row => row.status === 'success').map(row => [recordKey(row), recordVersion(row)]))
                setSummaries(previous => Object.fromEntries(Object.entries(previous)
                  .filter(([key, cache]) => wanted.get(key) === cache.revision)))
              }
              let current
              let compaction
              let nextCurrent = lastCurrent
              if (memoryChanged) {
                const currentResult = await call('compressionCurrent', { sessionId })
                if (stopped) return
                if (!currentResult?.ok) throw new Error(currentResult?.error?.message || t('error.unknown'))
                current = currentResult.value.memory ?? null
                compaction = currentResult.value.compaction ?? null
                nextCurrent = currentResult.value.revision
              }
              if (stopped) return
              setState(previous => {
                if (previous.sessionId !== sessionId) return previous
                const next = { ...previous, loading: false, error: null, overview }
                if (records !== undefined) next.records = records
                if (current !== undefined) next.current = current
                if (compaction !== undefined) next.compaction = compaction
                return next
              })
              // Advance cursors only for a complete refresh. If the current
              // memory read fails, the fetched list hasn't been published yet.
              lastHistory = nextHistory
              lastCurrent = nextCurrent
            } catch (error) {
              if (stopped || controller.signal.aborted) return
              setState(previous => previous.sessionId === sessionId
                ? { ...previous, loading: false, error: errorText(error) }
                : previous)
            } finally {
              if (!stopped) {
                timer = setTimeout(refresh, active ? 600 : runningRef.current ? 900 : 2000)
              }
            }
          }

          void refresh()
          return () => {
            stopped = true
            if (timer) clearTimeout(timer)
            controller.abort()
            if (lifecycleRef.current === controller) lifecycleRef.current = null
          }
        }, [sessionId, nonSlim])

        const ready = state.sessionId === sessionId
        const records = ready ? state.records : []
        const current = ready ? state.current : null
        const compaction = ready ? state.compaction : null
        const overview = ready ? state.overview : null
        const hasActive = records.some(record => ACTIVE_STATUSES.has(record.status))

        React.useEffect(() => {
          if (!hasActive) return undefined
          setNow(Date.now())
          const timer = setInterval(() => setNow(Date.now()), 250)
          return () => clearInterval(timer)
        }, [hasActive, sessionId])

        async function loadSummary(record) {
          const signal = lifecycleRef.current?.signal
          if (!signal || signal.aborted) return
          const key = recordKey(record)
          const kind = recordKind(record)
          setSummaries(previous => ({
            ...previous,
            [key]: { status: 'loading', revision: recordVersion(record) },
          }))
          try {
            const payload = kind === 'active'
              ? { sessionId, seq: record.seq, kind: 'active' }
              : { sessionId, seq: record.seq }
            const result = await ctx.connection.rpc.call('/dsh-slim', 'compressionSummary', payload, signal)
            if (signal.aborted) return
            if (!result?.ok) throw new Error(result?.error?.message || t('record.memoryError'))
            const text = result.value?.summary
            setSummaries(previous => {
              if (previous[key]?.revision !== recordVersion(record)) return previous
              return {
                ...previous,
                [key]: text == null
                  ? { status: 'missing', revision: recordVersion(record) }
                  : { status: 'ready', revision: recordVersion(record), text },
              }
            })
          } catch (error) {
            if (signal.aborted) return
            setSummaries(previous => previous[key]?.revision === recordVersion(record)
              ? { ...previous, [key]: { status: 'error', revision: recordVersion(record), message: errorText(error) } }
              : previous)
          }
        }

        React.useEffect(() => {
          if (!ready) return
          for (const key of expanded) {
            const record = records.find(item => recordKey(item) === key)
            if (!record || record.status !== 'success') continue
            const cached = summaries[key]
            if (cached && cached.revision === recordVersion(record)) continue
            void loadSummary(record)
          }
        }, [expanded, records, summaries, ready, sessionId])

        function toggle(record) {
          const key = recordKey(record)
          if (!expanded.has(key)) {
            // A failed read stays visible until the user reopens this row.
            setSummaries(previous => {
              if (previous[key]?.status !== 'error') return previous
              const next = { ...previous }
              delete next[key]
              return next
            })
          }
          setExpanded(previous => {
            const next = new Set(previous)
            if (next.has(key)) next.delete(key)
            else next.add(key)
            return next
          })
        }

        function renderRecordBody(record) {
          const key = recordKey(record)
          const kind = recordKind(record)
          const isActive = kind === 'active'
          const statusLabel = t('status.' + record.status)
          const retries = Math.max(0, (record.attempts || 0) - 1)
          const recovered = record.status === 'success'
          let memory = null
          if (record.status === 'success') {
            const cached = summaries[key]
            if (!cached || (cached.status === 'loading' && cached.revision !== recordVersion(record))) {
              memory = h(LoadingLine, { label: t('record.memoryLoading') })
            } else if (cached.revision !== recordVersion(record)) {
              memory = h(LoadingLine, { label: t('record.memoryLoading') })
            } else if (cached.status === 'ready') {
              memory = h('div', { className: 'slim-cv-memory-box' },
                h('div', { className: 'slim-cv-memory-text' }, cached.text),
              )
            } else if (cached.status === 'error') {
              memory = h('div', { className: 'slim-cv-error' }, cached.message || t('record.memoryError'))
            } else if (cached.status === 'missing') {
              memory = h('p', { className: 'slim-cv-notice' }, t('record.memoryMissing'))
            } else {
              memory = h(LoadingLine, { label: t('record.memoryLoading') })
            }
          } else if (record.status === 'failed') {
            let impact
            if (isActive) {
              impact = t('record.activeFailedImpact')
            } else {
              const coveredTurn = current?.coversThroughTurn ?? compaction?.coversThroughTurn
              impact = coveredTurn
                ? t('record.failedImpactWithMemory', { turn: coveredTurn })
                : t('record.failedImpactEmpty')
            }
            memory = h('p', { className: 'slim-cv-notice' }, impact)
          } else {
            memory = h('p', { className: 'slim-cv-notice' }, record.status === 'retrying'
              ? t('record.noMemory') : t('record.memoryEmpty'))
          }
          return h('div', { className: 'slim-cv-record-body' },
            h('div', { className: 'slim-cv-details' },
              h(Detail, { label: t('record.statusLabel'), value: statusLabel }),
              h(Detail, { label: t('record.reasonLabel'), value: reasonLabel(record, t) }),
              h(Detail, { label: t('record.attemptsLabel'), value: formatNumber(record.attempts) }),
              h(Detail, { label: t('record.retriesLabel'), value: formatNumber(retries) }),
              h(Detail, { label: t('record.chunkCountLabel'), value: record.chunkCount == null ? '—' : formatNumber(record.chunkCount) }),
              h(Detail, { label: t('record.inputLabel'), value: record.inputChars == null ? '—' : formatNumber(record.inputChars) }),
              h(Detail, { label: t('record.outputLabel'), value: record.outputChars == null ? '—' : formatNumber(record.outputChars) }),
              h(Detail, { label: t('record.updatedLabel'), value: formatDateTime(record.updatedAt) }),
              h(Detail, { label: t('record.finishedLabel'), value: formatDateTime(record.finishedAt) }),
            ),
            record.errorMessage ? h('div', null,
              h('div', { className: 'slim-cv-detail-label' }, t(recovered ? 'record.lastErrorLabel' : 'record.errorLabel')),
              h('div', { className: recovered ? 'slim-cv-detail-value' : 'slim-cv-error' }, record.errorMessage),
            ) : null,
            h('div', null,
              h('div', { className: 'slim-cv-memory-head' },
                h('h3', { className: 'slim-cv-memory-title' }, t(isActive ? 'record.activeSummaryTitle' : 'record.memoryTitle', { turn: record.turn })),
                record.status === 'success' && summaries[key]?.status === 'ready' && summaries[key].revision === recordVersion(record)
                  ? h(CopyButton, { text: summaries[key].text, t })
                  : null,
              ),
              memory,
            ),
          )
        }

        function renderRecord(record) {
          const key = recordKey(record)
          const kind = recordKind(record)
          const isActive = kind === 'active'
          const open = expanded.has(key)
          const duration = formatDuration(elapsedOf(record, now), t)
          const retries = Math.max(0, (record.attempts || 0) - 1)
          const showInlineError = record.errorMessage && (record.status === 'failed' || record.status === 'retrying')
          const bodyId = 'slim-cv-record-' + key.replace(':', '-')
          const expandKey = isActive ? 'record.activeToggleExpand' : 'record.toggleExpand'
          const collapseKey = isActive ? 'record.activeToggleCollapse' : 'record.toggleCollapse'
          return h('div', { className: 'slim-cv-card slim-cv-record', key },
            h('button', {
              type: 'button', className: 'slim-cv-record-head', 'aria-expanded': open,
              'aria-controls': bodyId,
              'aria-label': open ? t(collapseKey, { turn: record.turn }) : t(expandKey, { turn: record.turn }),
              onClick: () => toggle(record),
            },
            h('span', { className: 'slim-cv-record-main' },
              h('span', { className: 'slim-cv-record-top' },
                h('span', { className: 'slim-cv-turn' }, t('record.turn', { turn: record.turn })),
                h(KindBadge, { kind, t }),
                h(StatusPill, { status: record.status, t }),
              ),
              h('span', { className: 'slim-cv-metrics' },
                h(Metric, { label: t('metric.duration'), value: duration }),
                h(Metric, { label: t('metric.input'), value: record.inputChars == null ? '—' : formatNumber(record.inputChars) }),
                h(Metric, { label: t('metric.output'), value: record.outputChars == null ? '—' : formatNumber(record.outputChars) }),
                h(Metric, { label: t('metric.retries'), value: formatNumber(retries) }),
              ),
              showInlineError ? h('span', { className: 'slim-cv-error-inline', title: record.errorMessage }, t('record.lastFailure', { message: record.errorMessage })) : null,
            ),
            h(Chevron)),
            open ? h('div', { id: bodyId }, renderRecordBody(record)) : null,
          )
        }

        const visibleRecords = records.slice(0, visibleCount)
        const remaining = Math.max(0, records.length - visibleCount)

        return h('div', { className: 'slim-compression-view' },
          h('style', null, STYLES),
          h('div', { className: 'slim-compression-page' },
            h('header', { className: 'slim-cv-page-header' },
              h('h1', { className: 'slim-cv-title' }, t('page.title')),
              h('p', { className: 'slim-cv-subtitle' }, t('page.subtitle')),
            ),
            nonSlim
              ? h(EmptyState, { title: t('records.nonSlimTitle'), body: t('records.nonSlimBody') })
              : h(React.Fragment, null,
                h('section', { className: 'slim-cv-section', 'aria-labelledby': 'slim-cv-compaction-title' },
                  h('div', { className: 'slim-cv-section-head' },
                    h('h2', { className: 'slim-cv-section-title', id: 'slim-cv-compaction-title' }, t('compaction.title')),
                    compaction ? h(CopyButton, { text: compaction.summary, t }) : null,
                  ),
                  compaction
                    ? h('div', { className: 'slim-cv-card slim-cv-current-card' },
                        h('div', { className: 'slim-cv-meta' },
                          h('span', { className: 'slim-cv-meta-item' }, t('current.covers', { turn: compaction.coversThroughTurn ?? '—' })),
                          h('span', { className: 'slim-cv-meta-item' }, t('current.updated', { time: formatDateTime(compaction.updatedAt) })),
                          h('span', { className: 'slim-cv-meta-item' }, t('current.chars', { count: formatNumber(compaction.chars) })),
                        ),
                        h('div', { className: 'slim-cv-memory-box' },
                          h('div', { className: 'slim-cv-memory-text' }, compaction.summary),
                        ),
                      )
                    : ready && state.loading
                      ? h(LoadingLine, { label: t('records.loading') })
                      : h(EmptyState, { title: t('compaction.emptyTitle'), body: t('compaction.emptyBody') }),
                ),
                h('section', { className: 'slim-cv-section', 'aria-labelledby': 'slim-cv-current-title' },
                  h('div', { className: 'slim-cv-section-head' },
                    h('h2', { className: 'slim-cv-section-title', id: 'slim-cv-current-title' }, t('current.title')),
                    current ? h(CopyButton, { text: current.summary, t }) : null,
                  ),
                  current
                    ? h('div', { className: 'slim-cv-card slim-cv-current-card' },
                        h('div', { className: 'slim-cv-meta' },
                          h('span', { className: 'slim-cv-meta-item' }, t('current.covers', { turn: current.coversThroughTurn ?? '—' })),
                          h('span', { className: 'slim-cv-meta-item' }, t('current.updated', { time: formatDateTime(current.updatedAt) })),
                          h('span', { className: 'slim-cv-meta-item' }, t('current.chars', { count: formatNumber(current.chars) })),
                        ),
                        h('div', { className: 'slim-cv-memory-box' },
                          h('div', { className: 'slim-cv-memory-text' }, current.summary),
                        ),
                      )
                    : ready && state.loading
                      ? h(LoadingLine, { label: t('records.loading') })
                      : compaction
                        ? h(EmptyState, {
                            title: t('current.emptyAfterCompactionTitle'),
                            body: t('current.emptyAfterCompactionBody', { turn: compaction.coversThroughTurn ?? '—' }),
                          })
                        : h(EmptyState, { title: t('current.emptyTitle'), body: t('current.emptyBody') }),
                ),
                h('section', { className: 'slim-cv-section', 'aria-labelledby': 'slim-cv-records-title' },
                  h('div', { className: 'slim-cv-section-head' },
                    h('h2', { className: 'slim-cv-section-title', id: 'slim-cv-records-title' }, t('records.title')),
                    overview ? h('span', { className: 'slim-cv-meta-item' }, t('records.count', { count: formatNumber(records.length) })) : null,
                  ),
                  state.error ? h('div', { className: 'slim-cv-error', role: 'status' }, t('records.error')) : null,
                  !ready || (state.loading && !overview)
                    ? h(LoadingLine, { label: t('records.loading') })
                    : records.length === 0
                      ? h(EmptyState, { title: t('records.emptyTitle'), body: t('records.emptyBody') })
                      : h('div', { className: 'slim-cv-records' }, visibleRecords.map(renderRecord)),
                  remaining > 0
                    ? h('div', { className: 'slim-cv-load-more' },
                        h('button', {
                          type: 'button', className: 'slim-cv-button',
                          onClick: () => setVisibleCount(count => count + PAGE_SIZE),
                        }, t('records.loadMore', { count: formatNumber(remaining) })),
                      )
                    : null,
                ),
              ),
          ),
        )
      }

      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock', id: 'slim-wait', order: -10,
      }, WaitNotice))

      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock', id: 'slim-failure-notice', order: -9,
      }, FailureNotice))

      function SlimSettingsIcon({ size = 16 }) {
        return h('svg', { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
          h('path', { d: 'M8 2.2 2.5 5.1 8 8l5.5-2.9L8 2.2Z', stroke: 'currentColor', strokeWidth: 1.3, strokeLinejoin: 'round' }),
          h('path', { d: 'M2.5 8.1 8 11l5.5-2.9', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round' }),
          h('path', { d: 'M2.5 11.1 8 14l5.5-2.9', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        )
      }

      function ToggleSwitch({ checked, disabled, label, onToggle }) {
        return h('button', {
          type: 'button',
          role: 'switch',
          className: 'slim-switch',
          'aria-checked': checked ? 'true' : 'false',
          'aria-label': label,
          disabled: Boolean(disabled),
          onClick: onToggle,
        }, h('span', { className: 'slim-switch-thumb', 'aria-hidden': 'true' }))
      }

      function SlimSettingsSection() {
        const [settings, setSettings] = React.useState({
          enableSlimPtc: true,
          enableSlimStandard: true,
          delayCompressionByOneTurn: false,
        })
        const [loading, setLoading] = React.useState(true)
        const [savingKey, setSavingKey] = React.useState(null)
        const [error, setError] = React.useState(null)

        React.useEffect(() => {
          const controller = new AbortController()
          let active = true
          async function load() {
            try {
              const result = await ctx.connection.rpc.call('/dsh-slim', 'getSettings', {}, controller.signal)
              if (!active || controller.signal.aborted) return
              if (result?.ok && result.value) {
                setSettings({
                  enableSlimPtc: result.value.enableSlimPtc !== false,
                  enableSlimStandard: result.value.enableSlimStandard !== false,
                  delayCompressionByOneTurn: result.value.delayCompressionByOneTurn === true,
                })
                setError(null)
              } else {
                setError(result?.error?.message || t('settings.loadError'))
              }
            } catch {
              if (active && !controller.signal.aborted) setError(t('settings.loadError'))
            } finally {
              if (active && !controller.signal.aborted) setLoading(false)
            }
          }
          void load()
          return () => {
            active = false
            controller.abort()
          }
        }, [])

        async function toggleSetting(key) {
          if (loading || savingKey) return
          const previous = settings
          const nextValue = !previous[key]
          setSettings({ ...previous, [key]: nextValue })
          setSavingKey(key)
          setError(null)
          try {
            const result = await ctx.connection.rpc.call('/dsh-slim', 'updateSettings', { [key]: nextValue })
            if (result?.ok && result.value) {
              setSettings({
                enableSlimPtc: result.value.enableSlimPtc !== false,
                enableSlimStandard: result.value.enableSlimStandard !== false,
                delayCompressionByOneTurn: result.value.delayCompressionByOneTurn === true,
              })
            } else {
              setSettings(previous)
              setError(result?.error?.message || t('settings.saveError'))
            }
          } catch {
            setSettings(previous)
            setError(t('settings.saveError'))
          } finally {
            setSavingKey(null)
          }
        }

        const busy = loading || savingKey !== null
        return h('div', { className: 'slim-settings' },
          h('style', null, SETTINGS_STYLES),
          h('header', { className: 'slim-settings-header' },
            h('h2', { className: 'slim-settings-title' }, t('settings.title')),
            h('p', { className: 'slim-settings-subtitle' }, t('settings.subtitle')),
          ),
          error ? h('div', { className: 'slim-settings-error', role: 'alert' }, error) : null,
          h('section', { className: 'slim-settings-group' },
            h('h3', { className: 'slim-settings-group-title' }, t('settings.presetsTitle')),
            h('div', { className: 'slim-settings-card' },
              h('div', { className: 'slim-settings-row' },
                h('div', { className: 'slim-settings-row-text' },
                  h('div', { className: 'slim-settings-row-label' }, t('settings.presetPtcLabel')),
                  h('div', { className: 'slim-settings-row-desc' }, t('settings.presetPtcDesc')),
                ),
                h(ToggleSwitch, {
                  checked: settings.enableSlimPtc,
                  disabled: busy,
                  label: t('settings.presetPtcLabel'),
                  onToggle: () => toggleSetting('enableSlimPtc'),
                }),
              ),
              h('div', { className: 'slim-settings-row' },
                h('div', { className: 'slim-settings-row-text' },
                  h('div', { className: 'slim-settings-row-label' }, t('settings.presetStandardLabel')),
                  h('div', { className: 'slim-settings-row-desc' }, t('settings.presetStandardDesc')),
                ),
                h(ToggleSwitch, {
                  checked: settings.enableSlimStandard,
                  disabled: busy,
                  label: t('settings.presetStandardLabel'),
                  onToggle: () => toggleSetting('enableSlimStandard'),
                }),
              ),
            ),
            h('p', { className: 'slim-settings-hint' }, t('settings.presetsHint')),
          ),
          h('section', { className: 'slim-settings-group' },
            h('h3', { className: 'slim-settings-group-title' }, t('settings.compressionTitle')),
            h('div', { className: 'slim-settings-card' },
              h('div', { className: 'slim-settings-row' },
                h('div', { className: 'slim-settings-row-text' },
                  h('div', { className: 'slim-settings-row-label' }, t('settings.delayLabel')),
                  h('div', { className: 'slim-settings-row-desc' }, t('settings.delayDesc')),
                ),
                h(ToggleSwitch, {
                  checked: settings.delayCompressionByOneTurn,
                  disabled: busy,
                  label: t('settings.delayLabel'),
                  onToggle: () => toggleSetting('delayCompressionByOneTurn'),
                }),
              ),
            ),
          ),
        )
      }

      ctx.slots.inject('conversation.view', () => ctx.slots.register({
        name: 'conversation.view', id: 'compression', order: 20, locale: NS,
        label: () => t('view.compression'),
      }, CompressionView))

      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section', id: 'dsh-slim', order: 65, locale: NS,
        label: () => t('settings.nav'),
      }, SlimSettingsSection))

      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon', id: 'dsh-slim',
      }, SlimSettingsIcon))
    }

    return { name: 'dsh-slim-client', inject: ['locale', 'slots', 'connection'], apply }
  },
})
