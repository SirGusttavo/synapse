import { z } from "zod";
import { ExecutionError } from "../../kernel/errors.js";
import type { ToolDefinition } from "../../kernel/types.js";
import type { ProviderToolDeclaration } from "./types.js";

/**
 * JSON Schema keywords not enforced or rejected by Gemini FunctionT.parameters.
 */
const UNSUPPORTED_SCHEMA_KEYS = new Set([
  "$schema",
  "additionalProperties",
  "default",
  "minLength",
  "maxLength",
  "minProperties",
  "maxProperties",
  "uniqueItems",
  "contains",
  "minContains",
  "maxContains",
]);

function sanitizeJsonSchemaNode(node: unknown): unknown {
  if (node === null || typeof node !== "object") {
    return node;
  }
  if (Array.isArray(node)) {
    return node.map((item) => sanitizeJsonSchemaNode(item));
  }

  const record = node as Record<string, unknown>;
  const cleaned: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(record)) {
    if (UNSUPPORTED_SCHEMA_KEYS.has(key)) {
      continue;
    }
    // Strip synthetic Number.MAX_SAFE_INTEGER bounds emitted by Zod v4 .int()
    if (
      (key === "maximum" && value === Number.MAX_SAFE_INTEGER) ||
      (key === "minimum" && value === -Number.MAX_SAFE_INTEGER)
    ) {
      continue;
    }
    cleaned[key] = sanitizeJsonSchemaNode(value);
  }

  return cleaned;
}

export function toApiFunctionName(internalToolName: string): string {
  const trimmed = internalToolName.trim();
  if (!/^[A-Za-z][A-Za-z0-9._-]*$/.test(trimmed)) {
    throw new ExecutionError(`Invalid internal tool name '${internalToolName}'`, {
      details: { toolName: internalToolName },
    });
  }
  return trimmed.replace(/\./g, "__");
}

export class ToolSchemaConverter {
  private readonly apiToInternal = new Map<string, string>();
  private readonly internalToApi = new Map<string, string>();
  private readonly declarations: ProviderToolDeclaration[] = [];

  constructor(tools: readonly ToolDefinition[]) {
    for (const tool of tools) {
      if (this.internalToApi.has(tool.name)) {
        throw new ExecutionError(`Duplicate internal tool registration '${tool.name}'`, {
          details: { toolName: tool.name },
        });
      }

      const apiName = toApiFunctionName(tool.name);
      const existingInternal = this.apiToInternal.get(apiName);
      if (existingInternal !== undefined) {
        throw new ExecutionError(
          `Function name collision detected: internal tools '${existingInternal}' and '${tool.name}' both map to API function name '${apiName}'`,
          {
            details: {
              firstTool: existingInternal,
              secondTool: tool.name,
              apiFunctionName: apiName,
            },
          },
        );
      }

      const rawSchema = z.toJSONSchema(tool.inputSchema, { io: "input" });
      const parameters = sanitizeJsonSchemaNode(rawSchema) as Record<string, unknown>;

      this.apiToInternal.set(apiName, tool.name);
      this.internalToApi.set(tool.name, apiName);
      this.declarations.push({
        type: "function",
        name: apiName,
        internalName: tool.name,
        description: tool.description,
        parameters,
      });
    }
  }

  public getDeclarations(): readonly ProviderToolDeclaration[] {
    return this.declarations;
  }

  public resolveInternalToolName(apiFunctionName: string): string | undefined {
    return this.apiToInternal.get(apiFunctionName);
  }

  public resolveApiFunctionName(internalToolName: string): string | undefined {
    return this.internalToApi.get(internalToolName);
  }
}
