// Browser half of the Slim bundle, loaded by DSH's client module registry.
window.__ModuleLoader__.load({
  id: 'dsh-slim',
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
    const WAIT_LABEL = '正在压缩上一轮记忆，完成后自动继续'
    const PAGE_SIZE = 20
    const ACTIVE_STATUSES = new Set(['waiting', 'compressing', 'retrying'])

    const GROUP_COLORS = [
      { accent: 'var(--dsw-alias-brand-primary, #3b82f6)', tint: 'color-mix(in srgb, var(--dsw-alias-brand-primary, #3b82f6) 14%, transparent)' },
      { accent: 'var(--dsw-alias-state-success-primary, #10b981)', tint: 'color-mix(in srgb, var(--dsw-alias-state-success-primary, #10b981) 14%, transparent)' },
      { accent: 'var(--dsw-alias-state-warn-primary, #f59e0b)', tint: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 15%, transparent)' },
      { accent: '#8b5cf6', tint: 'color-mix(in srgb, #8b5cf6 15%, transparent)' },
      { accent: '#06b6d4', tint: 'color-mix(in srgb, #06b6d4 15%, transparent)' },
      { accent: '#ec4899', tint: 'color-mix(in srgb, #ec4899 14%, transparent)' },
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

    const COMPACT_MODAL_STYLES = [
      '.slim-cm-backdrop { box-sizing: border-box; position: fixed; inset: 0; z-index: 1200; display: flex; align-items: center; justify-content: center; padding: 16px; background: rgba(15, 23, 42, 0.44); backdrop-filter: blur(4px); animation: slim-cm-fade 160ms ease; }',
      '@keyframes slim-cm-fade { from { opacity: 0; } to { opacity: 1; } }',
      '.slim-cm-dialog { box-sizing: border-box; display: flex; flex-direction: column; width: min(calc(100vw - 32px), 800px); max-height: min(calc(100vh - 32px), 740px); min-height: 0; border-radius: var(--dsw-radius-lg, 14px); border: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28)); background: var(--dsw-alias-bg-layer-1, #ffffff); color: var(--dsw-alias-label-primary, #111827); box-shadow: 0 20px 50px rgba(0, 0, 0, 0.24), 0 4px 14px rgba(0, 0, 0, 0.12); overflow: hidden; animation: slim-cm-rise 180ms cubic-bezier(0.22, 1, 0.36, 1); }',
      '@keyframes slim-cm-rise { from { opacity: 0; transform: translateY(8px) scale(0.985); } to { opacity: 1; transform: translateY(0) scale(1); } }',
      '.slim-cm-header { flex: 0 0 auto; display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; padding: 16px 20px 12px; border-bottom: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.18)); }',
      '.slim-cm-title { margin: 0; font: var(--dsw-font-m-18, 600 17px/1.35 system-ui); color: var(--dsw-alias-label-primary); }',
      '.slim-cm-subtitle { margin: 4px 0 0; font: var(--dsw-font-xxs-12, 12px/1.5 system-ui); color: var(--dsw-alias-label-secondary, #6b7280); }',
      '.slim-cm-close { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; flex: none; border: 0; border-radius: var(--dsw-radius-sm, 6px); background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; font-size: 18px; line-height: 1; transition: background-color 140ms ease, color 140ms ease; }',
      '.slim-cm-close:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.12)); color: var(--dsw-alias-label-primary); }',
      '.slim-cm-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 14px 20px; display: flex; flex-direction: column; gap: 14px; }',
      '.slim-cm-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }',
      '.slim-cm-toolbar-group { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }',
      '.slim-cm-legend { display: inline-flex; align-items: center; gap: 12px; font: var(--dsw-font-xxs-12, 12px/1.4 system-ui); color: var(--dsw-alias-label-secondary); }',
      '.slim-cm-legend-item { display: inline-flex; align-items: center; gap: 5px; }',
      '.slim-cm-legend-tick { width: 3px; height: 12px; border-radius: 2px; background: var(--dsw-alias-label-tertiary, #9ca3af); display: inline-block; }',
      '.slim-cm-legend-tick-summary { width: 5px; height: 18px; border-radius: 2.5px; background: var(--dsw-alias-brand-primary, #3b82f6); display: inline-block; }',
      '.slim-cm-ruler-card { position: relative; border: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.2)); border-radius: var(--dsw-radius-md, 10px); background: var(--dsw-alias-bg-layer-2, #f8fafc); padding: 12px 14px 14px; }',
      '.slim-cm-tooltip-slot { min-height: 54px; display: flex; align-items: flex-end; justify-content: center; margin-bottom: 6px; }',
      '.slim-cm-tooltip { max-width: 100%; padding: 7px 12px; border-radius: var(--dsw-radius-sm, 8px); border: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.26)); background: var(--dsw-alias-bg-layer-1, #ffffff); box-shadow: 0 4px 12px rgba(0,0,0,0.08); display: flex; flex-direction: column; gap: 2px; }',
      '.slim-cm-tooltip-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font: var(--dsw-font-xxs-12, 12px/1.3 system-ui); font-weight: 600; color: var(--dsw-alias-label-primary); }',
      '.slim-cm-tooltip-preview { font: var(--dsw-font-xxs-12, 12px/1.45 system-ui); color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 620px; }',
      '.slim-cm-tooltip-hint { font: var(--dsw-font-xxs-12, 12px/1.4 system-ui); color: var(--dsw-alias-label-tertiary, #9ca3af); padding-bottom: 8px; }',
      '.slim-cm-ruler-scroll { overflow-x: auto; overflow-y: hidden; padding: 10px 6px 8px; user-select: none; -webkit-user-select: none; }',
      '.slim-cm-ruler-track { position: relative; display: flex; align-items: flex-end; min-width: 100%; width: max-content; height: 90px; padding: 0 10px; box-sizing: border-box; }',
      '.slim-cm-ruler-baseline { position: absolute; left: 0; right: 0; bottom: 26px; height: 2px; border-radius: 1px; background: var(--dsw-alias-border-l2, rgba(128,128,128,0.34)); pointer-events: none; }',
      '.slim-cm-tick-cell { position: relative; flex: 1 0 auto; display: flex; flex-direction: column; align-items: center; justify-content: flex-end; height: 90px; cursor: pointer; touch-action: none; }',
      '.slim-cm-tick-band { position: absolute; left: 2px; right: 2px; bottom: 27px; top: 8px; border-radius: 6px 6px 2px 2px; pointer-events: none; transition: background-color 120ms ease, opacity 120ms ease; }',
      '.slim-cm-tick-band[data-join-left="true"] { left: 0; border-top-left-radius: 0; border-bottom-left-radius: 0; }',
      '.slim-cm-tick-band[data-join-right="true"] { right: 0; border-top-right-radius: 0; border-bottom-right-radius: 0; }',
      '.slim-cm-tick-stem { position: relative; z-index: 2; width: 3px; height: 30px; border-radius: 2px 2px 0 0; margin-bottom: 27px; background: var(--dsw-alias-label-tertiary, #94a3b8); transition: height 140ms ease, width 140ms ease, background-color 140ms ease, transform 120ms ease, box-shadow 140ms ease; }',
      '.slim-cm-tick-cell[data-kind="summary"] .slim-cm-tick-stem { width: 6px; height: 48px; border-radius: 3px 3px 0 0; background: color-mix(in srgb, var(--dsw-alias-brand-primary, #3b82f6) 68%, var(--dsw-alias-label-secondary, #64748b)); }',
      '.slim-cm-tick-cell:hover .slim-cm-tick-stem { background: var(--dsw-alias-label-primary); transform: scaleY(1.06); transform-origin: bottom; }',
      '.slim-cm-tick-cell[data-selected="true"] .slim-cm-tick-stem { background: var(--slim-group-accent, var(--dsw-alias-brand-primary, #3b82f6)); box-shadow: 0 0 0 2px color-mix(in srgb, var(--slim-group-accent, #3b82f6) 24%, transparent); }',
      '.slim-cm-tick-cell[data-dragging="true"] .slim-cm-tick-stem { background: var(--dsw-alias-brand-primary, #3b82f6); transform: scaleY(1.08); transform-origin: bottom; }',
      '.slim-cm-tick-crown { position: absolute; top: 10px; z-index: 3; width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-brand-primary, #3b82f6); pointer-events: none; transition: background-color 140ms ease; }',
      '.slim-cm-tick-cell[data-selected="true"] .slim-cm-tick-crown { background: var(--slim-group-accent, var(--dsw-alias-brand-primary, #3b82f6)); }',
      '.slim-cm-tick-notch { position: absolute; bottom: 23px; z-index: 2; width: 9px; height: 2px; border-radius: 1px; background: var(--dsw-alias-border-l2, rgba(128,128,128,0.4)); pointer-events: none; }',
      '.slim-cm-tick-cell[data-selected="true"] .slim-cm-tick-notch { background: var(--slim-group-accent, var(--dsw-alias-brand-primary)); height: 3px; }',
      '.slim-cm-tick-label { position: absolute; bottom: 4px; z-index: 2; font: var(--dsw-font-xxs-12, 11px/1.2 ui-monospace, SFMono-Regular, monospace); color: var(--dsw-alias-label-tertiary, #94a3b8); white-space: nowrap; pointer-events: none; }',
      '.slim-cm-tick-cell[data-selected="true"] .slim-cm-tick-label, .slim-cm-tick-cell:hover .slim-cm-tick-label, .slim-cm-tick-cell[data-kind="summary"] .slim-cm-tick-label { color: var(--dsw-alias-label-primary); font-weight: 500; }',
      '.slim-cm-tasks-section { display: flex; flex-direction: column; gap: 8px; }',
      '.slim-cm-tasks-head { display: flex; align-items: center; justify-content: space-between; font: var(--dsw-font-xxs-12, 12px/1.4 system-ui); color: var(--dsw-alias-label-secondary); }',
      '.slim-cm-tasks-list { display: flex; flex-wrap: wrap; gap: 8px; }',
      '.slim-cm-task-chip { display: inline-flex; align-items: center; gap: 7px; padding: 5px 8px 5px 10px; border-radius: 999px; border: 0.5px solid color-mix(in srgb, var(--slim-group-accent, #3b82f6) 40%, transparent); background: color-mix(in srgb, var(--slim-group-accent, #3b82f6) 9%, var(--dsw-alias-bg-layer-2)); color: var(--dsw-alias-label-primary); font: var(--dsw-font-xxs-12, 12px/1.3 system-ui); }',
      '.slim-cm-task-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--slim-group-accent, #3b82f6); flex: none; }',
      '.slim-cm-task-meta { color: var(--dsw-alias-label-secondary); }',
      '.slim-cm-task-remove { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; border: 0; border-radius: 50%; background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; font-size: 13px; line-height: 1; padding: 0; }',
      '.slim-cm-task-remove:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }',
      '.slim-cm-progress-wrap { display: flex; flex-direction: column; gap: 14px; padding: 10px 0; }',
      '.slim-cm-progress-bar { width: 100%; height: 6px; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); overflow: hidden; border: 0.5px solid var(--dsw-alias-border-l1); }',
      '.slim-cm-progress-fill { height: 100%; border-radius: 999px; background: var(--dsw-alias-brand-primary, #3b82f6); transition: width 260ms ease; }',
      '.slim-cm-progress-rows { display: flex; flex-direction: column; gap: 8px; }',
      '.slim-cm-progress-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 12px; border-radius: var(--dsw-radius-sm, 8px); border: 0.5px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); font: var(--dsw-font-xxs-12, 12px/1.4 system-ui); }',
      '.slim-cm-preview-table { display: flex; flex-direction: column; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-md, 10px); overflow: hidden; background: var(--dsw-alias-bg-layer-2); }',
      '.slim-cm-preview-head { display: grid; grid-template-columns: 44px minmax(120px, 1.5fr) 92px 92px 104px 28px; align-items: center; gap: 8px; padding: 9px 12px; border-bottom: 0.5px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); font: var(--dsw-font-xxs-12, 12px/1.3 system-ui); color: var(--dsw-alias-label-tertiary); font-weight: 500; }',
      '.slim-cm-preview-row { border-top: 0.5px solid var(--dsw-alias-border-l1); }',
      '.slim-cm-preview-row:first-of-type { border-top: 0; }',
      '.slim-cm-preview-summary { display: grid; grid-template-columns: 44px minmax(120px, 1.5fr) 92px 92px 104px 28px; align-items: center; gap: 8px; padding: 11px 12px; cursor: pointer; transition: background-color 120ms ease; }',
      '.slim-cm-preview-summary:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.06)); }',
      '.slim-cm-checkbox { width: 16px; height: 16px; margin: 0; accent-color: var(--dsw-alias-brand-primary, #3b82f6); cursor: pointer; }',
      '.slim-cm-checkbox:disabled { cursor: not-allowed; opacity: 0.45; }',
      '.slim-cm-num { font: var(--dsw-font-xxs-12, 12px/1.3 ui-monospace, SFMono-Regular, monospace); color: var(--dsw-alias-label-secondary); text-align: right; font-variant-numeric: tabular-nums; }',
      '.slim-cm-delta { display: inline-flex; justify-content: flex-end; font: var(--dsw-font-xxs-12, 12px/1.3 ui-monospace, SFMono-Regular, monospace); font-weight: 600; font-variant-numeric: tabular-nums; }',
      '.slim-cm-delta[data-tone="saved"] { color: var(--dsw-alias-state-success-primary, #10b981); }',
      '.slim-cm-delta[data-tone="warn"] { color: var(--dsw-alias-state-warn-primary, #d97706); }',
      '.slim-cm-delta[data-tone="error"] { color: var(--dsw-alias-state-error-primary, #dc2626); }',
      '.slim-cm-row-sub { margin-top: 2px; font: var(--dsw-font-xxs-12, 11.5px/1.35 system-ui); color: var(--dsw-alias-label-secondary); }',
      '.slim-cm-row-sub[data-tone="error"] { color: var(--dsw-alias-state-error-primary, #dc2626); }',
      '.slim-cm-row-sub[data-tone="warn"] { color: var(--dsw-alias-state-warn-primary, #d97706); }',
      '.slim-cm-diff { padding: 12px 14px 14px; border-top: 0.5px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); display: flex; flex-direction: column; gap: 10px; }',
      '.slim-cm-diff-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }',
      '.slim-cm-diff-pane { display: flex; flex-direction: column; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-sm, 8px); background: var(--dsw-alias-bg-layer-2); overflow: hidden; }',
      '.slim-cm-diff-pane-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 10px; border-bottom: 0.5px solid var(--dsw-alias-border-l1); font: var(--dsw-font-xxs-12, 12px/1.3 system-ui); color: var(--dsw-alias-label-secondary); }',
      '.slim-cm-diff-content { max-height: 220px; overflow-y: auto; padding: 10px 12px; white-space: pre-wrap; overflow-wrap: anywhere; font: var(--dsw-font-xxs-12, 12.5px/1.6 system-ui); color: var(--dsw-alias-label-primary); user-select: text; }',
      '.slim-cm-footer { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 20px; border-top: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.18)); background: var(--dsw-alias-bg-layer-1); flex-wrap: wrap; }',
      '.slim-cm-footer-info { font: var(--dsw-font-xxs-12, 12px/1.4 system-ui); color: var(--dsw-alias-label-secondary); }',
      '.slim-cm-footer-actions { display: flex; align-items: center; gap: 8px; }',
      '.slim-cm-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 32px; padding: 0 14px; border-radius: var(--dsw-radius-sm, 7px); border: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.32)); background: transparent; color: var(--dsw-alias-label-primary); font: var(--dsw-font-xxs-12, 13px/1 system-ui); font-weight: 500; cursor: pointer; transition: background-color 140ms ease, border-color 140ms ease, opacity 140ms ease, transform 100ms ease; }',
      '.slim-cm-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.1)); }',
      '.slim-cm-btn:active:not(:disabled) { transform: scale(0.98); }',
      '.slim-cm-btn:disabled { opacity: 0.45; cursor: not-allowed; }',
      '.slim-cm-btn-primary { border-color: transparent; background: var(--dsw-alias-brand-primary, #3b82f6); color: var(--dsw-alias-label-primary-foreground, #ffffff); }',
      '.slim-cm-btn-primary:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-brand-primary, #3b82f6) 88%, #000000); }',
      '.slim-cm-btn-sm { min-height: 26px; padding: 0 10px; font-size: 12px; }',
      '@media (max-width: 680px) { .slim-cm-diff-grid { grid-template-columns: 1fr; } .slim-cm-preview-head, .slim-cm-preview-summary { grid-template-columns: 36px 1fr 70px 70px 76px 24px; padding: 9px 8px; } }',
      '.slim-cm-dialog .slim-cv-button { display: inline-flex; align-items: center; gap: 5px; height: 24px; padding: 0 8px; border: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.24)); border-radius: var(--dsw-radius-sm, 6px); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xxs-12, 12px/1 system-ui); cursor: pointer; transition: background-color 140ms ease, color 140ms ease, border-color 140ms ease; }',
      '.slim-cm-dialog .slim-cv-button:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }',
      '.slim-cm-dialog .slim-cv-copy-icon { width: 13px; height: 13px; flex: none; display: block; }',
      '.slim-cm-dialog .slim-cv-copy-btn[data-copy-state="copied"] { color: var(--dsw-alias-state-success-primary, #10b981); border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #10b981) 38%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #10b981) 8%, transparent); }',
      '.slim-cm-badge { display: inline-flex; align-items: center; padding: 1px 7px; border-radius: 999px; font: var(--dsw-font-xxs-12, 11px/1.35 system-ui); font-weight: 500; background: color-mix(in srgb, var(--dsw-alias-brand-primary, #3b82f6) 11%, transparent); color: var(--dsw-alias-brand-primary, #3b82f6); }',
      '.slim-cm-badge[data-tone="error"] { background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 11%, transparent); color: var(--dsw-alias-state-error-primary, #dc2626); }',
      '.slim-cm-btn-danger { color: var(--dsw-alias-state-error-primary, #dc2626); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 34%, transparent); }',
      '.slim-cm-btn-danger:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 10%, transparent); }',
      '.slim-cm-details { margin-top: 8px; border-top: 0.5px dashed var(--dsw-alias-border-l2, rgba(128,128,128,0.28)); padding-top: 8px; }',
      '.slim-cm-details > summary { cursor: pointer; font: var(--dsw-font-xxs-12, 11.5px/1.4 system-ui); color: var(--dsw-alias-brand-primary, #3b82f6); user-select: none; }',
      '.slim-cm-details-list { margin-top: 8px; display: flex; flex-direction: column; gap: 8px; }',
      '.slim-cm-details-label { font: var(--dsw-font-xxs-12, 11.5px/1.35 system-ui); font-weight: 600; color: var(--dsw-alias-label-secondary); margin-bottom: 4px; }',
      '.slim-cm-details-pre { margin: 0; padding: 8px 10px; border-radius: var(--dsw-radius-sm, 6px); border: 0.5px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); white-space: pre-wrap; overflow-wrap: anywhere; font: var(--dsw-font-xxs-12, 11.5px/1.5 ui-monospace, SFMono-Regular, monospace); color: var(--dsw-alias-label-primary); max-height: 200px; overflow-y: auto; user-select: text; }',
      '@media (max-height: 640px) { .slim-cm-backdrop { padding: 10px; } .slim-cm-dialog { max-height: calc(100vh - 20px); } .slim-cm-header { padding: 12px 16px 10px; } .slim-cm-body { padding: 10px 16px; gap: 10px; } .slim-cm-footer { padding: 10px 16px; } .slim-cm-diff-content { max-height: 150px; } }',
      '@media (prefers-reduced-motion: reduce) { .slim-cm-backdrop, .slim-cm-dialog { animation: none; } .slim-cm-tick-stem, .slim-cm-tick-band, .slim-cm-progress-fill, .slim-cm-btn { transition: none; } }',
    ].join('\n')

    const COMPACT_DOCK_STYLES = [
      '.slim-cm-dock-pill { display: inline-flex; align-items: center; gap: 8px; max-width: 100%; padding: 3px 8px 3px 10px; border-radius: 999px; border: 0.5px solid color-mix(in srgb, var(--dsw-alias-brand-primary, #3b82f6) 32%, transparent); background: color-mix(in srgb, var(--dsw-alias-brand-primary, #3b82f6) 9%, var(--dsw-alias-bg-layer-1, #ffffff)); color: var(--dsw-alias-label-primary); font: var(--dsw-font-xxs-12, 12px/1.4 system-ui); }',
      '.slim-cm-dock-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      '.slim-cm-dock-btn { flex: none; padding: 2px 8px; border-radius: 999px; border: 0.5px solid color-mix(in srgb, var(--dsw-alias-brand-primary, #3b82f6) 40%, transparent); background: var(--dsw-alias-brand-primary, #3b82f6); color: var(--dsw-alias-label-primary-foreground, #ffffff); font-size: 11px; line-height: 1.4; cursor: pointer; }',
      '.slim-cm-dock-btn:hover { opacity: 0.9; }',
      '.slim-cm-dock-btn-ghost { background: transparent; color: var(--dsw-alias-label-secondary); border-color: var(--dsw-alias-border-l2, rgba(128,128,128,0.3)); }',
      '.slim-cm-dock-btn-ghost:hover { color: var(--dsw-alias-state-error-primary, #dc2626); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 40%, transparent); }',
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
      'current.covers': '覆盖至第 {turn} 轮',
      'current.updated': '更新于 {time}',
      'current.chars': '{count} 字符',
      'current.emptyTitle': '还没有自动压缩记忆',
      'current.emptyBody': '完成一轮对话后，Slim 会自动压缩并在这里显示当前使用的工作记忆。',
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
      'record.activeSummaryTitle': '主动压缩历史摘要',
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
      'page.subtitle': 'Inspect this session’s historical summaries, automatic compression memory, and compression history.',
      'compaction.title': 'Historical summaries (active /compact)',
      'compaction.emptyTitle': 'No historical summary yet',
      'compaction.emptyBody': 'Run /compact to select turns or existing summaries, preview token savings, and confirm replacement.',
      'compaction.modeFull': 'Full summary',
      'compaction.modePartial': 'Segment summary',
      'compaction.generation': 'Gen {gen}',
      'current.title': 'Automatic compression memory',
      'current.covers': 'Covers through turn {turn}',
      'current.updated': 'Updated {time}',
      'current.chars': '{count} characters',
      'current.emptyTitle': 'No automatic compression memory yet',
      'current.emptyBody': 'After a round completes, Slim compresses it automatically and shows the current working memory here.',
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
      'record.activeSummaryTitle': 'Active historical summary',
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

    // Pure ruler selection algebra: click = independent task, drag = merged range task.
    // Adjacent independent tasks NEVER auto-merge.
    let nextTaskSeq = 1
    function newTaskId() {
      return 'task-' + (nextTaskSeq++)
    }

    function toggleSingleTick(tasks, idx) {
      const exact = tasks.find(t => t.startIdx === idx && t.endIdx === idx)
      if (exact) {
        return tasks.filter(t => t.id !== exact.id)
      }
      const next = []
      let removedFromRange = false
      for (const task of tasks) {
        if (idx < task.startIdx || idx > task.endIdx) {
          next.push(task)
          continue
        }
        removedFromRange = true
        if (idx > task.startIdx) {
          next.push({ id: newTaskId(), startIdx: task.startIdx, endIdx: idx - 1, kind: task.startIdx === idx - 1 ? 'click' : 'drag' })
        }
        if (idx < task.endIdx) {
          next.push({ id: newTaskId(), startIdx: idx + 1, endIdx: task.endIdx, kind: idx + 1 === task.endIdx ? 'click' : 'drag' })
        }
      }
      if (!removedFromRange) {
        next.push({ id: newTaskId(), startIdx: idx, endIdx: idx, kind: 'click' })
      }
      return next.sort((a, b) => a.startIdx - b.startIdx)
    }

    function applyDragRange(tasks, fromIdx, toIdx) {
      const lo = Math.min(fromIdx, toIdx)
      const hi = Math.max(fromIdx, toIdx)
      if (lo === hi) return toggleSingleTick(tasks, lo)
      const next = []
      for (const task of tasks) {
        if (task.endIdx < lo || task.startIdx > hi) {
          next.push(task)
          continue
        }
        if (task.startIdx < lo) {
          next.push({ id: newTaskId(), startIdx: task.startIdx, endIdx: lo - 1, kind: task.startIdx === lo - 1 ? 'click' : 'drag' })
        }
        if (task.endIdx > hi) {
          next.push({ id: newTaskId(), startIdx: hi + 1, endIdx: task.endIdx, kind: hi + 1 === task.endIdx ? 'click' : 'drag' })
        }
      }
      next.push({ id: newTaskId(), startIdx: lo, endIdx: hi, kind: 'drag' })
      return next.sort((a, b) => a.startIdx - b.startIdx)
    }

    function formatRangeZh(startTurn, endTurn) {
      return startTurn === endTurn ? '第 ' + startTurn + ' 轮' : '第 ' + startTurn + '～' + endTurn + ' 轮'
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

      // Track active preset per session so commandUi.decorate('/compact') only
      // intercepts Slim sessions (slim / slim-standard) and never affects native presets.
      const sessionPresets = new Map()
      const compactSessionStates = new Map()
      const compactStateListeners = new Map()

      function createEmptyCompactState() {
        return {
          open: false,
          minimized: false,
          phase: 'select', // 'select' | 'generating' | 'preview'
          tasks: [],
          previewId: null,
          preview: null,
          checkedIds: new Set(),
          userToggledIds: new Set(),
          expandedIds: new Set(),
          refreshingPreview: false,
          error: null,
          commitError: null,
        }
      }

      function getCompactState(sessionId) {
        if (!sessionId) return createEmptyCompactState()
        let state = compactSessionStates.get(sessionId)
        if (!state) {
          state = createEmptyCompactState()
          compactSessionStates.set(sessionId, state)
        }
        return state
      }

      function setCompactState(sessionId, updater) {
        if (!sessionId) return
        const prev = getCompactState(sessionId)
        const next = typeof updater === 'function' ? updater(prev) : { ...prev, ...updater }
        compactSessionStates.set(sessionId, next)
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
          if (set.size === 0) compactStateListeners.delete(sessionId)
        }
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

      function openCompactDialog(sessionId) {
        if (!sessionId) return
        setCompactState(sessionId, prev => {
          if (prev.minimized && (prev.phase === 'generating' || prev.phase === 'preview') && prev.previewId) {
            return {
              ...prev,
              open: true,
              minimized: false,
              refreshingPreview: prev.phase === 'preview',
              commitError: null,
            }
          }
          return {
            ...createEmptyCompactState(),
            open: true,
            minimized: false,
          }
        })
      }

      function minimizeCompactDialog(sessionId) {
        if (!sessionId) return
        setCompactState(sessionId, prev => {
          if ((prev.phase === 'generating' || prev.phase === 'preview') && prev.previewId) {
            return { ...prev, open: false, minimized: true }
          }
          return createEmptyCompactState()
        })
      }

      function discardCompactDialog(sessionId) {
        if (!sessionId) return
        const prev = getCompactState(sessionId)
        const pid = prev.previewId
        setCompactState(sessionId, createEmptyCompactState())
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
            available: session => isSlimPreset(sessionPresets.get(session?.sessionId)),
            ui: {
              kind: 'action',
              run: session => { openCompactDialog(session?.sessionId) },
            },
          }), 'dsh-slim: /compact interactive dialog decoration')
        })
      }

      function useCompactSessionState(sessionId) {
        const [state, setState] = React.useState(() => getCompactState(sessionId))
        React.useEffect(() => {
          setState(getCompactState(sessionId))
          return subscribeCompactState(sessionId, setState)
        }, [sessionId])
        return state
      }

      function CompactDialogModal({ sessionId, compactState }) {
        const {
          open, phase, tasks, previewId, preview,
          checkedIds, userToggledIds, expandedIds, refreshingPreview, error, commitError,
        } = compactState
        const [loading, setLoading] = React.useState(false)
        const [ruler, setRuler] = React.useState(null)
        const [hoveredIdx, setHoveredIdx] = React.useState(null)
        const [dragState, setDragState] = React.useState(null) // { anchorIdx, currentIdx }
        const [dense, setDense] = React.useState(false)
        const [committing, setCommitting] = React.useState(false)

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
          setDragState(null)
          setCommitting(false)

          const controller = new AbortController()
          let active = true
          async function load() {
            try {
              const res = await ctx.connection.rpc.call('/dsh-slim', 'compactInspect', { sessionId }, controller.signal)
              if (!active || controller.signal.aborted) return
              if (!res?.ok) throw new Error(res?.error?.message || '读取对话轮次失败')
              setRuler(res.value)
              setDense((res.value?.items?.length ?? 0) > 20)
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
        }, [open, sessionId, phase])

        // Refresh live token estimates & stale flags when preview is open (on restore + periodic)
        React.useEffect(() => {
          if (!open || !sessionId || phase !== 'preview' || !previewId) return undefined
          let stopped = false
          let timer = null

          async function refreshLive() {
            try {
              const pr = await ctx.connection.rpc.call('/dsh-slim', 'compactProgress', {
                sessionId,
                previewId,
              })
              if (stopped) return
              if (!pr?.ok) {
                const code = pr?.error?.code
                if (code === 'PREVIEW_NOT_FOUND' || String(pr?.error?.message || '').includes('过期')) {
                  setCompactState(sessionId, {
                    ...createEmptyCompactState(),
                    open: true,
                    error: '之前的预览已过期或已被释放，请重新选择轮次。',
                  })
                  return
                }
                return
              }
              const snapshot = pr.value
              setCompactState(sessionId, prev => {
                if (prev.previewId !== previewId) return prev
                return {
                  ...prev,
                  preview: snapshot,
                  refreshingPreview: false,
                  checkedIds: syncCheckedFromPreview(prev.checkedIds, prev.userToggledIds, snapshot),
                  expandedIds: pruneExpandedFromPreview(prev.expandedIds, snapshot),
                }
              })
            } catch {
              // Ignore transient polling errors while preview is open; keep refreshingPreview gate
              // until a live snapshot confirms validity so stale cached content is never flashed.
            } finally {
              if (!stopped) timer = setTimeout(refreshLive, 2500)
            }
          }
          void refreshLive()
          return () => {
            stopped = true
            if (timer) clearTimeout(timer)
          }
        }, [open, sessionId, phase, previewId])

        // Global pointerup to finish dragging smoothly even outside the tick cell
        React.useEffect(() => {
          if (!dragState) return undefined
          function finishDrag() {
            setTasks(prev => applyDragRange(prev, dragState.anchorIdx, dragState.currentIdx))
            setDragState(null)
          }
          window.addEventListener('pointerup', finishDrag)
          window.addEventListener('pointercancel', finishDrag)
          return () => {
            window.removeEventListener('pointerup', finishDrag)
            window.removeEventListener('pointercancel', finishDrag)
          }
        }, [dragState, setTasks])

        // Ordinary close / backdrop click / Escape: minimize if generating or previewing (never discard generated results!)
        const handleMinimizeOrClose = React.useCallback(() => {
          minimizeCompactDialog(sessionId)
        }, [sessionId])

        const handleDiscardAll = React.useCallback(() => {
          discardCompactDialog(sessionId)
        }, [sessionId])

        React.useEffect(() => {
          if (!open) return undefined
          function onKeyDown(e) {
            if (e.key === 'Escape') {
              e.preventDefault()
              handleMinimizeOrClose()
            }
          }
          window.addEventListener('keydown', onKeyDown)
          return () => window.removeEventListener('keydown', onKeyDown)
        }, [open, handleMinimizeOrClose])

        if (!open) return null

        const items = ruler?.items ?? []

        // Build lookup from tick index -> { task, taskIndex, color }
        const tickAssignment = new Map()
        tasks.forEach((task, taskIndex) => {
          const color = GROUP_COLORS[taskIndex % GROUP_COLORS.length]
          for (let i = task.startIdx; i <= task.endIdx; i += 1) {
            tickAssignment.set(i, { task, taskIndex, color })
          }
        })

        const dragLo = dragState ? Math.min(dragState.anchorIdx, dragState.currentIdx) : -1
        const dragHi = dragState ? Math.max(dragState.anchorIdx, dragState.currentIdx) : -1

        function describeTask(task) {
          const slice = items.slice(task.startIdx, task.endIdx + 1)
          const first = slice[0]
          const last = slice[slice.length - 1]
          if (!first || !last) return null
          const rangeLabel = formatRangeZh(first.startTurn, last.endTurn)
          const isAll = task.kind === 'all' || (task.startIdx === 0 && task.endIdx === items.length - 1)
          let typeLabel = '区间合并'
          if (slice.length === 1 && first.kind === 'summary' && !(isAll && ruler?.hasMemory)) {
            typeLabel = '摘要再压缩'
          } else if (isAll) {
            typeLabel = '全量压缩'
          } else if (slice.length === 1) {
            typeLabel = '单轮压缩'
          }
          let tokens = slice.reduce((sum, it) => sum + (it.estimatedMainTokens ?? 0), 0)
          if (isAll && ruler?.hasMemory) tokens += (ruler.memoryEstimatedTokens ?? 0)
          return { rangeLabel, typeLabel, tokens, isAll, itemIds: slice.map(it => it.id) }
        }

        const describedTasks = tasks.map((task, idx) => ({
          task,
          color: GROUP_COLORS[idx % GROUP_COLORS.length],
          info: describeTask(task),
        })).filter(entry => entry.info !== null)

        const totalSelectedTokens = describedTasks.reduce((sum, e) => sum + e.info.tokens, 0)

        async function startGeneration() {
          if (describedTasks.length === 0) return
          setCompactState(sessionId, prev => ({
            ...prev,
            error: null,
            commitError: null,
            phase: 'generating',
          }))
          try {
            // Send exact selected itemIds; backend derives full vs partial strictly against live closed rounds.
            const groupsPayload = describedTasks.map((entry, idx) => ({
              id: entry.task.id || ('group-' + (idx + 1)),
              itemIds: entry.info.itemIds,
            }))
            const res = await ctx.connection.rpc.call('/dsh-slim', 'compactGenerate', {
              sessionId,
              groups: groupsPayload,
            })
            if (!res?.ok) throw new Error(res?.error?.message || '启动主动压缩失败')
            const initial = res.value
            if (initial.status !== 'running') {
              if (initial.status === 'cancelled') {
                setCompactState(sessionId, prev => ({ ...prev, phase: 'select', previewId: null, preview: null }))
              } else {
                setCompactState(sessionId, prev => ({
                  ...prev,
                  phase: 'preview',
                  previewId: initial.previewId,
                  preview: initial,
                  checkedIds: syncCheckedFromPreview(new Set(), new Set(), initial),
                  userToggledIds: new Set(),
                  expandedIds: new Set(),
                }))
              }
            } else {
              setCompactState(sessionId, prev => ({
                ...prev,
                phase: 'generating',
                previewId: initial.previewId,
                preview: initial,
                userToggledIds: new Set(),
                expandedIds: new Set(),
              }))
            }
          } catch (err) {
            setCompactState(sessionId, prev => ({
              ...prev,
              error: errorText(err),
              phase: 'select',
              previewId: null,
              preview: null,
            }))
          }
        }

        async function cancelGeneration() {
          const pid = previewId
          setCompactState(sessionId, prev => ({
            ...prev,
            phase: 'select',
            minimized: false,
            previewId: null,
            preview: null,
            error: null,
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
          if (!previewId || committableIds.length === 0 || committing) return
          setCommitting(true)
          setCompactState(sessionId, prev => ({ ...prev, commitError: null }))
          try {
            const res = await ctx.connection.rpc.call('/dsh-slim', 'compactCommit', {
              sessionId,
              previewId,
              selectedGroupIds: committableIds,
            })
            if (!res?.ok) {
              throw new Error(res?.error?.message || '替换失败，请重试')
            }
            setCompactState(sessionId, createEmptyCompactState())
          } catch (err) {
            setCompactState(sessionId, prev => ({ ...prev, commitError: errorText(err) }))
          } finally {
            setCommitting(false)
          }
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

        let headerTitle = '主动压缩 · 选择轮次'
        let headerSubtitle = '点击刻度独立压缩，按住拖动合并为一份摘要；确认前不会改动原有历史。'
        if (phase === 'generating') {
          headerTitle = '正在生成压缩摘要'
          headerSubtitle = '各选区正在独立生成候选摘要；可暂时收起继续聊天，生成完成后再回来确认。'
        } else if (phase === 'preview') {
          headerTitle = '压缩结果预览与确认'
          headerSubtitle = '以下为候选摘要，尚未替换原有历史；可暂时收起继续聊天，或勾选后确认替换。'
        }

        const previewGroups = preview?.groups ?? []
        const succeededGroups = previewGroups.filter(g => g.status === 'success' && !g.stale)
        const checkedGroups = succeededGroups.filter(g => checkedIds.has(g.id))
        const totalSavedSelected = checkedGroups.reduce((sum, g) => sum + (g.savedTokens ?? 0), 0)

        const modalNode = h('div', {
          className: 'slim-cm-backdrop',
          role: 'presentation',
          onClick: e => { if (e.target === e.currentTarget) handleMinimizeOrClose() },
        },
        h('style', null, COMPACT_MODAL_STYLES),
        h('div', {
          className: 'slim-cm-dialog',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': headerTitle,
        },
        h('div', { className: 'slim-cm-header' },
          h('div', null,
            h('h2', { className: 'slim-cm-title' }, headerTitle),
            h('p', { className: 'slim-cm-subtitle' }, headerSubtitle),
          ),
          h('button', {
            type: 'button',
            className: 'slim-cm-close',
            'aria-label': phase === 'select' ? '关闭' : '暂时收起',
            title: phase === 'select' ? '关闭' : '暂时收起（保留当前进度/预览）',
            onClick: handleMinimizeOrClose,
          }, '×'),
        ),
        h('div', { className: 'slim-cm-body' },
          error ? h('div', { className: 'slim-cv-error', role: 'alert' }, error) : null,

          phase === 'select' && loading
            ? h(LoadingLine, { label: '正在读取当前会话轮次…' })
            : null,

          phase === 'select' && !loading && items.length === 0
            ? h(EmptyState, {
                title: '当前还没有可压缩的已完成轮次',
                body: '请先完成至少一轮对话后再使用 /compact 主动压缩。',
              })
            : null,

          phase === 'select' && !loading && items.length > 0
            ? h(React.Fragment, null,
              h('div', { className: 'slim-cm-toolbar' },
                h('div', { className: 'slim-cm-toolbar-group' },
                  h('button', {
                    type: 'button',
                    className: 'slim-cm-btn slim-cm-btn-sm',
                    onClick: () => setTasks([{ id: newTaskId(), startIdx: 0, endIdx: items.length - 1, kind: 'all' }]),
                  }, '一键全选'),
                  h('button', {
                    type: 'button',
                    className: 'slim-cm-btn slim-cm-btn-sm',
                    disabled: tasks.length === 0,
                    onClick: () => setTasks([]),
                  }, '清空选择'),
                  items.length > 14 ? h('button', {
                    type: 'button',
                    className: 'slim-cm-btn slim-cm-btn-sm',
                    onClick: () => setDense(d => !d),
                  }, dense ? '舒适间距' : '紧凑刻度') : null,
                ),
                h('div', { className: 'slim-cm-legend' },
                  h('span', { className: 'slim-cm-legend-item' },
                    h('span', { className: 'slim-cm-legend-tick', 'aria-hidden': 'true' }),
                    '单轮对话',
                  ),
                  h('span', { className: 'slim-cm-legend-item' },
                    h('span', { className: 'slim-cm-legend-tick-summary', 'aria-hidden': 'true' }),
                    '已有摘要',
                  ),
                ),
              ),
              h('div', { className: 'slim-cm-ruler-card' },
                h('div', { className: 'slim-cm-tooltip-slot' },
                  dragState
                    ? h('div', { className: 'slim-cm-tooltip', role: 'status' },
                        h('div', { className: 'slim-cm-tooltip-head' },
                          '正在拖选：' + formatRangeZh(items[dragLo].startTurn, items[dragHi].endTurn),
                          h('span', { className: 'slim-cv-kind', 'data-kind': 'active' },
                            dragLo === dragHi ? '单击独立压缩' : '合并为 1 份摘要'),
                        ),
                      )
                    : hoveredItem
                      ? h('div', { className: 'slim-cm-tooltip' },
                          h('div', { className: 'slim-cm-tooltip-head' },
                            hoveredItem.label,
                            hoveredItem.kind === 'summary'
                              ? h('span', { className: 'slim-cv-kind', 'data-kind': 'active' },
                                  hoveredItem.generation > 1 ? '已有摘要 · 第 ' + hoveredItem.generation + ' 代' : '已有摘要')
                              : hoveredItem.deferred
                                ? h('span', { className: 'slim-cv-kind' }, '延迟一轮 · 含工具记录')
                                : !hoveredItem.coveredByMemory
                                  ? h('span', { className: 'slim-cv-kind' }, '未自动压缩 · 含工具记录')
                                  : h('span', { className: 'slim-cv-kind' }, '已自动压缩'),
                            h('span', { className: 'slim-cm-task-meta' }, '约 ' + formatNumber(hoveredItem.estimatedMainTokens) + ' tokens'),
                          ),
                          hoveredItem.preview
                            ? h('div', { className: 'slim-cm-tooltip-preview' }, hoveredItem.preview)
                            : null,
                        )
                      : h('div', { className: 'slim-cm-tooltip-hint' }, '悬停刻度查看轮次预览 · 单击独立压缩 · 按住拖动合并区间'),
                ),
                h('div', { className: 'slim-cm-ruler-scroll' },
                  h('div', { className: 'slim-cm-ruler-track', role: 'listbox', 'aria-label': '对话轮次刻度尺' },
                    h('div', { className: 'slim-cm-ruler-baseline', 'aria-hidden': 'true' }),
                    items.map((item, idx) => {
                      const assigned = tickAssignment.get(idx)
                      const isDragging = dragState && idx >= dragLo && idx <= dragHi
                      const isSelected = Boolean(assigned)
                      const joinLeft = assigned
                        ? idx > assigned.task.startIdx
                        : isDragging && idx > dragLo
                      const joinRight = assigned
                        ? idx < assigned.task.endIdx
                        : isDragging && idx < dragHi
                      const bandBg = isDragging
                        ? 'color-mix(in srgb, var(--dsw-alias-brand-primary, #3b82f6) 18%, transparent)'
                        : assigned ? assigned.color.tint : 'transparent'
                      const cellStyle = {
                        minWidth: tickWidth + 'px',
                        ...(assigned ? { '--slim-group-accent': assigned.color.accent } : {}),
                      }
                      return h('div', {
                        key: item.id,
                        className: 'slim-cm-tick-cell',
                        style: cellStyle,
                        role: 'option',
                        'aria-selected': isSelected ? 'true' : 'false',
                        'aria-label': item.label + (item.kind === 'summary' ? '（已有摘要）' : ''),
                        'data-kind': item.kind,
                        'data-selected': isSelected ? 'true' : 'false',
                        'data-dragging': isDragging ? 'true' : 'false',
                        'data-index': idx,
                        onMouseEnter: () => setHoveredIdx(idx),
                        onMouseLeave: () => setHoveredIdx(cur => cur === idx ? null : cur),
                        onPointerDown: e => {
                          if (e.button !== 0) return
                          e.preventDefault()
                          setDragState({ anchorIdx: idx, currentIdx: idx })
                        },
                        onPointerEnter: () => {
                          setHoveredIdx(idx)
                          setDragState(prev => prev ? { ...prev, currentIdx: idx } : null)
                        },
                      },
                      (isSelected || isDragging)
                        ? h('div', {
                            className: 'slim-cm-tick-band',
                            style: { background: bandBg },
                            'data-join-left': joinLeft ? 'true' : 'false',
                            'data-join-right': joinRight ? 'true' : 'false',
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
              h('div', { className: 'slim-cm-tasks-section' },
                h('div', { className: 'slim-cm-tasks-head' },
                  h('span', null, describedTasks.length > 0
                    ? '已选压缩任务（将生成 ' + describedTasks.length + ' 份独立摘要）'
                    : '尚未选择任何轮次'),
                  describedTasks.length > 0
                    ? h('span', null, '压缩前预估占用约 ' + formatNumber(totalSelectedTokens) + ' tokens')
                    : null,
                ),
                describedTasks.length > 0
                  ? h('div', { className: 'slim-cm-tasks-list' },
                      describedTasks.map(({ task, color, info }, idx) =>
                        h('span', {
                          key: task.id,
                          className: 'slim-cm-task-chip',
                          style: { '--slim-group-accent': color.accent },
                        },
                        h('span', { className: 'slim-cm-task-dot', 'aria-hidden': 'true' }),
                        h('strong', null, '任务 ' + (idx + 1)),
                        h('span', null, info.rangeLabel),
                        h('span', { className: 'slim-cm-task-meta' }, info.typeLabel + ' · ~' + formatNumber(info.tokens)),
                        h('button', {
                          type: 'button',
                          className: 'slim-cm-task-remove',
                          'aria-label': '移除任务 ' + (idx + 1),
                          onClick: () => setTasks(prev => prev.filter(t => t.id !== task.id)),
                        }, '×')),
                      ),
                    )
                  : null,
              ),
            )
            : null,

          phase === 'generating' && preview
            ? h('div', { className: 'slim-cm-progress-wrap' },
                h('div', { className: 'slim-cm-tasks-head' },
                  h('span', null, '正在生成摘要（已完成 ' + preview.completedCount + ' / ' + preview.totalCount + '）'),
                  h('span', null, Math.round((preview.completedCount / Math.max(1, preview.totalCount)) * 100) + '%'),
                ),
                h('div', { className: 'slim-cm-progress-bar', role: 'progressbar', 'aria-valuenow': preview.completedCount, 'aria-valuemax': preview.totalCount },
                  h('div', {
                    className: 'slim-cm-progress-fill',
                    style: { width: Math.max(6, Math.round((preview.completedCount / Math.max(1, preview.totalCount)) * 100)) + '%' },
                  }),
                ),
                h('div', { className: 'slim-cm-progress-rows' },
                  previewGroups.map(g => {
                    const statusText = g.status === 'running' ? '生成中…'
                      : g.stale ? '已过期：' + (g.staleReason || '历史已变化')
                        : g.status === 'success' ? '已完成（~' + formatNumber(g.afterTokens) + ' tokens）'
                          : g.status === 'failed' ? '失败：' + (g.errorMessage || '未知错误')
                            : g.status === 'cancelled' ? '已取消' : '等待中'
                    const badgeStatus = g.stale ? 'failed' : g.status === 'running' ? 'compressing' : g.status === 'pending' ? 'waiting' : g.status
                    return h('div', { key: g.id, className: 'slim-cm-progress-row' },
                      h('span', null, h('strong', null, g.label), g.stale || g.beforeTokens == null ? ' · 已失效' : ' · 压缩前约 ' + formatNumber(g.beforeTokens) + ' tokens'),
                      h(StatusPill, { status: badgeStatus, t: k => k.startsWith('status.') ? statusText : k }),
                    )
                  }),
                ),
              )
            : null,

          phase === 'preview' && refreshingPreview
            ? h(LoadingLine, { label: '正在校验预览与当前历史的一致性…' })
            : null,

          phase === 'preview' && !refreshingPreview && preview
            ? h(React.Fragment, null,
              commitError ? h('div', { className: 'slim-cv-error', role: 'alert' }, commitError) : null,
              h('div', { className: 'slim-cm-preview-table' },
                h('div', { className: 'slim-cm-preview-head' },
                  h('span', null, '替换'),
                  h('span', null, '轮次'),
                  h('span', { style: { textAlign: 'right' } }, '压缩前(估)'),
                  h('span', { style: { textAlign: 'right' } }, '压缩后(估)'),
                  h('span', { style: { textAlign: 'right' } }, '节省'),
                  h('span', null),
                ),
                previewGroups.map(g => {
                  const isSuccess = g.status === 'success' && !g.stale
                  const isChecked = isSuccess && checkedIds.has(g.id)
                  const isExpanded = expandedIds.has(g.id)
                  let deltaText = '—'
                  let deltaTone = 'saved'
                  if (g.stale) {
                    deltaText = '已过期'
                    deltaTone = 'error'
                  } else if (!isSuccess) {
                    deltaText = '失败'
                    deltaTone = 'error'
                  } else if (g.savedTokens > 0) {
                    deltaText = g.savedPercent + '%'
                    deltaTone = 'saved'
                  } else if (g.savedTokens === 0) {
                    deltaText = '0%'
                    deltaTone = 'warn'
                  } else {
                    deltaText = g.savedPercent + '%'
                    deltaTone = 'warn'
                  }
                  const scopeBadge = g.stale ? null : (g.isRecompact ? '二次压缩' : g.mode === 'full' ? '全量' : null)
                  const beforeDetails = Array.isArray(g.beforeDetails) ? g.beforeDetails : []
                  const totalDetailChars = beforeDetails.reduce((sum, d) => sum + (d.chars || d.content?.length || 0), 0)
                  return h('div', { key: g.id, className: 'slim-cm-preview-row' },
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
                      disabled: !isSuccess,
                      'aria-label': '替换 ' + g.label,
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
                        h('strong', null, '第 ' + g.label + ' 轮'),
                        g.stale ? h('span', { className: 'slim-cm-badge', 'data-tone': 'error' }, '已过期') : null,
                        scopeBadge ? h('span', { className: 'slim-cm-badge' }, scopeBadge) : null,
                      ),
                      g.stale
                        ? h('div', { className: 'slim-cm-row-sub', 'data-tone': 'error' }, g.staleReason || '历史已变化，无法替换')
                        : !isSuccess
                          ? h('div', { className: 'slim-cm-row-sub', 'data-tone': 'error' }, g.errorMessage || '压缩失败')
                          : g.uncheckedReason
                            ? h('div', { className: 'slim-cm-row-sub', 'data-tone': 'warn' }, g.uncheckedReason)
                            : null,
                    ),
                    h('span', { className: 'slim-cm-num' }, g.stale || g.beforeTokens == null ? '—' : '~' + formatNumber(g.beforeTokens)),
                    h('span', { className: 'slim-cm-num' }, isSuccess ? '~' + formatNumber(g.afterTokens) : '—'),
                    h('span', { className: 'slim-cm-delta', 'data-tone': deltaTone }, deltaText),
                    h('span', { style: { display: 'inline-flex', justifyContent: 'center', transform: isExpanded ? 'rotate(180deg)' : 'none', transition: 'transform 120ms ease' } }, h(Chevron))),
                    isExpanded
                      ? g.stale
                        ? h('div', { className: 'slim-cm-diff' },
                            h('div', { className: 'slim-cm-diff-pane' },
                              h('div', { className: 'slim-cm-diff-pane-head' },
                                h('span', null, '第 ' + g.label + ' 轮 · 候选已失效'),
                                h('span', { className: 'slim-cm-badge', 'data-tone': 'error' }, '已清除失效内容'),
                              ),
                              h('div', { className: 'slim-cm-diff-content' },
                                (g.staleReason || '原始历史已撤回或修改，原候选摘要及工作记录已清除。')
                                + ' 请放弃本条或重新运行 /compact 选择当前有效轮次。',
                              ),
                            ),
                          )
                        : h('div', { className: 'slim-cm-diff' },
                            h('div', { className: 'slim-cm-diff-grid' },
                              h('div', { className: 'slim-cm-diff-pane' },
                                h('div', { className: 'slim-cm-diff-pane-head' },
                                  h('span', null, g.isRecompact ? '旧摘要原文' : '压缩前内容'),
                                  h('span', null,
                                    '主请求约 ' + formatNumber(g.beforeTokens) + ' tokens'
                                    + (g.inputChars > 0 ? ' · 压缩输入 ' + formatNumber(g.inputChars) + ' 字符' : ''),
                                  ),
                                ),
                                h('div', { className: 'slim-cm-diff-content' },
                                  h('div', null, g.beforeContent || '（无内容）'),
                                  beforeDetails.length > 0
                                    ? h('details', { className: 'slim-cm-details' },
                                        h('summary', null, '展开查看实际送入压缩模型的完整工作记录（含工具调用与结果，共 ' + formatNumber(totalDetailChars) + ' 字符）'),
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
                                  h('span', null, '新生成摘要'),
                                  h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 8 } },
                                    isSuccess ? '约 ' + formatNumber(g.afterTokens) + ' tokens' : '未生成',
                                    isSuccess && g.afterContent ? h(CopyButton, { text: g.afterContent, t }) : null,
                                  ),
                                ),
                                h('div', { className: 'slim-cm-diff-content' },
                                  isSuccess ? g.afterContent : (g.errorMessage || '本次压缩失败，未生成新摘要。')),
                              ),
                            ),
                          )
                      : null,
                  )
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
                    ? '已选 ' + describedTasks.length + ' 项任务 · 压缩前约 ' + formatNumber(totalSelectedTokens) + ' tokens（估算）'
                    : '请选择至少一个刻度或拖动选择区间',
                ),
                h('div', { className: 'slim-cm-footer-actions' },
                  h('button', { type: 'button', className: 'slim-cm-btn', onClick: handleMinimizeOrClose }, '取消'),
                  h('button', {
                    type: 'button',
                    className: 'slim-cm-btn slim-cm-btn-primary',
                    disabled: loading || describedTasks.length === 0,
                    onClick: () => void startGeneration(),
                  }, '开始压缩'),
                ),
              )
            : phase === 'generating'
              ? h(React.Fragment, null,
                  h('div', { className: 'slim-cm-footer-info' }, '正在调用压缩模型，尚未改动原有历史'),
                  h('div', { className: 'slim-cm-footer-actions' },
                    h('button', { type: 'button', className: 'slim-cm-btn', onClick: handleMinimizeOrClose }, '暂时收起'),
                    h('button', { type: 'button', className: 'slim-cm-btn slim-cm-btn-danger', onClick: () => void cancelGeneration() }, '取消生成'),
                  ),
                )
              : h(React.Fragment, null,
                  h('div', { className: 'slim-cm-footer-info' },
                    refreshingPreview
                      ? '正在校验当前历史，请稍候…'
                      : checkedGroups.length > 0
                        ? '已勾选 ' + checkedGroups.length + ' / ' + succeededGroups.length + ' 项 · '
                          + (totalSavedSelected >= 0
                            ? '预计释放约 ' + formatNumber(totalSavedSelected) + ' tokens'
                            : '预计增加约 ' + formatNumber(Math.abs(totalSavedSelected)) + ' tokens')
                        : '未勾选任何替换项（可暂时收起、勾选或全部放弃）',
                  ),
                  h('div', { className: 'slim-cm-footer-actions' },
                    h('button', {
                      type: 'button',
                      className: 'slim-cm-btn',
                      disabled: committing,
                      onClick: handleMinimizeOrClose,
                    }, '暂时收起'),
                    h('button', {
                      type: 'button',
                      className: 'slim-cm-btn slim-cm-btn-danger',
                      disabled: committing,
                      onClick: handleDiscardAll,
                    }, '全部放弃'),
                    h('button', {
                      type: 'button',
                      className: 'slim-cm-btn slim-cm-btn-primary',
                      disabled: refreshingPreview || checkedGroups.length === 0 || committing,
                      onClick: () => void confirmCommit(),
                    }, committing ? '正在替换…' : '替换已勾选内容'),
                  ),
                ),
        )))

        return createPortal && typeof document !== 'undefined' && document.body
          ? createPortal(modalNode, document.body)
          : modalNode
      }

      function CompactDialogOverlay({ sessionId, useProjection }) {
        const preset = useProjection('agentPreset')
        React.useEffect(() => {
          if (!sessionId) return undefined
          sessionPresets.set(sessionId, preset)
          return () => {
            if (sessionPresets.get(sessionId) === preset) sessionPresets.delete(sessionId)
          }
        }, [sessionId, preset])

        const compactState = useCompactSessionState(sessionId)

        // Poll generating jobs in the background even when minimized so the dock pill updates automatically.
        React.useEffect(() => {
          if (!sessionId || compactState.phase !== 'generating' || !compactState.previewId) return undefined
          const pid = compactState.previewId
          let stopped = false
          let timer = null

          async function poll() {
            try {
              const pr = await ctx.connection.rpc.call('/dsh-slim', 'compactProgress', {
                sessionId,
                previewId: pid,
              })
              if (stopped) return
              if (!pr?.ok) {
                setCompactState(sessionId, prev => prev.previewId === pid
                  ? { ...prev, phase: 'select', minimized: false, previewId: null, preview: null, error: pr?.error?.message || '读取压缩进度失败' }
                  : prev)
                return
              }
              const snapshot = pr.value
              if (snapshot.status !== 'running') {
                if (snapshot.status === 'cancelled') {
                  setCompactState(sessionId, prev => prev.previewId === pid
                    ? { ...prev, phase: 'select', minimized: false, previewId: null, preview: null }
                    : prev)
                } else {
                  setCompactState(sessionId, prev => prev.previewId === pid
                    ? {
                        ...prev,
                        phase: 'preview',
                        preview: snapshot,
                        refreshingPreview: false,
                        checkedIds: syncCheckedFromPreview(prev.checkedIds, prev.userToggledIds, snapshot),
                        expandedIds: pruneExpandedFromPreview(prev.expandedIds, snapshot),
                      }
                    : prev)
                }
                return
              }
              setCompactState(sessionId, prev => prev.previewId === pid ? { ...prev, preview: snapshot } : prev)
            } catch (err) {
              if (!stopped) {
                setCompactState(sessionId, prev => prev.previewId === pid
                  ? { ...prev, phase: 'select', minimized: false, previewId: null, preview: null, error: errorText(err) }
                  : prev)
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
        }, [sessionId, compactState.phase, compactState.previewId])

        if (!compactState.open || !isSlimPreset(preset)) return null
        return h(CompactDialogModal, { sessionId, compactState })
      }

      function CompactDockIndicator({ sessionId, useProjection }) {
        const preset = useProjection('agentPreset')
        const compactState = useCompactSessionState(sessionId)
        if (!isSlimPreset(preset)) return null
        if (compactState.open || !compactState.minimized || !compactState.previewId) return null
        if (compactState.phase !== 'generating' && compactState.phase !== 'preview') return null

        const preview = compactState.preview
        const isGenerating = compactState.phase === 'generating'
        const label = isGenerating
          ? '主动压缩生成中（' + (preview?.completedCount ?? 0) + '/' + (preview?.totalCount ?? 0) + '）'
          : '主动压缩预览待确认（' + (preview?.succeededCount ?? 0) + ' 项可用）'

        return h('span', { className: 'slim-cm-dock-pill', role: 'status' },
          h('style', null, COMPACT_DOCK_STYLES),
          h('span', { className: 'slim-cm-dock-text' }, label),
          h('button', {
            type: 'button',
            className: 'slim-cm-dock-btn',
            onClick: () => openCompactDialog(sessionId),
          }, isGenerating ? '查看进度' : '恢复预览'),
          h('button', {
            type: 'button',
            className: 'slim-cm-dock-btn slim-cm-dock-btn-ghost',
            onClick: () => discardCompactDialog(sessionId),
          }, isGenerating ? '取消生成' : '放弃'),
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

        React.useEffect(() => {
          setState({ sessionId, loading: true, error: null, overview: null, current: null, compaction: null, compactions: [], records: [] })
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

        function recordTitle(record) {
          if (recordKind(record) === 'active' && Number.isInteger(record.startTurn) && Number.isInteger(record.endTurn) && record.startTurn !== record.endTurn) {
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
          const bodyId = 'slim-cv-record-' + key.replace(/[^a-zA-Z0-9_-]/g, '-')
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
                h('span', { className: 'slim-cv-turn' }, recordTitle(record)),
                h(KindBadge, { kind, t }),
                isActive && record.status === 'success' && typeof record.isCurrentActive === 'boolean'
                  ? h('span', { className: 'slim-cv-kind', 'data-state': record.isCurrentActive ? 'current' : 'historical' },
                      t(record.isCurrentActive ? 'kind.currentActive' : 'kind.historicalActive'))
                  : null,
                isActive && record.generation > 1
                  ? h('span', { className: 'slim-cv-kind' }, t('compaction.generation', { gen: record.generation }))
                  : null,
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

    return {
      name: 'dsh-slim-client',
      inject: ['locale', 'slots', 'connection'],
      apply,
      _testing: { toggleSingleTick, applyDragRange },
    }
  },
})
