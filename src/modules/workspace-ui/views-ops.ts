export const VIEWS_OPS_JS = `
import { apiRequest, esc, fmtTime, statusClass, toast } from "/assets/api.js";

const MEMORY_CATEGORIES = [
  "ALL",
  "PROJECT_OVERVIEW",
  "PROJECT_STRUCTURE",
  "TECHNICAL_DECISIONS",
  "CURRENT_STATE",
  "ACTIVE_WORK",
  "COMPLETED_WORK",
  "KNOWN_ISSUES",
  "USER_INSTRUCTIONS",
];

export async function renderOverviewView(container, ctx) {
  const overviewQs = ctx.state.selectedProjectId
    ? "?projectId=" + encodeURIComponent(ctx.state.selectedProjectId)
    : "";
  const data = await apiRequest("/api/overview" + overviewQs);
  const c = data.counts;

  const onboardingHtml = c.projectsTotal === 0
    ? '<div class="empty-state">' +
        "<h3>Welcome to SYNAPSE Operational Workspace</h3>" +
        "<p>Register your first local project to isolate workspace boundaries, persist architectural memory, and run governed AI work plans.</p>" +
        '<div class="row" style="justify-content:center;">' +
          '<button class="btn btn-primary" data-action="go-projects">Register First Project</button>' +
          '<button class="btn" data-action="go-providers">Configure Local AI Provider</button>' +
        "</div>" +
      "</div>"
    : "";

  const alertsHtml = (data.alerts || []).length > 0
    ? '<div class="stack">' +
      data.alerts.map((a) =>
        '<div class="alert ' + esc(a.severity) + '">' +
          '<div><strong>' + esc(a.title) + '</strong><div style="font-size:12.5px;margin-top:2px;">' + esc(a.detail) + "</div></div>" +
          (a.severity !== "info" ? '<button class="btn btn-sm" data-action="go-activity">Inspect</button>' : "") +
        "</div>"
      ).join("") +
      "</div>"
    : "";

  container.innerHTML =
    '<div class="view-container">' +
      '<div class="view-header">' +
        '<div><h2>Overview</h2><p>Real-time operational summary across projects, works, approvals, and local AI providers.</p></div>' +
        '<div class="row">' +
          '<button class="btn btn-primary" data-action="open-command-center">Command Center (Ctrl+K)</button>' +
          '<button class="btn" data-action="go-workspace">New Work</button>' +
        "</div>" +
      "</div>" +
      onboardingHtml +
      alertsHtml +
      '<div class="grid-kpi">' +
        '<div class="kpi-card"><span class="kpi-label">Active Projects</span><span class="kpi-value">' + c.projectsActive + '</span><span class="kpi-sub">' + c.projectsTotal + " registered total</span></div>" +
        '<div class="kpi-card"><span class="kpi-label">Active Works</span><span class="kpi-value">' + c.worksActive + '</span><span class="kpi-sub">' + c.worksCompleted + " completed · " + c.worksBlocked + " blocked</span></div>" +
        '<div class="kpi-card"><span class="kpi-label">Work Orders</span><span class="kpi-value">' + (c.workOrdersActive ?? 0) + '</span><span class="kpi-sub">' + (c.workOrdersInReview ?? 0) + " in review · " + (c.workOrdersTotal ?? 0) + " total</span></div>" +
        '<div class="kpi-card"><span class="kpi-label">Pending Tasks</span><span class="kpi-value">' + c.pendingTasks + '</span><span class="kpi-sub">' + c.worksTotal + " works tracked</span></div>" +
        '<div class="kpi-card"><span class="kpi-label">Pending Approvals</span><span class="kpi-value" style="color:' + (c.pendingApprovals > 0 ? "var(--role-govern)" : "var(--text-primary)") + ';">' + c.pendingApprovals + '</span><span class="kpi-sub">Human-in-the-loop gate</span></div>' +
        '<div class="kpi-card"><span class="kpi-label">AI Providers</span><span class="kpi-value">' + c.providersAvailable + "/" + c.providersConfigured + '</span><span class="kpi-sub">Available / configured</span></div>' +
      "</div>" +
      '<div class="grid-2">' +
        '<div class="card stack">' +
          '<div class="card-header"><h3 class="card-title">Active & Blocked Works</h3><button class="btn btn-sm" data-action="go-workspace">View All</button></div>' +
          ((data.activeWorks.length === 0 && data.blockedWorks.length === 0)
            ? '<div class="muted">No active or blocked works at the moment.</div>'
            : [...data.blockedWorks, ...data.activeWorks].slice(0, 6).map((w) =>
                '<div class="list-item clickable" data-action="open-work" data-work-id="' + esc(w.id) + '">' +
                  '<div style="min-width:0;"><strong>' + esc(w.title) + '</strong><div class="muted" style="font-size:12px;">' + esc(w.objective.slice(0, 95)) + "</div></div>" +
                  '<span class="badge ' + statusClass(w.status) + '">' + esc(w.status) + "</span>" +
                "</div>"
              ).join("")) +
        "</div>" +
        '<div class="card stack">' +
          '<div class="card-header"><h3 class="card-title">Provider Health & Local AI</h3><button class="btn btn-sm" data-action="go-providers">Manage</button></div>' +
          (data.providers.length === 0
            ? '<div class="muted">No providers configured yet. Add Ollama or an OpenAI-compatible local server.</div>'
            : data.providers.map((p) => {
                const avail = p.lastHealth ? p.lastHealth.available : null;
                const badgeCls = avail === true ? "active" : avail === false ? "danger" : "warn";
                const badgeTxt = avail === true ? "AVAILABLE" : avail === false ? "UNAVAILABLE" : "UNTESTED";
                return (
                  '<div class="list-item">' +
                    '<div><strong>' + esc(p.displayName) + '</strong> <span class="badge">' + esc(p.type) + '</span>' +
                      (p.isDefault ? ' <span class="badge orchestrate">DEFAULT</span>' : "") +
                      '<div class="subtle mono" style="font-size:11.5px;">' + esc(p.baseUrl || "builtin") + (p.defaultModel ? " · " + esc(p.defaultModel) : "") + "</div>" +
                    "</div>" +
                    '<span class="badge ' + badgeCls + '">' + badgeTxt + "</span>" +
                  "</div>"
                );
              }).join("")) +
        "</div>" +
      "</div>" +
      '<div class="grid-2">' +
        '<div class="card stack">' +
          '<div class="card-header"><h3 class="card-title">Recent Completed Works</h3></div>' +
          (data.recentCompletedWorks.length === 0
            ? '<div class="muted">No completed works recorded yet.</div>'
            : data.recentCompletedWorks.slice(0, 5).map((w) =>
                '<div class="list-item clickable" data-action="open-work" data-work-id="' + esc(w.id) + '">' +
                  '<div><strong>' + esc(w.title) + '</strong><div class="subtle mono" style="font-size:11.5px;">' + esc(fmtTime(w.updatedAt)) + "</div></div>" +
                  '<span class="badge completed">COMPLETED</span>' +
                "</div>"
              ).join("")) +
        "</div>" +
        '<div class="card stack">' +
          '<div class="card-header"><h3 class="card-title">Recent Activity</h3><button class="btn btn-sm" data-action="go-activity">Full Audit</button></div>' +
          (data.recentWorkEvents.length === 0
            ? '<div class="muted">No work lifecycle events yet.</div>'
            : data.recentWorkEvents.slice(0, 6).map((ev) =>
                '<div class="list-item">' +
                  '<div><strong>' + esc(ev.eventType) + '</strong><div class="subtle mono" style="font-size:11.5px;">' + esc(ev.actor) + "</div></div>" +
                  '<span class="subtle mono">' + esc(fmtTime(ev.createdAt)) + "</span>" +
                "</div>"
              ).join("")) +
        "</div>" +
      "</div>" +
    "</div>";

  container.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-action]");
    if (!btn) return;
    const action = btn.getAttribute("data-action");
    if (action === "go-projects") ctx.navigate("projects");
    else if (action === "go-providers") ctx.navigate("providers");
    else if (action === "go-workspace") ctx.navigate("workspace");
    else if (action === "go-activity") ctx.navigate("activity");
    else if (action === "open-command-center") ctx.openCommandCenter();
    else if (action === "open-work") {
      ctx.state.selectedWorkId = btn.getAttribute("data-work-id");
      ctx.navigate("planner");
    }
  });
}

export async function renderProjectsView(container, ctx) {
  const q = ctx.state.projectSearch || "";
  const { projects } = await apiRequest("/api/projects?includeArchived=true" + (q ? "&q=" + encodeURIComponent(q) : ""));
  let detailHtml = "";
  if (ctx.state.inspectedProjectId && projects.some((p) => p.id === ctx.state.inspectedProjectId)) {
    const det = await apiRequest("/api/projects/" + encodeURIComponent(ctx.state.inspectedProjectId));
    const p = det.project;
    detailHtml =
      '<div class="card stack">' +
        '<div class="card-header">' +
          '<h3 class="card-title">Project Health & Isolation Policy: ' + esc(p.name) + "</h3>" +
          '<span class="badge ' + statusClass(p.status) + '">' + esc(p.status) + "</span>" +
        "</div>" +
        '<div class="form-grid">' +
          '<div class="list-item"><div><div class="subtle">Root Directory</div><div class="mono">' + esc(p.rootPath) + '</div></div><span class="badge ' + (det.directoryCheck.exists && det.directoryCheck.isDirectory ? "ok" : "danger") + '">' + (det.directoryCheck.exists && det.directoryCheck.isDirectory ? "VERIFIED" : "INVALID") + "</span></div>" +
          '<div class="list-item"><div><div class="subtle">Works / Memories</div><div class="mono">' + det.works.length + " works · " + det.memoriesCount + ' memories</div></div><span class="badge infra">ISOLATED</span></div>' +
        "</div>" +
        '<div class="row">' +
          '<button class="btn btn-sm btn-primary" data-action="select-project-scope" data-project-id="' + esc(p.id) + '">Focus in Workspace</button>' +
          (p.status !== "ACTIVE" ? '<button class="btn btn-sm btn-success" data-action="project-status" data-verb="activate" data-project-id="' + esc(p.id) + '">Activate</button>' : "") +
          (p.status === "ACTIVE" ? '<button class="btn btn-sm btn-warn" data-action="project-status" data-verb="deactivate" data-project-id="' + esc(p.id) + '">Deactivate</button>' : "") +
          (p.status !== "ARCHIVED" ? '<button class="btn btn-sm btn-danger" data-action="project-status" data-verb="archive" data-project-id="' + esc(p.id) + '">Archive</button>' : "") +
        "</div>" +
      "</div>";
  }

  container.innerHTML =
    '<div class="view-container">' +
      '<div class="view-header">' +
        '<div><h2>Projects</h2><p>Register local directories with strict path isolation, policy boundaries, and per-project memory.</p></div>' +
        '<button class="btn btn-primary" data-action="toggle-reg-project">+ Register Project</button>' +
      "</div>" +
      '<div class="card" style="display:' + (ctx.state.showRegisterProject ? "block" : "none") + ';">' +
        '<div class="card-header"><h3 class="card-title">Register Local Project</h3><button class="btn btn-sm" data-action="toggle-reg-project">Close</button></div>' +
        '<form id="register-project-form" class="stack">' +
          '<div class="form-grid">' +
            '<div class="field"><label>Project Name</label><input type="text" name="name" required placeholder="e.g. demo-service" /></div>' +
            '<div class="field"><label>Absolute Root Path</label><input type="text" name="rootPath" required placeholder="e.g. C:\\\\projects\\\\demo-service" /></div>' +
          "</div>" +
          '<div class="field"><label>Description</label><textarea name="description" placeholder="Purpose, stack, and domain boundaries..."></textarea></div>' +
          '<div class="row" style="justify-content:flex-end;"><button type="submit" class="btn btn-primary">Register Project</button></div>' +
        "</form>" +
      "</div>" +
      '<div class="row"><input id="project-search-input" type="text" value="' + esc(q) + '" placeholder="Filter projects by name, description, or path..." style="max-width:400px;" /></div>' +
      detailHtml +
      (projects.length === 0
        ? '<div class="empty-state"><h3>No projects registered</h3><p>Click <strong>Register Project</strong> above to connect a local folder.</p></div>'
        : '<div class="stack">' +
          projects.map((p) =>
            '<div class="list-item clickable" data-action="inspect-project" data-project-id="' + esc(p.id) + '">' +
              '<div style="min-width:0;flex:1;">' +
                '<div class="row" style="gap:8px;margin-bottom:4px;"><strong>' + esc(p.name) + '</strong><span class="badge ' + statusClass(p.status) + '">' + esc(p.status) + "</span></div>" +
                '<div class="muted" style="font-size:13px;">' + esc(p.description || "No description") + "</div>" +
                '<div class="subtle mono" style="font-size:11.5px;margin-top:4px;">' + esc(p.rootPath) + "</div>" +
              "</div>" +
              '<div class="row">' +
                '<button class="btn btn-sm" data-action="inspect-project" data-project-id="' + esc(p.id) + '">Health & Details</button>' +
                '<button class="btn btn-sm btn-primary" data-action="select-project-scope" data-project-id="' + esc(p.id) + '">Open Works</button>' +
              "</div>" +
            "</div>"
          ).join("") +
          "</div>") +
    "</div>";

  container.querySelector("#project-search-input")?.addEventListener("change", (ev) => {
    ctx.state.projectSearch = ev.target.value;
    ctx.refresh();
  });

  container.querySelector("#register-project-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    try {
      const res = await apiRequest("/api/projects", {
        method: "POST",
        body: {
          name: String(fd.get("name") || ""),
          rootPath: String(fd.get("rootPath") || ""),
          description: String(fd.get("description") || ""),
        },
      });
      ctx.state.showRegisterProject = false;
      ctx.state.inspectedProjectId = res.project.id;
      toast("Project registered: " + res.project.name);
      await ctx.reloadProjects();
      ctx.refresh();
    } catch (err) {
      toast(err.message, "err");
    }
  });

  container.addEventListener("click", async (ev) => {
    const btn = ev.target.closest("[data-action]");
    if (!btn) return;
    const action = btn.getAttribute("data-action");
    const pid = btn.getAttribute("data-project-id");
    try {
      if (action === "toggle-reg-project") {
        ctx.state.showRegisterProject = !ctx.state.showRegisterProject;
        ctx.refresh();
      } else if (action === "inspect-project" && pid) {
        ctx.state.inspectedProjectId = pid;
        ctx.refresh();
      } else if (action === "select-project-scope" && pid) {
        ctx.setSelectedProject(pid);
        ctx.navigate("workspace");
      } else if (action === "project-status" && pid) {
        const verb = btn.getAttribute("data-verb");
        await apiRequest("/api/projects/" + encodeURIComponent(pid) + "/" + verb, { method: "POST", body: {} });
        toast("Project updated (" + verb + ")");
        await ctx.reloadProjects();
        ctx.refresh();
      }
    } catch (err) {
      toast(err.message, "err");
    }
  });
}

export async function renderMemoryView(container, ctx) {
  const { projects } = await apiRequest("/api/projects?includeArchived=true");
  if (projects.length === 0) {
    container.innerHTML =
      '<div class="view-container"><div class="view-header"><div><h2>Memory Center</h2><p>Explicit, project-isolated memory curated and audited by you.</p></div></div>' +
      '<div class="empty-state"><h3>Register a project first</h3><p>Memories are strictly scoped to individual projects to prevent cross-project context leakage.</p></div></div>';
    return;
  }

  let projectId = ctx.state.memoryProjectId || ctx.state.selectedProjectId || projects[0].id;
  if (!projects.some((p) => p.id === projectId)) projectId = projects[0].id;
  ctx.state.memoryProjectId = projectId;

  const category = ctx.state.memoryCategory || "ALL";
  const query = ctx.state.memoryQuery || "";
  const includeInvalidated = Boolean(ctx.state.memoryIncludeInvalidated);

  const qs = new URLSearchParams({ projectId });
  if (category !== "ALL") qs.set("category", category);
  if (query) qs.set("q", query);
  if (includeInvalidated) qs.set("includeInvalidated", "true");

  const { memories } = await apiRequest("/api/memories?" + qs.toString());

  container.innerHTML =
    '<div class="view-container">' +
      '<div class="view-header">' +
        '<div><h2>Memory Center</h2><p>Inspect, search, create, edit, invalidate, and export structured project memory.</p></div>' +
        '<div class="row">' +
          '<button class="btn" data-action="export-memory" data-fmt="markdown">Export MD</button>' +
          '<button class="btn" data-action="export-memory" data-fmt="json">Export JSON</button>' +
          '<button class="btn btn-primary" data-action="toggle-add-memory">+ Add Memory</button>' +
        "</div>" +
      "</div>" +
      '<div class="card" style="display:' + (ctx.state.showAddMemory ? "block" : "none") + ';">' +
        '<div class="card-header"><h3 class="card-title">Add Explicit Memory Entry</h3><button class="btn btn-sm" data-action="toggle-add-memory">Close</button></div>' +
        '<form id="add-memory-form" class="stack">' +
          '<div class="form-grid">' +
            '<div class="field"><label>Category</label><select name="category">' +
              MEMORY_CATEGORIES.filter((c) => c !== "ALL").map((c) => '<option value="' + c + '">' + c + "</option>").join("") +
            "</select></div>" +
            '<div class="field"><label>Source Reference</label><input type="text" name="sourceRef" required value="ui:operator" placeholder="e.g. docs/architecture.md or ui:operator" /></div>' +
          "</div>" +
          '<div class="field"><label>Title</label><input type="text" name="title" required placeholder="e.g. Never mutate production schemas without migration review" /></div>' +
          '<div class="field"><label>Content</label><textarea name="content" required placeholder="Clear, verifiable project knowledge or instruction..."></textarea></div>' +
          '<div class="row" style="justify-content:flex-end;"><button type="submit" class="btn btn-primary">Save Memory</button></div>' +
        "</form>" +
      "</div>" +
      '<div class="card stack">' +
        '<div class="row" style="justify-content:space-between;">' +
          '<div class="row">' +
            '<select id="mem-project-select" style="width:220px;">' +
              projects.map((p) => '<option value="' + esc(p.id) + '"' + (p.id === projectId ? " selected" : "") + ">" + esc(p.name) + "</option>").join("") +
            "</select>" +
            '<input id="mem-search-input" type="text" value="' + esc(query) + '" placeholder="Search title or content..." style="width:260px;" />' +
            '<label class="row" style="font-size:12.5px;cursor:pointer;"><input id="mem-inc-inv" type="checkbox" style="width:auto;"' + (includeInvalidated ? " checked" : "") + " /> Show invalidated</label>" +
          "</div>" +
          '<span class="subtle mono">' + memories.length + " entry(ies)</span>" +
        "</div>" +
        '<div class="row">' +
          MEMORY_CATEGORIES.map((c) =>
            '<button class="btn btn-sm ' + (category === c ? "btn-primary" : "") + '" data-action="set-mem-cat" data-cat="' + c + '">' + c.replace(/_/g, " ") + "</button>"
          ).join("") +
        "</div>" +
      "</div>" +
      (ctx.state.memoryExportPreview
        ? '<div class="card stack"><div class="card-header"><h3 class="card-title">Memory Export Preview</h3><button class="btn btn-sm" data-action="close-mem-export">Close</button></div><div class="pre-box">' + esc(ctx.state.memoryExportPreview) + "</div></div>"
        : "") +
      (memories.length === 0
        ? '<div class="empty-state"><h3>No memories match this filter</h3><p>Add explicit architectural decisions, user instructions, or constraints for this project.</p></div>'
        : '<div class="stack">' +
          memories.map((m) =>
            '<div class="list-item">' +
              '<div style="min-width:0;flex:1;">' +
                '<div class="row" style="gap:6px;margin-bottom:4px;">' +
                  '<strong>' + esc(m.title) + "</strong>" +
                  '<span class="badge orchestrate">' + esc(m.category) + "</span>" +
                  '<span class="badge infra">' + esc(m.origin) + "</span>" +
                  (m.status === "INVALIDATED" ? '<span class="badge danger">INVALIDATED</span>' : "") +
                "</div>" +
                '<div class="muted" style="font-size:13px;margin-bottom:6px;">' + esc(m.content) + "</div>" +
                '<div class="row subtle mono" style="font-size:11px;gap:10px;">' +
                  '<span>ID: ' + esc(m.id.slice(0, 8)) + "</span>" +
                  '<span>Source: ' + esc(m.sourceRef) + "</span>" +
                  '<span>Updated: ' + esc(fmtTime(m.updatedAt)) + "</span>" +
                "</div>" +
              "</div>" +
              (m.status !== "INVALIDATED"
                ? '<div class="row"><button class="btn btn-sm btn-danger" data-action="invalidate-memory" data-memory-id="' + esc(m.id) + '">Invalidate</button></div>'
                : "") +
            "</div>"
          ).join("") +
          "</div>") +
    "</div>";

  container.querySelector("#mem-project-select")?.addEventListener("change", (ev) => {
    ctx.state.memoryProjectId = ev.target.value;
    ctx.refresh();
  });
  container.querySelector("#mem-search-input")?.addEventListener("change", (ev) => {
    ctx.state.memoryQuery = ev.target.value;
    ctx.refresh();
  });
  container.querySelector("#mem-inc-inv")?.addEventListener("change", (ev) => {
    ctx.state.memoryIncludeInvalidated = ev.target.checked;
    ctx.refresh();
  });

  container.querySelector("#add-memory-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    try {
      await apiRequest("/api/memories", {
        method: "POST",
        body: {
          projectId,
          category: String(fd.get("category") || "PROJECT_OVERVIEW"),
          origin: "USER_PROVIDED",
          title: String(fd.get("title") || ""),
          content: String(fd.get("content") || ""),
          sourceRef: String(fd.get("sourceRef") || "ui:operator"),
        },
      });
      ctx.state.showAddMemory = false;
      toast("Memory entry recorded");
      ctx.refresh();
    } catch (err) {
      toast(err.message, "err");
    }
  });

  container.addEventListener("click", async (ev) => {
    const btn = ev.target.closest("[data-action]");
    if (!btn) return;
    const action = btn.getAttribute("data-action");
    try {
      if (action === "toggle-add-memory") {
        ctx.state.showAddMemory = !ctx.state.showAddMemory;
        ctx.refresh();
      } else if (action === "set-mem-cat") {
        ctx.state.memoryCategory = btn.getAttribute("data-cat");
        ctx.refresh();
      } else if (action === "invalidate-memory") {
        const mid = btn.getAttribute("data-memory-id");
        await apiRequest("/api/memories/" + encodeURIComponent(mid) + "/invalidate", {
          method: "POST",
          body: { projectId, reason: "Invalidated by operator in Memory Center" },
        });
        toast("Memory invalidated");
        ctx.refresh();
      } else if (action === "export-memory") {
        const fmt = btn.getAttribute("data-fmt");
        const out = await apiRequest("/api/memories/export?projectId=" + encodeURIComponent(projectId) + "&format=" + fmt);
        ctx.state.memoryExportPreview = typeof out === "string" ? out : JSON.stringify(out, null, 2);
        toast("Exported memories as " + fmt.toUpperCase());
        ctx.refresh();
      } else if (action === "close-mem-export") {
        ctx.state.memoryExportPreview = null;
        ctx.refresh();
      }
    } catch (err) {
      toast(err.message, "err");
    }
  });
}

export async function renderActivityView(container, ctx) {
  const qs = new URLSearchParams();
  if (ctx.state.selectedProjectId) qs.set("projectId", ctx.state.selectedProjectId);
  if (ctx.state.activityTypeFilter) qs.set("type", ctx.state.activityTypeFilter);

  const [{ approvals }, { events }] = await Promise.all([
    apiRequest("/api/approvals"),
    apiRequest("/api/activity" + (qs.toString() ? "?" + qs.toString() : "")),
  ]);

  const pendingApprovals = approvals.filter((a) => a.status === "PENDING");

  container.innerHTML =
    '<div class="view-container">' +
      '<div class="view-header">' +
        '<div><h2>Activity, Audit & Approval Center</h2><p>Govern pending human approvals and inspect redacted work and audit timelines.</p></div>' +
        '<input id="activity-type-filter" type="text" value="' + esc(ctx.state.activityTypeFilter || "") + '" placeholder="Filter by event type..." style="width:240px;" />' +
      "</div>" +
      '<div class="card stack">' +
        '<div class="card-header"><h3 class="card-title">Pending Human Approvals</h3><span class="badge ' + (pendingApprovals.length > 0 ? "warn" : "ok") + '">' + pendingApprovals.length + " pending</span></div>" +
        (pendingApprovals.length === 0
          ? '<div class="muted">No pending approval requests. High-risk or policy-gated operations will appear here automatically.</div>'
          : pendingApprovals.map((a) =>
              '<div class="list-item">' +
                '<div style="min-width:0;flex:1;">' +
                  '<div class="row" style="gap:8px;margin-bottom:4px;"><strong>' + esc(a.operation) + '</strong><span class="badge warn">' + esc(a.status) + "</span></div>" +
                  '<div class="muted" style="font-size:13px;">' + esc(a.reason) + "</div>" +
                  '<div class="subtle" style="font-size:12px;margin-top:2px;">Impact: ' + esc(a.expectedImpact) + "</div>" +
                  '<div class="subtle mono" style="font-size:11px;margin-top:4px;">Requested by ' + esc(a.requestedBy) + " · " + esc(fmtTime(a.createdAt)) + "</div>" +
                "</div>" +
                '<div class="row">' +
                  '<button class="btn btn-sm btn-success" data-action="decide-approval" data-decision="APPROVED" data-approval-id="' + esc(a.id) + '">Approve</button>' +
                  '<button class="btn btn-sm btn-danger" data-action="decide-approval" data-decision="DENIED" data-approval-id="' + esc(a.id) + '">Deny</button>' +
                "</div>" +
              "</div>"
            ).join("")) +
      "</div>" +
      '<div class="card stack">' +
        '<div class="card-header"><h3 class="card-title">Unified Activity & Audit Feed</h3><span class="subtle mono">' + events.length + " event(s)</span></div>" +
        (events.length === 0
          ? '<div class="muted">No activity events match the current filter.</div>'
          : events.map((ev) =>
              '<div class="list-item">' +
                '<div style="min-width:0;flex:1;">' +
                  '<div class="row" style="gap:8px;margin-bottom:3px;"><span class="badge ' + (ev.source === "audit" ? "infra" : "orchestrate") + '">' + esc(ev.source.toUpperCase()) + '</span><strong>' + esc(ev.type) + "</strong></div>" +
                  '<div class="muted" style="font-size:12.5px;">' + esc(ev.summary) + "</div>" +
                  '<div class="subtle mono" style="font-size:11px;margin-top:2px;">Actor: ' + esc(ev.actor) + "</div>" +
                "</div>" +
                '<span class="subtle mono">' + esc(fmtTime(ev.timestamp)) + "</span>" +
              "</div>"
            ).join("")) +
      "</div>" +
    "</div>";

  container.querySelector("#activity-type-filter")?.addEventListener("change", (ev) => {
    ctx.state.activityTypeFilter = ev.target.value;
    ctx.refresh();
  });

  container.addEventListener("click", async (ev) => {
    const btn = ev.target.closest("[data-action]");
    if (!btn) return;
    const action = btn.getAttribute("data-action");
    if (action === "decide-approval") {
      const aid = btn.getAttribute("data-approval-id");
      const decision = btn.getAttribute("data-decision");
      try {
        await apiRequest("/api/approvals/" + encodeURIComponent(aid) + "/decide", {
          method: "POST",
          body: { decision, note: decision + " via Approval Center" },
        });
        toast("Approval " + decision.toLowerCase());
        ctx.refresh();
      } catch (err) {
        toast(err.message, "err");
      }
    }
  });
}

export async function renderProvidersView(container, ctx) {
  const { providers } = await apiRequest("/api/providers");
  const modelsCache = ctx.state.providerModels || {};

  container.innerHTML =
    '<div class="view-container">' +
      '<div class="view-header">' +
        '<div><h2>AI Providers & Local Models</h2><p>Configure Ollama and OpenAI-compatible local endpoints, verify model capabilities, and avoid silent paid fallbacks.</p></div>' +
        '<button class="btn btn-primary" data-action="toggle-add-provider">+ Configure Provider</button>' +
      "</div>" +
      '<div class="card" style="display:' + (ctx.state.showAddProvider ? "block" : "none") + ';">' +
        '<div class="card-header"><h3 class="card-title">Add / Update AI Provider</h3><button class="btn btn-sm" data-action="toggle-add-provider">Close</button></div>' +
        '<form id="add-provider-form" class="stack">' +
          '<div class="form-grid">' +
            '<div class="field"><label>Provider ID</label><input type="text" name="id" required placeholder="e.g. ollama-local" /></div>' +
            '<div class="field"><label>Type</label><select name="type"><option value="ollama">Ollama (Local)</option><option value="openai-compatible">OpenAI-Compatible Local Server</option><option value="gemini">Gemini</option></select></div>' +
            '<div class="field"><label>Display Name</label><input type="text" name="displayName" required placeholder="e.g. Local Ollama (11434)" /></div>' +
            '<div class="field"><label>Base URL</label><input type="url" name="baseUrl" placeholder="http://127.0.0.1:11434" /></div>' +
            '<div class="field"><label>Default Model</label><input type="text" name="defaultModel" placeholder="e.g. qwen2.5-coder:7b" /></div>' +
            '<div class="field"><label>Vault Credential Ref (optional)</label><input type="text" name="credentialRef" placeholder="Stored in OS Vault (never plaintext)" /></div>' +
          "</div>" +
          '<div class="row" style="justify-content:space-between;">' +
            '<label class="row" style="font-size:13px;cursor:pointer;"><input type="checkbox" name="isDefault" style="width:auto;" /> Set as default provider</label>' +
            '<button type="submit" class="btn btn-primary">Save Provider</button>' +
          "</div>" +
        "</form>" +
      "</div>" +
      (providers.length === 0
        ? '<div class="empty-state"><h3>No AI providers configured</h3><p>Add a local Ollama instance or OpenAI-compatible server (LM Studio, vLLM, llama.cpp).</p></div>'
        : '<div class="stack">' +
          providers.map((p) => {
            const avail = p.lastHealth ? p.lastHealth.available : null;
            const badgeCls = avail === true ? "active" : avail === false ? "danger" : "warn";
            const badgeTxt = avail === true ? ("ONLINE (" + p.lastHealth.latencyMs + "ms)") : avail === false ? "OFFLINE" : "UNTESTED";
            const isLocal = (p.metadata && p.metadata.locality === "local") || p.type !== "gemini";
            const models = modelsCache[p.id] || [];
            return (
              '<div class="card stack">' +
                '<div class="row" style="justify-content:space-between;align-items:flex-start;">' +
                  '<div>' +
                    '<div class="row" style="gap:8px;margin-bottom:4px;">' +
                      '<strong>' + esc(p.displayName) + "</strong>" +
                      '<span class="badge infra">' + esc(p.type) + "</span>" +
                      (isLocal ? '<span class="badge ok">LOCAL</span>' : '<span class="badge warn">CLOUD</span>') +
                      (p.isDefault ? '<span class="badge orchestrate">DEFAULT</span>' : "") +
                      '<span class="badge ' + badgeCls + '">' + esc(badgeTxt) + "</span>" +
                    "</div>" +
                    '<div class="subtle mono" style="font-size:12px;">ID: ' + esc(p.id) + " · URL: " + esc(p.baseUrl || "sdk-default") + " · Model: " + esc(p.defaultModel || "none") + "</div>" +
                    (p.lastHealth && p.lastHealth.error ? '<div class="muted" style="color:var(--role-danger);font-size:12px;margin-top:4px;">' + esc(p.lastHealth.error) + "</div>" : "") +
                  "</div>" +
                  '<div class="row">' +
                    '<button class="btn btn-sm" data-action="test-provider" data-provider-id="' + esc(p.id) + '">Test Connection</button>' +
                    '<button class="btn btn-sm" data-action="load-models" data-provider-id="' + esc(p.id) + '">Inspect Models</button>' +
                    (!p.isDefault ? '<button class="btn btn-sm btn-primary" data-action="default-provider" data-provider-id="' + esc(p.id) + '">Set Default</button>' : "") +
                    '<button class="btn btn-sm btn-danger" data-action="delete-provider" data-provider-id="' + esc(p.id) + '">Remove</button>' +
                  "</div>" +
                "</div>" +
                (models.length > 0
                  ? '<div class="stack" style="margin-top:8px;">' +
                    '<div class="subtle" style="font-size:11.5px;text-transform:uppercase;">Discovered Models & Verified Capabilities</div>' +
                    models.map((m) =>
                      '<div class="list-item">' +
                        '<div><strong class="mono">' + esc(m.id) + '</strong><div class="row" style="gap:6px;margin-top:4px;">' +
                          '<span class="badge ' + (m.capabilities.toolCalling ? "ok" : "warn") + '">tools: ' + esc(String(m.capabilities.toolCalling)) + "</span>" +
                          '<span class="badge">streaming: ' + esc(String(m.capabilities.streaming)) + "</span>" +
                          '<span class="badge">structured: ' + esc(String(m.capabilities.structuredOutput)) + "</span>" +
                          '<span class="badge ' + (m.capabilities.verified ? "infra" : "warn") + '">' + (m.capabilities.verified ? "verified" : "unverified") + "</span>" +
                        "</div></div>" +
                        '<button class="btn btn-sm" data-action="use-model" data-provider-id="' + esc(p.id) + '" data-model-id="' + esc(m.id) + '">Use Default</button>' +
                      "</div>"
                    ).join("") +
                    "</div>"
                  : "") +
              "</div>"
            );
          }).join("") +
          "</div>") +
    "</div>";

  container.querySelector("#add-provider-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    try {
      await apiRequest("/api/providers", {
        method: "POST",
        body: {
          id: String(fd.get("id") || ""),
          type: String(fd.get("type") || "ollama"),
          displayName: String(fd.get("displayName") || ""),
          baseUrl: String(fd.get("baseUrl") || "") || null,
          defaultModel: String(fd.get("defaultModel") || "") || null,
          credentialRef: String(fd.get("credentialRef") || "") || null,
          isDefault: fd.get("isDefault") === "on",
          enabled: true,
        },
      });
      ctx.state.showAddProvider = false;
      toast("Provider configuration saved");
      ctx.refresh();
    } catch (err) {
      toast(err.message, "err");
    }
  });

  container.addEventListener("click", async (ev) => {
    const btn = ev.target.closest("[data-action]");
    if (!btn) return;
    const action = btn.getAttribute("data-action");
    const pid = btn.getAttribute("data-provider-id");
    try {
      if (action === "toggle-add-provider") {
        ctx.state.showAddProvider = !ctx.state.showAddProvider;
        ctx.refresh();
      } else if (action === "test-provider" && pid) {
        const { health } = await apiRequest("/api/providers/" + encodeURIComponent(pid) + "/test", { method: "POST", body: {} });
        toast(health.available ? ("Provider online (" + health.latencyMs + "ms)") : ("Unavailable: " + (health.error || "unreachable")), health.available ? "ok" : "err");
        ctx.refresh();
      } else if (action === "load-models" && pid) {
        const { models } = await apiRequest("/api/providers/" + encodeURIComponent(pid) + "/models");
        ctx.state.providerModels = { ...(ctx.state.providerModels || {}), [pid]: models };
        toast("Discovered " + models.length + " model(s)");
        ctx.refresh();
      } else if (action === "default-provider" && pid) {
        await apiRequest("/api/providers/" + encodeURIComponent(pid) + "/default", { method: "POST", body: {} });
        toast("Default provider updated");
        ctx.refresh();
      } else if (action === "use-model" && pid) {
        const mid = btn.getAttribute("data-model-id");
        await apiRequest("/api/providers/" + encodeURIComponent(pid) + "/default", { method: "POST", body: { defaultModel: mid } });
        toast("Default model set to " + mid);
        ctx.refresh();
      } else if (action === "delete-provider" && pid) {
        await apiRequest("/api/providers/" + encodeURIComponent(pid), { method: "DELETE" });
        toast("Provider removed");
        ctx.refresh();
      }
    } catch (err) {
      toast(err.message, "err");
    }
  });
}

export async function renderSettingsView(container, ctx) {
  const [settings, vaultData] = await Promise.all([
    apiRequest("/api/settings"),
    apiRequest("/api/vault/credentials"),
  ]);
  const v = vaultData.status;

  container.innerHTML =
    '<div class="view-container">' +
      '<div class="view-header">' +
        '<div><h2>Settings, Security & Credential Vault</h2><p>Inspect redacted runtime boundaries, SQLite storage health, and OS-protected credential metadata.</p></div>' +
      "</div>" +
      '<div class="card stack">' +
        '<div class="card-header"><h3 class="card-title">OS Credential Vault</h3><span class="badge ' + (v.available ? "active" : "warn") + '">' + (v.available ? ("PROTECTED · " + esc(v.backend)) : "UNAVAILABLE (FAIL-CLOSED)") + "</span></div>" +
        '<div class="muted" style="font-size:13px;">Secrets are stored exclusively in the operating system protected credential store (never plaintext in SQLite, JSON, logs, or API responses).</div>' +
        (!v.available && v.reason ? '<div class="alert warning">' + esc(v.reason) + "</div>" : "") +
        '<form id="vault-add-form" class="form-grid">' +
          '<div class="field"><label>Credential Key</label><input type="text" name="key" required placeholder="e.g. local_openai_token" ' + (!v.available ? "disabled" : "") + " /></div>" +
          '<div class="field"><label>Label</label><input type="text" name="label" placeholder="e.g. Local vLLM API Key" ' + (!v.available ? "disabled" : "") + " /></div>" +
          '<div class="field"><label>Secret Value (write-only)</label><input type="password" name="secret" required placeholder="••••••••••••" ' + (!v.available ? "disabled" : "") + " /></div>" +
          '<div class="field" style="justify-content:flex-end;"><button type="submit" class="btn btn-primary" ' + (!v.available ? "disabled" : "") + '>Store in OS Vault</button></div>' +
        "</form>" +
        '<div class="stack">' +
          (vaultData.credentials.length === 0
            ? '<div class="subtle">No credentials stored in the OS Vault yet.</div>'
            : vaultData.credentials.map((cr) =>
                '<div class="list-item">' +
                  '<div><strong class="mono">' + esc(cr.key) + '</strong> <span class="badge">' + esc(cr.backend) + '</span><div class="subtle" style="font-size:12px;">' + esc(cr.label || "No label") + " · Updated " + esc(fmtTime(cr.updatedAt)) + "</div></div>" +
                  '<button class="btn btn-sm btn-danger" data-action="delete-cred" data-cred-key="' + esc(cr.key) + '">Delete</button>' +
                "</div>"
              ).join("")) +
        "</div>" +
      "</div>" +
      '<div class="grid-2">' +
        '<div class="card stack">' +
          '<div class="card-header"><h3 class="card-title">Runtime & Storage Diagnostics</h3><span class="badge ok">LOCALHOST ONLY</span></div>' +
          '<div class="stack" style="font-size:12.5px;">' +
            '<div class="row" style="justify-content:space-between;"><span class="subtle">Workspace Root</span><span class="mono">' + esc(settings.config.workspaceDir) + "</span></div>" +
            '<div class="row" style="justify-content:space-between;"><span class="subtle">SQLite DB Path</span><span class="mono">' + esc(settings.status.dbPath) + "</span></div>" +
            '<div class="row" style="justify-content:space-between;"><span class="subtle">Security Mode</span><span class="mono">' + esc(settings.status.securityMode) + "</span></div>" +
            '<div class="row" style="justify-content:space-between;"><span class="subtle">Registered Tools</span><span class="mono">' + esc(settings.status.registeredTools.length) + "</span></div>" +
            '<div class="row" style="justify-content:space-between;"><span class="subtle">Active SSE Streams</span><span class="mono">' + esc(settings.sseClients) + "</span></div>" +
          "</div>" +
        "</div>" +
        '<div class="card stack">' +
          '<div class="card-header"><h3 class="card-title">Security & Policy Boundaries</h3></div>' +
          '<div class="pre-box">' + esc(JSON.stringify(settings.config.security, null, 2)) + "</div>" +
        "</div>" +
      "</div>" +
    "</div>";

  container.querySelector("#vault-add-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    try {
      await apiRequest("/api/vault/credentials", {
        method: "POST",
        body: {
          key: String(fd.get("key") || ""),
          label: String(fd.get("label") || ""),
          secret: String(fd.get("secret") || ""),
        },
      });
      ev.target.reset();
      toast("Secret stored in OS Credential Vault");
      ctx.refresh();
    } catch (err) {
      toast(err.message, "err");
    }
  });

  container.addEventListener("click", async (ev) => {
    const btn = ev.target.closest("[data-action]");
    if (!btn) return;
    if (btn.getAttribute("data-action") === "delete-cred") {
      const key = btn.getAttribute("data-cred-key");
      try {
        await apiRequest("/api/vault/credentials/" + encodeURIComponent(key), { method: "DELETE" });
        toast("Credential removed: " + key);
        ctx.refresh();
      } catch (err) {
        toast(err.message, "err");
      }
    }
  });
}
`;
