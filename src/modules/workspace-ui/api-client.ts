export const API_CLIENT_JS = `
const csrfMeta = document.querySelector('meta[name="synapse-csrf"]');
const CSRF_TOKEN = csrfMeta ? csrfMeta.getAttribute("content") || "" : "";

export function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function fmtTime(iso) {
  if (!iso) return "-";
  try {
    const d = new Date(iso);
    return d.toLocaleString(undefined, {
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return iso;
  }
}

export function statusClass(status) {
  const s = String(status || "").toLowerCase();
  if (["active", "completed", "approved", "ok"].includes(s)) return "active";
  if (["ready", "planning", "running"].includes(s)) return "orchestrate";
  if (["paused", "pending", "waiting_approval", "medium"].includes(s)) return "warn";
  if (["blocked", "failed", "denied", "critical", "high"].includes(s)) return "danger";
  return "";
}

export function toast(message, type = "ok") {
  const stack = document.getElementById("toast-stack");
  if (!stack) return;
  const el = document.createElement("div");
  el.className = "toast " + (type === "err" ? "err" : "ok");
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

export async function apiRequest(path, options = {}) {
  const method = (options.method || "GET").toUpperCase();
  const headers = { Accept: "application/json", ...(options.headers || {}) };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (method !== "GET" && method !== "HEAD") {
    headers["X-Synapse-CSRF"] = CSRF_TOKEN;
  }

  const res = await fetch(path, {
    method,
    headers,
    credentials: "same-origin",
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const contentType = res.headers.get("content-type") || "";
  if (!res.ok) {
    let errMsg = "Request failed (" + res.status + ")";
    if (contentType.includes("application/json")) {
      const payload = await res.json().catch(() => null);
      if (payload && payload.error && payload.error.message) {
        errMsg = payload.error.message;
      }
    }
    throw new Error(errMsg);
  }

  if (contentType.includes("application/json")) {
    return res.json();
  }
  return res.text();
}

export const ICONS = {
  logo: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><polygon points="12 2 22 8.5 22 15.5 12 22 2 15.5 2 8.5 12 2"/><circle cx="12" cy="12" r="3"/></svg>',
  overview: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>',
  projects: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
  workspace: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>',
  planner: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="6" cy="6" r="3"/><circle cx="18" cy="6" r="3"/><circle cx="12" cy="18" r="3"/><path d="M8.5 7.5 11 15M15.5 7.5 13 15"/></svg>',
  memory: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v6c0 1.66 3.58 3 8 3s8-1.34 8-3V5"/><path d="M4 11v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6"/></svg>',
  activity: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>',
  providers: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3"/></svg>',
  settings: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
  autonomy: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>',
  knowledge: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>',
  learning: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M22 10v6M2 10l10-5 10 5-10 5z"/><path d="M6 12v5c3 3 9 3 12 0v-5"/></svg>',
  briefing: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/></svg>',
  intelligence: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M12 2a7 7 0 0 1 7 7c0 2.6-1.4 4.8-3.5 6l-.5 3H9l-.5-3A7 7 0 0 1 12 2z"/><line x1="9" y1="21" x2="15" y2="21"/></svg>',
  media: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2"/></svg>',
  computer: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>',
  diagnostics: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M12 2l3 7h7l-5.5 4 2 7L12 16l-6.5 4 2-7L2 9h7z"/></svg>',
  workorders: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><rect x="8" y="2" width="8" height="4" rx="1"/><path d="m9 14 2 2 4-4"/></svg>',
  search: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>',
};

export function connectSse(onEvent, onStatus, getScope = () => ({})) {
  let source = null;
  let closed = false;
  let lastEventId = null;
  let hadDisconnect = false;
  let reconnectTimer = null;

  const connect = () => {
    if (closed) return;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (source) {
      source.close();
      source = null;
    }
    const scope = getScope() || {};
    const qs = new URLSearchParams();
    if (scope.projectId) qs.set("projectId", scope.projectId);
    if (scope.workOrderId) qs.set("workOrderId", scope.workOrderId);
    if (lastEventId !== null) qs.set("lastEventId", String(lastEventId));
    const url = "/api/events/stream" + (qs.toString() ? "?" + qs.toString() : "");

    source = new EventSource(url);
    source.addEventListener("connected", (ev) => {
      try {
        const info = JSON.parse(ev.data);
        if (typeof info.latestEventId === "number" && lastEventId === null) {
          lastEventId = info.latestEventId;
        }
      } catch {
        // Ignore malformed handshake metadata
      }
      const needsResync = hadDisconnect;
      hadDisconnect = false;
      onStatus(true, { resync: needsResync });
    });
    source.addEventListener("resync_required", (ev) => {
      try {
        const info = JSON.parse(ev.data);
        if (typeof info.latestEventId === "number") {
          lastEventId = info.latestEventId;
        }
      } catch {
        // Ignore
      }
      onStatus(true, { resync: true });
    });

    const types = [
      "execution:progress",
      "work:event",
      "project:updated",
      "memory:updated",
      "provider:updated",
      "approval:updated",
      "audit:recorded",
      "daemon:updated",
      "schedule:updated",
      "research:discovered",
      "knowledge:updated",
      "learning:updated",
      "briefing:created",
      "notification:created",
      "router:routed",
      "llm:stream",
      "media:updated",
      "semantic:indexed",
      "computer-use:session",
      "computer-use:action",
      "startup:updated",
      "goal:updated",
      "diagnostics:completed",
      "handoff:order_updated",
      "handoff:receipt_recorded",
      "handoff:verdict_recorded",
      "obsidian:synced",
      "operational:lifecycle",
    ];
    for (const t of types) {
      source.addEventListener(t, (ev) => {
        if (ev.lastEventId && /^\\d+$/.test(ev.lastEventId)) {
          lastEventId = Number.parseInt(ev.lastEventId, 10);
        }
        try {
          onEvent(t, JSON.parse(ev.data));
        } catch {
          // Ignore malformed event frames
        }
      });
    }
    source.onerror = () => {
      hadDisconnect = true;
      onStatus(false, { resync: false });
      source.close();
      if (!closed) {
        reconnectTimer = setTimeout(connect, 3000);
      }
    };
  };

  connect();
  return {
    reconnect() {
      lastEventId = null;
      hadDisconnect = true;
      connect();
    },
    close() {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (source) source.close();
    },
  };
}
`;
