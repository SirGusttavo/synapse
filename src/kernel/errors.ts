export type SynapseErrorCode =
  | "CONFIG_ERROR"
  | "VALIDATION_ERROR"
  | "POLICY_DENIED"
  | "APPROVAL_DENIED"
  | "EXECUTION_ERROR"
  | "SHELL_ERROR"
  | "STORAGE_ERROR"
  | "TASK_ERROR"
  | "AGENT_PROVIDER_ERROR"
  | "AGENT_LIMIT_ERROR"
  | "PROJECT_ERROR"
  | "WORK_ERROR"
  | "PLANNER_ERROR"
  | "MEMORY_ERROR"
  | "VAULT_ERROR"
  | "COMMAND_ANALYZER_ERROR"
  | "LOCAL_API_ERROR"
  | "DAEMON_ERROR"
  | "SCHEDULER_ERROR"
  | "RESEARCH_ERROR"
  | "KNOWLEDGE_ERROR"
  | "LEARNING_ERROR"
  | "RESOURCE_LIMIT_ERROR"
  | "ROUTER_ERROR"
  | "AUDIO_PROCESSING_ERROR"
  | "SEMANTIC_SEARCH_ERROR"
  | "COMPUTER_USE_ERROR"
  | "SYSTEM_INTEGRATION_ERROR"
  | "IDENTITY_ERROR"
  | "HANDOFF_ERROR"
  | "MCP_ERROR"
  | "OBSIDIAN_BRIDGE_ERROR";

export class SynapseError extends Error {
  public readonly code: SynapseErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: SynapseErrorCode,
    message: string,
    options?: { details?: Record<string, unknown>; cause?: unknown },
  ) {
    super(message, { cause: options?.cause });
    this.name = new.target.name;
    this.code = code;
    this.details = options?.details;
  }
}

export class ConfigError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("CONFIG_ERROR", message, options);
  }
}

export class ValidationError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("VALIDATION_ERROR", message, options);
  }
}

export class PolicyDeniedError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("POLICY_DENIED", message, options);
  }
}

export class ApprovalDeniedError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("APPROVAL_DENIED", message, options);
  }
}

export class ExecutionError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("EXECUTION_ERROR", message, options);
  }
}

export class ShellError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("SHELL_ERROR", message, options);
  }
}

export class StorageError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("STORAGE_ERROR", message, options);
  }
}

export class TaskError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("TASK_ERROR", message, options);
  }
}

export class AgentProviderError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("AGENT_PROVIDER_ERROR", message, options);
  }
}

export class AgentLimitError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("AGENT_LIMIT_ERROR", message, options);
  }
}

export class ProjectError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("PROJECT_ERROR", message, options);
  }
}

export class WorkError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("WORK_ERROR", message, options);
  }
}

export class PlannerError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("PLANNER_ERROR", message, options);
  }
}

export class MemoryError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("MEMORY_ERROR", message, options);
  }
}

export class VaultError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("VAULT_ERROR", message, options);
  }
}

export class CommandAnalyzerError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("COMMAND_ANALYZER_ERROR", message, options);
  }
}

export class LocalApiError extends SynapseError {
  public readonly httpStatus: number;

  constructor(
    message: string,
    httpStatus = 400,
    options?: { details?: Record<string, unknown>; cause?: unknown },
  ) {
    super("LOCAL_API_ERROR", message, options);
    this.httpStatus = httpStatus;
  }
}

export class DaemonError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("DAEMON_ERROR", message, options);
  }
}

export class SchedulerError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("SCHEDULER_ERROR", message, options);
  }
}

export class ResearchError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("RESEARCH_ERROR", message, options);
  }
}

export class KnowledgeError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("KNOWLEDGE_ERROR", message, options);
  }
}

export class LearningError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("LEARNING_ERROR", message, options);
  }
}

export class ResourceLimitError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("RESOURCE_LIMIT_ERROR", message, options);
  }
}

export class RouterError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("ROUTER_ERROR", message, options);
  }
}

export class AudioProcessingError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("AUDIO_PROCESSING_ERROR", message, options);
  }
}

export class SemanticSearchError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("SEMANTIC_SEARCH_ERROR", message, options);
  }
}

export class ComputerUseError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("COMPUTER_USE_ERROR", message, options);
  }
}

export class SystemIntegrationError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("SYSTEM_INTEGRATION_ERROR", message, options);
  }
}

export class IdentityError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("IDENTITY_ERROR", message, options);
  }
}

export class HandoffError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("HANDOFF_ERROR", message, options);
  }
}

export class McpError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("MCP_ERROR", message, options);
  }
}

export class ObsidianBridgeError extends SynapseError {
  constructor(message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super("OBSIDIAN_BRIDGE_ERROR", message, options);
  }
}
