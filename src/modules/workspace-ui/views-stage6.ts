export const VIEWS_STAGE6_JS = `
import { apiRequest, esc, fmtTime, statusClass, toast } from "/assets/api.js";

const ORDER_STATUSES = [
  "ALL",
  "OPEN",
  "ASSIGNED",
  "IN_PROGRESS",
  "IN_REVIEW",
  "CHANGES_REQUESTED",
  "APPROVED",
  "ESCALATED_TO_HUMAN",
  "CLOSED",
  "CANCELLED",
];

function fmtProgress(progress) {
  if (!progress) return "Unavailable";
  if (progress.totalWorkItems === 0 && progress.totalTasks === 0) {
    return "No WorkItems linked yet";
  }
  const pct = progress.percentComplete === null ? "N/A" : progress.percentComplete + "%";
  return (
    pct +
    " · " +
    progress.completedTasks +
    "/" +
    progress.totalTasks +
    " tasks · " +
    progress.completedWorkItems +
    "/" +
    progress.totalWorkItems +
    " WorkItems"
  );
}

export async function renderWorkOrdersView(container, ctx) {
  const qs = new URLSearchParams();
  if (ctx.state.selectedProjectId) qs.set("projectId", ctx.state.selectedProjectId);
  if (ctx.state.workOrderStatusFilter && ctx.state.workOrderStatusFilter !== "ALL") {
    qs.set("status", ctx.state.workOrderStatusFilter);
  }

  const [{ workOrders }, actorsRes] = await Promise.all([
    apiRequest("/api/workorders" + (qs.toString() ? "?" + qs.toString() : "")),
    apiRequest("/api/actors").catch(() => ({ currentActor: null, actors: [] })),
  ]);

  if (!ctx.state.selectedWorkOrderId && workOrders.length > 0) {
    ctx.state.selectedWorkOrderId = workOrders[0].order.orderId;
  }

  let selectedSnap = null;
  let detailError = null;
  if (ctx.state.selectedWorkOrderId) {
    try {
      const detailQs = ctx.state.selectedProjectId
        ? "?projectId=" + encodeURIComponent(ctx.state.selectedProjectId)
        : "";
      const detailRes = await apiRequest(
        "/api/workorders/" + encodeURIComponent(ctx.state.selectedWorkOrderId) + detailQs,
      );
      selectedSnap = detailRes.snapshot;
    } catch (err) {
      detailError = err.message || "Unable to load selected WorkOrder";
      ctx.state.selectedWorkOrderId = null;
    }
  }

  const actors = actorsRes.actors || [];
  const currentActor = actorsRes.currentActor;

  const projectOptions = (ctx.state.projects || [])
    .map(
      (p) =>
        '<option value="' +
        esc(p.id) +
        '"' +
        (p.id === ctx.state.selectedProjectId ? " selected" : "") +
        ">" +
        esc(p.name) +
        "</option>",
    )
    .join("");

  const actorOptions = ['<option value="">Unassigned</option>']
    .concat(
      actors
        .filter((a) => a.active)
        .map(
          (a) =>
            '<option value="' +
            esc(a.actorId) +
            '">' +
            esc(a.displayName) +
            " (" +
            esc(a.actorKind) +
            ")</option>",
        ),
    )
    .join("");

  const statusChips = ORDER_STATUSES.map(
    (s) =>
      '<button type="button" class="btn btn-sm' +
      ((ctx.state.workOrderStatusFilter || "ALL") === s ? " btn-primary" : "") +
      '" data-wo-filter="' +
      s +
      '">' +
      s +
      "</button>",
  ).join("");

  const listHtml =
    workOrders.length === 0
      ? '<div class="muted">No WorkOrders recorded for the current filter. Create one below to start a governed multi-agent lifecycle.</div>'
      : workOrders
          .map((item) => {
            const o = item.order;
            const active = o.orderId === ctx.state.selectedWorkOrderId;
            return (
              '<div class="list-item clickable' +
              (active ? " active-row" : "") +
              '" data-select-wo="' +
              esc(o.orderId) +
              '">' +
              '<div style="min-width:0;flex:1;">' +
              '<div class="row" style="gap:6px;">' +
              '<strong class="mono">' +
              esc(o.orderId) +
              "</strong>" +
              '<span class="badge ' +
              statusClass(o.status) +
              '">' +
              esc(o.status) +
              "</span>" +
              '<span class="badge ' +
              statusClass(o.riskLevel) +
              '">' +
              esc(o.riskLevel) +
              "</span>" +
              (item.pendingApprovalsCount > 0
                ? '<span class="badge warn">' + item.pendingApprovalsCount + " APPROVAL</span>"
                : "") +
              "</div>" +
              '<div class="muted" style="font-size:12.5px;margin-top:4px;">' +
              esc(o.objective.slice(0, 140)) +
              "</div>" +
              '<div class="subtle mono" style="font-size:11px;margin-top:3px;">' +
              esc(fmtProgress(item.progress)) +
              " · Assigned: " +
              esc(o.assignedTo || "unassigned") +
              "</div>" +
              "</div>" +
              "</div>"
            );
          })
          .join("");

  const detailHtml = detailError
    ? '<div class="alert error"><div><strong>WorkOrder unavailable</strong><div>' +
      esc(detailError) +
      "</div></div></div>"
    : !selectedSnap
      ? '<div class="card"><div class="muted">Select a WorkOrder to inspect linked WorkItems, real progress, pending human approvals, RunReceipts, ReviewVerdicts, and closure gates.</div></div>'
      : renderWorkOrderDetail(selectedSnap);

  container.innerHTML =
    '<div class="view-container">' +
    '<div class="view-header">' +
    "<div><h2>Work Orders & Lifecycle</h2><p>Governed WorkOrder ↔ WorkItem execution, human approvals, independent review verdicts, and verifiable closure.</p></div>" +
    '<div class="row">' +
    (currentActor
      ? '<span class="badge ok mono">Operator: ' +
        esc(currentActor.actorId) +
        " (" +
        esc(currentActor.actorKind) +
        ")</span>"
      : '<span class="badge warn">Operator identity unavailable</span>') +
    "</div>" +
    "</div>" +
    '<div class="card stack">' +
    '<div class="card-header"><h3 class="card-title">Registered Principals (' +
    actors.length +
    ")</h3></div>" +
    (actors.length === 0
      ? '<div class="muted">No principals available.</div>'
      : '<div class="row" style="gap:8px;flex-wrap:wrap;">' +
        actors
          .map(
            (a) =>
              '<span class="badge ' +
              (a.active ? "active" : "danger") +
              ' mono">' +
              esc(a.actorId) +
              " · " +
              esc(a.actorKind) +
              (a.active ? "" : " [REVOKED]") +
              "</span>",
          )
          .join("") +
        "</div>") +
    "</div>" +
    '<div class="card stack">' +
    '<div class="card-header"><h3 class="card-title">Create Integrated WorkOrder</h3></div>' +
    '<form id="wo-create-form" class="stack">' +
    '<div class="grid-2">' +
    '<div><label class="subtle">Project (required for linked WorkItems)</label><select id="wo-project">' +
    (projectOptions || '<option value="">No active projects registered</option>') +
    "</select></div>" +
    '<div><label class="subtle">Assign To</label><select id="wo-assignee">' +
    actorOptions +
    "</select></div>" +
    "</div>" +
    '<div><label class="subtle">Objective</label><input id="wo-objective" type="text" required placeholder="Describe the verifiable objective..." /></div>' +
    '<div><label class="subtle">Acceptance Criteria (one per line)</label><textarea id="wo-criteria" rows="2" required placeholder="Typecheck and tests pass&#10;Review verdict approved"></textarea></div>' +
    '<div class="row" style="justify-content:space-between;">' +
    '<div class="row" style="gap:10px;">' +
    '<label class="subtle">Declared Risk: <select id="wo-risk"><option value="LOW">LOW</option><option value="MEDIUM" selected>MEDIUM</option><option value="HIGH">HIGH</option><option value="CRITICAL">CRITICAL</option></select></label>' +
    '<label class="row" style="gap:6px;font-size:12.5px;"><input id="wo-create-item" type="checkbox" checked /> Auto-create & plan linked WorkItem</label>' +
    "</div>" +
    '<button type="submit" class="btn btn-primary">Create WorkOrder</button>' +
    "</div>" +
    "</form>" +
    "</div>" +
    '<div class="row" style="gap:6px;flex-wrap:wrap;">' +
    statusChips +
    "</div>" +
    '<div class="grid-2" style="align-items:start;">' +
    '<div class="card stack"><div class="card-header"><h3 class="card-title">WorkOrders (' +
    workOrders.length +
    ")</h3></div>" +
    listHtml +
    "</div>" +
    '<div class="stack">' +
    detailHtml +
    "</div>" +
    "</div>" +
    "</div>";

  // Bind status filters
  container.querySelectorAll("[data-wo-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      ctx.state.workOrderStatusFilter = btn.getAttribute("data-wo-filter") || "ALL";
      ctx.refresh();
    });
  });

  // Bind WorkOrder selection
  container.querySelectorAll("[data-select-wo]").forEach((row) => {
    row.addEventListener("click", () => {
      ctx.state.selectedWorkOrderId = row.getAttribute("data-select-wo");
      ctx.refresh();
    });
  });

  // Bind Create WorkOrder
  container.querySelector("#wo-create-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const projectId = container.querySelector("#wo-project")?.value || null;
    const assignedTo = container.querySelector("#wo-assignee")?.value || null;
    const objective = (container.querySelector("#wo-objective")?.value || "").trim();
    const rawCriteria = (container.querySelector("#wo-criteria")?.value || "")
      .split(/\\r?\\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const riskLevel = container.querySelector("#wo-risk")?.value || "MEDIUM";
    const createDefaultWorkItem = Boolean(container.querySelector("#wo-create-item")?.checked);
    if (!objective || rawCriteria.length === 0) {
      toast("Objective and at least one acceptance criterion are required", "err");
      return;
    }
    try {
      const res = await apiRequest("/api/workorders", {
        method: "POST",
        body: {
          projectId,
          assignedTo,
          objective,
          acceptanceCriteria: rawCriteria,
          riskLevel,
          createDefaultWorkItem: Boolean(projectId && createDefaultWorkItem),
          autoPlan: true,
        },
      });
      ctx.state.selectedWorkOrderId = res.snapshot.order.orderId;
      toast("Created WorkOrder " + res.snapshot.order.orderId);
      ctx.refresh();
    } catch (err) {
      toast(err.message, "err");
    }
  });

  if (selectedSnap) {
    bindDetailHandlers(container, selectedSnap, ctx);
  }
}

function renderWorkOrderDetail(snap) {
  const o = snap.order;
  const p = snap.progress;
  const pct = p.percentComplete;
  const terminal = o.status === "CLOSED" || o.status === "CANCELLED";

  const approvalsHtml =
    snap.pendingApprovals.length === 0
      ? ""
      : '<div class="card stack">' +
        '<div class="card-header"><h3 class="card-title">Pending Human Approvals (' +
        snap.pendingApprovals.length +
        ")</h3></div>" +
        snap.pendingApprovals
          .map(
            (a) =>
              '<div class="list-item">' +
              '<div style="min-width:0;flex:1;">' +
              '<strong>' +
              esc(a.operation) +
              '</strong> <span class="badge warn">PENDING</span>' +
              '<div class="muted" style="font-size:12px;">' +
              esc(a.reason) +
              "</div>" +
              '<div class="subtle mono" style="font-size:11px;">Work ' +
              esc(a.workId) +
              " · Requested by " +
              esc(a.requestedBy) +
              "</div>" +
              "</div>" +
              '<div class="row">' +
              '<button class="btn btn-sm btn-primary" data-wo-approve="' +
              esc(a.id) +
              '">Approve</button>' +
              '<button class="btn btn-sm" data-wo-deny="' +
              esc(a.id) +
              '">Deny</button>' +
              "</div>" +
              "</div>",
          )
          .join("") +
        "</div>";

  const workItemsHtml =
    snap.workItems.length === 0
      ? '<div class="muted">No linked WorkItems yet.</div>'
      : snap.workItems
          .map((ws) => {
            const doneCount = ws.tasks.filter((t) => t.status === "COMPLETED").length;
            return (
              '<div class="list-item clickable" data-open-linked-work="' +
              esc(ws.work.id) +
              '">' +
              '<div style="min-width:0;flex:1;">' +
              "<strong>" +
              esc(ws.work.title) +
              "</strong> " +
              '<span class="badge ' +
              statusClass(ws.work.status) +
              '">' +
              esc(ws.work.status) +
              "</span>" +
              '<div class="subtle mono" style="font-size:11px;">' +
              esc(ws.work.id) +
              " · " +
              doneCount +
              "/" +
              ws.tasks.length +
              " tasks completed</div>" +
              "</div>" +
              '<span class="btn btn-sm">Inspect Plan</span>' +
              "</div>"
            );
          })
          .join("");

  const receiptsHtml =
    snap.receipts.length === 0
      ? '<div class="muted">No RunReceipts recorded yet.</div>'
      : snap.receipts
          .map(
            (r) =>
              '<div class="list-item">' +
              '<div style="min-width:0;flex:1;">' +
              '<span class="mono"><strong>' +
              esc(r.receiptId) +
              "</strong></span> " +
              '<span class="badge ' +
              (r.checksPassed ? "active" : "danger") +
              '">' +
              (r.checksPassed ? "CHECKS PASSED" : "CHECKS FAILED") +
              "</span>" +
              '<div class="muted" style="font-size:12px;">' +
              esc(r.resultsSummary) +
              "</div>" +
              '<div class="subtle mono" style="font-size:11px;">Actor: ' +
              esc(r.actorId) +
              " · " +
              esc(fmtTime(r.createdAt)) +
              "</div>" +
              "</div>" +
              "</div>",
          )
          .join("");

  const verdictsHtml =
    snap.verdicts.length === 0
      ? '<div class="muted">No independent ReviewVerdicts recorded yet.</div>'
      : snap.verdicts
          .map(
            (v) =>
              '<div class="list-item">' +
              '<div style="min-width:0;flex:1;">' +
              '<span class="badge ' +
              statusClass(v.outcome) +
              '">' +
              esc(v.outcome) +
              "</span> " +
              '<span class="mono subtle">' +
              esc(v.reviewerId) +
              " (" +
              esc(v.reviewerKind) +
              ")</span>" +
              '<div class="muted" style="font-size:12px;">' +
              esc(v.justification) +
              "</div>" +
              '<div class="subtle mono" style="font-size:11px;">Receipt: ' +
              esc(v.receiptId || "none") +
              " · " +
              esc(fmtTime(v.createdAt)) +
              "</div>" +
              "</div>" +
              "</div>",
          )
          .join("");

  const blockersHtml =
    snap.closureBlockers.length === 0
      ? '<div class="badge active">Ready for governed closure</div>'
      : '<ul style="margin:4px 0 0;padding-left:18px;font-size:12.5px;" class="muted">' +
        snap.closureBlockers.map((b) => "<li>" + esc(b) + "</li>").join("") +
        "</ul>";

  return (
    '<div class="card stack">' +
    '<div class="card-header">' +
    '<div><h3 class="card-title mono">' +
    esc(o.orderId) +
    '</h3><div class="subtle mono" style="font-size:11px;">Correlation: ' +
    esc(o.correlationId) +
    " · Created by " +
    esc(o.createdBy) +
    " · Assigned: " +
    esc(o.assignedTo || "unassigned") +
    "</div></div>" +
    '<div class="row">' +
    '<span class="badge ' +
    statusClass(o.status) +
    '">' +
    esc(o.status) +
    "</span>" +
    '<span class="badge ' +
    statusClass(o.riskLevel) +
    '">' +
    esc(o.riskLevel) +
    "</span>" +
    "</div>" +
    "</div>" +
    '<div><strong>Objective:</strong> ' +
    esc(o.objective) +
    "</div>" +
    '<div><div class="row" style="justify-content:space-between;font-size:12px;"><span class="subtle">Real Persisted Progress</span><span class="mono">' +
    esc(fmtProgress(p)) +
    "</span></div>" +
    (pct !== null
      ? '<div style="height:8px;background:var(--surface-2);border-radius:4px;overflow:hidden;margin-top:4px;"><div style="height:100%;width:' +
        pct +
        '%;background:var(--accent);"></div></div>'
      : "") +
    "</div>" +
    (!terminal
      ? '<div class="row" style="gap:8px;flex-wrap:wrap;">' +
        '<button class="btn btn-sm btn-primary" data-wo-action="execute">Execute Linked WorkItems</button>' +
        '<button class="btn btn-sm" data-wo-action="recover">Recover Interrupted</button>' +
        '<button class="btn btn-sm" data-wo-action="cancel">Cancel WorkOrder</button>' +
        "</div>"
      : "") +
    "</div>" +
    approvalsHtml +
    '<div class="card stack"><div class="card-header"><h3 class="card-title">Linked WorkItems (' +
    snap.workItems.length +
    ")</h3></div>" +
    workItemsHtml +
    "</div>" +
    '<div class="card stack"><div class="card-header"><h3 class="card-title">RunReceipts (' +
    snap.receipts.length +
    ")</h3></div>" +
    receiptsHtml +
    "</div>" +
    '<div class="card stack"><div class="card-header"><h3 class="card-title">Independent ReviewVerdicts (' +
    snap.verdicts.length +
    ")</h3></div>" +
    verdictsHtml +
    (!terminal && snap.receipts.length > 0
      ? '<form id="wo-review-form" class="stack" style="margin-top:8px;padding-top:8px;border-top:1px solid var(--border);">' +
        '<div class="row" style="gap:8px;">' +
        '<select id="wo-review-outcome"><option value="APPROVED">APPROVED</option><option value="CHANGES_REQUESTED">CHANGES_REQUESTED</option><option value="REJECTED">REJECTED</option></select>' +
        '<input id="wo-review-justification" type="text" required placeholder="Verification justification..." style="flex:1;" />' +
        '<button type="submit" class="btn btn-sm btn-primary">Submit Verdict</button>' +
        "</div>" +
        "</form>"
      : "") +
    "</div>" +
    '<div class="card stack">' +
    '<div class="card-header"><h3 class="card-title">Closure Gate</h3></div>' +
    blockersHtml +
    (!terminal
      ? '<form id="wo-close-form" class="row" style="margin-top:6px;">' +
        '<input id="wo-close-summary" type="text" required placeholder="Final closure summary..." style="flex:1;" />' +
        '<button type="submit" class="btn btn-sm btn-primary"' +
        (snap.canClose ? "" : " disabled") +
        ">Close WorkOrder</button>" +
        "</form>"
      : o.closureSummary
        ? '<div class="muted"><strong>Closure Summary:</strong> ' + esc(o.closureSummary) + "</div>"
        : "") +
    "</div>" +
    '<div class="card stack"><div class="card-header"><h3 class="card-title">Immutable Transition Log (' +
    snap.transitions.length +
    ")</h3></div>" +
    snap.transitions
      .slice(-8)
      .reverse()
      .map(
        (t) =>
          '<div class="list-item"><div><strong>' +
          esc(t.fromStatus || "INIT") +
          " → " +
          esc(t.toStatus) +
          '</strong><div class="subtle mono" style="font-size:11px;">' +
          esc(t.actorId) +
          " · " +
          esc(t.reason) +
          '</div></div><span class="subtle mono">' +
          esc(fmtTime(t.createdAt)) +
          "</span></div>",
      )
      .join("") +
    "</div>"
  );
}

function bindDetailHandlers(container, snap, ctx) {
  const orderId = snap.order.orderId;

  container.querySelectorAll("[data-open-linked-work]").forEach((row) => {
    row.addEventListener("click", () => {
      ctx.state.selectedWorkId = row.getAttribute("data-open-linked-work");
      ctx.navigate("planner");
    });
  });

  container.querySelectorAll("[data-wo-action]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const action = btn.getAttribute("data-wo-action");
      try {
        await apiRequest("/api/workorders/" + encodeURIComponent(orderId) + "/" + action, {
          method: "POST",
          body: {},
        });
        toast("WorkOrder " + action + " completed");
        ctx.refresh();
      } catch (err) {
        toast(err.message, "err");
      }
    });
  });

  container.querySelectorAll("[data-wo-approve]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-wo-approve");
      try {
        await apiRequest("/api/approvals/" + encodeURIComponent(id) + "/decide", {
          method: "POST",
          body: { decision: "APPROVED", note: "Approved in Work Orders console" },
        });
        toast("Approval granted");
        await ctx.reloadProjects();
        ctx.refresh();
      } catch (err) {
        toast(err.message, "err");
      }
    });
  });

  container.querySelectorAll("[data-wo-deny]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-wo-deny");
      try {
        await apiRequest("/api/approvals/" + encodeURIComponent(id) + "/decide", {
          method: "POST",
          body: { decision: "DENIED", note: "Denied in Work Orders console" },
        });
        toast("Approval denied");
        await ctx.reloadProjects();
        ctx.refresh();
      } catch (err) {
        toast(err.message, "err");
      }
    });
  });

  container.querySelector("#wo-review-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const outcome = container.querySelector("#wo-review-outcome")?.value || "APPROVED";
    const justification = (container.querySelector("#wo-review-justification")?.value || "").trim();
    const latestReceiptId = snap.receipts[0]?.receiptId || null;
    try {
      await apiRequest("/api/workorders/" + encodeURIComponent(orderId) + "/review", {
        method: "POST",
        body: {
          receiptId: latestReceiptId,
          outcome,
          evaluatedCriteria: snap.order.acceptanceCriteria.length
            ? snap.order.acceptanceCriteria
            : ["Verified execution evidence"],
          justification,
        },
      });
      toast("Review verdict recorded (" + outcome + ")");
      ctx.refresh();
    } catch (err) {
      toast(err.message, "err");
    }
  });

  container.querySelector("#wo-close-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const closureSummary = (container.querySelector("#wo-close-summary")?.value || "").trim();
    try {
      await apiRequest("/api/workorders/" + encodeURIComponent(orderId) + "/close", {
        method: "POST",
        body: { closureSummary },
      });
      toast("WorkOrder closed cleanly");
      ctx.refresh();
    } catch (err) {
      toast(err.message, "err");
    }
  });
}
`;
