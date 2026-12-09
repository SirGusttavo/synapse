import crypto from "node:crypto";
import path from "node:path";
import { ApprovalDeniedError, ComputerUseError } from "../../kernel/errors.js";
import type { SynapseEventBus } from "../../kernel/events.js";
import type {
  ActionVerificationResult,
  BrowserSessionRecord,
  ComputerUseActionRecord,
  ComputerUseActionType,
  DomainPolicyConfig,
  PromptInjectionReport,
} from "../../kernel/stage5-types.js";
import type { SqliteComputerUseRepository } from "../../storage/index.js";
import type { AuditService } from "../audit/index.js";
import type { ResourceManager } from "../autonomy/index.js";
import type { ActorRegistry } from "../handoff-ledger/index.js";
import { redactText } from "../security/index.js";
import type { ApprovalCenter } from "../work-engine/index.js";
import {
  type BrowserElementSnapshot,
  type BrowserPageSnapshot,
  CdpBrowserDriver,
  detectLocalChromiumBinary,
  type IBrowserSessionDriver,
} from "./browser-agent.js";
import {
  type DesktopWindowInfo,
  type IDesktopAdapter,
  WindowsDesktopAdapter,
} from "./desktop-adapter.js";
import {
  classifyComputerUseRisk,
  evaluateDomainPolicy,
  intersectAllowedDomains,
  scanForPromptInjection,
} from "./guards.js";

const COMPUTER_USE_APPROVAL_TTL_MS = 15 * 60 * 1000;

export function computeComputerUseActionDigest(params: {
  sessionId: string | null;
  actionType: ComputerUseActionType;
  target: string;
  labelHint?: string;
}): string {
  const canonical = JSON.stringify({
    sessionId: params.sessionId ?? null,
    actionType: params.actionType,
    target: params.target.trim(),
    labelHint: params.labelHint?.trim() ?? null,
  });
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

export interface ComputerUseGatewayOptions {
  repository: SqliteComputerUseRepository;
  screenshotsDir: string;
  approvalCenter?: ApprovalCenter;
  actorRegistry?: ActorRegistry;
  auditService?: AuditService;
  resourceManager?: ResourceManager;
  eventBus?: SynapseEventBus;
  driverFactory?: (opts: { allowDownloads: boolean }) => Promise<IBrowserSessionDriver>;
  desktopAdapter?: IDesktopAdapter;
}

export interface OpenBrowserSessionInput {
  projectId?: string | null;
  workId?: string | null;
  allowedDomains?: string[];
  maxMinutes?: number;
}

const CLEAN_INJECTION: PromptInjectionReport = {
  detected: false,
  severity: "NONE",
  patterns: [],
  excerpt: null,
};

/**
 * Central governed Computer Use Gateway.
 * Provides Browser Agent (CDP) and Desktop Inspection/Capture capabilities strictly inside
 * SYNAPSE's DomainPolicyGuard, PromptInjectionGuard, Risk Classification, ApprovalCenter,
 * Action Verification, and immediate session cancellation controls.
 */
export class ComputerUseGateway {
  private readonly liveDrivers = new Map<string, IBrowserSessionDriver>();
  private readonly driverFactory: (opts: {
    allowDownloads: boolean;
  }) => Promise<IBrowserSessionDriver>;
  private readonly desktopAdapter: IDesktopAdapter;

  constructor(private readonly options: ComputerUseGatewayOptions) {
    this.driverFactory =
      options.driverFactory ??
      ((opts) => CdpBrowserDriver.launch({ allowDownloads: opts.allowDownloads }));
    this.desktopAdapter = options.desktopAdapter ?? new WindowsDesktopAdapter();
  }

  public getCapabilitiesStatus(): {
    browserAvailable: boolean;
    chromiumPath: string | null;
    desktopSupported: boolean;
    activeSessionCount: number;
    policy: DomainPolicyConfig;
  } {
    const chromiumPath = detectLocalChromiumBinary();
    return {
      browserAvailable: Boolean(chromiumPath) || Boolean(this.options.driverFactory),
      chromiumPath,
      desktopSupported: this.desktopAdapter.isSupported(),
      activeSessionCount: this.liveDrivers.size,
      policy: this.getDomainPolicy(),
    };
  }

  public getDomainPolicy(): DomainPolicyConfig {
    return this.options.repository.getDomainPolicy();
  }

  public updateDomainPolicy(patch: Partial<DomainPolicyConfig>): DomainPolicyConfig {
    return this.options.repository.saveDomainPolicy(patch);
  }

  public listSessions(status?: BrowserSessionRecord["status"], limit = 30): BrowserSessionRecord[] {
    return this.options.repository.listSessions(status, limit);
  }

  public listActions(filter?: {
    sessionId?: string;
    status?: ComputerUseActionRecord["status"];
    limit?: number;
  }): ComputerUseActionRecord[] {
    return this.options.repository.listActions(filter);
  }

  public async openSession(input?: OpenBrowserSessionInput): Promise<BrowserSessionRecord> {
    const policy = this.getDomainPolicy();
    const effectiveAllowedDomains = intersectAllowedDomains(policy, input?.allowedDomains);
    const maxMin = Math.min(input?.maxMinutes ?? policy.maxSessionMinutes, 60);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + maxMin * 60_000).toISOString();

    const driver = await this.driverFactory({ allowDownloads: policy.allowDownloads });
    const session: BrowserSessionRecord = {
      id: crypto.randomUUID(),
      projectId: input?.projectId ?? null,
      workId: input?.workId ?? null,
      status: "ACTIVE",
      currentUrl: "about:blank",
      title: null,
      allowedDomains: effectiveAllowedDomains,
      stepsExecuted: 0,
      startedAt: now.toISOString(),
      expiresAt,
      stoppedAt: null,
      error: null,
    };

    this.liveDrivers.set(session.id, driver);
    this.options.repository.upsertSession(session);
    this.options.eventBus?.emit("computer-use:session", session);
    return session;
  }

  public async stopSession(
    sessionId: string,
    reason?: string,
    opts?: { finalStatus?: "STOPPED" | "EXPIRED"; persist?: boolean },
  ): Promise<BrowserSessionRecord> {
    const finalStatus = opts?.finalStatus ?? "STOPPED";
    const persist = opts?.persist ?? true;
    const session = persist ? this.options.repository.findSession(sessionId) : null;
    if (persist && !session) {
      throw new ComputerUseError(`Browser session '${sessionId}' not found`);
    }
    const driver = this.liveDrivers.get(sessionId);
    if (driver) {
      this.liveDrivers.delete(sessionId);
      await driver.close().catch(() => undefined);
    }
    if (!persist || !session) {
      return {
        id: sessionId,
        projectId: null,
        workId: null,
        status: finalStatus,
        currentUrl: null,
        title: null,
        allowedDomains: [],
        stepsExecuted: 0,
        startedAt: new Date().toISOString(),
        expiresAt: new Date().toISOString(),
        stoppedAt: new Date().toISOString(),
        error: reason ?? null,
      };
    }
    const updated: BrowserSessionRecord = {
      ...session,
      status: finalStatus,
      stoppedAt: new Date().toISOString(),
      error: reason ?? session.error,
    };
    this.options.repository.upsertSession(updated);
    this.options.eventBus?.emit("computer-use:session", updated);
    return updated;
  }

  public async stopAllSessions(reason = "Stopped by operator"): Promise<number> {
    const ids = [...this.liveDrivers.keys()];
    for (const id of ids) {
      await this.stopSession(id, reason);
    }
    return ids.length;
  }

  /**
   * Closes live browser drivers without writing to SQLite — safe to invoke during synchronous runtime.close()
   * so async teardown never races against a closed database handle.
   */
  public closeLiveDriversDetached(): void {
    const drivers = [...this.liveDrivers.values()];
    this.liveDrivers.clear();
    for (const driver of drivers) {
      void driver.close().catch(() => undefined);
    }
  }

  private getActiveSessionOrThrow(sessionId: string): {
    session: BrowserSessionRecord;
    driver: IBrowserSessionDriver;
    policy: DomainPolicyConfig;
  } {
    const session = this.options.repository.findSession(sessionId);
    if (!session) {
      throw new ComputerUseError(`Browser session '${sessionId}' not found`);
    }
    if (session.status !== "ACTIVE") {
      throw new ComputerUseError(
        `Browser session '${sessionId}' is not active (${session.status})`,
      );
    }
    if (Date.now() > Date.parse(session.expiresAt)) {
      session.status = "EXPIRED";
      session.stoppedAt = new Date().toISOString();
      session.error = "Session expired";
      this.options.repository.upsertSession(session);
      const expiredDriver = this.liveDrivers.get(sessionId);
      if (expiredDriver) {
        this.liveDrivers.delete(sessionId);
        void expiredDriver.close().catch(() => undefined);
      }
      this.options.eventBus?.emit("computer-use:session", session);
      throw new ComputerUseError(`Browser session '${sessionId}' has expired`);
    }
    const policy = this.getDomainPolicy();
    if (session.stepsExecuted >= policy.maxStepsPerSession) {
      throw new ComputerUseError(
        `Browser session '${sessionId}' reached maxStepsPerSession (${policy.maxStepsPerSession})`,
      );
    }
    const driver = this.liveDrivers.get(sessionId);
    if (!driver) {
      throw new ComputerUseError(`Live browser driver for session '${sessionId}' is unavailable`);
    }
    return { session, driver, policy };
  }

  private recordAction(action: ComputerUseActionRecord): ComputerUseActionRecord {
    this.options.repository.saveAction(action);
    this.options.eventBus?.emit("computer-use:action", action);
    return action;
  }

  private auditComputerUse(params: {
    actor: string;
    operation: string;
    input: Record<string, unknown>;
    policyDecision: "AUTO" | "HUMAN_APPROVAL" | "DENIED";
    approvalStatus: "not_required" | "approved" | "denied";
    status: "COMPLETED" | "DENIED" | "FAILED";
    errorSummary?: string | null;
  }): void {
    this.options.auditService?.record({
      taskId: `cu-${crypto.randomUUID().slice(0, 12)}`,
      actor: params.actor,
      operation: params.operation,
      category: "system",
      workingDirectory: this.options.screenshotsDir,
      input: params.input,
      policyLevel: params.policyDecision,
      policyDecision: params.policyDecision,
      approvalStatus: params.approvalStatus,
      status: params.status,
      exitCode: params.status === "COMPLETED" ? 0 : 1,
      durationMs: 0,
      errorSummary: params.errorSummary ?? null,
    });
  }

  private requireApprovalBlock(params: {
    sessionId: string | null;
    projectId: string | null;
    workId: string | null;
    actionType: ComputerUseActionType;
    target: string;
    labelHint?: string;
    riskLevel: "LOW" | "MODERATE" | "HIGH";
    reason: string;
  }): ComputerUseActionRecord {
    const actionDigest = computeComputerUseActionDigest({
      sessionId: params.sessionId,
      actionType: params.actionType,
      target: params.target,
      labelHint: params.labelHint,
    });
    const expiresAt = new Date(Date.now() + COMPUTER_USE_APPROVAL_TTL_MS).toISOString();
    let approvalId: string | null = null;
    if (this.options.approvalCenter && params.workId && params.projectId) {
      const req = this.options.approvalCenter.requestApproval({
        workId: params.workId,
        projectId: params.projectId,
        operation: params.actionType,
        affectedResources: [params.target],
        expectedImpact: `${params.riskLevel}-risk Computer Use operation on ${params.target}`,
        requestedBy: "computer-use-gateway",
        reason: params.reason,
        riskLevel: params.riskLevel === "HIGH" ? "HIGH" : "MEDIUM",
        payloadDigest: actionDigest,
        expiresAt,
      });
      approvalId = req.id;
    }

    const action = this.recordAction({
      id: crypto.randomUUID(),
      sessionId: params.sessionId,
      projectId: params.projectId,
      workId: params.workId,
      actionType: params.actionType,
      target: redactText(params.target),
      riskLevel: params.riskLevel,
      approvalId,
      approvalStatus: "PENDING_APPROVAL",
      status: "PENDING_APPROVAL",
      verification: null,
      promptInjection: CLEAN_INJECTION,
      screenshotPath: null,
      result: {
        reason: params.reason,
        actionDigest,
        expiresAt,
        consumedAt: null,
      },
      error: params.reason,
      createdAt: new Date().toISOString(),
    });
    this.auditComputerUse({
      actor: "computer-use-gateway",
      operation: `computer_use.${params.actionType.toLowerCase()}`,
      input: {
        sessionId: params.sessionId,
        target: redactText(params.target),
        actionId: action.id,
        approvalId: approvalId ?? action.id,
      },
      policyDecision: "HUMAN_APPROVAL",
      approvalStatus: "denied",
      status: "DENIED",
      errorSummary: params.reason,
    });
    return action;
  }

  /**
   * Server-side human approval for standalone Computer Use pending actions (no WorkItem attached).
   * Strictly verifies the approving principal via ActorRegistry (HUMAN + approve:high_risk).
   */
  public approvePendingAction(input: {
    actionId: string;
    decidedBy: string;
    note?: string;
  }): ComputerUseActionRecord {
    const existing = this.options.repository.findActionById(input.actionId);
    if (!existing) {
      throw new ApprovalDeniedError(`Computer Use action '${input.actionId}' not found`);
    }
    if (existing.approvalStatus !== "PENDING_APPROVAL" || existing.status !== "PENDING_APPROVAL") {
      throw new ApprovalDeniedError(
        `Computer Use action '${input.actionId}' is not pending approval (${existing.approvalStatus})`,
      );
    }
    const expiresAt =
      typeof existing.result.expiresAt === "string" ? existing.result.expiresAt : null;
    if (expiresAt && Date.parse(expiresAt) <= Date.now()) {
      throw new ApprovalDeniedError(`Computer Use approval '${input.actionId}' expired`);
    }

    if (!this.options.actorRegistry) {
      throw new ApprovalDeniedError(
        "ActorRegistry is required to verify HUMAN approval for Computer Use actions",
      );
    }
    const principal = this.options.actorRegistry.resolveVerifiedPrincipal(input.decidedBy);
    if (
      principal.actorKind !== "HUMAN" ||
      !principal.scopes.includes("approve:high_risk") ||
      !principal.capabilities.includes("approval.decide.high_risk")
    ) {
      throw new ApprovalDeniedError(
        `Human-only approval denied: '${principal.actorId}' (${principal.actorKind}) lacks HUMAN approve:high_risk authority`,
      );
    }

    if (existing.approvalId && this.options.approvalCenter) {
      this.options.approvalCenter.decide({
        approvalId: existing.approvalId,
        decision: "APPROVED",
        decidedBy: principal.actorId,
        note: input.note ?? "Approved Computer Use action",
      });
    }

    const updatedResult: Record<string, unknown> = {
      ...existing.result,
      approvedBy: principal.actorId,
      approvedByKind: principal.actorKind,
      approvedAt: new Date().toISOString(),
      decisionNote: input.note ? redactText(input.note) : null,
    };
    this.options.repository.updateActionApproval({
      id: existing.id,
      approvalStatus: "APPROVED",
      status: "PENDING_APPROVAL",
      result: updatedResult,
      error: null,
    });
    const updated = this.options.repository.findActionById(existing.id) ?? {
      ...existing,
      approvalStatus: "APPROVED" as const,
      result: updatedResult,
      error: null,
    };
    this.auditComputerUse({
      actor: principal.actorId,
      operation: `computer_use.approve:${existing.actionType.toLowerCase()}`,
      input: { actionId: existing.id, target: existing.target },
      policyDecision: "HUMAN_APPROVAL",
      approvalStatus: "approved",
      status: "COMPLETED",
    });
    this.options.eventBus?.emit("computer-use:action", updated);
    return updated;
  }

  private verifyAndConsumeApproval(params: {
    approvalId: string;
    sessionId: string | null;
    actionType: ComputerUseActionType;
    target: string;
    labelHint?: string;
    consumedBy?: string;
  }): string {
    const expectedDigest = computeComputerUseActionDigest({
      sessionId: params.sessionId,
      actionType: params.actionType,
      target: params.target,
      labelHint: params.labelHint,
    });

    // Path 1: ApprovalCenter record (work-linked sessions)
    const centerRecord = this.options.approvalCenter?.getById(params.approvalId) ?? null;
    if (centerRecord && this.options.approvalCenter) {
      this.options.approvalCenter.revalidateAndConsume({
        approvalId: centerRecord.id,
        operation: params.actionType,
        affectedResources: [params.target],
        expectedImpact: centerRecord.expectedImpact,
        reason: centerRecord.reason,
        payloadDigest: expectedDigest,
        consumedBy: params.consumedBy ?? "computer-use-gateway",
      });
      return centerRecord.id;
    }

    // Path 2: Server-verified standalone Computer Use pending action
    const pendingAction = this.options.repository.findActionById(params.approvalId);
    if (!pendingAction) {
      throw new ApprovalDeniedError(
        `Computer Use approval '${params.approvalId}' not found; client-controlled approval flags are forbidden`,
      );
    }
    if (pendingAction.approvalId && this.options.approvalCenter) {
      this.options.approvalCenter.revalidateAndConsume({
        approvalId: pendingAction.approvalId,
        operation: params.actionType,
        affectedResources: [params.target],
        expectedImpact: `${pendingAction.riskLevel}-risk Computer Use operation on ${params.target}`,
        reason:
          typeof pendingAction.result.reason === "string"
            ? pendingAction.result.reason
            : (pendingAction.error ?? "Computer Use approval"),
        payloadDigest: expectedDigest,
        consumedBy: params.consumedBy ?? "computer-use-gateway",
      });
    }
    if (pendingAction.approvalStatus !== "APPROVED") {
      throw new ApprovalDeniedError(
        `Computer Use approval '${params.approvalId}' is not APPROVED (${pendingAction.approvalStatus})`,
      );
    }
    if (pendingAction.result.approvedByKind !== "HUMAN") {
      throw new ApprovalDeniedError(
        `Computer Use approval '${params.approvalId}' lacks verified HUMAN decider`,
      );
    }
    const expiresAt =
      typeof pendingAction.result.expiresAt === "string" ? pendingAction.result.expiresAt : null;
    if (!expiresAt || Date.parse(expiresAt) <= Date.now()) {
      throw new ApprovalDeniedError(`Computer Use approval '${params.approvalId}' has expired`);
    }
    if (pendingAction.result.consumedAt) {
      throw new ApprovalDeniedError(
        `Computer Use approval replay denied: '${params.approvalId}' was already consumed`,
      );
    }
    if (pendingAction.result.actionDigest !== expectedDigest) {
      throw new ApprovalDeniedError(
        `Computer Use approval tampering/mismatch denied for '${params.approvalId}': target or session does not match approved action`,
      );
    }

    const consumedAt = new Date().toISOString();
    this.options.repository.updateActionApproval({
      id: pendingAction.id,
      approvalStatus: "APPROVED",
      status: "COMPLETED",
      result: {
        ...pendingAction.result,
        consumedAt,
        consumedBy: params.consumedBy ?? "computer-use-gateway",
      },
      error: null,
    });
    return pendingAction.id;
  }

  /**
   * Navigates an active browser session to a URL after DomainPolicyGuard checks,
   * verifies redirect destinations against policy, scans extracted content for prompt injection,
   * and verifies page load state.
   */
  public async navigate(
    sessionId: string,
    url: string,
    opts?: { approvalId?: string; timeoutMs?: number },
  ): Promise<{ action: ComputerUseActionRecord; page: BrowserPageSnapshot | null }> {
    const { session, driver, policy } = this.getActiveSessionOrThrow(sessionId);
    const effectivePolicy: DomainPolicyConfig = {
      ...policy,
      allowedDomains: session.allowedDomains,
    };

    const check = evaluateDomainPolicy(url, effectivePolicy);
    let consumedApprovalId: string | null = null;
    if (!check.allowed) {
      if (check.isBlocked || !check.requiresApproval) {
        const blocked = this.recordAction({
          id: crypto.randomUUID(),
          sessionId,
          projectId: session.projectId,
          workId: session.workId,
          actionType: "BROWSER_NAVIGATE",
          target: redactText(url),
          riskLevel: "HIGH",
          approvalId: null,
          approvalStatus: "DENIED",
          status: "BLOCKED",
          verification: {
            passed: false,
            checks: [{ name: "domain_policy", passed: false, detail: check.reason }],
          },
          promptInjection: CLEAN_INJECTION,
          screenshotPath: null,
          result: { blocked: true },
          error: check.reason,
          createdAt: new Date().toISOString(),
        });
        this.auditComputerUse({
          actor: "computer-use-gateway",
          operation: "computer_use.browser_navigate",
          input: { sessionId, url: redactText(url) },
          policyDecision: "DENIED",
          approvalStatus: "denied",
          status: "DENIED",
          errorSummary: check.reason,
        });
        throw new ComputerUseError(check.reason, { details: { actionId: blocked.id } });
      }
      if (!opts?.approvalId) {
        const pending = this.requireApprovalBlock({
          sessionId,
          projectId: session.projectId,
          workId: session.workId,
          actionType: "BROWSER_NAVIGATE",
          target: url,
          riskLevel: "MODERATE",
          reason: check.reason,
        });
        return { action: pending, page: null };
      }
      consumedApprovalId = this.verifyAndConsumeApproval({
        approvalId: opts.approvalId,
        sessionId,
        actionType: "BROWSER_NAVIGATE",
        target: url,
      });
    }

    const page = await driver.navigate(url, opts?.timeoutMs);

    // Post-navigation redirect verification against DomainPolicyGuard — NEVER skipped!
    const finalCheck = evaluateDomainPolicy(page.url, effectivePolicy);
    const sameApprovedHost = Boolean(consumedApprovalId) && finalCheck.hostname === check.hostname;
    if (finalCheck.isBlocked || (!finalCheck.allowed && !sameApprovedHost)) {
      await driver.navigate("about:blank").catch(() => undefined);
      const blocked = this.recordAction({
        id: crypto.randomUUID(),
        sessionId,
        projectId: session.projectId,
        workId: session.workId,
        actionType: "BROWSER_NAVIGATE",
        target: redactText(url),
        riskLevel: "HIGH",
        approvalId: consumedApprovalId,
        approvalStatus: "DENIED",
        status: "BLOCKED",
        verification: {
          passed: false,
          checks: [
            {
              name: "redirect_domain_policy",
              passed: false,
              detail: `Redirected to unauthorized domain '${finalCheck.hostname}': ${finalCheck.reason}`,
            },
          ],
          observedUrl: page.url,
          observedTitle: page.title,
        },
        promptInjection: CLEAN_INJECTION,
        screenshotPath: null,
        result: { redirectedTo: page.url },
        error: `Redirect to unauthorized domain '${finalCheck.hostname}' blocked`,
        createdAt: new Date().toISOString(),
      });
      this.auditComputerUse({
        actor: "computer-use-gateway",
        operation: "computer_use.browser_navigate",
        input: { sessionId, url: redactText(url), redirectedTo: redactText(page.url) },
        policyDecision: "DENIED",
        approvalStatus: "denied",
        status: "DENIED",
        errorSummary: `Redirect to unauthorized domain '${finalCheck.hostname}' blocked`,
      });
      throw new ComputerUseError(
        `Redirect to unauthorized domain '${finalCheck.hostname}' blocked`,
        { details: { actionId: blocked.id, redirectedTo: page.url } },
      );
    }

    const injection = scanForPromptInjection(`${page.title}\n${page.text}`);
    session.currentUrl = page.url;
    session.title = page.title;
    session.stepsExecuted += 1;
    this.options.repository.upsertSession(session);
    this.options.eventBus?.emit("computer-use:session", session);

    const verification: ActionVerificationResult = {
      passed: page.url.startsWith("http"),
      checks: [
        { name: "domain_policy", passed: true, detail: finalCheck.reason },
        { name: "page_loaded", passed: page.url.startsWith("http"), detail: `Loaded ${page.url}` },
        {
          name: "prompt_injection_scan",
          passed: !injection.detected,
          detail: injection.detected
            ? `Untrusted page contained injection patterns: ${injection.patterns.join(", ")} (isolated as untrusted data)`
            : "No prompt injection patterns detected",
        },
      ],
      observedUrl: page.url,
      observedTitle: page.title,
    };

    const action = this.recordAction({
      id: crypto.randomUUID(),
      sessionId,
      projectId: session.projectId,
      workId: session.workId,
      actionType: "BROWSER_NAVIGATE",
      target: redactText(url),
      riskLevel: classifyComputerUseRisk({
        actionType: "BROWSER_NAVIGATE",
        target: url,
        unknownDomain: !check.allowed,
      }),
      approvalId: consumedApprovalId,
      approvalStatus: consumedApprovalId ? "APPROVED" : "AUTO",
      status: "COMPLETED",
      verification,
      promptInjection: injection,
      screenshotPath: null,
      result: {
        url: page.url,
        title: page.title,
        linksCount: page.links.length,
        untrustedExternalData: true,
      },
      error: null,
      createdAt: new Date().toISOString(),
    });

    return { action, page };
  }

  public async inspect(
    sessionId: string,
    selector?: string,
  ): Promise<{ action: ComputerUseActionRecord; elements: BrowserElementSnapshot[] }> {
    const { session, driver } = this.getActiveSessionOrThrow(sessionId);
    const rawElements = await driver.inspectElements(selector);
    const elements: BrowserElementSnapshot[] = rawElements.map((el) => ({
      ...el,
      label: redactText(el.label ?? ""),
      value: el.value !== null ? redactText(el.value) : null,
    }));
    const inspectionText = elements
      .map((el) => `${el.label ?? ""} ${el.value ?? ""}`)
      .join("\n")
      .slice(0, 32_000);
    const injection = scanForPromptInjection(inspectionText);
    session.stepsExecuted += 1;
    this.options.repository.upsertSession(session);

    const action = this.recordAction({
      id: crypto.randomUUID(),
      sessionId,
      projectId: session.projectId,
      workId: session.workId,
      actionType: "BROWSER_INSPECT",
      target: selector ?? "interactive-elements",
      riskLevel: "LOW",
      approvalId: null,
      approvalStatus: "AUTO",
      status: "COMPLETED",
      verification: {
        passed: true,
        checks: [
          {
            name: "elements_inspected",
            passed: true,
            detail: `Found ${elements.length} element(s)`,
          },
        ],
        observedUrl: session.currentUrl,
        observedTitle: session.title,
      },
      promptInjection: injection,
      screenshotPath: null,
      result: { elementsCount: elements.length, untrustedExternalData: true },
      error: null,
      createdAt: new Date().toISOString(),
    });
    return { action, elements };
  }

  public async extract(sessionId: string): Promise<{
    action: ComputerUseActionRecord;
    page: BrowserPageSnapshot;
    untrustedExternalData: true;
  }> {
    const { session, driver } = this.getActiveSessionOrThrow(sessionId);
    const page = await driver.extractContent();
    const injection = scanForPromptInjection(`${page.title}\n${page.text}`);
    session.stepsExecuted += 1;
    this.options.repository.upsertSession(session);

    const action = this.recordAction({
      id: crypto.randomUUID(),
      sessionId,
      projectId: session.projectId,
      workId: session.workId,
      actionType: "BROWSER_EXTRACT",
      target: page.url,
      riskLevel: "LOW",
      approvalId: null,
      approvalStatus: "AUTO",
      status: "COMPLETED",
      verification: {
        passed: true,
        checks: [
          {
            name: "content_extracted",
            passed: page.text.length > 0,
            detail: `${page.text.length} chars extracted`,
          },
        ],
        observedUrl: page.url,
        observedTitle: page.title,
      },
      promptInjection: injection,
      screenshotPath: null,
      result: {
        url: page.url,
        title: page.title,
        textChars: page.text.length,
        linksCount: page.links.length,
        untrustedExternalData: true,
      },
      error: null,
      createdAt: new Date().toISOString(),
    });
    return { action, page, untrustedExternalData: true };
  }

  /**
   * Fills a form field and strictly verifies that the element was found, the value matches
   * what was written, and the page remained stable. Halts & marks FAILED if verification fails.
   */
  public async fill(
    sessionId: string,
    selector: string,
    value: string,
    opts?: { labelHint?: string; approvalId?: string },
  ): Promise<ComputerUseActionRecord> {
    const { session, driver } = this.getActiveSessionOrThrow(sessionId);
    const riskLevel = classifyComputerUseRisk({
      actionType: "BROWSER_FILL",
      target: selector,
      labelHint: opts?.labelHint,
    });
    let consumedApprovalId: string | null = null;
    if (riskLevel === "HIGH") {
      if (!opts?.approvalId) {
        return this.requireApprovalBlock({
          sessionId,
          projectId: session.projectId,
          workId: session.workId,
          actionType: "BROWSER_FILL",
          target: selector,
          labelHint: opts?.labelHint,
          riskLevel,
          reason: `High-risk form field '${selector}' requires explicit human approval`,
        });
      }
      consumedApprovalId = this.verifyAndConsumeApproval({
        approvalId: opts.approvalId,
        sessionId,
        actionType: "BROWSER_FILL",
        target: selector,
        labelHint: opts.labelHint,
      });
    }

    const before = await driver.getCurrentState();
    const fillRes = await driver.fill(selector, value);
    const after = await driver.getCurrentState();

    const valueMatches = fillRes.found && fillRes.observedValue === value;
    const stable = before.url === after.url;
    const verification: ActionVerificationResult = {
      passed: fillRes.found && valueMatches && stable,
      checks: [
        {
          name: "element_found",
          passed: fillRes.found,
          detail: fillRes.found ? `Matched ${selector}` : `Selector '${selector}' not found`,
        },
        {
          name: "value_verified",
          passed: valueMatches,
          detail: valueMatches
            ? "Observed DOM value matches expected input"
            : `Mismatch (observed='${redactText(fillRes.observedValue ?? "")}')`,
        },
        {
          name: "page_stability",
          passed: stable,
          detail: stable ? "URL remained stable" : `Unexpected navigation to ${after.url}`,
        },
      ],
      observedUrl: after.url,
      observedTitle: after.title,
    };

    session.stepsExecuted += 1;
    this.options.repository.upsertSession(session);

    return this.recordAction({
      id: crypto.randomUUID(),
      sessionId,
      projectId: session.projectId,
      workId: session.workId,
      actionType: "BROWSER_FILL",
      target: redactText(selector),
      riskLevel,
      approvalId: consumedApprovalId,
      approvalStatus: consumedApprovalId ? "APPROVED" : "AUTO",
      status: verification.passed ? "COMPLETED" : "FAILED",
      verification,
      promptInjection: CLEAN_INJECTION,
      screenshotPath: null,
      result: { selector, verified: verification.passed },
      error: verification.passed ? null : "Post-action verification failed for BROWSER_FILL",
      createdAt: new Date().toISOString(),
    });
  }

  public async click(
    sessionId: string,
    selector: string,
    opts?: { labelHint?: string; approvalId?: string },
  ): Promise<ComputerUseActionRecord> {
    const { session, driver, policy } = this.getActiveSessionOrThrow(sessionId);
    const riskLevel = classifyComputerUseRisk({
      actionType: "BROWSER_CLICK",
      target: selector,
      labelHint: opts?.labelHint,
    });
    let consumedApprovalId: string | null = null;
    if (riskLevel === "HIGH") {
      if (!opts?.approvalId) {
        return this.requireApprovalBlock({
          sessionId,
          projectId: session.projectId,
          workId: session.workId,
          actionType: "BROWSER_CLICK",
          target: selector,
          labelHint: opts?.labelHint,
          riskLevel,
          reason: `High-risk click on '${selector}' (${opts?.labelHint ?? "sensitive action"}) requires explicit human approval`,
        });
      }
      consumedApprovalId = this.verifyAndConsumeApproval({
        approvalId: opts.approvalId,
        sessionId,
        actionType: "BROWSER_CLICK",
        target: selector,
        labelHint: opts.labelHint,
      });
    }

    const clickRes = await driver.click(selector);
    if (clickRes.found && clickRes.urlAfter && clickRes.urlAfter !== "about:blank") {
      const postCheck = evaluateDomainPolicy(clickRes.urlAfter, {
        ...policy,
        allowedDomains: session.allowedDomains,
      });
      if (postCheck.isBlocked || !postCheck.allowed) {
        await driver.navigate("about:blank").catch(() => undefined);
        this.auditComputerUse({
          actor: "computer-use-gateway",
          operation: "computer_use.browser_click",
          input: { sessionId, selector, redirectedTo: redactText(clickRes.urlAfter) },
          policyDecision: "DENIED",
          approvalStatus: "denied",
          status: "DENIED",
          errorSummary: `Click navigated to unauthorized domain: ${postCheck.reason}`,
        });
        return this.recordAction({
          id: crypto.randomUUID(),
          sessionId,
          projectId: session.projectId,
          workId: session.workId,
          actionType: "BROWSER_CLICK",
          target: redactText(selector),
          riskLevel: "HIGH",
          approvalId: consumedApprovalId,
          approvalStatus: "DENIED",
          status: "BLOCKED",
          verification: {
            passed: false,
            checks: [{ name: "post_click_domain_policy", passed: false, detail: postCheck.reason }],
            observedUrl: clickRes.urlAfter,
          },
          promptInjection: CLEAN_INJECTION,
          screenshotPath: null,
          result: { blockedRedirect: clickRes.urlAfter },
          error: `Click navigated to unauthorized domain: ${postCheck.reason}`,
          createdAt: new Date().toISOString(),
        });
      }
      session.currentUrl = clickRes.urlAfter;
    }

    session.stepsExecuted += 1;
    this.options.repository.upsertSession(session);

    const verification: ActionVerificationResult = {
      passed: clickRes.found,
      checks: [
        {
          name: "element_found",
          passed: clickRes.found,
          detail: clickRes.found
            ? `Clicked '${selector}' (${clickRes.label ?? ""})`
            : `Element '${selector}' not found`,
        },
      ],
      observedUrl: clickRes.urlAfter,
    };

    return this.recordAction({
      id: crypto.randomUUID(),
      sessionId,
      projectId: session.projectId,
      workId: session.workId,
      actionType: "BROWSER_CLICK",
      target: redactText(selector),
      riskLevel,
      approvalId: consumedApprovalId,
      approvalStatus: consumedApprovalId ? "APPROVED" : "AUTO",
      status: verification.passed ? "COMPLETED" : "FAILED",
      verification,
      promptInjection: CLEAN_INJECTION,
      screenshotPath: null,
      result: { selector, label: clickRes.label, urlAfter: clickRes.urlAfter },
      error: verification.passed ? null : `Element '${selector}' not found`,
      createdAt: new Date().toISOString(),
    });
  }

  public async captureBrowserScreenshot(
    sessionId: string,
    label = "browser",
  ): Promise<ComputerUseActionRecord> {
    const { session, driver } = this.getActiveSessionOrThrow(sessionId);
    const safeLabel = label.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) || "browser";
    const filePath = path.join(
      this.options.screenshotsDir,
      `${safeLabel}-${Date.now()}-${crypto.randomUUID().slice(0, 6)}.png`,
    );
    const shot = await driver.captureScreenshot(filePath);
    session.stepsExecuted += 1;
    this.options.repository.upsertSession(session);

    return this.recordAction({
      id: crypto.randomUUID(),
      sessionId,
      projectId: session.projectId,
      workId: session.workId,
      actionType: "BROWSER_SCREENSHOT",
      target: session.currentUrl ?? "browser",
      riskLevel: "LOW",
      approvalId: null,
      approvalStatus: "AUTO",
      status: "COMPLETED",
      verification: {
        passed: shot.bytes > 0,
        checks: [
          { name: "screenshot_written", passed: shot.bytes > 0, detail: `${shot.bytes} bytes PNG` },
        ],
        observedUrl: session.currentUrl,
        observedTitle: session.title,
      },
      promptInjection: CLEAN_INJECTION,
      screenshotPath: shot.path,
      result: { path: shot.path, bytes: shot.bytes },
      error: null,
      createdAt: new Date().toISOString(),
    });
  }

  public async inspectDesktopWindows(opts?: {
    projectId?: string | null;
    workId?: string | null;
  }): Promise<{ action: ComputerUseActionRecord; windows: DesktopWindowInfo[] }> {
    const rawWindows = await this.desktopAdapter.inspectVisibleWindows();
    const windows = rawWindows.map((w) => ({
      ...w,
      title: redactText(w.title ?? ""),
    }));
    const action = this.recordAction({
      id: crypto.randomUUID(),
      sessionId: null,
      projectId: opts?.projectId ?? null,
      workId: opts?.workId ?? null,
      actionType: "DESKTOP_INSPECT",
      target: "windows-ui-tree",
      riskLevel: "MODERATE",
      approvalId: null,
      approvalStatus: "AUTO",
      status: "COMPLETED",
      verification: {
        passed: true,
        checks: [
          {
            name: "desktop_windows_enumerated",
            passed: true,
            detail: `${windows.length} window(s)`,
          },
        ],
      },
      promptInjection: CLEAN_INJECTION,
      screenshotPath: null,
      result: { windowsCount: windows.length },
      error: null,
      createdAt: new Date().toISOString(),
    });
    this.auditComputerUse({
      actor: "computer-use-gateway",
      operation: "computer_use.desktop_inspect",
      input: { windowsCount: windows.length },
      policyDecision: "AUTO",
      approvalStatus: "not_required",
      status: "COMPLETED",
    });
    return { action, windows };
  }

  public async captureDesktopScreenshot(opts?: {
    label?: string;
    projectId?: string | null;
    workId?: string | null;
    approvalId?: string;
  }): Promise<ComputerUseActionRecord> {
    let consumedApprovalId: string | null = null;
    if (this.options.actorRegistry) {
      if (!opts?.approvalId) {
        return this.requireApprovalBlock({
          sessionId: null,
          projectId: opts?.projectId ?? null,
          workId: opts?.workId ?? null,
          actionType: "DESKTOP_SCREENSHOT",
          target: "desktop-virtual-screen",
          riskLevel: "HIGH",
          reason:
            "Full desktop screenshot capture may expose sensitive screen contents and requires explicit HUMAN approval",
        });
      }
      consumedApprovalId = this.verifyAndConsumeApproval({
        approvalId: opts.approvalId,
        sessionId: null,
        actionType: "DESKTOP_SCREENSHOT",
        target: "desktop-virtual-screen",
      });
    }

    const safeLabel =
      (opts?.label ?? "desktop").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) || "desktop";
    const filePath = path.join(
      this.options.screenshotsDir,
      `${safeLabel}-${Date.now()}-${crypto.randomUUID().slice(0, 6)}.png`,
    );
    const shot = await this.desktopAdapter.captureScreenshot(filePath);
    this.auditComputerUse({
      actor: "computer-use-gateway",
      operation: "computer_use.desktop_screenshot",
      input: { path: shot.path, bytes: shot.bytes, approvalId: consumedApprovalId },
      policyDecision: consumedApprovalId ? "HUMAN_APPROVAL" : "AUTO",
      approvalStatus: consumedApprovalId ? "approved" : "not_required",
      status: "COMPLETED",
    });
    return this.recordAction({
      id: crypto.randomUUID(),
      sessionId: null,
      projectId: opts?.projectId ?? null,
      workId: opts?.workId ?? null,
      actionType: "DESKTOP_SCREENSHOT",
      target: "desktop-virtual-screen",
      riskLevel: "HIGH",
      approvalId: consumedApprovalId,
      approvalStatus: consumedApprovalId ? "APPROVED" : "AUTO",
      status: "COMPLETED",
      verification: {
        passed: shot.bytes > 0,
        checks: [
          {
            name: "desktop_screenshot_written",
            passed: shot.bytes > 0,
            detail: `${shot.bytes} bytes PNG`,
          },
        ],
      },
      promptInjection: CLEAN_INJECTION,
      screenshotPath: shot.path,
      result: { path: shot.path, bytes: shot.bytes },
      error: null,
      createdAt: new Date().toISOString(),
    });
  }
}
