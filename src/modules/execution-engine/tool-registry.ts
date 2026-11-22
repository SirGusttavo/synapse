import { ExecutionError } from "../../kernel/errors.js";
import type { ToolDefinition } from "../../kernel/types.js";

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  public register(tool: ToolDefinition): void {
    if (this.tools.has(tool.name)) {
      throw new ExecutionError(`Tool '${tool.name}' is already registered`, {
        details: { toolName: tool.name },
      });
    }
    this.tools.set(tool.name, tool);
  }

  public get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  public has(name: string): boolean {
    return this.tools.has(name);
  }

  public list(): ToolDefinition[] {
    return [...this.tools.values()];
  }
}
