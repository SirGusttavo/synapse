import crypto from "node:crypto";
import path from "node:path";
import { ComputerUseError } from "../../kernel/errors.js";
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
import type { ResourceManager } from "../autonomy/index.js";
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
import { classifyComputerUseRisk, evaluateDomainPolicy, scanForPromptInjection } from "./guards.js";

export interface ComputerUseGatewayOptions {
  repository: SqliteComputerUseRepository;
  screenshotsDir: string;
  approvalCenter?: ApprovalCenter;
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
      allowedDomains: input?.allowedDomains?.length ? input.allowedDomains : policy.allowedDomains,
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

  public async stopSession(sessionId: string, reason?: string): Promise<BrowserSessionRecord> {
    const session = this.options.repository.findSession(sessionId);
    if (!session) {
      throw new ComputerUseError(`Browser session '${sessionId}' not found`);
    }
    const driver = this.liveDrivers.get(sessionId);
    if (driver) {
      await driver.close();
      this.liveDrivers.delete(sessionId);
    }
    const updated: BrowserSessionRecord = {
      ...session,
      status: "STOPPED",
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
      void this.stopSession(sessionId, "Session expired");
      session.status = "EXPIRED";
      this.options.repository.upsertSession(session);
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

  private requireApprovalBlock(params: {
    sessionId: string | null;
    projectId: string | null;
    workId: string | null;
    actionType: ComputerUseActionType;
    target: string;
    riskLevel: "LOW" | "MODERATE" | "HIGH";
    reason: string;
  }): ComputerUseActionRecord {
    let approvalId: string | null = null;
    if (this.options.approvalCenter && params.workId) {
      const req = this.options.approvalCenter.requestApproval({
        workId: params.workId,
        projectId: params.projectId ?? "computer-use",
        operation: params.actionType,
        affectedResources: [params.target],
        expectedImpact: `${params.riskLevel}-risk Computer Use operation on ${params.target}`,
        requestedBy: "computer-use-gateway",
        reason: params.reason,
      });
      approvalId = req.id;
    }

    return this.recordAction({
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
      result: { reason: params.reason },
      error: params.reason,
      createdAt: new Date().toISOString(),
    });
  }

  /**
   * Navigates an active browser session to a URL after DomainPolicyGuard checks,
   * verifies redirect destinations against policy, scans extracted content for prompt injection,
   * and verifies page load state.
   */
  public async navigate(
    sessionId: string,
    url: string,
    opts?: { approvedByHuman?: boolean; timeoutMs?: number },
  ): Promise<{ action: ComputerUseActionRecord; page: BrowserPageSnapshot | null }> {
    const { session, driver, policy } = this.getActiveSessionOrThrow(sessionId);
    const effectivePolicy: DomainPolicyConfig = {
      ...policy,
      allowedDomains: session.allowedDomains,
    };

    const check = evaluateDomainPolicy(url, effectivePolicy);
    if (!check.allowed) {
      if (check.requiresApproval && !opts?.approvedByHuman) {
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
      if (!check.requiresApproval) {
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
        throw new ComputerUseError(check.reason, { details: { actionId: blocked.id } });
      }
    }

    const page = await driver.navigate(url, opts?.timeoutMs);

    // Post-navigation redirect verification against DomainPolicyGuard!
    const finalCheck = evaluateDomainPolicy(page.url, effectivePolicy);
    if (!finalCheck.allowed && !opts?.approvedByHuman) {
      await driver.navigate("about:blank").catch(() => undefined);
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
      approvalId: null,
      approvalStatus: opts?.approvedByHuman ? "APPROVED" : "AUTO",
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
    const elements = await driver.inspectElements(selector);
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
      promptInjection: CLEAN_INJECTION,
      screenshotPath: null,
      result: { elementsCount: elements.length },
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
    opts?: { labelHint?: string; approvedByHuman?: boolean },
  ): Promise<ComputerUseActionRecord> {
    const { session, driver } = this.getActiveSessionOrThrow(sessionId);
    const riskLevel = classifyComputerUseRisk({
      actionType: "BROWSER_FILL",
      target: selector,
      labelHint: opts?.labelHint,
    });
    if (riskLevel === "HIGH" && !opts?.approvedByHuman) {
      return this.requireApprovalBlock({
        sessionId,
        projectId: session.projectId,
        workId: session.workId,
        actionType: "BROWSER_FILL",
        target: selector,
        riskLevel,
        reason: `High-risk form field '${selector}' requires explicit human approval`,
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
      approvalId: null,
      approvalStatus: opts?.approvedByHuman ? "APPROVED" : "AUTO",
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
    opts?: { labelHint?: string; approvedByHuman?: boolean },
  ): Promise<ComputerUseActionRecord> {
    const { session, driver, policy } = this.getActiveSessionOrThrow(sessionId);
    const riskLevel = classifyComputerUseRisk({
      actionType: "BROWSER_CLICK",
      target: selector,
      labelHint: opts?.labelHint,
    });
    if (riskLevel === "HIGH" && !opts?.approvedByHuman) {
      return this.requireApprovalBlock({
        sessionId,
        projectId: session.projectId,
        workId: session.workId,
        actionType: "BROWSER_CLICK",
        target: selector,
        riskLevel,
        reason: `High-risk click on '${selector}' (${opts?.labelHint ?? "sensitive action"}) requires explicit human approval`,
      });
    }

    const clickRes = await driver.click(selector);
    if (clickRes.found && clickRes.urlAfter.startsWith("http")) {
      const postCheck = evaluateDomainPolicy(clickRes.urlAfter, {
        ...policy,
        allowedDomains: session.allowedDomains,
      });
      if (!postCheck.allowed && !opts?.approvedByHuman) {
        await driver.navigate("about:blank").catch(() => undefined);
        return this.recordAction({
          id: crypto.randomUUID(),
          sessionId,
          projectId: session.projectId,
          workId: session.workId,
          actionType: "BROWSER_CLICK",
          target: redactText(selector),
          riskLevel: "HIGH",
          approvalId: null,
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
      approvalId: null,
      approvalStatus: opts?.approvedByHuman ? "APPROVED" : "AUTO",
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
    const windows = await this.desktopAdapter.inspectVisibleWindows();
    const action = this.recordAction({
      id: crypto.randomUUID(),
      sessionId: null,
      projectId: opts?.projectId ?? null,
      workId: opts?.workId ?? null,
      actionType: "DESKTOP_INSPECT",
      target: "windows-ui-tree",
      riskLevel: "LOW",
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
    return { action, windows };
  }

  public async captureDesktopScreenshot(opts?: {
    label?: string;
    projectId?: string | null;
    workId?: string | null;
  }): Promise<ComputerUseActionRecord> {
    const safeLabel =
      (opts?.label ?? "desktop").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) || "desktop";
    const filePath = path.join(
      this.options.screenshotsDir,
      `${safeLabel}-${Date.now()}-${crypto.randomUUID().slice(0, 6)}.png`,
    );
    const shot = await this.desktopAdapter.captureScreenshot(filePath);
    return this.recordAction({
      id: crypto.randomUUID(),
      sessionId: null,
      projectId: opts?.projectId ?? null,
      workId: opts?.workId ?? null,
      actionType: "DESKTOP_SCREENSHOT",
      target: "desktop-virtual-screen",
      riskLevel: "LOW",
      approvalId: null,
      approvalStatus: "AUTO",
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
