import type { UiAssetResolver } from "../local-api/index.js";
import { API_CLIENT_JS } from "./api-client.js";
import { APP_SCRIPT_JS } from "./app-script.js";
import { WORKSPACE_UI_CSS } from "./styles.js";
import { VIEWS_OPS_JS } from "./views-ops.js";
import { VIEWS_STAGE4_JS } from "./views-stage4.js";
import { VIEWS_STAGE5_JS } from "./views-stage5.js";
import { VIEWS_STAGE6_JS } from "./views-stage6.js";
import { VIEWS_WORK_JS } from "./views-work.js";

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

export function renderWorkspaceIndexHtml(csrfToken: string): string {
  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="synapse-csrf" content="${escapeAttr(csrfToken)}" />
  <title>SYNAPSE — Autonomous AI Workspace</title>
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23818cf8' stroke-width='2'%3E%3Cpolygon points='12 2 22 8.5 22 15.5 12 22 2 15.5 2 8.5 12 2'/%3E%3Ccircle cx='12' cy='12' r='3'/%3E%3C/svg%3E" />
  <link rel="stylesheet" href="/assets/styles.css" />
</head>
<body>
  <div class="app-shell">
    <aside class="sidebar" aria-label="Primary navigation">
      <div class="brand">
        <div class="brand-mark" id="brand-mark" aria-hidden="true"></div>
        <div>
          <div class="brand-title">SYNAPSE</div>
          <div class="brand-sub">Autonomous AI Workspace</div>
        </div>
      </div>

      <div class="project-switcher">
        <label for="global-project-select">Project Scope</label>
        <select id="global-project-select" aria-label="Filter by project">
          <option value="">All Projects</option>
        </select>
      </div>

      <nav class="nav-section" id="sidebar-nav" aria-label="Workspace areas"></nav>

      <div class="sidebar-footer">
        <button type="button" class="btn btn-sm" id="theme-toggle-btn">Light Mode</button>
        <div class="subtle mono" style="font-size:11px;text-align:center;">127.0.0.1 · Local-First</div>
      </div>
    </aside>

    <header class="topbar">
      <div class="topbar-left">
        <h1 class="topbar-title" id="topbar-view-title">Overview</h1>
      </div>
      <div class="topbar-right">
        <button type="button" class="cmd-trigger" id="open-cmd-btn" aria-label="Open Global Command Center">
          <span class="row" style="gap:8px;"><span id="cmd-trigger-icon" aria-hidden="true"></span><span>Command Center — ask or plan...</span></span>
          <span class="kbd">Ctrl+K</span>
        </button>
      </div>
    </header>

    <main class="main-content" id="main-content" tabindex="-1"></main>

    <footer class="statusbar" role="status" aria-live="polite">
      <div class="row" style="gap:6px;">
        <span class="status-dot offline" id="sse-status-dot"></span>
        <span id="sse-status-label">Connecting...</span>
      </div>
      <div class="mono" id="statusbar-progress" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">Idle — awaiting work execution</div>
    </footer>
  </div>

  <div class="modal-backdrop hidden" id="command-modal" role="dialog" aria-modal="true" aria-labelledby="cmd-modal-title">
    <div class="modal-panel">
      <div class="row" style="justify-content:space-between;">
        <div>
          <h3 id="cmd-modal-title" style="margin:0;font-size:16px;">Global Command Center</h3>
          <div class="muted" style="font-size:12.5px;">Translate natural language into a grounded status answer or an approval-gated WorkPlan proposal.</div>
        </div>
        <button type="button" class="btn btn-sm" id="close-cmd-btn">Esc</button>
      </div>

      <form id="cmd-analyze-form" class="row" style="flex-wrap:nowrap;">
        <input id="cmd-prompt-input" type="text" placeholder="Describe an objective, ask project status, or request a structured plan..." autocomplete="off" />
        <button type="submit" class="btn btn-primary">Analyze</button>
      </form>

      <div id="cmd-analysis-result"></div>
    </div>
  </div>

  <div class="toast-stack" id="toast-stack" aria-live="polite"></div>

  <script type="module" src="/assets/app.js"></script>
</body>
</html>`;
}

export function createWorkspaceUiResolver(): UiAssetResolver {
  return (pathname: string, csrfToken: string) => {
    if (pathname === "/" || pathname === "/index.html") {
      return {
        contentType: "text/html; charset=utf-8",
        body: renderWorkspaceIndexHtml(csrfToken),
        isHtml: true,
      };
    }
    if (pathname === "/assets/styles.css") {
      return {
        contentType: "text/css; charset=utf-8",
        body: WORKSPACE_UI_CSS,
      };
    }
    if (pathname === "/assets/api.js") {
      return {
        contentType: "application/javascript; charset=utf-8",
        body: API_CLIENT_JS,
      };
    }
    if (pathname === "/assets/views-work.js") {
      return {
        contentType: "application/javascript; charset=utf-8",
        body: VIEWS_WORK_JS,
      };
    }
    if (pathname === "/assets/views-ops.js") {
      return {
        contentType: "application/javascript; charset=utf-8",
        body: VIEWS_OPS_JS,
      };
    }
    if (pathname === "/assets/views-stage4.js") {
      return {
        contentType: "application/javascript; charset=utf-8",
        body: VIEWS_STAGE4_JS,
      };
    }
    if (pathname === "/assets/views-stage5.js") {
      return {
        contentType: "application/javascript; charset=utf-8",
        body: VIEWS_STAGE5_JS,
      };
    }
    if (pathname === "/assets/views-stage6.js") {
      return {
        contentType: "application/javascript; charset=utf-8",
        body: VIEWS_STAGE6_JS,
      };
    }
    if (pathname === "/assets/app.js") {
      return {
        contentType: "application/javascript; charset=utf-8",
        body: APP_SCRIPT_JS,
      };
    }
    return null;
  };
}
