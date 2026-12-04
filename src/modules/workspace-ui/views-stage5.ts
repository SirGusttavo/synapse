export const VIEWS_STAGE5_JS = `
import { apiRequest, esc, fmtTime, statusClass, toast } from "/assets/api.js";

// ============================================================================
// 1. INTELLIGENCE CENTER (Provider Router, Telemetry & Local Model Test)
// ============================================================================
export async function renderIntelligenceView(container, ctx) {
  const [intelData, provData] = await Promise.all([
    apiRequest("/api/intelligence/summary"),
    apiRequest("/api/providers"),
  ]);

  const routes = intelData.routes || [];
  const perf = intelData.performance || [];
  const providers = provData.providers || [];
  const def = intelData.defaultDecision || {};
  const testRes = ctx.state.lastModelTest || null;

  container.innerHTML =
    '<div class="view-container">' +
      '<div class="view-header">' +
        '<div><h2>Intelligence Center</h2><p>Local-first Provider Router, capability verification, real model telemetry, and zero silent paid fallback.</p></div>' +
        '<span class="badge ' + (intelData.allowPaidProviders ? "warn" : "active") + '">' +
          (intelData.allowPaidProviders ? "Paid Opt-In Active" : "Local-Only Guard (allowPaidProviders=false)") +
        "</span>" +
      "</div>" +
      '<div class="grid-3">' +
        '<div class="card"><div class="kpi-label">Active Routing Strategy</div><div class="kpi-value" style="font-size:18px;">' + esc(def.strategy || "DETERMINISTIC_FALLBACK") + '</div><div class="muted" style="font-size:12px;">' + esc(def.reason || "No local model online") + "</div></div>" +
        '<div class="card"><div class="kpi-label">Registered Providers</div><div class="kpi-value">' + providers.length + '</div><div class="muted" style="font-size:12px;">' + providers.filter((p) => p.enabled).length + " enabled · " + providers.filter((p) => p.type !== "gemini").length + " local endpoint(s)</div></div>" +
        '<div class="card"><div class="kpi-label">Recorded Model Telemetry</div><div class="kpi-value">' + perf.reduce((a, b) => a + (b.totalCalls || 0), 0) + '</div><div class="muted" style="font-size:12px;">Active streams: ' + (intelData.activeStreams || []).length + "</div></div>" +
      "</div>" +
      '<div class="grid-2">' +
        '<div class="card stack">' +
          '<div class="card-header"><h3 class="card-title">Task Profile Routing Matrix</h3><span class="subtle mono">' + routes.length + " profiles</span></div>" +
          routes.map((r) =>
            '<div class="list-item">' +
              '<div>' +
                '<div class="row" style="gap:6px;"><strong>' + esc(r.profile) + '</strong>' +
                  (r.requireStructuredOutput ? '<span class="badge infra">JSON</span>' : "") +
                  (r.requireEmbeddings ? '<span class="badge orchestrate">VECTOR</span>' : "") +
                  (r.minContextTokens ? '<span class="badge">ctx &ge; ' + esc(r.minContextTokens) + "</span>" : "") +
                "</div>" +
                '<div class="subtle mono" style="font-size:11.5px;">Preferred: ' + esc(r.preferredProviderId || "auto-local") + " / " + esc(r.preferredModel || "auto-detect") + "</div>" +
              "</div>" +
              '<span class="subtle mono" style="font-size:11px;">max ' + esc(r.maxLatencyMs || 30000) + "ms</span>" +
            "</div>"
          ).join("") +
        "</div>" +
        '<div class="stack">' +
          '<div class="card stack">' +
            '<div class="card-header"><h3 class="card-title">Test Local Model Routing</h3><span class="badge">Safe · No Paid Fallback</span></div>' +
            '<form id="intel-test-form" class="stack">' +
              '<div class="field"><label>Task Profile</label><select name="profile">' +
                routes.map((r) => '<option value="' + esc(r.profile) + '">' + esc(r.profile) + "</option>").join("") +
              "</select></div>" +
              '<div class="field"><label>Prompt</label><textarea name="prompt" rows="3" required placeholder="Ask a test question to verify routing and local LLM output..."></textarea></div>' +
              '<div class="row" style="justify-content:flex-end;"><button type="submit" class="btn btn-primary btn-sm">Run Routed Test</button></div>' +
            "</form>" +
            (testRes
              ? '<div class="alert ' + (testRes.executed ? "info" : "warning") + '" style="font-size:12.5px;">' +
                  "<strong>" + esc(testRes.decision?.strategy || "RESULT") + ":</strong> " +
                  esc(testRes.executed ? (testRes.outputText || "(empty)").slice(0, 400) : (testRes.note || "Local provider offline")) +
                "</div>"
              : "") +
          "</div>" +
          '<div class="card stack">' +
            '<div class="card-header"><h3 class="card-title">Observed Model Performance</h3><span class="subtle mono">Real Metrics</span></div>' +
            (perf.length === 0
              ? '<div class="muted">No local model invocations recorded yet. Real latency, success rate, and invalid JSON rates appear here once a local model executes.</div>'
              : perf.map((p) =>
                  '<div class="list-item">' +
                    '<div><strong>' + esc(p.providerId + "/" + p.model) + '</strong> <span class="badge">' + esc(p.profile) + '</span>' +
                    '<div class="subtle mono" style="font-size:11.5px;">calls=' + p.totalCalls + " · ok=" + Math.round(p.successRate * 100) + "% · invalid=" + Math.round(p.invalidOutputRate * 100) + "% · avg=" + p.avgLatencyMs + "ms</div></div>" +
                    '<span class="subtle mono">' + esc(p.totalTokens) + " tok</span>" +
                  "</div>"
                ).join("")) +
          "</div>" +
        "</div>" +
      "</div>" +
    "</div>";

  container.querySelector("#intel-test-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    try {
      const res = await apiRequest("/api/intelligence/test-model", {
        method: "POST",
        body: {
          profile: String(fd.get("profile") || "SUMMARIZATION"),
          prompt: String(fd.get("prompt") || ""),
        },
      });
      ctx.state.lastModelTest = res;
      toast(res.executed ? "Local model responded" : "Routed to deterministic fallback (local offline)");
      ctx.refresh();
    } catch (err) {
      toast(err.message, "err");
    }
  });
}

// ============================================================================
// 2. AUDIO & VIDEO STUDIO (Whisper Local + Transcript Analysis)
// ============================================================================
export async function renderAudioStudioView(container, ctx) {
  const q = ctx.state.mediaQuery || "";
  const [envData, assetsData] = await Promise.all([
    apiRequest("/api/media/environment"),
    apiRequest("/api/media/assets" + (q ? "?q=" + encodeURIComponent(q) : "")),
  ]);

  const env = envData.environment || {};
  const assets = assetsData.assets || [];
  const engines = env.availableEngines || [];
  const models = env.models || [];

  container.innerHTML =
    '<div class="view-container">' +
      '<div class="view-header">' +
        '<div><h2>Audio & Video Studio</h2><p>Local Whisper transcription, timestamped chapter analysis, and strict provenance tracking (no silent downloads or DRM bypass).</p></div>' +
        '<span class="badge ' + (env.readyForLocalTranscription ? "active" : "warn") + '">' +
          (env.readyForLocalTranscription ? "Local Whisper Ready" : "Whisper Engine Not Installed") +
        "</span>" +
      "</div>" +
      '<div class="grid-2">' +
        '<div class="card stack">' +
          '<div class="card-header"><h3 class="card-title">Local Audiovisual Environment</h3><span class="badge ' + (env.ffmpegInstalled ? "active" : "warn") + '">FFmpeg: ' + (env.ffmpegInstalled ? "Installed" : "Missing") + "</span></div>" +
          engines.map((e) =>
            '<div class="list-item">' +
              '<div><strong>' + esc(e.engine) + '</strong><div class="muted" style="font-size:12px;">' + esc(e.notes) + "</div></div>" +
              '<span class="badge ' + (e.installed ? "active" : "") + '">' + (e.installed ? "INSTALLED" : "MISSING") + "</span>" +
            "</div>"
          ).join("") +
          '<div class="subtle" style="font-size:12px;margin-top:4px;">Whisper Model Catalog (never downloaded silently):</div>' +
          '<div class="row" style="gap:6px;flex-wrap:wrap;">' +
            models.map((m) =>
              '<span class="badge ' + (m.installed ? "active" : "") + '">' +
                esc(m.id) + " (~" + esc(m.approximateSizeMb) + "MB · " + Math.round(m.estimatedRamMb / 1000) + "GB RAM)" +
              "</span>"
            ).join("") +
          "</div>" +
        "</div>" +
        '<div class="card stack">' +
          '<div class="card-header"><h3 class="card-title">Process Authorized Transcript or Local Media</h3></div>' +
          '<form id="media-transcript-form" class="stack">' +
            '<div class="field"><label>Title</label><input type="text" name="title" required placeholder="e.g. Microservices Architecture Deep Dive" /></div>' +
            '<div class="field"><label>Source URL (optional)</label><input type="text" name="sourceUrl" placeholder="https://www.youtube.com/watch?v=..." /></div>' +
            '<div class="field"><label>Timestamped Transcript / SRT / Captions</label><textarea name="transcript" rows="4" required placeholder="[00:02:15] Separation of responsibilities..."></textarea></div>' +
            '<div class="row" style="justify-content:flex-end;"><button type="submit" class="btn btn-primary btn-sm">Analyze & Index Transcript</button></div>' +
          "</form>" +
        "</div>" +
      "</div>" +
      '<div class="card stack">' +
        '<div class="row" style="justify-content:space-between;">' +
          '<form id="media-search-form" class="row" style="flex:1;max-width:520px;flex-wrap:nowrap;">' +
            '<input id="media-search-input" type="text" value="' + esc(q) + '" placeholder="Search inside processed transcripts and chapters..." style="flex:1;" />' +
            '<button type="submit" class="btn btn-primary btn-sm">Search</button>' +
          "</form>" +
          '<span class="subtle mono">' + assets.length + " processed item(s)</span>" +
        "</div>" +
        (assets.length === 0
          ? '<div class="muted">No audiovisual assets or transcripts processed yet. Add an authorized transcript above or run <code>synapse media transcribe &lt;file&gt;</code>.</div>'
          : assets.map((a) =>
              '<div class="list-item" style="flex-direction:column;align-items:stretch;gap:8px;">' +
                '<div class="row" style="justify-content:space-between;">' +
                  '<div class="row" style="gap:6px;"><strong>' + esc(a.title) + '</strong><span class="badge orchestrate">' + esc(a.accessMode) + '</span><span class="badge ' + statusClass(a.status) + '">' + esc(a.status) + '</span>' + (a.language ? '<span class="badge">' + esc(a.language) + "</span>" : "") + "</div>" +
                  '<span class="subtle mono">' + esc(a.segments.length) + " segment(s) · " + esc(fmtTime(a.updatedAt)) + "</span>" +
                "</div>" +
                (a.analysis ? '<div class="muted" style="font-size:13px;">' + esc(a.analysis.executiveSummary) + "</div>" : "") +
                (a.analysis && (a.analysis.timestampedChapters || []).length > 0
                  ? '<div class="stack" style="gap:4px;">' +
                      a.analysis.timestampedChapters.slice(0, 4).map((ch) =>
                        '<div class="subtle mono" style="font-size:11.5px;">[' + esc(ch.timecode) + "] " + esc(ch.title) + "</div>"
                      ).join("") +
                    "</div>"
                  : "") +
              "</div>"
            ).join("")) +
      "</div>" +
    "</div>";

  container.querySelector("#media-transcript-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    try {
      await apiRequest("/api/media/process-transcript", {
        method: "POST",
        body: {
          title: String(fd.get("title") || ""),
          sourceUrl: String(fd.get("sourceUrl") || "") || null,
          transcript: String(fd.get("transcript") || ""),
          projectId: ctx.state.selectedProjectId || null,
        },
      });
      toast("Transcript analyzed & indexed into Knowledge Library");
      ctx.refresh();
    } catch (err) {
      toast(err.message, "err");
    }
  });

  container.querySelector("#media-search-form")?.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const inp = container.querySelector("#media-search-input");
    ctx.state.mediaQuery = inp ? inp.value.trim() : "";
    ctx.refresh();
  });
}

// ============================================================================
// 3. COMPUTER USE CENTER (Governed Browser Agent, Domain Policy & Kill Switch)
// ============================================================================
export async function renderComputerUseView(container, ctx) {
  const data = await apiRequest("/api/computer-use/status");
  const cap = data.capabilities || {};
  const policy = cap.policy || {};
  const sessions = data.sessions || [];
  const actions = data.actions || [];
  const activeSessions = sessions.filter((s) => s.status === "ACTIVE");

  container.innerHTML =
    '<div class="view-container">' +
      '<div class="view-header">' +
        '<div><h2>Computer Use Center</h2><p>Governed Browser Agent (local Chromium CDP) and Windows Desktop inspection with domain policies, prompt-injection guards, and approval gates.</p></div>' +
        '<div class="row" style="gap:8px;">' +
          '<button class="btn btn-sm btn-primary" data-action="cu-open-session">+ Open Browser Session</button>' +
          '<button class="btn btn-sm btn-danger" data-action="cu-stop-all">Stop All Sessions (' + activeSessions.length + ")</button>" +
        "</div>" +
      "</div>" +
      '<div class="grid-3">' +
        '<div class="card"><div class="kpi-label">Browser Engine (CDP)</div><div class="kpi-value" style="font-size:18px;">' + (cap.browserAvailable ? "READY" : "UNAVAILABLE") + '</div><div class="subtle mono" style="font-size:11px;word-break:break-all;">' + esc(cap.chromiumPath || "No Chrome/Edge binary found") + "</div></div>" +
        '<div class="card"><div class="kpi-label">Desktop Inspection</div><div class="kpi-value" style="font-size:18px;">' + (cap.desktopSupported ? "WINDOWS READY" : "UNSUPPORTED") + '</div><div class="muted" style="font-size:12px;">Downloads allowed: ' + (policy.allowDownloads ? "YES" : "NO (blocked)") + "</div></div>" +
        '<div class="card"><div class="kpi-label">Audited Actions</div><div class="kpi-value">' + actions.length + '</div><div class="muted" style="font-size:12px;">Pending approval: ' + actions.filter((a) => a.status === "PENDING_APPROVAL").length + " · Injection alerts: " + actions.filter((a) => a.promptInjection && a.promptInjection.detected).length + "</div></div>" +
      "</div>" +
      '<div class="grid-2">' +
        '<div class="card stack">' +
          '<div class="card-header"><h3 class="card-title">Browser Sessions</h3><span class="subtle mono">' + sessions.length + " total</span></div>" +
          (sessions.length === 0
            ? '<div class="muted">No browser sessions opened yet. Click <strong>+ Open Browser Session</strong> to launch an isolated ephemeral CDP session.</div>'
            : sessions.slice(0, 8).map((s) =>
                '<div class="list-item">' +
                  '<div style="min-width:0;flex:1;">' +
                    '<div class="row" style="gap:6px;"><strong>' + esc(s.id.slice(0, 8)) + '</strong><span class="badge ' + statusClass(s.status) + '">' + esc(s.status) + '</span><span class="subtle mono">steps=' + esc(s.stepsExecuted) + "</span></div>" +
                    '<div class="subtle mono" style="font-size:11px;word-break:break-all;">' + esc(s.currentUrl || "about:blank") + "</div>" +
                  "</div>" +
                  (s.status === "ACTIVE"
                    ? '<div class="row"><button class="btn btn-sm" data-action="cu-shot" data-id="' + esc(s.id) + '">Shot</button><button class="btn btn-sm btn-danger" data-action="cu-stop" data-id="' + esc(s.id) + '">Stop</button></div>'
                    : '<span class="subtle mono">' + esc(fmtTime(s.stoppedAt || s.startedAt)) + "</span>") +
                "</div>"
              ).join("")) +
          (activeSessions.length > 0
            ? '<form id="cu-nav-form" class="row" style="flex-wrap:nowrap;margin-top:6px;">' +
                '<input type="hidden" name="sessionId" value="' + esc(activeSessions[0].id) + '" />' +
                '<input type="text" name="url" required placeholder="https://www.sqlite.org/fts5.html" style="flex:1;" />' +
                '<button type="submit" class="btn btn-primary btn-sm">Navigate</button>' +
              "</form>"
            : "") +
        "</div>" +
        '<div class="card stack">' +
          '<div class="card-header"><h3 class="card-title">Domain Security Policy</h3><span class="badge">Prompt Injection Guard Active</span></div>' +
          '<div class="subtle" style="font-size:12px;">Allowed Domains:</div>' +
          '<div class="row" style="gap:5px;flex-wrap:wrap;">' + (policy.allowedDomains || []).map((d) => '<span class="badge active">' + esc(d) + "</span>").join("") + "</div>" +
          '<div class="subtle" style="font-size:12px;">Blocked Domains:</div>' +
          '<div class="row" style="gap:5px;flex-wrap:wrap;">' + (policy.blockedDomains || []).map((d) => '<span class="badge danger">' + esc(d) + "</span>").join("") + "</div>" +
          '<div class="muted" style="font-size:12px;">Unknown domains require approval: <strong>' + (policy.requireApprovalForUnknownDomains ? "YES" : "NO") + "</strong> · Max session: " + esc(policy.maxSessionMinutes) + "m · Max steps: " + esc(policy.maxStepsPerSession) + "</div>" +
          '<div class="row" style="justify-content:flex-end;"><button class="btn btn-sm" data-action="cu-desktop-inspect">Inspect Windows Desktop</button></div>' +
        "</div>" +
      "</div>" +
      '<div class="card stack">' +
        '<div class="card-header"><h3 class="card-title">Action Audit, Verification & Security Alerts</h3><span class="subtle mono">' + actions.length + " event(s)</span></div>" +
        (actions.length === 0
          ? '<div class="muted">No browser or desktop actions recorded yet.</div>'
          : actions.slice(0, 15).map((a) =>
              '<div class="list-item">' +
                '<div style="min-width:0;flex:1;">' +
                  '<div class="row" style="gap:6px;"><strong>' + esc(a.actionType) + '</strong><span class="badge ' + statusClass(a.status) + '">' + esc(a.status) + '</span><span class="badge">' + esc(a.riskLevel) + "</span>" +
                    (a.verification ? '<span class="badge ' + (a.verification.passed ? "active" : "danger") + '">verify:' + (a.verification.passed ? "PASS" : "FAIL") + "</span>" : "") +
                    (a.promptInjection && a.promptInjection.detected ? '<span class="badge danger">INJECTION:' + esc(a.promptInjection.severity) + "</span>" : "") +
                  "</div>" +
                  '<div class="subtle mono" style="font-size:11px;word-break:break-all;">' + esc(a.target) + (a.error ? " · " + esc(a.error) : "") + "</div>" +
                "</div>" +
                '<span class="subtle mono">' + esc(fmtTime(a.createdAt)) + "</span>" +
              "</div>"
            ).join("")) +
      "</div>" +
    "</div>";

  container.querySelector('[data-action="cu-open-session"]')?.addEventListener("click", async () => {
    try {
      await apiRequest("/api/computer-use/sessions", { method: "POST", body: { projectId: ctx.state.selectedProjectId || null } });
      toast("Isolated browser session opened");
      ctx.refresh();
    } catch (err) {
      toast(err.message, "err");
    }
  });

  container.querySelector('[data-action="cu-stop-all"]')?.addEventListener("click", async () => {
    try {
      const r = await apiRequest("/api/computer-use/sessions/stop-all", { method: "POST", body: {} });
      toast("Stopped " + r.stoppedCount + " active browser session(s)");
      ctx.refresh();
    } catch (err) {
      toast(err.message, "err");
    }
  });

  container.querySelector('[data-action="cu-desktop-inspect"]')?.addEventListener("click", async () => {
    try {
      const r = await apiRequest("/api/computer-use/desktop/inspect", { method: "POST", body: {} });
      toast("Inspected " + (r.windows || []).length + " visible Windows desktop window(s)");
      ctx.refresh();
    } catch (err) {
      toast(err.message, "err");
    }
  });

  container.querySelectorAll('[data-action="cu-stop"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        await apiRequest("/api/computer-use/sessions/" + encodeURIComponent(btn.dataset.id) + "/stop", { method: "POST", body: {} });
        toast("Session stopped");
        ctx.refresh();
      } catch (err) {
        toast(err.message, "err");
      }
    });
  });

  container.querySelectorAll('[data-action="cu-shot"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        await apiRequest("/api/computer-use/sessions/" + encodeURIComponent(btn.dataset.id) + "/screenshot", { method: "POST", body: {} });
        toast("Screenshot captured");
        ctx.refresh();
      } catch (err) {
        toast(err.message, "err");
      }
    });
  });

  container.querySelector("#cu-nav-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    try {
      const r = await apiRequest("/api/computer-use/sessions/" + encodeURIComponent(String(fd.get("sessionId"))) + "/navigate", {
        method: "POST",
        body: { url: String(fd.get("url") || "") },
      });
      toast(r.action?.status === "PENDING_APPROVAL" ? "Domain requires human approval (blocked)" : "Navigated & verified");
      ctx.refresh();
    } catch (err) {
      toast(err.message, "err");
    }
  });
}

// ============================================================================
// 4. SYSTEM INTEGRATION, DIAGNOSTICS & LONG-TERM GOALS
// ============================================================================
export async function renderSystemDiagnosticsView(container, ctx) {
  const [startupData, diagData, goalsData] = await Promise.all([
    apiRequest("/api/system/startup"),
    apiRequest("/api/system/diagnostics"),
    apiRequest("/api/goals"),
  ]);

  const startup = startupData.startup || {};
  const diag = diagData.report || { overallStatus: "UNKNOWN", findings: [] };
  const goals = goalsData.goals || [];

  container.innerHTML =
    '<div class="view-container">' +
      '<div class="view-header">' +
        '<div><h2>System Integration, Diagnostics & Goals</h2><p>Optional per-user Windows logon startup, autonomous self-diagnostics, and long-term strategic goals.</p></div>' +
        '<span class="badge ' + (diag.overallStatus === "HEALTHY" ? "active" : diag.overallStatus === "DEGRADED" ? "warn" : "danger") + '">Diagnostics: ' + esc(diag.overallStatus) + "</span>" +
      "</div>" +
      '<div class="grid-2">' +
        '<div class="card stack">' +
          '<div class="card-header"><h3 class="card-title">Windows Logon Startup (Opt-In)</h3><span class="badge ' + (startup.installed ? "active" : "") + '">' + (startup.installed ? "ENABLED" : "DISABLED") + "</span></div>" +
          '<div class="muted" style="font-size:12.5px;">Task: <code>' + esc(startup.taskName || "SYNAPSE_User_Daemon") + "</code> · Platform: <strong>" + esc(startup.platform || "unknown") + "</strong> · Mode: <strong>" + esc(startup.mode || "DAEMON_ONLY") + "</strong></div>" +
          (startup.lastRunTime ? '<div class="subtle mono" style="font-size:11.5px;">Last run: ' + esc(startup.lastRunTime) + " · Result: " + esc(startup.lastResult || "-") + "</div>" : "") +
          (startup.errors && startup.errors.length > 0 ? '<div class="alert warning" style="font-size:12px;">' + esc(startup.errors.join(" | ")) + "</div>" : "") +
          '<div class="row" style="gap:8px;flex-wrap:wrap;">' +
            '<button class="btn btn-sm btn-primary" data-action="win-install" data-mode="DAEMON_ONLY">Enable Daemon Only</button>' +
            '<button class="btn btn-sm" data-action="win-install" data-mode="DAEMON_AND_UI">Enable Daemon + UI</button>' +
            '<button class="btn btn-sm btn-danger" data-action="win-uninstall">Disable Startup</button>' +
          "</div>" +
        "</div>" +
        '<div class="card stack">' +
          '<div class="card-header"><h3 class="card-title">Long-Term Goal Manager</h3><span class="subtle mono">' + goals.length + " goal(s)</span></div>" +
          '<form id="lt-goal-form" class="row" style="flex-wrap:nowrap;">' +
            '<input type="text" name="title" required placeholder="e.g. Master Back-end Architecture & Local AI" style="flex:1;" />' +
            '<button type="submit" class="btn btn-primary btn-sm">+ Add Goal</button>' +
          "</form>" +
          (goals.length === 0
            ? '<div class="muted">No long-term goals yet. Link strategic objectives to projects, works, and learning tracks.</div>'
            : goals.slice(0, 6).map((g) =>
                '<div class="list-item">' +
                  '<div><strong>' + esc(g.title) + '</strong> <span class="badge">' + esc(g.category) + '</span><div class="subtle mono" style="font-size:11.5px;">Progress: ' + esc(g.progressPercent) + "% · projects=" + (g.projectIds || []).length + " · works=" + (g.workIds || []).length + "</div></div>" +
                  '<span class="badge ' + statusClass(g.status) + '">' + esc(g.status) + "</span>" +
                "</div>"
              ).join("")) +
        "</div>" +
      "</div>" +
      '<div class="card stack">' +
        '<div class="card-header"><h3 class="card-title">Autonomous Self-Diagnostics</h3><span class="subtle mono">Checked ' + esc(fmtTime(diag.checkedAt)) + "</span></div>" +
        (diag.findings || []).map((f) =>
          '<div class="list-item">' +
            '<div style="min-width:0;flex:1;">' +
              '<div class="row" style="gap:6px;"><span class="badge ' + (f.severity === "OK" ? "active" : f.severity === "ERROR" ? "danger" : f.severity === "WARNING" ? "warn" : "orchestrate") + '">' + esc(f.severity) + '</span><span class="badge infra">' + esc(f.area) + '</span><strong>' + esc(f.title) + "</strong></div>" +
              '<div class="muted" style="font-size:12.5px;">' + esc(f.detail) + "</div>" +
              (f.suggestedAction ? '<div class="subtle" style="font-size:11.5px;">Suggested: ' + esc(f.suggestedAction) + "</div>" : "") +
            "</div>" +
          "</div>"
        ).join("") +
      "</div>" +
    "</div>";

  container.querySelectorAll('[data-action="win-install"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        await apiRequest("/api/system/startup/install", { method: "POST", body: { mode: btn.dataset.mode } });
        toast("Windows startup enabled (" + btn.dataset.mode + ")");
        ctx.refresh();
      } catch (err) {
        toast(err.message, "err");
      }
    });
  });

  container.querySelector('[data-action="win-uninstall"]')?.addEventListener("click", async () => {
    try {
      await apiRequest("/api/system/startup/uninstall", { method: "POST", body: {} });
      toast("Windows startup disabled");
      ctx.refresh();
    } catch (err) {
      toast(err.message, "err");
    }
  });

  container.querySelector("#lt-goal-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    const title = String(fd.get("title") || "").trim();
    if (!title) return;
    try {
      await apiRequest("/api/goals", {
        method: "POST",
        body: {
          title,
          description: "Long-term strategic goal tracked via SYNAPSE Goal Manager.",
          category: "LEARNING",
          priority: "HIGH",
          milestones: ["Setup research & semantic index", "Complete core study milestones"],
        },
      });
      toast("Long-term goal added");
      ctx.refresh();
    } catch (err) {
      toast(err.message, "err");
    }
  });
}
`;
