export const APP_SCRIPT_JS = `
import { apiRequest, connectSse, esc, fmtTime, ICONS, statusClass, toast } from "/assets/api.js";
import { renderPlannerView, renderWorkspaceView } from "/assets/views-work.js";
import {
  renderActivityView,
  renderMemoryView,
  renderOverviewView,
  renderProjectsView,
  renderProvidersView,
  renderSettingsView,
} from "/assets/views-ops.js";
import {
  renderAutonomyView,
  renderBriefingView,
  renderKnowledgeView,
  renderLearningView,
} from "/assets/views-stage4.js";
import {
  renderAudioStudioView,
  renderComputerUseView,
  renderIntelligenceView,
  renderSystemDiagnosticsView,
} from "/assets/views-stage5.js";
import { renderWorkOrdersView } from "/assets/views-stage6.js";

const NAV_GROUPS = [
  {
    label: "Workspace",
    items: [
      { id: "overview", label: "Overview", icon: ICONS.overview },
      { id: "projects", label: "Projects", icon: ICONS.projects },
      { id: "workorders", label: "Work Orders", icon: ICONS.workorders },
      { id: "workspace", label: "Workspace", icon: ICONS.workspace },
      { id: "planner", label: "Task Planner", icon: ICONS.planner },
      { id: "memory", label: "Memory Center", icon: ICONS.memory },
    ],
  },
  {
    label: "Autonomy & Knowledge",
    items: [
      { id: "autonomy", label: "Autonomy & Ops", icon: ICONS.autonomy },
      { id: "intelligence", label: "Intelligence Center", icon: ICONS.intelligence },
      { id: "knowledge", label: "Research & Knowledge", icon: ICONS.knowledge },
      { id: "media", label: "Audio & Video Studio", icon: ICONS.media },
      { id: "learning", label: "Learning Center", icon: ICONS.learning },
      { id: "briefing", label: "Daily Briefing", icon: ICONS.briefing },
    ],
  },
  {
    label: "Governance & System",
    items: [
      { id: "computer-use", label: "Computer Use", icon: ICONS.computer },
      { id: "activity", label: "Activity & Audit", icon: ICONS.activity },
      { id: "providers", label: "Providers", icon: ICONS.providers },
      { id: "system", label: "System & Goals", icon: ICONS.diagnostics },
      { id: "settings", label: "Settings & Vault", icon: ICONS.settings },
    ],
  },
];

const NAV_ITEMS = NAV_GROUPS.flatMap((g) => g.items);

const VIEW_RENDERERS = {
  overview: renderOverviewView,
  projects: renderProjectsView,
  workorders: renderWorkOrdersView,
  workspace: renderWorkspaceView,
  planner: renderPlannerView,
  memory: renderMemoryView,
  autonomy: renderAutonomyView,
  intelligence: renderIntelligenceView,
  knowledge: renderKnowledgeView,
  media: renderAudioStudioView,
  learning: renderLearningView,
  briefing: renderBriefingView,
  "computer-use": renderComputerUseView,
  activity: renderActivityView,
  providers: renderProvidersView,
  system: renderSystemDiagnosticsView,
  settings: renderSettingsView,
};

const state = {
  route: "overview",
  selectedProjectId: "",
  selectedWorkId: null,
  selectedWorkOrderId: null,
  workOrderStatusFilter: "ALL",
  selectedTaskId: null,
  plannerTab: "dag",
  workspaceMode: "list",
  workspaceStatusFilter: "ALL",
  projects: [],
  pendingApprovalsCount: 0,
  unreadNotificationsCount: 0,
  theme: localStorage.getItem("synapse-theme") || "dark",
  sseOnline: false,
  lastProgressText: "Idle — awaiting work execution",
  commandAnalysis: null,
};

let refreshTimer = null;
let renderSeq = 0;

function applyTheme(theme) {
  state.theme = theme === "light" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", state.theme);
  localStorage.setItem("synapse-theme", state.theme);
  const btn = document.getElementById("theme-toggle-btn");
  if (btn) btn.textContent = state.theme === "dark" ? "Light Mode" : "Dark Mode";
}

function parseRouteFromHash() {
  const raw = (window.location.hash || "#overview").replace(/^#/, "").trim().toLowerCase();
  return VIEW_RENDERERS[raw] ? raw : "overview";
}

function renderSidebarNav() {
  const navEl = document.getElementById("sidebar-nav");
  if (!navEl) return;
  navEl.innerHTML = NAV_GROUPS.map((group) => {
    const groupItems = group.items.map((item) => {
      const isActive = item.id === state.route;
      let badge = "";
      if (item.id === "activity" && state.pendingApprovalsCount > 0) {
        badge = '<span class="nav-badge">' + state.pendingApprovalsCount + "</span>";
      } else if (item.id === "briefing" && state.unreadNotificationsCount > 0) {
        badge = '<span class="nav-badge">' + state.unreadNotificationsCount + "</span>";
      }
      return (
        '<button class="nav-item' + (isActive ? " active" : "") + '" data-nav="' + item.id + '">' +
          '<span class="nav-item-left">' + item.icon + "<span>" + esc(item.label) + "</span></span>" +
          badge +
        "</button>"
      );
    }).join("");
    return '<div class="nav-group-label">' + esc(group.label) + "</div>" + groupItems;
  }).join("");

  const titleEl = document.getElementById("topbar-view-title");
  const current = NAV_ITEMS.find((i) => i.id === state.route);
  if (titleEl && current) titleEl.textContent = current.label;
}

function renderProjectSwitcher() {
  const sel = document.getElementById("global-project-select");
  if (!sel) return;
  const opts = ['<option value="">All Projects</option>'].concat(
    state.projects.map((p) =>
      '<option value="' + esc(p.id) + '"' + (p.id === state.selectedProjectId ? " selected" : "") + ">" + esc(p.name) + "</option>"
    )
  );
  sel.innerHTML = opts.join("");
}

function updateStatusBar() {
  const dot = document.getElementById("sse-status-dot");
  const label = document.getElementById("sse-status-label");
  const prog = document.getElementById("statusbar-progress");
  if (dot) {
    dot.className = "status-dot " + (state.sseOnline ? "online" : "offline");
  }
  if (label) {
    label.textContent = state.sseOnline ? "Local Stream Connected (127.0.0.1)" : "Reconnecting...";
  }
  if (prog) {
    prog.textContent = state.lastProgressText;
  }
}

async function reloadProjects() {
  try {
    const [{ projects }, { approvals }, notifRes] = await Promise.all([
      apiRequest("/api/projects?includeArchived=false"),
      apiRequest("/api/approvals?status=PENDING"),
      apiRequest("/api/notifications?unreadOnly=true").catch(() => ({ notifications: [] })),
    ]);
    state.projects = projects;
    state.pendingApprovalsCount = approvals.length;
    state.unreadNotificationsCount = (notifRes.notifications || []).length;
    renderProjectSwitcher();
    renderSidebarNav();
  } catch {
    // Keep existing UI state on transient failure
  }
}

async function renderCurrentView() {
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  const seq = ++renderSeq;
  renderSidebarNav();
  const mainEl = document.getElementById("main-content");
  if (!mainEl) return;
  const renderer = VIEW_RENDERERS[state.route] || renderOverviewView;
  const freshRoot = document.createElement("div");
  freshRoot.className = "view-root";

  try {
    await renderer(freshRoot, ctx);
  } catch (err) {
    freshRoot.innerHTML =
      '<div class="view-container"><div class="alert error"><div><strong>Failed to render view</strong><div>' +
      esc(err.message || "Unexpected error") +
      "</div></div></div></div>";
  }

  // Discard stale out-of-order render and swap DOM atomically so background SSE refreshes never blank active controls
  if (seq !== renderSeq) return;
  mainEl.replaceChildren(freshRoot);
}

function scheduleRefresh() {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => {
    refreshTimer = null;
    await reloadProjects();
    await renderCurrentView();
  }, 250);
}

function openCommandCenter() {
  const modal = document.getElementById("command-modal");
  if (!modal) return;
  modal.classList.remove("hidden");
  const input = document.getElementById("cmd-prompt-input");
  if (input) {
    input.focus();
    input.select();
  }
}

function closeCommandCenter() {
  const modal = document.getElementById("command-modal");
  if (modal) modal.classList.add("hidden");
}

function renderCommandResult(analysis) {
  const out = document.getElementById("cmd-analysis-result");
  if (!out) return;
  if (!analysis) {
    out.innerHTML =
      '<div class="subtle" style="font-size:12.5px;">Examples: <code>Qual o status do projeto?</code> · <code>Analisar a estrutura do projeto e gerar relatório técnico</code></div>';
    return;
  }

  const missingHtml = (analysis.missingInformation && analysis.missingInformation.length > 0)
    ? '<div class="alert warning"><div><strong>Missing Information</strong><ul style="margin:6px 0 0;padding-left:18px;">' +
      analysis.missingInformation.map((m) => "<li>" + esc(m) + "</li>").join("") +
      "</ul></div></div>"
    : "";

  const answerHtml = analysis.queryResponse
    ? '<div class="card"><div class="subtle" style="font-size:11.5px;margin-bottom:6px;">GROUNDED STATUS RESPONSE (NO WORK CREATED)</div><div class="pre-box">' +
      esc(analysis.queryResponse) +
      "</div></div>"
    : "";

  const proposalHtml = analysis.proposedPlan
    ? '<div class="card stack">' +
        '<div class="card-header"><h4 class="card-title">Proposed Work Plan</h4><span class="badge ' + (analysis.requiresApproval ? "warn" : "ok") + '">' +
          (analysis.requiresApproval ? "EXPLICIT APPROVAL REQUIRED" : "LOW RISK") +
        "</span></div>" +
        '<div><strong>' + esc(analysis.proposedPlan.summary || analysis.objective) + '</strong><div class="muted" style="font-size:12.5px;margin-top:2px;">' + esc(analysis.objective) + "</div></div>" +
        '<div class="stack" style="gap:6px;">' +
          (analysis.proposedPlan.tasks || []).map((t, i) =>
            '<div class="list-item" style="padding:8px 10px;">' +
              '<div><span class="mono subtle">#' + (i + 1) + "</span> <strong>" + esc(t.title) + '</strong><div class="muted" style="font-size:12px;">' + esc(t.description) + "</div></div>" +
              (t.requiresApproval ? '<span class="badge warn">APPROVAL</span>' : '<span class="badge ok">SAFE</span>') +
            "</div>"
          ).join("") +
        "</div>" +
        '<div class="row" style="justify-content:flex-end;">' +
          '<button type="button" class="btn" id="cmd-discard-btn">Discard</button>' +
          '<button type="button" class="btn btn-primary" id="cmd-approve-commit-btn" data-analysis-id="' + esc(analysis.id) + '">Approve & Create Work</button>' +
        "</div>" +
      "</div>"
    : "";

  out.innerHTML =
    '<div class="stack">' +
      '<div class="row" style="gap:8px;">' +
        '<span class="badge orchestrate">INTENT: ' + esc(analysis.intent) + "</span>" +
        '<span class="badge ' + statusClass(analysis.riskLevel) + '">RISK: ' + esc(analysis.riskLevel) + "</span>" +
        '<span class="badge infra">CONFIDENCE: ' + Math.round((analysis.confidence || 0) * 100) + "%</span>" +
        (analysis.resolvedProjectName ? '<span class="badge ok">PROJECT: ' + esc(analysis.resolvedProjectName) + "</span>" : "") +
      "</div>" +
      '<div class="muted" style="font-size:13px;">' + esc(analysis.objective) + "</div>" +
      missingHtml +
      answerHtml +
      proposalHtml +
    "</div>";

  out.querySelector("#cmd-discard-btn")?.addEventListener("click", () => {
    state.commandAnalysis = null;
    renderCommandResult(null);
  });

  out.querySelector("#cmd-approve-commit-btn")?.addEventListener("click", async (ev) => {
    const aid = ev.currentTarget.getAttribute("data-analysis-id");
    try {
      const committed = await apiRequest("/api/commands/commit", {
        method: "POST",
        body: { analysisId: aid, approved: true },
      });
      state.commandAnalysis = null;
      state.selectedWorkId = committed.work.id;
      renderCommandResult(null);
      closeCommandCenter();
      toast("Approved & created work: " + committed.work.title);
      ctx.navigate("planner");
    } catch (err) {
      toast(err.message, "err");
    }
  });
}

const ctx = {
  state,
  navigate(route) {
    if (!VIEW_RENDERERS[route]) route = "overview";
    state.route = route;
    if (window.location.hash !== "#" + route) {
      window.location.hash = "#" + route;
    } else {
      renderCurrentView();
    }
  },
  refresh() {
    renderCurrentView();
  },
  reloadProjects,
  setSelectedProject(projectId) {
    state.selectedProjectId = projectId || "";
    renderProjectSwitcher();
  },
  openCommandCenter,
};

async function bootstrap() {
  applyTheme(state.theme);
  state.route = parseRouteFromHash();

  const brandMark = document.getElementById("brand-mark");
  if (brandMark) brandMark.innerHTML = ICONS.logo;
  const cmdIcon = document.getElementById("cmd-trigger-icon");
  if (cmdIcon) cmdIcon.innerHTML = ICONS.search;

  document.getElementById("sidebar-nav")?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-nav]");
    if (!btn) return;
    ctx.navigate(btn.getAttribute("data-nav"));
  });

  let sseHandle = null;

  document.getElementById("global-project-select")?.addEventListener("change", (ev) => {
    state.selectedProjectId = ev.target.value;
    state.selectedWorkOrderId = null;
    if (sseHandle) sseHandle.reconnect();
    renderCurrentView();
  });

  document.getElementById("theme-toggle-btn")?.addEventListener("click", () => {
    applyTheme(state.theme === "dark" ? "light" : "dark");
  });

  document.getElementById("open-cmd-btn")?.addEventListener("click", openCommandCenter);
  document.getElementById("close-cmd-btn")?.addEventListener("click", closeCommandCenter);
  document.getElementById("command-modal")?.addEventListener("click", (ev) => {
    if (ev.target.id === "command-modal") closeCommandCenter();
  });

  document.getElementById("cmd-analyze-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const input = document.getElementById("cmd-prompt-input");
    const prompt = input ? input.value.trim() : "";
    if (!prompt) return;
    state.commandAnalysis = null;
    const out = document.getElementById("cmd-analysis-result");
    if (out) {
      out.innerHTML = '<div class="subtle" style="font-size:12.5px;">Analyzing request...</div>';
    }
    try {
      const { analysis } = await apiRequest("/api/commands/analyze", {
        method: "POST",
        body: {
          input: prompt,
          projectId: state.selectedProjectId || undefined,
        },
      });
      state.commandAnalysis = analysis;
      renderCommandResult(analysis);
    } catch (err) {
      renderCommandResult(null);
      toast(err.message, "err");
    }
  });

  window.addEventListener("keydown", (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "k") {
      ev.preventDefault();
      openCommandCenter();
    } else if (ev.key === "Escape") {
      closeCommandCenter();
    }
  });

  window.addEventListener("hashchange", () => {
    state.route = parseRouteFromHash();
    renderCurrentView();
  });

  sseHandle = connectSse(
    (type, payload) => {
      if (type === "operational:lifecycle" && payload) {
        state.lastProgressText = "[" + fmtTime(payload.timestamp) + "] " + payload.eventType + ": " + payload.summary;
        updateStatusBar();
      } else if (type === "execution:progress" && payload) {
        state.lastProgressText = "[" + fmtTime(payload.timestamp) + "] " + payload.kind + ": " + payload.summary;
        updateStatusBar();
      }
      // Read-only observational events must NOT trigger full view re-renders (avoids GET -> SSE -> GET loops)
      if (type === "router:routed" || type === "diagnostics:completed" || type === "llm:stream") {
        return;
      }
      // operational:lifecycle mirrors work:event/approval:updated; only refresh views that consume WorkOrder lifecycle directly
      if (type === "operational:lifecycle" && state.route !== "workorders" && state.route !== "overview") {
        return;
      }
      scheduleRefresh();
    },
    (online, meta) => {
      state.sseOnline = online;
      updateStatusBar();
      if (online && meta && meta.resync) {
        scheduleRefresh();
      }
    },
    () => ({ projectId: state.selectedProjectId || undefined }),
  );

  renderCommandResult(null);
  updateStatusBar();
  await reloadProjects();
  await renderCurrentView();
}

bootstrap();
`;
