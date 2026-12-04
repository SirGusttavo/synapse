import { SemanticSearchError } from "../../kernel/errors.js";
import type { ProviderRouter } from "../agent-gateway/index.js";

export interface EmbeddingBatchResult {
  vectors: number[][];
  providerId: string;
  model: string;
  dimensions: number;
}

export interface IEmbeddingProvider {
  readonly id: string;
  isAvailable(signal?: AbortSignal): Promise<boolean>;
  embed(
    texts: string[],
    opts?: { providerId?: string; model?: string; signal?: AbortSignal },
  ): Promise<EmbeddingBatchResult>;
}

export function computeL2Norm(vector: readonly number[]): number {
  let sum = 0;
  for (let i = 0; i < vector.length; i += 1) {
    const v = vector[i] ?? 0;
    sum += v * v;
  }
  return Math.sqrt(sum);
}

export function cosineSimilarity(
  a: readonly number[],
  normA: number,
  b: readonly number[],
  normB: number,
): number {
  if (a.length === 0 || a.length !== b.length || normA === 0 || normB === 0) {
    return 0;
  }
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += (a[i] ?? 0) * (b[i] ?? 0);
  }
  return Math.max(-1, Math.min(1, dot / (normA * normB)));
}

/**
 * Local-first embedding provider backed by ProviderRouter (`EMBEDDINGS` profile:
 * Ollama `/api/embed` or OpenAI-compatible `/v1/embeddings`).
 * Respects `allowPaidProviders = false` and never falls back silently to paid cloud APIs.
 */
export class ProviderRouterEmbeddingProvider implements IEmbeddingProvider {
  public readonly id = "provider-router-local-embeddings";

  constructor(private readonly router: ProviderRouter) {}

  public async isAvailable(signal?: AbortSignal): Promise<boolean> {
    const decision = await this.router.route("EMBEDDINGS", { signal });
    return decision.strategy === "LOCAL_LLM" && Boolean(decision.providerId && decision.model);
  }

  public async embed(
    texts: string[],
    opts?: { providerId?: string; model?: string; signal?: AbortSignal },
  ): Promise<EmbeddingBatchResult> {
    if (texts.length === 0) {
      return { vectors: [], providerId: "none", model: "none", dimensions: 0 };
    }
    const res = await this.router.generateEmbeddings(texts, opts);
    const first = res.vectors[0];
    if (!first || first.length === 0) {
      throw new SemanticSearchError("Embedding provider returned empty vector");
    }
    return {
      vectors: res.vectors,
      providerId: res.providerId,
      model: res.model,
      dimensions: first.length,
    };
  }
}
