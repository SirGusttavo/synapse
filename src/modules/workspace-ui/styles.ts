export const WORKSPACE_UI_CSS = `
:root {
  --bg-canvas: #0b0e14;
  --bg-surface: #111621;
  --bg-elevated: #171e2c;
  --bg-hover: #1e2738;
  --bg-input: #0e131d;
  --border-subtle: rgba(148, 163, 184, 0.14);
  --border-strong: rgba(148, 163, 184, 0.28);
  --text-primary: #eef2f7;
  --text-secondary: #94a3b8;
  --text-muted: #64748b;

  /* Semantic roles aligned to Stage 1 visual guidelines */
  --role-orchestrate: #818cf8;
  --role-orchestrate-bg: rgba(129, 140, 248, 0.12);
  --role-active: #34d399;
  --role-active-bg: rgba(52, 211, 153, 0.12);
  --role-govern: #f59e0b;
  --role-govern-bg: rgba(245, 158, 11, 0.14);
  --role-danger: #f87171;
  --role-danger-bg: rgba(248, 113, 113, 0.14);
  --role-infra: #38bdf8;
  --role-infra-bg: rgba(56, 189, 248, 0.12);

  --font-sans: "Inter", "Segoe UI Variable", "Segoe UI", system-ui, -apple-system, sans-serif;
  --font-mono: "JetBrains Mono", "Cascadia Code", "Fira Code", ui-monospace, monospace;
  --radius-sm: 6px;
  --radius-md: 10px;
  --radius-lg: 14px;
  --shadow-elevated: 0 12px 36px rgba(0, 0, 0, 0.42);
}

[data-theme="light"] {
  --bg-canvas: #f7f8fa;
  --bg-surface: #ffffff;
  --bg-elevated: #f1f4f8;
  --bg-hover: #e6ebf2;
  --bg-input: #ffffff;
  --border-subtle: rgba(15, 23, 42, 0.1);
  --border-strong: rgba(15, 23, 42, 0.22);
  --text-primary: #0f172a;
  --text-secondary: #475569;
  --text-muted: #64748b;

  --role-orchestrate: #4f46e5;
  --role-orchestrate-bg: rgba(79, 70, 229, 0.1);
  --role-active: #059669;
  --role-active-bg: rgba(5, 150, 105, 0.1);
  --role-govern: #d97706;
  --role-govern-bg: rgba(217, 119, 6, 0.12);
  --role-danger: #dc2626;
  --role-danger-bg: rgba(220, 38, 38, 0.1);
  --role-infra: #0284c7;
  --role-infra-bg: rgba(2, 132, 199, 0.1);
  --shadow-elevated: 0 12px 32px rgba(15, 23, 42, 0.12);
}

*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  height: 100%;
  background: var(--bg-canvas);
  color: var(--text-primary);
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}

.mono { font-family: var(--font-mono); font-size: 12.5px; }
.muted { color: var(--text-secondary); }
.subtle { color: var(--text-muted); }

/* App Shell */
.app-shell {
  display: grid;
  grid-template-columns: 248px 1fr;
  grid-template-rows: 58px 1fr 38px;
  grid-template-areas:
    "sidebar header"
    "sidebar main"
    "sidebar statusbar";
  height: 100vh;
  overflow: hidden;
}

.sidebar {
  grid-area: sidebar;
  background: var(--bg-surface);
  border-right: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
  padding: 16px 12px;
  gap: 14px;
  overflow-y: auto;
}

.brand {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 4px 8px 8px;
}

.brand-mark {
  width: 30px;
  height: 30px;
  border-radius: 8px;
  background: linear-gradient(135deg, rgba(129, 140, 248, 0.22), rgba(52, 211, 153, 0.18));
  border: 1px solid var(--border-strong);
  display: grid;
  place-items: center;
  color: var(--role-orchestrate);
}

.brand-title {
  font-weight: 700;
  font-size: 15px;
  letter-spacing: 0.08em;
}

.brand-sub {
  font-size: 11px;
  color: var(--text-muted);
  letter-spacing: 0.02em;
}

.project-switcher {
  padding: 0 4px;
}
.project-switcher label {
  display: block;
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--text-muted);
  margin-bottom: 6px;
  padding-left: 4px;
}

.nav-section {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.nav-group-label {
  font-size: 10.5px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--text-muted);
  padding: 10px 10px 4px;
}

.nav-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  background: transparent;
  border: 1px solid transparent;
  color: var(--text-secondary);
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  cursor: pointer;
  font: inherit;
  font-weight: 500;
  text-align: left;
  transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
}

.nav-item:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.nav-item.active {
  background: var(--role-orchestrate-bg);
  color: var(--text-primary);
  border-color: rgba(129, 140, 248, 0.35);
}

.nav-item-left {
  display: flex;
  align-items: center;
  gap: 10px;
}

.nav-badge {
  font-family: var(--font-mono);
  font-size: 11px;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--role-govern-bg);
  color: var(--role-govern);
  border: 1px solid rgba(245, 158, 11, 0.35);
}

.sidebar-footer {
  margin-top: auto;
  padding-top: 10px;
  border-top: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

/* Header */
.topbar {
  grid-area: header;
  background: var(--bg-surface);
  border-bottom: 1px solid var(--border-subtle);
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 24px;
  gap: 16px;
}

.topbar-left {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.topbar-title {
  font-size: 15px;
  font-weight: 600;
  margin: 0;
  white-space: nowrap;
}

.topbar-right {
  display: flex;
  align-items: center;
  gap: 10px;
}

.cmd-trigger {
  display: flex;
  align-items: center;
  gap: 10px;
  background: var(--bg-input);
  border: 1px solid var(--border-subtle);
  color: var(--text-secondary);
  padding: 6px 12px;
  border-radius: var(--radius-sm);
  cursor: pointer;
  min-width: 240px;
  justify-content: space-between;
  font: inherit;
  transition: border-color 120ms ease;
}
.cmd-trigger:hover { border-color: var(--border-strong); color: var(--text-primary); }

.kbd {
  font-family: var(--font-mono);
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  color: var(--text-muted);
}

/* Main Content */
.main-content {
  grid-area: main;
  overflow-y: auto;
  padding: 24px;
}

.view-container {
  max-width: 1360px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.view-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}
.view-header h2 {
  margin: 0 0 4px;
  font-size: 20px;
  font-weight: 600;
  letter-spacing: -0.01em;
}
.view-header p { margin: 0; color: var(--text-secondary); font-size: 13.5px; }

/* Statusbar (Execution Observability) */
.statusbar {
  grid-area: statusbar;
  background: var(--bg-surface);
  border-top: 1px solid var(--border-subtle);
  padding: 0 20px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  font-size: 12px;
  color: var(--text-secondary);
}

.status-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  display: inline-block;
  margin-right: 6px;
}
.status-dot.online { background: var(--role-active); box-shadow: 0 0 8px rgba(52, 211, 153, 0.6); }
.status-dot.offline { background: var(--role-danger); }
.status-dot.warn { background: var(--role-govern); }

/* Cards & Grids */
.grid-kpi {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(185px, 1fr));
  gap: 14px;
}

.grid-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
}

.grid-3 {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 14px;
}

.grid-dual-ledger {
  display: grid;
  grid-template-columns: minmax(0, 1.45fr) minmax(320px, 1fr);
  gap: 18px;
  align-items: start;
}

.card {
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  padding: 16px 18px;
}

.card-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}
.card-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  letter-spacing: 0.01em;
}

.kpi-card {
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.kpi-label {
  font-size: 11.5px;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--text-muted);
}
.kpi-value {
  font-size: 26px;
  font-weight: 700;
  font-family: var(--font-mono);
  line-height: 1.1;
}
.kpi-sub { font-size: 12px; color: var(--text-secondary); }

/* Badges */
.badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-elevated);
  color: var(--text-secondary);
  white-space: nowrap;
}
.badge.active, .badge.completed, .badge.ok {
  color: var(--role-active);
  background: var(--role-active-bg);
  border-color: rgba(52, 211, 153, 0.35);
}
.badge.orchestrate, .badge.ready, .badge.planning, .badge.running {
  color: var(--role-orchestrate);
  background: var(--role-orchestrate-bg);
  border-color: rgba(129, 140, 248, 0.35);
}
.badge.warn, .badge.paused, .badge.waiting_approval, .badge.pending {
  color: var(--role-govern);
  background: var(--role-govern-bg);
  border-color: rgba(245, 158, 11, 0.35);
}
.badge.danger, .badge.blocked, .badge.failed, .badge.denied, .badge.critical {
  color: var(--role-danger);
  background: var(--role-danger-bg);
  border-color: rgba(248, 113, 113, 0.35);
}
.badge.infra {
  color: var(--role-infra);
  background: var(--role-infra-bg);
  border-color: rgba(56, 189, 248, 0.35);
}

/* Inputs & Buttons */
input[type="text"], input[type="password"], input[type="url"], input[type="number"], select, textarea {
  background: var(--bg-input);
  border: 1px solid var(--border-subtle);
  color: var(--text-primary);
  border-radius: var(--radius-sm);
  padding: 8px 10px;
  font: inherit;
  width: 100%;
  outline: none;
  transition: border-color 120ms ease;
}
input:focus, select:focus, textarea:focus { border-color: var(--role-orchestrate); }
textarea { resize: vertical; min-height: 76px; }

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 7px 13px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-strong);
  background: var(--bg-elevated);
  color: var(--text-primary);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 120ms ease, border-color 120ms ease, opacity 120ms ease;
}
.btn:hover:not(:disabled) { background: var(--bg-hover); }
.btn:disabled { opacity: 0.45; cursor: not-allowed; }
.btn-primary {
  background: var(--role-orchestrate);
  border-color: var(--role-orchestrate);
  color: #0b0e14;
  font-weight: 600;
}
[data-theme="light"] .btn-primary {
  color: #ffffff;
}
.btn-primary:hover:not(:disabled) { opacity: 0.92; background: var(--role-orchestrate); }
.btn-success {
  background: var(--role-active-bg);
  border-color: rgba(52, 211, 153, 0.45);
  color: var(--role-active);
}
.btn-warn {
  background: var(--role-govern-bg);
  border-color: rgba(245, 158, 11, 0.45);
  color: var(--role-govern);
}
.btn-danger {
  background: var(--role-danger-bg);
  border-color: rgba(248, 113, 113, 0.45);
  color: var(--role-danger);
}
.btn-sm { padding: 4px 9px; font-size: 12px; }

.row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.stack { display: flex; flex-direction: column; gap: 12px; }
.form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.field { display: flex; flex-direction: column; gap: 5px; }
.field label { font-size: 12px; color: var(--text-secondary); font-weight: 500; }

/* Tables & Lists */
.list-item {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-elevated);
}
.list-item.clickable { cursor: pointer; }
.list-item.clickable:hover { border-color: var(--border-strong); background: var(--bg-hover); }

/* Kanban Board */
.kanban-board {
  display: grid;
  grid-template-columns: repeat(5, minmax(210px, 1fr));
  gap: 12px;
  overflow-x: auto;
  padding-bottom: 6px;
}
.kanban-col {
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 240px;
}
.kanban-col-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--text-secondary);
  padding: 2px 4px;
}

/* DAG SVG Container */
.dag-wrapper {
  overflow-x: auto;
  background: var(--bg-canvas);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  padding: 12px;
}
.dag-node { cursor: pointer; }
.dag-node rect { transition: stroke-width 120ms ease; }
.dag-node:hover rect { stroke-width: 2.2; }

/* Budget progress bar */
.progress-track {
  height: 8px;
  border-radius: 999px;
  background: var(--bg-canvas);
  border: 1px solid var(--border-subtle);
  overflow: hidden;
}
.progress-fill {
  height: 100%;
  background: linear-gradient(90deg, var(--role-orchestrate), var(--role-active));
}

/* Alerts & Empty States */
.alert {
  padding: 12px 14px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-elevated);
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.alert.warning { border-color: rgba(245, 158, 11, 0.4); background: var(--role-govern-bg); }
.alert.error { border-color: rgba(248, 113, 113, 0.4); background: var(--role-danger-bg); }
.alert.info { border-color: rgba(56, 189, 248, 0.35); background: var(--role-infra-bg); }

.empty-state {
  text-align: center;
  padding: 36px 24px;
  border: 1px dashed var(--border-strong);
  border-radius: var(--radius-md);
  background: var(--bg-surface);
}
.empty-state h3 { margin: 0 0 6px; font-size: 16px; }
.empty-state p { margin: 0 0 16px; color: var(--text-secondary); max-width: 480px; margin-inline: auto; }

/* Modals (Command Center & Forms) */
.modal-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(5, 8, 14, 0.72);
  backdrop-filter: blur(4px);
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 64px 16px 24px;
  z-index: 1000;
}
.modal-backdrop.hidden { display: none; }
.modal-panel {
  width: 100%;
  max-width: 720px;
  max-height: calc(100vh - 96px);
  overflow-y: auto;
  background: var(--bg-surface);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-elevated);
  padding: 20px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.toast-stack {
  position: fixed;
  right: 20px;
  bottom: 52px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  z-index: 1100;
}
.toast {
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  padding: 10px 14px;
  box-shadow: var(--shadow-elevated);
  font-size: 13px;
  max-width: 380px;
}
.toast.ok { border-left: 3px solid var(--role-active); }
.toast.err { border-left: 3px solid var(--role-danger); }

.tabs {
  display: flex;
  gap: 6px;
  border-bottom: 1px solid var(--border-subtle);
  padding-bottom: 8px;
}
.tab-btn {
  background: transparent;
  border: 1px solid transparent;
  color: var(--text-secondary);
  padding: 6px 12px;
  border-radius: var(--radius-sm);
  cursor: pointer;
  font: inherit;
  font-weight: 500;
}
.tab-btn.active {
  background: var(--bg-elevated);
  border-color: var(--border-strong);
  color: var(--text-primary);
}

.pre-box {
  background: var(--bg-canvas);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  padding: 12px;
  font-family: var(--font-mono);
  font-size: 12px;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 300px;
  overflow-y: auto;
}

@media (max-width: 960px) {
  .app-shell {
    grid-template-columns: 1fr;
    grid-template-rows: 58px auto 1fr 38px;
    grid-template-areas: "header" "sidebar" "main" "statusbar";
  }
  .sidebar { border-right: none; border-bottom: 1px solid var(--border-subtle); max-height: 220px; }
  .grid-2, .grid-dual-ledger, .form-grid { grid-template-columns: 1fr; }
  .cmd-trigger { min-width: 140px; }
}
`;
