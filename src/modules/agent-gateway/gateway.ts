import crypto from "node:crypto";
import { AgentProviderError, PolicyDeniedError } from "../../kernel/errors.js";
import { normalizeProviderError } from "./providers/error-normalizer.js";
import type {
  IAgentProvider,
  ProviderStreamCallback,
  ProviderTurnRequest,
  ProviderTurnResponse,
} from "./types.js";

export interface AgentGatewayOptions {
  defaultProvider: IAgentProvider;
  requestTimeoutMs: number;
  maxRetries: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  retryOnTimeout?: boolean;
  /** Server-side policy check determining whether cloud/paid providers may be invoked. Defaults to fail-closed (false). */
  isPaidAllowed?: () => boolean;
  /** Optional observer called when a provider returns a rate-limit or failure signal. */
  onProviderOutcome?: (outcome: {
    providerId: string;
    model: string;
    ok: boolean;
    latencyMs: number;
    retryAfterMs?: number;
    errorCode?: string;
  }) => void;
}

function isRetryableError(error: unknown): boolean {
  if (error instanceof AgentProviderError) {
    return error.details?.retryable === true;
  }
  return false;
}

function extractRetryAfterMs(error: unknown): number | undefined {
  if (error instanceof AgentProviderError && typeof error.details?.retryAfterMs === "number") {
    return error.details.retryAfterMs;
  }
  return undefined;
}

async function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new AgentProviderError("Agent interaction aborted during retry backoff", {
      details: { normalizedCode: "CANCELLED", retryable: false },
    });
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        new AgentProviderError("Agent interaction aborted during retry backoff", {
          details: { normalizedCode: "CANCELLED", retryable: false },
        }),
      );
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class AgentGateway {
  private readonly providers = new Map<string, IAgentProvider>();
  private readonly activeRequests = new Map<string, AbortController>();
  private defaultProviderId: string;
  private readonly requestTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly retryOnTimeout: boolean;
  private paidAllowedCheck: () => boolean;
  private onProviderOutcome?: AgentGatewayOptions["onProviderOutcome"];

  constructor(options: AgentGatewayOptions) {
    this.defaultProviderId = options.defaultProvider.id;
    this.requestTimeoutMs = options.requestTimeoutMs;
    this.maxRetries = options.maxRetries;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 300;
    this.retryMaxDelayMs = options.retryMaxDelayMs ?? 15_000;
    this.retryOnTimeout = options.retryOnTimeout ?? false;
    this.paidAllowedCheck = options.isPaidAllowed ?? (() => false);
    this.onProviderOutcome = options.onProviderOutcome;
    this.providers.set(options.defaultProvider.id, options.defaultProvider);
  }

  public registerProvider(provider: IAgentProvider): void {
    this.providers.set(provider.id, provider);
  }

  public unregisterProvider(providerId: string): boolean {
    const removed = this.providers.delete(providerId);
    if (removed && this.defaultProviderId === providerId) {
      const nextLocal = [...this.providers.values()].find(
        (p) => p.metadata.locality === "local" && p.metadata.costClass === "free",
      );
      const fallback = nextLocal ?? [...this.providers.values()][0];
      if (fallback) {
        this.defaultProviderId = fallback.id;
      }
    }
    return removed;
  }

  public getDefaultProviderId(): string {
    return this.defaultProviderId;
  }

  public setDefaultProvider(providerId: string): void {
    if (!this.providers.has(providerId)) {
      throw new AgentProviderError(
        `Cannot set default provider '${providerId}': provider is not registered`,
        { details: { providerId, retryable: false } },
      );
    }
    this.defaultProviderId = providerId;
  }

  public setPaidAllowedCheck(check: () => boolean): void {
    this.paidAllowedCheck = check;
  }

  public setOutcomeObserver(observer: AgentGatewayOptions["onProviderOutcome"]): void {
    this.onProviderOutcome = observer;
  }

  public isPaidAllowed(): boolean {
    return this.paidAllowedCheck();
  }

  public getProvider(providerId?: string): IAgentProvider {
    const targetId = providerId ?? this.defaultProviderId;
    const provider = this.providers.get(targetId);
    if (!provider) {
      throw new AgentProviderError(`Agent provider '${targetId}' is not registered`, {
        details: { providerId: targetId, retryable: false },
      });
    }
    return provider;
  }

  public hasProvider(providerId: string): boolean {
    return this.providers.has(providerId);
  }

  public listProviders(): IAgentProvider[] {
    return [...this.providers.values()];
  }

  public getProviderMetadata(providerId?: string) {
    return this.getProvider(providerId).metadata;
  }

  public listActiveRequestIds(): string[] {
    return [...this.activeRequests.keys()];
  }

  public cancelRequest(requestId: string): boolean {
    const controller = this.activeRequests.get(requestId);
    if (!controller) return false;
    controller.abort();
    this.activeRequests.delete(requestId);
    return true;
  }

  public cancelAllRequests(): number {
    let count = 0;
    for (const [id, controller] of [...this.activeRequests.entries()]) {
      controller.abort();
      this.activeRequests.delete(id);
      count += 1;
    }
    return count;
  }

  private assertProviderPolicy(provider: IAgentProvider): void {
    const isPaidOrCloud =
      provider.metadata.locality === "cloud" || provider.metadata.costClass !== "free";
    if (isPaidOrCloud && !this.paidAllowedCheck()) {
      throw new PolicyDeniedError(
        `Paid/cloud provider '${provider.id}' is blocked because allowPaidProviders is false. Configure a local provider or explicitly opt in to paid providers.`,
        {
          details: {
            providerId: provider.id,
            locality: provider.metadata.locality,
            costClass: provider.metadata.costClass,
            allowPaidProviders: false,
          },
        },
      );
    }
  }

  private computeRetryDelayMs(attempt: number, retryAfterMs?: number): number {
    if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
      return Math.min(this.retryMaxDelayMs, retryAfterMs);
    }
    const base = Math.min(this.retryMaxDelayMs, this.retryBaseDelayMs * 2 ** (attempt - 1));
    // Deterministic bounded jitter (+/- 15%) to avoid thundering herds while remaining testable
    const jitter = Math.round(base * 0.15 * ((attempt % 3) - 1));
    return Math.max(0, base + jitter);
  }

  public async generateInteraction(
    request: ProviderTurnRequest,
    providerId?: string,
    opts?: { requestId?: string; timeoutMs?: number },
  ): Promise<ProviderTurnResponse> {
    return this.executeWithResilience(request, providerId, undefined, opts);
  }

  public async streamInteraction(
    request: ProviderTurnRequest,
    onChunk: ProviderStreamCallback,
    providerId?: string,
    opts?: { requestId?: string; timeoutMs?: number },
  ): Promise<ProviderTurnResponse> {
    return this.executeWithResilience(request, providerId, onChunk, opts);
  }

  private async executeWithResilience(
    request: ProviderTurnRequest,
    providerId: string | undefined,
    onChunk: ProviderStreamCallback | undefined,
    opts?: { requestId?: string; timeoutMs?: number },
  ): Promise<ProviderTurnResponse> {
    const provider = this.getProvider(providerId);
    this.assertProviderPolicy(provider);

    const requestId = opts?.requestId ?? crypto.randomUUID();
    const timeoutMs = opts?.timeoutMs ?? this.requestTimeoutMs;
    const outerController = new AbortController();
    this.activeRequests.set(requestId, outerController);

    const onCallerAbort = () => outerController.abort();
    if (request.signal) {
      if (request.signal.aborted) {
        outerController.abort();
      } else {
        request.signal.addEventListener("abort", onCallerAbort, { once: true });
      }
    }

    let attempt = 0;

    try {
      while (true) {
        if (outerController.signal.aborted) {
          throw new AgentProviderError("Agent interaction cancelled by abort signal", {
            details: { provider: provider.id, normalizedCode: "CANCELLED", retryable: false },
          });
        }

        const attemptStart = Date.now();
        const timeoutController = new AbortController();
        let timedOut = false;
        let emittedChunk = false;
        const timer = setTimeout(() => {
          timedOut = true;
          timeoutController.abort();
        }, timeoutMs);

        const onOuterAbort = () => timeoutController.abort();
        outerController.signal.addEventListener("abort", onOuterAbort, { once: true });

        const trackedChunkCallback: ProviderStreamCallback | undefined = onChunk
          ? (chunk) => {
              if (chunk.type === "delta" || chunk.type === "tool_call") {
                emittedChunk = true;
              }
              onChunk(chunk);
            }
          : undefined;

        try {
          const turnReq: ProviderTurnRequest = {
            ...request,
            signal: timeoutController.signal,
          };
          const response =
            trackedChunkCallback && typeof provider.streamInteraction === "function"
              ? await provider.streamInteraction(turnReq, trackedChunkCallback)
              : await (async () => {
                  const res = await provider.generateInteraction(turnReq);
                  if (trackedChunkCallback) {
                    if (res.outputText.length > 0) {
                      trackedChunkCallback({ type: "delta", textDelta: res.outputText });
                    }
                    for (const tc of res.toolCalls) {
                      trackedChunkCallback({
                        type: "tool_call",
                        toolCall: {
                          id: tc.callId,
                          name: tc.apiFunctionName,
                          arguments: tc.rawArguments,
                        },
                      });
                    }
                    trackedChunkCallback({ type: "usage", usage: { ...res.usage } });
                    trackedChunkCallback({
                      type: "done",
                      finishReason: res.toolCalls.length > 0 ? "tool_calls" : "stop",
                    });
                  }
                  return res;
                })();

          this.onProviderOutcome?.({
            providerId: provider.id,
            model: request.model,
            ok: true,
            latencyMs: Date.now() - attemptStart,
          });
          return response;
        } catch (error) {
          const cancelledByCaller = outerController.signal.aborted;
          const wrappedError = cancelledByCaller
            ? new AgentProviderError("Agent interaction cancelled by abort signal", {
                details: {
                  provider: provider.id,
                  model: request.model,
                  normalizedCode: "CANCELLED",
                  cancelled: true,
                  retryable: false,
                },
                cause: error,
              })
            : timedOut
              ? new AgentProviderError(`Agent interaction exceeded timeout of ${timeoutMs}ms`, {
                  details: {
                    provider: provider.id,
                    model: request.model,
                    normalizedCode: "TIMEOUT",
                    timedOut: true,
                    retryable: this.retryOnTimeout,
                  },
                  cause: error,
                })
              : error;

          const norm = normalizeProviderError(wrappedError, provider.id, request.model);
          const retryAfterMs = extractRetryAfterMs(wrappedError) ?? norm.retryAfterMs;

          const canRetry =
            attempt < this.maxRetries &&
            !cancelledByCaller &&
            !emittedChunk &&
            (isRetryableError(wrappedError) || norm.retryable) &&
            !(timedOut && !this.retryOnTimeout);

          if (canRetry) {
            attempt += 1;
            const delayMs = this.computeRetryDelayMs(attempt, retryAfterMs);
            await sleepWithSignal(delayMs, outerController.signal);
            continue;
          }

          // Emit provider health outcome once per logical request, skipping non-health errors
          if (
            norm.code !== "CANCELLED" &&
            norm.code !== "POLICY_DENIED" &&
            norm.code !== "INVALID_REQUEST" &&
            norm.code !== "CONTEXT_LENGTH"
          ) {
            this.onProviderOutcome?.({
              providerId: provider.id,
              model: request.model,
              ok: false,
              latencyMs: Date.now() - attemptStart,
              retryAfterMs,
              errorCode: norm.code,
            });
          }

          if (wrappedError instanceof AgentProviderError) {
            throw wrappedError;
          }
          throw new AgentProviderError(norm.message, {
            details: {
              provider: provider.id,
              model: request.model,
              normalizedCode: norm.code,
              retryable: false,
            },
            cause: wrappedError,
          });
        } finally {
          clearTimeout(timer);
          outerController.signal.removeEventListener("abort", onOuterAbort);
        }
      }
    } finally {
      this.activeRequests.delete(requestId);
      request.signal?.removeEventListener("abort", onCallerAbort);
    }
  }
}
