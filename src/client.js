// Browser half of the Slim bundle, loaded by DSH's client module registry.
window.__ModuleLoader__.load({
  id: 'dsh-essence',
  factory(require) {
    const React = require('react')
    let createPortal = null
    try {
      const ReactDOM = require('react-dom')
      createPortal = typeof ReactDOM?.createPortal === 'function' ? ReactDOM.createPortal : (typeof ReactDOM?.default?.createPortal === 'function' ? ReactDOM.default.createPortal : null)
    } catch {
      // Fallback when react-dom is unavailable in minimal test runners.
    }
    const h = React.createElement
    const NS = 'slim'
    const isSlimPreset = preset => preset === 'slim-standard' || preset === 'slim'
    const PAGE_SIZE = 20
    const ACTIVE_STATUSES = new Set(['waiting', 'compressing', 'retrying'])
    let compactStateApi = null

    const GROUP_COLORS = [
      { accent: 'var(--dsw-alias-brand-primary, #2563eb)', tint: 'color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 14%, transparent)' },
      { accent: '#6366f1', tint: 'color-mix(in srgb, #6366f1 14%, transparent)' },
      { accent: '#0d9488', tint: 'color-mix(in srgb, #0d9488 14%, transparent)' },
      { accent: '#9333ea', tint: 'color-mix(in srgb, #9333ea 13%, transparent)' },
      { accent: '#0284c7', tint: 'color-mix(in srgb, #0284c7 14%, transparent)' },
      { accent: '#be185d', tint: 'color-mix(in srgb, #be185d 13%, transparent)' },
    ]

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
      '.slim-cv-segment-list { display: flex; flex-direction: column; gap: 10px; }',
      '.slim-cv-segment-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 10px; flex-wrap: wrap; }',
      '.slim-cv-segment-title-wrap { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }',
      '.slim-cv-segment-range { font: var(--dsw-font-s-strong-14); color: var(--dsw-alias-label-primary); }',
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
      '.slim-cv-kind[data-state="current"] { color: var(--dsw-alias-state-success-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 30%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 8%, transparent); }',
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
      '.slim-cv-tabs { display: inline-flex; align-items: center; gap: 4px; padding: 3px; margin: 0 0 18px; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); }',
      '.slim-cv-tab { padding: 5px 14px; border: 0; border-radius: 7px; background: transparent; color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xxs-12); cursor: pointer; transition: color 140ms ease, background 140ms ease; }',
      '.slim-cv-tab:hover { color: var(--dsw-alias-label-primary); }',
      '.slim-cv-tab[aria-selected="true"] { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); font-weight: 600; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06); }',
      '.slim-cv-tab:focus-visible { outline: 1px solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary)); outline-offset: 1px; }',
      '.slim-ctx-summary { display: flex; flex-direction: column; gap: 10px; padding: 12px 14px; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); }',
      '.slim-ctx-summary-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xxs-12); }',
      '.slim-ctx-summary-strong { color: var(--dsw-alias-label-primary); font-weight: 600; }',
      '.slim-ctx-toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; margin: 14px 0 12px; }',
      '.slim-ctx-filter { display: inline-flex; align-items: center; gap: 2px; padding: 2px; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); }',
      '.slim-ctx-filter-btn { padding: 4px 10px; border: 0; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xxs-12); cursor: pointer; }',
      '.slim-ctx-filter-btn[aria-pressed="true"] { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); font-weight: 600; }',
      '.slim-ctx-list { display: flex; flex-direction: column; gap: 8px; }',
      '.slim-ctx-card { overflow: hidden; }',
      '.slim-ctx-card-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; width: 100%; box-sizing: border-box; padding: 11px 14px; border: 0; background: transparent; color: inherit; font: inherit; text-align: left; }',
      'button.slim-ctx-card-head { cursor: pointer; }',
      'button.slim-ctx-card-head:hover { background: var(--dsw-alias-interactive-bg-hover); }',
      'button.slim-ctx-card-head:focus-visible { outline: 1px solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary)); outline-offset: -1px; }',
      '.slim-ctx-card-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 5px; }',
      '.slim-ctx-card-top { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; }',
      '.slim-ctx-card-title { font: var(--dsw-font-s-strong-14); color: var(--dsw-alias-label-primary); }',
      '.slim-ctx-card-preview { margin: 0; color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xxs-12); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      '.slim-ctx-card-body { display: flex; flex-direction: column; gap: 10px; padding: 12px 14px 14px; border-top: 0.5px solid var(--dsw-alias-border-l1); }',
      '.slim-ctx-badge { display: inline-flex; align-items: center; padding: 1px 7px; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: 999px; font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-secondary); white-space: nowrap; }',
      '.slim-ctx-badge[data-kind="active-compaction"] { color: var(--dsw-alias-brand-primary); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 30%, transparent); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, transparent); }',
      '.slim-ctx-badge[data-kind="auto-memory"] { color: var(--dsw-alias-state-success-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 30%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 8%, transparent); }',
      '.slim-ctx-badge[data-kind="slim-round"] { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l2, var(--dsw-alias-border-l1)); }',
      '.slim-ctx-badge[data-kind="archive-notice"] { color: var(--dsw-alias-state-warn-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 30%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, transparent); }',
      '.slim-ctx-badge[data-kind="deferred-round"] { color: var(--dsw-alias-label-tertiary); border-style: dashed; }',
      '.slim-ctx-badge[data-tone="warn"] { color: var(--dsw-alias-state-warn-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 30%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, transparent); }',
      '.slim-ctx-card-head[aria-expanded="true"] .slim-cv-chevron { transform: rotate(180deg); }',
      '.slim-ctx-card-actions { display: inline-flex; align-items: center; gap: 8px; flex: none; }',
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

    const USAGE_PILL_STYLES = [
      '.slim-usage-anchor { display: inline-flex; min-width: 0; font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px); line-height: calc(20px + var(--dsh-content-font-delta-secondary, 0px)); }',
      '.slim-usage-pill { display: inline-flex; align-items: center; gap: 6px; box-sizing: border-box; max-width: 100%; padding: 1px 8px; border: none; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-tertiary); font: inherit; font-variant-numeric: tabular-nums; line-height: inherit; white-space: nowrap; }',
      '.slim-usage-pill svg { width: 14px; height: 14px; flex: none; }',
      'button.slim-usage-pill { cursor: pointer; }',
      'button.slim-usage-pill[aria-expanded="true"] { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); }',
      '@media (hover: hover) { button.slim-usage-pill:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); } }',
      '.slim-usage-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; }',
      '.slim-usage-sep { color: var(--dsw-alias-separator-primary); margin: 0 6px; }',
      '.slim-usage-panel { position: fixed; z-index: 1100; box-sizing: border-box; width: max-content; min-width: min(300px, calc(100vw - 24px)); max-width: min(440px, calc(100vw - 24px)); padding: 16px; border: 0; border-radius: var(--dsw-radius-lg); background: var(--dsw-specific-menu); backdrop-filter: var(--dsw-menu-backdrop-filter); --dsw-elevation-stroke-color: var(--dsw-alias-border-l1); box-shadow: var(--dsw-elevation-prominent); font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); cursor: default; max-height: calc(100dvh - 12px - max(12px, var(--dsh-frame-overlay-top, 12px))); overflow-x: hidden; overflow-y: auto; --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2); --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2); position-area: none; top: max(12px, var(--dsh-frame-overlay-top, 12px)); bottom: calc(anchor(top) + 8px); left: anchor(left); right: 12px; position-try-fallbacks: --dsh-slim-stat-window, --dsh-slim-stat-opposite, --dsh-slim-stat-wide-opposite, --dsh-slim-stat-tall, --dsh-slim-stat-viewport; align-self: end; justify-self: start; height: fit-content; min-height: 0; margin: 0; }',
      '.slim-usage-title { display: flex; justify-content: space-between; gap: 16px; margin-bottom: 8px; color: var(--dsw-alias-label-primary); font-weight: 500; }',
      '.slim-usage-title-label { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }',
      '.slim-usage-title-label svg { width: 14px; height: 14px; flex: none; }',
      '.slim-usage-title-value { font-variant-numeric: tabular-nums; }',
      '.slim-usage-title-rule { margin-bottom: 10px; border-top: 0.5px solid var(--dsw-alias-border-l2); }',
      '.slim-usage-details { display: grid; grid-template-columns: minmax(76px, auto) minmax(0, 1fr); gap: 6px 16px; margin: 0; color: var(--dsw-alias-label-tertiary); }',
      '.slim-usage-details dt, .slim-usage-details dd { min-width: 0; margin: 0; }',
      '.slim-usage-details dd { color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; text-align: right; }',
      '.slim-usage-subtotal { margin-top: 10px; padding-top: 8px; border-top: 0.5px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; font-variant-numeric: tabular-nums; }',
      '@position-try --dsh-slim-stat-window { position-area: none; top: max(12px, var(--dsh-frame-overlay-top, 12px)); bottom: calc(anchor(top) + 8px); left: 12px; right: 12px; margin: 0; align-self: safe end; justify-self: safe end; }',
      '@position-try --dsh-slim-stat-opposite { top: calc(anchor(bottom) + 8px); bottom: 12px; align-self: start; }',
      '@position-try --dsh-slim-stat-wide-opposite { top: calc(anchor(bottom) + 8px); bottom: 12px; left: 12px; right: 12px; align-self: start; justify-self: safe end; }',
      '@position-try --dsh-slim-stat-tall { position-area: none; top: max(12px, var(--dsh-frame-overlay-top, 12px)); bottom: 12px; left: anchor(left); right: 12px; margin: 0; align-self: safe start; justify-self: start; }',
      '@position-try --dsh-slim-stat-viewport { position-area: none; inset: max(12px, var(--dsh-frame-overlay-top, 12px)) 12px 12px; margin: 0; align-self: safe start; justify-self: safe end; }',
    ].join('\n')

    const SETTINGS_STYLES = [
      '.slim-settings { --slim-ease-out: cubic-bezier(0.23, 1, 0.32, 1); display: flex; flex-direction: column; gap: 20px; color: var(--dsw-alias-label-primary); max-width: 680px; }',
      '.slim-settings-header { margin: 0; }',
      '.slim-settings-title { margin: 0; font: var(--dsw-font-m-18); color: var(--dsw-alias-label-primary); letter-spacing: -0.01em; }',
      '.slim-settings-subtitle { margin: 4px 0 0; font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-secondary); line-height: 1.6; }',
      '.slim-settings-group { display: flex; flex-direction: column; gap: 8px; }',
      '.slim-settings-group-title { margin: 0; font: var(--dsw-font-s-strong-14); color: var(--dsw-alias-label-primary); }',
      '.slim-settings-card { box-sizing: border-box; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); overflow: hidden; }',
      '.slim-settings-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 14px 16px; transition: background-color 140ms var(--slim-ease-out); }',
      '@media (hover: hover) and (pointer: fine) { .slim-settings-row:hover { background: color-mix(in srgb, var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.06)) 65%, transparent); } }',
      '.slim-settings-row + .slim-settings-row { border-top: 0.5px solid var(--dsw-alias-border-l1); }',
      '.slim-settings-row-text { flex: 1; min-width: 0; }',
      '.slim-settings-row-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }',
      '.slim-settings-row-label { font: var(--dsw-font-s-14); font-weight: 500; color: var(--dsw-alias-label-primary); }',
      '.slim-delay-input { display: flex; flex: none; align-items: center; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); }',
      '.slim-delay-input:focus-within { border-color: var(--dsw-alias-brand-primary); }',
      '.slim-delay-input input, .slim-delay-input button { box-sizing: border-box; border: 0; background: transparent; color: inherit; height: 30px; padding: 0; text-align: center; }',
      '.slim-delay-input input { width: 5ch; font: var(--dsw-font-s-14); font-variant-numeric: tabular-nums; }',
      '.slim-delay-input button { width: 30px; font-size: 16px; cursor: pointer; border-radius: var(--dsw-radius-sm); }',
      '.slim-delay-input button:enabled:hover { background: var(--dsw-alias-interactive-bg-hover); }',
      '.slim-delay-input button:disabled { opacity: .4; cursor: default; }',
      '.slim-mode-select { flex: none; box-sizing: border-box; height: 30px; padding: 0 28px 0 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: var(--dsw-font-xs-13, var(--dsw-font-s-14)); cursor: pointer; }',
      '.slim-mode-select:focus { border-color: var(--dsw-alias-brand-primary); outline: none; }',
      '.slim-mode-select:disabled { opacity: .4; cursor: default; }',
      '.slim-settings-row-desc { margin-top: 4px; font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-secondary); line-height: 1.55; }',
      '.slim-settings-row-note { margin-top: 3px; font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); line-height: 1.5; }',
      '.slim-settings-subhead { padding: 8px 16px 6px; font: var(--dsw-font-xxs-12); font-weight: 600; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); background: color-mix(in srgb, var(--dsw-alias-bg-layer-1) 55%, transparent); border-bottom: 0.5px solid var(--dsw-alias-border-l1); }',
      '.slim-settings-subhead-spaced { border-top: 0.5px solid var(--dsw-alias-border-l1); }',
      '.slim-settings-badge { display: inline-flex; align-items: center; padding: 1px 7px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 999px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xxs-12); line-height: 1.35; white-space: nowrap; }',
      '.slim-settings-badge[data-tone="default"] { color: var(--dsw-alias-brand-primary); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 30%, transparent); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, transparent); }',
      '.slim-settings-badge[data-tone="ok"] { color: var(--dsw-alias-state-success-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 30%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 8%, transparent); }',
      '.slim-settings-badge[data-tone="broken"] { color: var(--dsw-alias-state-error-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 32%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent); }',
      '.slim-settings-warning { box-sizing: border-box; padding: 8px 12px; border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 35%, transparent); border-radius: var(--dsw-radius-sm); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 9%, transparent); color: var(--dsw-alias-state-warn-primary, #b45309); font: var(--dsw-font-xxs-12); line-height: 1.55; }',
      '.slim-settings-hint { margin: 0; padding: 0 2px; font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); line-height: 1.6; }',
      '.slim-cv-button { display: inline-flex; flex: none; align-items: center; justify-content: center; gap: 5px; min-height: 26px; padding: 0 10px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; font: var(--dsw-font-xxs-12); transition: color 160ms ease, background-color 160ms ease, border-color 160ms ease, transform 120ms ease; }',
      '.slim-cv-button:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover); }',
      '.slim-cv-button:focus-visible { outline: 1px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }',
      '.slim-cv-button:active { background: var(--dsw-alias-bg-layer-2); transform: scale(0.97); }',
      '.slim-cv-button:disabled { opacity: 0.45; cursor: default; }',
      '.slim-settings-error { box-sizing: border-box; padding: 8px 12px; border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, transparent); border-radius: var(--dsw-radius-sm); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent); color: var(--dsw-alias-state-error-primary); font: var(--dsw-font-xxs-12); }',
      '.slim-switch { position: relative; flex: none; width: 40px; height: 22px; padding: 0; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 999px; background: var(--dsw-alias-border-l3, var(--dsw-alias-bg-layer-3, color-mix(in srgb, var(--dsw-alias-label-tertiary, #888) 28%, transparent))); cursor: pointer; transition: background-color 200ms var(--slim-ease-out), border-color 200ms var(--slim-ease-out); }',
      '.slim-switch[aria-checked="true"] { background: var(--dsw-alias-brand-primary); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 80%, transparent); }',
      '.slim-switch:focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary)); outline-offset: 2px; }',
      '.slim-switch:disabled { opacity: 0.55; cursor: not-allowed; }',
      '.slim-switch-thumb { position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 999px; background: var(--dsw-alias-switch-thumb, #ffffff); box-shadow: 0 1px 2px rgba(0, 0, 0, 0.22); transition: transform 220ms cubic-bezier(0.34, 1.35, 0.64, 1), background-color 180ms var(--slim-ease-out), width 130ms var(--slim-ease-out); }',
      '.slim-switch[aria-checked="true"] .slim-switch-thumb { transform: translateX(18px); background: var(--dsw-alias-label-primary-foreground, #ffffff); }',
      '.slim-switch:not(:disabled):active .slim-switch-thumb { width: 19px; }',
      '.slim-switch[aria-checked="true"]:not(:disabled):active .slim-switch-thumb { transform: translateX(15px); }',
      '@media (prefers-reduced-motion: reduce) { .slim-settings-row, .slim-switch, .slim-switch-thumb { transition: none; } }',
    ].join('\n')

    const COMPACT_MODAL_STYLES = [
      // Self-contained base tokens, keyframes, and shared helpers (works even when CompressionView was never mounted)
      '.slim-cm-backdrop { --slim-ease-out: cubic-bezier(0.23, 1, 0.32, 1); --slim-ease-in-out: cubic-bezier(0.77, 0, 0.175, 1); box-sizing: border-box; position: fixed; inset: 0; z-index: 1200; display: flex; align-items: center; justify-content: center; padding: 16px; background: rgba(15, 23, 42, 0.42); backdrop-filter: blur(4px); animation: slim-cm-fade 160ms var(--slim-ease-out); transition: opacity 150ms var(--slim-ease-out); }',
      '.slim-cm-backdrop[data-closing="true"] { opacity: 0; pointer-events: none; }',
      '@keyframes slim-cm-fade { from { opacity: 0; } to { opacity: 1; } }',
      '.slim-cm-dialog { box-sizing: border-box; display: flex; flex-direction: column; width: min(calc(100vw - 32px), 820px); max-height: min(calc(100vh - 32px), 760px); min-height: 0; border-radius: var(--dsw-radius-lg, 14px); border: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28)); background: var(--dsw-alias-bg-layer-1, #ffffff); color: var(--dsw-alias-label-primary, #111827); box-shadow: 0 22px 54px rgba(0, 0, 0, 0.24), 0 4px 16px rgba(0, 0, 0, 0.10); overflow: hidden; animation: slim-cm-rise 200ms var(--slim-ease-out); transition: opacity 150ms var(--slim-ease-out), transform 150ms var(--slim-ease-out); }',
      '.slim-cm-backdrop[data-closing="true"] .slim-cm-dialog { opacity: 0; transform: translateY(4px) scale(0.985); }',
      '@keyframes slim-cm-rise { from { opacity: 0; transform: translateY(8px) scale(0.975); } to { opacity: 1; transform: translateY(0) scale(1); } }',
      '@keyframes slim-cm-spin { to { transform: rotate(360deg); } }',
      '@keyframes slim-cv-spin { to { transform: rotate(360deg); } }',
      '@keyframes slim-copy-pop { 0% { transform: scale(0.75); opacity: 0.45; } 100% { transform: scale(1); opacity: 1; } }',
      '@keyframes slim-cm-indeterminate { 0% { transform: translateX(-110%); } 100% { transform: translateX(310%); } }',
      '@keyframes slim-cm-check-pop { 0% { transform: scale(0.8); opacity: 0; } 100% { transform: scale(1); opacity: 1; } }',
      // Shared helper classes scoped to modal so standalone /compact is 100% self-contained
      '.slim-cm-dialog .slim-cv-loading { display: flex; align-items: center; gap: 8px; padding: 18px 4px; color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xxs-12, 12px/1.4 system-ui); }',
      '.slim-cm-dialog .slim-cv-spinner { width: 14px; height: 14px; flex: none; box-sizing: border-box; border: 1.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.32)); border-top-color: var(--dsw-alias-brand-primary, #2563eb); border-radius: 50%; animation: slim-cm-spin 720ms linear infinite; }',
      '.slim-cm-dialog .slim-cv-empty { box-sizing: border-box; padding: 32px 20px; border: 0.5px dashed var(--dsw-alias-border-l2, rgba(128,128,128,0.32)); border-radius: var(--dsw-radius-md, 10px); background: var(--dsw-alias-bg-layer-2, #f8fafc); text-align: center; }',
      '.slim-cm-dialog .slim-cv-empty-title { margin: 0 0 4px; font: var(--dsw-font-s-strong-14, 600 14px/1.4 system-ui); color: var(--dsw-alias-label-primary); }',
      '.slim-cm-dialog .slim-cv-empty-body { margin: 0; font: var(--dsw-font-xxs-12, 12px/1.5 system-ui); color: var(--dsw-alias-label-secondary); }',
      '.slim-cm-dialog .slim-cv-error { box-sizing: border-box; padding: 9px 12px; border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 32%, transparent); border-radius: var(--dsw-radius-sm, 8px); background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 8%, transparent); color: var(--dsw-alias-state-error-primary, #dc2626); font: var(--dsw-font-xxs-12, 12px/1.5 system-ui); white-space: pre-wrap; overflow-wrap: anywhere; }',
      '.slim-cm-dialog .slim-cv-kind { display: inline-flex; align-items: center; padding: 1px 7px; border: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28)); border-radius: 999px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xxs-12, 11px/1.35 system-ui); white-space: nowrap; }',
      '.slim-cm-dialog .slim-cv-kind[data-kind="active"] { color: var(--dsw-alias-brand-primary, #2563eb); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 30%, transparent); background: color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 8%, transparent); }',
      '.slim-cm-dialog .slim-cv-chevron { flex: none; width: 15px; height: 15px; color: var(--dsw-alias-label-tertiary, #94a3b8); transition: transform 180ms var(--slim-ease-out), color 140ms var(--slim-ease-out); }',
      '.slim-cm-dialog .slim-cv-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }',
      '.slim-cm-dialog .slim-cv-copy-wrap { display: inline-flex; align-items: center; gap: 4px; }',
      '.slim-cm-dialog .slim-cv-button { display: inline-flex; align-items: center; gap: 5px; height: 24px; padding: 0 8px; border: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.24)); border-radius: var(--dsw-radius-sm, 6px); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xxs-12, 11.5px/1 system-ui); cursor: pointer; transition: background-color 140ms var(--slim-ease-out), color 140ms var(--slim-ease-out), border-color 140ms var(--slim-ease-out), transform 110ms var(--slim-ease-out); }',
      '.slim-cm-dialog .slim-cv-button:active { transform: scale(0.97); }',
      '@media (hover: hover) and (pointer: fine) { .slim-cm-dialog .slim-cv-button:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.1)); color: var(--dsw-alias-label-primary); } }',
      '.slim-cm-dialog .slim-cv-copy-icon { width: 13px; height: 13px; flex: none; display: block; }',
      '.slim-cm-dialog .slim-cv-copy-btn[data-copy-state="copied"] { color: var(--dsw-alias-state-success-primary, #10b981); border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #10b981) 38%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #10b981) 10%, transparent); }',
      '.slim-cm-dialog .slim-cv-copy-btn[data-copy-state="copied"] .slim-cv-copy-icon { animation: slim-copy-pop 200ms var(--slim-ease-out); }',
      // Header
      '.slim-cm-header { flex: 0 0 auto; display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; padding: 16px 20px 13px; border-bottom: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.18)); }',
      '.slim-cm-header-text { min-width: 0; }',
      '.slim-cm-title { margin: 0; font: var(--dsw-font-m-18, 600 17px/1.35 system-ui); color: var(--dsw-alias-label-primary); letter-spacing: -0.01em; }',
      '.slim-cm-subtitle { margin: 4px 0 0; font: var(--dsw-font-xxs-12, 12px/1.5 system-ui); color: var(--dsw-alias-label-secondary, #6b7280); }',
      '.slim-cm-close { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; flex: none; border: 0; border-radius: var(--dsw-radius-sm, 6px); background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; font-size: 18px; line-height: 1; transition: background-color 140ms var(--slim-ease-out), color 140ms var(--slim-ease-out), transform 110ms var(--slim-ease-out); }',
      '.slim-cm-close:active { transform: scale(0.94); }',
      '.slim-cm-close:focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary, #2563eb)); outline-offset: 1px; }',
      '@media (hover: hover) and (pointer: fine) { .slim-cm-close:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.12)); color: var(--dsw-alias-label-primary); } }',
      // Body
      '.slim-cm-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 14px 20px 16px; display: flex; flex-direction: column; gap: 14px; }',
      '.slim-cm-body > * { flex-shrink: 0; }',
      '.slim-cm-modelbar { display: flex; align-items: center; gap: 8px 14px; flex-wrap: wrap; padding: 7px 10px; border: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.2)); border-radius: var(--dsw-radius-md, 10px); background: var(--dsw-alias-bg-layer-2, #f8fafc); }',
      '.slim-cm-modelbar-field { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }',
      '.slim-cm-modelbar-label { font: var(--dsw-font-xxs-12, 12px/1.4 system-ui); color: var(--dsw-alias-label-secondary); white-space: nowrap; }',
      '.slim-cm-modelbar-select { flex: none; box-sizing: border-box; height: 26px; max-width: min(300px, 62vw); padding: 0 24px 0 8px; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.32)); border-radius: var(--dsw-radius-sm, 6px); background: var(--dsw-alias-bg-layer-1, #ffffff); color: var(--dsw-alias-label-primary); font: var(--dsw-font-xxs-12, 12px/1 system-ui); cursor: pointer; }',
      '.slim-cm-modelbar-select:focus { border-color: var(--dsw-alias-brand-primary, #2563eb); outline: none; }',
      '.slim-cm-modelbar-select:disabled { opacity: .45; cursor: default; }',
      '.slim-cm-modelbar-hint { font: var(--dsw-font-xxs-12, 11.5px/1.4 system-ui); color: var(--dsw-alias-label-tertiary, #94a3b8); }',
      '.slim-cm-diff-meta { padding: 5px 12px; border-top: 0.5px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); font: var(--dsw-font-xxs-12, 11.5px/1.4 system-ui); color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }',
      '.slim-cm-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }',
      '.slim-cm-toolbar-group { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }',
      '.slim-cm-legend { display: inline-flex; align-items: center; gap: 14px; font: var(--dsw-font-xxs-12, 12px/1.4 system-ui); color: var(--dsw-alias-label-secondary); }',
      '.slim-cm-legend-item { display: inline-flex; align-items: center; gap: 6px; }',
      '.slim-cm-legend-tick { width: 3px; height: 12px; border-radius: 2px; background: var(--dsw-alias-label-tertiary, #94a3b8); display: inline-block; }',
      '.slim-cm-legend-summary-icon { position: relative; display: inline-flex; flex-direction: column; align-items: center; justify-content: flex-end; width: 8px; height: 16px; }',
      '.slim-cm-legend-summary-dot { width: 4px; height: 4px; border-radius: 50%; background: var(--dsw-alias-brand-primary, #2563eb); margin-bottom: 1.5px; }',
      '.slim-cm-legend-tick-summary { width: 4px; height: 10px; border-radius: 2px; background: var(--dsw-alias-brand-primary, #2563eb); display: inline-block; }',
      // Ruler Card & Fixed Tooltip Slot (zero layout shift on hover)
      '.slim-cm-ruler-card { position: relative; border: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.2)); border-radius: var(--dsw-radius-md, 10px); background: var(--dsw-alias-bg-layer-2, #f8fafc); padding: 12px 14px 12px; }',
      '.slim-cm-tooltip-slot { height: 58px; display: flex; align-items: center; justify-content: center; margin-bottom: 4px; }',
      '.slim-cm-tooltip { box-sizing: border-box; max-width: 100%; padding: 7px 12px; border-radius: var(--dsw-radius-sm, 8px); border: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.24)); background: var(--dsw-alias-bg-layer-1, #ffffff); box-shadow: 0 3px 10px rgba(0,0,0,0.06); display: flex; flex-direction: column; gap: 3px; }',
      '.slim-cm-tooltip-head { display: flex; align-items: center; gap: 7px; flex-wrap: nowrap; overflow: hidden; font: var(--dsw-font-xxs-12, 12px/1.3 system-ui); font-weight: 600; color: var(--dsw-alias-label-primary); }',
      '.slim-cm-tooltip-preview { font: var(--dsw-font-xxs-12, 11.5px/1.4 system-ui); color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 620px; }',
      '.slim-cm-tooltip-hint { font: var(--dsw-font-xxs-12, 12px/1.4 system-ui); color: var(--dsw-alias-label-tertiary, #94a3b8); }',
      '.slim-cm-ruler-scroll { overflow-x: auto; overflow-y: hidden; overscroll-behavior-x: contain; padding: 6px 4px 6px; user-select: none; -webkit-user-select: none; }',
      '.slim-cm-ruler-track { position: relative; display: flex; align-items: flex-end; min-width: 100%; width: max-content; height: 94px; padding: 0 8px; box-sizing: border-box; }',
      '.slim-cm-ruler-baseline { position: absolute; left: 0; right: 0; bottom: 26px; height: 1.5px; border-radius: 1px; background: var(--dsw-alias-border-l2, rgba(128,128,128,0.34)); pointer-events: none; }',
      '.slim-cm-tick-cell { position: relative; flex: 1 0 auto; display: flex; flex-direction: column; align-items: center; justify-content: flex-end; height: 94px; cursor: pointer; touch-action: none; }',
      '.slim-cm-tick-cell:focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary, #2563eb)); outline-offset: -2px; border-radius: 6px; }',
      '.slim-cm-tick-cell[data-keyboard-cursor="true"] .slim-cm-tick-notch { background: var(--dsw-alias-brand-primary, #2563eb); height: 3px; }',
      // Calendar-style continuous range selection bands
      '.slim-cm-tick-band { position: absolute; bottom: 27px; top: 8px; left: 3px; right: 3px; border-radius: 7px; pointer-events: none; box-sizing: border-box; border: 1px solid transparent; transition: background-color 130ms var(--slim-ease-out), border-color 130ms var(--slim-ease-out); }',
      '.slim-cm-tick-band[data-pos="single"] { left: 3px; right: 3px; border-radius: 7px; background: color-mix(in srgb, var(--slim-group-accent, #2563eb) 16%, transparent); border-color: color-mix(in srgb, var(--slim-group-accent, #2563eb) 46%, transparent); }',
      '.slim-cm-tick-band[data-pos="start"] { left: 3px; right: 0; border-radius: 7px 0 0 7px; background: color-mix(in srgb, var(--slim-group-accent, #2563eb) 21%, transparent); border-color: color-mix(in srgb, var(--slim-group-accent, #2563eb) 44%, transparent); border-right-width: 0; }',
      '.slim-cm-tick-band[data-pos="middle"] { left: 0; right: 0; border-radius: 0; background: color-mix(in srgb, var(--slim-group-accent, #2563eb) 10%, transparent); border-top-color: color-mix(in srgb, var(--slim-group-accent, #2563eb) 24%, transparent); border-bottom-color: color-mix(in srgb, var(--slim-group-accent, #2563eb) 24%, transparent); border-left-width: 0; border-right-width: 0; }',
      '.slim-cm-tick-band[data-pos="end"] { left: 0; right: 3px; border-radius: 0 7px 7px 0; background: color-mix(in srgb, var(--slim-group-accent, #2563eb) 21%, transparent); border-color: color-mix(in srgb, var(--slim-group-accent, #2563eb) 44%, transparent); border-left-width: 0; }',
      // Instant zero-lag response during active drag
      '.slim-cm-tick-cell[data-dragging="true"] .slim-cm-tick-band, .slim-cm-tick-cell[data-dragging="true"] .slim-cm-tick-stem { transition: none; }',
      '.slim-cm-tick-cell[data-dragging="true"] .slim-cm-tick-band[data-pos="single"] { background: color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 22%, transparent); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 55%, transparent); }',
      '.slim-cm-tick-cell[data-dragging="true"] .slim-cm-tick-band[data-pos="start"], .slim-cm-tick-cell[data-dragging="true"] .slim-cm-tick-band[data-pos="end"] { background: color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 24%, transparent); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 52%, transparent); }',
      '.slim-cm-tick-cell[data-dragging="true"] .slim-cm-tick-band[data-pos="middle"] { background: color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 13%, transparent); border-top-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 32%, transparent); border-bottom-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 32%, transparent); }',
      // Tick stems & summary crown
      '.slim-cm-tick-stem { position: relative; z-index: 2; width: 3px; height: 28px; border-radius: 2px 2px 0 0; margin-bottom: 27px; background: var(--dsw-alias-label-tertiary, #94a3b8); transform-origin: bottom; transition: background-color 140ms var(--slim-ease-out), transform 130ms var(--slim-ease-out), box-shadow 140ms var(--slim-ease-out); }',
      '.slim-cm-tick-cell[data-kind="summary"] .slim-cm-tick-stem { width: 5px; height: 48px; border-radius: 2.5px 2.5px 0 0; background: color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 72%, var(--dsw-alias-label-secondary, #64748b)); }',
      '@media (hover: hover) and (pointer: fine) { .slim-cm-tick-cell:hover .slim-cm-tick-stem { background: var(--dsw-alias-label-primary); transform: scaleY(1.07); } }',
      '.slim-cm-tick-cell[data-selected="true"] .slim-cm-tick-stem { background: var(--slim-group-accent, var(--dsw-alias-brand-primary, #2563eb)); box-shadow: 0 0 0 2px color-mix(in srgb, var(--slim-group-accent, #2563eb) 22%, transparent); }',
      '.slim-cm-tick-cell[data-kind="summary"][data-selected="true"] .slim-cm-tick-stem { box-shadow: 0 0 0 2.5px color-mix(in srgb, var(--slim-group-accent, #2563eb) 28%, transparent); }',
      '.slim-cm-tick-cell[data-dragging="true"] .slim-cm-tick-stem { background: var(--dsw-alias-brand-primary, #2563eb); transform: scaleY(1.08); }',
      '.slim-cm-tick-crown { position: absolute; top: 10px; z-index: 3; width: 7px; height: 7px; border-radius: 50%; background: var(--dsw-alias-brand-primary, #2563eb); box-shadow: 0 0 0 2px var(--dsw-alias-bg-layer-2, #f8fafc); pointer-events: none; transition: background-color 140ms var(--slim-ease-out), transform 130ms var(--slim-ease-out); }',
      '.slim-cm-tick-cell[data-selected="true"] .slim-cm-tick-crown { background: var(--slim-group-accent, var(--dsw-alias-brand-primary, #2563eb)); transform: scale(1.1); }',
      '.slim-cm-tick-notch { position: absolute; bottom: 23px; z-index: 2; width: 8px; height: 2px; border-radius: 1px; background: var(--dsw-alias-border-l2, rgba(128,128,128,0.4)); pointer-events: none; }',
      '.slim-cm-tick-cell[data-selected="true"] .slim-cm-tick-notch { background: var(--slim-group-accent, var(--dsw-alias-brand-primary, #2563eb)); height: 2.5px; }',
      '.slim-cm-tick-label { position: absolute; bottom: 4px; z-index: 2; font: var(--dsw-font-xxs-12, 11px/1.2 ui-monospace, SFMono-Regular, monospace); font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-tertiary, #94a3b8); white-space: nowrap; pointer-events: none; }',
      '.slim-cm-tick-cell[data-selected="true"] .slim-cm-tick-label, .slim-cm-tick-cell:hover .slim-cm-tick-label, .slim-cm-tick-cell[data-kind="summary"] .slim-cm-tick-label { color: var(--dsw-alias-label-primary); font-weight: 500; }',
      // Cross-stage Group Tag (#1, #2, #3)
      '.slim-cm-group-tag { display: inline-flex; align-items: center; justify-content: center; min-width: 22px; height: 18px; padding: 0 5px; border-radius: 999px; font: var(--dsw-font-xxs-12, 11px/1 ui-monospace, SFMono-Regular, monospace); font-weight: 600; font-variant-numeric: tabular-nums; background: color-mix(in srgb, var(--slim-group-accent, #2563eb) 16%, transparent); color: color-mix(in srgb, var(--slim-group-accent, #2563eb) 78%, var(--dsw-alias-label-primary, #0f172a)); border: 0.5px solid color-mix(in srgb, var(--slim-group-accent, #2563eb) 38%, transparent); flex: none; }',
      // Storage-style Segmented Token Proportion Bar
      '.slim-cm-segbar-card { display: flex; flex-direction: column; gap: 7px; padding: 10px 12px; border-radius: var(--dsw-radius-md, 10px); border: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.2)); background: var(--dsw-alias-bg-layer-2, #f8fafc); }',
      '.slim-cm-segbar-head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; flex-wrap: wrap; font: var(--dsw-font-xxs-12, 12px/1.4 system-ui); color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }',
      '.slim-cm-segbar-strong { color: var(--dsw-alias-label-primary); font-weight: 600; }',
      '.slim-cm-segbar-track { display: flex; align-items: stretch; gap: 2px; width: 100%; height: 9px; padding: 1.5px; box-sizing: border-box; border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-border-l2, rgba(128,128,128,0.24)) 55%, var(--dsw-alias-bg-layer-1, #ffffff)); overflow: hidden; }',
      '.slim-cm-segbar-seg { height: 100%; border-radius: 999px; background: var(--slim-group-accent, #2563eb); min-width: 6px; transition: width 220ms var(--slim-ease-out), opacity 160ms var(--slim-ease-out); }',
      // Selected Task Chips
      '.slim-cm-tasks-section { display: flex; flex-direction: column; gap: 8px; }',
      '.slim-cm-tasks-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font: var(--dsw-font-xxs-12, 12px/1.4 system-ui); color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }',
      '.slim-cm-tasks-list { display: flex; flex-wrap: wrap; gap: 7px; }',
      '.slim-cm-task-chip { display: inline-flex; align-items: center; gap: 6px; padding: 4px 6px 4px 5px; border-radius: 999px; border: 0.5px solid color-mix(in srgb, var(--slim-group-accent, #2563eb) 36%, transparent); background: color-mix(in srgb, var(--slim-group-accent, #2563eb) 7%, var(--dsw-alias-bg-layer-2)); color: var(--dsw-alias-label-primary); font: var(--dsw-font-xxs-12, 12px/1.3 system-ui); font-variant-numeric: tabular-nums; transition: border-color 140ms var(--slim-ease-out), background-color 140ms var(--slim-ease-out); }',
      '.slim-cm-task-meta { color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }',
      '.slim-cm-task-remove { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; border: 0; border-radius: 50%; background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; font-size: 13px; line-height: 1; padding: 0; transition: background-color 120ms var(--slim-ease-out), color 120ms var(--slim-ease-out); }',
      '@media (hover: hover) and (pointer: fine) { .slim-cm-task-remove:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.14)); color: var(--dsw-alias-label-primary); } }',
      // Agent-style Generation Progress
      '.slim-cm-progress-wrap { display: flex; flex-direction: column; gap: 12px; padding: 4px 0; }',
      '.slim-cm-progress-bar { position: relative; width: 100%; height: 6px; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); overflow: hidden; border: 0.5px solid var(--dsw-alias-border-l1); }',
      '.slim-cm-progress-fill { height: 100%; border-radius: 999px; background: var(--dsw-alias-brand-primary, #2563eb); transition: width 240ms var(--slim-ease-out); }',
      '.slim-cm-progress-fill[data-indeterminate="true"] { width: 34%; background: linear-gradient(90deg, transparent, var(--dsw-alias-brand-primary, #2563eb) 45%, var(--dsw-alias-brand-primary, #2563eb) 55%, transparent); animation: slim-cm-indeterminate 1.35s var(--slim-ease-in-out) infinite; transition: none; }',
      '.slim-cm-progress-rows { display: flex; flex-direction: column; gap: 7px; }',
      '.slim-cm-progress-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 12px; border-radius: var(--dsw-radius-sm, 8px); border: 0.5px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); font: var(--dsw-font-xxs-12, 12px/1.4 system-ui); transition: border-color 180ms var(--slim-ease-out), background-color 180ms var(--slim-ease-out); }',
      '.slim-cm-progress-row[data-state="running"] { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 36%, transparent); background: color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 5%, var(--dsw-alias-bg-layer-2)); }',
      '.slim-cm-progress-left { display: flex; align-items: center; gap: 8px; min-width: 0; }',
      '.slim-cm-task-icon-slot { width: 18px; height: 18px; flex: none; display: inline-flex; align-items: center; justify-content: center; }',
      '.slim-cm-ring-spinner { width: 14px; height: 14px; box-sizing: border-box; border: 1.75px solid color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 24%, transparent); border-top-color: var(--dsw-alias-brand-primary, #2563eb); border-radius: 50%; animation: slim-cm-spin 720ms linear infinite; }',
      '.slim-cm-progress-status { flex: none; font: var(--dsw-font-xxs-12, 11.5px/1.35 system-ui); font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-secondary); }',
      '.slim-cm-progress-status[data-tone="running"] { color: var(--dsw-alias-brand-primary, #2563eb); font-weight: 500; }',
      '.slim-cm-progress-status[data-tone="success"] { color: var(--dsw-alias-state-success-primary, #10b981); font-weight: 500; }',
      '.slim-cm-progress-status[data-tone="error"] { color: var(--dsw-alias-state-error-primary, #dc2626); font-weight: 500; }',
      // Preview KPI Strip
      '.slim-cm-kpi-strip { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }',
      '.slim-cm-kpi-card { padding: 10px 12px; border-radius: var(--dsw-radius-md, 10px); border: 0.5px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); display: flex; flex-direction: column; gap: 3px; }',
      '.slim-cm-kpi-label { font: var(--dsw-font-xxs-12, 11.5px/1.3 system-ui); color: var(--dsw-alias-label-tertiary, #94a3b8); }',
      '.slim-cm-kpi-value { font: var(--dsw-font-s-strong-14, 600 15px/1.3 ui-monospace, SFMono-Regular, monospace); font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-primary); display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap; }',
      '.slim-cm-kpi-value[data-tone="saved"] { color: var(--dsw-alias-state-success-primary, #10b981); }',
      '.slim-cm-kpi-value[data-tone="warn"] { color: var(--dsw-alias-state-warn-primary, #d97706); }',
      '.slim-cm-kpi-sub { font: var(--dsw-font-xxs-12, 11.5px/1.2 ui-monospace, SFMono-Regular, monospace); font-weight: 500; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }',
      // Preview Table & Smooth CSS Grid Accordion
      '.slim-cm-preview-table { flex: 0 0 auto; display: flex; flex-direction: column; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-md, 10px); overflow: hidden; background: var(--dsw-alias-bg-layer-2); }',
      '.slim-cm-preview-head { display: grid; grid-template-columns: 40px minmax(140px, 1.6fr) 88px 88px 102px 26px; align-items: center; gap: 8px; padding: 9px 12px; border-bottom: 0.5px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); font: var(--dsw-font-xxs-12, 11.5px/1.3 system-ui); color: var(--dsw-alias-label-tertiary); font-weight: 500; }',
      '.slim-cm-preview-row { border-top: 0.5px solid var(--dsw-alias-border-l1); }',
      '.slim-cm-preview-row:first-of-type { border-top: 0; }',
      '.slim-cm-preview-summary { display: grid; grid-template-columns: 40px minmax(140px, 1.6fr) 88px 88px 102px 26px; align-items: center; gap: 8px; padding: 11px 12px; cursor: pointer; transition: background-color 140ms var(--slim-ease-out); }',
      '@media (hover: hover) and (pointer: fine) { .slim-cm-preview-summary:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.06)); } }',
      '.slim-cm-checkbox { appearance: none; -webkit-appearance: none; position: relative; width: 16px; height: 16px; margin: 0; border-radius: 4.5px; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.38)); background: var(--dsw-alias-bg-layer-1, #ffffff); cursor: pointer; flex: none; transition: background-color 140ms var(--slim-ease-out), border-color 140ms var(--slim-ease-out), transform 110ms var(--slim-ease-out); }',
      '.slim-cm-checkbox:active:not(:disabled) { transform: scale(0.92); }',
      '@media (hover: hover) and (pointer: fine) { .slim-cm-checkbox:hover:not(:disabled):not(:checked) { border-color: var(--dsw-alias-brand-primary, #2563eb); } }',
      '.slim-cm-checkbox:checked { background: var(--dsw-alias-brand-primary, #2563eb); border-color: var(--dsw-alias-brand-primary, #2563eb); }',
      '.slim-cm-checkbox:checked::after { content: ""; position: absolute; left: 4.5px; top: 1.5px; width: 4.5px; height: 8px; border: solid var(--dsw-alias-label-primary-foreground, #ffffff); border-width: 0 1.8px 1.8px 0; transform: rotate(45deg); }',
      '.slim-cm-checkbox:focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary, #2563eb)); outline-offset: 2px; }',
      '.slim-cm-checkbox:disabled { cursor: not-allowed; opacity: 0.38; }',
      '.slim-cm-num { font: var(--dsw-font-xxs-12, 12px/1.3 ui-monospace, SFMono-Regular, monospace); color: var(--dsw-alias-label-secondary); text-align: right; font-variant-numeric: tabular-nums; }',
      '.slim-cm-delta { display: inline-flex; justify-content: flex-end; font: var(--dsw-font-xxs-12, 12px/1.3 ui-monospace, SFMono-Regular, monospace); font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }',
      '.slim-cm-delta[data-tone="saved"] { color: var(--dsw-alias-state-success-primary, #10b981); }',
      '.slim-cm-delta[data-tone="neutral"] { color: var(--dsw-alias-label-secondary); }',
      '.slim-cm-delta[data-tone="warn"] { color: var(--dsw-alias-state-warn-primary, #d97706); }',
      '.slim-cm-delta[data-tone="error"] { color: var(--dsw-alias-state-error-primary, #dc2626); }',
      '.slim-cm-row-sub { margin-top: 3px; font: var(--dsw-font-xxs-12, 11.5px/1.35 system-ui); color: var(--dsw-alias-label-secondary); }',
      '.slim-cm-row-sub[data-tone="error"] { color: var(--dsw-alias-state-error-primary, #dc2626); }',
      '.slim-cm-row-sub[data-tone="warn"] { color: var(--dsw-alias-state-warn-primary, #d97706); }',
      '.slim-cm-accordion { display: grid; grid-template-rows: 0fr; transition: grid-template-rows 200ms var(--slim-ease-out); }',
      '.slim-cm-accordion[data-open="true"] { grid-template-rows: 1fr; }',
      '.slim-cm-accordion-inner { overflow: hidden; min-height: 0; }',
      '.slim-cm-diff { padding: 12px 14px 14px; border-top: 0.5px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); display: flex; flex-direction: column; gap: 10px; }',
      '.slim-cm-diff-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }',
      '.slim-cm-diff-pane { display: flex; flex-direction: column; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-sm, 8px); background: var(--dsw-alias-bg-layer-2); overflow: hidden; }',
      '.slim-cm-diff-pane-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 10px; border-bottom: 0.5px solid var(--dsw-alias-border-l1); font: var(--dsw-font-xxs-12, 11.5px/1.3 system-ui); color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }',
      '.slim-cm-diff-content { max-height: 220px; overflow-y: auto; overscroll-behavior: contain; padding: 10px 12px; white-space: pre-wrap; overflow-wrap: anywhere; font: var(--dsw-font-xxs-12, 12.5px/1.6 system-ui); color: var(--dsw-alias-label-primary); user-select: text; }',
      // Footer & Morphing Commit Button
      '.slim-cm-footer { flex: 0 0 auto; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 13px 20px; border-top: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.18)); background: var(--dsw-alias-bg-layer-1); flex-wrap: wrap; }',
      '.slim-cm-footer-info { font: var(--dsw-font-xxs-12, 12px/1.4 system-ui); color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }',
      '.slim-cm-footer-actions { display: flex; align-items: center; gap: 8px; }',
      '.slim-cm-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 32px; padding: 0 14px; border-radius: var(--dsw-radius-sm, 7px); border: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.32)); background: transparent; color: var(--dsw-alias-label-primary); font: var(--dsw-font-xxs-12, 13px/1 system-ui); font-weight: 500; cursor: pointer; transition: background-color 140ms var(--slim-ease-out), border-color 140ms var(--slim-ease-out), color 140ms var(--slim-ease-out), opacity 140ms var(--slim-ease-out), transform 110ms var(--slim-ease-out); }',
      '.slim-cm-btn:focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary, #2563eb)); outline-offset: 1px; }',
      '@media (hover: hover) and (pointer: fine) { .slim-cm-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.1)); } }',
      '.slim-cm-btn:active:not(:disabled) { transform: scale(0.97); }',
      '.slim-cm-btn:disabled { opacity: 0.45; cursor: not-allowed; }',
      '.slim-cm-btn-primary { border-color: transparent; background: var(--dsw-alias-brand-primary, #2563eb); color: var(--dsw-alias-label-primary-foreground, #ffffff); }',
      '@media (hover: hover) and (pointer: fine) { .slim-cm-btn-primary:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 88%, #000000); } }',
      '.slim-cm-btn-commit { min-width: 148px; }',
      '.slim-cm-btn-commit[data-commit-state="processing"] { opacity: 0.92; cursor: wait; }',
      '.slim-cm-btn-commit[data-commit-state="done"] { opacity: 1; background: var(--dsw-alias-state-success-primary, #10b981); color: #ffffff; cursor: default; }',
      '.slim-cm-btn-spinner { width: 13px; height: 13px; flex: none; box-sizing: border-box; border: 1.75px solid rgba(255, 255, 255, 0.34); border-top-color: currentColor; border-radius: 50%; animation: slim-cm-spin 720ms linear infinite; }',
      '.slim-cm-btn-check { width: 14px; height: 14px; flex: none; animation: slim-cm-check-pop 200ms var(--slim-ease-out); }',
      '.slim-cm-btn-sm { min-height: 26px; padding: 0 10px; font-size: 12px; }',
      '.slim-cm-badge { display: inline-flex; align-items: center; padding: 1px 7px; border-radius: 999px; font: var(--dsw-font-xxs-12, 11px/1.35 system-ui); font-weight: 500; background: color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 11%, transparent); color: var(--dsw-alias-brand-primary, #2563eb); }',
      '.slim-cm-badge[data-tone="error"] { background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 11%, transparent); color: var(--dsw-alias-state-error-primary, #dc2626); }',
      '.slim-cm-btn-danger { color: var(--dsw-alias-state-error-primary, #dc2626); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 34%, transparent); }',
      '@media (hover: hover) and (pointer: fine) { .slim-cm-btn-danger:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 10%, transparent); } }',
      '.slim-cm-details { margin-top: 8px; border-top: 0.5px dashed var(--dsw-alias-border-l2, rgba(128,128,128,0.28)); padding-top: 8px; }',
      '.slim-cm-details > summary { cursor: pointer; font: var(--dsw-font-xxs-12, 11.5px/1.4 system-ui); color: var(--dsw-alias-brand-primary, #2563eb); user-select: none; }',
      '.slim-cm-details-list { margin-top: 8px; display: flex; flex-direction: column; gap: 8px; }',
      '.slim-cm-details-label { font: var(--dsw-font-xxs-12, 11.5px/1.35 system-ui); font-weight: 600; color: var(--dsw-alias-label-secondary); margin-bottom: 4px; }',
      '.slim-cm-details-pre { margin: 0; padding: 8px 10px; border-radius: var(--dsw-radius-sm, 6px); border: 0.5px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); white-space: pre-wrap; overflow-wrap: anywhere; font: var(--dsw-font-xxs-12, 11.5px/1.5 ui-monospace, SFMono-Regular, monospace); color: var(--dsw-alias-label-primary); max-height: 200px; overflow-y: auto; overscroll-behavior: contain; user-select: text; }',
      '.slim-cm-chevron-wrap { display: inline-flex; justify-content: center; transition: transform 180ms var(--slim-ease-out); }',
      '.slim-cm-chevron-wrap[data-expanded="true"] { transform: rotate(180deg); }',
      '@media (max-width: 680px) { .slim-cm-kpi-strip { gap: 6px; } .slim-cm-kpi-card { padding: 7px 9px; gap: 2px; } .slim-cm-kpi-value { font-size: 13.5px; } .slim-cm-diff-grid { grid-template-columns: 1fr; } .slim-cm-preview-head, .slim-cm-preview-summary { grid-template-columns: 32px 1fr 68px 68px 80px 22px; padding: 9px 8px; } }',
      '@media (max-width: 440px) { .slim-cm-kpi-strip { grid-template-columns: 1fr; } }',
      '@media (max-height: 640px) { .slim-cm-backdrop { padding: 10px; } .slim-cm-dialog { max-height: calc(100vh - 20px); } .slim-cm-header { padding: 11px 16px 9px; } .slim-cm-body { padding: 10px 16px; gap: 10px; } .slim-cm-kpi-card { padding: 7px 10px; gap: 2px; } .slim-cm-kpi-value { font-size: 13.5px; } .slim-cm-footer { padding: 10px 16px; } .slim-cm-diff-content { max-height: 150px; } }',
      '@media (prefers-reduced-motion: reduce) { .slim-cm-backdrop, .slim-cm-dialog, .slim-cm-ring-spinner, .slim-cm-btn-spinner, .slim-cm-dialog .slim-cv-spinner, .slim-cm-progress-fill[data-indeterminate="true"], .slim-cm-btn-check, .slim-cm-dialog .slim-cv-copy-btn[data-copy-state="copied"] .slim-cv-copy-icon { animation: none; } .slim-cm-ring-spinner, .slim-cm-dialog .slim-cv-spinner { border-style: dashed; border-color: var(--dsw-alias-brand-primary, #2563eb); } .slim-cm-btn-spinner { border-style: dashed; border-color: currentColor; } .slim-cm-backdrop, .slim-cm-dialog, .slim-cm-tick-stem, .slim-cm-tick-band, .slim-cm-tick-crown, .slim-cm-segbar-seg, .slim-cm-progress-fill, .slim-cm-progress-row, .slim-cm-accordion, .slim-cm-checkbox, .slim-cm-chevron-wrap, .slim-cm-btn, .slim-cm-close, .slim-cm-dialog .slim-cv-chevron, .slim-cm-dialog .slim-cv-button { transition: none; } .slim-cm-progress-fill[data-indeterminate="true"] { width: 100%; opacity: 0.4; } }',
    ].join('\n')

    const COMPACT_DOCK_STYLES = [
      '.slim-cm-dock-pill { --slim-ease-out: cubic-bezier(0.23, 1, 0.32, 1); display: inline-flex; align-items: center; gap: 7px; height: 28px; box-sizing: border-box; max-width: 100%; padding: 0 6px 0 10px; border-radius: 999px; border: 0.5px solid color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 30%, transparent); background: color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 7%, var(--dsw-alias-bg-layer-1, #ffffff)); color: var(--dsw-alias-label-primary); font: var(--dsw-font-xxs-12, 12px/1 system-ui); font-variant-numeric: tabular-nums; animation: slim-dock-in 180ms var(--slim-ease-out); }',
      '.slim-cm-dock-pill[data-tone="ready"] { border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #10b981) 34%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #10b981) 7%, var(--dsw-alias-bg-layer-1, #ffffff)); }',
      '.slim-cm-dock-pill[data-tone="warn"] { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 38%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 7%, var(--dsw-alias-bg-layer-1, #ffffff)); }',
      '@keyframes slim-dock-in { from { opacity: 0; transform: translateY(3px) scale(0.97); } to { opacity: 1; transform: translateY(0) scale(1); } }',
      '@keyframes slim-dock-spin { to { transform: rotate(360deg); } }',
      '@keyframes slim-dock-indet { 0% { transform: translateX(-110%); } 100% { transform: translateX(310%); } }',
      '.slim-cm-dock-spinner { width: 11px; height: 11px; flex: none; box-sizing: border-box; border: 1.5px solid color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 28%, transparent); border-top-color: var(--dsw-alias-brand-primary, #2563eb); border-radius: 50%; animation: slim-dock-spin 720ms linear infinite; }',
      '.slim-cm-dock-dot { width: 7px; height: 7px; flex: none; border-radius: 50%; background: var(--dsw-alias-state-success-primary, #10b981); }',
      '.slim-cm-dock-dot[data-tone="warn"] { background: var(--dsw-alias-state-warn-primary, #d97706); }',
      '.slim-cm-dock-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      '.slim-cm-dock-bar { position: relative; width: 42px; height: 4px; flex: none; border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 18%, transparent); overflow: hidden; }',
      '.slim-cm-dock-bar-fill { height: 100%; border-radius: 999px; background: var(--dsw-alias-brand-primary, #2563eb); transition: width 220ms var(--slim-ease-out); }',
      '.slim-cm-dock-bar-fill[data-indeterminate="true"] { width: 42%; animation: slim-dock-indet 1.25s cubic-bezier(0.77, 0, 0.175, 1) infinite; transition: none; }',
      '.slim-cm-dock-btn { flex: none; height: 20px; padding: 0 8px; border-radius: 999px; border: 0.5px solid transparent; background: var(--dsw-alias-brand-primary, #2563eb); color: var(--dsw-alias-label-primary-foreground, #ffffff); font-size: 11px; font-weight: 500; line-height: 1; cursor: pointer; transition: opacity 130ms var(--slim-ease-out), transform 110ms var(--slim-ease-out); }',
      '.slim-cm-dock-btn:active { transform: scale(0.96); }',
      '@media (hover: hover) and (pointer: fine) { .slim-cm-dock-btn:hover { opacity: 0.9; } }',
      '.slim-cm-dock-btn-ghost { background: transparent; color: var(--dsw-alias-label-secondary); border-color: var(--dsw-alias-border-l2, rgba(128,128,128,0.28)); }',
      '@media (hover: hover) and (pointer: fine) { .slim-cm-dock-btn-ghost:hover { opacity: 1; color: var(--dsw-alias-state-error-primary, #dc2626); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 40%, transparent); } }',
      '@media (prefers-reduced-motion: reduce) { .slim-cm-dock-pill, .slim-cm-dock-spinner, .slim-cm-dock-bar-fill[data-indeterminate="true"] { animation: none; } .slim-cm-dock-spinner { border-style: dashed; border-color: var(--dsw-alias-brand-primary, #2563eb); } .slim-cm-dock-bar-fill, .slim-cm-dock-btn { transition: none; } .slim-cm-dock-bar-fill[data-indeterminate="true"] { width: 100%; opacity: 0.4; } }',
    ].join('\n')

    const ZH = {
      'view.compression': '压缩',
      'page.title': '压缩记忆',
      'page.subtitle': '查看当前会话的历史摘要、自动压缩记忆，以及每次压缩的执行情况。',
      'compaction.title': '历史摘要（主动压缩）',
      'compaction.emptyTitle': '尚未执行主动压缩',
      'compaction.emptyBody': '输入 /compact 可自由选择轮次或已有摘要进行压缩，并在预览确认后替换上下文。',
      'compaction.modeFull': '全量摘要',
      'compaction.modePartial': '分段摘要',
      'compaction.generation': '第 {gen} 代',
      'current.title': '自动压缩记忆',
      'current.covers': '更新至第 {turn} 轮',
      'current.mergedRange': '本次合并第 {start}～{end} 轮',
      'current.updated': '更新于 {time}',
      'current.chars': '{count} 字符',
      'current.emptyTitle': '还没有自动压缩记忆',
      'current.emptyBody': '完成一轮对话后，Essence 会自动压缩并在这里显示当前使用的工作记忆。',
      'current.emptyAfterCompactionTitle': '主动压缩后暂无新的自动记忆',
      'current.emptyAfterCompactionBody': '上述全量历史摘要已覆盖至第 {turn} 轮；下一轮对话结束后将从头累积新的自动压缩记忆。',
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
      'records.nonSlimTitle': '当前会话未使用 Essence 预设',
      'records.nonSlimBody': 'Essence 的压缩记录仅适用于 Essence 会话。',
      'status.waiting': '等待中',
      'status.compressing': '压缩中',
      'status.retrying': '重试中',
      'status.success': '成功',
      'status.failed': '失败',
      'status.cancelled': '已取消',
      'status.interrupted': '已中断',
      'kind.auto': '自动记忆',
      'kind.active': '主动摘要',
      'kind.currentActive': '当前生效',
      'kind.historicalActive': '历史版本',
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
      'record.range': '第 {start}～{end} 轮',
      'record.toggleExpand': '展开第 {turn} 轮压缩记录',
      'record.toggleCollapse': '收起第 {turn} 轮压缩记录',
      'record.toggleExpandRange': '展开第 {start}～{end} 轮压缩记录',
      'record.toggleCollapseRange': '收起第 {start}～{end} 轮压缩记录',
      'record.activeToggleExpand': '展开第 {turn} 轮主动压缩记录',
      'record.activeToggleCollapse': '收起第 {turn} 轮主动压缩记录',
      'record.activeToggleExpandRange': '展开第 {start}～{end} 轮主动压缩记录',
      'record.activeToggleCollapseRange': '收起第 {start}～{end} 轮主动压缩记录',
      'record.statusLabel': '状态',
      'record.reasonLabel': '触发方式',
      'record.reason.turn': '正常结束后自动压缩',
      'record.reason.catchUp': '补齐未压缩轮次',
      'record.reason.manual': '手动 /compact',
      'record.reason.active': '主动压缩 /compact',
      'record.reason.unknown': '—',
      'record.attemptsLabel': '尝试次数',
      'record.retriesLabel': '重试次数',
      'record.chunkCountLabel': '分批数',
      'record.inputLabel': '输入字符',
      'record.totalInputLabel': '总输入字符',
      'record.outputLabel': '输出字符',
      'record.totalOutputLabel': '累计输出字符',
      'record.inputTokensLabel': '输入 token',
      'record.outputTokensLabel': '输出 token',
      'record.cacheReadTokensLabel': '缓存读取 token',
      'record.cacheWriteTokensLabel': '缓存写入 token',
      'record.reasoningEffortLabel': '思考努力程度',
      'record.generatorLabel': '压缩模型',
      'record.updatedLabel': '最近更新',
      'record.finishedLabel': '完成时间',
      'record.errorLabel': '失败原因',
      'record.lastErrorLabel': '上次失败',
      'record.lastFailure': '上次失败：{message}',
      'record.memoryTitle': '第 {turn} 轮完成后的完整记忆',
      'record.memoryRangeTitle': '第 {start}～{end} 轮合并压缩后的完整记忆',
      'record.activeSummaryTitle': '主动压缩历史摘要',
      'record.memoryLoading': '正在读取完整记忆…',
      'record.memoryMissing': '没有找到这次压缩保存的完整记忆。',
      'record.summaryLabel': '归档正文',
      'record.summarySaveFailed': '压缩成功，但归档正文保存失败',
      'record.memoryEmpty': '这次压缩尚未生成可查看的完整记忆。',
      'record.memoryError': '完整记忆读取失败。',
      'record.noMemory': '这次压缩尚未成功，暂无完整记忆。',
      'record.failedImpactWithMemory': '这次压缩未完成，暂无本次完整记忆。当前有效记忆仍覆盖至第 {turn} 轮，原始对话记录已完整保留，不影响继续正常对话。',
      'record.failedImpactEmpty': '这次压缩未完成，当前尚无已提交的有效记忆。原始对话记录已完整保留，不影响继续正常对话。',
      'record.activeFailedImpact': '本次主动压缩未完成，原有历史摘要、自动记忆与原始对话记录均已保留，不影响继续正常对话。',
      'notice.autoFailedWithMemory': '第 {turn} 轮自动压缩失败（{reason}）。记忆覆盖至第 {covered} 轮，原文已保留。',
      'notice.autoFailedEmpty': '第 {turn} 轮自动压缩失败（{reason}）。尚无可用记忆，原文已保留。',
      'notice.autoFailedWithMemoryRange': '第 {start}～{end} 轮自动压缩失败（{reason}）。记忆覆盖至第 {covered} 轮，原文已保留。',
      'notice.autoFailedEmptyRange': '第 {start}～{end} 轮自动压缩失败（{reason}）。尚无可用记忆，原文已保留。',
      'notice.autoPausedWithMemory': '第 {turn} 轮自动压缩已暂停（{reason}），请切更大模型或运行 /compact 恢复；记忆至第 {covered} 轮，原文已保留。',
      'notice.autoPausedEmpty': '第 {turn} 轮自动压缩已暂停（{reason}），请切更大模型或运行 /compact 恢复；暂无记忆，原文已保留。',
      'notice.autoPausedWithMemoryRange': '第 {start}～{end} 轮自动压缩已暂停（{reason}），请切更大模型或运行 /compact 恢复；记忆至第 {covered} 轮，原文已保留。',
      'notice.autoPausedEmptyRange': '第 {start}～{end} 轮自动压缩已暂停（{reason}），请切更大模型或运行 /compact 恢复；暂无记忆，原文已保留。',
      'notice.contextLimit': '上下文过长，可尝试 /compact',
      'notice.outputLimit': '模型输出被截断',
      'notice.dismiss': '知道了',
      'live.now': '实时',
      'live.saved': '已保存',
      'error.unknown': '读取失败',
      'settings.nav': 'Essence',
      'settings.title': 'Essence 设置',
      'settings.subtitle': '管理新建会话的预设显示与自动压缩时机。',
      'settings.presetsTitle': '新建会话预设',
      'settings.presetGroupEssence': 'Essence 预设',
      'settings.presetGroupBuiltin': '系统内置预设',
      'settings.presetGroupOther': '其他插件预设',
      'settings.presetPtcLabel': 'Essence-PTC',
      'settings.presetPtcDesc': '在新建会话的预设列表中显示 Essence-PTC（代码工具编排模式）。',
      'settings.presetStandardLabel': 'Essence-标准',
      'settings.presetStandardDesc': '在新建会话的预设列表中显示 Essence-标准（直接工具调用模式）。',
      'settings.presetBuiltinStandardLabel': '标准模式',
      'settings.presetBuiltinStandardDesc': 'DSH 内置的直接工具调用模式。',
      'settings.presetBuiltinChatLabel': '聊天模式',
      'settings.presetBuiltinChatDesc': 'DSH 内置的轻量对话模式。',
      'settings.presetBuiltinPtcLabel': 'PTC 模式',
      'settings.presetBuiltinPtcDesc': 'DSH 内置的代码工具编排模式。',
      'settings.presetBuiltinMinimalLabel': '极简模式',
      'settings.presetBuiltinMinimalDesc': 'DSH 内置的精简工具模式。',
      'settings.presetBuiltinCordisLabel': '创造模式',
      'settings.presetBuiltinCordisDesc': 'DSH 内置的扩展与创造模式。',
      'settings.presetDefaultBadge': '当前默认',
      'settings.presetBrokenBadge': '异常',
      'settings.presetLastVisibleHint': '至少保留一个显示中的预设。',
      'settings.presetHiddenDefaultWarning': '未手动选择预设的新会话仍会使用当前默认预设「{name}」，且它也会从系统「设置 → Agent 预设」列表中隐藏；如需切换默认预设，请先打开目标预设再到系统预设设置中切换。',
      'settings.presetsHint': '关闭某个预设后仅在新建会话的预设列表中隐藏它，已创建的旧会话不受影响（记忆、历史回查与压缩页仍正常使用）。若当前软件默认预设被隐藏，未指定预设的新建会话仍会使用它，请在软件预设设置中另选默认预设。若当前已打开空白会话的预设列表未刷新，请新建会话或重启软件。',
      'settings.compressionTitle': '压缩策略',
      'settings.modeLabel': '记忆压缩模式',
      'settings.modeTools': '工具编辑（默认）',
      'settings.modeText': '直接输出（旧版）',
      'settings.modeDesc': '工具编辑：通过内存编辑工具只改动记忆变化的部分，减少重复输出；直接输出：每次让模型一次性输出整份新记忆。两者只影响自动压缩。',
      'settings.modeNote': '全局即时生效，切换后下一次自动压缩立即使用新模式，无需重开会话；手动 /compact 不受影响。',
      'settings.modelLabel': '自动压缩模型',
      'settings.modelDesc': '用于自动压缩（记忆提取）的模型；同时作为打开主动压缩弹窗时的初始默认模型，以及无界面执行 /compact 时的默认模型。选择「跟随当前会话」时使用当前会话选中的模型。',
      'settings.modelNote': '全局即时生效，切换后下一次自动压缩立即改用新模型；曾因旧模型失败而暂停（耗尽重试）的轮次会自动解除暂停。主动压缩弹窗内可临时改选其他模型，仅影响当次压缩，不会修改此处设置。',
      'settings.modelSavedUnavailable': '已保存：{name}（未在当前列表）',
      'settings.staticFallbackNote': '此处留空时，实际生效的是旧静态配置（summarizationProvider/summarizationModel）：{name}，并非跟随当前会话。如需改为跟随当前会话，请删除该静态配置（仅在插件配置/预设配置中）或在此处选择具体模型。',
      'settings.reasoningLabel': '自动压缩思考努力程度',
      'settings.reasoningDesc': '控制自动压缩请求发给模型的思考档位，同时作为主动压缩弹窗打开时的默认档位与无界面 /compact 的默认档位。不同模型支持的档位不同：选中目录中的具体模型后仅列出其实际支持的档位，切换模型时若原档位不受新模型支持会自动就近调整；若选择关闭（off）而模型不支持关闭，则改用其支持的最低档位；非推理模型会忽略该项，不会导致压缩失败。',
      'settings.reasoningNote': '全局即时生效，下一次自动压缩立即按新设置执行，无需重开会话；主动压缩弹窗与无界面 /compact 以此为默认，可在弹窗内临时覆盖。',
      'settings.reasoningUnsupported': '该模型不支持调节思考档位',
      'settings.reasoningDefault': '模型默认',
      'settings.reasoningFollow': '跟随当前会话',
      'settings.reasoningOff': '关闭（off）',
      'settings.reasoningMinimal': '极低（minimal）',
      'settings.reasoningLow': '低（low）',
      'settings.reasoningMedium': '中（medium）',
      'settings.reasoningHigh': '高（high）',
      'settings.reasoningXhigh': '极高（xhigh）',
      'settings.reasoningMax': '最大（max）',
      'settings.delayLabel': '自动压缩延迟轮数',
      'settings.delayDesc': '按压缩单位保留最近指定组数的完整工具记录。一组从上次正常结束到下一次正常结束；中途报错、停止或中断的轮次会与后续正常结束轮一起压缩。填 0 表示正常结束后立即压缩。',
      'settings.delayNote': '仅对新建会话生效，手动 /compact 不受影响。合法范围：0–100 轮。',
      'settings.delayError': '请输入 0 到 100 之间的整数。',
      'settings.delayMinus': '减少一轮',
      'settings.delayPlus': '增加一轮',
      'settings.includeCompactionUsageLabel': 'Token 用量统计包含压缩调用',
      'settings.includeCompactionUsageDesc': '输入框底栏的「Token 用量」将合并主对话与本会话全部压缩调用（自动压缩与手动 /compact）的用量和缓存命中率，并在弹窗底部注明其中压缩用量；关闭后仅显示主对话原生用量。',
      'settings.includeCompactionUsageNote': '全局即时生效，切换后无需重启。',
      'settings.shellTitle': '命令执行环境',
      'settings.gitBashLabel': '完全权限下改用 Git Bash',
      'settings.gitBashDesc': '仅在 Windows 生效。开启后，处于「完全权限（danger-full-access）」的 Essence 会话自动改用 Git Bash 执行命令（模型只看到 bash，隐藏 pwsh）；非完全权限或未检测到 Git Bash 时自动回退为 pwsh。',
      'settings.gitBashNote': '即时保存并同步到当前已挂载的 Essence 会话，无需重启。会话中途切换权限时，工具清单会随之切换，导致下一步提示词前缀缓存重新计算一次。',
      'settings.gitBashDetected': '当前检测到 Git Bash：{path}',
      'settings.gitBashNotFound': '未检测到可用的 Git Bash（已排除 WSL 的 System32\\bash.exe），当前仍自动使用 pwsh。',
      'settings.gitBashRefresh': '重新检测',
      'settings.gitBashRefreshing': '检测中…',
      'settings.gitBashBadgeDetected': '已检测',
      'settings.gitBashBadgeMissing': '未检测到',
      'settings.gitBashBadgeUsrBin': 'usr\\bin 回退',
      'settings.loading': '正在读取 Essence 设置…',
      'settings.loadError': '读取 Essence 设置失败，当前显示默认值。',
      'settings.saveError': '保存 Essence 设置失败，请稍后重试。',
      'settings.retry': '重试',
      'compact.retry': '重试',
      'compact.modelLabel': '模型',
      'compact.reasoningLabel': '思考努力程度',
      'compact.settingsDefault': '沿用设置页默认',
      'compact.settingsLoadFailed': '默认设置读取失败，将沿用设置页配置，或手动选择。',
      'compact.titleSelect': '主动压缩 · 选择轮次',
      'compact.subtitleSelect': '单击独立压缩，拖选合并。模型默认参考全部精简历史和补充记忆，确认后只替换选中内容。',
      'compact.titleGenerating': '正在生成压缩摘要',
      'compact.subtitleGenerating': '各选区正在独立生成候选摘要；可暂时收起继续聊天，生成完成后再回来确认。',
      'compact.titlePreview': '压缩结果预览与确认',
      'compact.subtitlePreview': '以下为候选摘要，尚未替换原有历史；可暂时收起继续聊天，或勾选后确认替换。',
      'compact.closeAria': '关闭',
      'compact.minimizeAria': '暂时收起',
      'compact.minimizeTitle': '暂时收起（保留当前进度/预览）',
      'compact.inspectError': '读取对话轮次失败',
      'compact.inspectLoading': '正在读取当前会话轮次…',
      'compact.emptyTitle': '当前还没有可压缩的已完成轮次',
      'compact.emptyBody': '请先完成至少一轮对话后再使用 /compact 主动压缩。',
      'compact.selectAll': '一键全选',
      'compact.clearSelection': '清空选择',
      'compact.densityComfort': '舒适间距',
      'compact.densityCompact': '紧凑刻度',
      'compact.legendTurn': '单轮对话',
      'compact.legendSummary': '已有摘要',
      'compact.dragSelecting': '正在拖选：{range}',
      'compact.dragMerge': '合并为 1 份摘要',
      'compact.dragMergeReplace': '合并为 1 份摘要 · 替换重叠选区',
      'compact.summaryGen': '已有摘要 · 第 {gen} 代',
      'compact.tagDeferred': '延迟压缩 · 含工具记录',
      'compact.tagUncompressed': '未自动压缩 · 含工具记录',
      'compact.tagCompressed': '已自动压缩',
      'compact.tokensApprox': '约 {count} tokens',
      'compact.tooltipHint': '悬停刻度查看轮次预览 · 单击独立压缩 · 按住拖动合并区间',
      'compact.rulerAria': '对话轮次刻度尺',
      'compact.optionSummarySuffix': '（已有摘要）',
      'compact.contextEstPrefix': '当前可见上下文约 ',
      'compact.contextEstSuffix': ' tokens（估算）',
      'compact.selectedEstPrefix': '已选约 ',
      'compact.selectedEstShare': ' tokens（占 ',
      'compact.selectedEstClose': '）',
      'compact.clickToSeeShare': '点击或拖选刻度以查看占比',
      'compact.segbarTitle': '#{index} {range} · 约 {tokens} tokens',
      'compact.tasksSelected': '已选压缩任务（将生成 {count} 份独立摘要）',
      'compact.tasksEmpty': '尚未选择任何轮次',
      'compact.removeTaskAria': '移除任务 #{index}',
      'compact.typeMerge': '区间合并',
      'compact.typeRecompact': '摘要再压缩',
      'compact.typeFull': '全量压缩',
      'compact.typeSingle': '单轮压缩',
      'compact.startingTitle': '正在启动压缩任务…',
      'compact.preparing': '准备中',
      'compact.startingStatus': '启动中…',
      'compact.beforeTokens': ' · 压缩前约 {count} tokens',
      'compact.invalidated': ' · 已失效',
      'compact.generatingTitle': '正在生成摘要（已完成 {completed} / {total}）',
      'compact.generatingStatus': '生成中…',
      'compact.groupStale': '已过期：{reason}',
      'compact.groupHistoryChanged': '历史已变化',
      'compact.groupDone': '已完成 · ~{count} tokens',
      'compact.groupFailed': '失败：{reason}',
      'compact.groupUnknownError': '未知错误',
      'compact.groupCancelled': '已取消',
      'compact.groupPending': '等待中',
      'compact.turnLabel': '第 {label} 轮',
      'compact.refreshingPreview': '正在校验预览与当前历史的一致性…',
      'compact.previewExpired': '之前的预览已过期或已被释放，请重新选择轮次。',
      'compact.previewRefreshError': '校验当前历史失败：{message}',
      'compact.kpiBefore': '已勾选替换前估算',
      'compact.kpiAfter': '已勾选替换后估算',
      'compact.kpiNet': '预计净变化',
      'compact.unchecked': '未勾选',
      'compact.savedLabel': '节省 ',
      'compact.flatLabel': '持平 0%',
      'compact.increasedLabel': '增加 ',
      'compact.colReplace': '替换',
      'compact.colTurn': '轮次',
      'compact.colBefore': '压缩前(估)',
      'compact.colAfter': '压缩后(估)',
      'compact.colDelta': '变化',
      'compact.deltaStale': '已过期',
      'compact.deltaFailed': '失败',
      'compact.deltaSaved': '节省 {pct}%',
      'compact.deltaFlat': '持平 0%',
      'compact.deltaIncreased': '增加 {pct}%',
      'compact.badgeRecompact': '二次压缩',
      'compact.badgeFull': '全量',
      'compact.replaceAria': '替换 {label}',
      'compact.unchecked.tokens_flat': '压缩后预估上下文占用与压缩前持平，默认不勾选',
      'compact.unchecked.memory_preserved_increase': '预览期间已生成更新的自动补充记忆将被保留，按当前上下文核算净占用反而增加，默认不勾选',
      'compact.unchecked.tokens_increased': '压缩后预估上下文占用反而增加，默认不勾选',
      'compact.stale.history_changed': '原始历史在预览期间发生了变化，已阻止替换，请重新选择压缩',
      'compact.stale.summary_changed': '涉及的已有摘要在预览期间已被其他操作更新，已阻止替换，请重新选择压缩',
      'compact.err.PREVIEW_NOT_FOUND': '找不到对应的主动压缩预览，可能已过期或已被放弃',
      'compact.err.PREVIEW_STALE': '所选轮次或已有摘要在预览期间发生了变化，请刷新后重新选择',
      'compact.err.PREVIEW_RUNNING': '预览仍在生成中，请等待生成完成后再确认替换',
      'compact.err.AGENT_BUSY': '已有主动压缩正在执行，请等待当前操作完成',
      'compact.err.NO_CLOSED_ROUNDS': '当前还没有已完成的轮次，无法执行主动压缩',
      'compact.err.EMPTY_SELECTION': '请至少选择一项后再继续',
      'compact.err.INVALID_SELECTION': '包含无效或已失效的选区，请刷新后重新选择',
      'compact.err.OVERLAPPING_SELECTION': '不同压缩任务之间存在重叠轮次，请调整选区',
      'compact.err.GROUP_NOT_READY': '所选条目未成功生成摘要，无法替换',
      'compact.err.CANCELLED': '主动压缩已取消',
      'compact.err.SESSION_CLOSED': 'Essence 会话已关闭，无法执行操作',
      'compact.err.not-slim': '当前会话未启用 Essence 预设',
      'compact.err.CONTEXT_WINDOW_EXCEEDED': '上下文超出模型窗口上限，请缩小选区后重试',
      'compact.err.INCOMPLETE_STREAM': '压缩模型输出意外中断，未提交不完整摘要',
      'compact.err.MAX_TOKENS': '压缩模型输出达到长度上限，未提交不完整摘要',
      'compact.err.invalid-request': '请求参数无效，请刷新后重试',
      'compact.err.internal': '服务内部错误，请稍后重试',
      'usage.label': 'Token 用量',
      'usage.cacheHitPill': '缓存命中 {percent}%',
      'usage.cacheHit': '缓存命中',
      'usage.input': '未缓存输入',
      'usage.cacheRead': '缓存读取',
      'usage.cacheWrite': '缓存写入',
      'usage.output': '输出',
      'usage.count': '{count} tok',
      'usage.compressionPart': '其中压缩用量 {count} tok',
      'wait.label': '正在压缩上一轮记忆，完成后自动继续',
      'compact.staleReasonFallback': '历史已变化，无法替换',
      'compact.failedReasonFallback': '压缩失败',
      'compact.stalePaneHead': '第 {label} 轮 · 候选已失效',
      'compact.staleCleared': '已清除失效内容',
      'compact.stalePaneBody': '{reason} 请放弃本条或重新运行 /compact 选择当前有效轮次。',
      'compact.staleBodyFallback': '原始历史已撤回或修改，原候选摘要及工作记录已清除。',
      'compact.oldSummary': '旧摘要原文',
      'compact.beforeContent': '压缩前内容',
      'compact.beforeMainEst': '主请求约 {count} tokens',
      'compact.beforeInputChars': ' · 压缩输入 {count} 字符',
      'compact.emptyContent': '（无内容）',
      'compact.expandDetails': '展开查看选中轮次的完整工作记录（含工具调用与结果，共 {count} 字符）',
      'compact.newSummary': '新生成摘要',
      'compact.notGenerated': '未生成',
      'compact.failedSummaryFallback': '本次压缩失败，未生成新摘要。',
      'compact.footerSelectSummary': '已选 {count} 项任务 · 压缩前约 ',
      'compact.footerSelectSuffix': ' tokens（估算）',
      'compact.footerSelectEmpty': '请选择至少一个刻度或拖动选择区间',
      'compact.cancel': '取消',
      'compact.start': '开始压缩',
      'compact.footerGenerating': '正在调用压缩模型，尚未改动原有历史',
      'compact.minimize': '暂时收起',
      'compact.cancelGeneration': '取消生成',
      'compact.footerValidating': '正在校验当前历史，请稍候…',
      'compact.footerValidationFailed': '预览校验失败，请点重试，校验通过后再提交',
      'compact.footerCheckedPrefix': '已勾选 {checked} / {total} 项 · ',
      'compact.footerRelease': '预计释放约 ',
      'compact.footerIncrease': '预计增加约 ',
      'compact.footerTokens': ' tokens',
      'compact.footerUnchecked': '未勾选任何替换项（可暂时收起、勾选或全部放弃）',
      'compact.discardAll': '全部放弃',
      'compact.committing': '正在替换…',
      'compact.committed': '已替换',
      'compact.commitSelected': '替换已勾选内容',
      'compact.startError': '启动主动压缩失败',
      'compact.progressError': '读取压缩进度失败',
      'compact.pollError': '读取压缩进度失败（后台任务可能仍在运行）：{message}',
      'compact.selectionAdjusted': '对话历史已更新，已自动移除 {count} 个无法对应的选区',
      'compact.commitError': '替换失败，请重试',
      'compact.dockRunning': '主动压缩中 {completed}/{total}',
      'compact.dockStarting': '主动压缩启动中…',
      'compact.dockPollError': '进度同步中断：{error}',
      'compact.dockError': '主动压缩失败：{error}',
      'compact.dockReady': '预览待确认 · {count} 项可用',
      'compact.dockViewProgress': '查看进度',
      'compact.dockView': '查看',
      'compact.dockResume': '恢复预览',
      'compact.dockCancel': '取消',
      'compact.dockClose': '关闭',
      'compact.dockDiscard': '放弃',
      'tab.overview': '总览与记录',
      'tab.context': '发送上下文',
      'context.loading': '正在读取实际发送上下文…',
      'context.error': '读取发送上下文失败，请重试。',
      'context.refresh': '刷新',
      'context.refreshAria': '刷新发送上下文',
      'context.delay': '延迟保留 {count} 轮',
      'context.headerSummary': '基础头部：规则 {rules} · 技能目录 {catalogs} · 环境 {runtime}（共 {chars} 字符）',
      'context.retainedTotals': '插件/系统保留：{count} 条 · {chars} 字符 · 约 {tokens} tokens',
      'context.modifiedTotals': '插件修改/注入：{chars} 字符 · 约 {tokens} tokens',
      'context.historyTotals': '历史区合计：{chars} 字符 · 约 {tokens} tokens',
      'context.filterModified': '仅插件修改/注入',
      'context.filterAll': '全部时间线（含延迟保留轮）',
      'context.badge.active': '主动摘要',
      'context.badge.memory': '自动记忆',
      'context.badge.slim': '精简问答',
      'context.badge.archive': '归档提示',
      'context.badge.deferred': '延迟保留',
      'context.reason.delay': '延迟保护',
      'context.reason.pending': '待定异常',
      'context.incomplete': '未正常完成',
      'context.meta.tools': '工具调用 {count} 次',
      'context.meta.messages': '{count} 条消息',
      'context.meta.chars': '{count} 字符',
      'context.meta.tokens': '约 {count} tokens',
      'context.meta.rounds': '{count} 轮',
      'context.memoryTitle': '补充记忆（更新至第 {turn} 轮）',
      'context.archiveTitle': '归档提示（第 {range} 轮）',
      'context.deferredNote': '未精简（不展示长工具原文，仅显示预览与统计）',
      'context.exactSentLabel': '实际发送给主模型的文本',
      'context.expandAria': '展开 {title}',
      'context.collapseAria': '收起 {title}',
      'context.emptyTitle': '当前暂无历史修改区内容',
      'context.emptyBody': '完成至少一轮对话或执行 /compact 后，这里会按真实发送顺序显示主模型实际收到的内容。',
      'context.emptyFilteredTitle': '当前筛选下没有可显示的条目',
      'context.emptyFilteredBody': '可切换到“全部时间线（含延迟保留轮）”查看延迟保护中的轮次。',
      'context.coldTitle': '会话未在运行，无法读取实时发送顺序',
      'context.coldBody': '请重新打开或继续该会话后再查看主请求的完整实时顺序。',
      'context.coldSaved': '已保存并校验：主动摘要 {compactions} 段 · 自动记忆 {memories} 份 · 共 {chars} 字符（约 {tokens} tokens）',
      'context.count.active': '主动摘要 {count}',
      'context.count.memory': '自动记忆 {count}',
      'context.count.slim': '精简问答 {count}',
      'context.count.archive': '归档提示 {count}',
      'context.count.deferred': '延迟保留 {count}',
    }

    const EN = {
      'view.compression': 'Compression',
      'page.title': 'Compression memory',
      'page.subtitle': 'Inspect this session’s historical summaries, automatic compression memory, and compression history.',
      'compaction.title': 'Historical summaries (active /compact)',
      'compaction.emptyTitle': 'No historical summary yet',
      'compaction.emptyBody': 'Run /compact to select turns or existing summaries, preview token savings, and confirm replacement.',
      'compaction.modeFull': 'Full summary',
      'compaction.modePartial': 'Segment summary',
      'compaction.generation': 'Gen {gen}',
      'current.title': 'Automatic compression memory',
      'current.covers': 'Updated through turn {turn}',
      'current.mergedRange': 'Merged turns {start}–{end} in this update',
      'current.updated': 'Updated {time}',
      'current.chars': '{count} characters',
      'current.emptyTitle': 'No automatic compression memory yet',
      'current.emptyBody': 'After a round completes, Essence compresses it automatically and shows the current working memory here.',
      'current.emptyAfterCompactionTitle': 'No new automatic memory since active compaction',
      'current.emptyAfterCompactionBody': 'The full historical summary above covers through turn {turn}. Fresh working memory will accumulate starting next turn.',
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
      'records.nonSlimTitle': 'This session does not use the Essence preset',
      'records.nonSlimBody': 'Essence compression history applies only to Essence sessions.',
      'status.waiting': 'Waiting',
      'status.compressing': 'Compressing',
      'status.retrying': 'Retrying',
      'status.success': 'Succeeded',
      'status.failed': 'Failed',
      'status.cancelled': 'Cancelled',
      'status.interrupted': 'Interrupted',
      'kind.auto': 'Auto memory',
      'kind.active': 'Historical summary',
      'kind.currentActive': 'Active',
      'kind.historicalActive': 'Superseded',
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
      'record.range': 'Turns {start}–{end}',
      'record.toggleExpand': 'Expand compression record for turn {turn}',
      'record.toggleCollapse': 'Collapse compression record for turn {turn}',
      'record.toggleExpandRange': 'Expand compression record for turns {start}–{end}',
      'record.toggleCollapseRange': 'Collapse compression record for turns {start}–{end}',
      'record.activeToggleExpand': 'Expand active compaction record for turn {turn}',
      'record.activeToggleCollapse': 'Collapse active compaction record for turn {turn}',
      'record.activeToggleExpandRange': 'Expand active compaction record for turns {start}–{end}',
      'record.activeToggleCollapseRange': 'Collapse active compaction record for turns {start}–{end}',
      'record.statusLabel': 'Status',
      'record.reasonLabel': 'Triggered by',
      'record.reason.turn': 'Automatic compression after normal completion',
      'record.reason.catchUp': 'Catch-up for an uncompressed round',
      'record.reason.manual': 'Manual /compact',
      'record.reason.active': 'Active compaction /compact',
      'record.reason.unknown': '—',
      'record.attemptsLabel': 'Attempts',
      'record.retriesLabel': 'Retries',
      'record.chunkCountLabel': 'Batches',
      'record.inputLabel': 'Input characters',
      'record.totalInputLabel': 'Total input characters',
      'record.outputLabel': 'Output characters',
      'record.totalOutputLabel': 'Total output characters',
      'record.inputTokensLabel': 'Input tokens',
      'record.outputTokensLabel': 'Output tokens',
      'record.cacheReadTokensLabel': 'Cache read tokens',
      'record.cacheWriteTokensLabel': 'Cache write tokens',
      'record.reasoningEffortLabel': 'Reasoning effort',
      'record.generatorLabel': 'Compression model',
      'record.updatedLabel': 'Last updated',
      'record.finishedLabel': 'Finished',
      'record.errorLabel': 'Failure reason',
      'record.lastErrorLabel': 'Previous failure',
      'record.lastFailure': 'Last failure: {message}',
      'record.memoryTitle': 'Full memory after turn {turn}',
      'record.memoryRangeTitle': 'Full memory after compressing turns {start}–{end}',
      'record.activeSummaryTitle': 'Active historical summary',
      'record.memoryLoading': 'Loading full memory…',
      'record.memoryMissing': 'No saved full memory was found for this compression.',
      'record.summaryLabel': 'Archived text',
      'record.summarySaveFailed': 'Compression succeeded, but the archived full text could not be saved.',
      'record.memoryEmpty': 'This compression has not produced a viewable full memory yet.',
      'record.memoryError': 'Could not load the full memory.',
      'record.noMemory': 'This compression has not succeeded yet, so there is no full memory.',
      'record.failedImpactWithMemory': 'This compression did not finish, so it has no full memory. Current valid memory still covers through turn {turn}, verbatim conversation records remain intact, and normal chat is unaffected.',
      'record.failedImpactEmpty': 'This compression did not finish and no valid memory is committed yet. Verbatim conversation records remain intact and normal chat is unaffected.',
      'record.activeFailedImpact': 'Active compaction did not complete. Existing historical summary, automatic memory, and verbatim history remain intact.',
      'notice.autoFailedWithMemory': 'Turn {turn} auto-compression failed ({reason}). Valid memory still covers through turn {covered}; raw history is intact. See the Compression tab for details.',
      'notice.autoFailedEmpty': 'Turn {turn} auto-compression failed ({reason}). No memory committed yet; raw history is intact. See the Compression tab for details.',
      'notice.autoFailedWithMemoryRange': 'Turns {start}–{end} auto-compression failed ({reason}). Valid memory still covers through turn {covered}; raw history is intact. See the Compression tab for details.',
      'notice.autoFailedEmptyRange': 'Turns {start}–{end} auto-compression failed ({reason}). No memory committed yet; raw history is intact. See the Compression tab for details.',
      'notice.autoPausedWithMemory': 'Turn {turn} auto-compression paused ({reason}); switch to a larger model or run /compact to resume. Memory through turn {covered}; originals kept.',
      'notice.autoPausedEmpty': 'Turn {turn} auto-compression paused ({reason}); switch to a larger model or run /compact to resume. No memory yet; originals kept.',
      'notice.autoPausedWithMemoryRange': 'Turns {start}–{end} auto-compression paused ({reason}); switch to a larger model or run /compact to resume. Memory through turn {covered}; originals kept.',
      'notice.autoPausedEmptyRange': 'Turns {start}–{end} auto-compression paused ({reason}); switch to a larger model or run /compact to resume. No memory yet; originals kept.',
      'notice.contextLimit': 'context too long, try /compact',
      'notice.outputLimit': 'model output was truncated',
      'notice.dismiss': 'Dismiss',
      'live.now': 'Live',
      'live.saved': 'Saved',
      'error.unknown': 'Could not load',
      'settings.nav': 'Essence',
      'settings.title': 'Essence settings',
      'settings.subtitle': 'Manage preset visibility for new sessions and automatic compression timing.',
      'settings.presetsTitle': 'New-session presets',
      'settings.presetGroupEssence': 'Essence presets',
      'settings.presetGroupBuiltin': 'Built-in presets',
      'settings.presetGroupOther': 'Other plugin presets',
      'settings.presetPtcLabel': 'Essence-PTC',
      'settings.presetPtcDesc': 'Show Essence-PTC (code-orchestrated tool mode) in the new-session preset list.',
      'settings.presetStandardLabel': 'Essence-Standard',
      'settings.presetStandardDesc': 'Show Essence-Standard (direct tool-calling mode) in the new-session preset list.',
      'settings.presetBuiltinStandardLabel': 'Standard mode',
      'settings.presetBuiltinStandardDesc': 'Built-in direct tool-calling mode.',
      'settings.presetBuiltinChatLabel': 'Chat mode',
      'settings.presetBuiltinChatDesc': 'Built-in lightweight conversation mode.',
      'settings.presetBuiltinPtcLabel': 'PTC mode',
      'settings.presetBuiltinPtcDesc': 'Built-in code-orchestrated tool mode.',
      'settings.presetBuiltinMinimalLabel': 'Minimal mode',
      'settings.presetBuiltinMinimalDesc': 'Built-in minimal tool mode.',
      'settings.presetBuiltinCordisLabel': 'Creator mode',
      'settings.presetBuiltinCordisDesc': 'Built-in extension and creator mode.',
      'settings.presetDefaultBadge': 'Default',
      'settings.presetBrokenBadge': 'Broken',
      'settings.presetLastVisibleHint': 'Keep at least one visible preset.',
      'settings.presetHiddenDefaultWarning': 'New sessions created without choosing a preset will still use the current default preset "{name}", and it will also be hidden from Settings → Agent Presets. To switch the default preset, show the target preset first and change it in system preset settings.',
      'settings.presetsHint': 'Turning off a preset only hides it from the new-session preset list. Existing sessions continue to work normally (memory, history lookup, and the Compression tab are unaffected). If your current default preset is hidden, new sessions created without choosing a preset will keep using it—select another default preset in app preset settings. Open a new session or restart if an already-open blank session picker has not refreshed.',
      'settings.compressionTitle': 'Compression',
      'settings.modeLabel': 'Memory compression mode',
      'settings.modeTools': 'Tool editing (default)',
      'settings.modeText': 'Direct output (legacy)',
      'settings.modeDesc': 'Tool editing: update only changed parts of memory through in-memory edit tools to cut repeated output. Direct output: have the model rewrite the entire memory text each time. Applies to automatic compression only.',
      'settings.modeNote': 'Global and applied immediately: the next automatic compression uses the new mode without reopening sessions. Manual /compact is unaffected.',
      'settings.modelLabel': 'Automatic compression model',
      'settings.modelDesc': 'Model used for automatic compression (memory extraction); also the initial default when the active-compaction dialog opens and when /compact runs without a UI. Follow current session uses the model selected for this session.',
      'settings.modelNote': 'Applies immediately: the next automatic compression uses the new model, and units paused after exhausting retries on the previous model resume automatically. The active-compaction dialog can temporarily pick another model for that run only; this setting stays unchanged.',
      'settings.modelSavedUnavailable': 'Saved: {name} (not in current list)',
      'settings.staticFallbackNote': 'This field is blank, so the legacy static config (summarizationProvider/summarizationModel) is currently in effect: {name} — not "follow current session". Remove that static config (plugin/preset config only) or pick a model here to change this.',
      'settings.reasoningLabel': 'Automatic compression reasoning effort',
      'settings.reasoningDesc': 'Controls the reasoning effort sent with automatic compression requests, and is also the default when the active-compaction dialog opens or /compact runs without a UI. Supported levels vary by model: with a catalog model selected only its supported levels are listed, and switching models auto-adjusts an unsupported level to the closest match; if Off is unsupported, the lowest supported level is used instead. Non-reasoning models ignore this setting without failing compression.',
      'settings.reasoningNote': 'Global and applied immediately: the next automatic compression uses the new setting without reopening sessions. The active-compaction dialog and headless /compact start from this default and can override it per run.',
      'settings.reasoningUnsupported': 'This model does not support reasoning effort levels',
      'settings.reasoningDefault': 'Model default',
      'settings.reasoningFollow': 'Follow current session',
      'settings.reasoningOff': 'Off',
      'settings.reasoningMinimal': 'Minimal',
      'settings.reasoningLow': 'Low',
      'settings.reasoningMedium': 'Medium',
      'settings.reasoningHigh': 'High',
      'settings.reasoningXhigh': 'Extra high (xhigh)',
      'settings.reasoningMax': 'Max',
      'settings.delayLabel': 'Automatic compression delay (turns)',
      'settings.delayDesc': 'Keep full tool traces for this many recent compression units. A unit runs from the previous normal completion to the next normal completion, so failed, stopped or interrupted turns are compressed with the following normal turn. Use 0 to compress right after normal completion.',
      'settings.delayNote': 'Applies to new sessions only. Manual /compact is unaffected. Valid range: 0–100 turns.',
      'settings.delayError': 'Enter an integer between 0 and 100.',
      'settings.delayMinus': 'Decrease by one turn',
      'settings.delayPlus': 'Increase by one turn',
      'settings.includeCompactionUsageLabel': 'Include compaction in token usage',
      'settings.includeCompactionUsageDesc': 'The Token usage pill in the composer merges main-conversation usage with all compression calls in this session (automatic compression and manual /compact), including the cache-hit rate, and notes the compaction-only subtotal at the bottom of the dialog. When off, only native main-conversation usage is shown.',
      'settings.includeCompactionUsageNote': 'Applies immediately without a restart.',
      'settings.shellTitle': 'Command shell',
      'settings.gitBashLabel': 'Use Git Bash in full-access mode',
      'settings.gitBashDesc': 'Windows only. When enabled, Essence sessions in full-access mode (danger-full-access) automatically switch to Git Bash (exposing bash and hiding pwsh). Other permission modes or hosts without Git Bash fall back to pwsh.',
      'settings.gitBashNote': 'Saved and synced immediately to active Essence sessions without restarting. Switching permission mode mid-session changes the tool list, triggering one prompt prefix-cache rebuild on the next step.',
      'settings.gitBashDetected': 'Detected Git Bash: {path}',
      'settings.gitBashNotFound': 'No usable Git Bash detected (WSL System32\\bash.exe is excluded); sessions continue using pwsh.',
      'settings.gitBashRefresh': 'Re-detect',
      'settings.gitBashRefreshing': 'Checking…',
      'settings.gitBashBadgeDetected': 'Detected',
      'settings.gitBashBadgeMissing': 'Not found',
      'settings.gitBashBadgeUsrBin': 'usr\\bin fallback',
      'settings.loading': 'Loading Essence settings…',
      'settings.loadError': 'Could not load Essence settings; showing defaults.',
      'settings.saveError': 'Could not save Essence settings. Please try again.',
      'settings.retry': 'Retry',
      'compact.retry': 'Retry',
      'compact.modelLabel': 'Model',
      'compact.reasoningLabel': 'Reasoning effort',
      'compact.settingsDefault': 'Use settings page default',
      'compact.settingsLoadFailed': 'Could not load default settings; the settings page configuration will be used, or choose manually.',
      'compact.titleSelect': 'Active Compaction · Select Turns',
      'compact.subtitleSelect': 'Click a turn to compact it alone, or drag to merge a range. The model sees all condensed history and memory, and only replaces what you confirm.',
      'compact.titleGenerating': 'Generating Compaction Summaries',
      'compact.subtitleGenerating': 'Each range is generating a candidate summary independently. You can minimize this dialog to keep chatting and return later to confirm.',
      'compact.titlePreview': 'Preview & Confirm Compaction',
      'compact.subtitlePreview': 'These are candidate summaries and have not replaced history yet. Minimize to keep chatting, or select items to replace.',
      'compact.closeAria': 'Close',
      'compact.minimizeAria': 'Minimize',
      'compact.minimizeTitle': 'Minimize (keeps current progress/preview)',
      'compact.inspectError': 'Failed to load conversation turns',
      'compact.inspectLoading': 'Loading session turns…',
      'compact.emptyTitle': 'No completed turns available to compact yet',
      'compact.emptyBody': 'Finish at least one conversation turn before running /compact.',
      'compact.selectAll': 'Select all',
      'compact.clearSelection': 'Clear',
      'compact.densityComfort': 'Comfortable',
      'compact.densityCompact': 'Compact',
      'compact.legendTurn': 'Single turn',
      'compact.legendSummary': 'Existing summary',
      'compact.dragSelecting': 'Selecting: {range}',
      'compact.dragMerge': 'Merge into 1 summary',
      'compact.dragMergeReplace': 'Merge into 1 summary · replaces overlap',
      'compact.summaryGen': 'Summary · gen {gen}',
      'compact.tagDeferred': 'Deferred · includes tool logs',
      'compact.tagUncompressed': 'Not auto-compressed · includes tool logs',
      'compact.tagCompressed': 'Auto-compressed',
      'compact.tokensApprox': '~{count} tokens',
      'compact.tooltipHint': 'Hover a tick to preview · click for single turn · drag to merge a range',
      'compact.rulerAria': 'Conversation turn ruler',
      'compact.optionSummarySuffix': ' (existing summary)',
      'compact.contextEstPrefix': 'Visible context ~',
      'compact.contextEstSuffix': ' tokens (est.)',
      'compact.selectedEstPrefix': 'Selected ~',
      'compact.selectedEstShare': ' tokens (',
      'compact.selectedEstClose': ')',
      'compact.clickToSeeShare': 'Click or drag ticks to estimate share',
      'compact.segbarTitle': '#{index} {range} · ~{tokens} tokens',
      'compact.tasksSelected': 'Selected tasks ({count} independent summaries)',
      'compact.tasksEmpty': 'No turns selected yet',
      'compact.removeTaskAria': 'Remove task #{index}',
      'compact.typeMerge': 'Range merge',
      'compact.typeRecompact': 'Re-compact summary',
      'compact.typeFull': 'Full compaction',
      'compact.typeSingle': 'Single turn',
      'compact.startingTitle': 'Starting compaction tasks…',
      'compact.preparing': 'Preparing',
      'compact.startingStatus': 'Starting…',
      'compact.beforeTokens': ' · ~{count} tokens before',
      'compact.invalidated': ' · stale',
      'compact.generatingTitle': 'Generating summaries ({completed} / {total} done)',
      'compact.generatingStatus': 'Running…',
      'compact.groupStale': 'Stale: {reason}',
      'compact.groupHistoryChanged': 'history changed',
      'compact.groupDone': 'Done · ~{count} tokens',
      'compact.groupFailed': 'Failed: {reason}',
      'compact.groupUnknownError': 'unknown error',
      'compact.groupCancelled': 'Cancelled',
      'compact.groupPending': 'Pending',
      'compact.turnLabel': 'Turn {label}',
      'compact.refreshingPreview': 'Validating preview against current history…',
      'compact.previewExpired': 'The previous preview expired or was released. Please select turns again.',
      'compact.previewRefreshError': 'Could not validate current history: {message}',
      'compact.kpiBefore': 'Checked before (est.)',
      'compact.kpiAfter': 'Checked after (est.)',
      'compact.kpiNet': 'Estimated net change',
      'compact.unchecked': 'None checked',
      'compact.savedLabel': 'Save ',
      'compact.flatLabel': 'Unchanged 0%',
      'compact.increasedLabel': 'Add ',
      'compact.colReplace': 'Apply',
      'compact.colTurn': 'Turns',
      'compact.colBefore': 'Before (est.)',
      'compact.colAfter': 'After (est.)',
      'compact.colDelta': 'Delta',
      'compact.deltaStale': 'Stale',
      'compact.deltaFailed': 'Failed',
      'compact.deltaSaved': 'Save {pct}%',
      'compact.deltaFlat': '0%',
      'compact.deltaIncreased': '+{pct}%',
      'compact.badgeRecompact': 'Re-compact',
      'compact.badgeFull': 'Full',
      'compact.replaceAria': 'Replace {label}',
      'compact.unchecked.tokens_flat': 'Estimated context usage matches the original; unchecked by default.',
      'compact.unchecked.memory_preserved_increase': 'Newer automatic memory created during preview will be kept, increasing net context usage; unchecked by default.',
      'compact.unchecked.tokens_increased': 'Estimated context usage would increase after compaction; unchecked by default.',
      'compact.stale.history_changed': 'Original history changed during preview; replacement was blocked. Please select turns again.',
      'compact.stale.summary_changed': 'An existing summary covered by this item changed during preview; replacement was blocked. Please select turns again.',
      'compact.err.PREVIEW_NOT_FOUND': 'The compaction preview could not be found; it may have expired or been discarded.',
      'compact.err.PREVIEW_STALE': 'Selected turns or existing summaries changed during preview. Please refresh and select again.',
      'compact.err.PREVIEW_RUNNING': 'The preview is still generating. Please wait until it finishes before replacing.',
      'compact.err.AGENT_BUSY': 'Another active compaction is already running. Please wait for it to finish.',
      'compact.err.NO_CLOSED_ROUNDS': 'No completed turns are available to compact yet.',
      'compact.err.EMPTY_SELECTION': 'Select at least one item before continuing.',
      'compact.err.INVALID_SELECTION': 'One or more selections are invalid or no longer exist. Please refresh and select again.',
      'compact.err.OVERLAPPING_SELECTION': 'Selected compaction tasks overlap. Please adjust your selection.',
      'compact.err.GROUP_NOT_READY': 'The selected item did not finish generating a summary and cannot be applied.',
      'compact.err.CANCELLED': 'Active compaction was cancelled.',
      'compact.err.SESSION_CLOSED': 'The Essence session is closed.',
      'compact.err.not-slim': 'This session does not use an Essence preset.',
      'compact.err.CONTEXT_WINDOW_EXCEEDED': 'Context exceeded the model window limit. Select fewer turns and try again.',
      'compact.err.INCOMPLETE_STREAM': 'The compaction model stream ended unexpectedly; no incomplete summary was saved.',
      'compact.err.MAX_TOKENS': 'The compaction model reached its output limit; no incomplete summary was saved.',
      'compact.err.invalid-request': 'Invalid request. Please refresh and try again.',
      'compact.err.internal': 'Internal error. Please try again later.',
      'usage.label': 'Token usage',
      'usage.cacheHitPill': 'Cache hit {percent}%',
      'usage.cacheHit': 'Cache hit',
      'usage.input': 'Uncached input',
      'usage.cacheRead': 'Cached input',
      'usage.cacheWrite': 'Cache write',
      'usage.output': 'Output',
      'usage.count': '{count} tok',
      'usage.compressionPart': 'Including compaction {count} tok',
      'wait.label': 'Compressing previous turn memory; continuing automatically when done.',
      'compact.staleReasonFallback': 'History changed; cannot replace',
      'compact.failedReasonFallback': 'Compaction failed',
      'compact.stalePaneHead': 'Turn {label} · candidate invalidated',
      'compact.staleCleared': 'Stale content cleared',
      'compact.stalePaneBody': '{reason} Discard this item or rerun /compact to select valid turns.',
      'compact.staleBodyFallback': 'Original history was withdrawn or changed; candidate summary and logs were cleared.',
      'compact.oldSummary': 'Previous summary',
      'compact.beforeContent': 'Original content',
      'compact.beforeMainEst': 'Main request ~{count} tokens',
      'compact.beforeInputChars': ' · compaction input {count} chars',
      'compact.emptyContent': '(empty)',
      'compact.expandDetails': 'Show full work logs for selected turns (tool calls & results, {count} chars)',
      'compact.newSummary': 'Generated summary',
      'compact.notGenerated': 'Not generated',
      'compact.failedSummaryFallback': 'Compaction failed; no new summary was generated.',
      'compact.footerSelectSummary': 'Selected {count} task(s) · ~',
      'compact.footerSelectSuffix': ' tokens before (est.)',
      'compact.footerSelectEmpty': 'Select at least one tick or drag a range',
      'compact.cancel': 'Cancel',
      'compact.start': 'Start compaction',
      'compact.footerGenerating': 'Calling compaction model; history has not been changed yet',
      'compact.minimize': 'Minimize',
      'compact.cancelGeneration': 'Cancel',
      'compact.footerValidating': 'Validating current history…',
      'compact.footerValidationFailed': 'Preview validation failed — retry and wait for it to pass before submitting',
      'compact.footerCheckedPrefix': '{checked} / {total} checked · ',
      'compact.footerRelease': 'Est. save ~',
      'compact.footerIncrease': 'Est. increase ~',
      'compact.footerTokens': ' tokens',
      'compact.footerUnchecked': 'Nothing checked (minimize, check items, or discard all)',
      'compact.discardAll': 'Discard all',
      'compact.committing': 'Replacing…',
      'compact.committed': 'Replaced',
      'compact.commitSelected': 'Replace checked',
      'compact.startError': 'Failed to start active compaction',
      'compact.progressError': 'Failed to load compaction progress',
      'compact.pollError': 'Failed to read progress (the background job may still be running): {message}',
      'compact.selectionAdjusted': 'History updated; removed {count} selection(s) that no longer match',
      'compact.commitError': 'Replacement failed, please retry',
      'compact.dockRunning': 'Compacting {completed}/{total}',
      'compact.dockStarting': 'Starting compaction…',
      'compact.dockPollError': 'Progress sync paused: {error}',
      'compact.dockError': 'Compaction failed: {error}',
      'compact.dockReady': 'Preview ready · {count} available',
      'compact.dockViewProgress': 'Progress',
      'compact.dockView': 'View',
      'compact.dockResume': 'Preview',
      'compact.dockCancel': 'Cancel',
      'compact.dockClose': 'Close',
      'compact.dockDiscard': 'Discard',
      'tab.overview': 'Overview & History',
      'tab.context': 'Request Context',
      'context.loading': 'Loading projected request context…',
      'context.error': 'Could not load request context. Please try again.',
      'context.refresh': 'Refresh',
      'context.refreshAria': 'Refresh request context',
      'context.delay': 'Delay {count} turn(s)',
      'context.headerSummary': 'Header: rules {rules} · skills {catalogs} · runtime {runtime} ({chars} chars)',
      'context.retainedTotals': 'Retained (plugin/system): {count} · {chars} chars · ~{tokens} tokens',
      'context.modifiedTotals': 'Plugin modified/injected: {chars} chars · ~{tokens} tokens',
      'context.historyTotals': 'History total: {chars} chars · ~{tokens} tokens',
      'context.filterModified': 'Modified/injected only',
      'context.filterAll': 'Full timeline (incl. deferred)',
      'context.badge.active': 'Historical summary',
      'context.badge.memory': 'Auto memory',
      'context.badge.slim': 'Condensed Q&A',
      'context.badge.archive': 'Archive notice',
      'context.badge.deferred': 'Deferred',
      'context.reason.delay': 'Delay guard',
      'context.reason.pending': 'Pending abnormal',
      'context.incomplete': 'Incomplete',
      'context.meta.tools': '{count} tool calls',
      'context.meta.messages': '{count} messages',
      'context.meta.chars': '{count} chars',
      'context.meta.tokens': '~{count} tokens',
      'context.meta.rounds': '{count} rounds',
      'context.memoryTitle': 'Auto memory (through turn {turn})',
      'context.archiveTitle': 'Archive notice (turns {range})',
      'context.deferredNote': 'Kept verbatim (long tool outputs omitted; preview and stats only)',
      'context.exactSentLabel': 'Exact text sent to main model',
      'context.expandAria': 'Expand {title}',
      'context.collapseAria': 'Collapse {title}',
      'context.emptyTitle': 'No projected history entries yet',
      'context.emptyBody': 'After a round finishes or /compact runs, the exact chronological order sent to the main model appears here.',
      'context.emptyFilteredTitle': 'No entries match this filter',
      'context.emptyFilteredBody': 'Switch to “Full timeline (incl. deferred)” to inspect deferred rounds.',
      'context.coldTitle': 'Session is not live',
      'context.coldBody': 'Reopen or continue this session to inspect the exact live request order.',
      'context.coldSaved': 'Saved & verified: {compactions} active summaries · {memories} auto memories · {chars} chars (~{tokens} tokens)',
      'context.count.active': 'Summaries {count}',
      'context.count.memory': 'Memory {count}',
      'context.count.slim': 'Condensed Q&A {count}',
      'context.count.archive': 'Archive {count}',
      'context.count.deferred': 'Deferred {count}',
    }

    // Pure whole-task ruler selection algebra:
    // - Each task is an indivisible unit (never trimmed or split).
    // - Clicking any tick inside an existing task cancels that entire task.
    // - Clicking an unselected tick creates an independent single-tick task.
    // - Dragging across a range removes all overlapped existing tasks as whole units and replaces them with the new range.
    // - Adjacent non-overlapping tasks NEVER auto-merge.
    let nextTaskSeq = 1
    function newTaskId() {
      return 'task-' + (nextTaskSeq++)
    }

    function itemIdsForRange(items, startIdx, endIdx) {
      if (!Array.isArray(items)) return undefined
      const slice = items.slice(startIdx, endIdx + 1)
      if (slice.length !== endIdx - startIdx + 1 || slice.some(it => it?.id == null)) return undefined
      return slice.map(it => it.id)
    }

    function toggleSingleTick(tasks, idx, items = null) {
      const hit = tasks.some(t => idx >= t.startIdx && idx <= t.endIdx)
      if (hit) {
        return tasks.filter(t => idx < t.startIdx || idx > t.endIdx)
      }
      const itemIds = itemIdsForRange(items, idx, idx)
      return [...tasks, { id: newTaskId(), startIdx: idx, endIdx: idx, kind: 'click', ...(itemIds ? { itemIds } : {}) }]
        .sort((a, b) => a.startIdx - b.startIdx)
    }

    function applyDragRange(tasks, fromIdx, toIdx, options = null) {
      const lo = Math.min(fromIdx, toIdx)
      const hi = Math.max(fromIdx, toIdx)
      if (lo === hi) return toggleSingleTick(tasks, lo, options?.items ?? null)
      const kept = tasks.filter(t => t.endIdx < lo || t.startIdx > hi)
      const id = options?.previewId || newTaskId()
      const itemIds = itemIdsForRange(options?.items, lo, hi)
      return [...kept, { id, startIdx: lo, endIdx: hi, kind: 'drag', ...(itemIds ? { itemIds } : {}) }]
        .sort((a, b) => a.startIdx - b.startIdx)
    }

    function remapTasksToItems(tasks, items) {
      if (!Array.isArray(tasks) || tasks.length === 0) return { tasks: [], droppedCount: 0 }
      if (!Array.isArray(items) || items.length === 0) return { tasks: [], droppedCount: tasks.length }
      const indexById = new Map()
      for (let i = 0; i < items.length; i += 1) {
        if (items[i]?.id != null) indexById.set(items[i].id, i)
      }
      const mapped = []
      let droppedCount = 0
      for (const task of tasks) {
        if (!Array.isArray(task?.itemIds) || task.itemIds.length === 0) {
          droppedCount += 1
          continue
        }
        const indices = []
        let valid = true
        for (const id of task.itemIds) {
          const idx = indexById.get(id)
          if (idx === undefined) {
            valid = false
            break
          }
          indices.push(idx)
        }
        if (!valid) {
          droppedCount += 1
          continue
        }
        const startIdx = indices[0]
        const endIdx = indices[indices.length - 1]
        let contiguous = endIdx - startIdx + 1 === indices.length
        if (contiguous) {
          for (let i = 0; i < indices.length; i += 1) {
            if (indices[i] !== startIdx + i) {
              contiguous = false
              break
            }
          }
        }
        if (!contiguous) {
          droppedCount += 1
          continue
        }
        const coversAll = startIdx === 0 && endIdx === items.length - 1
        const kind = task.kind === 'all' && !coversAll ? 'drag' : task.kind
        mapped.push({ ...task, startIdx, endIdx, kind, itemIds: [...task.itemIds] })
      }
      mapped.sort((a, b) => a.startIdx - b.startIdx)
      return { tasks: mapped, droppedCount }
    }

    function isPreviewGone(res) {
      return res?.error?.code === 'PREVIEW_NOT_FOUND'
    }

    const COMPACT_UNCHECKED_CODES = new Set(['tokens_flat', 'memory_preserved_increase', 'tokens_increased'])
    const COMPACT_STALE_CODES = new Set(['history_changed', 'summary_changed'])
    const COMPACT_ERROR_CODES = new Set([
      'PREVIEW_NOT_FOUND',
      'PREVIEW_STALE',
      'PREVIEW_RUNNING',
      'AGENT_BUSY',
      'NO_CLOSED_ROUNDS',
      'EMPTY_SELECTION',
      'INVALID_SELECTION',
      'OVERLAPPING_SELECTION',
      'GROUP_NOT_READY',
      'CANCELLED',
      'SESSION_CLOSED',
      'not-slim',
      'CONTEXT_WINDOW_EXCEEDED',
      'INCOMPLETE_STREAM',
      'MAX_TOKENS',
      'invalid-request',
      'internal',
    ])

    function formatUncheckedReason(group, t) {
      if (group?.uncheckedReasonCode && COMPACT_UNCHECKED_CODES.has(group.uncheckedReasonCode)) {
        return t('compact.unchecked.' + group.uncheckedReasonCode)
      }
      return group?.uncheckedReason || null
    }

    function formatStaleReason(group, t, fallbackKey = 'compact.staleReasonFallback') {
      if (group?.staleReasonCode && COMPACT_STALE_CODES.has(group.staleReasonCode)) {
        return t('compact.stale.' + group.staleReasonCode)
      }
      return group?.staleReason || t(fallbackKey)
    }

    function formatCompactErrorCode(code, t) {
      if (code && COMPACT_ERROR_CODES.has(code)) {
        return t('compact.err.' + code)
      }
      return null
    }

    function formatGroupError(group, t, fallbackKey = 'compact.failedReasonFallback') {
      if (group?.errorCode === 'PREVIEW_STALE') return formatStaleReason(group, t, fallbackKey)
      if (group?.errorCode === 'CANCELLED') return t('compact.groupCancelled')
      const localized = formatCompactErrorCode(group?.errorCode, t)
      if (localized) return localized
      return group?.errorMessage || t(fallbackKey)
    }

    function formatCompactRpcError(res, fallbackKey, t) {
      const localized = formatCompactErrorCode(res?.error?.code, t)
      if (localized) return localized
      return res?.error?.message || t(fallbackKey)
    }

    const POLL_MAX_RETRIES = 3
    const POLL_RETRY_BASE_MS = 600
    const WAIT_MAX_CONSECUTIVE_FAILURES = 5

    const DRAG_MOVE_THRESHOLD_PX = 6

    function hasCrossedDragThreshold(dragState, clientX) {
      if (!dragState) return false
      if (dragState.hasDragged) return true
      if (typeof clientX !== 'number' || typeof dragState.anchorClientX !== 'number') return false
      return Math.abs(clientX - dragState.anchorClientX) >= DRAG_MOVE_THRESHOLD_PX
    }

    // Only the finger that started a drag may drive it. Events without a
    // pointerId (synthetic/test events) keep the legacy single-pointer behavior.
    function dragPointerMatches(dragState, pointerId) {
      if (!dragState) return false
      const activeId = dragState.pointerId
      if (activeId == null || pointerId == null) return true
      return activeId === pointerId
    }

    function getModalFocusableElements(root) {
      if (!root || typeof root.querySelectorAll !== 'function') return []
      try {
        const nodes = root.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')
        return [...nodes].filter(el => el && !el.disabled)
      } catch {
        return []
      }
    }

    function advanceDragOnPointerEnter(dragState, idx, clientX, pointerId) {
      if (!dragState) return null
      if (!dragPointerMatches(dragState, pointerId)) return dragState
      if (dragState.hasDragged) {
        return dragState.currentIdx === idx ? dragState : { ...dragState, currentIdx: idx }
      }
      if (!hasCrossedDragThreshold(dragState, clientX)) {
        return dragState
      }
      return { ...dragState, currentIdx: idx, hasDragged: true }
    }

    function previewDragTasks(baseTasks, dragState, items = null) {
      if (!dragState || !dragState.hasDragged || dragState.anchorIdx === dragState.currentIdx) {
        return baseTasks
      }
      return applyDragRange(baseTasks, dragState.anchorIdx, dragState.currentIdx, { previewId: '__drag_preview__', items })
    }

    function commitDragInteraction(baseTasks, dragState, items = null) {
      if (!dragState) return baseTasks
      if (!dragState.hasDragged) {
        return toggleSingleTick(baseTasks, dragState.anchorIdx, items)
      }
      if (dragState.anchorIdx === dragState.currentIdx) {
        return baseTasks
      }
      return applyDragRange(baseTasks, dragState.anchorIdx, dragState.currentIdx, { items })
    }

    function formatRange(startTurn, endTurn, t) {
      if (t) return startTurn === endTurn ? t('record.turn', { turn: startTurn }) : t('record.range', { start: startTurn, end: endTurn })
      return startTurn === endTurn ? '第 ' + startTurn + ' 轮' : '第 ' + startTurn + '～' + endTurn + ' 轮'
    }

    function errorText(error) {
      if (error && typeof error.message === 'string' && error.message.length > 0) return error.message
      return String(error || '')
    }

    function recordTotalInput(record) {
      if (record.totalInputChars != null) return record.totalInputChars
      return record.inputChars ?? null
    }
    function recordTotalOutput(record) {
      if (record.totalOutputChars != null) return record.totalOutputChars
      return record.outputChars ?? null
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
      if (recordKind(record) === 'active' && record?.recordId) return 'active-id:' + record.recordId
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
      async function onClick(event) {
        event?.stopPropagation?.()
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

    function prefersReducedMotion() {
      try {
        return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
          && window.matchMedia('(prefers-reduced-motion: reduce)').matches
      } catch {
        return false
      }
    }

    function AnimatedNumber({ value, format = formatNumber, duration = 200 }) {
      const target = Number.isFinite(value) ? Number(value) : 0
      const [display, setDisplay] = React.useState(target)
      const currentRef = React.useRef(target)

      React.useEffect(() => {
        if (!Number.isFinite(target)) return undefined
        const from = currentRef.current
        if (from === target || prefersReducedMotion() || typeof requestAnimationFrame !== 'function') {
          currentRef.current = target
          setDisplay(target)
          return undefined
        }
        let rafId = null
        let startTs = null
        function step(ts) {
          if (startTs === null) startTs = ts
          const t = Math.min(1, (ts - startTs) / duration)
          const eased = 1 - Math.pow(1 - t, 3)
          const next = Math.round(from + (target - from) * eased)
          currentRef.current = next
          setDisplay(next)
          if (t < 1) {
            rafId = requestAnimationFrame(step)
          } else {
            currentRef.current = target
            setDisplay(target)
          }
        }
        rafId = requestAnimationFrame(step)
        return () => {
          if (rafId !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
        }
      }, [target, duration])

      return format(display)
    }

    function TaskStatusIcon({ status, stale }) {
      if (stale) {
        return h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
          h('path', { d: 'M8 2.2L14.2 13H1.8L8 2.2Z', stroke: 'var(--dsw-alias-state-error-primary, #dc2626)', strokeWidth: 1.4, strokeLinejoin: 'round' }),
          h('path', { d: 'M8 6.2v3.3M8 11.4h.01', stroke: 'var(--dsw-alias-state-error-primary, #dc2626)', strokeWidth: 1.5, strokeLinecap: 'round' }),
        )
      }
      if (status === 'running') {
        return h('span', { className: 'slim-cm-ring-spinner', 'aria-hidden': 'true' })
      }
      if (status === 'success') {
        return h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
          h('circle', { cx: 8, cy: 8, r: 6.5, fill: 'color-mix(in srgb, var(--dsw-alias-state-success-primary, #10b981) 14%, transparent)', stroke: 'var(--dsw-alias-state-success-primary, #10b981)', strokeWidth: 1.3 }),
          h('path', { d: 'M5.2 8.2l1.9 1.9 3.8-4', stroke: 'var(--dsw-alias-state-success-primary, #10b981)', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        )
      }
      if (status === 'failed') {
        return h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
          h('circle', { cx: 8, cy: 8, r: 6.5, fill: 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 12%, transparent)', stroke: 'var(--dsw-alias-state-error-primary, #dc2626)', strokeWidth: 1.3 }),
          h('path', { d: 'M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4', stroke: 'var(--dsw-alias-state-error-primary, #dc2626)', strokeWidth: 1.5, strokeLinecap: 'round' }),
        )
      }
      if (status === 'cancelled') {
        return h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
          h('circle', { cx: 8, cy: 8, r: 6.2, stroke: 'var(--dsw-alias-label-tertiary, #94a3b8)', strokeWidth: 1.3 }),
          h('path', { d: 'M5.5 8h5', stroke: 'var(--dsw-alias-label-tertiary, #94a3b8)', strokeWidth: 1.4, strokeLinecap: 'round' }),
        )
      }
      return h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('circle', { cx: 8, cy: 8, r: 5.8, stroke: 'var(--dsw-alias-border-l2, #94a3b8)', strokeWidth: 1.3, strokeDasharray: '2.5 2.5' }),
      )
    }

    function readDismissedLocal(sessionId) {
      try {
        const storage = typeof localStorage !== 'undefined' ? localStorage
          : typeof sessionStorage !== 'undefined' ? sessionStorage : null
        const raw = storage ? storage.getItem('slim:dismissed:' + sessionId) : null
        return raw ? new Set(JSON.parse(raw)) : new Set()
      } catch {
        return new Set()
      }
    }

    function writeDismissedLocal(sessionId, set) {
      try {
        const storage = typeof localStorage !== 'undefined' ? localStorage
          : typeof sessionStorage !== 'undefined' ? sessionStorage : null
        if (storage) {
          storage.setItem('slim:dismissed:' + sessionId, JSON.stringify([...set].slice(-50)))
        }
      } catch {
        // Ignore storage restrictions.
      }
    }

    // --- Token usage pill -------------------------------------------------
    // Replaces the native UsagePill (same dock id 'usage', lower priority
    // wins the cell). Buckets follow the host口径: inputTokens is uncached
    // input alone, cache read/write are disjoint prompt buckets, and the
    // cache-hit percent uses the host's exact rounding (never a false 100).
    const slimZeroBuckets = () => ({ uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 })
    function slimSafeCount(value) {
      return Number.isSafeInteger(value) && value >= 0 ? value : 0
    }
    function slimUsageBuckets(usage) {
      if (!usage || typeof usage !== 'object') return slimZeroBuckets()
      return {
        uncachedInputTokens: slimSafeCount(usage.uncachedInputTokens ?? usage.inputTokens),
        cacheReadTokens: slimSafeCount(usage.cacheReadTokens),
        cacheWriteTokens: slimSafeCount(usage.cacheWriteTokens),
        outputTokens: slimSafeCount(usage.outputTokens),
      }
    }
    function slimBilledInput(buckets) {
      const b = slimUsageBuckets(buckets)
      return b.uncachedInputTokens + b.cacheReadTokens + b.cacheWriteTokens
    }
    function slimTotalTokens(buckets) {
      return slimBilledInput(buckets) + slimSafeCount(buckets?.outputTokens)
    }
    function mergeSlimUsage(mainUsage, compressionUsage) {
      const a = slimUsageBuckets(mainUsage)
      const b = slimUsageBuckets(compressionUsage)
      return {
        uncachedInputTokens: a.uncachedInputTokens + b.uncachedInputTokens,
        cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
        cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
        outputTokens: a.outputTokens + b.outputTokens,
      }
    }
    function slimRoundedPercentUnits(cacheReadTokens, denominator) {
      const scale = 100
      const doubledScale = scale * 2
      const denominatorQuotient = Math.floor(denominator / doubledScale)
      const denominatorRemainder = denominator % doubledScale
      let lower = 0
      let upper = scale
      while (lower < upper) {
        const candidate = Math.floor((lower + upper + 1) / 2)
        const factor = candidate * 2 - 1
        const threshold = factor * denominatorQuotient
          + Math.ceil(factor * denominatorRemainder / doubledScale)
        if (cacheReadTokens >= threshold) lower = candidate
        else upper = candidate - 1
      }
      return lower
    }
    function slimCacheHitPercent(buckets) {
      const b = slimUsageBuckets(buckets)
      const denominator = b.uncachedInputTokens + b.cacheReadTokens + b.cacheWriteTokens
      if (denominator === 0) return null
      const missed = denominator - b.cacheReadTokens
      if (missed === 0) return '100'
      const rounded = slimRoundedPercentUnits(b.cacheReadTokens, denominator)
      if (rounded < 100) return String(rounded)
      let distinguishingPlaces = 1
      let scaledDoubleGap = missed * 200
      const denominatorTens = Math.floor(denominator / 10)
      while (scaledDoubleGap <= denominatorTens) {
        scaledDoubleGap *= 10
        distinguishingPlaces += 1
      }
      const denominatorOnes = denominator % 10
      let roundedLoss = 5
      for (let loss = 1; loss < 5; loss += 1) {
        const factor = loss * 2 + 1
        const threshold = factor * denominatorTens + Math.floor(factor * denominatorOnes / 10)
        if (scaledDoubleGap <= threshold) {
          roundedLoss = loss
          break
        }
      }
      return `99.${'9'.repeat(distinguishingPlaces - 1)}${10 - roundedLoss}`
    }
    function formatSlimTokens(value) {
      const scaled = candidate => (candidate >= 100 ? String(Math.round(candidate)) : String(Math.round(candidate * 10) / 10))
      if (value < 1000) return String(value)
      if (value < 1000000) return `${scaled(value / 1000)}K`
      return `${scaled(value / 1000000)}M`
    }
    function formatSlimExactTokens(value) {
      const digits = String(slimSafeCount(value))
      const groups = []
      for (let end = digits.length; end > 0; end -= 3) {
        groups.unshift(digits.slice(Math.max(0, end - 3), end))
      }
      return groups.join(',')
    }


    const CLIENT_REASONING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
    const CLIENT_EFFORT_LABEL_KEYS = {
      default: 'settings.reasoningDefault',
      follow: 'settings.reasoningFollow',
      off: 'settings.reasoningOff',
      minimal: 'settings.reasoningMinimal',
      low: 'settings.reasoningLow',
      medium: 'settings.reasoningMedium',
      high: 'settings.reasoningHigh',
      xhigh: 'settings.reasoningXhigh',
      max: 'settings.reasoningMax',
    }
    const CLIENT_ALL_EFFORT_OPTIONS = ['default', 'follow', 'off', ...CLIENT_REASONING_LEVELS]
      .map(value => ({ value, labelKey: CLIENT_EFFORT_LABEL_KEYS[value] }))
    const CLIENT_VALID_EFFORTS = new Set(CLIENT_ALL_EFFORT_OPTIONS.map(option => option.value))
    // Sentinel <option> value for "defer to the settings page"; it is never
    // sent over RPC (an untouched override stays null and is omitted).
    const CLIENT_SETTINGS_DEFAULT_VALUE = '__settingsDefault__'

    function catalogEffortIds(modelEntry) {
      const raw = Array.isArray(modelEntry?.reasoning?.efforts) ? modelEntry.reasoning.efforts : []
      const out = []
      const seen = new Set()
      for (const item of raw) {
        const id = typeof item === 'string' ? item.trim()
          : (typeof item?.id === 'string' ? item.id.trim() : '')
        if (!id || seen.has(id)) continue
        seen.add(id)
        out.push(id)
      }
      return out
    }

    function normalizeModelCatalog(rawValue) {
      const groups = []
      const seenGroups = new Set()
      for (const group of Array.isArray(rawValue?.groups) ? rawValue.groups : []) {
        const groupId = typeof group?.id === 'string' ? group.id.trim() : ''
        if (!groupId || seenGroups.has(groupId)) continue
        seenGroups.add(groupId)
        const models = []
        const seenModels = new Set()
        for (const model of Array.isArray(group.models) ? group.models : []) {
          const modelId = typeof model?.id === 'string' ? model.id.trim() : ''
          if (!modelId || seenModels.has(modelId)) continue
          seenModels.add(modelId)
          const entry = {
            id: modelId,
            name: typeof model?.name === 'string' && model.name.trim() ? model.name.trim() : modelId,
          }
          if (typeof model?.description === 'string' && model.description.trim()) {
            entry.description = model.description.trim()
          }
          if (model?.reasoningUnknown === true) entry.reasoningUnknown = true
          const effortIds = catalogEffortIds(model)
          if (effortIds.length > 0) entry.reasoning = { efforts: effortIds }
          models.push(entry)
        }
        groups.push({
          id: groupId,
          name: typeof group?.name === 'string' && group.name.trim() ? group.name.trim() : groupId,
          models,
        })
      }
      return groups
    }

    function findCatalogModel(groups, provider, model) {
      if (!provider || !model) return null
      for (const group of groups || []) {
        if (group.id !== provider) continue
        return (group.models || []).find(entry => entry.id === model) ?? null
      }
      return null
    }

    function modelOptionKey(provider, model) {
      return JSON.stringify([provider || '', model || ''])
    }

    function parseModelOptionKey(key) {
      try {
        const parsed = JSON.parse(String(key ?? ''))
        if (Array.isArray(parsed) && parsed.length === 2) {
          return {
            provider: typeof parsed[0] === 'string' ? parsed[0] : '',
            model: typeof parsed[1] === 'string' ? parsed[1] : '',
          }
        }
      } catch {}
      return { provider: '', model: '' }
    }

    // Mirror of the backend matchReasoningEffort rule for picker display and
    // atomic settings saves. Unknown/follow models keep the requested level;
    // known non-reasoning models keep it too (the picker is disabled there).
    function adjustClientReasoningEffort(target, modelEntry) {
      const value = CLIENT_VALID_EFFORTS.has(target) ? target : 'default'
      if (value === 'default' || value === 'follow') return value
      if (!modelEntry) return value
      if (modelEntry.reasoningUnknown) return value
      const supported = catalogEffortIds(modelEntry)
      if (supported.length === 0) return value
      const supportedSet = new Set(supported)
      if (supportedSet.has(value)) return value
      if (value === 'off') {
        return CLIENT_REASONING_LEVELS.find(level => supportedSet.has(level)) || 'default'
      }
      const targetIndex = CLIENT_REASONING_LEVELS.indexOf(value)
      if (targetIndex === -1) return 'default'
      let best
      let bestDistance = Infinity
      CLIENT_REASONING_LEVELS.forEach((level, index) => {
        if (!supportedSet.has(level)) return
        const distance = Math.abs(index - targetIndex)
        if (distance < bestDistance) {
          bestDistance = distance
          best = level
        }
      })
      return best || 'default'
    }

    function clientEffortOptions(modelEntry, currentValue) {
      if (!modelEntry || modelEntry.reasoningUnknown) return { options: CLIENT_ALL_EFFORT_OPTIONS, disabled: false }
      const supported = new Set(catalogEffortIds(modelEntry))
      if (supported.size === 0) {
        const options = CLIENT_ALL_EFFORT_OPTIONS.slice(0, 2)
        if (currentValue && !options.some(option => option.value === currentValue)) {
          options.push({ value: currentValue, labelKey: CLIENT_EFFORT_LABEL_KEYS[currentValue] || 'settings.reasoningDefault' })
        }
        return { options, disabled: true }
      }
      const options = [
        ...CLIENT_ALL_EFFORT_OPTIONS.slice(0, 2),
        ...['off', ...CLIENT_REASONING_LEVELS]
          .filter(value => supported.has(value))
          .map(value => ({ value, labelKey: CLIENT_EFFORT_LABEL_KEYS[value] })),
      ]
      return { options, disabled: false }
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), 'dsh-slim: compression view locale')
      const t = ctx.locale.bind(NS)

      // Track active preset per session so commandUi.decorate('/compact') only
      // intercepts Slim sessions (slim / slim-standard) and never affects native presets.
      const sessionPresets = new Map()
      const sessionPresetOwners = new Map()
      // Host sessions passed to commandUi.decorate may carry the preset
      // directly; prefer it over the overlay-fed cache when present.
      function presetFromSession(session) {
        if (!session || typeof session !== 'object') return undefined
        for (const key of ['agentPreset', 'presetId', 'preset', 'agentPresetId']) {
          const value = session[key]
          if (typeof value === 'string' && value) return value
          if (value && typeof value === 'object' && typeof value.id === 'string' && value.id) return value.id
        }
        return undefined
      }
      const compactSessionStates = new Map()
      const compactStateListeners = new Map()
      let compactSeqFloor = 0

      function createEmptyCompactState(launchSeq = 0) {
        return {
          open: false,
          minimized: false,
          phase: 'select', // 'select' | 'generating' | 'preview'
          launchSeq,
          focusNonce: 0,
          commitStatus: 'idle', // 'idle' | 'processing' | 'done'
          tasks: [],
          previewId: null,
          preview: null,
          checkedIds: new Set(),
          userToggledIds: new Set(),
          expandedIds: new Set(),
          refreshingPreview: false,
          error: null,
          pollError: null,
          pollNonce: 0,
          commitError: null,
          modelOverride: null,
          reasoningEffortOverride: null,
          settingsLoadFailed: false,
        }
      }

      function getCompactState(sessionId) {
        if (!sessionId) return createEmptyCompactState(compactSeqFloor)
        // A miss returns a throwaway default without allocating a table entry,
        // so merely reading many sessions cannot grow compactSessionStates.
        // Only setCompactState with a non-idle result stores an entry.
        return compactSessionStates.get(sessionId) ?? createEmptyCompactState(compactSeqFloor)
      }

      function isIdleEmptyCompactState(state) {
        return Boolean(state)
          && !state.open
          && !state.minimized
          && state.phase === 'select'
          && !state.previewId
          && !state.preview
          && (!state.tasks || state.tasks.length === 0)
      }

      function dropCompactStateIfIdle(sessionId, state) {
        if (!isIdleEmptyCompactState(state)) return false
        // launchSeq stays monotonic across deletion (via the floor) so a late
        // response from a discarded run can never collide with a later run.
        if (typeof state.launchSeq === 'number' && state.launchSeq > compactSeqFloor) {
          compactSeqFloor = state.launchSeq
        }
        compactSessionStates.delete(sessionId)
        return true
      }

      function setCompactState(sessionId, updater) {
        if (!sessionId) return
        const prev = getCompactState(sessionId)
        const next = typeof updater === 'function' ? updater(prev) : { ...prev, ...updater }
        if (!dropCompactStateIfIdle(sessionId, next)) {
          compactSessionStates.set(sessionId, next)
        }
        const listeners = compactStateListeners.get(sessionId)
        if (listeners) {
          for (const fn of listeners) fn(next)
        }
      }

      function subscribeCompactState(sessionId, fn) {
        if (!sessionId) return () => {}
        let set = compactStateListeners.get(sessionId)
        if (!set) {
          set = new Set()
          compactStateListeners.set(sessionId, set)
        }
        set.add(fn)
        return () => {
          set.delete(fn)
          if (set.size === 0) {
            compactStateListeners.delete(sessionId)
            // Last subscriber gone: drop the entry too if the session is idle.
            // Generating / minimized-preview sessions are retained for restore.
            const current = compactSessionStates.get(sessionId)
            if (current) dropCompactStateIfIdle(sessionId, current)
          }
        }
      }

      compactStateApi = {
        size: () => compactSessionStates.size,
        has: id => compactSessionStates.has(id),
        getState: id => getCompactState(id),
      }

      function syncCheckedFromPreview(prevChecked, userToggledIds, previewSnapshot) {
        const next = new Set()
        for (const g of previewSnapshot?.groups ?? []) {
          if (g.status !== 'success' || g.stale) continue
          if (userToggledIds && userToggledIds.has(g.id)) {
            if (prevChecked.has(g.id)) next.add(g.id)
          } else if (g.defaultChecked) {
            next.add(g.id)
          }
        }
        return next
      }

      function pruneExpandedFromPreview(prevExpanded, previewSnapshot) {
        if (!prevExpanded || prevExpanded.size === 0) return prevExpanded
        const staleIds = new Set()
        for (const g of previewSnapshot?.groups ?? []) {
          if (g.stale) staleIds.add(g.id)
        }
        if (staleIds.size === 0) return prevExpanded
        const next = new Set()
        for (const id of prevExpanded) {
          if (!staleIds.has(id)) next.add(id)
        }
        return next
      }

      function canRestoreMinimizedCompactState(prev) {
        return Boolean(prev?.minimized) && (
          prev.phase === 'generating'
          || (prev.phase === 'preview' && Boolean(prev.previewId))
          || (prev.phase === 'select' && Boolean(prev.error))
        )
      }

      function openCompactDialog(sessionId) {
        if (!sessionId) return
        const snapshot = getCompactState(sessionId)
        if (snapshot.open) {
          // Already open (e.g. /compact typed again): keep the in-flight
          // generation, preview and selection untouched; only pull focus back.
          setCompactState(sessionId, prev => (prev.open
            ? { ...prev, focusNonce: (prev.focusNonce || 0) + 1 }
            : prev))
          return
        }
        if (!canRestoreMinimizedCompactState(snapshot) && snapshot.previewId) {
          // This launch resets state below; cancel/discard any backend preview
          // first so no orphan generation keeps blocking later runs.
          if (snapshot.phase === 'generating') {
            void ctx.connection.rpc.call('/dsh-slim', 'compactCancel', { sessionId, previewId: snapshot.previewId }).catch(() => {})
          }
          void ctx.connection.rpc.call('/dsh-slim', 'compactDiscard', { sessionId, previewId: snapshot.previewId }).catch(() => {})
        }
        setCompactState(sessionId, prev => {
          if (prev.open) {
            return { ...prev, focusNonce: (prev.focusNonce || 0) + 1 }
          }
          if (canRestoreMinimizedCompactState(prev)) {
            return {
              ...prev,
              open: true,
              minimized: false,
              refreshingPreview: prev.phase === 'preview',
              commitError: null,
            }
          }
          return {
            ...createEmptyCompactState(prev.launchSeq + 1),
            open: true,
            minimized: false,
          }
        })
      }

      function minimizeCompactDialog(sessionId) {
        if (!sessionId) return
        setCompactState(sessionId, prev => {
          if (prev.phase === 'generating' || (prev.phase === 'preview' && prev.previewId)) {
            return { ...prev, open: false, minimized: true }
          }
          return createEmptyCompactState(prev.launchSeq)
        })
      }

      function discardCompactDialog(sessionId) {
        if (!sessionId) return
        const prev = getCompactState(sessionId)
        const pid = prev.previewId
        setCompactState(sessionId, createEmptyCompactState(prev.launchSeq + 1))
        if (pid) {
          if (prev.phase === 'generating') {
            void ctx.connection.rpc.call('/dsh-slim', 'compactCancel', { sessionId, previewId: pid }).catch(() => {})
          }
          void ctx.connection.rpc.call('/dsh-slim', 'compactDiscard', { sessionId, previewId: pid }).catch(() => {})
        }
      }

      if (typeof ctx.inject === 'function') {
        ctx.inject(['commandUi'], scope => {
          if (typeof scope?.commandUi?.decorate !== 'function') return
          scope.effect(() => scope.commandUi.decorate({
            name: 'compact',
            available: session => {
              const directPreset = presetFromSession(session)
              if (directPreset !== undefined) return isSlimPreset(directPreset)
              return isSlimPreset(sessionPresets.get(session?.sessionId))
            },
            ui: {
              kind: 'action',
              run: session => { openCompactDialog(session?.sessionId) },
            },
          }), 'dsh-slim: /compact interactive dialog decoration')
        })
      }

      function useCompactSessionState(sessionId) {
        const [entry, setEntry] = React.useState(() => ({ sessionId, state: getCompactState(sessionId) }))
        React.useEffect(() => {
          setEntry({ sessionId, state: getCompactState(sessionId) })
          return subscribeCompactState(sessionId, next => setEntry({ sessionId, state: next }))
        }, [sessionId])
        return entry.sessionId === sessionId ? entry.state : getCompactState(sessionId)
      }

      function renderModelSelect({ groups, provider, model, disabled, label, className, style, onChange, settingsDefault = false }) {
        const children = []
        if (settingsDefault) {
          children.push(h('option', {
            key: 'settings-default',
            value: CLIENT_SETTINGS_DEFAULT_VALUE,
          }, t('compact.settingsDefault')))
        }
        children.push(h('option', { key: 'follow', value: modelOptionKey('', '') }, t('settings.reasoningFollow')))
        for (const group of groups || []) {
          const options = (group.models || []).map(entry =>
            h('option', {
              key: modelOptionKey(group.id, entry.id),
              value: modelOptionKey(group.id, entry.id),
            }, entry.name && entry.name !== entry.id ? `${entry.name} (${entry.id})` : entry.id),
          )
          if (options.length > 0) children.push(h('optgroup', { key: `group:${group.id}`, label: group.name }, ...options))
        }
        if (provider && model && !findCatalogModel(groups, provider, model)) {
          children.push(h('option', {
            key: 'saved',
            value: modelOptionKey(provider, model),
          }, t('settings.modelSavedUnavailable', { name: `${provider} / ${model}` })))
        }
        return h('select', {
          className: className || 'slim-mode-select',
          style,
          disabled: Boolean(disabled),
          'aria-label': label,
          value: settingsDefault ? CLIENT_SETTINGS_DEFAULT_VALUE : modelOptionKey(provider, model),
          onChange,
        }, ...children)
      }

      function CompactDialogModal({ sessionId, compactState }) {
        const {
          open, phase, commitStatus, tasks, previewId, preview,
          checkedIds, userToggledIds, expandedIds, refreshingPreview, error, pollError, commitError, focusNonce,
          modelOverride, reasoningEffortOverride, settingsLoadFailed,
        } = compactState
        const [loading, setLoading] = React.useState(() => Boolean(open && sessionId && phase === 'select'))
        const [inspectNonce, setInspectNonce] = React.useState(0)
        const [refreshError, setRefreshError] = React.useState(null)
        const [refreshNonce, setRefreshNonce] = React.useState(0)
        const [ruler, setRuler] = React.useState(null)
        const [modelGroups, setModelGroups] = React.useState([])
        const [modelSeedReady, setModelSeedReady] = React.useState(false)
        const [hoveredIdx, setHoveredIdx] = React.useState(null)
        const [dragState, setDragState] = React.useState(null) // { anchorIdx, currentIdx }
        const [dense, setDense] = React.useState(false)
        const [closing, setClosing] = React.useState(false)
        const commitPhase = commitStatus || 'idle'
        const commitPhaseRef = React.useRef(commitPhase)
        commitPhaseRef.current = commitPhase
        const closeTimersRef = React.useRef([])
        const rulerScrollRef = React.useRef(null)
        const dragPointerXRef = React.useRef(null)
        const dragStateRef = React.useRef(null)
        dragStateRef.current = dragState
        const startGenerationLockRef = React.useRef(false)
        const updateDragState = React.useCallback((updater) => {
          const next = typeof updater === 'function' ? updater(dragStateRef.current) : updater
          dragStateRef.current = next
          setDragState(next)
        }, [])
        const dialogRef = React.useRef(null)
        const tickRefsRef = React.useRef(new Map())
        const [keyboardIdx, setKeyboardIdx] = React.useState(0)
        const keyboardIdxRef = React.useRef(0)
        const keyboardAnchorRef = React.useRef(null)
        const backdropPressRef = React.useRef(false)
        const backdropReleaseRef = React.useRef(false)
        const dragJustEndedRef = React.useRef(false)
        const returnFocusRef = React.useRef(undefined)

        function focusFirstModalElement() {
          const root = dialogRef.current
          if (!root) return
          const focusable = getModalFocusableElements(root)
          const target = focusable[0] ?? root
          if (target && typeof target.focus === 'function') target.focus()
        }

        const mountedRef = React.useRef(true)
        React.useEffect(() => {
          mountedRef.current = true
          return () => {
            mountedRef.current = false
            for (const id of closeTimersRef.current) clearTimeout(id)
            closeTimersRef.current = []
            // If unmounted mid-close after a confirmed commit, finalize state cleanup immediately.
            if (commitPhaseRef.current === 'done') {
              const cur = getCompactState(sessionId)
              if (cur.commitStatus === 'done') {
                setCompactState(sessionId, createEmptyCompactState(cur.launchSeq + 1))
              }
            }
          }
        }, [sessionId])

        // This component only mounts while the dialog is open, so mount ==
        // opened: remember the trigger element, move focus inside, and give
        // focus back on unmount (close / minimize).
        React.useEffect(() => {
          returnFocusRef.current = typeof document !== 'undefined' ? (document.activeElement ?? null) : null
          focusFirstModalElement()
          return () => {
            const el = returnFocusRef.current
            returnFocusRef.current = undefined
            if (!el || typeof el.focus !== 'function') return
            const doc = typeof document !== 'undefined' ? document : null
            if (!doc || typeof doc.contains !== 'function' || doc.contains(el)) el.focus()
          }
        }, [])

        // Re-invoking /compact while already open bumps focusNonce: pull focus back inside.
        React.useEffect(() => {
          if (!focusNonce) return
          focusFirstModalElement()
        }, [focusNonce])

        const setTasks = React.useCallback((updater) => {
          setCompactState(sessionId, prev => ({
            ...prev,
            tasks: typeof updater === 'function' ? updater(prev.tasks) : updater,
          }))
        }, [sessionId])

        // Load ruler when modal opens in 'select' phase
        React.useEffect(() => {
          if (!open || !sessionId || phase !== 'select') return undefined
          setLoading(true)
          setHoveredIdx(null)
          updateDragState(null)
          setClosing(false)

          const controller = new AbortController()
          let active = true
          async function load() {
            try {
              const res = await ctx.connection.rpc.call('/dsh-slim', 'compactInspect', { sessionId }, controller.signal)
              if (!active || controller.signal.aborted) return
              if (!res?.ok) throw new Error(formatCompactRpcError(res, 'compact.inspectError', t))
              const nextItems = res.value?.items ?? []
              setCompactState(sessionId, prev => {
                const remapped = remapTasksToItems(prev.tasks, nextItems)
                const nextError = remapped.droppedCount > 0
                  ? t('compact.selectionAdjusted', { count: remapped.droppedCount })
                  : null
                const sameTasks = remapped.tasks.length === prev.tasks.length
                  && remapped.tasks.every((task, i) => {
                    const old = prev.tasks[i]
                    return old && task.id === old.id && task.startIdx === old.startIdx && task.endIdx === old.endIdx && task.kind === old.kind
                  })
                if (sameTasks && prev.error === nextError) return prev
                return { ...prev, tasks: remapped.tasks, error: nextError }
              })
              setRuler(res.value)
              setDense(nextItems.length > 20)
            } catch (err) {
              if (active && !controller.signal.aborted) {
                setCompactState(sessionId, prev => ({ ...prev, error: errorText(err) }))
              }
            } finally {
              if (active && !controller.signal.aborted) setLoading(false)
            }
          }
          void load()
          return () => {
            active = false
            controller.abort()
          }
        }, [open, sessionId, phase, inspectNonce, updateDragState])

        // Load the model catalog and (only for a fresh select-phase opening
        // that has no dialog-local override yet) seed the pickers from the
        // settings-page automatic compression defaults. Minimized/cancelled
        // runs keep their stored overrides untouched.
        React.useEffect(() => {
          if (!open || !sessionId || phase !== 'select') return undefined
          // (Re-)entering select re-runs this load; keep the pickers and the
          // start button locked until it settles (its finally re-enables).
          setModelSeedReady(false)
          const controller = new AbortController()
          let active = true
          async function load() {
            try {
              // A recorded settings-load failure sticks to this run: after a
              // cancel back to select, do not silently reseed the still-null
              // fields from a now-reachable settings read. Full close resets
              // the flag (fresh state) and the next open reads settings again.
              const currentState = getCompactState(sessionId)
              const needSettings = currentState.modelOverride == null && !currentState.settingsLoadFailed
              const [modelsRes, settingsRes] = await Promise.all([
                ctx.connection.rpc.call('/dsh-slim', 'listModels', {}, controller.signal).catch(() => null),
                needSettings
                  ? ctx.connection.rpc.call('/dsh-slim', 'getSettings', {}, controller.signal).catch(() => null)
                  : Promise.resolve(null),
              ])
              if (!active || controller.signal.aborted) return
              const groups = normalizeModelCatalog(modelsRes?.ok ? modelsRes.value : null)
              setModelGroups(groups)
              if (settingsRes?.ok && settingsRes.value) {
                const provider = typeof settingsRes.value.compressionProvider === 'string'
                  ? settingsRes.value.compressionProvider.trim() : ''
                const model = typeof settingsRes.value.compressionModel === 'string'
                  ? settingsRes.value.compressionModel.trim() : ''
                const pair = provider && model ? { provider, model } : { provider: '', model: '' }
                // Static-config fallback (summarizationProvider/Model): when
                // the settings page is blank the backend route is dialog >
                // settings > STATIC > session, so the dialog must not seed
                // a follow override that skips the static route. Seed the
                // static pair as the default custom pick (accurately
                // displayed) instead; only an explicit user pick of
                // "follow current session" sends { mode: 'follow' }.
                const staticRoute = settingsRes.value.staticCompressionRoute
                const staticPair = staticRoute
                  && typeof staticRoute.provider === 'string' && staticRoute.provider.trim()
                  && typeof staticRoute.model === 'string' && staticRoute.model.trim()
                  ? { provider: staticRoute.provider.trim(), model: staticRoute.model.trim() }
                  : null
                const seededPair = pair.provider ? pair : (staticPair ?? pair)
                const entry = findCatalogModel(groups, seededPair.provider, seededPair.model)
                const effort = adjustClientReasoningEffort(settingsRes.value.compressionReasoningEffort, entry)
                setCompactState(sessionId, prev => {
                  if (prev.modelOverride != null || prev.settingsLoadFailed) return prev
                  return {
                    ...prev,
                    modelOverride: seededPair.provider
                      ? { mode: 'custom', provider: seededPair.provider, model: seededPair.model }
                      : { mode: 'follow' },
                    reasoningEffortOverride: prev.reasoningEffortOverride ?? effort,
                    settingsLoadFailed: false,
                  }
                })
              } else if (needSettings) {
                // Settings could not be read: keep both overrides null so the
                // pickers show "use settings page default" (per-field, while
                // the override stays null) instead of follow/default, even
                // though starting later omits the overrides and the backend
                // runs with the settings-page configuration.
                setCompactState(sessionId, prev => {
                  if (prev.modelOverride != null && prev.reasoningEffortOverride != null) return prev
                  if (prev.settingsLoadFailed === true) return prev
                  return { ...prev, settingsLoadFailed: true }
                })
              }
            } finally {
              if (active && !controller.signal.aborted) setModelSeedReady(true)
            }
          }
          void load()
          return () => {
            active = false
            controller.abort()
          }
        }, [open, sessionId, phase])

        // Refresh live token estimates & stale flags when preview is open & idle (pauses immediately on commit!)
        React.useEffect(() => {
          if (!open || !sessionId || phase !== 'preview' || !previewId || commitPhase !== 'idle') return undefined
          const controller = new AbortController()
          let stopped = false
          let timer = null
          setRefreshError(null)

          async function refreshLive() {
            if (stopped || commitPhaseRef.current !== 'idle') return
            let shouldContinue = true
            try {
              const pr = await ctx.connection.rpc.call('/dsh-slim', 'compactProgress', {
                sessionId,
                previewId,
              }, controller.signal)
              if (stopped || controller.signal.aborted || commitPhaseRef.current !== 'idle') return
              if (!pr?.ok) {
                if (isPreviewGone(pr)) {
                  shouldContinue = false
                  setModelSeedReady(false)
                  // Returning to select re-runs the settings seed load (the
                  // select-phase effect refetches settings and re-seeds the
                  // pickers). Re-lock the seed gate first and let that load
                  // re-enable it in its finally, so the pickers and the
                  // start button stay disabled during the refetch instead
                  // of acting on the stale (still-enabled) values.
                  setModelSeedReady(false)
                  setCompactState(sessionId, prev => {
                    if (prev.previewId !== previewId || prev.phase !== 'preview' || prev.commitStatus !== 'idle') return prev
                    return {
                      ...createEmptyCompactState(prev.launchSeq + 1),
                      open: true,
                      error: t('compact.previewExpired'),
                    }
                  })
                  return
                }
                shouldContinue = false
                setRefreshError(formatCompactRpcError(pr, 'compact.progressError', t))
                return
              }
              const snapshot = pr.value
              setRefreshError(null)
              setCompactState(sessionId, prev => {
                if (prev.previewId !== previewId || prev.phase !== 'preview' || prev.commitStatus !== 'idle') return prev
                return {
                  ...prev,
                  preview: snapshot,
                  refreshingPreview: false,
                  checkedIds: syncCheckedFromPreview(prev.checkedIds, prev.userToggledIds, snapshot),
                  expandedIds: pruneExpandedFromPreview(prev.expandedIds, snapshot),
                }
              })
            } catch (err) {
              if (!stopped && !controller.signal.aborted && commitPhaseRef.current === 'idle') {
                // Keep refreshingPreview gate until a live snapshot confirms validity, but stop silent looping and surface retry.
                shouldContinue = false
                setRefreshError(errorText(err) || t('compact.progressError'))
              }
            } finally {
              if (shouldContinue && !stopped && commitPhaseRef.current === 'idle') timer = setTimeout(refreshLive, 2500)
            }
          }
          void refreshLive()
          return () => {
            stopped = true
            controller.abort()
            if (timer) clearTimeout(timer)
          }
        }, [open, sessionId, phase, previewId, commitPhase, refreshNonce])

        // Global pointermove/pointerup + edge auto-scroll only for a real
        // pointer drag. A keyboard Shift+arrow preview reuses dragState for
        // rendering but must not mount global pointer listeners (mouse motion
        // would otherwise hijack the keyboard selection).
        const isDraggingActive = Boolean(dragState && !dragState.keyboard)
        React.useEffect(() => {
          if (!isDraggingActive) return undefined
          let rafId = null

          function pickTickIndexAtClientX(clientX) {
            const scroller = rulerScrollRef.current
            if (!scroller) return null
            const rect = scroller.getBoundingClientRect()
            const clampedX = Math.max(rect.left + 2, Math.min(rect.right - 2, clientX))
            const cells = scroller.querySelectorAll('.slim-cm-tick-cell[data-index]')
            if (!cells.length) return null
            let bestIdx = null
            let bestDist = Infinity
            for (const cell of cells) {
              const r = cell.getBoundingClientRect()
              if (clampedX >= r.left && clampedX <= r.right) {
                return Number(cell.getAttribute('data-index'))
              }
              const cx = (r.left + r.right) / 2
              const dist = Math.abs(clampedX - cx)
              if (dist < bestDist) {
                bestDist = dist
                bestIdx = Number(cell.getAttribute('data-index'))
              }
            }
            return bestIdx
          }

          function stepAutoScroll() {
            const ds = dragStateRef.current
            const scroller = rulerScrollRef.current
            const px = dragPointerXRef.current
            if (ds && !ds.keyboard && ds.hasDragged && scroller && px != null && scroller.scrollWidth > scroller.clientWidth) {
              const rect = scroller.getBoundingClientRect()
              const hotZone = Math.min(48, Math.max(24, rect.width * 0.12))
              let delta = 0
              if (px > rect.right - hotZone) {
                const ratio = Math.min(2, (px - (rect.right - hotZone)) / hotZone)
                delta = Math.round(4 + ratio * 12)
              } else if (px < rect.left + hotZone) {
                const ratio = Math.min(2, ((rect.left + hotZone) - px) / hotZone)
                delta = -Math.round(4 + ratio * 12)
              }
              if (delta !== 0) {
                const prevLeft = scroller.scrollLeft
                scroller.scrollLeft = Math.max(0, Math.min(scroller.scrollWidth - scroller.clientWidth, prevLeft + delta))
                if (scroller.scrollLeft !== prevLeft) {
                  const idx = pickTickIndexAtClientX(px)
                  if (idx != null) {
                    setHoveredIdx(idx)
                    updateDragState(prev => (prev && prev.currentIdx !== idx)
                      ? { ...prev, currentIdx: idx, hasDragged: true }
                      : prev)
                  }
                }
              }
            }
            if (typeof requestAnimationFrame === 'function') {
              rafId = requestAnimationFrame(stepAutoScroll)
            }
          }

          function onPointerMove(e) {
            const ds = dragStateRef.current
            if (!ds || ds.keyboard) return
            if (!dragPointerMatches(ds, e?.pointerId)) return
            dragPointerXRef.current = e.clientX
            const wasDragging = ds.hasDragged
            const nowDragging = hasCrossedDragThreshold(ds, e.clientX)
            if (!nowDragging) return
            const idx = pickTickIndexAtClientX(e.clientX)
            if (idx != null) setHoveredIdx(idx)
            if (!wasDragging) {
              updateDragState(prev => (prev && !prev.hasDragged)
                ? { ...prev, hasDragged: true, currentIdx: idx != null ? idx : prev.currentIdx }
                : prev)
            } else if (idx != null) {
              updateDragState(prev => (prev && prev.currentIdx !== idx)
                ? { ...prev, currentIdx: idx, hasDragged: true }
                : prev)
            }
          }

          function finishDrag(e) {
            const ds = dragStateRef.current
            // Keyboard preview: a stray pointerup (e.g. clicking the backdrop
            // or a button) neither commits the preview nor marks a drag end.
            if (ds && ds.keyboard) return
            if (ds && !dragPointerMatches(ds, e?.pointerId)) return
            dragPointerXRef.current = null
            if (ds) {
              // The click that follows this pointerup lands on the backdrop
              // (common ancestor); mark it so the backdrop ignores it.
              dragJustEndedRef.current = true
              setTasks(() => commitDragInteraction(ds.baseTasks, ds, ruler?.items ?? null))
            }
            updateDragState(null)
          }

          function cancelDrag(e) {
            const ds = dragStateRef.current
            if (ds && ds.keyboard) return
            if (ds && !dragPointerMatches(ds, e?.pointerId)) return
            dragPointerXRef.current = null
            dragJustEndedRef.current = true
            updateDragState(null)
          }

          if (typeof requestAnimationFrame === 'function') {
            rafId = requestAnimationFrame(stepAutoScroll)
          }
          window.addEventListener('pointermove', onPointerMove)
          window.addEventListener('pointerup', finishDrag)
          window.addEventListener('pointercancel', cancelDrag)
          return () => {
            if (rafId !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
            window.removeEventListener('pointermove', onPointerMove)
            window.removeEventListener('pointerup', finishDrag)
            window.removeEventListener('pointercancel', cancelDrag)
          }
        }, [isDraggingActive, setTasks, ruler])

        const handleMinimizeOrClose = React.useCallback(() => {
          if (commitPhase !== 'idle') return
          minimizeCompactDialog(sessionId)
        }, [sessionId, commitPhase])

        const handleDiscardAll = React.useCallback(() => {
          if (commitPhase !== 'idle') return
          discardCompactDialog(sessionId)
        }, [sessionId, commitPhase])

        React.useEffect(() => {
          if (!open) return undefined
          function onKeyDown(e) {
            if (e.key === 'Escape') {
              e.preventDefault()
              if (dragStateRef.current) {
                dragPointerXRef.current = null
                keyboardAnchorRef.current = null
                updateDragState(null)
                return
              }
              handleMinimizeOrClose()
              return
            }
            if (e.key === 'Tab') {
              const root = dialogRef.current
              if (!root) return
              const focusable = getModalFocusableElements(root)
              if (focusable.length === 0) {
                e.preventDefault()
                if (typeof root.focus === 'function') root.focus()
                return
              }
              const active = typeof document !== 'undefined' ? document.activeElement : null
              const first = focusable[0]
              const last = focusable[focusable.length - 1]
              if (e.shiftKey) {
                if (active === first || !focusable.includes(active)) {
                  e.preventDefault()
                  last.focus()
                }
              } else if (active === last || !focusable.includes(active)) {
                e.preventDefault()
                first.focus()
              }
            }
          }
          window.addEventListener('keydown', onKeyDown)
          return () => window.removeEventListener('keydown', onKeyDown)
        }, [open, handleMinimizeOrClose, updateDragState])

        if (!open) return null

        const items = ruler?.items ?? []
        const effectiveKeyboardIdx = items.length > 0
          ? Math.min(Math.max(0, keyboardIdx ?? 0), items.length - 1)
          : 0

        const isLiveDragRange = Boolean(dragState && dragState.hasDragged && dragState.currentIdx !== dragState.anchorIdx)
        const displayTasks = previewDragTasks(dragState ? dragState.baseTasks : tasks, dragState, items)

        // Build lookup from tick index -> { task, taskIndex, color }
        const tickAssignment = new Map()
        displayTasks.forEach((task, taskIndex) => {
          const color = GROUP_COLORS[taskIndex % GROUP_COLORS.length]
          for (let i = task.startIdx; i <= task.endIdx; i += 1) {
            tickAssignment.set(i, { task, taskIndex, color })
          }
        })

        const dragLo = isLiveDragRange ? Math.min(dragState.anchorIdx, dragState.currentIdx) : -1
        const dragHi = isLiveDragRange ? Math.max(dragState.anchorIdx, dragState.currentIdx) : -1
        const dragOverlappedCount = isLiveDragRange
          ? dragState.baseTasks.filter(t => !(t.endIdx < dragLo || t.startIdx > dragHi)).length
          : 0

        function describeTask(task) {
          const slice = items.slice(task.startIdx, task.endIdx + 1)
          const first = slice[0]
          const last = slice[slice.length - 1]
          if (!first || !last) return null
          if (Array.isArray(task.itemIds) && task.itemIds.length > 0) {
            if (slice.length !== task.itemIds.length || slice.some((it, i) => it?.id !== task.itemIds[i])) {
              return null
            }
          }
          const rangeLabel = formatRange(first.startTurn, last.endTurn, t)
          const isAll = task.kind === 'all' || (task.startIdx === 0 && task.endIdx === items.length - 1)
          let typeLabel = t('compact.typeMerge')
          if (slice.length === 1 && first.kind === 'summary' && !(isAll && ruler?.hasMemory)) {
            typeLabel = t('compact.typeRecompact')
          } else if (isAll) {
            typeLabel = t('compact.typeFull')
          } else if (slice.length === 1) {
            typeLabel = t('compact.typeSingle')
          }
          let tokens = slice.reduce((sum, it) => sum + (it.estimatedMainTokens ?? 0), 0)
          if (isAll && ruler?.hasMemory) tokens += (ruler.memoryEstimatedTokens ?? 0)
          return { rangeLabel, typeLabel, tokens, isAll, itemIds: slice.map(it => it.id) }
        }

        const describedTasks = displayTasks.map((task, idx) => ({
          task,
          idx,
          color: GROUP_COLORS[idx % GROUP_COLORS.length],
          info: describeTask(task),
        })).filter(entry => entry.info !== null)

        const retainedTokens = ruler?.fixedRetainedEstimatedTokens ?? ((ruler?.retainedEstimatedTokens ?? 0) + (ruler?.headerEstimatedTokens ?? 0))
        const totalVisibleContextTokens = items.reduce((sum, it) => sum + (it.estimatedMainTokens ?? 0), 0)
          + (ruler?.hasMemory ? (ruler.memoryEstimatedTokens ?? 0) : 0)
          + retainedTokens
        const totalSelectedTokens = describedTasks.reduce((sum, e) => sum + e.info.tokens, 0)
        const selectedSharePercent = totalVisibleContextTokens > 0
          ? Math.min(100, Math.round((totalSelectedTokens / totalVisibleContextTokens) * 100))
          : 0

        const effectiveModelOverride = modelOverride ?? { mode: 'follow' }
        const effectiveProvider = effectiveModelOverride.mode === 'custom' ? (effectiveModelOverride.provider ?? '') : ''
        const effectiveModel = effectiveModelOverride.mode === 'custom' ? (effectiveModelOverride.model ?? '') : ''
        const selectedModelEntry = findCatalogModel(modelGroups, effectiveProvider, effectiveModel)
        const effortInfo = clientEffortOptions(selectedModelEntry, reasoningEffortOverride ?? 'default')
        // Per-field "uninitialized" display after a failed settings load: an
        // untouched (null) override shows the settings-page default, while a
        // manual pick makes that field an explicit override.
        const showSettingsDefaultModel = Boolean(settingsLoadFailed) && modelOverride == null
        const showSettingsDefaultEffort = Boolean(settingsLoadFailed) && reasoningEffortOverride == null
        const effectiveEffort = showSettingsDefaultEffort
          ? CLIENT_SETTINGS_DEFAULT_VALUE
          : (effortInfo.disabled
            ? (reasoningEffortOverride ?? 'default')
            : (effortInfo.options.some(option => option.value === (reasoningEffortOverride ?? 'default'))
              ? (reasoningEffortOverride ?? 'default')
              : adjustClientReasoningEffort(reasoningEffortOverride ?? 'default', selectedModelEntry)))

        function handleModalModelChange(e) {
          if (e.target.value === CLIENT_SETTINGS_DEFAULT_VALUE) {
            setCompactState(sessionId, prev => ({ ...prev, modelOverride: null }))
            return
          }
          const { provider, model } = parseModelOptionKey(e.target.value)
          const entry = findCatalogModel(modelGroups, provider, model)
          const nextModelOverride = provider ? { mode: 'custom', provider, model } : { mode: 'follow' }
          setCompactState(sessionId, prev => {
            // Keep an untouched effort untouched (settings-page default) when
            // the settings load failed; otherwise adjust it for the new model.
            const nextEffort = prev.reasoningEffortOverride == null && prev.settingsLoadFailed
              ? null
              : adjustClientReasoningEffort(prev.reasoningEffortOverride ?? 'default', entry)
            return {
              ...prev,
              modelOverride: nextModelOverride,
              reasoningEffortOverride: nextEffort,
              settingsLoadFailed: nextEffort != null ? false : prev.settingsLoadFailed,
            }
          })
        }

        function handleModalEffortChange(e) {
          if (e.target.value === CLIENT_SETTINGS_DEFAULT_VALUE) {
            setCompactState(sessionId, prev => ({ ...prev, reasoningEffortOverride: null }))
            return
          }
          setCompactState(sessionId, prev => ({
            ...prev,
            reasoningEffortOverride: e.target.value,
            settingsLoadFailed: prev.modelOverride != null ? false : prev.settingsLoadFailed,
          }))
        }

        async function startGeneration() {
          if (describedTasks.length === 0) return
          if (!modelSeedReady) return
          if (getCompactState(sessionId).phase !== 'select') return
          if (startGenerationLockRef.current) return
          startGenerationLockRef.current = true
          const mySeq = getCompactState(sessionId).launchSeq + 1
          setCompactState(sessionId, prev => ({
            ...prev,
            launchSeq: mySeq,
            commitStatus: 'idle',
            error: null,
            pollError: null,
            commitError: null,
            phase: 'generating',
            previewId: null,
            preview: null,
          }))
          try {
            const groupsPayload = describedTasks.map((entry, idx) => ({
              id: entry.task.id || ('group-' + (idx + 1)),
              itemIds: entry.info.itemIds,
              isFull: entry.info.isAll,
            }))
            const stateBeforeGenerate = getCompactState(sessionId)
            const res = await ctx.connection.rpc.call('/dsh-slim', 'compactGenerate', {
              sessionId,
              groups: groupsPayload,
              ...(stateBeforeGenerate.modelOverride ? { modelOverride: stateBeforeGenerate.modelOverride } : {}),
              ...(stateBeforeGenerate.reasoningEffortOverride
                ? { reasoningEffortOverride: effectiveEffort }
                : {}),
            })
            const cur = getCompactState(sessionId)
            if (cur.launchSeq !== mySeq || cur.phase !== 'generating') {
              // User cancelled, discarded, or started a newer run while compactGenerate was in-flight: clean up late backend preview.
              const latePid = res?.ok ? res.value?.previewId : null
              if (latePid) {
                void ctx.connection.rpc.call('/dsh-slim', 'compactCancel', { sessionId, previewId: latePid }).catch(() => {})
                void ctx.connection.rpc.call('/dsh-slim', 'compactDiscard', { sessionId, previewId: latePid }).catch(() => {})
              }
              return
            }
            if (!res?.ok) throw new Error(formatCompactRpcError(res, 'compact.startError', t))
            const initial = res.value
            if (initial.status !== 'running') {
              if (initial.status === 'cancelled') {
                setCompactState(sessionId, prev => prev.launchSeq === mySeq
                  ? { ...prev, phase: 'select', minimized: false, previewId: null, preview: null }
                  : prev)
              } else {
                setCompactState(sessionId, prev => prev.launchSeq === mySeq
                  ? {
                      ...prev,
                      phase: 'preview',
                      previewId: initial.previewId,
                      preview: initial,
                      refreshingPreview: false,
                      checkedIds: syncCheckedFromPreview(new Set(), new Set(), initial),
                      userToggledIds: new Set(),
                      expandedIds: new Set(),
                    }
                  : prev)
              }
            } else {
              setCompactState(sessionId, prev => prev.launchSeq === mySeq
                ? {
                    ...prev,
                    phase: 'generating',
                    previewId: initial.previewId,
                    preview: initial,
                    userToggledIds: new Set(),
                    expandedIds: new Set(),
                  }
                : prev)
            }
          } catch (err) {
            setCompactState(sessionId, prev => prev.launchSeq === mySeq
              ? {
                  ...prev,
                  error: errorText(err),
                  phase: 'select',
                  open: true,
                  minimized: false,
                  previewId: null,
                  preview: null,
                }
              : prev)
          } finally {
            startGenerationLockRef.current = false
          }
        }

        async function cancelGeneration() {
          const prev = getCompactState(sessionId)
          const pid = prev.previewId
          setCompactState(sessionId, cur => ({
            ...cur,
            launchSeq: cur.launchSeq + 1,
            phase: 'select',
            minimized: false,
            previewId: null,
            preview: null,
            error: null,
            pollError: null,
          }))
          if (pid) {
            void ctx.connection.rpc.call('/dsh-slim', 'compactCancel', { sessionId, previewId: pid }).catch(() => {})
            void ctx.connection.rpc.call('/dsh-slim', 'compactDiscard', { sessionId, previewId: pid }).catch(() => {})
          }
        }

        async function confirmCommit() {
          const committableIds = [...checkedIds].filter(id => {
            const g = (preview?.groups ?? []).find(item => item.id === id)
            return g && g.status === 'success' && !g.stale
          })
          const targetPreviewId = previewId
          if (!targetPreviewId || committableIds.length === 0 || commitPhaseRef.current !== 'idle') return
          commitPhaseRef.current = 'processing'
          setCompactState(sessionId, prev => ({ ...prev, commitStatus: 'processing', commitError: null }))
          try {
            const res = await ctx.connection.rpc.call('/dsh-slim', 'compactCommit', {
              sessionId,
              previewId: targetPreviewId,
              selectedGroupIds: committableIds,
            })
            if (getCompactState(sessionId).previewId !== targetPreviewId) return
            if (!res?.ok) {
              throw new Error(formatCompactRpcError(res, 'compact.commitError', t))
            }
            if (!mountedRef.current) {
              setCompactState(sessionId, prev => prev.previewId === targetPreviewId
                ? createEmptyCompactState(prev.launchSeq + 1)
                : prev)
              return
            }
            commitPhaseRef.current = 'done'
            setCompactState(sessionId, prev => prev.previewId === targetPreviewId
              ? { ...prev, commitStatus: 'done', commitError: null }
              : prev)
            const reduced = prefersReducedMotion()
            const holdMs = reduced ? 120 : 480
            const fadeMs = reduced ? 0 : 160
            const t1 = setTimeout(() => {
              if (!mountedRef.current) return
              setClosing(true)
              const t2 = setTimeout(() => {
                setCompactState(sessionId, prev => prev.previewId === targetPreviewId
                  ? createEmptyCompactState(prev.launchSeq + 1)
                  : prev)
                if (mountedRef.current) setClosing(false)
              }, fadeMs)
              closeTimersRef.current.push(t2)
            }, holdMs)
            closeTimersRef.current.push(t1)
          } catch (err) {
            if (mountedRef.current) {
              commitPhaseRef.current = 'idle'
              setClosing(false)
            }
            setCompactState(sessionId, prev => prev.previewId === targetPreviewId
              ? { ...prev, commitStatus: 'idle', commitError: errorText(err) }
              : prev)
          }
        }

        function handleTickKeyDown(e, idx) {
          const key = e.key
          const isConfirm = key === 'Enter' || key === ' ' || key === 'Spacebar'
          const isMove = key === 'ArrowLeft' || key === 'ArrowRight' || key === 'Home' || key === 'End'
          if (!isConfirm && !isMove) return
          if (items.length === 0) return
          e.preventDefault()
          const lastIdx = items.length - 1
          const cursor = Math.min(Math.max(0, keyboardIdxRef.current ?? idx), lastIdx)
          if (isConfirm) {
            const ds = dragStateRef.current
            if (ds && ds.keyboard) {
              if (ds.anchorIdx !== ds.currentIdx) {
                setTasks(() => commitDragInteraction(ds.baseTasks, ds, items))
              }
              updateDragState(null)
              keyboardAnchorRef.current = null
            } else {
              setTasks(prevTasks => toggleSingleTick(prevTasks, cursor, items))
            }
            return
          }
          let next = cursor
          if (key === 'ArrowRight') next = Math.min(lastIdx, cursor + 1)
          else if (key === 'ArrowLeft') next = Math.max(0, cursor - 1)
          else if (key === 'Home') next = 0
          else if (key === 'End') next = lastIdx
          keyboardIdxRef.current = next
          setKeyboardIdx(next)
          setHoveredIdx(next)
          if (e.shiftKey) {
            const anchor = keyboardAnchorRef.current ?? cursor
            if (next === anchor) {
              // Range collapsed back to a single tick: leave preview mode so
              // Enter/Space naturally toggles that single tick.
              keyboardAnchorRef.current = null
              if (dragStateRef.current?.keyboard) updateDragState(null)
            } else {
              keyboardAnchorRef.current = anchor
              updateDragState({ anchorIdx: anchor, currentIdx: next, hasDragged: true, baseTasks: tasks, pointerId: null, keyboard: true })
            }
          } else {
            keyboardAnchorRef.current = null
            if (dragStateRef.current?.keyboard) updateDragState(null)
          }
          const el = tickRefsRef.current.get(next)
          if (el && typeof el.focus === 'function') el.focus()
        }

        function shouldShowTickLabel(idx, item, isSelected) {
          if (items.length <= 16) return true
          if (idx === 0 || idx === items.length - 1) return true
          if (item.kind === 'summary' || isSelected || hoveredIdx === idx) return true
          const step = items.length > 40 ? 5 : 3
          return idx % step === 0
        }

        const hoveredItem = hoveredIdx != null ? items[hoveredIdx] : null
        const tickWidth = dense ? 30 : items.length > 12 ? 42 : 56

        let headerTitle = t('compact.titleSelect')
        let headerSubtitle = t('compact.subtitleSelect')
        if (phase === 'generating') {
          headerTitle = t('compact.titleGenerating')
          headerSubtitle = t('compact.subtitleGenerating')
        } else if (phase === 'preview') {
          headerTitle = t('compact.titlePreview')
          headerSubtitle = t('compact.subtitlePreview')
        }

        const previewGroups = preview?.groups ?? []
        const succeededGroups = previewGroups.filter(g => g.status === 'success' && !g.stale)
        const checkedGroups = succeededGroups.filter(g => checkedIds.has(g.id))
        const totalBeforeSelected = checkedGroups.reduce((sum, g) => sum + (g.beforeTokens ?? 0), 0)
        const totalAfterSelected = checkedGroups.reduce((sum, g) => sum + (g.afterTokens ?? 0), 0)
        const totalSavedSelected = checkedGroups.reduce((sum, g) => sum + (g.savedTokens ?? 0), 0)
        const totalNetPercent = totalBeforeSelected > 0
          ? Math.round((Math.abs(totalSavedSelected) / totalBeforeSelected) * 100)
          : 0
        const netTone = totalSavedSelected > 0 ? 'saved' : totalSavedSelected < 0 ? 'warn' : 'neutral'

        const completedCount = preview?.completedCount ?? 0
        const totalCount = Math.max(1, preview?.totalCount ?? (previewGroups.length || 1))
        const isProgressIndeterminate = completedCount === 0 || totalCount <= 1
        const exactProgressPct = Math.round((completedCount / totalCount) * 100)

        const modalNode = h('div', {
          className: 'slim-cm-backdrop',
          'data-closing': closing ? 'true' : 'false',
          role: 'presentation',
          onPointerDown: e => {
            backdropPressRef.current = e.target === e.currentTarget
            backdropReleaseRef.current = false
            dragJustEndedRef.current = false
          },
          onPointerUp: e => {
            backdropReleaseRef.current = e.target === e.currentTarget
          },
          onClick: e => {
            const wasDrag = dragJustEndedRef.current
            dragJustEndedRef.current = false
            if (wasDrag) return
            if (e.target !== e.currentTarget) return
            if (!backdropPressRef.current || !backdropReleaseRef.current) return
            backdropPressRef.current = false
            backdropReleaseRef.current = false
            handleMinimizeOrClose()
          },
        },
        h('style', null, COMPACT_MODAL_STYLES),
        h('div', {
          className: 'slim-cm-dialog',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': headerTitle,
          ref: dialogRef,
          tabIndex: -1,
        },
        h('div', { className: 'slim-cm-header' },
          h('div', { className: 'slim-cm-header-text' },
            h('h2', { className: 'slim-cm-title' }, headerTitle),
            h('p', { className: 'slim-cm-subtitle' }, headerSubtitle),
          ),
          h('button', {
            type: 'button',
            className: 'slim-cm-close',
            disabled: commitPhase !== 'idle',
            'aria-label': phase === 'select' ? t('compact.closeAria') : t('compact.minimizeAria'),
            title: phase === 'select' ? t('compact.closeAria') : t('compact.minimizeTitle'),
            onClick: handleMinimizeOrClose,
          }, '×'),
        ),
        h('div', { className: 'slim-cm-body' },
          error ? h('div', { className: 'slim-cv-error', role: 'alert', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' } },
            h('span', null, error),
            phase === 'select' && !loading
              ? h('button', {
                  type: 'button',
                  className: 'slim-cm-btn slim-cm-btn-sm',
                  onClick: () => setInspectNonce(n => n + 1),
                }, t('compact.retry'))
              : null,
          ) : null,

          phase === 'select' && loading
            ? h(LoadingLine, { label: t('compact.inspectLoading') })
            : null,

          phase === 'select' && !loading && !error && items.length === 0
            ? h(EmptyState, {
                title: t('compact.emptyTitle'),
                body: t('compact.emptyBody'),
              })
            : null,

          phase === 'select' && !loading && items.length > 0
            ? h(React.Fragment, null,
              h('div', { className: 'slim-cm-modelbar' },
                h('div', { className: 'slim-cm-modelbar-field' },
                  h('label', { className: 'slim-cm-modelbar-label' }, t('compact.modelLabel')),
                  renderModelSelect({
                    groups: modelGroups,
                    provider: effectiveProvider,
                    model: effectiveModel,
                    disabled: loading || !modelSeedReady,
                    label: t('compact.modelLabel'),
                    className: 'slim-cm-modelbar-select',
                    onChange: handleModalModelChange,
                    settingsDefault: showSettingsDefaultModel,
                  }),
                ),
                h('div', { className: 'slim-cm-modelbar-field' },
                  h('label', { className: 'slim-cm-modelbar-label' }, t('compact.reasoningLabel')),
                  h('select', {
                    className: 'slim-cm-modelbar-select',
                    disabled: loading || !modelSeedReady || effortInfo.disabled,
                    'aria-label': t('compact.reasoningLabel'),
                    value: effectiveEffort,
                    onChange: handleModalEffortChange,
                  },
                    ...(showSettingsDefaultEffort
                      ? [h('option', { key: CLIENT_SETTINGS_DEFAULT_VALUE, value: CLIENT_SETTINGS_DEFAULT_VALUE }, t('compact.settingsDefault'))]
                      : []),
                    ...effortInfo.options.map(option =>
                      h('option', { key: option.value, value: option.value }, t(option.labelKey)),
                    ),
                  ),
                ),
                effortInfo.disabled
                  ? h('span', { className: 'slim-cm-modelbar-hint' }, t('settings.reasoningUnsupported'))
                  : null,
                settingsLoadFailed && (modelOverride == null || reasoningEffortOverride == null)
                  ? h('span', { className: 'slim-cm-modelbar-hint' }, t('compact.settingsLoadFailed'))
                  : null,
              ),
              h('div', { className: 'slim-cm-toolbar' },
                h('div', { className: 'slim-cm-toolbar-group' },
                  h('button', {
                    type: 'button',
                    className: 'slim-cm-btn slim-cm-btn-sm',
                    onClick: () => setTasks([{ id: newTaskId(), startIdx: 0, endIdx: items.length - 1, kind: 'all', itemIds: items.map(it => it.id) }]),
                  }, t('compact.selectAll')),
                  h('button', {
                    type: 'button',
                    className: 'slim-cm-btn slim-cm-btn-sm',
                    disabled: tasks.length === 0,
                    onClick: () => setTasks([]),
                  }, t('compact.clearSelection')),
                  items.length > 14 ? h('button', {
                    type: 'button',
                    className: 'slim-cm-btn slim-cm-btn-sm',
                    onClick: () => setDense(d => !d),
                  }, dense ? t('compact.densityComfort') : t('compact.densityCompact')) : null,
                ),
                h('div', { className: 'slim-cm-legend' },
                  h('span', { className: 'slim-cm-legend-item' },
                    h('span', { className: 'slim-cm-legend-tick', 'aria-hidden': 'true' }),
                    t('compact.legendTurn'),
                  ),
                  h('span', { className: 'slim-cm-legend-item' },
                    h('span', { className: 'slim-cm-legend-summary-icon', 'aria-hidden': 'true' },
                      h('span', { className: 'slim-cm-legend-summary-dot' }),
                      h('span', { className: 'slim-cm-legend-tick-summary' }),
                    ),
                    t('compact.legendSummary'),
                  ),
                ),
              ),
              h('div', { className: 'slim-cm-ruler-card' },
                h('div', { className: 'slim-cm-tooltip-slot' },
                  isLiveDragRange
                    ? h('div', { className: 'slim-cm-tooltip', role: 'status' },
                        h('div', { className: 'slim-cm-tooltip-head' },
                          t('compact.dragSelecting', { range: formatRange(items[dragLo].startTurn, items[dragHi].endTurn, t) }),
                          h('span', { className: 'slim-cv-kind', 'data-kind': 'active' },
                            dragOverlappedCount > 0 ? t('compact.dragMergeReplace') : t('compact.dragMerge')),
                        ),
                      )
                    : hoveredItem
                      ? h('div', { className: 'slim-cm-tooltip' },
                          h('div', { className: 'slim-cm-tooltip-head' },
                            h('span', null, hoveredItem.label),
                            hoveredItem.kind === 'summary'
                              ? h('span', { className: 'slim-cv-kind', 'data-kind': 'active' },
                                  hoveredItem.generation > 1 ? t('compact.summaryGen', { gen: hoveredItem.generation }) : t('compact.legendSummary'))
                              : hoveredItem.deferred
                                ? h('span', { className: 'slim-cv-kind' }, t('compact.tagDeferred'))
                                : !hoveredItem.coveredByMemory
                                  ? h('span', { className: 'slim-cv-kind' }, t('compact.tagUncompressed'))
                                  : h('span', { className: 'slim-cv-kind' }, t('compact.tagCompressed')),
                            h('span', { className: 'slim-cm-task-meta' }, t('compact.tokensApprox', { count: formatNumber(hoveredItem.estimatedMainTokens) })),
                          ),
                          hoveredItem.preview
                            ? h('div', { className: 'slim-cm-tooltip-preview' }, hoveredItem.preview)
                            : null,
                        )
                      : h('div', { className: 'slim-cm-tooltip-hint' }, t('compact.tooltipHint')),
                ),
                h('div', { className: 'slim-cm-ruler-scroll', ref: rulerScrollRef },
                  h('div', { className: 'slim-cm-ruler-track', role: 'listbox', 'aria-label': t('compact.rulerAria') },
                    h('div', { className: 'slim-cm-ruler-baseline', 'aria-hidden': 'true' }),
                    items.map((item, idx) => {
                      const assigned = tickAssignment.get(idx)
                      const isDragging = isLiveDragRange && idx >= dragLo && idx <= dragHi
                      const isSelected = Boolean(assigned)
                      let bandPos = null
                      if (assigned) {
                        bandPos = assigned.task.startIdx === assigned.task.endIdx ? 'single'
                          : idx === assigned.task.startIdx ? 'start'
                            : idx === assigned.task.endIdx ? 'end' : 'middle'
                      }
                      const cellStyle = {
                        minWidth: tickWidth + 'px',
                        ...(assigned ? { '--slim-group-accent': assigned.color.accent } : {}),
                      }
                      return h('div', {
                        key: item.id,
                        className: 'slim-cm-tick-cell',
                        style: cellStyle,
                        role: 'option',
                        tabIndex: idx === effectiveKeyboardIdx ? 0 : -1,
                        'aria-selected': isSelected ? 'true' : 'false',
                        'aria-label': item.label + (item.kind === 'summary' ? t('compact.optionSummarySuffix') : ''),
                        'data-kind': item.kind,
                        'data-selected': isSelected ? 'true' : 'false',
                        'data-dragging': isDragging ? 'true' : 'false',
                        'data-keyboard-cursor': idx === effectiveKeyboardIdx ? 'true' : 'false',
                        'data-index': idx,
                        ref: el => {
                          if (el) tickRefsRef.current.set(idx, el)
                          else tickRefsRef.current.delete(idx)
                        },
                        onFocus: () => {
                          keyboardIdxRef.current = idx
                          setKeyboardIdx(idx)
                          setHoveredIdx(idx)
                        },
                        onKeyDown: e => handleTickKeyDown(e, idx),
                        onMouseEnter: () => setHoveredIdx(idx),
                        onMouseLeave: () => setHoveredIdx(cur => cur === idx ? null : cur),
                        onPointerDown: e => {
                          if (e.button !== 0) return
                          const activeDrag = dragStateRef.current
                          if (activeDrag && !dragPointerMatches(activeDrag, e.pointerId)) return
                          e.preventDefault()
                          // A real pointer press takes over from any keyboard
                          // preview: forget the old keyboard anchor.
                          keyboardAnchorRef.current = null
                          keyboardIdxRef.current = idx
                          setKeyboardIdx(idx)
                          dragPointerXRef.current = e.clientX
                          updateDragState({ anchorIdx: idx, currentIdx: idx, anchorClientX: e.clientX, anchorClientY: e.clientY, hasDragged: false, baseTasks: tasks, pointerId: e.pointerId ?? null })
                        },
                        onPointerEnter: e => {
                          const activeDrag = dragStateRef.current
                          if (activeDrag && !dragPointerMatches(activeDrag, e?.pointerId)) return
                          setHoveredIdx(idx)
                          // Never let pointer motion rewrite a keyboard preview.
                          if (activeDrag?.keyboard) return
                          updateDragState(prev => advanceDragOnPointerEnter(prev, idx, e.clientX, e?.pointerId))
                        },
                      },
                      bandPos
                        ? h('div', {
                            className: 'slim-cm-tick-band',
                            'data-pos': bandPos,
                          })
                        : null,
                      item.kind === 'summary'
                        ? h('span', { className: 'slim-cm-tick-crown', 'aria-hidden': 'true' })
                        : null,
                      h('div', { className: 'slim-cm-tick-stem', 'aria-hidden': 'true' }),
                      h('div', { className: 'slim-cm-tick-notch', 'aria-hidden': 'true' }),
                      shouldShowTickLabel(idx, item, isSelected)
                        ? h('span', { className: 'slim-cm-tick-label' }, item.shortLabel)
                        : null)
                    }),
                  ),
                ),
              ),
              // Storage-style segmented token proportion bar (honest current visible context share)
              h('div', { className: 'slim-cm-segbar-card' },
                h('div', { className: 'slim-cm-segbar-head' },
                  h('span', null,
                    t('compact.contextEstPrefix'),
                    h('span', { className: 'slim-cm-segbar-strong' }, formatNumber(totalVisibleContextTokens)),
                    t('compact.contextEstSuffix'),
                  ),
                  h('span', null,
                    describedTasks.length > 0
                      ? h(React.Fragment, null,
                          t('compact.selectedEstPrefix'),
                          h('span', { className: 'slim-cm-segbar-strong' }, h(AnimatedNumber, { value: totalSelectedTokens })),
                          t('compact.selectedEstShare'),
                          h(AnimatedNumber, { value: selectedSharePercent, format: v => v + '%' }),
                          t('compact.selectedEstClose'),
                        )
                      : t('compact.clickToSeeShare'),
                  ),
                ),
                h('div', { className: 'slim-cm-segbar-track', 'aria-hidden': 'true' },
                  describedTasks.map(({ task, idx, color, info }) => {
                    const pct = totalVisibleContextTokens > 0
                      ? Math.max(0.5, (info.tokens / totalVisibleContextTokens) * 100)
                      : 0
                    return h('div', {
                      key: task.id,
                      className: 'slim-cm-segbar-seg',
                      style: { width: pct + '%', '--slim-group-accent': color.accent },
                      title: t('compact.segbarTitle', { index: idx + 1, range: info.rangeLabel, tokens: formatNumber(info.tokens) }),
                    })
                  }),
                ),
              ),
              h('div', { className: 'slim-cm-tasks-section' },
                h('div', { className: 'slim-cm-tasks-head' },
                  h('span', null, describedTasks.length > 0
                    ? t('compact.tasksSelected', { count: describedTasks.length })
                    : t('compact.tasksEmpty')),
                ),
                describedTasks.length > 0
                  ? h('div', { className: 'slim-cm-tasks-list' },
                      describedTasks.map(({ task, idx, color, info }) =>
                        h('span', {
                          key: task.id,
                          className: 'slim-cm-task-chip',
                          style: { '--slim-group-accent': color.accent },
                        },
                        h('span', { className: 'slim-cm-group-tag' }, '#' + (idx + 1)),
                        h('strong', null, info.rangeLabel),
                        h('span', { className: 'slim-cm-task-meta' }, info.typeLabel + ' · ~' + formatNumber(info.tokens)),
                        h('button', {
                          type: 'button',
                          className: 'slim-cm-task-remove',
                          'aria-label': t('compact.removeTaskAria', { index: idx + 1 }),
                          onClick: () => setTasks(prev => prev.filter(t => t.id !== task.id)),
                        }, '×')),
                      ),
                    )
                  : null,
              ),
            )
            : null,

          phase === 'generating' && pollError
            ? h('div', { className: 'slim-cv-error', role: 'alert', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' } },
                h('span', null, t('compact.pollError', { message: pollError })),
                h('button', {
                  type: 'button',
                  className: 'slim-cm-btn slim-cm-btn-sm',
                  onClick: () => setCompactState(sessionId, prev => prev.phase === 'generating' && prev.previewId
                    ? { ...prev, pollError: null, pollNonce: (prev.pollNonce ?? 0) + 1 }
                    : prev),
                }, t('compact.retry')),
              )
            : null,

          phase === 'generating' && !preview
            ? h('div', { className: 'slim-cm-progress-wrap' },
                h('div', { className: 'slim-cm-tasks-head' },
                  h('span', null, t('compact.startingTitle')),
                  h('span', null, t('compact.preparing')),
                ),
                h('div', { className: 'slim-cm-progress-bar', role: 'progressbar' },
                  h('div', { className: 'slim-cm-progress-fill', 'data-indeterminate': 'true' }),
                ),
                h('div', { className: 'slim-cm-progress-rows' },
                  describedTasks.map(({ task, idx, color, info }) =>
                    h('div', {
                      key: task.id,
                      className: 'slim-cm-progress-row',
                      'data-state': 'running',
                      style: { '--slim-group-accent': color.accent },
                    },
                    h('div', { className: 'slim-cm-progress-left' },
                      h('span', { className: 'slim-cm-task-icon-slot' }, h(TaskStatusIcon, { status: 'running', stale: false })),
                      h('span', { className: 'slim-cm-group-tag' }, '#' + (idx + 1)),
                      h('span', null, h('strong', null, info.rangeLabel), t('compact.beforeTokens', { count: formatNumber(info.tokens) })),
                    ),
                    h('span', { className: 'slim-cm-progress-status', 'data-tone': 'running' }, t('compact.startingStatus'))),
                  ),
                ),
              )
            : null,

          phase === 'generating' && preview
            ? h('div', { className: 'slim-cm-progress-wrap' },
                h('div', { className: 'slim-cm-tasks-head' },
                  h('span', null, t('compact.generatingTitle', { completed: completedCount, total: totalCount })),
                  h('span', null, isProgressIndeterminate ? t('compact.generatingStatus') : exactProgressPct + '%'),
                ),
                h('div', {
                  className: 'slim-cm-progress-bar',
                  role: 'progressbar',
                  'aria-valuenow': isProgressIndeterminate ? undefined : completedCount,
                  'aria-valuemax': totalCount,
                },
                h('div', {
                  className: 'slim-cm-progress-fill',
                  'data-indeterminate': isProgressIndeterminate ? 'true' : 'false',
                  style: isProgressIndeterminate ? undefined : { width: exactProgressPct + '%' },
                })),
                h('div', { className: 'slim-cm-progress-rows' },
                  previewGroups.map((g, idx) => {
                    const color = GROUP_COLORS[idx % GROUP_COLORS.length]
                    const statusText = g.stale ? t('compact.groupStale', { reason: formatStaleReason(g, t, 'compact.groupHistoryChanged') })
                      : g.status === 'running' ? t('compact.generatingStatus')
                        : g.status === 'success' ? t('compact.groupDone', { count: formatNumber(g.afterTokens) })
                          : g.status === 'failed' ? t('compact.groupFailed', { reason: formatGroupError(g, t, 'compact.groupUnknownError') })
                            : g.status === 'cancelled' ? t('compact.groupCancelled') : t('compact.groupPending')
                    const statusTone = g.stale || g.status === 'failed' ? 'error'
                      : g.status === 'running' ? 'running'
                        : g.status === 'success' ? 'success' : 'pending'
                    return h('div', {
                      key: g.id,
                      className: 'slim-cm-progress-row',
                      'data-state': g.stale ? 'stale' : g.status,
                      style: { '--slim-group-accent': color.accent },
                    },
                    h('div', { className: 'slim-cm-progress-left' },
                      h('span', { className: 'slim-cm-task-icon-slot' }, h(TaskStatusIcon, { status: g.status, stale: g.stale })),
                      h('span', { className: 'slim-cm-group-tag' }, '#' + (idx + 1)),
                      h('span', null,
                        h('strong', null, t('compact.turnLabel', { label: g.label })),
                        g.stale || g.beforeTokens == null
                          ? t('compact.invalidated')
                          : t('compact.beforeTokens', { count: formatNumber(g.beforeTokens) }),
                      ),
                    ),
                    h('span', { className: 'slim-cm-progress-status', 'data-tone': statusTone }, statusText))
                  }),
                ),
              )
            : null,

          phase === 'preview' && refreshError
            ? h('div', { className: 'slim-cv-error', role: 'alert', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' } },
                h('span', null, t('compact.previewRefreshError', { message: refreshError })),
                h('button', {
                  type: 'button',
                  className: 'slim-cm-btn slim-cm-btn-sm',
                  onClick: () => {
                    setRefreshError(null)
                    setRefreshNonce(n => n + 1)
                  },
                }, t('compact.retry')),
              )
            : null,

          phase === 'preview' && refreshingPreview && !refreshError
            ? h(LoadingLine, { label: t('compact.refreshingPreview') })
            : null,

          phase === 'preview' && preview && (!refreshingPreview || refreshError)
            ? h(React.Fragment, null,
              commitError ? h('div', { className: 'slim-cv-error', role: 'alert' }, commitError) : null,
              // Compact 3-column KPI summary strip for currently checked groups
              h('div', { className: 'slim-cm-kpi-strip' },
                h('div', { className: 'slim-cm-kpi-card' },
                  h('span', { className: 'slim-cm-kpi-label' }, t('compact.kpiBefore')),
                  h('div', { className: 'slim-cm-kpi-value' },
                    checkedGroups.length > 0 ? h(React.Fragment, null, '~', h(AnimatedNumber, { value: totalBeforeSelected }), h('span', { className: 'slim-cm-kpi-sub' }, 'tokens')) : '—'),
                ),
                h('div', { className: 'slim-cm-kpi-card' },
                  h('span', { className: 'slim-cm-kpi-label' }, t('compact.kpiAfter')),
                  h('div', { className: 'slim-cm-kpi-value' },
                    checkedGroups.length > 0 ? h(React.Fragment, null, '~', h(AnimatedNumber, { value: totalAfterSelected }), h('span', { className: 'slim-cm-kpi-sub' }, 'tokens')) : '—'),
                ),
                h('div', { className: 'slim-cm-kpi-card' },
                  h('span', { className: 'slim-cm-kpi-label' }, t('compact.kpiNet')),
                  h('div', { className: 'slim-cm-kpi-value', 'data-tone': checkedGroups.length > 0 ? netTone : 'neutral' },
                    checkedGroups.length === 0
                      ? t('compact.unchecked')
                      : totalSavedSelected > 0
                        ? h(React.Fragment, null,
                            t('compact.savedLabel'), h(AnimatedNumber, { value: totalNetPercent, format: v => v + '%' }),
                            h('span', { className: 'slim-cm-kpi-sub' }, '-', h(AnimatedNumber, { value: totalSavedSelected })),
                          )
                        : totalSavedSelected === 0
                          ? h(React.Fragment, null, t('compact.flatLabel'), h('span', { className: 'slim-cm-kpi-sub' }, '0'))
                          : h(React.Fragment, null,
                              t('compact.increasedLabel'), h(AnimatedNumber, { value: totalNetPercent, format: v => v + '%' }),
                              h('span', { className: 'slim-cm-kpi-sub' }, '+', h(AnimatedNumber, { value: Math.abs(totalSavedSelected) })),
                            ),
                  ),
                ),
              ),
              h('div', { className: 'slim-cm-preview-table' },
                h('div', { className: 'slim-cm-preview-head' },
                  h('span', null, t('compact.colReplace')),
                  h('span', null, t('compact.colTurn')),
                  h('span', { style: { textAlign: 'right' } }, t('compact.colBefore')),
                  h('span', { style: { textAlign: 'right' } }, t('compact.colAfter')),
                  h('span', { style: { textAlign: 'right' } }, t('compact.colDelta')),
                  h('span', null),
                ),
                previewGroups.map((g, idx) => {
                  const color = GROUP_COLORS[idx % GROUP_COLORS.length]
                  const isSuccess = g.status === 'success' && !g.stale
                  const isChecked = isSuccess && checkedIds.has(g.id)
                  const isExpanded = expandedIds.has(g.id)
                  let deltaText = '—'
                  let deltaTone = 'neutral'
                  if (g.stale) {
                    deltaText = t('compact.deltaStale')
                    deltaTone = 'error'
                  } else if (!isSuccess) {
                    deltaText = t('compact.deltaFailed')
                    deltaTone = 'error'
                  } else if (g.savedTokens > 0) {
                    deltaText = t('compact.deltaSaved', { pct: Math.abs(g.savedPercent ?? 0) })
                    deltaTone = 'saved'
                  } else if (g.savedTokens === 0) {
                    deltaText = t('compact.deltaFlat')
                    deltaTone = 'neutral'
                  } else {
                    deltaText = t('compact.deltaIncreased', { pct: Math.abs(g.savedPercent ?? 0) })
                    deltaTone = 'warn'
                  }
                  const scopeBadge = g.stale ? null : (g.isRecompact ? t('compact.badgeRecompact') : g.mode === 'full' ? t('compact.badgeFull') : null)
                  const beforeDetails = !g.stale && Array.isArray(g.beforeDetails) ? g.beforeDetails : []
                  const totalDetailChars = beforeDetails.reduce((sum, d) => sum + (d.chars || d.content?.length || 0), 0)
                  return h('div', {
                    key: g.id,
                    className: 'slim-cm-preview-row',
                    style: { '--slim-group-accent': color.accent },
                  },
                  h('div', {
                    className: 'slim-cm-preview-summary',
                    onClick: () => setCompactState(sessionId, prev => {
                      const next = new Set(prev.expandedIds)
                      if (next.has(g.id)) next.delete(g.id)
                      else next.add(g.id)
                      return { ...prev, expandedIds: next }
                    }),
                  },
                  h('input', {
                    type: 'checkbox',
                    className: 'slim-cm-checkbox',
                    checked: isChecked,
                    disabled: !isSuccess || refreshingPreview || commitPhase !== 'idle',
                    'aria-label': t('compact.replaceAria', { label: g.label }),
                    onClick: e => e.stopPropagation(),
                    onChange: e => {
                      const checked = e.target.checked
                      setCompactState(sessionId, prev => {
                        const nextChecked = new Set(prev.checkedIds)
                        if (checked) nextChecked.add(g.id)
                        else nextChecked.delete(g.id)
                        const nextToggled = new Set(prev.userToggledIds)
                        nextToggled.add(g.id)
                        return { ...prev, checkedIds: nextChecked, userToggledIds: nextToggled }
                      })
                    },
                  }),
                  h('div', null,
                    h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
                      h('span', { className: 'slim-cm-group-tag' }, '#' + (idx + 1)),
                      h('strong', null, t('compact.turnLabel', { label: g.label })),
                      g.stale ? h('span', { className: 'slim-cm-badge', 'data-tone': 'error' }, t('compact.deltaStale')) : null,
                      scopeBadge ? h('span', { className: 'slim-cm-badge' }, scopeBadge) : null,
                    ),
                    g.stale
                      ? h('div', { className: 'slim-cm-row-sub', 'data-tone': 'error' }, formatStaleReason(g, t, 'compact.staleReasonFallback'))
                      : !isSuccess
                        ? h('div', { className: 'slim-cm-row-sub', 'data-tone': 'error' }, formatGroupError(g, t, 'compact.failedReasonFallback'))
                        : formatUncheckedReason(g, t)
                          ? h('div', { className: 'slim-cm-row-sub', 'data-tone': 'warn' }, formatUncheckedReason(g, t))
                          : null,
                  ),
                  h('span', { className: 'slim-cm-num' }, g.stale || g.beforeTokens == null ? '—' : '~' + formatNumber(g.beforeTokens)),
                  h('span', { className: 'slim-cm-num' }, isSuccess ? '~' + formatNumber(g.afterTokens) : '—'),
                  h('span', { className: 'slim-cm-delta', 'data-tone': deltaTone }, deltaText),
                  h('span', { className: 'slim-cm-chevron-wrap', 'data-expanded': isExpanded ? 'true' : 'false' }, h(Chevron))),
                  h('div', { className: 'slim-cm-accordion', 'data-open': isExpanded ? 'true' : 'false' },
                    h('div', { className: 'slim-cm-accordion-inner' },
                      g.stale
                        ? h('div', { className: 'slim-cm-diff' },
                            h('div', { className: 'slim-cm-diff-pane' },
                              h('div', { className: 'slim-cm-diff-pane-head' },
                                h('span', null, t('compact.stalePaneHead', { label: g.label })),
                                h('span', { className: 'slim-cm-badge', 'data-tone': 'error' }, t('compact.staleCleared')),
                              ),
                              h('div', { className: 'slim-cm-diff-content' },
                                t('compact.stalePaneBody', { reason: formatStaleReason(g, t, 'compact.staleBodyFallback') }),
                              ),
                            ),
                          )
                        : h('div', { className: 'slim-cm-diff' },
                            h('div', { className: 'slim-cm-diff-grid' },
                              h('div', { className: 'slim-cm-diff-pane' },
                                h('div', { className: 'slim-cm-diff-pane-head' },
                                  h('span', null, g.isRecompact ? t('compact.oldSummary') : t('compact.beforeContent')),
                                  h('span', null,
                                    t('compact.beforeMainEst', { count: formatNumber(g.beforeTokens) })
                                    + (g.inputChars > 0 ? t('compact.beforeInputChars', { count: formatNumber(g.inputChars) }) : ''),
                                  ),
                                ),
                                h('div', { className: 'slim-cm-diff-content' },
                                  h('div', null, g.beforeContent || t('compact.emptyContent')),
                                  beforeDetails.length > 0
                                    ? h('details', { className: 'slim-cm-details' },
                                        h('summary', null, t('compact.expandDetails', { count: formatNumber(totalDetailChars) })),
                                        h('div', { className: 'slim-cm-details-list' },
                                          beforeDetails.map((detail, di) =>
                                            h('div', { key: di },
                                              h('div', { className: 'slim-cm-details-label' }, detail.label),
                                              h('pre', { className: 'slim-cm-details-pre' }, detail.content),
                                            ),
                                          ),
                                        ),
                                      )
                                    : null,
                                ),
                              ),
                              h('div', { className: 'slim-cm-diff-pane' },
                                h('div', { className: 'slim-cm-diff-pane-head' },
                                  h('span', null, t('compact.newSummary')),
                                  h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 8 } },
                                    isSuccess ? t('compact.tokensApprox', { count: formatNumber(g.afterTokens) }) : t('compact.notGenerated'),
                                    isSuccess && g.afterContent ? h(CopyButton, { text: g.afterContent, t }) : null,
                                  ),
                                ),
                                !g.stale && (g.generator || g.reasoningEffort)
                                  ? h('div', { className: 'slim-cm-diff-meta' },
                                      g.generator ? `${t('compact.modelLabel')}: ${g.generator.provider} / ${g.generator.model}` : null,
                                      g.generator && g.reasoningEffort ? ' · ' : null,
                                      g.reasoningEffort ? `${t('compact.reasoningLabel')}: ${g.reasoningEffort}` : null,
                                    )
                                  : null,
                                h('div', { className: 'slim-cm-diff-content' },
                                  isSuccess ? g.afterContent : (g.errorMessage || t('compact.failedSummaryFallback'))),
                              ),
                            ),
                          ),
                    ),
                  ))
                }),
              ),
            )
            : null,
        ),
        h('div', { className: 'slim-cm-footer' },
          phase === 'select'
            ? h(React.Fragment, null,
                h('div', { className: 'slim-cm-footer-info' },
                  describedTasks.length > 0
                    ? h(React.Fragment, null,
                        t('compact.footerSelectSummary', { count: describedTasks.length }),
                        h(AnimatedNumber, { value: totalSelectedTokens }),
                        t('compact.footerSelectSuffix'),
                      )
                    : t('compact.footerSelectEmpty'),
                ),
                h('div', { className: 'slim-cm-footer-actions' },
                  h('button', { type: 'button', className: 'slim-cm-btn', onClick: handleMinimizeOrClose }, t('compact.cancel')),
                  h('button', {
                    type: 'button',
                    className: 'slim-cm-btn slim-cm-btn-primary',
                    disabled: loading || !modelSeedReady || describedTasks.length === 0,
                    onClick: () => void startGeneration(),
                  }, t('compact.start')),
                ),
              )
            : phase === 'generating'
              ? h(React.Fragment, null,
                  h('div', { className: 'slim-cm-footer-info' }, t('compact.footerGenerating')),
                  h('div', { className: 'slim-cm-footer-actions' },
                    h('button', { type: 'button', className: 'slim-cm-btn', onClick: handleMinimizeOrClose }, t('compact.minimize')),
                    h('button', { type: 'button', className: 'slim-cm-btn slim-cm-btn-danger', onClick: () => void cancelGeneration() }, t('compact.cancelGeneration')),
                  ),
                )
              : h(React.Fragment, null,
                  h('div', { className: 'slim-cm-footer-info' },
                    refreshingPreview && refreshError
                      ? t('compact.footerValidationFailed')
                      : refreshingPreview
                        ? t('compact.footerValidating')
                      : checkedGroups.length > 0
                        ? h(React.Fragment, null,
                            t('compact.footerCheckedPrefix', { checked: checkedGroups.length, total: succeededGroups.length }),
                            totalSavedSelected >= 0
                              ? h(React.Fragment, null, t('compact.footerRelease'), h(AnimatedNumber, { value: totalSavedSelected }), t('compact.footerTokens'))
                              : h(React.Fragment, null, t('compact.footerIncrease'), h(AnimatedNumber, { value: Math.abs(totalSavedSelected) }), t('compact.footerTokens')),
                          )
                        : t('compact.footerUnchecked'),
                  ),
                  h('div', { className: 'slim-cm-footer-actions' },
                    h('button', {
                      type: 'button',
                      className: 'slim-cm-btn',
                      disabled: commitPhase !== 'idle',
                      onClick: handleMinimizeOrClose,
                    }, t('compact.minimize')),
                    h('button', {
                      type: 'button',
                      className: 'slim-cm-btn slim-cm-btn-danger',
                      disabled: commitPhase !== 'idle',
                      onClick: handleDiscardAll,
                    }, t('compact.discardAll')),
                    h('button', {
                      type: 'button',
                      className: 'slim-cm-btn slim-cm-btn-primary slim-cm-btn-commit',
                      'data-commit-state': commitPhase,
                      disabled: refreshingPreview || checkedGroups.length === 0 || commitPhase !== 'idle',
                      onClick: () => void confirmCommit(),
                    },
                    commitPhase === 'processing'
                      ? h(React.Fragment, null, h('span', { className: 'slim-cm-btn-spinner', 'aria-hidden': 'true' }), t('compact.committing'))
                      : commitPhase === 'done'
                        ? h(React.Fragment, null,
                            h('svg', { className: 'slim-cm-btn-check', viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
                              h('path', { d: 'M3.2 8.4l3.1 3.1 6.5-6.6', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round' }),
                            ),
                            t('compact.committed'),
                          )
                        : t('compact.commitSelected')),
                  ),
                ),
        )))

        return createPortal && typeof document !== 'undefined' && document.body
          ? createPortal(modalNode, document.body)
          : modalNode
      }

      function CompactDialogOverlay({ sessionId, useProjection }) {
        const preset = useProjection('agentPreset')
        const validPreset = typeof preset === 'string' && preset ? preset : null
        const latestPresetRef = React.useRef(null)
        // Record synchronously during render so /compact availability never
        // waits for a post-mount effect; a transient empty preset must not
        // erase a known-good value.
        if (sessionId && validPreset) {
          latestPresetRef.current = { sessionId, preset: validPreset }
          sessionPresets.set(sessionId, validPreset)
        } else if (latestPresetRef.current?.sessionId !== sessionId) {
          latestPresetRef.current = null
        }
        React.useEffect(() => {
          if (!sessionId) return undefined
          const owner = {}
          sessionPresetOwners.set(sessionId, owner)
          if (latestPresetRef.current?.sessionId === sessionId && latestPresetRef.current.preset) {
            sessionPresets.set(sessionId, latestPresetRef.current.preset)
          }
          return () => {
            if (sessionPresetOwners.get(sessionId) === owner) {
              sessionPresetOwners.delete(sessionId)
              sessionPresets.delete(sessionId)
            }
          }
        }, [sessionId])

        const compactState = useCompactSessionState(sessionId)

        // Poll generating jobs in the background even when minimized so the dock pill updates automatically.
        React.useEffect(() => {
          if (!sessionId || compactState.phase !== 'generating' || !compactState.previewId) return undefined
          const pid = compactState.previewId
          let stopped = false
          let timer = null
          let failures = 0

          function handleTransientFailure(message) {
            if (stopped) return
            failures += 1
            if (failures <= POLL_MAX_RETRIES) {
              const delay = POLL_RETRY_BASE_MS * Math.pow(2, failures - 1)
              timer = setTimeout(poll, delay)
              return
            }
            setCompactState(sessionId, prev => prev.previewId === pid
              ? { ...prev, pollError: message }
              : prev)
          }

          async function poll() {
            try {
              const pr = await ctx.connection.rpc.call('/dsh-slim', 'compactProgress', {
                sessionId,
                previewId: pid,
              })
              if (stopped) return
              if (!pr?.ok) {
                if (isPreviewGone(pr)) {
                  setCompactState(sessionId, prev => prev.previewId === pid
                    ? { ...prev, phase: 'select', minimized: false, previewId: null, preview: null, pollError: null, error: formatCompactRpcError(pr, 'compact.previewExpired', t) }
                    : prev)
                  return
                }
                handleTransientFailure(formatCompactRpcError(pr, 'compact.progressError', t))
                return
              }
              failures = 0
              const snapshot = pr.value
              if (snapshot.status !== 'running') {
                if (snapshot.status === 'cancelled') {
                  setCompactState(sessionId, prev => prev.previewId === pid
                    ? { ...prev, phase: 'select', minimized: false, previewId: null, preview: null, pollError: null }
                    : prev)
                } else {
                  setCompactState(sessionId, prev => prev.previewId === pid
                    ? {
                        ...prev,
                        phase: 'preview',
                        preview: snapshot,
                        pollError: null,
                        refreshingPreview: false,
                        checkedIds: syncCheckedFromPreview(prev.checkedIds, prev.userToggledIds, snapshot),
                        expandedIds: pruneExpandedFromPreview(prev.expandedIds, snapshot),
                      }
                    : prev)
                }
                return
              }
              setCompactState(sessionId, prev => prev.previewId === pid ? { ...prev, preview: snapshot, pollError: null } : prev)
            } catch (err) {
              if (!stopped) {
                handleTransientFailure(errorText(err) || t('compact.progressError'))
              }
              return
            }
            if (!stopped) timer = setTimeout(poll, 350)
          }

          timer = setTimeout(poll, 250)
          return () => {
            stopped = true
            if (timer) clearTimeout(timer)
          }
        }, [sessionId, compactState.phase, compactState.previewId, compactState.pollNonce])

        if (!compactState.open || !isSlimPreset(preset)) return null
        return h(CompactDialogModal, { key: sessionId, sessionId, compactState })
      }

      function CompactDockIndicator({ sessionId, useProjection }) {
        const preset = useProjection('agentPreset')
        const compactState = useCompactSessionState(sessionId)
        if (!isSlimPreset(preset)) return null
        if (compactState.open || !compactState.minimized) return null
        const isGenerating = compactState.phase === 'generating'
        const isPollError = isGenerating && Boolean(compactState.pollError)
        const isError = isPollError || (!isGenerating && compactState.phase === 'select' && Boolean(compactState.error))
        if (!isGenerating && !isError && !(compactState.phase === 'preview' && compactState.previewId)) return null

        const preview = compactState.preview
        const completed = preview?.completedCount ?? 0
        const total = Math.max(1, preview?.totalCount ?? (compactState.tasks?.length || 1))
        const dockIndet = !preview || completed === 0 || total <= 1
        const dockPct = Math.round((completed / total) * 100)
        const groups = preview?.groups ?? []
        const hasIssues = isError || (!isGenerating && groups.some(g => g.stale || g.status === 'failed'))
        const pillTone = isPollError ? 'warn' : isGenerating ? 'running' : hasIssues ? 'warn' : 'ready'
        const label = isPollError
          ? t('compact.dockPollError', { error: compactState.pollError })
          : isGenerating
            ? (preview ? t('compact.dockRunning', { completed, total }) : t('compact.dockStarting'))
            : isError
              ? t('compact.dockError', { error: compactState.error })
              : t('compact.dockReady', { count: preview?.succeededCount ?? 0 })

        return h('span', { className: 'slim-cm-dock-pill', 'data-tone': pillTone, role: isError ? 'alert' : 'status', title: label },
          h('style', null, COMPACT_DOCK_STYLES),
          isGenerating && !isPollError
            ? h('span', { className: 'slim-cm-dock-spinner', 'aria-hidden': 'true' })
            : h('span', { className: 'slim-cm-dock-dot', 'data-tone': hasIssues ? 'warn' : 'ready', 'aria-hidden': 'true' }),
          h('span', { className: 'slim-cm-dock-text' }, label),
          isGenerating && !isPollError
            ? h('span', { className: 'slim-cm-dock-bar', 'aria-hidden': 'true' },
                h('span', {
                  className: 'slim-cm-dock-bar-fill',
                  'data-indeterminate': dockIndet ? 'true' : 'false',
                  style: dockIndet ? undefined : { width: dockPct + '%' },
                }),
              )
            : null,
          h('button', {
            type: 'button',
            className: 'slim-cm-dock-btn',
            onClick: () => openCompactDialog(sessionId),
          }, isPollError ? t('compact.dockView') : isGenerating ? t('compact.dockViewProgress') : isError ? t('compact.dockView') : t('compact.dockResume')),
          h('button', {
            type: 'button',
            className: 'slim-cm-dock-btn slim-cm-dock-btn-ghost',
            onClick: () => discardCompactDialog(sessionId),
          }, isGenerating ? t('compact.dockCancel') : isError ? t('compact.dockClose') : t('compact.dockDiscard')),
        )
      }

      // Performance-usage detail mode (native compact vs detailed) lives in
      // the host 'ui-chat' settings namespace; the native pill receives it via
      // an entry inject face this plugin cannot reuse, so read the same
      // accepted value through configForms when available.
      let slimPerformanceUsageMode = 'detailed'
      const slimPerformanceListeners = new Set()
      try {
        // Optional dependency: subscribe only when the host provides
        // configForms, so older/minimal hosts keep loading this plugin and
        // the pill simply stays in the host-default detailed mode.
        ctx.inject?.(['configForms'], scope => {
          try {
            const chatSettingsForm = scope?.configForms?.get?.('ui-chat') ?? ctx.configForms?.get?.('ui-chat')
            if (!chatSettingsForm) return
            const adoptPerformanceUsage = () => {
              const accepted = chatSettingsForm.getSnapshot?.().value?.performanceUsage
              const next = accepted === 'compact' ? 'compact' : 'detailed'
              if (next !== slimPerformanceUsageMode) {
                slimPerformanceUsageMode = next
                for (const listener of [...slimPerformanceListeners]) listener(next)
              }
            }
            adoptPerformanceUsage()
            chatSettingsForm.subscribe?.(adoptPerformanceUsage)
          } catch {}
        })
      } catch {
        // No configForms on this host: fall back to detailed (the host default).
      }
      let slimStatAnchorSeq = 0

      function SlimUsagePill({ sessionId, useSession, useProjection, usePerformanceUsage }) {
        const preset = useProjection('agentPreset')
        const mainUsageRaw = useProjection('tokenUsage')
        const running = typeof useSession === 'function' ? useSession(session => session.running) : false
        const injectedMode = typeof usePerformanceUsage === 'function' ? usePerformanceUsage(value => value) : undefined
        const nonSlim = typeof preset === 'string' && preset.length > 0 && !isSlimPreset(preset)
        const [perfMode, setPerfMode] = React.useState(slimPerformanceUsageMode)
        const [usageState, setUsageState] = React.useState({ sessionId: null, include: true, comp: null })
        const [open, setOpen] = React.useState(false)
        const rootRef = React.useRef(null)
        const panelRef = React.useRef(null)
        const anchorRef = React.useRef(null)
        if (!anchorRef.current) anchorRef.current = `--dsh-slim-stat-${++slimStatAnchorSeq}`
        const runningRef = React.useRef(false)
        runningRef.current = running
        const usageStateRef = React.useRef(usageState)
        usageStateRef.current = usageState

        React.useEffect(() => {
          const listener = next => setPerfMode(next)
          slimPerformanceListeners.add(listener)
          return () => { slimPerformanceListeners.delete(listener) }
        }, [])

        React.useEffect(() => {
          if (!open || typeof document === 'undefined') return undefined
          const onKeyDown = event => { if (event.key === 'Escape') setOpen(false) }
          const onPointer = event => {
            if (rootRef.current?.contains(event.target) !== true
              && panelRef.current?.contains(event.target) !== true) setOpen(false)
          }
          document.addEventListener('keydown', onKeyDown)
          document.addEventListener('pointerdown', onPointer)
          document.addEventListener('click', onPointer, true)
          return () => {
            document.removeEventListener('keydown', onKeyDown)
            document.removeEventListener('pointerdown', onPointer)
            document.removeEventListener('click', onPointer, true)
          }
        }, [open])

        React.useEffect(() => {
          if (!sessionId || nonSlim) return undefined
          const controller = new AbortController()
          const { signal } = controller
          let stopped = false
          let timer = null
          async function poll() {
            try {
              const settingsResult = await ctx.connection.rpc.call('/dsh-slim', 'getSettings', {}, signal)
              if (stopped || signal.aborted) return
              const include = settingsResult?.ok
                ? settingsResult.value?.includeCompactionInUsage !== false
                : usageStateRef.current.include !== false
              const usageResult = await ctx.connection.rpc.call('/dsh-slim', 'compressionUsage', { sessionId }, signal)
              if (stopped || signal.aborted) return
              const comp = usageResult?.ok && usageResult.value && typeof usageResult.value === 'object'
                ? slimUsageBuckets(usageResult.value)
                : null
              setUsageState(prev => {
                const sameComp = JSON.stringify(prev.comp) === JSON.stringify(comp)
                if (prev.sessionId === sessionId && prev.include === include && sameComp) return prev
                return { sessionId, include, comp }
              })
            } catch {
              // Keep the last known values; the next poll retries.
            } finally {
              if (!stopped) timer = setTimeout(poll, runningRef.current ? 2000 : 4000)
            }
          }
          void poll()
          return () => {
            stopped = true
            if (timer) clearTimeout(timer)
            controller.abort()
          }
        }, [sessionId, nonSlim])

        const main = mainUsageRaw ? slimUsageBuckets(mainUsageRaw) : null
        const settled = usageState.sessionId === sessionId
        const comp = settled && usageState.comp ? slimUsageBuckets(usageState.comp) : slimZeroBuckets()
        const compTotal = slimTotalTokens(comp)
        const includeCompaction = settled ? usageState.include !== false : true
        const useMerged = includeCompaction && !nonSlim && compTotal > 0
        const display = useMerged ? mergeSlimUsage(main, comp) : main
        if (!display || slimTotalTokens(display) === 0) return null

        const mode = injectedMode === 'compact' || injectedMode === 'detailed' ? injectedMode : perfMode
        const cacheHit = slimCacheHitPercent(display)
        const icon = h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, 'aria-hidden': 'true' },
          h('ellipse', { cx: 8, cy: 3.4, rx: 5.4, ry: 2.1 }),
          h('path', { d: 'M2.6 3.4v9.2c0 1.2 2.4 2.1 5.4 2.1s5.4-.9 5.4-2.1V3.4' }),
          h('path', { d: 'M2.6 8c0 1.2 2.4 2.1 5.4 2.1s5.4-.9 5.4-2.1' }),
        )
        const exactCount = value => t('usage.count', { count: formatSlimExactTokens(value) })

        if (mode === 'compact') {
          if (cacheHit === null) return null
          const hitText = t('usage.cacheHitPill', { percent: cacheHit })
          return h('span', { className: 'slim-usage-anchor', 'data-composer-stat': 'usage' },
            h('style', null, USAGE_PILL_STYLES),
            h('span', { className: 'slim-usage-pill', title: hitText },
              icon,
              h('span', { className: 'slim-usage-label' }, hitText),
            ),
          )
        }

        const total = slimTotalTokens(display)
        const totalText = t('usage.count', { count: formatSlimTokens(total) })
        const cacheHitText = cacheHit !== null ? t('usage.cacheHitPill', { percent: cacheHit }) : null
        const pillText = cacheHitText ? `${totalText} · ${cacheHitText}` : totalText
        const label = cacheHitText
          ? [totalText, h('span', { key: 'sep', className: 'slim-usage-sep', 'aria-hidden': 'true' }, '·'), cacheHitText]
          : totalText
        const panel = h('div', {
          ref: panelRef,
          className: 'slim-usage-panel',
          role: 'dialog',
          'aria-label': t('usage.label'),
          style: { positionAnchor: anchorRef.current },
        },
          h('div', { className: 'slim-usage-title' },
            h('span', { className: 'slim-usage-title-label' }, icon, t('usage.label')),
            h('span', { className: 'slim-usage-title-value' }, exactCount(total)),
          ),
          h('div', { className: 'slim-usage-title-rule', 'aria-hidden': 'true' }),
          h('dl', { className: 'slim-usage-details' },
            cacheHit !== null
              ? h(React.Fragment, { key: 'cache-hit' },
                  h('dt', null, t('usage.cacheHit')),
                  h('dd', null, `${cacheHit}%`),
                )
              : null,
            h('dt', null, t('usage.input')),
            h('dd', null, exactCount(display.uncachedInputTokens)),
            h('dt', null, t('usage.cacheRead')),
            h('dd', null, exactCount(display.cacheReadTokens)),
            display.cacheWriteTokens !== 0
              ? h(React.Fragment, { key: 'cache-write' },
                  h('dt', null, t('usage.cacheWrite')),
                  h('dd', null, exactCount(display.cacheWriteTokens)),
                )
              : null,
            h('dt', null, t('usage.output')),
            h('dd', null, exactCount(display.outputTokens)),
          ),
          useMerged
            ? h('div', { className: 'slim-usage-subtotal' }, t('usage.compressionPart', { count: formatSlimExactTokens(compTotal) }))
            : null,
        )
        return h('span', {
          ref: rootRef,
          className: 'slim-usage-anchor',
          'data-composer-stat': 'usage',
          style: { anchorName: anchorRef.current },
        },
          h('style', null, USAGE_PILL_STYLES),
          h('button', {
            type: 'button',
            className: 'slim-usage-pill',
            title: pillText,
            'aria-haspopup': 'dialog',
            'aria-expanded': open ? 'true' : 'false',
            'aria-label': pillText,
            onClick: () => setOpen(value => !value),
          },
            icon,
            h('span', { className: 'slim-usage-label' }, label),
          ),
          open
            ? (createPortal && typeof document !== 'undefined' ? createPortal(panel, document.body) : panel)
            : null,
        )
      }

      function WaitNotice({ sessionId, useSession, useProjection }) {
        const running = useSession(session => session.running)
        const preset = useProjection('agentPreset')
        const latest = useProjection('turnOutline')?.at(-1)
        const turn = running && isSlimPreset(preset) && latest?.prompt === '' ? latest.turn : null
        const [visible, setVisible] = React.useState(null)
        React.useEffect(() => {
          setVisible(null)
          if (!sessionId || !turn || turn < 2) return
          const controller = new AbortController()
          const { signal } = controller
          let timer
          let checks = 0
          let consecutiveFailures = 0
          async function check() {
            try {
              const result = await ctx.connection.rpc.call('/dsh-slim', 'waiting', { sessionId, turn }, signal)
              if (signal.aborted) return
              consecutiveFailures = 0
              const waiting = result.ok && result.value === true
              setVisible(waiting ? { sessionId, turn } : null)
              if (waiting || ++checks < 3) timer = setTimeout(check, 600)
            } catch {
              if (signal.aborted) return
              setVisible(null)
              // A transient RPC failure must not kill this turn's polling:
              // keep retrying, but stop after a bounded number of failures.
              consecutiveFailures += 1
              if (consecutiveFailures < WAIT_MAX_CONSECUTIVE_FAILURES) timer = setTimeout(check, 600)
            }
          }
          timer = setTimeout(check, 350)
          return () => {
            controller.abort()
            clearTimeout(timer)
          }
        }, [sessionId, turn])
        if (visible?.sessionId !== sessionId || visible?.turn !== turn) return null
        const waitLabel = t('wait.label')
        return h('span', {
          role: 'status', title: waitLabel, className: 'slim-wait-bar',
        },
        h('style', null, WAIT_STYLES),
        h('span', { className: 'slim-wait-spinner', 'aria-hidden': 'true' }),
        h('span', { className: 'slim-wait-text' }, waitLabel))
      }

      function FailureNotice({ sessionId, useSession, useProjection }) {
        const running = useSession(session => session.running)
        const runningRef = React.useRef(false)
        runningRef.current = running
        const preset = useProjection('agentPreset')
        const isSlim = !preset || isSlimPreset(preset)
        const [noticeState, setNoticeState] = React.useState({ sessionId: null, notice: null })
        const dismissedRef = React.useRef({ sessionId: null, ids: new Set() })
        if (dismissedRef.current.sessionId !== sessionId) {
          dismissedRef.current = { sessionId, ids: sessionId ? readDismissedLocal(sessionId) : new Set() }
        }

        React.useEffect(() => {
          setNoticeState({ sessionId, notice: null })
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
                setNoticeState({ sessionId, notice: null })
              } else {
                setNoticeState({ sessionId, notice: next })
              }
            } catch {
              // Ignore transient polling errors.
            } finally {
              if (!stopped) timer = setTimeout(poll, runningRef.current ? 2000 : 4000)
            }
          }
          void poll()
          return () => {
            stopped = true
            if (timer) clearTimeout(timer)
            controller.abort()
          }
        }, [sessionId, isSlim])

        const notice = noticeState.sessionId === sessionId ? noticeState.notice : null
        if (!notice || !isSlim) return null

        function dismiss() {
          const id = notice.id
          dismissedRef.current.ids.add(id)
          writeDismissedLocal(sessionId, dismissedRef.current.ids)
          setNoticeState({ sessionId, notice: null })
          void ctx.connection.rpc.call('/dsh-slim', 'dismissCompressionNotice', { sessionId, id }).catch(() => {})
        }

        const reason = notice.errorCode === 'CONTEXT_WINDOW_EXCEEDED' ? t('notice.contextLimit')
          : notice.errorCode === 'MAX_TOKENS' ? t('notice.outputLimit')
            : notice.errorMessage || notice.errorCode
        const ranged = Number.isInteger(notice.startTurn) && Number.isInteger(notice.endTurn) && notice.startTurn !== notice.endTurn
        const paused = notice.paused === true || notice.exhausted === true
        const textKey = paused
          ? (ranged
            ? (notice.coveredThroughTurn ? 'notice.autoPausedWithMemoryRange' : 'notice.autoPausedEmptyRange')
            : (notice.coveredThroughTurn ? 'notice.autoPausedWithMemory' : 'notice.autoPausedEmpty'))
          : (ranged
            ? (notice.coveredThroughTurn ? 'notice.autoFailedWithMemoryRange' : 'notice.autoFailedEmptyRange')
            : (notice.coveredThroughTurn ? 'notice.autoFailedWithMemory' : 'notice.autoFailedEmpty'))
        const text = t(textKey, ranged
          ? { start: notice.startTurn, end: notice.endTurn, reason, covered: notice.coveredThroughTurn }
          : { turn: notice.turn, reason, covered: notice.coveredThroughTurn })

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

      const recordVersion = row => (row.historyDigest ? row.historyDigest + ':' + row.revision : row.revision) + ':' + recordKind(row) + (row.recordId ? ':' + row.recordId : '')

      function CompressionView({ sessionId, useSession, useProjection, t }) {
        const preset = useProjection('agentPreset')
        const nonSlim = typeof preset === 'string' && preset.length > 0 && !isSlimPreset(preset)
        const running = useSession(snapshot => snapshot.running)
        const runningRef = React.useRef(false)
        runningRef.current = running
        const lifecycleRef = React.useRef(null)
        const [state, setState] = React.useState({
          sessionId: null, loading: true, error: null, overview: null, current: null, compaction: null, compactions: [], records: [],
        })
        const [expanded, setExpanded] = React.useState(() => new Set())
        const [summaries, setSummaries] = React.useState({})
        const [visibleCount, setVisibleCount] = React.useState(PAGE_SIZE)
        const [now, setNow] = React.useState(Date.now())
        const [activeTab, setActiveTab] = React.useState('overview')
        const [contextFilter, setContextFilter] = React.useState('modified')
        const [contextToggled, setContextToggled] = React.useState(() => new Set())
        const [contextReloadTick, setContextReloadTick] = React.useState(0)
        const [contextState, setContextState] = React.useState({
          sessionId: null, loading: false, error: null, data: null,
        })

        React.useEffect(() => {
          setState({ sessionId, loading: true, error: null, overview: null, current: null, compaction: null, compactions: [], records: [] })
          setExpanded(new Set())
          setSummaries({})
          setVisibleCount(PAGE_SIZE)
          setNow(Date.now())
          setActiveTab('overview')
          setContextFilter('modified')
          setContextToggled(new Set())
          setContextReloadTick(0)
          setContextState({ sessionId: null, loading: false, error: null, data: null })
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
              if ((lastHistory !== -1 && historyChanged) || (lastCurrent !== -1 && memoryChanged)) {
                setState(previous => previous.sessionId !== sessionId ? previous : {
                  ...previous, ...(historyChanged ? { records: [] } : {}),
                  ...(memoryChanged ? { current: null, compaction: null, compactions: [] } : {}),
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
              let compactions
              let nextCurrent = lastCurrent
              if (memoryChanged) {
                const currentResult = await call('compressionCurrent', { sessionId })
                if (stopped) return
                if (!currentResult?.ok) throw new Error(currentResult?.error?.message || t('error.unknown'))
                current = currentResult.value.memory ?? null
                compaction = currentResult.value.compaction ?? null
                compactions = Array.isArray(currentResult.value.compactions) ? currentResult.value.compactions : []
                nextCurrent = currentResult.value.revision
              }
              if (stopped) return
              setState(previous => {
                if (previous.sessionId !== sessionId) return previous
                const next = { ...previous, loading: false, error: null, overview }
                if (records !== undefined) next.records = records
                if (current !== undefined) next.current = current
                if (compaction !== undefined) next.compaction = compaction
                if (compactions !== undefined) next.compactions = compactions
                return next
              })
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
        const compactions = ready
          ? (state.compactions && state.compactions.length > 0
            ? state.compactions
            : compaction ? [{
                id: 'legacy:' + (compaction.coversThroughSeq ?? 0),
                startTurn: 1,
                endTurn: compaction.coversThroughTurn ?? 1,
                mode: 'full',
                generation: 1,
                summary: compaction.summary,
                updatedAt: compaction.updatedAt,
                chars: compaction.chars,
                generator: compaction.generator,
              }] : [])
          : []
        const overview = ready ? state.overview : null
        const overviewKey = overview
          ? String(overview.revision) + '|' + String(overview.currentRevision) + '|' + String(overview.live)
          : ''
        const hasActive = records.some(record => ACTIVE_STATUSES.has(record.status))

        React.useEffect(() => {
          if (nonSlim || !ready || activeTab !== 'context') return undefined
          const controller = new AbortController()
          let cancelled = false
          setContextState(previous => previous.sessionId === sessionId
            ? { ...previous, loading: true, error: null }
            : { sessionId, loading: true, error: null, data: null })

          async function loadContext() {
            try {
              const result = await ctx.connection.rpc.call('/dsh-slim', 'compressionContext', { sessionId }, controller.signal)
              if (cancelled || controller.signal.aborted) return
              if (!result?.ok) throw new Error(result?.error?.message || t('context.error'))
              setContextState({ sessionId, loading: false, error: null, data: result.value })
            } catch (error) {
              if (cancelled || controller.signal.aborted) return
              setContextState(previous => ({
                sessionId,
                loading: false,
                error: errorText(error),
                data: previous.sessionId === sessionId ? previous.data : null,
              }))
            }
          }

          void loadContext()
          return () => {
            cancelled = true
            controller.abort()
          }
        }, [sessionId, nonSlim, ready, activeTab, overviewKey, contextReloadTick])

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
              ? { sessionId, seq: record.seq, kind: 'active', ...(record.recordId ? { recordId: record.recordId } : {}) }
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

        function hasTurnRange(record) {
          return Number.isInteger(record.startTurn) && Number.isInteger(record.endTurn) && record.startTurn !== record.endTurn
        }

        function recordTitle(record) {
          if (hasTurnRange(record)) {
            return t('record.range', { start: record.startTurn, end: record.endTurn })
          }
          return t('record.turn', { turn: record.turn })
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
              h(Detail, { label: t(record.totalInputChars != null ? 'record.totalInputLabel' : 'record.inputLabel'), value: recordTotalInput(record) == null ? '—' : formatNumber(recordTotalInput(record)) }),
              h(Detail, { label: t(record.totalOutputChars != null ? 'record.totalOutputLabel' : 'record.outputLabel'), value: recordTotalOutput(record) == null ? '—' : formatNumber(recordTotalOutput(record)) }),
              record.inputTokens != null ? h(Detail, { label: t('record.inputTokensLabel'), value: formatNumber(record.inputTokens) }) : null,
              record.outputTokens != null ? h(Detail, { label: t('record.outputTokensLabel'), value: formatNumber(record.outputTokens) }) : null,
              record.cacheReadTokens != null ? h(Detail, { label: t('record.cacheReadTokensLabel'), value: formatNumber(record.cacheReadTokens) }) : null,
              record.cacheWriteTokens != null ? h(Detail, { label: t('record.cacheWriteTokensLabel'), value: formatNumber(record.cacheWriteTokens) }) : null,
              record.generator?.provider && record.generator?.model
                ? h(Detail, { label: t('record.generatorLabel'), value: `${record.generator.provider} / ${record.generator.model}` })
                : null,
              record.reasoningEffort ? h(Detail, { label: t('record.reasoningEffortLabel'), value: record.reasoningEffort }) : null,
              record.status === 'success' && record.summarySaved === false
                ? h(Detail, { label: t('record.summaryLabel'), value: t('record.summarySaveFailed') })
                : null,
              h(Detail, { label: t('record.updatedLabel'), value: formatDateTime(record.updatedAt) }),
              h(Detail, { label: t('record.finishedLabel'), value: formatDateTime(record.finishedAt) }),
            ),
            record.errorMessage ? h('div', null,
              h('div', { className: 'slim-cv-detail-label' }, t(recovered ? 'record.lastErrorLabel' : 'record.errorLabel')),
              h('div', { className: recovered ? 'slim-cv-detail-value' : 'slim-cv-error' }, record.errorMessage),
            ) : null,
            h('div', null,
              h('div', { className: 'slim-cv-memory-head' },
                h('h3', { className: 'slim-cv-memory-title' }, isActive
                  ? t('record.activeSummaryTitle')
                  : hasTurnRange(record)
                    ? t('record.memoryRangeTitle', { start: record.startTurn, end: record.endTurn })
                    : t('record.memoryTitle', { turn: record.turn })),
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
          const bodyId = 'slim-cv-record-' + key.replace(/[^a-zA-Z0-9_-]/g, '-')
          const ranged = hasTurnRange(record)
          const expandKey = isActive
            ? (ranged ? 'record.activeToggleExpandRange' : 'record.activeToggleExpand')
            : (ranged ? 'record.toggleExpandRange' : 'record.toggleExpand')
          const collapseKey = isActive
            ? (ranged ? 'record.activeToggleCollapseRange' : 'record.activeToggleCollapse')
            : (ranged ? 'record.toggleCollapseRange' : 'record.toggleCollapse')
          const ariaValues = ranged
            ? { start: record.startTurn, end: record.endTurn }
            : { turn: record.turn }
          return h('div', { className: 'slim-cv-card slim-cv-record', key },
            h('button', {
              type: 'button', className: 'slim-cv-record-head', 'aria-expanded': open,
              'aria-controls': bodyId,
              'aria-label': open ? t(collapseKey, ariaValues) : t(expandKey, ariaValues),
              onClick: () => toggle(record),
            },
            h('span', { className: 'slim-cv-record-main' },
              h('span', { className: 'slim-cv-record-top' },
                h('span', { className: 'slim-cv-turn' }, recordTitle(record)),
                h(KindBadge, { kind, t }),
                isActive && record.status === 'success' && typeof record.isCurrentActive === 'boolean'
                  ? h('span', { className: 'slim-cv-kind', 'data-state': record.isCurrentActive ? 'current' : 'historical' },
                      t(record.isCurrentActive ? 'kind.currentActive' : 'kind.historicalActive'))
                  : null,
                isActive && record.generation > 1
                  ? h('span', { className: 'slim-cv-kind' }, t('compaction.generation', { gen: record.generation }))
                  : null,
                record.status === 'success' && record.summarySaved === false
                  ? h('span', { className: 'slim-cv-kind' }, t('record.summarySaveFailed'))
                  : null,
                h(StatusPill, { status: record.status, t }),
              ),
              h('span', { className: 'slim-cv-metrics' },
                h(Metric, { label: t('metric.duration'), value: duration }),
                h(Metric, { label: t('metric.input'), value: recordTotalInput(record) == null ? '—' : formatNumber(recordTotalInput(record)) }),
                h(Metric, { label: t('metric.output'), value: recordTotalOutput(record) == null ? '—' : formatNumber(recordTotalOutput(record)) }),
                h(Metric, { label: t('metric.retries'), value: formatNumber(retries) }),
              ),
              showInlineError ? h('span', { className: 'slim-cv-error-inline', title: record.errorMessage }, t('record.lastFailure', { message: record.errorMessage })) : null,
            ),
            h(Chevron)),
            open ? h('div', { id: bodyId }, renderRecordBody(record)) : null,
          )
        }

        function contextItemKey(item, idx) {
          if (item.kind === 'active-compaction') return 'ctx:active:' + (item.segmentId ?? item.endSeq ?? idx)
          if (item.kind === 'auto-memory') return 'ctx:memory:' + (item.coversThroughSeq ?? idx)
          if (item.kind === 'slim-round') return 'ctx:slim:' + (item.endSeq ?? idx)
          if (item.kind === 'archive-notice') return 'ctx:archive:' + (item.endSeq ?? idx)
          return 'ctx:deferred:' + (item.endSeq ?? idx)
        }

        function contextTurnLabel(startTurn, endTurn) {
          if (Number.isInteger(startTurn) && Number.isInteger(endTurn) && startTurn !== endTurn) {
            return t('record.range', { start: startTurn, end: endTurn })
          }
          return t('record.turn', { turn: endTurn ?? startTurn ?? '—' })
        }

        function firstPreviewLine(text, maxChars = 110) {
          const line = String(text ?? '').split(/\r?\n/).find(part => part.trim().length > 0) ?? ''
          const compact = line.trim()
          return compact.length > maxChars ? compact.slice(0, maxChars - 1) + '…' : compact
        }

        function toggleContextItem(key) {
          setContextToggled(previous => {
            const next = new Set(previous)
            if (next.has(key)) next.delete(key)
            else next.add(key)
            return next
          })
        }

        function renderContextItem(item, key, bodyId) {
          if (item.kind === 'deferred-round') {
            const title = t('record.turn', { turn: item.turn })
            const reasonText = item.reason === 'pending-abnormal' ? t('context.reason.pending') : t('context.reason.delay')
            return h('div', { key, className: 'slim-cv-card slim-ctx-card', 'data-kind': 'deferred-round' },
              h('div', { className: 'slim-ctx-card-head' },
                h('div', { className: 'slim-ctx-card-main' },
                  h('div', { className: 'slim-ctx-card-top' },
                    h('span', { className: 'slim-ctx-card-title' }, title),
                    h('span', { className: 'slim-ctx-badge', 'data-kind': 'deferred-round' }, t('context.badge.deferred')),
                    h('span', { className: 'slim-ctx-badge', 'data-tone': item.reason === 'pending-abnormal' ? 'warn' : 'neutral' }, reasonText),
                  ),
                  item.preview ? h('p', { className: 'slim-ctx-card-preview' }, item.preview) : null,
                  h('div', { className: 'slim-cv-meta' },
                    h('span', { className: 'slim-cv-meta-item' }, t('context.meta.messages', { count: formatNumber(item.messageCount) })),
                    h('span', { className: 'slim-cv-meta-item' }, t('context.meta.tools', { count: formatNumber(item.toolCallCount) })),
                    h('span', { className: 'slim-cv-meta-item' }, t('context.meta.chars', { count: formatNumber(item.totalChars) })),
                    h('span', { className: 'slim-cv-meta-item' }, t('context.meta.tokens', { count: formatNumber(item.estimatedTokens) })),
                  ),
                  h('div', { className: 'slim-cv-notice' }, t('context.deferredNote')),
                ),
              ),
            )
          }

          const defaultOpen = item.kind === 'active-compaction' || item.kind === 'auto-memory'
          const open = defaultOpen ? !contextToggled.has(key) : contextToggled.has(key)
          let badgeText = t('context.badge.slim')
          let title = ''
          let extraBadges = []
          let metaItems = []
          let previewText = ''

          if (item.kind === 'active-compaction') {
            badgeText = t('context.badge.active')
            title = contextTurnLabel(item.startTurn, item.endTurn)
            extraBadges.push(h('span', { key: 'mode', className: 'slim-cv-kind', 'data-kind': 'active' },
              t(item.mode === 'full' ? 'compaction.modeFull' : 'compaction.modePartial')))
            if (item.generation > 1) {
              extraBadges.push(h('span', { key: 'gen', className: 'slim-cv-kind' }, t('compaction.generation', { gen: item.generation })))
            }
            previewText = firstPreviewLine(item.text)
          } else if (item.kind === 'auto-memory') {
            badgeText = t('context.badge.memory')
            title = t('context.memoryTitle', { turn: item.coversThroughTurn ?? '—' })
            previewText = firstPreviewLine(item.text)
          } else if (item.kind === 'archive-notice') {
            badgeText = t('context.badge.archive')
            const range = item.startTurn === item.endTurn ? String(item.startTurn) : item.startTurn + '–' + item.endTurn
            title = t('context.archiveTitle', { range })
            metaItems.push(h('span', { key: 'rounds', className: 'slim-cv-meta-item' }, t('context.meta.rounds', { count: formatNumber(item.roundCount) })))
            previewText = firstPreviewLine(item.text)
          } else {
            badgeText = t('context.badge.slim')
            title = t('record.turn', { turn: item.turn })
            if (item.incomplete) {
              extraBadges.push(h('span', { key: 'inc', className: 'slim-ctx-badge', 'data-tone': 'warn' }, t('context.incomplete')))
            }
            metaItems.push(h('span', { key: 'tools', className: 'slim-cv-meta-item' }, t('context.meta.tools', { count: formatNumber(item.toolCallCount) })))
            previewText = item.preview || firstPreviewLine(item.text)
          }

          metaItems.push(
            h('span', { key: 'chars', className: 'slim-cv-meta-item' }, t('context.meta.chars', { count: formatNumber(item.chars) })),
            h('span', { key: 'tokens', className: 'slim-cv-meta-item' }, t('context.meta.tokens', { count: formatNumber(item.estimatedTokens) })),
          )

          return h('div', { key, className: 'slim-cv-card slim-ctx-card', 'data-kind': item.kind },
            h('button', {
              type: 'button',
              className: 'slim-ctx-card-head',
              'aria-expanded': open,
              'aria-controls': bodyId,
              'aria-label': open ? t('context.collapseAria', { title }) : t('context.expandAria', { title }),
              onClick: () => toggleContextItem(key),
            },
            h('span', { className: 'slim-ctx-card-main' },
              h('span', { className: 'slim-ctx-card-top' },
                h('span', { className: 'slim-ctx-card-title' }, title),
                h('span', { className: 'slim-ctx-badge', 'data-kind': item.kind }, badgeText),
                ...extraBadges,
              ),
              !open && previewText ? h('span', { className: 'slim-ctx-card-preview' }, previewText) : null,
              h('span', { className: 'slim-cv-meta' }, ...metaItems),
            ),
            h(Chevron)),
            open ? h('div', { id: bodyId, className: 'slim-ctx-card-body' },
              h('div', { className: 'slim-cv-memory-head' },
                h('span', { className: 'slim-cv-memory-title' }, t('context.exactSentLabel')),
                h(CopyButton, { text: item.text, t }),
              ),
              h('div', { className: 'slim-cv-memory-box' },
                h('div', { className: 'slim-cv-memory-text' }, item.text),
              ),
            ) : null,
          )
        }

        function renderContextTab() {
          const ctxReady = contextState.sessionId === sessionId
          const data = ctxReady ? contextState.data : null
          const ctxLoading = !ctxReady || contextState.loading
          const ctxError = ctxReady ? contextState.error : null

          if (ctxLoading && !data) {
            return h(LoadingLine, { label: t('context.loading') })
          }
          if (ctxError && !data) {
            return h('div', null,
              h('div', { className: 'slim-ctx-toolbar' },
                h('span', null),
                h('button', {
                  type: 'button',
                  className: 'slim-cv-button',
                  'aria-label': t('context.refreshAria'),
                  onClick: () => setContextReloadTick(tick => tick + 1),
                }, t('context.refresh')),
              ),
              h('div', { className: 'slim-cv-error', role: 'alert' }, ctxError),
            )
          }
          if (!data) {
            return h(EmptyState, { title: t('context.emptyTitle'), body: t('context.emptyBody') })
          }
          if (data.live === false) {
            return h('div', null,
              h('div', { className: 'slim-ctx-toolbar' },
                h('span', { className: 'slim-cv-kind' }, t('live.saved')),
                h('button', {
                  type: 'button',
                  className: 'slim-cv-button',
                  'aria-label': t('context.refreshAria'),
                  onClick: () => setContextReloadTick(tick => tick + 1),
                }, t('context.refresh')),
              ),
              h(EmptyState, { title: t('context.coldTitle'), body: t('context.coldBody') }),
              (data.counts?.activeCompaction > 0 || data.counts?.autoMemory > 0)
                ? h('p', { className: 'slim-cv-notice', style: { marginTop: 12 } },
                    t('context.coldSaved', {
                      compactions: formatNumber(data.counts?.activeCompaction ?? 0),
                      memories: formatNumber(data.counts?.autoMemory ?? 0),
                      chars: formatNumber(data.totals?.modifiedChars ?? 0),
                      tokens: formatNumber(data.totals?.modifiedEstimatedTokens ?? 0),
                    }))
                : null,
            )
          }

          const allItems = Array.isArray(data.items) ? data.items : []
          const baseKeyCounts = new Map()
          const usedKeys = new Set()
          const usedBodyIds = new Set()
          const keyedAllItems = allItems.map((item, idx) => {
            const baseKey = contextItemKey(item, idx)
            let key = baseKey
            if (usedKeys.has(key)) {
              let count = (baseKeyCounts.get(baseKey) ?? 0) + 1
              while (usedKeys.has(baseKey + '#' + count)) count += 1
              baseKeyCounts.set(baseKey, count)
              key = baseKey + '#' + count
            }
            usedKeys.add(key)
            const baseBodyId = 'slim-ctx-body-' + key.replace(/[^a-zA-Z0-9_-]/g, '-')
            let bodyId = baseBodyId
            let suffix = 1
            while (usedBodyIds.has(bodyId)) {
              bodyId = baseBodyId + '-' + (suffix++)
            }
            usedBodyIds.add(bodyId)
            return { item, key, bodyId }
          })
          const filteredItems = contextFilter === 'all'
            ? keyedAllItems
            : keyedAllItems.filter(entry => entry.item.kind !== 'deferred-round')
          const counts = data.counts ?? {}
          const header = data.header ?? {}
          const totals = data.totals ?? {}
          const retained = data.retained ?? {}
          const retainedCount = retained.count ?? 0
          const retainedChars = totals.retainedChars ?? retained.chars ?? 0
          const retainedTokens = totals.retainedEstimatedTokens ?? retained.estimatedTokens ?? 0

          return h('div', null,
            ctxError ? h('div', { className: 'slim-cv-error', role: 'status', style: { marginBottom: 10 } }, ctxError) : null,
            h('div', { className: 'slim-ctx-summary' },
              h('div', { className: 'slim-ctx-summary-row' },
                data.presetLabel ? h('span', { className: 'slim-cv-kind', 'data-kind': 'active' }, data.presetLabel) : null,
                h('span', { className: 'slim-cv-meta-item' }, t('context.delay', { count: data.compressionDelayTurns ?? 0 })),
                h('span', { className: 'slim-cv-meta-item slim-ctx-summary-strong' },
                  t('context.modifiedTotals', {
                    chars: formatNumber(totals.modifiedChars ?? 0),
                    tokens: formatNumber(totals.modifiedEstimatedTokens ?? 0),
                  })),
                h('span', { className: 'slim-cv-meta-item' },
                  t('context.historyTotals', {
                    chars: formatNumber(totals.historyChars ?? 0),
                    tokens: formatNumber(totals.historyEstimatedTokens ?? 0),
                  })),
              ),
              h('div', { className: 'slim-ctx-summary-row' },
                h('span', { className: 'slim-cv-meta-item' }, t('context.count.active', { count: formatNumber(counts.activeCompaction ?? 0) })),
                h('span', { className: 'slim-cv-meta-item' }, t('context.count.memory', { count: formatNumber(counts.autoMemory ?? 0) })),
                h('span', { className: 'slim-cv-meta-item' }, t('context.count.slim', { count: formatNumber(counts.slimRound ?? 0) })),
                h('span', { className: 'slim-cv-meta-item' }, t('context.count.archive', { count: formatNumber(counts.archiveNotice ?? 0) })),
                h('span', { className: 'slim-cv-meta-item' }, t('context.count.deferred', { count: formatNumber(counts.deferredRound ?? 0) })),
              ),
              h('div', { className: 'slim-ctx-summary-row' },
                h('span', { className: 'slim-cv-meta-item' },
                  t('context.headerSummary', {
                    rules: formatNumber(header.rulesCount ?? 0),
                    catalogs: formatNumber(header.catalogsCount ?? 0),
                    runtime: formatNumber(header.runtimeCount ?? 0),
                    chars: formatNumber(header.totalChars ?? 0),
                  })),
              ),
              (retainedCount > 0 || retainedChars > 0 || retainedTokens > 0)
                ? h('div', { className: 'slim-ctx-summary-row' },
                    h('span', { className: 'slim-cv-meta-item' },
                      t('context.retainedTotals', {
                        count: formatNumber(retainedCount),
                        chars: formatNumber(retainedChars),
                        tokens: formatNumber(retainedTokens),
                      })),
                  )
                : null,
            ),
            h('div', { className: 'slim-ctx-toolbar' },
              h('div', { className: 'slim-ctx-filter', role: 'group' },
                h('button', {
                  type: 'button',
                  className: 'slim-ctx-filter-btn',
                  'aria-pressed': contextFilter === 'modified',
                  onClick: () => setContextFilter('modified'),
                }, t('context.filterModified')),
                h('button', {
                  type: 'button',
                  className: 'slim-ctx-filter-btn',
                  'aria-pressed': contextFilter === 'all',
                  onClick: () => setContextFilter('all'),
                }, t('context.filterAll')),
              ),
              h('button', {
                type: 'button',
                className: 'slim-cv-button',
                'aria-label': t('context.refreshAria'),
                onClick: () => setContextReloadTick(tick => tick + 1),
              }, t('context.refresh')),
            ),
            allItems.length === 0
              ? h(EmptyState, { title: t('context.emptyTitle'), body: t('context.emptyBody') })
              : filteredItems.length === 0
                ? h(EmptyState, { title: t('context.emptyFilteredTitle'), body: t('context.emptyFilteredBody') })
                : h('div', { className: 'slim-ctx-list' }, filteredItems.map(entry => renderContextItem(entry.item, entry.key, entry.bodyId))),
          )
        }

        const visibleRecords = records.slice(0, visibleCount)
        const remaining = Math.max(0, records.length - visibleCount)
        const fullCompaction = compactions.find(seg => seg.mode === 'full') ?? compaction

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
                h('div', { className: 'slim-cv-tabs', role: 'tablist' },
                  h('button', {
                    type: 'button',
                    role: 'tab',
                    className: 'slim-cv-tab',
                    'aria-selected': activeTab === 'overview',
                    onClick: () => setActiveTab('overview'),
                  }, t('tab.overview')),
                  h('button', {
                    type: 'button',
                    role: 'tab',
                    className: 'slim-cv-tab',
                    'aria-selected': activeTab === 'context',
                    onClick: () => setActiveTab('context'),
                  }, t('tab.context')),
                ),
                activeTab === 'context'
                  ? renderContextTab()
                  : h(React.Fragment, null,
                h('section', { className: 'slim-cv-section', 'aria-labelledby': 'slim-cv-compaction-title' },
                  h('div', { className: 'slim-cv-section-head' },
                    h('h2', { className: 'slim-cv-section-title', id: 'slim-cv-compaction-title' }, t('compaction.title')),
                    compactions.length === 1 ? h(CopyButton, { text: compactions[0].summary, t }) : null,
                  ),
                  compactions.length > 0
                    ? h('div', { className: 'slim-cv-segment-list' },
                        compactions.map(seg => {
                          const rangeTitle = seg.startTurn === seg.endTurn
                            ? t('record.turn', { turn: seg.startTurn })
                            : t('record.range', { start: seg.startTurn, end: seg.endTurn })
                          return h('div', { key: seg.id, className: 'slim-cv-card slim-cv-current-card' },
                            h('div', { className: 'slim-cv-segment-head' },
                              h('div', { className: 'slim-cv-segment-title-wrap' },
                                h('span', { className: 'slim-cv-segment-range' }, rangeTitle),
                                h('span', { className: 'slim-cv-kind', 'data-kind': 'active' },
                                  t(seg.mode === 'full' ? 'compaction.modeFull' : 'compaction.modePartial')),
                                seg.generation > 1
                                  ? h('span', { className: 'slim-cv-kind' }, t('compaction.generation', { gen: seg.generation }))
                                  : null,
                              ),
                              compactions.length > 1 ? h(CopyButton, { text: seg.summary, t }) : null,
                            ),
                            h('div', { className: 'slim-cv-meta' },
                              h('span', { className: 'slim-cv-meta-item' }, t('current.updated', { time: formatDateTime(seg.updatedAt) })),
                              h('span', { className: 'slim-cv-meta-item' }, t('current.chars', { count: formatNumber(seg.chars) })),
                            ),
                            h('div', { className: 'slim-cv-memory-box' },
                              h('div', { className: 'slim-cv-memory-text' }, seg.summary),
                            ),
                          )
                        }),
                      )
                    : ready && state.loading
                      ? h(LoadingLine, { label: t('records.loading') })
                      : ready && state.error && !overview
                        ? h('div', { className: 'slim-cv-error', role: 'status' }, t('records.error'))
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
                          h('span', { className: 'slim-cv-meta-item' },
                            t('current.covers', { turn: current.coversThroughTurn ?? '—' })),
                          Number.isInteger(current.startTurn) && Number.isInteger(current.endTurn) && current.startTurn !== current.endTurn
                            ? h('span', { className: 'slim-cv-meta-item' },
                                t('current.mergedRange', { start: current.startTurn, end: current.endTurn }))
                            : null,
                          h('span', { className: 'slim-cv-meta-item' }, t('current.updated', { time: formatDateTime(current.updatedAt) })),
                          h('span', { className: 'slim-cv-meta-item' }, t('current.chars', { count: formatNumber(current.chars) })),
                        ),
                        h('div', { className: 'slim-cv-memory-box' },
                          h('div', { className: 'slim-cv-memory-text' }, current.summary),
                        ),
                      )
                    : ready && state.loading
                      ? h(LoadingLine, { label: t('records.loading') })
                      : ready && state.error && !overview
                        ? h('div', { className: 'slim-cv-error', role: 'status' }, t('records.error'))
                        : fullCompaction
                          ? h(EmptyState, {
                              title: t('current.emptyAfterCompactionTitle'),
                              body: t('current.emptyAfterCompactionBody', { turn: fullCompaction.endTurn ?? fullCompaction.coversThroughTurn ?? '—' }),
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
                    : state.error && !overview
                      ? null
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
          ),
        )
      }

      ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
        name: 'conversation.input.overlay', id: 'slim-compact-dialog', order: 20,
      }, CompactDialogOverlay))

      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock', id: 'slim-wait', order: -10,
      }, WaitNotice))

      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock', id: 'slim-failure-notice', order: -9,
      }, FailureNotice))

      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock', id: 'slim-compact-dock', order: -8,
      }, CompactDockIndicator))

      // Same dock cell as the native usage pill (id 'usage', order 1); the
      // lower priority shadows the native entry.
      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock', id: 'usage', order: 1, priority: -1,
      }, SlimUsagePill))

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

      const FALLBACK_PRESETS = [
        { id: 'slim', isDefault: false },
        { id: 'slim-standard', isDefault: false },
      ]
      const BUILTIN_PRESET_META = {
        standard: { labelKey: 'settings.presetBuiltinStandardLabel', descKey: 'settings.presetBuiltinStandardDesc' },
        chat: { labelKey: 'settings.presetBuiltinChatLabel', descKey: 'settings.presetBuiltinChatDesc' },
        ptc: { labelKey: 'settings.presetBuiltinPtcLabel', descKey: 'settings.presetBuiltinPtcDesc' },
        minimal: { labelKey: 'settings.presetBuiltinMinimalLabel', descKey: 'settings.presetBuiltinMinimalDesc' },
        cordis: { labelKey: 'settings.presetBuiltinCordisLabel', descKey: 'settings.presetBuiltinCordisDesc' },
      }

      const COMPRESSION_REASONING_EFFORT_OPTIONS = [
        { value: 'default', labelKey: 'settings.reasoningDefault' },
        { value: 'follow', labelKey: 'settings.reasoningFollow' },
        { value: 'off', labelKey: 'settings.reasoningOff' },
        { value: 'minimal', labelKey: 'settings.reasoningMinimal' },
        { value: 'low', labelKey: 'settings.reasoningLow' },
        { value: 'medium', labelKey: 'settings.reasoningMedium' },
        { value: 'high', labelKey: 'settings.reasoningHigh' },
        { value: 'xhigh', labelKey: 'settings.reasoningXhigh' },
        { value: 'max', labelKey: 'settings.reasoningMax' },
      ]
      const VALID_COMPRESSION_REASONING_EFFORTS = new Set(COMPRESSION_REASONING_EFFORT_OPTIONS.map(item => item.value))
      const MAX_COMPRESSION_DELAY_TURNS = 100

      function normalizeClientSettings(raw) {
        const value = raw && typeof raw === 'object' ? raw : {}
        const legacyPtc = value.enableSlimPtc !== false
        const legacyStandard = value.enableSlimStandard !== false
        const hiddenPresetIds = []
        if (Array.isArray(value.hiddenPresetIds)) {
          const seen = new Set()
          for (const item of value.hiddenPresetIds) {
            if (typeof item !== 'string') continue
            const trimmed = item.trim()
            if (!trimmed || seen.has(trimmed)) continue
            seen.add(trimmed)
            hiddenPresetIds.push(trimmed)
          }
        } else {
          if (!legacyPtc) hiddenPresetIds.push('slim')
          if (!legacyStandard) hiddenPresetIds.push('slim-standard')
        }
        const hidden = new Set(hiddenPresetIds)
        return {
          enableSlimPtc: !hidden.has('slim'),
          enableSlimStandard: !hidden.has('slim-standard'),
          hiddenPresetIds,
          compressionDelayTurns: Number.isSafeInteger(value.compressionDelayTurns)
            && value.compressionDelayTurns >= 0
            && value.compressionDelayTurns <= MAX_COMPRESSION_DELAY_TURNS
            ? value.compressionDelayTurns
            : 0,
          compressionMode: value.compressionMode === 'text' ? 'text' : 'tools',
          compressionProvider: (() => {
            const provider = typeof value.compressionProvider === 'string' ? value.compressionProvider.trim() : ''
            const model = typeof value.compressionModel === 'string' ? value.compressionModel.trim() : ''
            return provider && model ? provider : ''
          })(),
          compressionModel: (() => {
            const provider = typeof value.compressionProvider === 'string' ? value.compressionProvider.trim() : ''
            const model = typeof value.compressionModel === 'string' ? value.compressionModel.trim() : ''
            return provider && model ? model : ''
          })(),
          compressionReasoningEffort: VALID_COMPRESSION_REASONING_EFFORTS.has(value.compressionReasoningEffort)
            ? value.compressionReasoningEffort
            : 'default',
          useGitBashInFullAccess: value.useGitBashInFullAccess === true,
          includeCompactionInUsage: value.includeCompactionInUsage !== false,
          // Server-reported static-config fallback (present only on
          // getSettings responses; absent on optimistic local patches,
          // where updateSettings responses refresh it).
          staticCompressionRoute: (() => {
            const route = value.staticCompressionRoute
            if (!route || typeof route !== 'object') return null
            const provider = typeof route.provider === 'string' ? route.provider.trim() : ''
            const model = typeof route.model === 'string' ? route.model.trim() : ''
            return provider && model ? { provider, model } : null
          })(),
          hasStaticCompressionRoute: value.hasStaticCompressionRoute === true,
        }
      }

      function normalizePresetList(result) {
        const rows = result?.ok && Array.isArray(result.value?.presets) ? result.value.presets : null
        if (!rows || rows.length === 0) return FALLBACK_PRESETS
        const seen = new Set()
        const out = []
        for (const item of rows) {
          if (!item || typeof item.id !== 'string') continue
          const id = item.id.trim()
          if (!id || seen.has(id)) continue
          seen.add(id)
          out.push({
            id,
            name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : undefined,
            description: typeof item.description === 'string' && item.description.trim() ? item.description.trim() : undefined,
            order: typeof item.order === 'number' && Number.isFinite(item.order) ? item.order : undefined,
            isDefault: item.isDefault === true,
            broken: item.broken !== undefined && item.broken !== null && item.broken !== false && item.broken !== ''
              ? (typeof item.broken === 'string' ? item.broken : String(item.broken))
              : undefined,
          })
        }
        return out.length > 0 ? out : FALLBACK_PRESETS
      }

      function presetDisplay(preset) {
        if (preset.id === 'slim') {
          return { label: t('settings.presetPtcLabel'), description: t('settings.presetPtcDesc') }
        }
        if (preset.id === 'slim-standard') {
          return { label: t('settings.presetStandardLabel'), description: t('settings.presetStandardDesc') }
        }
        const builtin = BUILTIN_PRESET_META[preset.id]
        if (builtin) {
          return { label: t(builtin.labelKey), description: t(builtin.descKey) }
        }
        return {
          label: preset.name || preset.id,
          description: preset.description || '',
        }
      }

      function groupPresets(presets) {
        const essence = []
        const builtin = []
        const other = []
        for (const preset of presets) {
          if (preset.id === 'slim' || preset.id === 'slim-standard') essence.push(preset)
          else if (Object.prototype.hasOwnProperty.call(BUILTIN_PRESET_META, preset.id)) builtin.push(preset)
          else other.push(preset)
        }
        const groups = []
        if (essence.length > 0) groups.push({ key: 'essence', title: t('settings.presetGroupEssence'), items: essence })
        if (builtin.length > 0) groups.push({ key: 'builtin', title: t('settings.presetGroupBuiltin'), items: builtin })
        if (other.length > 0) groups.push({ key: 'other', title: t('settings.presetGroupOther'), items: other })
        return groups
      }

      function SlimSettingsSection() {
        const [settings, setSettings] = React.useState({
          enableSlimPtc: true,
          enableSlimStandard: true,
          hiddenPresetIds: [],
          compressionDelayTurns: 0,
          compressionMode: 'tools',
          compressionProvider: '',
          compressionModel: '',
          compressionReasoningEffort: 'default',
          useGitBashInFullAccess: false,
          includeCompactionInUsage: true,
        })
        const [modelGroups, setModelGroups] = React.useState([])
        const [presets, setPresets] = React.useState(FALLBACK_PRESETS)
        const [shellInfo, setShellInfo] = React.useState(null)
        const [shellRefreshing, setShellRefreshing] = React.useState(false)
        const [loading, setLoading] = React.useState(true)
        const [loadFailed, setLoadFailed] = React.useState(false)
        const [reloadNonce, setReloadNonce] = React.useState(0)
        const [savingKey, setSavingKey] = React.useState(null)
        const [error, setError] = React.useState(null)
        const refreshShellOnReloadRef = React.useRef(false)
        const mountedRef = React.useRef(true)

        React.useEffect(() => {
          mountedRef.current = true
          return () => { mountedRef.current = false }
        }, [])

        React.useEffect(() => {
          const controller = new AbortController()
          let active = true
          const refreshShell = refreshShellOnReloadRef.current
          refreshShellOnReloadRef.current = false
          setLoading(true)
          setLoadFailed(false)
          async function load() {
            const settingsPromise = ctx.connection.rpc.call('/dsh-slim', 'getSettings', {}, controller.signal)
            const presetsPromise = Promise.resolve()
              .then(() => ctx.connection.rpc.call('/dsh-slim', 'listPresets', {}, controller.signal))
              .catch(() => null)
            const shellInfoPromise = Promise.resolve()
              .then(() => ctx.connection.rpc.call('/dsh-slim', 'getShellInfo', refreshShell ? { refresh: true } : {}, controller.signal))
              .catch(() => null)
            const modelsPromise = Promise.resolve()
              .then(() => ctx.connection.rpc.call('/dsh-slim', 'listModels', {}, controller.signal))
              .catch(() => null)
            try {
              const [result, presetsResult, shellResult, modelsResult] = await Promise.all([settingsPromise, presetsPromise, shellInfoPromise, modelsPromise])
              if (!active || controller.signal.aborted) return
              setModelGroups(normalizeModelCatalog(modelsResult?.ok ? modelsResult.value : null))
              setPresets(normalizePresetList(presetsResult))
              setShellInfo(shellResult?.ok && shellResult.value && typeof shellResult.value === 'object' ? shellResult.value : null)
              if (result?.ok && result.value) {
                setSettings(normalizeClientSettings(result.value))
                setLoadFailed(false)
                setError(null)
              } else {
                setLoadFailed(true)
                setError(result?.error?.message || t('settings.loadError'))
              }
            } catch {
              if (active && !controller.signal.aborted) {
                setPresets(FALLBACK_PRESETS)
                setLoadFailed(true)
                setError(t('settings.loadError'))
              }
            } finally {
              if (active && !controller.signal.aborted) setLoading(false)
            }
          }
          void load()
          return () => {
            active = false
            controller.abort()
          }
        }, [reloadNonce])

        async function refreshShellInfo() {
          if (loading || shellRefreshing) return
          setShellRefreshing(true)
          try {
            const shellResult = await ctx.connection.rpc.call('/dsh-slim', 'getShellInfo', { refresh: true })
            if (mountedRef.current && shellResult?.ok && shellResult.value && typeof shellResult.value === 'object') {
              setShellInfo(shellResult.value)
            }
          } catch {
            // Keep existing shellInfo snapshot when manual re-detection fails.
          } finally {
            if (mountedRef.current) setShellRefreshing(false)
          }
        }

        const [delayDraft, setDelayDraft] = React.useState(null)
        function commitDelay(step = 0) {
          const raw = (delayDraft ?? String(settings.compressionDelayTurns)).trim()
          const value = Number(raw)
          setDelayDraft(null)
          if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || !Number.isSafeInteger(value + step)
            || value > MAX_COMPRESSION_DELAY_TURNS || value + step < 0 || value + step > MAX_COMPRESSION_DELAY_TURNS) {
            setError(t('settings.delayError'))
            return
          }
          setError(null)
          const next = Math.max(0, value + step)
          if (next !== settings.compressionDelayTurns) return saveSetting('compressionDelayTurns', next)
        }

        async function saveSetting(key, nextValue = !settings[key]) {
          if (loading || loadFailed || savingKey) return
          const previous = settings
          const isPatch = key && typeof key === 'object' && !Array.isArray(key)
          const optimisticPatch = isPatch ? key : { [key]: nextValue }
          setSettings(normalizeClientSettings({ ...previous, ...optimisticPatch }))
          setSavingKey(isPatch ? 'compressionModel' : key)
          setError(null)
          try {
            const result = await ctx.connection.rpc.call('/dsh-slim', 'updateSettings', optimisticPatch)
            if (result?.ok && result.value) {
              setSettings(normalizeClientSettings(result.value))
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

        const hiddenSet = new Set(settings.hiddenPresetIds)
        const visibleCount = presets.filter(preset => !hiddenSet.has(preset.id)).length
        const hiddenDefaultPreset = presets.find(preset => preset.isDefault && hiddenSet.has(preset.id)) || null
        const presetGroups = groupPresets(presets)

        function togglePreset(presetId) {
          if (loading || loadFailed || savingKey) return
          const isVisible = !hiddenSet.has(presetId)
          if (isVisible && visibleCount <= 1) {
            setError(t('settings.presetLastVisibleHint'))
            return
          }
          const nextHidden = settings.hiddenPresetIds.filter(id => id !== presetId)
          if (isVisible) nextHidden.push(presetId)
          return saveSetting('hiddenPresetIds', nextHidden)
        }

        const settingsModelEntry = findCatalogModel(modelGroups, settings.compressionProvider, settings.compressionModel)
        const settingsEffortInfo = clientEffortOptions(settingsModelEntry, settings.compressionReasoningEffort)
        const settingsEffortValue = settingsEffortInfo.disabled
          ? settings.compressionReasoningEffort
          : (settingsEffortInfo.options.some(option => option.value === settings.compressionReasoningEffort)
            ? settings.compressionReasoningEffort
            : adjustClientReasoningEffort(settings.compressionReasoningEffort, settingsModelEntry))
        const busy = loading || loadFailed || savingKey !== null
        return h('div', { className: 'slim-settings' },
          h('style', null, SETTINGS_STYLES),
          h('header', { className: 'slim-settings-header' },
            h('h2', { className: 'slim-settings-title' }, t('settings.title')),
            h('p', { className: 'slim-settings-subtitle' }, t('settings.subtitle')),
          ),
          error ? h('div', { className: 'slim-settings-error', role: 'alert', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' } },
            h('span', null, error),
            loadFailed && !loading
              ? h('button', {
                  type: 'button',
                  className: 'slim-cv-button',
                  onClick: () => {
                    refreshShellOnReloadRef.current = true
                    setReloadNonce(n => n + 1)
                  },
                }, t('settings.retry'))
              : null,
          ) : null,
          h('section', { className: 'slim-settings-group' },
            h('h3', { className: 'slim-settings-group-title' }, t('settings.presetsTitle')),
            hiddenDefaultPreset
              ? h('div', { className: 'slim-settings-warning', role: 'alert' },
                  t('settings.presetHiddenDefaultWarning', { name: presetDisplay(hiddenDefaultPreset).label }),
                )
              : null,
            h('div', { className: 'slim-settings-card' },
              ...presetGroups.flatMap((group, groupIndex) => [
                h('div', {
                  key: `group:${group.key}`,
                  className: groupIndex > 0 ? 'slim-settings-subhead slim-settings-subhead-spaced' : 'slim-settings-subhead',
                }, group.title),
                ...group.items.map(preset => {
                  const display = presetDisplay(preset)
                  const isVisible = !hiddenSet.has(preset.id)
                  const isLastVisible = isVisible && visibleCount <= 1
                  return h('div', { key: `preset:${preset.id}`, className: 'slim-settings-row' },
                    h('div', { className: 'slim-settings-row-text' },
                      h('div', { className: 'slim-settings-row-head' },
                        h('div', { className: 'slim-settings-row-label' }, display.label),
                        preset.isDefault
                          ? h('span', { className: 'slim-settings-badge', 'data-tone': 'default' }, t('settings.presetDefaultBadge'))
                          : null,
                        preset.broken
                          ? h('span', { className: 'slim-settings-badge', 'data-tone': 'broken', title: preset.broken }, t('settings.presetBrokenBadge'))
                          : null,
                      ),
                      display.description
                        ? h('div', { className: 'slim-settings-row-desc' }, display.description)
                        : null,
                      isLastVisible
                        ? h('div', { className: 'slim-settings-row-note' }, t('settings.presetLastVisibleHint'))
                        : null,
                    ),
                    h(ToggleSwitch, {
                      checked: isVisible,
                      disabled: busy || isLastVisible,
                      label: display.label,
                      onToggle: () => togglePreset(preset.id),
                    }),
                  )
                }),
              ]),
            ),
            h('p', { className: 'slim-settings-hint' }, t('settings.presetsHint')),
          ),
          h('section', { className: 'slim-settings-group' },
            h('h3', { className: 'slim-settings-group-title' }, t('settings.compressionTitle')),
            h('div', { className: 'slim-settings-card' },
              h('div', { className: 'slim-settings-row' },
                h('div', { className: 'slim-settings-row-text' },
                  h('div', { className: 'slim-settings-row-head' },
                    h('div', { className: 'slim-settings-row-label' }, t('settings.modeLabel')),
                  ),
                  h('div', { className: 'slim-settings-row-desc' }, t('settings.modeDesc')),
                  h('div', { className: 'slim-settings-row-note' }, t('settings.modeNote')),
                ),
                h('select', {
                  className: 'slim-mode-select',
                  disabled: busy,
                  'aria-label': t('settings.modeLabel'),
                  value: settings.compressionMode,
                  onChange: e => { if (e.target.value !== settings.compressionMode) void saveSetting('compressionMode', e.target.value) },
                },
                  h('option', { value: 'tools' }, t('settings.modeTools')),
                  h('option', { value: 'text' }, t('settings.modeText')),
                ),
              ),
              h('div', { className: 'slim-settings-row' },
                h('div', { className: 'slim-settings-row-text' },
                  h('div', { className: 'slim-settings-row-head' },
                    h('div', { className: 'slim-settings-row-label' }, t('settings.modelLabel')),
                  ),
                  h('div', { className: 'slim-settings-row-desc' }, t('settings.modelDesc')),
                  h('div', { className: 'slim-settings-row-note' }, t('settings.modelNote')),
                  !settings.compressionProvider && !settings.compressionModel
                    && (settings.hasStaticCompressionRoute === true || settings.staticCompressionRoute)
                    ? h('div', { className: 'slim-settings-row-note' },
                        t('settings.staticFallbackNote', {
                          name: settings.staticCompressionRoute
                            ? `${settings.staticCompressionRoute.provider} / ${settings.staticCompressionRoute.model}`
                            : '',
                        }),
                      )
                    : null,
                ),
                renderModelSelect({
                  groups: modelGroups,
                  provider: settings.compressionProvider,
                  model: settings.compressionModel,
                  disabled: busy,
                  label: t('settings.modelLabel'),
                  style: { maxWidth: 'min(340px, 58vw)' },
                  onChange: e => {
                    const { provider, model } = parseModelOptionKey(e.target.value)
                    if (provider === settings.compressionProvider && model === settings.compressionModel) return
                    const entry = findCatalogModel(modelGroups, provider, model)
                    void saveSetting({
                      compressionProvider: provider,
                      compressionModel: model,
                      compressionReasoningEffort: adjustClientReasoningEffort(settings.compressionReasoningEffort, entry),
                    })
                  },
                }),
              ),
              h('div', { className: 'slim-settings-row' },
                h('div', { className: 'slim-settings-row-text' },
                  h('div', { className: 'slim-settings-row-head' },
                    h('div', { className: 'slim-settings-row-label' }, t('settings.reasoningLabel')),
                  ),
                  h('div', { className: 'slim-settings-row-desc' }, t('settings.reasoningDesc')),
                  settingsEffortInfo.disabled && settingsModelEntry
                    ? h('div', { className: 'slim-settings-row-note' }, t('settings.reasoningUnsupported'))
                    : null,
                  h('div', { className: 'slim-settings-row-note' }, t('settings.reasoningNote')),
                ),
                h('select', {
                  className: 'slim-mode-select',
                  disabled: busy || settingsEffortInfo.disabled,
                  'aria-label': t('settings.reasoningLabel'),
                  value: settingsEffortValue,
                  onChange: e => { if (e.target.value !== settings.compressionReasoningEffort) void saveSetting('compressionReasoningEffort', e.target.value) },
                },
                  ...settingsEffortInfo.options.map(option =>
                    h('option', { key: option.value, value: option.value }, t(option.labelKey)),
                  ),
                ),
              ),
              h('div', { className: 'slim-settings-row' },
                h('div', { className: 'slim-settings-row-text' },
                  h('div', { className: 'slim-settings-row-head' },
                    h('div', { className: 'slim-settings-row-label' }, t('settings.delayLabel')),
                  ),
                  h('div', { className: 'slim-settings-row-desc' }, t('settings.delayDesc')),
                  h('div', { className: 'slim-settings-row-note' }, t('settings.delayNote')),
                ),
                h('div', { className: 'slim-delay-input' },
                  h('button', {
                    type: 'button', disabled: busy || (delayDraft === null && !settings.compressionDelayTurns),
                    'aria-label': t('settings.delayMinus'),
                    onMouseDown: e => e.preventDefault(), onClick: () => commitDelay(-1),
                  }, '−'),
                  h('input', {
                    type: 'text', inputMode: 'numeric', disabled: busy,
                    min: 0, max: MAX_COMPRESSION_DELAY_TURNS,
                    'aria-label': t('settings.delayLabel'),
                    value: delayDraft ?? String(settings.compressionDelayTurns),
                    onChange: e => setDelayDraft(e.target.value),
                    onBlur: () => commitDelay(),
                    onKeyDown: e => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur() } },
                  }),
                  h('button', {
                    type: 'button',
                    disabled: busy || (delayDraft === null && settings.compressionDelayTurns >= MAX_COMPRESSION_DELAY_TURNS),
                    'aria-label': t('settings.delayPlus'),
                    onMouseDown: e => e.preventDefault(), onClick: () => commitDelay(1),
                  }, '+'),
                ),
              ),
              h('div', { className: 'slim-settings-row' },
                h('div', { className: 'slim-settings-row-text' },
                  h('div', { className: 'slim-settings-row-head' },
                    h('div', { className: 'slim-settings-row-label' }, t('settings.includeCompactionUsageLabel')),
                  ),
                  h('div', { className: 'slim-settings-row-desc' }, t('settings.includeCompactionUsageDesc')),
                  h('div', { className: 'slim-settings-row-note' }, t('settings.includeCompactionUsageNote')),
                ),
                h(ToggleSwitch, {
                  checked: settings.includeCompactionInUsage !== false,
                  disabled: busy,
                  label: t('settings.includeCompactionUsageLabel'),
                  onToggle: () => saveSetting('includeCompactionInUsage', settings.includeCompactionInUsage !== true),
                }),
              ),
            ),
          ),
          shellInfo?.isWindows === true
            ? h('section', { className: 'slim-settings-group' },
                h('h3', { className: 'slim-settings-group-title' }, t('settings.shellTitle')),
                h('div', { className: 'slim-settings-card' },
                  h('div', { className: 'slim-settings-row' },
                    h('div', { className: 'slim-settings-row-text' },
                      h('div', { className: 'slim-settings-row-head' },
                        h('div', { className: 'slim-settings-row-label' }, t('settings.gitBashLabel')),
                        shellInfo.gitBash?.available
                          ? h('span', { className: 'slim-settings-badge', 'data-tone': 'ok' }, t('settings.gitBashBadgeDetected'))
                          : h('span', { className: 'slim-settings-badge', 'data-tone': 'broken' }, t('settings.gitBashBadgeMissing')),
                        shellInfo.gitBash?.available && shellInfo.gitBash?.kind === 'usr-bin'
                          ? h('span', { className: 'slim-settings-badge' }, t('settings.gitBashBadgeUsrBin'))
                          : null,
                      ),
                      h('div', { className: 'slim-settings-row-desc' }, t('settings.gitBashDesc')),
                      h('div', { className: 'slim-settings-row-note', style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                        h('span', null,
                          shellInfo.gitBash?.available && shellInfo.gitBash?.path
                            ? t('settings.gitBashDetected', { path: shellInfo.gitBash.path })
                            : t('settings.gitBashNotFound'),
                        ),
                        !shellInfo.gitBash?.available
                          ? h('button', {
                              type: 'button',
                              className: 'slim-cv-button',
                              disabled: shellRefreshing,
                              onClick: () => void refreshShellInfo(),
                            }, t(shellRefreshing ? 'settings.gitBashRefreshing' : 'settings.gitBashRefresh'))
                          : null,
                      ),
                      h('div', { className: 'slim-settings-row-note' }, t('settings.gitBashNote')),
                    ),
                    h(ToggleSwitch, {
                      checked: settings.useGitBashInFullAccess === true,
                      disabled: busy,
                      label: t('settings.gitBashLabel'),
                      onToggle: () => saveSetting('useGitBashInFullAccess', !settings.useGitBashInFullAccess),
                    }),
                  ),
                ),
              )
            : null,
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

    return {
      name: 'dsh-slim-client',
      inject: ['locale', 'slots', 'connection'],
      apply,
      _testing: {
        toggleSingleTick,
        applyDragRange,
        previewDragTasks,
        commitDragInteraction,
        advanceDragOnPointerEnter,
        dragPointerMatches,
        remapTasksToItems,
        isPreviewGone,
        compactSessionStateSize: () => compactStateApi?.size() ?? 0,
        hasCompactSessionState: id => compactStateApi?.has(id) ?? false,
        getCompactState: id => compactStateApi?.getState(id) ?? null,
        usageBucketsForPill: slimUsageBuckets,
        mergeUsageForPill: mergeSlimUsage,
        billedInputForPill: slimBilledInput,
        totalTokensForPill: slimTotalTokens,
        cacheHitPercentForPill: slimCacheHitPercent,
        formatTokensForPill: formatSlimTokens,
        formatExactTokensForPill: formatSlimExactTokens,
        normalizeModelCatalog,
        findCatalogModel,
        adjustClientReasoningEffort,
        clientEffortOptions,
        catalogEffortIds,
        CLIENT_SETTINGS_DEFAULT_VALUE,
      },
    }
  },
})
