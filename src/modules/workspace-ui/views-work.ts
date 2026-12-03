export const VIEWS_WORK_JS = `
import { apiRequest, esc, fmtTime, statusClass, toast } from "/assets/api.js";

function computeDagLayout(tasks) {
  const byId = new Map();
  for (const t of tasks) {
    byId.set(t.id, t);
    if (t.planTaskKey) byId.set(t.planTaskKey, t);
  }
  const depthMemo = new Map();

  const getDepth = (task, visiting = new Set()) => {
    if (depthMemo.has(task.id)) return depthMemo.get(task.id);
    if (visiting.has(task.id)) return 0;
    visiting.add(task.id);
    let maxParent = -1;
    for (const depRef of task.dependencies || []) {
      const parent = byId.get(depRef);
      if (parent && parent.id !== task.id) {
        maxParent = Math.max(maxParent, getDepth(parent, visiting));
      }
    }
    visiting.delete(task.id);
    const depth = maxParent + 1;
    depthMemo.set(task.id, depth);
    return depth;
  };

  const columns = new Map();
  for (const t of tasks) {
    const d = getDepth(t);
    if (!columns.has(d)) columns.set(d, []);
    columns.get(d).push(t);
  }

  const nodeW = 224;
  const nodeH = 76;
  const colGap = 54;
  const rowGap = 20;
  const padX = 18;
  const padY = 18;

  const positions = new Map();
  let maxDepth = 0;
  let maxRows = 1;
  for (const [depth, list] of columns.entries()) {
    maxDepth = Math.max(maxDepth, depth);
    maxRows = Math.max(maxRows, list.length);
    list.forEach((task, rowIdx) => {
      positions.set(task.id, {
        x: padX + depth * (nodeW + colGap),
        y: padY + rowIdx * (nodeH + rowGap),
        w: nodeW,
        h: nodeH,
        task,
      });
    });
  }

  const width = Math.max(520, padX * 2 + (maxDepth + 1) * nodeW + maxDepth * colGap);
  const height = Math.max(150, padY * 2 + maxRows * nodeH + Math.max(0, maxRows - 1) * rowGap);
  return { positions, byId, width, height };
}

function statusStrokeColor(status) {
  const s = String(status || "").toUpperCase();
  if (s === "COMPLETED") return "var(--role-active)";
  if (s === "RUNNING" || s === "READY") return "var(--role-orchestrate)";
  if (s === "WAITING_APPROVAL" || s === "PAUSED") return "var(--role-govern)";
  if (s === "FAILED" || s === "BLOCKED") return "var(--role-danger)";
  return "var(--border-strong)";
}

function renderDagSvg(tasks, selectedTaskId) {
  if (!tasks || tasks.length === 0) {
    return '<div class="muted" style="padding:18px;text-align:center;">No tasks planned yet. Click <strong>Plan Work</strong> to generate a validated DAG.</div>';
  }
  const { positions, byId, width, height } = computeDagLayout(tasks);
  const edges = [];
  for (const task of tasks) {
    const target = positions.get(task.id);
    if (!target) continue;
    for (const depRef of task.dependencies || []) {
      const depTask = byId.get(depRef);
      const source = depTask ? positions.get(depTask.id) : null;
      if (!source) continue;
      const x1 = source.x + source.w;
      const y1 = source.y + source.h / 2;
      const x2 = target.x;
      const y2 = target.y + target.h / 2;
      const mx = (x1 + x2) / 2;
      edges.push(
        '<path d="M ' + x1 + " " + y1 + " C " + mx + " " + y1 + ", " + mx + " " + y2 + ", " + x2 + " " + y2 +
        '" fill="none" stroke="var(--border-strong)" stroke-width="1.6" marker-end="url(#dag-arrow)" />'
      );
    }
  }

  const nodes = [];
  for (const [id, pos] of positions.entries()) {
    const t = pos.task;
    const isSel = id === selectedTaskId;
    const stroke = isSel ? "var(--role-orchestrate)" : statusStrokeColor(t.status);
    const title = t.title.length > 26 ? t.title.slice(0, 25) + "…" : t.title;
    const depsRaw = (t.dependencies && t.dependencies.length > 0) ? ("deps: " + t.dependencies.join(", ")) : "root task";
    const depsLabel = depsRaw.length > 30 ? depsRaw.slice(0, 29) + "…" : depsRaw;
    nodes.push(
      '<g class="dag-node" data-action="select-task" data-task-id="' + esc(id) + '">' +
        '<rect x="' + pos.x + '" y="' + pos.y + '" width="' + pos.w + '" height="' + pos.h +
        '" rx="8" fill="var(--bg-elevated)" stroke="' + stroke + '" stroke-width="' + (isSel ? "2.4" : "1.4") + '" />' +
        '<text x="' + (pos.x + 12) + '" y="' + (pos.y + 23) + '" fill="var(--text-primary)" font-size="12.5" font-weight="600">' +
          esc("#" + t.sequence + " " + title) +
        "</text>" +
        '<text x="' + (pos.x + 12) + '" y="' + (pos.y + 44) + '" fill="var(--text-secondary)" font-size="11" font-family="var(--font-mono)">' +
          esc(t.status + (t.requiresApproval ? " · APPROVAL" : "")) +
        "</text>" +
        '<text x="' + (pos.x + 12) + '" y="' + (pos.y + 62) + '" fill="var(--text-muted)" font-size="10.5" font-family="var(--font-mono)">' +
          esc(depsLabel) +
        "</text>" +
      "</g>"
    );
  }

  return (
    '<div class="dag-wrapper">' +
      '<svg width="' + width + '" height="' + height + '" viewBox="0 0 ' + width + " " + height + '" role="img" aria-label="Task dependency DAG">' +
        '<defs><marker id="dag-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">' +
          '<path d="M 0 1 L 10 5 L 0 9 z" fill="var(--text-muted)" />' +
        "</marker></defs>" +
        edges.join("") +
        nodes.join("") +
      "</svg>" +
    "</div>"
  );
}

export async function renderWorkspaceView(container, ctx) {
  const params = new URLSearchParams();
  if (ctx.state.selectedProjectId) params.set("projectId", ctx.state.selectedProjectId);
  const [{ works }, { projects }] = await Promise.all([
    apiRequest("/api/works" + (params.toString() ? "?" + params.toString() : "")),
    apiRequest("/api/projects?includeArchived=true"),
  ]);

  const projectMap = new Map(projects.map((p) => [p.id, p]));
  const viewMode = ctx.state.workspaceMode || "list";
  const statusFilter = ctx.state.workspaceStatusFilter || "ALL";
  const filtered = statusFilter === "ALL" ? works : works.filter((w) => w.status === statusFilter);
  const statuses = ["ALL", "DRAFT", "READY", "RUNNING", "PAUSED", "BLOCKED", "COMPLETED", "FAILED", "CANCELLED"];

  const renderWorkCard = (w) => {
    const proj = projectMap.get(w.projectId);
    return (
      '<div class="list-item" data-work-id="' + esc(w.id) + '">' +
        '<div style="min-width:0;flex:1;">' +
          '<div class="row" style="gap:8px;margin-bottom:4px;">' +
            '<strong style="font-size:14.5px;">' + esc(w.title) + "</strong>" +
            '<span class="badge ' + statusClass(w.status) + '">' + esc(w.status) + "</span>" +
            '<span class="badge">' + esc(w.priority) + "</span>" +
          "</div>" +
          '<div class="muted" style="font-size:13px;margin-bottom:6px;">' + esc(w.objective) + "</div>" +
          '<div class="row subtle mono" style="font-size:11.5px;gap:12px;">' +
            '<span>Project: ' + esc(proj ? proj.name : w.projectId.slice(0, 8)) + "</span>" +
            '<span>ID: ' + esc(w.id.slice(0, 8)) + "</span>" +
            '<span>Updated: ' + esc(fmtTime(w.updatedAt)) + "</span>" +
          "</div>" +
        "</div>" +
        '<div class="row" style="flex-shrink:0;">' +
          '<button class="btn btn-sm btn-primary" data-action="open-planner" data-work-id="' + esc(w.id) + '">Planner</button>' +
          (w.status === "DRAFT"
            ? '<button class="btn btn-sm" data-action="work-plan" data-work-id="' + esc(w.id) + '">Plan</button>'
            : "") +
          (w.status === "READY"
            ? '<button class="btn btn-sm btn-success" data-action="work-run" data-work-id="' + esc(w.id) + '">Run</button>'
            : "") +
          (["PAUSED", "BLOCKED"].includes(w.status)
            ? '<button class="btn btn-sm btn-success" data-action="work-resume" data-work-id="' + esc(w.id) + '">Resume</button>'
            : "") +
          (["READY", "RUNNING"].includes(w.status)
            ? '<button class="btn btn-sm btn-warn" data-action="work-pause" data-work-id="' + esc(w.id) + '">Pause</button>'
            : "") +
        "</div>" +
      "</div>"
    );
  };

  let bodyHtml = "";
  if (filtered.length === 0) {
    bodyHtml =
      '<div class="empty-state">' +
        "<h3>No work items match this view</h3>" +
        "<p>Create a work item directly below or press <strong>Ctrl+K</strong> to propose a plan from natural language.</p>" +
      "</div>";
  } else if (viewMode === "kanban") {
    const columns = [
      { key: "DRAFT", label: "Draft / Planning", items: filtered.filter((w) => ["DRAFT", "PLANNING"].includes(w.status)) },
      { key: "READY", label: "Ready", items: filtered.filter((w) => w.status === "READY") },
      { key: "RUNNING", label: "Running / Paused", items: filtered.filter((w) => ["RUNNING", "PAUSED"].includes(w.status)) },
      { key: "BLOCKED", label: "Blocked / Failed", items: filtered.filter((w) => ["BLOCKED", "FAILED"].includes(w.status)) },
      { key: "COMPLETED", label: "Completed", items: filtered.filter((w) => ["COMPLETED", "CANCELLED"].includes(w.status)) },
    ];
    bodyHtml =
      '<div class="kanban-board">' +
      columns.map((col) =>
        '<div class="kanban-col">' +
          '<div class="kanban-col-head"><span>' + esc(col.label) + '</span><span class="badge">' + col.items.length + "</span></div>" +
          (col.items.length === 0
            ? '<div class="subtle" style="font-size:12px;padding:8px 4px;">Empty</div>'
            : col.items.map((w) =>
                '<div class="list-item clickable" style="flex-direction:column;gap:8px;" data-action="open-planner" data-work-id="' + esc(w.id) + '">' +
                  '<div class="row" style="justify-content:space-between;width:100%;">' +
                    '<strong style="font-size:13px;">' + esc(w.title) + "</strong>" +
                    '<span class="badge ' + statusClass(w.status) + '">' + esc(w.status) + "</span>" +
                  "</div>" +
                  '<div class="muted" style="font-size:12px;">' + esc(w.objective.slice(0, 110)) + "</div>" +
                  '<div class="row subtle mono" style="font-size:11px;justify-content:space-between;width:100%;">' +
                    '<span>' + esc(w.priority) + "</span>" +
                    '<span>' + esc((projectMap.get(w.projectId) || {}).name || "") + "</span>" +
                  "</div>" +
                "</div>"
              ).join("")) +
        "</div>"
      ).join("") +
      "</div>";
  } else {
    bodyHtml = '<div class="stack">' + filtered.map(renderWorkCard).join("") + "</div>";
  }

  const activeProjects = projects.filter((p) => p.status === "ACTIVE");

  container.innerHTML =
    '<div class="view-container">' +
      '<div class="view-header">' +
        '<div><h2>Workspace</h2><p>Create, plan, execute, pause, and resume governed work items across your projects.</p></div>' +
        '<div class="row">' +
          '<button class="btn ' + (viewMode === "list" ? "btn-primary" : "") + '" data-action="set-ws-mode" data-mode="list">List View</button>' +
          '<button class="btn ' + (viewMode === "kanban" ? "btn-primary" : "") + '" data-action="set-ws-mode" data-mode="kanban">Kanban Board</button>' +
          '<button class="btn btn-primary" data-action="toggle-create-work">+ New Work</button>' +
        "</div>" +
      "</div>" +
      '<div id="create-work-panel" class="card" style="display:' + (ctx.state.showCreateWork ? "block" : "none") + ';">' +
        '<div class="card-header"><h3 class="card-title">Create Work Item</h3><button class="btn btn-sm" data-action="toggle-create-work">Close</button></div>' +
        (activeProjects.length === 0
          ? '<div class="alert warning">Register an active project in <strong>Projects</strong> before creating a work item.</div>'
          : '<form id="create-work-form" class="stack">' +
              '<div class="form-grid">' +
                '<div class="field"><label>Project</label><select name="projectId" required>' +
                  activeProjects.map((p) =>
                    '<option value="' + esc(p.id) + '"' + (p.id === ctx.state.selectedProjectId ? " selected" : "") + ">" + esc(p.name) + "</option>"
                  ).join("") +
                "</select></div>" +
                '<div class="field"><label>Priority</label><select name="priority"><option value="LOW">LOW</option><option value="MEDIUM" selected>MEDIUM</option><option value="HIGH">HIGH</option><option value="CRITICAL">CRITICAL</option></select></div>' +
              "</div>" +
              '<div class="field"><label>Title</label><input type="text" name="title" required placeholder="e.g. Inspect repository architecture and summarize modules" /></div>' +
              '<div class="field"><label>Objective</label><textarea name="objective" required placeholder="Describe the verifiable goal and boundaries for this work..."></textarea></div>' +
              '<div class="row" style="justify-content:space-between;">' +
                '<label class="row" style="font-size:13px;cursor:pointer;"><input type="checkbox" name="autoPlan" checked style="width:auto;" /> Generate deterministic DAG plan immediately</label>' +
                '<button type="submit" class="btn btn-primary">Create Work</button>' +
              "</div>" +
            "</form>") +
      "</div>" +
      '<div class="row" style="justify-content:space-between;">' +
        '<div class="row">' +
          statuses.map((st) =>
            '<button class="btn btn-sm ' + (statusFilter === st ? "btn-primary" : "") + '" data-action="set-ws-status" data-status="' + st + '">' + st + "</button>"
          ).join("") +
        "</div>" +
        '<span class="subtle mono">' + filtered.length + " work(s)</span>" +
      "</div>" +
      bodyHtml +
    "</div>";

  const createForm = container.querySelector("#create-work-form");
  if (createForm) {
    createForm.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const fd = new FormData(createForm);
      try {
        const res = await apiRequest("/api/works", {
          method: "POST",
          body: {
            projectId: String(fd.get("projectId") || ""),
            title: String(fd.get("title") || ""),
            objective: String(fd.get("objective") || ""),
            priority: String(fd.get("priority") || "MEDIUM"),
            autoPlan: fd.get("autoPlan") === "on",
          },
        });
        ctx.state.showCreateWork = false;
        ctx.state.selectedWorkId = res.work.id;
        toast("Work created: " + res.work.title);
        ctx.navigate("planner");
      } catch (err) {
        toast(err.message, "err");
      }
    });
  }

  container.addEventListener("click", async (ev) => {
    const btn = ev.target.closest("[data-action]");
    if (!btn) return;
    const action = btn.getAttribute("data-action");
    const workId = btn.getAttribute("data-work-id");
    try {
      if (action === "set-ws-mode") {
        ctx.state.workspaceMode = btn.getAttribute("data-mode");
        ctx.refresh();
      } else if (action === "set-ws-status") {
        ctx.state.workspaceStatusFilter = btn.getAttribute("data-status");
        ctx.refresh();
      } else if (action === "toggle-create-work") {
        ctx.state.showCreateWork = !ctx.state.showCreateWork;
        ctx.refresh();
      } else if (action === "open-planner" && workId) {
        ctx.state.selectedWorkId = workId;
        ctx.navigate("planner");
      } else if (action === "work-plan" && workId) {
        await apiRequest("/api/works/" + encodeURIComponent(workId) + "/plan", { method: "POST", body: {} });
        toast("Work planned successfully");
        ctx.refresh();
      } else if (action === "work-run" && workId) {
        toast("Running work " + workId.slice(0, 8) + "...");
        await apiRequest("/api/works/" + encodeURIComponent(workId) + "/run", { method: "POST", body: {} });
        toast("Work execution cycle finished");
        ctx.refresh();
      } else if (action === "work-resume" && workId) {
        await apiRequest("/api/works/" + encodeURIComponent(workId) + "/resume", { method: "POST", body: {} });
        toast("Work resumed");
        ctx.refresh();
      } else if (action === "work-pause" && workId) {
        await apiRequest("/api/works/" + encodeURIComponent(workId) + "/pause", { method: "POST", body: {} });
        toast("Work paused");
        ctx.refresh();
      }
    } catch (err) {
      toast(err.message, "err");
    }
  });
}

export async function renderPlannerView(container, ctx) {
  const params = new URLSearchParams();
  if (ctx.state.selectedProjectId) params.set("projectId", ctx.state.selectedProjectId);
  const { works } = await apiRequest("/api/works" + (params.toString() ? "?" + params.toString() : ""));

  if (works.length === 0) {
    container.innerHTML =
      '<div class="view-container">' +
        '<div class="view-header"><div><h2>Task Planner & Dual-Ledger</h2><p>Visualize task DAG dependencies, inspect context budgets, and govern approvals.</p></div></div>' +
        '<div class="empty-state">' +
          "<h3>No works to inspect yet</h3>" +
          "<p>Create a work in <strong>Workspace</strong> or use <strong>Ctrl+K</strong> Command Center to propose a structured plan.</p>" +
          '<button class="btn btn-primary" data-action="go-workspace">Open Workspace</button>' +
        "</div>" +
      "</div>";
    container.querySelector('[data-action="go-workspace"]')?.addEventListener("click", () => ctx.navigate("workspace"));
    return;
  }

  let selectedWorkId = ctx.state.selectedWorkId;
  if (!selectedWorkId || !works.some((w) => w.id === selectedWorkId)) {
    selectedWorkId = works[0].id;
    ctx.state.selectedWorkId = selectedWorkId;
  }

  const [{ snapshot, approvals }, { contextBundle }] = await Promise.all([
    apiRequest("/api/works/" + encodeURIComponent(selectedWorkId)),
    apiRequest("/api/works/" + encodeURIComponent(selectedWorkId) + "/context"),
  ]);

  const work = snapshot.work;
  const tasks = snapshot.tasks || [];
  const activeTab = ctx.state.plannerTab || "dag";
  let selectedTaskId = ctx.state.selectedTaskId;
  if (!selectedTaskId || !tasks.some((t) => t.id === selectedTaskId)) {
    selectedTaskId = tasks[0] ? tasks[0].id : null;
    ctx.state.selectedTaskId = selectedTaskId;
  }
  const selectedTask = tasks.find((t) => t.id === selectedTaskId) || null;

  const pctBudget = contextBundle.maxChars > 0
    ? Math.min(100, Math.round((contextBundle.estimatedChars / contextBundle.maxChars) * 100))
    : 0;

  let tabContent = "";
  if (activeTab === "dag") {
    tabContent =
      '<div class="stack">' +
        '<div class="card">' +
          '<div class="card-header"><h3 class="card-title">Dependency Graph (DAG)</h3><span class="subtle mono">' + tasks.length + " task(s)</span></div>" +
          renderDagSvg(tasks, selectedTaskId) +
        "</div>" +
        '<div class="card">' +
          '<div class="card-header"><h3 class="card-title">Task Execution Ledger</h3></div>' +
          (tasks.length === 0
            ? '<div class="muted">No tasks in this work yet.</div>'
            : '<div class="stack">' +
              tasks.map((t) =>
                '<div class="list-item clickable" style="' + (t.id === selectedTaskId ? "border-color:var(--role-orchestrate);" : "") + '" data-action="select-task" data-task-id="' + esc(t.id) + '">' +
                  '<div style="min-width:0;flex:1;">' +
                    '<div class="row" style="gap:8px;margin-bottom:3px;">' +
                      '<span class="mono subtle">#' + esc(t.sequence) + "</span>" +
                      '<strong>' + esc(t.title) + "</strong>" +
                      '<span class="badge ' + statusClass(t.status) + '">' + esc(t.status) + "</span>" +
                      (t.requiresApproval ? '<span class="badge warn">APPROVAL</span>' : "") +
                    "</div>" +
                    '<div class="muted" style="font-size:12.5px;">' + esc(t.description) + "</div>" +
                  "</div>" +
                  '<div class="row" style="flex-shrink:0;">' +
                    (t.status === "WAITING_APPROVAL"
                      ? '<button class="btn btn-sm btn-success" data-action="task-approve" data-task-id="' + esc(t.id) + '">Approve</button>' +
                        '<button class="btn btn-sm btn-danger" data-action="task-deny" data-task-id="' + esc(t.id) + '">Deny</button>'
                      : "") +
                    (["FAILED", "BLOCKED"].includes(t.status)
                      ? '<button class="btn btn-sm btn-warn" data-action="task-reconcile" data-decision="retry" data-task-id="' + esc(t.id) + '">Retry</button>' +
                        '<button class="btn btn-sm" data-action="task-reconcile" data-decision="skip" data-task-id="' + esc(t.id) + '">Skip</button>'
                      : "") +
                  "</div>" +
                "</div>"
              ).join("") +
              "</div>") +
        "</div>" +
      "</div>";
  } else if (activeTab === "context") {
    const reasons = contextBundle.selectionReasons || [];
    const excluded = contextBundle.excludedItems || [];
    const assembledPreview = [
      "=== PROJECT SUMMARY ===",
      contextBundle.projectSummary || "(none)",
      contextBundle.workSummary ? "\\n=== WORK SUMMARY ===\\n" + contextBundle.workSummary : "",
      "\\n=== SECURITY CONSTRAINTS ===\\n" + (contextBundle.securityConstraints || []).map((c) => "- " + c).join("\\n"),
      "\\n=== SELECTED MEMORIES (" + (contextBundle.relevantMemories || []).length + ") ===\\n" +
        (contextBundle.relevantMemories || []).map((m) => "[" + m.category + " | " + m.origin + "] " + m.title + ": " + m.content).join("\\n"),
    ].filter(Boolean).join("\\n");

    tabContent =
      '<div class="stack">' +
        '<div class="card stack">' +
          '<div class="card-header"><h3 class="card-title">Context Budget & Sections</h3><span class="mono">' + contextBundle.estimatedChars + " / " + contextBundle.maxChars + " chars (" + pctBudget + "%)</span></div>" +
          '<div class="progress-track"><div class="progress-fill" style="width:' + pctBudget + '%;"></div></div>' +
          '<div class="row"><span class="subtle">Included:</span>' +
            (contextBundle.includedSections || []).map((s) =>
              '<span class="badge ' + (s.truncated ? "warn" : "ok") + '">' + esc(s.name) + " (" + s.includedChars + "c)</span>"
            ).join("") +
          "</div>" +
          ((contextBundle.truncatedSections || []).length > 0
            ? '<div class="row"><span class="subtle">Truncated:</span>' +
              contextBundle.truncatedSections.map((s) => '<span class="badge warn">' + esc(s) + "</span>").join("") +
              "</div>"
            : '<div class="subtle" style="font-size:12px;">No sections truncated under current budget.</div>') +
        "</div>" +
        '<div class="card stack">' +
          '<div class="card-header"><h3 class="card-title">Memory Selection Reasons</h3><span class="badge infra">' + reasons.length + " selected</span></div>" +
          (reasons.length === 0
            ? '<div class="muted">No project memories were selected for this work context.</div>'
            : reasons.map((r) =>
                '<div class="list-item">' +
                  '<div>' +
                    '<div class="row" style="gap:6px;margin-bottom:3px;">' +
                      '<strong>' + esc(r.title) + "</strong>" +
                      '<span class="badge orchestrate">' + esc(r.category) + "</span>" +
                      '<span class="badge">' + esc(r.origin) + "</span>" +
                      '<span class="mono subtle">score ' + esc(r.score) + "</span>" +
                    "</div>" +
                    '<div class="muted" style="font-size:12.5px;">' + esc((r.reasons || []).join(" · ")) + "</div>" +
                  "</div>" +
                  '<span class="mono subtle">' + esc(r.memoryId.slice(0, 8)) + "</span>" +
                "</div>"
              ).join("")) +
        "</div>" +
        '<div class="card stack">' +
          '<div class="card-header"><h3 class="card-title">Excluded / Filtered Items</h3><span class="badge">' + excluded.length + " excluded</span></div>" +
          (excluded.length === 0
            ? '<div class="muted">No items were excluded during context assembly.</div>'
            : excluded.map((ex) =>
                '<div class="list-item">' +
                  '<div><span class="badge warn">' + esc(ex.reason) + '</span> <strong style="margin-left:6px;">' + esc(ex.title) + '</strong> <span class="badge">' + esc(ex.category) + '</span><div class="muted" style="font-size:12px;margin-top:4px;">' + esc(ex.detail) + "</div></div>" +
                "</div>"
              ).join("")) +
        "</div>" +
        '<div class="card stack">' +
          '<div class="card-header"><h3 class="card-title">Assembled Prompt Context (Redacted)</h3></div>' +
          '<div class="pre-box">' + esc(assembledPreview) + "</div>" +
        "</div>" +
      "</div>";
  } else if (activeTab === "report") {
    const rep = snapshot.report;
    tabContent =
      '<div class="card stack">' +
        '<div class="card-header"><h3 class="card-title">Consolidated Work Report</h3><span class="badge ' + statusClass(rep.finalStatus) + '">' + esc(rep.finalStatus) + "</span></div>" +
        '<div class="grid-kpi">' +
          '<div class="kpi-card"><span class="kpi-label">Total</span><span class="kpi-value">' + rep.totalTasks + "</span></div>" +
          '<div class="kpi-card"><span class="kpi-label">Completed</span><span class="kpi-value">' + rep.completedTasks + "</span></div>" +
          '<div class="kpi-card"><span class="kpi-label">Pending/Blocked</span><span class="kpi-value">' + rep.pendingOrBlockedTasks + "</span></div>" +
          '<div class="kpi-card"><span class="kpi-label">Failed</span><span class="kpi-value">' + rep.failedTasks + "</span></div>" +
        "</div>" +
        '<div class="pre-box">' + esc(rep.summary) + "</div>" +
        (rep.completionCriteria && rep.completionCriteria.length > 0
          ? '<div><h4 style="margin:0 0 8px;">Completion Criteria</h4><ul style="margin:0;padding-left:18px;">' +
            rep.completionCriteria.map((c) => "<li>" + esc(c) + "</li>").join("") +
            "</ul></div>"
          : "") +
      "</div>";
  } else {
    const evs = snapshot.events || [];
    tabContent =
      '<div class="card stack">' +
        '<div class="card-header"><h3 class="card-title">Work Lifecycle Events</h3><span class="subtle mono">' + evs.length + " event(s)</span></div>" +
        (evs.length === 0
          ? '<div class="muted">No events recorded.</div>'
          : evs.map((ev) =>
              '<div class="list-item">' +
                '<div><strong>' + esc(ev.eventType) + '</strong><div class="subtle mono" style="font-size:11.5px;">Actor: ' + esc(ev.actor) + (ev.taskId ? " · Task " + esc(ev.taskId.slice(0, 8)) : "") + "</div></div>" +
                '<span class="subtle mono">' + esc(fmtTime(ev.createdAt)) + "</span>" +
              "</div>"
            ).join("")) +
      "</div>";
  }

  const rightInspector = selectedTask
    ? '<div class="card stack">' +
        '<div class="card-header">' +
          '<h3 class="card-title">Task Inspector</h3>' +
          '<span class="badge ' + statusClass(selectedTask.status) + '">' + esc(selectedTask.status) + "</span>" +
        "</div>" +
        '<div><strong>#' + esc(selectedTask.sequence) + " " + esc(selectedTask.title) + "</strong></div>" +
        '<div class="muted" style="font-size:13px;">' + esc(selectedTask.description) + "</div>" +
        '<div class="stack" style="gap:6px;font-size:12.5px;">' +
          '<div class="row" style="justify-content:space-between;"><span class="subtle">Task Key</span><span class="mono">' + esc(selectedTask.planTaskKey) + "</span></div>" +
          '<div class="row" style="justify-content:space-between;"><span class="subtle">Priority</span><span class="badge">' + esc(selectedTask.priority) + "</span></div>" +
          '<div class="row" style="justify-content:space-between;"><span class="subtle">Requires Approval</span><span class="badge ' + (selectedTask.requiresApproval ? "warn" : "ok") + '">' + (selectedTask.requiresApproval ? "YES" : "NO") + "</span></div>" +
          '<div class="row" style="justify-content:space-between;"><span class="subtle">Dependencies</span><span class="mono">' + ((selectedTask.dependencies && selectedTask.dependencies.length > 0) ? esc(selectedTask.dependencies.join(", ")) : "None") + "</span></div>" +
          '<div class="row" style="justify-content:space-between;"><span class="subtle">Attempts</span><span class="mono">' + esc(selectedTask.executionAttempts) + "</span></div>" +
        "</div>" +
        (selectedTask.result && selectedTask.result.summary
          ? '<div><div class="subtle" style="font-size:11.5px;margin-bottom:4px;">Result Summary</div><div class="pre-box">' + esc(selectedTask.result.summary) + "</div></div>"
          : "") +
        (selectedTask.error && selectedTask.error.message
          ? '<div class="alert error"><div><strong>Error (' + esc(selectedTask.error.code) + ')</strong><div style="font-size:12.5px;">' + esc(selectedTask.error.message) + "</div></div></div>"
          : "") +
        '<div class="row">' +
          (selectedTask.status === "WAITING_APPROVAL"
            ? '<button class="btn btn-success" data-action="task-approve" data-task-id="' + esc(selectedTask.id) + '">Approve Task</button>' +
              '<button class="btn btn-danger" data-action="task-deny" data-task-id="' + esc(selectedTask.id) + '">Deny Task</button>'
            : "") +
          (["FAILED", "BLOCKED"].includes(selectedTask.status)
            ? '<button class="btn btn-warn" data-action="task-reconcile" data-decision="retry" data-task-id="' + esc(selectedTask.id) + '">Retry</button>' +
              '<button class="btn" data-action="task-reconcile" data-decision="skip" data-task-id="' + esc(selectedTask.id) + '">Skip</button>' +
              '<button class="btn btn-danger" data-action="task-reconcile" data-decision="cancel" data-task-id="' + esc(selectedTask.id) + '">Cancel</button>'
            : "") +
        "</div>" +
      "</div>"
    : '<div class="card"><div class="muted">Select a task node or ledger row to inspect details.</div></div>';

  const pendingApprovalsHtml = approvals && approvals.filter((a) => a.status === "PENDING").length > 0
    ? '<div class="alert warning">' +
        '<div><strong>Pending Human Approval</strong><div style="font-size:12.5px;">' +
          approvals.filter((a) => a.status === "PENDING").length + " operation(s) in this work await your explicit approval before execution." +
        "</div></div>" +
        '<button class="btn btn-sm btn-warn" data-action="go-activity">Open Approval Center</button>' +
      "</div>"
    : "";

  container.innerHTML =
    '<div class="view-container">' +
      '<div class="view-header">' +
        '<div><h2>Task Planner & Dual-Ledger</h2><p>Inspect DAG topology, execution ledger, context budgets, and consolidated outcomes.</p></div>' +
        '<div class="row">' +
          '<select id="planner-work-select" style="width:280px;">' +
            works.map((w) =>
              '<option value="' + esc(w.id) + '"' + (w.id === selectedWorkId ? " selected" : "") + ">" + esc(w.title) + " (" + esc(w.status) + ")</option>"
            ).join("") +
          "</select>" +
        "</div>" +
      "</div>" +
      pendingApprovalsHtml +
      '<div class="card">' +
        '<div class="row" style="justify-content:space-between;align-items:flex-start;">' +
          '<div style="max-width:760px;">' +
            '<div class="row" style="gap:8px;margin-bottom:6px;">' +
              '<h3 style="margin:0;font-size:17px;">' + esc(work.title) + "</h3>" +
              '<span class="badge ' + statusClass(work.status) + '">' + esc(work.status) + "</span>" +
              '<span class="badge">' + esc(work.priority) + "</span>" +
            "</div>" +
            '<div class="muted">' + esc(work.objective) + "</div>" +
          "</div>" +
          '<div class="row">' +
            (work.status === "DRAFT"
              ? '<button class="btn btn-primary" data-action="planner-plan">Plan Work</button>'
              : "") +
            (work.status === "READY"
              ? '<button class="btn btn-primary" data-action="planner-run">Run Work</button>'
              : "") +
            (["PAUSED", "BLOCKED"].includes(work.status)
              ? '<button class="btn btn-success" data-action="planner-resume">Resume Work</button>'
              : "") +
            (["READY", "RUNNING"].includes(work.status)
              ? '<button class="btn btn-warn" data-action="planner-pause">Pause</button>'
              : "") +
            (!["COMPLETED", "CANCELLED"].includes(work.status)
              ? '<button class="btn btn-danger" data-action="planner-cancel">Cancel</button>'
              : "") +
          "</div>" +
        "</div>" +
      "</div>" +
      '<div class="tabs">' +
        '<button class="tab-btn ' + (activeTab === "dag" ? "active" : "") + '" data-action="planner-tab" data-tab="dag">DAG & Task Ledger</button>' +
        '<button class="tab-btn ' + (activeTab === "context" ? "active" : "") + '" data-action="planner-tab" data-tab="context">Context Inspector (' + pctBudget + '%)</button>' +
        '<button class="tab-btn ' + (activeTab === "report" ? "active" : "") + '" data-action="planner-tab" data-tab="report">Consolidated Report</button>' +
        '<button class="tab-btn ' + (activeTab === "history" ? "active" : "") + '" data-action="planner-tab" data-tab="history">Work Events</button>' +
      "</div>" +
      '<div class="grid-dual-ledger">' +
        "<div>" + tabContent + "</div>" +
        "<div>" + rightInspector + "</div>" +
      "</div>" +
    "</div>";

  container.querySelector("#planner-work-select")?.addEventListener("change", (ev) => {
    ctx.state.selectedWorkId = ev.target.value;
    ctx.state.selectedTaskId = null;
    ctx.refresh();
  });

  container.addEventListener("click", async (ev) => {
    const el = ev.target.closest("[data-action]");
    if (!el) return;
    const action = el.getAttribute("data-action");
    try {
      if (action === "planner-tab") {
        ctx.state.plannerTab = el.getAttribute("data-tab");
        ctx.refresh();
      } else if (action === "select-task") {
        ctx.state.selectedTaskId = el.getAttribute("data-task-id");
        ctx.refresh();
      } else if (action === "go-activity") {
        ctx.navigate("activity");
      } else if (action === "planner-plan") {
        await apiRequest("/api/works/" + encodeURIComponent(selectedWorkId) + "/plan", { method: "POST", body: {} });
        toast("Plan generated and validated");
        ctx.refresh();
      } else if (action === "planner-run") {
        toast("Executing work...");
        await apiRequest("/api/works/" + encodeURIComponent(selectedWorkId) + "/run", { method: "POST", body: {} });
        toast("Work execution cycle finished");
        ctx.refresh();
      } else if (action === "planner-resume") {
        await apiRequest("/api/works/" + encodeURIComponent(selectedWorkId) + "/resume", { method: "POST", body: {} });
        toast("Work resumed");
        ctx.refresh();
      } else if (action === "planner-pause") {
        await apiRequest("/api/works/" + encodeURIComponent(selectedWorkId) + "/pause", { method: "POST", body: {} });
        toast("Work paused");
        ctx.refresh();
      } else if (action === "planner-cancel") {
        await apiRequest("/api/works/" + encodeURIComponent(selectedWorkId) + "/cancel", { method: "POST", body: {} });
        toast("Work cancelled");
        ctx.refresh();
      } else if (action === "task-approve") {
        const tid = el.getAttribute("data-task-id");
        await apiRequest("/api/works/" + encodeURIComponent(selectedWorkId) + "/tasks/" + encodeURIComponent(tid) + "/approve", { method: "POST", body: { actor: "human-operator" } });
        toast("Task approved");
        ctx.refresh();
      } else if (action === "task-deny") {
        const tid = el.getAttribute("data-task-id");
        await apiRequest("/api/works/" + encodeURIComponent(selectedWorkId) + "/tasks/" + encodeURIComponent(tid) + "/deny", { method: "POST", body: { actor: "human-operator", reason: "Denied in Task Planner" } });
        toast("Task denied");
        ctx.refresh();
      } else if (action === "task-reconcile") {
        const tid = el.getAttribute("data-task-id");
        const decision = el.getAttribute("data-decision");
        await apiRequest("/api/works/" + encodeURIComponent(selectedWorkId) + "/tasks/" + encodeURIComponent(tid) + "/reconcile", { method: "POST", body: { decision, actor: "human-operator" } });
        toast("Task reconciled: " + decision);
        ctx.refresh();
      }
    } catch (err) {
      toast(err.message, "err");
    }
  });
}
`;
