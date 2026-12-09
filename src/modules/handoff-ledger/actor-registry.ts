import { IdentityError, PolicyDeniedError, ValidationError } from "../../kernel/errors.js";
import type {
  ActorCapability,
  ActorKind,
  ActorPrincipal,
  ActorScope,
} from "../../kernel/stage6-types.js";
import type { IHandoffRepository } from "../../storage/index.js";
import { redactText } from "../security/index.js";

export interface RegisterActorInput {
  actorId: string;
  actorKind: ActorKind;
  displayName: string;
  scopes: ActorScope[];
  capabilities: ActorCapability[];
  sessionId?: string | null;
  expiresAt?: string | null;
  metadata?: Record<string, unknown>;
}

export const DEFAULT_HUMAN_SCOPES: ActorScope[] = [
  "read:status",
  "read:projects",
  "read:files",
  "read:git",
  "read:work",
  "read:audit",
  "read:diagnostics",
  "propose:workorder",
  "review:workorder",
  "run:verify",
  "handoff:export",
  "handoff:import",
  "obsidian:export",
  "obsidian:import",
  "approve:high_risk",
  "admin:actors",
];

export const DEFAULT_HUMAN_CAPABILITIES: ActorCapability[] = [
  "synapse.status",
  "synapse.project.list",
  "synapse.project.inspect",
  "synapse.file.list",
  "synapse.file.read",
  "synapse.file.search",
  "synapse.git.status",
  "synapse.git.diff",
  "synapse.git.log",
  "synapse.work.list",
  "synapse.work.inspect",
  "synapse.audit.query",
  "synapse.diagnostics.run",
  "synapse.workorder.create",
  "synapse.workorder.update",
  "synapse.workorder.review",
  "synapse.verify.run",
  "approval.decide.high_risk",
  "handoff.package.export",
  "handoff.package.import",
  "obsidian.bridge.export",
  "obsidian.bridge.import",
];

export const DEFAULT_IMPLEMENTER_SCOPES: ActorScope[] = [
  "read:status",
  "read:projects",
  "read:files",
  "read:git",
  "read:work",
  "read:audit",
  "read:diagnostics",
  "propose:workorder",
  "run:verify",
  "handoff:export",
  "handoff:import",
  "obsidian:export",
];

export const DEFAULT_IMPLEMENTER_CAPABILITIES: ActorCapability[] = [
  "synapse.status",
  "synapse.project.list",
  "synapse.project.inspect",
  "synapse.file.list",
  "synapse.file.read",
  "synapse.file.search",
  "synapse.git.status",
  "synapse.git.diff",
  "synapse.git.log",
  "synapse.work.list",
  "synapse.work.inspect",
  "synapse.audit.query",
  "synapse.diagnostics.run",
  "synapse.workorder.create",
  "synapse.workorder.update",
  "synapse.verify.run",
  "handoff.package.export",
  "handoff.package.import",
  "obsidian.bridge.export",
];

export const DEFAULT_REVIEWER_SCOPES: ActorScope[] = [
  "read:status",
  "read:projects",
  "read:files",
  "read:git",
  "read:work",
  "read:audit",
  "read:diagnostics",
  "propose:workorder",
  "review:workorder",
  "handoff:export",
  "handoff:import",
];

export const DEFAULT_REVIEWER_CAPABILITIES: ActorCapability[] = [
  "synapse.status",
  "synapse.project.list",
  "synapse.project.inspect",
  "synapse.file.list",
  "synapse.file.read",
  "synapse.file.search",
  "synapse.git.status",
  "synapse.git.diff",
  "synapse.git.log",
  "synapse.work.list",
  "synapse.work.inspect",
  "synapse.audit.query",
  "synapse.diagnostics.run",
  "synapse.workorder.create",
  "synapse.workorder.review",
  "handoff.package.export",
  "handoff.package.import",
];

export const DEFAULT_DAEMON_SCOPES: ActorScope[] = [
  "read:status",
  "read:projects",
  "read:work",
  "read:audit",
  "read:diagnostics",
  "obsidian:export",
];

export const DEFAULT_DAEMON_CAPABILITIES: ActorCapability[] = [
  "synapse.status",
  "synapse.project.list",
  "synapse.project.inspect",
  "synapse.work.list",
  "synapse.work.inspect",
  "synapse.audit.query",
  "synapse.diagnostics.run",
  "obsidian.bridge.export",
];

/**
 * Server-side registry of ActorPrincipals.
 * Security invariant: actorKind, scopes, and capabilities are ALWAYS resolved server-side,
 * never trusted from untrusted client payloads.
 */
export class ActorRegistry {
  private readonly repository: IHandoffRepository;

  constructor(repository: IHandoffRepository) {
    this.repository = repository;
  }

  public ensureDefaultPrincipals(): void {
    const now = new Date().toISOString();
    const defaults: ActorPrincipal[] = [
      {
        actorId: "human-owner",
        actorKind: "HUMAN",
        displayName: "Human Workspace Owner",
        scopes: [...DEFAULT_HUMAN_SCOPES],
        capabilities: [...DEFAULT_HUMAN_CAPABILITIES],
        sessionId: null,
        issuedAt: now,
        expiresAt: null,
        revokedAt: null,
        metadata: { builtin: true },
      },
      {
        actorId: "antigravity-implementer",
        actorKind: "IMPLEMENTER_AGENT",
        displayName: "Antigravity Implementation Agent",
        scopes: [...DEFAULT_IMPLEMENTER_SCOPES],
        capabilities: [...DEFAULT_IMPLEMENTER_CAPABILITIES],
        sessionId: null,
        issuedAt: now,
        expiresAt: null,
        revokedAt: null,
        metadata: { builtin: true },
      },
      {
        actorId: "chatgpt-reviewer",
        actorKind: "REVIEWER_AGENT",
        displayName: "ChatGPT Planning & Review Agent",
        scopes: [...DEFAULT_REVIEWER_SCOPES],
        capabilities: [...DEFAULT_REVIEWER_CAPABILITIES],
        sessionId: null,
        issuedAt: now,
        expiresAt: null,
        revokedAt: null,
        metadata: { builtin: true },
      },
      {
        actorId: "synapse-daemon",
        actorKind: "SYSTEM_DAEMON",
        displayName: "SYNAPSE Core Daemon",
        scopes: [...DEFAULT_DAEMON_SCOPES],
        capabilities: [...DEFAULT_DAEMON_CAPABILITIES],
        sessionId: null,
        issuedAt: now,
        expiresAt: null,
        revokedAt: null,
        metadata: { builtin: true },
      },
    ];

    for (const principal of defaults) {
      if (!this.repository.findPrincipal(principal.actorId)) {
        this.repository.upsertPrincipal(principal);
      }
    }
  }

  public registerPrincipal(
    input: RegisterActorInput,
    registeredByActorId?: string,
  ): ActorPrincipal {
    const actorId = input.actorId.trim();
    if (!actorId) {
      throw new ValidationError("actorId is required");
    }

    // Security invariant: non-HUMAN actors can NEVER hold approve:high_risk, approval.decide.high_risk, or admin:actors
    if (
      input.actorKind !== "HUMAN" &&
      (input.scopes.includes("approve:high_risk") ||
        input.scopes.includes("admin:actors") ||
        input.capabilities.includes("approval.decide.high_risk"))
    ) {
      throw new PolicyDeniedError(
        `Privilege escalation denied: non-HUMAN actor '${actorId}' (${input.actorKind}) cannot be granted high-risk approval or actor-admin authority`,
        { details: { actorId, actorKind: input.actorKind } },
      );
    }

    // Fail-closed bootstrap protection: once any HUMAN principal exists, registering a new HUMAN
    // principal REQUIRES an explicit, server-verified HUMAN registrar (blocks unauthenticated bootstrap abuse).
    if (input.actorKind === "HUMAN" && !registeredByActorId) {
      const existingHumans = this.repository.listPrincipals("HUMAN");
      if (existingHumans.length > 0) {
        throw new PolicyDeniedError(
          `Privilege escalation denied: registering HUMAN principal '${actorId}' requires explicit authorization from an existing verified HUMAN principal`,
          { details: { actorId } },
        );
      }
    }

    // If a non-bootstrap actor is registering another principal, enforce strict scope/privilege bounds
    if (registeredByActorId) {
      const registrar = this.resolveVerifiedPrincipal(registeredByActorId);
      if (registrar.actorKind !== "HUMAN") {
        if (input.actorKind === "HUMAN") {
          throw new PolicyDeniedError(
            `Privilege escalation denied: non-HUMAN actor '${registrar.actorId}' cannot register a HUMAN principal`,
          );
        }
        if (!registrar.scopes.includes("admin:actors")) {
          throw new PolicyDeniedError(
            `Actor '${registrar.actorId}' lacks 'admin:actors' scope to register principals`,
          );
        }
        const unauthorizedScope = input.scopes.find((s) => !registrar.scopes.includes(s));
        if (unauthorizedScope) {
          throw new PolicyDeniedError(
            `Scope elevation denied: '${registrar.actorId}' cannot grant scope '${unauthorizedScope}'`,
          );
        }
        const unauthorizedCap = input.capabilities.find((c) => !registrar.capabilities.includes(c));
        if (unauthorizedCap) {
          throw new PolicyDeniedError(
            `Capability elevation denied: '${registrar.actorId}' cannot grant capability '${unauthorizedCap}'`,
          );
        }
      }
    }

    const principal: ActorPrincipal = {
      actorId,
      actorKind: input.actorKind,
      displayName: redactText(input.displayName.trim() || actorId),
      scopes: [...new Set(input.scopes)],
      capabilities: [...new Set(input.capabilities)],
      sessionId: input.sessionId ?? null,
      issuedAt: new Date().toISOString(),
      expiresAt: input.expiresAt ?? null,
      revokedAt: null,
      metadata: input.metadata ?? {},
    };

    return this.repository.upsertPrincipal(principal);
  }

  public getPrincipal(actorId: string): ActorPrincipal | null {
    return this.repository.findPrincipal(actorId.trim());
  }

  public listPrincipals(kind?: ActorKind): ActorPrincipal[] {
    return this.repository.listPrincipals(kind);
  }

  public revokePrincipal(actorId: string, revokedByActorId?: string): ActorPrincipal | null {
    const cleanTarget = actorId.trim();
    const target = this.repository.findPrincipal(cleanTarget);
    if (!target) {
      return null;
    }
    if (revokedByActorId !== undefined || target.actorKind === "HUMAN") {
      if (!revokedByActorId) {
        throw new PolicyDeniedError(
          `Revoking HUMAN principal '${cleanTarget}' requires an explicit verified HUMAN operator`,
        );
      }
      const operator = this.resolveVerifiedPrincipal(revokedByActorId);
      if (operator.actorKind !== "HUMAN" || !operator.scopes.includes("admin:actors")) {
        throw new PolicyDeniedError(
          `Actor '${operator.actorId}' (${operator.actorKind}) lacks HUMAN admin:actors authority to revoke '${cleanTarget}'`,
        );
      }
    }
    return this.repository.revokePrincipal(cleanTarget);
  }

  public resolveVerifiedPrincipal(
    actorId: string,
    nowMs = Date.now(),
    claimedKind?: ActorKind,
  ): ActorPrincipal {
    const cleanId = actorId.trim();
    if (!cleanId) {
      throw new IdentityError("Actor identifier is empty");
    }
    const principal = this.repository.findPrincipal(cleanId);
    if (!principal) {
      throw new IdentityError(`Unknown or unregistered actor principal '${cleanId}'`, {
        details: { actorId: cleanId },
      });
    }
    if (principal.revokedAt) {
      throw new IdentityError(`Actor principal '${cleanId}' has been revoked`, {
        details: { actorId: cleanId, revokedAt: principal.revokedAt },
      });
    }
    if (principal.expiresAt && Date.parse(principal.expiresAt) <= nowMs) {
      throw new IdentityError(`Actor principal '${cleanId}' token/session has expired`, {
        details: { actorId: cleanId, expiresAt: principal.expiresAt },
      });
    }
    if (claimedKind && claimedKind !== principal.actorKind) {
      throw new IdentityError(
        `Identity spoofing detected: actor '${cleanId}' claimed kind '${claimedKind}' but server registry records '${principal.actorKind}'`,
        {
          details: {
            actorId: cleanId,
            claimedKind,
            verifiedKind: principal.actorKind,
          },
        },
      );
    }
    return principal;
  }

  public assertHumanPrincipal(actorId: string, claimedKind?: ActorKind): ActorPrincipal {
    const principal = this.resolveVerifiedPrincipal(actorId, Date.now(), claimedKind);
    if (principal.actorKind !== "HUMAN") {
      throw new PolicyDeniedError(
        `Human-only authorization required: actor '${principal.actorId}' is '${principal.actorKind}', not 'HUMAN'`,
        { details: { actorId: principal.actorId, actorKind: principal.actorKind } },
      );
    }
    return principal;
  }

  public assertAuthorized(params: {
    actorId: string;
    requiredScope: ActorScope;
    requiredCapability: ActorCapability;
    claimedKind?: ActorKind;
  }): ActorPrincipal {
    const principal = this.resolveVerifiedPrincipal(params.actorId, Date.now(), params.claimedKind);
    if (!principal.scopes.includes(params.requiredScope)) {
      throw new PolicyDeniedError(
        `Actor '${principal.actorId}' (${principal.actorKind}) lacks required scope '${params.requiredScope}'`,
        {
          details: {
            actorId: principal.actorId,
            requiredScope: params.requiredScope,
          },
        },
      );
    }
    if (!principal.capabilities.includes(params.requiredCapability)) {
      throw new PolicyDeniedError(
        `Actor '${principal.actorId}' (${principal.actorKind}) lacks required capability '${params.requiredCapability}'`,
        {
          details: {
            actorId: principal.actorId,
            requiredCapability: params.requiredCapability,
          },
        },
      );
    }
    return principal;
  }
}
