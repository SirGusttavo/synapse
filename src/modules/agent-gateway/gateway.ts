import { AgentProviderError, PolicyDeniedError } from "../../kernel/errors.js";
import type { IAgentProvider, ProviderTurnRequest, ProviderTurnResponse } from "./types.js";

export interface AgentGatewayOptions {
  defaultProvider: IAgentProvider;
  requestTimeoutMs: number;
  maxRetries: number;
  retryBaseDelayMs?: number;
  retryOnTimeout?: boolean;
  /** Server-side policy check determining whether cloud/paid providers may be invoked. Defaults to fail-closed (false). */
  isPaidAllowed?: () => boolean;
}

function isRetryableError(error: unknown): boolean {
  if (error instanceof AgentProviderError) {
    return error.details?.retryable === true;
  }
  return false;
}

async function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new AgentProviderError("Agent interaction aborted during retry backoff", {
      details: { retryable: false },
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
          details: { retryable: false },
        }),
      );
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class AgentGateway {
  private readonly providers = new Map<string, IAgentProvider>();
  private defaultProviderId: string;
  private readonly requestTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryOnTimeout: boolean;
  private paidAllowedCheck: () => boolean;

  constructor(options: AgentGatewayOptions) {
    this.defaultProviderId = options.defaultProvider.id;
    this.requestTimeoutMs = options.requestTimeoutMs;
    this.maxRetries = options.maxRetries;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 300;
    this.retryOnTimeout = options.retryOnTimeout ?? false;
    this.paidAllowedCheck = options.isPaidAllowed ?? (() => false);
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

  public listProviders(): IAgentProvider[] {
    return [...this.providers.values()];
  }

  public getProviderMetadata(providerId?: string) {
    return this.getProvider(providerId).metadata;
  }

  public async generateInteraction(
    request: ProviderTurnRequest,
    providerId?: string,
  ): Promise<ProviderTurnResponse> {
    const provider = this.getProvider(providerId);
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
    let attempt = 0;

    while (true) {
      if (request.signal?.aborted) {
        throw new AgentProviderError("Agent interaction cancelled by abort signal", {
          details: { provider: provider.id, retryable: false },
        });
      }

      const timeoutController = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        timeoutController.abort();
      }, this.requestTimeoutMs);

      const onExternalAbort = () => timeoutController.abort();
      request.signal?.addEventListener("abort", onExternalAbort, { once: true });

      try {
        const response = await provider.generateInteraction({
          ...request,
          signal: timeoutController.signal,
        });
        return response;
      } catch (error) {
        const wrappedError = timedOut
          ? new AgentProviderError(
              `Agent interaction exceeded timeout of ${this.requestTimeoutMs}ms`,
              {
                details: {
                  provider: provider.id,
                  timedOut: true,
                  retryable: this.retryOnTimeout,
                },
                cause: error,
              },
            )
          : error;

        if (
          attempt < this.maxRetries &&
          !request.signal?.aborted &&
          isRetryableError(wrappedError)
        ) {
          attempt += 1;
          const delayMs = this.retryBaseDelayMs * 2 ** (attempt - 1);
          await sleepWithSignal(delayMs, request.signal);
          continue;
        }

        if (wrappedError instanceof AgentProviderError) {
          throw wrappedError;
        }
        const msg = wrappedError instanceof Error ? wrappedError.message : String(wrappedError);
        throw new AgentProviderError(msg, {
          details: { provider: provider.id, retryable: false },
          cause: wrappedError,
        });
      } finally {
        clearTimeout(timer);
        request.signal?.removeEventListener("abort", onExternalAbort);
      }
    }
  }
}
