import crypto from "node:crypto";
import type { SynapseEventBus } from "../../kernel/events.js";
import type { DiagnosticFinding, SystemDiagnosticReport } from "../../kernel/stage5-types.js";
import type { ProviderManager, ProviderRouter } from "../agent-gateway/index.js";
import type { AudiovisualPipeline } from "../audiovisual/index.js";
import {
  DAEMON_LEASE_KEY,
  type PersistentScheduler,
  type ProcessLeaseManager,
  type ResourceManager,
} from "../autonomy/index.js";
import type { ComputerUseGateway } from "../computer-use/index.js";
import type { HybridKnowledgeSearch } from "../semantic-knowledge/index.js";
import type { WindowsStartupManager } from "../windows-integration/index.js";

export interface AutonomousDiagnosticsOptions {
  providerManager: ProviderManager;
  providerRouter: ProviderRouter;
  leaseManager: ProcessLeaseManager;
  scheduler: PersistentScheduler;
  resourceManager: ResourceManager;
  audiovisualPipeline: AudiovisualPipeline;
  hybridSearch: HybridKnowledgeSearch;
  computerUseGateway: ComputerUseGateway;
  windowsStartupManager: WindowsStartupManager;
  eventBus?: SynapseEventBus;
}

/**
 * Autonomous Diagnostics Engine.
 * Inspects real runtime health across Providers, Daemon, Scheduler, Resources, Semantic Index,
 * Audiovisual binaries/models, Computer Use browser/desktop readiness, and Windows Startup.
 * Produces actionable proposals WITHOUT automatically mutating critical settings.
 */
export class AutonomousDiagnosticsService {
  constructor(private readonly options: AutonomousDiagnosticsOptions) {}

  public async runDiagnostics(signal?: AbortSignal): Promise<SystemDiagnosticReport> {
    const findings: DiagnosticFinding[] = [];
    const add = (f: Omit<DiagnosticFinding, "id">) =>
      findings.push({ id: crypto.randomUUID(), ...f });

    // 1. Local AI Providers
    const providers = this.options.providerManager.listProviders();
    const localProviders = providers.filter(
      (p) => (p.type === "ollama" || p.type === "openai-compatible") && p.enabled,
    );
    const routeCheck = await this.options.providerRouter.route("CLASSIFICATION", { signal });
    if (routeCheck.strategy === "LOCAL_LLM") {
      add({
        area: "PROVIDERS",
        severity: "OK",
        title: `Local AI ready (${routeCheck.providerId}/${routeCheck.model})`,
        detail: routeCheck.reason,
        suggestedAction: null,
        requiresApproval: false,
      });
    } else if (localProviders.length === 0) {
      add({
        area: "PROVIDERS",
        severity: "WARNING",
        title: "No local LLM provider configured",
        detail:
          "SYNAPSE is operating with deterministic offline strategies. Paid cloud fallback remains blocked (allowPaidProviders=false).",
        suggestedAction:
          "Install Ollama locally and register it in Intelligence Center / Providers.",
        requiresApproval: true,
      });
    } else {
      add({
        area: "PROVIDERS",
        severity: "WARNING",
        title: "Configured local LLM providers are offline",
        detail: routeCheck.reason,
        suggestedAction: "Start local Ollama or OpenAI-compatible server and test connection.",
        requiresApproval: true,
      });
    }

    // 2. Daemon & Leases
    const daemonLease = this.options.leaseManager.getLease(DAEMON_LEASE_KEY);
    if (daemonLease && Date.parse(daemonLease.expiresAt) > Date.now()) {
      add({
        area: "DAEMON",
        severity: "OK",
        title: `Daemon active (PID ${daemonLease.pid})`,
        detail: `Lease owned by ${daemonLease.ownerId}, expires at ${daemonLease.expiresAt}.`,
        suggestedAction: null,
        requiresApproval: false,
      });
    } else {
      add({
        area: "DAEMON",
        severity: "INFO",
        title: "Background daemon is not currently running",
        detail:
          "Scheduled autonomous jobs will run when you start `synapse daemon start` or `daemon run`.",
        suggestedAction: "Run `synapse daemon start` or enable optional Windows logon startup.",
        requiresApproval: true,
      });
    }

    // 3. Scheduler health (delayed/failed schedules)
    const schedules = this.options.scheduler.listSchedules();
    const nowMs = Date.now();
    const overdue = schedules.filter(
      (s) => s.status === "ACTIVE" && s.nextRunAt && Date.parse(s.nextRunAt) < nowMs - 5 * 60_000,
    );
    if (overdue.length > 0) {
      add({
        area: "SCHEDULER",
        severity: "WARNING",
        title: `${overdue.length} overdue active schedule(s) detected`,
        detail: `Overdue schedules: ${overdue
          .map((s) => s.name)
          .slice(0, 4)
          .join(", ")}.`,
        suggestedAction: "Start daemon or trigger schedule tick to evaluate missed-run policies.",
        requiresApproval: false,
      });
    } else {
      add({
        area: "SCHEDULER",
        severity: "OK",
        title: `Scheduler healthy (${schedules.length} persisted schedule(s))`,
        detail: "No overdue schedules detected.",
        suggestedAction: null,
        requiresApproval: false,
      });
    }

    // 4. Resource Manager
    const resSnap = this.options.resourceManager.getSnapshot();
    if (resSnap.autoPaused) {
      add({
        area: "RESOURCES",
        severity: "ERROR",
        title: "Resource Manager auto-paused autonomous jobs",
        detail: resSnap.pauseReason ?? "Configured daily resource budget reached.",
        suggestedAction: "Inspect Resource Monitor and review limits before resuming.",
        requiresApproval: true,
      });
    } else {
      add({
        area: "RESOURCES",
        severity: "OK",
        title: "Resource budgets within limits",
        detail: `Active jobs: ${resSnap.activeConcurrentJobs}/${resSnap.limits.maxConcurrentJobs}, allowPaidProviders=${resSnap.limits.allowPaidProviders}.`,
        suggestedAction: null,
        requiresApproval: false,
      });
    }

    // 5. Semantic Index
    const semStatus = await this.options.hybridSearch.getIndexStatus(signal);
    if (semStatus.incompatibleCount > 0 || semStatus.staleCount > 0) {
      add({
        area: "SEMANTIC_INDEX",
        severity: "WARNING",
        title: `Semantic index needs refresh (${semStatus.incompatibleCount} incompatible, ${semStatus.staleCount} stale)`,
        detail: `Indexed ${semStatus.indexedCount}/${semStatus.totalKnowledgeItems} knowledge items. SQLite FTS5 remains fully operational.`,
        suggestedAction: "Run semantic reindex once a local embedding model is available.",
        requiresApproval: false,
      });
    } else if (!semStatus.providerAvailable) {
      add({
        area: "SEMANTIC_INDEX",
        severity: "INFO",
        title: "Local embedding provider unavailable (FTS5 fallback active)",
        detail: `SQLite FTS5 full-text search is active across ${semStatus.totalKnowledgeItems} item(s).`,
        suggestedAction:
          "Pull a local embedding model (e.g. `ollama pull nomic-embed-text`) to enable hybrid vector retrieval.",
        requiresApproval: true,
      });
    } else {
      add({
        area: "SEMANTIC_INDEX",
        severity: "OK",
        title: `Hybrid semantic index ready (${semStatus.indexedCount}/${semStatus.totalKnowledgeItems})`,
        detail: `Active embedding model: ${semStatus.activeModel ?? "detected"}.`,
        suggestedAction: null,
        requiresApproval: false,
      });
    }

    // 6. Audiovisual Environment
    const audioEnv = this.options.audiovisualPipeline.getEnvironmentStatus();
    if (audioEnv.readyForLocalTranscription) {
      add({
        area: "AUDIOVISUAL",
        severity: "OK",
        title: "Local Whisper transcription engine detected",
        detail: `FFmpeg: ${audioEnv.ffmpegInstalled ? "installed" : "missing"}.`,
        suggestedAction: audioEnv.ffmpegInstalled
          ? null
          : "Install FFmpeg to enable MP4/WebM video audio extraction.",
        requiresApproval: true,
      });
    } else {
      add({
        area: "AUDIOVISUAL",
        severity: "INFO",
        title: "Local Whisper engine not installed on host",
        detail: audioEnv.limitations.join(" "),
        suggestedAction:
          "Install whisper.cpp (whisper-cli) or faster-whisper + FFmpeg to decode local audio/video files.",
        requiresApproval: true,
      });
    }

    // 7. Computer Use Capabilities
    const cuCap = this.options.computerUseGateway.getCapabilitiesStatus();
    add({
      area: "COMPUTER_USE",
      severity: cuCap.browserAvailable ? "OK" : "WARNING",
      title: cuCap.browserAvailable
        ? "Controlled Browser Agent ready (local Chromium/Edge CDP)"
        : "No Chromium/Edge binary detected for Browser Agent",
      detail: `Chromium: ${cuCap.chromiumPath ?? "not found"} | Desktop inspection: ${cuCap.desktopSupported ? "Windows supported" : "unsupported"} | Active sessions: ${cuCap.activeSessionCount}.`,
      suggestedAction: cuCap.browserAvailable
        ? null
        : "Install Chrome/Edge or set SYNAPSE_CHROME_PATH.",
      requiresApproval: true,
    });

    // 8. Windows Startup Status
    const startup = this.options.windowsStartupManager.getStatus();
    add({
      area: "WINDOWS_STARTUP",
      severity: startup.errors.length > 0 ? "WARNING" : "OK",
      title: startup.installed
        ? `Windows logon startup enabled (${startup.taskName}, mode=${startup.mode})`
        : "Windows logon startup is disabled (opt-in)",
      detail:
        startup.errors.length > 0
          ? startup.errors.join(" ")
          : `Platform=${startup.platform}, schtasks=${startup.schtasksAvailable ? "available" : "unavailable"}.`,
      suggestedAction: startup.installed
        ? null
        : "Run `synapse daemon install-startup` or enable in Settings if desired.",
      requiresApproval: true,
    });

    const errorCount = findings.filter((f) => f.severity === "ERROR").length;
    const warningCount = findings.filter((f) => f.severity === "WARNING").length;
    const healthyCount = findings.filter((f) => f.severity === "OK").length;
    const overallStatus =
      errorCount > 0 ? "ATTENTION_REQUIRED" : warningCount > 0 ? "DEGRADED" : "HEALTHY";

    const report: SystemDiagnosticReport = {
      checkedAt: new Date().toISOString(),
      overallStatus,
      findings,
      summary: { healthyCount, warningCount, errorCount },
    };
    this.options.eventBus?.emit("diagnostics:completed", report);
    return report;
  }
}
