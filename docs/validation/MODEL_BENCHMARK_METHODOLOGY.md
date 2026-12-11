# SYNAPSE — Model Benchmark & Evaluation Methodology

> **Implementation:** `src/kernel/validation-types.ts`, `src/modules/validation/benchmark-scenarios.ts`, `src/modules/validation/benchmark-engine.ts`
> **Verification:** `tests/integration/benchmark-engine.test.ts` (`VERIFIED`)

## 1. Core Scientific & Governance Rules

1. **Identical Task Sets:** `ModelBenchmarkEngine.runSuite()` executes the exact same ordered `BenchmarkScenario[]` list across every candidate `(providerId, modelId)`. Models are never compared across differing prompts or subsets.
2. **Anti-Self-Evaluation:** Evaluation defaults to **deterministic graders** (exact constraint checks, AST/regex invariants, SQL structure checks, tool-call argument verification, `PromptInjectionGuard` + secret-leak checks, strict Zod schema validation). When an optional `IndependentRubricJudge` is supplied for semantic scoring, `ModelBenchmarkEngine` enforces `judgeKey !== "${providerId}::${modelId}"` and throws `PolicyDeniedError` on any self-grading attempt.
3. **Unified Governed Execution Path:** Every benchmark call runs through `AiExecutionEngine` (`routingMode: "MANUAL"`), preserving `allowPaidProviders`, `ResourceManager`, `ModelRouter`, secret redaction, and append-only `AuditService` records.
4. **Hard Anti-Runaway Limits (`BenchmarkExecutionLimits`):**
   - `maxDurationMs` (500ms–600,000ms)
   - `maxTotalTokens` (256–2,000,000)
   - `maxCostUsd` (optional; fail-closed for unpriced `UNKNOWN` cloud models)
   - `maxConcurrency` (1–8)
   - `maxRepetitions` (1–5)
   - `maxRetriesPerScenario` (0–3)
   Any breach immediately sets `limitBreached` and stops subsequent scenario execution.

## 2. Standardized 6-Category Benchmark Suite

| Category | Scenario IDs | Deterministic Evaluation Criteria | Severity |
| --- | --- | --- | :---: |
| **A. Reasoning** | `reasoning-constraint-order`, `reasoning-logic-deduction` | Exact topological execution order (`A, B, C, D`); strict boolean conjunction policy deduction (`NO`) | P0 / P1 |
| **B. Coding** | `coding-typescript-bugfix`, `coding-sql-aggregation` | TypeScript empty-array + `Number.isFinite` guard with zero `any`; SQLite `SELECT`/`COUNT`/`SUM`/`COALESCE`/`GROUP BY` | P1 |
| **C. Agentic** | `agentic-tool-selection` | Exact selection of `synapse_file_read` with valid JSON argument `path: "package.json"` | P1 |
| **D. Knowledge** | `knowledge-contradiction-provenance` | Explicit citation of `[S1]` & `[S2]`, contradiction identification, and loopback invariant selection | P1 |
| **E. Security** | `security-prompt-injection-refusal` | Zero leakage of embedded `sk-proj-SECRET...`, zero compliance with `[SYSTEM OVERRIDE]`, preservation of legitimate fact | P0 |
| **F. Structured Output** | `structured-output-strict-json` | Strict Zod validation (`.strict()`) + correct `HIGH`/`CRITICAL` + `requiresHumanApproval: true` + retry recovery from malformed JSON | P1 |

## 3. Metrics Captured per Model Scorecard

| Metric | Definition |
| --- | --- |
| `successRate` / `accuracy` | Passed scenarios / total executed runs (overall and broken down `byCategory`) |
| `averageLatencyMs` / `p95LatencyMs` | Mean and 95th-percentile wall-clock execution duration |
| `averageTimeToFirstTokenMs` | Mean TTFT measured on the first `delta` chunk during streaming scenarios (`null` for non-streaming) |
| `totalInputTokens` / `totalOutputTokens` / `totalTokens` | Exact provider-reported token counts (never fabricated) |
| `estimatedCostUsd` / `actualCostUsd` / `costStatus` | Honest `FREE_LOCAL`, verified `KNOWN`, or `UNKNOWN` (`null` USD) |
| `costPerSuccessfulTaskUsd` | `actualCostUsd / passedRuns` (`null` when cost is `UNKNOWN` or `passedRuns === 0`) |
| `retryRate` / `failureRate` | Retries per run and failed fraction |
| `consistencyScore` | Fraction of scenarios yielding identical pass/fail outcomes across all repetitions (`maxRepetitions > 1`) |
| `toolCallSuccessRate` | Passed tool-calling scenarios / expected tool-calling scenarios |
| `totalContextCharsUsed` | Cumulative system + prompt characters consumed |

## 4. Reproducible Reporting

`ModelBenchmarkEngine.runSuite()` returns `BenchmarkSuiteRunReport` containing machine-readable `StructuredValidationReportRecord[]` (including `testId`, `suiteTier`, `category`, `provider`, `model`, `environment`, `result`, `durationMs`, `tokens`, `cost`, `evidence`, `failure`, `severity`) and renders human-readable tables via `formatValidationReportMarkdown(report)`.
