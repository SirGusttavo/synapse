export const VIEWS_STAGE4_JS = `
import { apiRequest, esc, fmtTime, statusClass, toast } from "/assets/api.js";

export async function renderAutonomyView(container, ctx) {
  const tab = ctx.state.autonomyTab || "center";
  const [statusData, schedData, resData] = await Promise.all([
    apiRequest("/api/autonomy/status"),
    apiRequest("/api/schedules"),
    apiRequest("/api/resources"),
  ]);

  const d = statusData.daemon;
  const r = resData.snapshot;
  const schedules = schedData.schedules || [];
  const runs = schedData.runs || [];

  let bodyHtml = "";
  if (tab === "center") {
    bodyHtml =
      '<div class="stack">' +
        '<div class="grid-kpi">' +
          '<div class="kpi-card"><span class="kpi-label">Daemon State</span><span class="kpi-value" style="font-size:20px;">' + esc(d.state) + '</span><span class="kpi-sub">PID: ' + esc(d.pid || "-") + ' · Lease: ' + (d.leaseActive ? "ACTIVE" : "NONE") + "</span></div>" +
          '<div class="kpi-card"><span class="kpi-label">Autonomy Mode</span><span class="kpi-value" style="font-size:20px;color:var(--role-orchestrate);">' + esc(d.autonomyMode) + '</span><span class="kpi-sub">Governed by PolicyEngine</span></div>' +
          '<div class="kpi-card"><span class="kpi-label">Active Schedules</span><span class="kpi-value">' + statusData.schedulesSummary.active + '</span><span class="kpi-sub">' + statusData.schedulesSummary.total + " total · " + statusData.schedulesSummary.paused + " paused</span></div>" +
          '<div class="kpi-card"><span class="kpi-label">Daily Tokens</span><span class="kpi-value">' + r.tokensUsedToday + '</span><span class="kpi-sub">Limit: ' + r.limits.maxDailyTokens + " · Paid: " + (r.limits.allowPaidProviders ? "OPT-IN" : "BLOCKED") + "</span></div>" +
        "</div>" +
        '<div class="card stack">' +
          '<div class="card-header"><h3 class="card-title">Daemon & Autonomy Control</h3><span class="badge ' + (d.state === "RUNNING" ? "active" : d.state === "PAUSED" ? "warn" : "") + '">' + esc(d.state) + "</span></div>" +
          '<div class="row" style="justify-content:space-between;">' +
            '<div class="row">' +
              (d.state === "STOPPED" ? '<button class="btn btn-primary" data-action="daemon-ctrl" data-verb="start">Start Daemon</button>' : "") +
              (d.state === "RUNNING" ? '<button class="btn btn-warn" data-action="daemon-ctrl" data-verb="pause">Pause Daemon</button>' : "") +
              (d.state === "PAUSED" ? '<button class="btn btn-success" data-action="daemon-ctrl" data-verb="resume">Resume Daemon</button>' : "") +
              (d.state !== "STOPPED" ? '<button class="btn btn-danger" data-action="daemon-ctrl" data-verb="stop">Stop Daemon</button>' : "") +
              '<button class="btn" data-action="run-radar-now">Run Knowledge Radar Now</button>' +
            "</div>" +
            '<div class="row">' +
              '<span class="subtle" style="font-size:12px;">Mode:</span>' +
              ["OBSERVE", "PREPARE", "EXECUTE"].map((m) =>
                '<button class="btn btn-sm ' + (d.autonomyMode === m ? "btn-primary" : "") + '" data-action="set-daemon-mode" data-mode="' + m + '">' + m + "</button>"
              ).join("") +
            "</div>" +
          "</div>" +
        "</div>" +
        '<div class="card stack">' +
          '<div class="card-header"><h3 class="card-title">Recent Autonomous Executions</h3><span class="subtle mono">' + runs.length + " run(s)</span></div>" +
          (runs.length === 0
            ? '<div class="muted">No scheduled executions recorded yet. Create an automation or run Knowledge Radar.</div>'
            : runs.slice(0, 8).map((run) =>
                '<div class="list-item">' +
                  '<div style="min-width:0;flex:1;">' +
                    '<div class="row" style="gap:8px;margin-bottom:3px;"><span class="badge ' + statusClass(run.status) + '">' + esc(run.status) + '</span><span class="mono">sched:' + esc(run.scheduleId.slice(0, 8)) + '</span><span class="subtle mono">attempt #' + esc(run.attempt) + "</span></div>" +
                    '<div class="muted" style="font-size:12.5px;">' + esc(run.summary || run.error || "Running...") + "</div>" +
                  "</div>" +
                  '<span class="subtle mono">' + esc(fmtTime(run.startedAt)) + "</span>" +
                "</div>"
              ).join("")) +
        "</div>" +
      "</div>";
  } else if (tab === "automations") {
    bodyHtml =
      '<div class="stack">' +
        '<div class="card" style="display:' + (ctx.state.showAddSchedule ? "block" : "none") + ';">' +
          '<div class="card-header"><h3 class="card-title">Create Persistent Automation</h3><button class="btn btn-sm" data-action="toggle-add-sched">Close</button></div>' +
          '<form id="add-schedule-form" class="stack">' +
            '<div class="form-grid">' +
              '<div class="field"><label>Name</label><input type="text" name="name" required placeholder="e.g. Daily AI & Back-end Radar" /></div>' +
              '<div class="field"><label>Job Type</label><select name="jobKind"><option value="KNOWLEDGE_RADAR">KNOWLEDGE_RADAR</option><option value="DAILY_BRIEFING">DAILY_BRIEFING</option><option value="LEARNING_REVIEW">LEARNING_REVIEW</option><option value="WORK_PLAN">WORK_PLAN</option></select></div>' +
              '<div class="field"><label>Frequency</label><select name="scheduleKind"><option value="INTERVAL">INTERVAL (Minutes)</option><option value="DAILY">DAILY (HH:MM)</option><option value="WEEKLY">WEEKLY</option></select></div>' +
              '<div class="field"><label>Interval (min) / Time (HH:MM)</label><div class="row"><input type="number" name="intervalMinutes" value="60" min="1" style="width:110px;" /><input type="text" name="timeOfDay" value="08:00" placeholder="08:00" style="width:110px;" /></div></div>' +
              '<div class="field"><label>Autonomy Mode</label><select name="autonomyMode"><option value="OBSERVE" selected>OBSERVE (Read/Research only)</option><option value="PREPARE">PREPARE (Draft plans & studies)</option><option value="EXECUTE">EXECUTE (Policy-gated execution)</option></select></div>' +
              '<div class="field"><label>Missed Run Policy</label><select name="missedRunPolicy"><option value="RUN_ONCE" selected>RUN_ONCE</option><option value="SKIP">SKIP</option><option value="RUN_IF_RELEVANT">RUN_IF_RELEVANT</option><option value="REQUIRE_APPROVAL">REQUIRE_APPROVAL</option></select></div>' +
            "</div>" +
            '<div class="field"><label>Objective</label><textarea name="objective" required placeholder="Describe what this autonomous schedule should monitor or accomplish..."></textarea></div>' +
            '<div class="row" style="justify-content:flex-end;"><button type="submit" class="btn btn-primary">Save Schedule</button></div>' +
          "</form>" +
        "</div>" +
        '<div class="row" style="justify-content:space-between;"><span class="subtle mono">' + schedules.length + ' schedule(s) persisted in SQLite</span><button class="btn btn-primary" data-action="toggle-add-sched">+ New Automation</button></div>' +
        (schedules.length === 0
          ? '<div class="empty-state"><h3>No automations configured</h3><p>Create a persistent schedule to run Knowledge Radar, Daily Briefings, or governed Work Plans automatically.</p></div>'
          : '<div class="stack">' +
            schedules.map((s) =>
              '<div class="list-item">' +
                '<div style="min-width:0;flex:1;">' +
                  '<div class="row" style="gap:8px;margin-bottom:4px;"><strong>' + esc(s.name) + '</strong><span class="badge ' + statusClass(s.status) + '">' + esc(s.status) + '</span><span class="badge infra">' + esc(s.jobKind) + '</span><span class="badge orchestrate">' + esc(s.autonomyMode) + "</span></div>" +
                  '<div class="muted" style="font-size:12.5px;">' + esc(s.objective) + "</div>" +
                  '<div class="subtle mono" style="font-size:11.5px;margin-top:4px;">' + esc(s.scheduleKind) + " · missed=" + esc(s.missedRunPolicy) + " · next=" + esc(fmtTime(s.nextRunAt)) + " · last=" + esc(s.lastRunStatus || "-") + "</div>" +
                "</div>" +
                '<div class="row">' +
                  '<button class="btn btn-sm btn-primary" data-action="sched-run-now" data-id="' + esc(s.id) + '">Run Now</button>' +
                  (s.status === "ACTIVE" ? '<button class="btn btn-sm btn-warn" data-action="sched-verb" data-verb="pause" data-id="' + esc(s.id) + '">Pause</button>' : '<button class="btn btn-sm btn-success" data-action="sched-verb" data-verb="resume" data-id="' + esc(s.id) + '">Resume</button>') +
                  '<button class="btn btn-sm btn-danger" data-action="sched-delete" data-id="' + esc(s.id) + '">Delete</button>' +
                "</div>" +
              "</div>"
            ).join("") +
            "</div>") +
      "</div>";
  } else {
    bodyHtml =
      '<div class="stack">' +
        '<div class="grid-kpi">' +
          '<div class="kpi-card"><span class="kpi-label">Process Memory RSS</span><span class="kpi-value">' + r.memoryRssMb + ' MB</span><span class="kpi-sub">System free: ' + r.systemFreeMemMb + " / " + r.systemTotalMemMb + " MB</span></div>" +
          '<div class="kpi-card"><span class="kpi-label">Concurrent Jobs</span><span class="kpi-value">' + r.activeConcurrentJobs + "/" + r.limits.maxConcurrentJobs + '</span><span class="kpi-sub">Window: ' + r.limits.allowedStartHour + ":00–" + r.limits.allowedEndHour + ":59</span></div>" +
          '<div class="kpi-card"><span class="kpi-label">Downloads Today</span><span class="kpi-value">' + Math.round(r.downloadBytesToday / 1024) + ' KB</span><span class="kpi-sub">Max/fetch: ' + Math.round(r.limits.maxDownloadBytes / 1024) + " KB</span></div>" +
          '<div class="kpi-card"><span class="kpi-label">Paid API Guard</span><span class="kpi-value" style="font-size:18px;">' + (r.limits.allowPaidProviders ? "OPT-IN" : "BLOCKED") + '</span><span class="kpi-sub">Zero silent paid fallback</span></div>' +
        "</div>" +
        '<div class="card stack">' +
          '<div class="card-header"><h3 class="card-title">Resource Limits & Guardrails</h3></div>' +
          '<form id="resource-limits-form" class="form-grid">' +
            '<div class="field"><label>Max Concurrent Jobs</label><input type="number" name="maxConcurrentJobs" min="1" max="16" value="' + esc(r.limits.maxConcurrentJobs) + '" /></div>' +
            '<div class="field"><label>Max Daily Tokens</label><input type="number" name="maxDailyTokens" min="1000" value="' + esc(r.limits.maxDailyTokens) + '" /></div>' +
            '<div class="field"><label>Allowed Start Hour (0-23)</label><input type="number" name="allowedStartHour" min="0" max="23" value="' + esc(r.limits.allowedStartHour) + '" /></div>' +
            '<div class="field"><label>Allowed End Hour (0-23)</label><input type="number" name="allowedEndHour" min="0" max="23" value="' + esc(r.limits.allowedEndHour) + '" /></div>' +
            '<div class="row" style="grid-column:1 / -1;justify-content:space-between;">' +
              '<label class="row" style="font-size:13px;cursor:pointer;"><input type="checkbox" name="autoPauseOnLimit" style="width:auto;"' + (r.limits.autoPauseOnLimit ? " checked" : "") + " /> Auto-pause when daily limits are reached</label>" +
              '<button type="submit" class="btn btn-primary">Save Limits</button>' +
            "</div>" +
          "</form>" +
        "</div>" +
        '<div class="card stack">' +
          '<div class="card-header"><h3 class="card-title">Recent Resource Telemetry</h3><span class="subtle mono">' + (resData.history || []).length + " entries</span></div>" +
          ((resData.history || []).length === 0
            ? '<div class="muted">No telemetry recorded yet.</div>'
            : resData.history.slice(0, 10).map((h) =>
                '<div class="list-item">' +
                  '<div><span class="badge infra">' + esc(h.category) + '</span> <span class="mono" style="margin-left:6px;">' + esc(h.durationMs) + "ms · " + Math.round((h.downloadBytes || 0) / 1024) + "KB · " + esc(h.tokensUsed) + " tok · " + esc(h.memoryRssMb) + "MB RSS</span></div>" +
                  '<span class="subtle mono">' + esc(fmtTime(h.recordedAt)) + "</span>" +
                "</div>"
              ).join("")) +
        "</div>" +
      "</div>";
  }

  container.innerHTML =
    '<div class="view-container">' +
      '<div class="view-header"><div><h2>Autonomy Center, Automations & Resources</h2><p>Control background daemon execution, persistent SQLite schedules, and resource guardrails.</p></div></div>' +
      '<div class="tabs">' +
        '<button class="tab-btn ' + (tab === "center" ? "active" : "") + '" data-action="autonomy-tab" data-tab="center">Autonomy Center</button>' +
        '<button class="tab-btn ' + (tab === "automations" ? "active" : "") + '" data-action="autonomy-tab" data-tab="automations">Automations (' + schedules.length + ')</button>' +
        '<button class="tab-btn ' + (tab === "resources" ? "active" : "") + '" data-action="autonomy-tab" data-tab="resources">Resource Monitor</button>' +
      "</div>" +
      bodyHtml +
    "</div>";

  container.querySelector("#add-schedule-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    const kind = String(fd.get("scheduleKind") || "INTERVAL");
    try {
      await apiRequest("/api/schedules", {
        method: "POST",
        body: {
          name: String(fd.get("name") || ""),
          objective: String(fd.get("objective") || ""),
          jobKind: String(fd.get("jobKind") || "KNOWLEDGE_RADAR"),
          scheduleKind: kind,
          intervalMinutes: kind === "INTERVAL" ? Number(fd.get("intervalMinutes") || 60) : null,
          timeOfDay: kind === "DAILY" || kind === "WEEKLY" ? String(fd.get("timeOfDay") || "08:00") : null,
          autonomyMode: String(fd.get("autonomyMode") || "OBSERVE"),
          missedRunPolicy: String(fd.get("missedRunPolicy") || "RUN_ONCE"),
        },
      });
      ctx.state.showAddSchedule = false;
      toast("Persistent schedule created");
      ctx.refresh();
    } catch (err) {
      toast(err.message, "err");
    }
  });

  container.querySelector("#resource-limits-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    try {
      await apiRequest("/api/resources/limits", {
        method: "PATCH",
        body: {
          maxConcurrentJobs: Number(fd.get("maxConcurrentJobs") || 2),
          maxDailyTokens: Number(fd.get("maxDailyTokens") || 250000),
          allowedStartHour: Number(fd.get("allowedStartHour") || 0),
          allowedEndHour: Number(fd.get("allowedEndHour") || 23),
          autoPauseOnLimit: fd.get("autoPauseOnLimit") === "on",
        },
      });
      toast("Resource limits updated");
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
      if (action === "autonomy-tab") {
        ctx.state.autonomyTab = btn.getAttribute("data-tab");
        ctx.refresh();
      } else if (action === "toggle-add-sched") {
        ctx.state.showAddSchedule = !ctx.state.showAddSchedule;
        ctx.refresh();
      } else if (action === "daemon-ctrl") {
        const verb = btn.getAttribute("data-verb");
        await apiRequest("/api/autonomy/daemon/" + verb, { method: "POST", body: {} });
        toast("Daemon: " + verb);
        ctx.refresh();
      } else if (action === "set-daemon-mode") {
        const mode = btn.getAttribute("data-mode");
        await apiRequest("/api/autonomy/daemon/mode", { method: "POST", body: { mode } });
        toast("Autonomy mode set to " + mode);
        ctx.refresh();
      } else if (action === "run-radar-now") {
        toast("Running Autonomous Knowledge Radar...");
        const { report } = await apiRequest("/api/radar/run", { method: "POST", body: { autonomyMode: "OBSERVE" } });
        toast("Radar finished: " + report.discoveredCount + " discovered, " + report.knowledgeCreated + " ingested");
        ctx.refresh();
      } else if (action === "sched-run-now") {
        const id = btn.getAttribute("data-id");
        const { run } = await apiRequest("/api/schedules/" + encodeURIComponent(id) + "/run-now", { method: "POST", body: {} });
        toast("Schedule run -> " + run.status);
        ctx.refresh();
      } else if (action === "sched-verb") {
        const id = btn.getAttribute("data-id");
        const verb = btn.getAttribute("data-verb");
        await apiRequest("/api/schedules/" + encodeURIComponent(id) + "/" + verb, { method: "POST", body: {} });
        toast("Schedule " + verb + "d");
        ctx.refresh();
      } else if (action === "sched-delete") {
        const id = btn.getAttribute("data-id");
        await apiRequest("/api/schedules/" + encodeURIComponent(id), { method: "DELETE" });
        toast("Schedule deleted");
        ctx.refresh();
      }
    } catch (err) {
      toast(err.message, "err");
    }
  });
}

export async function renderKnowledgeView(container, ctx) {
  const tab = ctx.state.knowledgeTab || "research";
  const q = ctx.state.knowledgeQuery || "";
  const searchMode = ctx.state.knowledgeSearchMode || "HYBRID";
  const [srcData, topicData, discData, knowData, semStatusData, hybridRes] = await Promise.all([
    apiRequest("/api/research/sources"),
    apiRequest("/api/research/topics"),
    apiRequest("/api/research/discoveries?limit=30"),
    apiRequest("/api/knowledge" + (q && searchMode === "FTS_ONLY" ? "?q=" + encodeURIComponent(q) : "")),
    apiRequest("/api/semantic/status").catch(() => ({ status: null })),
    q
      ? apiRequest("/api/semantic/search", {
          method: "POST",
          body: { query: q, mode: searchMode, projectId: ctx.state.selectedProjectId || null, limit: 25 },
        }).catch(() => null)
      : Promise.resolve(null),
  ]);

  const sources = srcData.sources || [];
  const topics = topicData.topics || [];
  const discoveries = discData.discoveries || [];
  const hybridHits = hybridRes && Array.isArray(hybridRes.hits) ? hybridRes.hits : null;
  const items = hybridHits ? hybridHits.map((h) => ({ ...h.item, _hybrid: h })) : (knowData.items || []);
  const relations = knowData.relations || [];
  const semStatus = semStatusData.status || null;

  let bodyHtml = "";
  if (tab === "research") {
    bodyHtml =
      '<div class="stack">' +
        '<div class="grid-2">' +
          '<div class="card stack">' +
            '<div class="card-header"><h3 class="card-title">Sources Registry (RSS, Atom, YouTube, Docs)</h3><button class="btn btn-sm btn-primary" data-action="toggle-add-source">+ Source</button></div>' +
            '<form id="add-source-form" class="stack" style="display:' + (ctx.state.showAddSource ? "flex" : "none") + ';">' +
              '<div class="form-grid">' +
                '<div class="field"><label>Name</label><input type="text" name="name" required placeholder="e.g. Node.js Release Feed" /></div>' +
                '<div class="field"><label>Type</label><select name="type"><option value="RSS">RSS</option><option value="ATOM">ATOM</option><option value="YOUTUBE_CHANNEL">YOUTUBE_CHANNEL</option><option value="YOUTUBE_PLAYLIST">YOUTUBE_PLAYLIST</option><option value="OFFICIAL_DOCS">OFFICIAL_DOCS</option><option value="GITHUB_REPO">GITHUB_REPO</option><option value="TECH_BLOG">TECH_BLOG</option><option value="URL">URL</option><option value="USER_DOCUMENT">USER_DOCUMENT</option></select></div>' +
              "</div>" +
              '<div class="field"><label>URL or Local Doc Path</label><input type="text" name="url" required placeholder="https://nodejs.org/en/feed/blog.xml" /></div>' +
              '<div class="row" style="justify-content:flex-end;"><button type="submit" class="btn btn-primary btn-sm">Save Source</button></div>' +
            "</form>" +
            (sources.length === 0
              ? '<div class="muted">No sources registered yet. Add RSS, YouTube channel feeds, official docs, or GitHub repos.</div>'
              : sources.map((s) =>
                  '<div class="list-item">' +
                    '<div style="min-width:0;flex:1;">' +
                      '<div class="row" style="gap:6px;margin-bottom:3px;"><strong>' + esc(s.name) + '</strong><span class="badge infra">' + esc(s.type) + '</span><span class="badge ' + statusClass(s.status) + '">' + esc(s.status) + "</span></div>" +
                      '<div class="subtle mono" style="font-size:11px;word-break:break-all;">' + esc(s.url) + "</div>" +
                    "</div>" +
                    '<div class="row">' +
                      '<button class="btn btn-sm" data-action="poll-source" data-id="' + esc(s.id) + '">Poll</button>' +
                      '<button class="btn btn-sm btn-danger" data-action="del-source" data-id="' + esc(s.id) + '">Del</button>' +
                    "</div>" +
                  "</div>"
                ).join("")) +
          "</div>" +
          '<div class="card stack">' +
            '<div class="card-header"><h3 class="card-title">Research Topics & Relevance Filters</h3><button class="btn btn-sm btn-primary" data-action="toggle-add-topic">+ Topic</button></div>' +
            '<form id="add-topic-form" class="stack" style="display:' + (ctx.state.showAddTopic ? "flex" : "none") + ';">' +
              '<div class="field"><label>Topic Name</label><input type="text" name="name" required placeholder="e.g. Back-end & AI Agents" /></div>' +
              '<div class="field"><label>Keywords (comma-separated)</label><input type="text" name="keywords" required placeholder="Node.js, SQLite, TypeScript, AI, Python" /></div>' +
              '<div class="row" style="justify-content:flex-end;"><button type="submit" class="btn btn-primary btn-sm">Save Topic</button></div>' +
            "</form>" +
            (topics.length === 0
              ? '<div class="muted">No topics defined yet. Define topics with keywords to filter relevant discoveries.</div>'
              : topics.map((t) =>
                  '<div class="list-item">' +
                    '<div><strong>' + esc(t.name) + '</strong> <span class="badge">' + esc(t.priority) + '</span><div class="muted" style="font-size:12px;">' + esc(t.keywords.join(", ")) + "</div></div>" +
                    '<button class="btn btn-sm btn-danger" data-action="del-topic" data-id="' + esc(t.id) + '">Del</button>' +
                  "</div>"
                ).join("")) +
          "</div>" +
        "</div>" +
        '<div class="card stack">' +
          '<div class="card-header"><h3 class="card-title">Recent Discoveries</h3><span class="subtle mono">' + discoveries.length + " item(s)</span></div>" +
          (discoveries.length === 0
            ? '<div class="muted">No discoveries yet. Click <strong>Run Knowledge Radar</strong> above to poll active sources.</div>'
            : discoveries.slice(0, 12).map((d) =>
                '<div class="list-item">' +
                  '<div style="min-width:0;flex:1;">' +
                    '<div class="row" style="gap:6px;margin-bottom:3px;"><strong>' + esc(d.title) + '</strong><span class="badge orchestrate">' + esc(d.contentAccessMode) + '</span><span class="badge ok">rel ' + esc(d.relevanceScore) + '</span><span class="badge">' + esc(d.status) + "</span></div>" +
                    '<div class="subtle mono" style="font-size:11px;">' + esc(d.canonicalUrl) + "</div>" +
                  "</div>" +
                  '<span class="subtle mono">' + esc(fmtTime(d.discoveredAt)) + "</span>" +
                "</div>"
              ).join("")) +
        "</div>" +
      "</div>";
  } else {
    bodyHtml =
      '<div class="stack">' +
        (semStatus
          ? '<div class="card row" style="justify-content:space-between;padding:10px 14px;">' +
              '<div class="row" style="gap:8px;">' +
                '<span class="badge ' + (semStatus.providerAvailable ? "active" : "warn") + '">Semantic Index: ' + semStatus.indexedCount + "/" + semStatus.totalKnowledgeItems + "</span>" +
                '<span class="subtle mono" style="font-size:11.5px;">model=' + esc(semStatus.activeModel || "FTS5-fallback") + " · stale=" + esc(semStatus.staleCount) + " · incompatible=" + esc(semStatus.incompatibleCount) + "</span>" +
              "</div>" +
              '<button class="btn btn-sm" data-action="semantic-reindex">Reindex Vectors</button>' +
            "</div>"
          : "") +
        '<div class="row" style="justify-content:space-between;">' +
          '<form id="knowledge-search-form" class="row" style="flex:1;max-width:680px;flex-wrap:nowrap;">' +
            '<input id="knowledge-search-input" type="text" value="' + esc(q) + '" placeholder="Search via Hybrid FTS5 + Local Semantic Embeddings..." style="flex:1;" />' +
            '<select id="knowledge-search-mode" style="width:140px;">' +
              '<option value="HYBRID"' + (searchMode === "HYBRID" ? " selected" : "") + '>Hybrid</option>' +
              '<option value="FTS_ONLY"' + (searchMode === "FTS_ONLY" ? " selected" : "") + '>FTS5 Only</option>' +
              '<option value="SEMANTIC_ONLY"' + (searchMode === "SEMANTIC_ONLY" ? " selected" : "") + '>Semantic</option>' +
            "</select>" +
            '<button type="submit" class="btn btn-primary">Search</button>' +
          "</form>" +
          '<span class="subtle mono">' + items.length + " item(s) · " + relations.length + " concept link(s)" + (hybridRes ? " · mode=" + esc(hybridRes.modeUsed) : "") + "</span>" +
        "</div>" +
        (items.length === 0
          ? '<div class="empty-state"><h3>Knowledge Library is empty</h3><p>Run <strong>Knowledge Radar</strong> from Research Hub to ingest, normalize, validate, and FTS5-index verified sources.</p></div>'
          : '<div class="stack">' +
            items.map((it) =>
              '<div class="card stack">' +
                '<div class="row" style="justify-content:space-between;align-items:flex-start;">' +
                  '<div>' +
                    '<div class="row" style="gap:6px;margin-bottom:4px;"><strong>' + esc(it.title) + '</strong><span class="badge infra">' + esc(it.sourceType) + '</span><span class="badge orchestrate">' + esc(it.contentAccessMode) + '</span><span class="badge">v' + esc(it.version) + "</span>" + (it._hybrid ? '<span class="badge active">score ' + esc(it._hybrid.finalScore.toFixed(2)) + "</span>" : "") + "</div>" +
                    '<div class="subtle mono" style="font-size:11.5px;">' + esc(it.canonicalUrl) + (it.author ? " · " + esc(it.author) : "") + "</div>" +
                  "</div>" +
                  '<span class="subtle mono">' + esc(fmtTime(it.analyzedAt)) + "</span>" +
                "</div>" +
                '<div class="muted" style="font-size:13px;">' + esc(it.extraction.summary) + "</div>" +
                (it._hybrid && (it._hybrid.matchReasons || []).length > 0
                  ? '<div class="subtle mono" style="font-size:11px;">Why retrieved: ' + esc(it._hybrid.matchReasons.join(" · ")) + "</div>"
                  : "") +
                '<div class="row" style="gap:6px;">' +
                  (it.extraction.technologies || []).map((tech) => '<span class="badge ok">' + esc(tech) + "</span>").join("") +
                  (it.extraction.concepts || []).slice(0, 6).map((c) => '<span class="badge">' + esc(c) + "</span>").join("") +
                "</div>" +
                ((it.extraction.limitations || []).length > 0
                  ? '<div class="alert warning" style="padding:8px 12px;font-size:12px;"><strong>Limitation:</strong> ' + esc(it.extraction.limitations[0]) + "</div>"
                  : "") +
              "</div>"
            ).join("") +
            "</div>") +
      "</div>";
  }

  container.innerHTML =
    '<div class="view-container">' +
      '<div class="view-header">' +
        '<div><h2>Research Hub & Knowledge Library</h2><p>Discover verified technical sources, monitor YouTube feeds respectfully, and index structured knowledge with SQLite FTS5.</p></div>' +
        '<button class="btn btn-primary" data-action="run-radar-now">Run Knowledge Radar</button>' +
      "</div>" +
      '<div class="tabs">' +
        '<button class="tab-btn ' + (tab === "research" ? "active" : "") + '" data-action="know-tab" data-tab="research">Research Hub (' + sources.length + ')</button>' +
        '<button class="tab-btn ' + (tab === "library" ? "active" : "") + '" data-action="know-tab" data-tab="library">Knowledge Library FTS5 (' + items.length + ')</button>' +
      "</div>" +
      bodyHtml +
    "</div>";

  container.querySelector("#add-source-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    try {
      await apiRequest("/api/research/sources", {
        method: "POST",
        body: {
          name: String(fd.get("name") || ""),
          type: String(fd.get("type") || "RSS"),
          url: String(fd.get("url") || ""),
        },
      });
      ctx.state.showAddSource = false;
      toast("Source registered");
      ctx.refresh();
    } catch (err) {
      toast(err.message, "err");
    }
  });

  container.querySelector("#add-topic-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    const keywords = String(fd.get("keywords") || "").split(",").map((s) => s.trim()).filter(Boolean);
    try {
      await apiRequest("/api/research/topics", {
        method: "POST",
        body: { name: String(fd.get("name") || ""), keywords, priority: "HIGH" },
      });
      ctx.state.showAddTopic = false;
      toast("Topic registered");
      ctx.refresh();
    } catch (err) {
      toast(err.message, "err");
    }
  });

  container.querySelector("#knowledge-search-form")?.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const input = container.querySelector("#knowledge-search-input");
    const modeSel = container.querySelector("#knowledge-search-mode");
    ctx.state.knowledgeQuery = input ? input.value.trim() : "";
    ctx.state.knowledgeSearchMode = modeSel ? modeSel.value : "HYBRID";
    ctx.refresh();
  });

  container.addEventListener("click", async (ev) => {
    const btn = ev.target.closest("[data-action]");
    if (!btn) return;
    const action = btn.getAttribute("data-action");
    try {
      if (action === "semantic-reindex") {
        toast("Reindexing local semantic vectors...");
        const r = await apiRequest("/api/semantic/reindex", { method: "POST", body: {} });
        toast("Indexed " + r.indexed + " vector(s) (skipped " + r.skipped + ")");
        ctx.refresh();
        return;
      }
      if (action === "know-tab") {
        ctx.state.knowledgeTab = btn.getAttribute("data-tab");
        ctx.refresh();
      } else if (action === "toggle-add-source") {
        ctx.state.showAddSource = !ctx.state.showAddSource;
        ctx.refresh();
      } else if (action === "toggle-add-topic") {
        ctx.state.showAddTopic = !ctx.state.showAddTopic;
        ctx.refresh();
      } else if (action === "run-radar-now") {
        toast("Running Autonomous Knowledge Radar...");
        const { report } = await apiRequest("/api/radar/run", { method: "POST", body: { autonomyMode: "OBSERVE" } });
        toast("Radar: " + report.discoveredCount + " discovered, " + report.knowledgeCreated + " indexed");
        ctx.refresh();
      } else if (action === "poll-source") {
        const id = btn.getAttribute("data-id");
        const { outcome } = await apiRequest("/api/research/sources/" + encodeURIComponent(id) + "/poll", { method: "POST", body: {} });
        toast(outcome.error ? ("Error: " + outcome.error) : ("Polled: " + outcome.discovered.length + " item(s)"), outcome.error ? "err" : "ok");
        ctx.refresh();
      } else if (action === "del-source") {
        await apiRequest("/api/research/sources/" + encodeURIComponent(btn.getAttribute("data-id")), { method: "DELETE" });
        toast("Source deleted");
        ctx.refresh();
      } else if (action === "del-topic") {
        await apiRequest("/api/research/topics/" + encodeURIComponent(btn.getAttribute("data-id")), { method: "DELETE" });
        toast("Topic deleted");
        ctx.refresh();
      }
    } catch (err) {
      toast(err.message, "err");
    }
  });
}

export async function renderLearningView(container, ctx) {
  const { goals } = await apiRequest("/api/learning/goals");

  container.innerHTML =
    '<div class="view-container">' +
      '<div class="view-header">' +
        '<div><h2>Learning Intelligence Center</h2><p>Progressive study tracks grounded in real Knowledge Library materials, evaluated exercises, and adaptive revisions.</p></div>' +
        '<button class="btn btn-primary" data-action="toggle-add-goal">+ New Learning Goal</button>' +
      "</div>" +
      '<div class="card" style="display:' + (ctx.state.showAddGoal ? "block" : "none") + ';">' +
        '<div class="card-header"><h3 class="card-title">Create Learning Goal</h3><button class="btn btn-sm" data-action="toggle-add-goal">Close</button></div>' +
        '<form id="add-goal-form" class="stack">' +
          '<div class="form-grid">' +
            '<div class="field"><label>Goal Title</label><input type="text" name="title" required placeholder="e.g. Engenharia de Dados com SQL e Python" /></div>' +
            '<div class="field"><label>Weekly Hours (estimate)</label><input type="number" name="weeklyHours" min="1" max="40" value="6" /></div>' +
            '<div class="field"><label>Current Level (self-reported)</label><select name="currentLevel"><option value="BEGINNER">BEGINNER</option><option value="INTERMEDIATE">INTERMEDIATE</option><option value="ADVANCED">ADVANCED</option></select></div>' +
            '<div class="field"><label>Target Level</label><select name="targetLevel"><option value="INTERMEDIATE">INTERMEDIATE</option><option value="ADVANCED" selected>ADVANCED</option><option value="EXPERT">EXPERT</option></select></div>' +
          "</div>" +
          '<div class="field"><label>Description & Success Criteria</label><textarea name="description" placeholder="Concrete outcomes you want to demonstrate..."></textarea></div>' +
          '<div class="row" style="justify-content:flex-end;"><button type="submit" class="btn btn-primary">Create Goal & Generate Study Plan</button></div>' +
        "</form>" +
      "</div>" +
      (goals.length === 0
        ? '<div class="empty-state"><h3>No learning goals registered</h3><p>Define a learning goal to generate a structured study track linked to real knowledge sources and graded exercises.</p></div>'
        : '<div class="stack">' +
          goals.map((entry) => {
            const g = entry.goal;
            const plan = entry.plan;
            const exs = entry.exercises || [];
            const prog = entry.progress || [];
            const adapts = entry.adaptations || [];
            return (
              '<div class="card stack">' +
                '<div class="row" style="justify-content:space-between;align-items:flex-start;">' +
                  '<div>' +
                    '<div class="row" style="gap:8px;margin-bottom:4px;"><h3 style="margin:0;font-size:16px;">' + esc(g.title) + '</h3><span class="badge orchestrate">' + esc(g.currentLevel) + " → " + esc(g.targetLevel) + '</span><span class="badge">' + esc(g.weeklyHours) + "h/wk</span></div>" +
                    '<div class="muted" style="font-size:13px;">' + esc(g.description || "Structured adaptive study goal.") + "</div>" +
                  "</div>" +
                  '<button class="btn btn-sm" data-action="regen-plan" data-goal-id="' + esc(g.id) + '">Refresh Plan</button>' +
                "</div>" +
                (plan
                  ? '<div class="stack">' +
                      '<div class="subtle" style="font-size:12px;">' + esc(plan.summary) + " · <em>" + esc(plan.estimateDisclaimer) + "</em></div>" +
                      '<div class="grid-kpi">' +
                        plan.modules.map((m) =>
                          '<div class="kpi-card">' +
                            '<div class="row" style="justify-content:space-between;"><span class="kpi-label">Module #' + esc(m.sequence) + '</span><span class="badge ' + statusClass(m.status) + '">' + esc(m.status) + "</span></div>" +
                            '<strong style="font-size:13.5px;">' + esc(m.title) + "</strong>" +
                            '<div class="subtle" style="font-size:12px;">~' + esc(m.estimatedHours) + "h (estimate) · " + m.knowledgeItemIds.length + " real source(s)</div>" +
                            '<button class="btn btn-sm" style="margin-top:6px;" data-action="gen-exercise" data-goal-id="' + esc(g.id) + '" data-mod-id="' + esc(m.id) + '">+ Practice Exercise</button>' +
                          "</div>"
                        ).join("") +
                      "</div>" +
                    "</div>"
                  : "") +
                (exs.length > 0
                  ? '<div class="stack">' +
                      '<div class="subtle" style="font-size:11.5px;text-transform:uppercase;">Exercises & Rubric Evaluation (' + exs.length + ")</div>" +
                      exs.slice(0, 4).map((ex) =>
                        '<div class="list-item" style="flex-direction:column;gap:8px;">' +
                          '<div class="row" style="justify-content:space-between;width:100%;"><div><span class="badge infra">' + esc(ex.kind) + '</span> <span class="badge ' + statusClass(ex.status) + '">' + esc(ex.status) + '</span></div><span class="subtle mono">keywords: ' + esc(ex.expectedKeywords.join(", ")) + "</span></div>" +
                          '<div style="font-size:13px;">' + esc(ex.prompt) + "</div>" +
                          '<form class="row exercise-submit-form" data-ex-id="' + esc(ex.id) + '" style="width:100%;">' +
                            '<input type="text" name="answer" required placeholder="Write your answer demonstrating the concepts above..." style="flex:1;" />' +
                            '<button type="submit" class="btn btn-sm btn-primary">Evaluate Answer</button>' +
                          "</form>" +
                        "</div>"
                      ).join("") +
                    "</div>"
                  : "") +
                (prog.length > 0
                  ? '<div class="row" style="gap:6px;"><span class="subtle" style="font-size:12px;">Evidence-based progress:</span>' +
                    prog.slice(0, 8).map((p) => '<span class="badge ' + (p.status === "DEMONSTRATED" ? "active" : p.status === "EVALUATED" ? "ok" : "infra") + '">' + esc(p.concept) + ": " + esc(p.status) + "</span>").join("") +
                    "</div>"
                  : "") +
                (adapts.length > 0
                  ? '<div class="alert info" style="font-size:12.5px;"><div><strong>Adaptive Revision Logged (' + esc(adapts[0].action) + '):</strong> ' + esc(adapts[0].reason) + " — " + esc(adapts[0].changesSummary) + "</div></div>"
                  : "") +
              "</div>"
            );
          }).join("") +
          "</div>") +
    "</div>";

  container.querySelector("#add-goal-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    try {
      await apiRequest("/api/learning/goals", {
        method: "POST",
        body: {
          title: String(fd.get("title") || ""),
          description: String(fd.get("description") || ""),
          currentLevel: String(fd.get("currentLevel") || "BEGINNER"),
          targetLevel: String(fd.get("targetLevel") || "ADVANCED"),
          weeklyHours: Number(fd.get("weeklyHours") || 6),
        },
      });
      ctx.state.showAddGoal = false;
      toast("Learning goal & study plan created");
      ctx.refresh();
    } catch (err) {
      toast(err.message, "err");
    }
  });

  container.querySelectorAll(".exercise-submit-form").forEach((form) => {
    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const exId = form.getAttribute("data-ex-id");
      const fd = new FormData(form);
      try {
        const res = await apiRequest("/api/learning/exercises/" + encodeURIComponent(exId) + "/submit", {
          method: "POST",
          body: { answer: String(fd.get("answer") || "") },
        });
        toast(res.submission.feedback, res.submission.passed ? "ok" : "err");
        ctx.refresh();
      } catch (err) {
        toast(err.message, "err");
      }
    });
  });

  container.addEventListener("click", async (ev) => {
    const btn = ev.target.closest("[data-action]");
    if (!btn) return;
    const action = btn.getAttribute("data-action");
    try {
      if (action === "toggle-add-goal") {
        ctx.state.showAddGoal = !ctx.state.showAddGoal;
        ctx.refresh();
      } else if (action === "regen-plan") {
        await apiRequest("/api/learning/goals/" + encodeURIComponent(btn.getAttribute("data-goal-id")) + "/plan", { method: "POST", body: {} });
        toast("Study plan refreshed");
        ctx.refresh();
      } else if (action === "gen-exercise") {
        await apiRequest("/api/learning/goals/" + encodeURIComponent(btn.getAttribute("data-goal-id")) + "/exercises", {
          method: "POST",
          body: { moduleId: btn.getAttribute("data-mod-id") },
        });
        toast("Exercise generated");
        ctx.refresh();
      }
    } catch (err) {
      toast(err.message, "err");
    }
  });
}

export async function renderBriefingView(container, ctx) {
  const [bData, nData] = await Promise.all([
    apiRequest("/api/briefings"),
    apiRequest("/api/notifications"),
  ]);
  const briefings = bData.briefings || [];
  const selectedId = ctx.state.selectedBriefingId || (briefings[0] ? briefings[0].id : null);
  const active = briefings.find((b) => b.id === selectedId) || briefings[0] || null;
  const notifs = nData.notifications || [];

  container.innerHTML =
    '<div class="view-container">' +
      '<div class="view-header">' +
        '<div><h2>Daily Briefing & Notification Center</h2><p>Evidence-backed autonomous executive summaries, historical briefings, and persistent notifications.</p></div>' +
        '<div class="row">' +
          '<button class="btn btn-primary" data-action="gen-briefing">Generate Daily Briefing</button>' +
          (active ? '<button class="btn" data-action="export-briefing" data-fmt="markdown" data-id="' + esc(active.id) + '">Export MD</button>' : "") +
          (active ? '<button class="btn" data-action="export-briefing" data-fmt="html" data-id="' + esc(active.id) + '">Export HTML</button>' : "") +
        "</div>" +
      "</div>" +
      (ctx.state.briefingExportPreview
        ? '<div class="card stack"><div class="card-header"><h3 class="card-title">Briefing Export Preview</h3><button class="btn btn-sm" data-action="close-briefing-export">Close</button></div><div class="pre-box">' + esc(ctx.state.briefingExportPreview) + "</div></div>"
        : "") +
      '<div class="grid-dual-ledger">' +
        '<div class="stack">' +
          (!active
            ? '<div class="empty-state"><h3>No Daily Briefings generated yet</h3><p>Click <strong>Generate Daily Briefing</strong> or run <strong>Knowledge Radar</strong> to consolidate discoveries, studies, projects, and alerts.</p></div>'
            : '<div class="card stack">' +
                '<div class="card-header"><h3 class="card-title">' + esc(active.title) + '</h3><span class="subtle mono">' + esc(fmtTime(active.createdAt)) + "</span></div>" +
                '<div class="grid-kpi">' +
                  '<div class="kpi-card"><span class="kpi-label">Discoveries</span><span class="kpi-value">' + active.sections.discoveries.length + "</span></div>" +
                  '<div class="kpi-card"><span class="kpi-label">Knowledge</span><span class="kpi-value">' + active.sections.knowledge.length + "</span></div>" +
                  '<div class="kpi-card"><span class="kpi-label">Studies</span><span class="kpi-value">' + active.sections.studies.length + "</span></div>" +
                  '<div class="kpi-card"><span class="kpi-label">Attention</span><span class="kpi-value" style="color:' + (active.sections.attentionNeeded.length > 0 ? "var(--role-govern)" : "var(--text-primary)") + ';">' + active.sections.attentionNeeded.length + "</span></div>" +
                "</div>" +
                '<div class="pre-box" style="max-height:460px;">' + esc(active.markdown) + "</div>" +
              "</div>") +
          (briefings.length > 1
            ? '<div class="card stack"><div class="card-header"><h3 class="card-title">Historical Briefings</h3><span class="subtle mono">' + briefings.length + " total</span></div>" +
              briefings.map((b) =>
                '<div class="list-item clickable" data-action="select-briefing" data-id="' + esc(b.id) + '">' +
                  '<strong>' + esc(b.title) + '</strong><span class="subtle mono">' + esc(fmtTime(b.createdAt)) + "</span>" +
                "</div>"
              ).join("") +
              "</div>"
            : "") +
        "</div>" +
        '<div class="card stack">' +
          '<div class="card-header"><h3 class="card-title">Notification Center</h3><span class="badge infra">' + notifs.filter((n) => !n.read).length + " unread</span></div>" +
          (notifs.length === 0
            ? '<div class="muted">No active notifications.</div>'
            : notifs.slice(0, 12).map((n) =>
                '<div class="list-item" style="' + (!n.read ? "border-color:var(--role-orchestrate);" : "opacity:0.78;") + '">' +
                  '<div style="min-width:0;flex:1;">' +
                    '<div class="row" style="gap:6px;margin-bottom:3px;"><span class="badge ' + statusClass(n.priority) + '">' + esc(n.priority) + '</span><strong style="font-size:13px;">' + esc(n.title) + "</strong></div>" +
                    '<div class="muted" style="font-size:12px;">' + esc(n.message) + "</div>" +
                  "</div>" +
                  '<div class="row">' +
                    (!n.read ? '<button class="btn btn-sm" data-action="notif-verb" data-verb="read" data-id="' + esc(n.id) + '">Read</button>' : "") +
                    '<button class="btn btn-sm" data-action="notif-verb" data-verb="dismiss" data-id="' + esc(n.id) + '">×</button>' +
                  "</div>" +
                "</div>"
              ).join("")) +
        "</div>" +
      "</div>" +
    "</div>";

  container.addEventListener("click", async (ev) => {
    const btn = ev.target.closest("[data-action]");
    if (!btn) return;
    const action = btn.getAttribute("data-action");
    try {
      if (action === "gen-briefing") {
        const { briefing } = await apiRequest("/api/briefings/generate", { method: "POST", body: {} });
        ctx.state.selectedBriefingId = briefing.id;
        toast("Daily Briefing generated");
        ctx.refresh();
      } else if (action === "select-briefing") {
        ctx.state.selectedBriefingId = btn.getAttribute("data-id");
        ctx.refresh();
      } else if (action === "export-briefing") {
        const id = btn.getAttribute("data-id");
        const fmt = btn.getAttribute("data-fmt");
        const out = await apiRequest("/api/briefings/" + encodeURIComponent(id) + "/export?format=" + fmt);
        ctx.state.briefingExportPreview = String(out);
        toast("Exported briefing (" + fmt.toUpperCase() + ")");
        ctx.refresh();
      } else if (action === "close-briefing-export") {
        ctx.state.briefingExportPreview = null;
        ctx.refresh();
      } else if (action === "notif-verb") {
        const id = btn.getAttribute("data-id");
        const verb = btn.getAttribute("data-verb");
        await apiRequest("/api/notifications/" + encodeURIComponent(id) + "/" + verb, { method: "POST", body: {} });
        ctx.refresh();
      }
    } catch (err) {
      toast(err.message, "err");
    }
  });
}
`;
