export { loadLocalEnvFile, parseDotEnv } from "./env-loader.js";
export { parseJsonc, stripJsonComments } from "./jsonc.js";
export {
  type LoadConfigOptions,
  type LoadedConfigResult,
  loadConfig,
  resolveGeminiApiKey,
} from "./loader.js";
export {
  type AgentConfig,
  AgentConfigSchema,
  type AgentProviderId,
  AgentProviderIdSchema,
  DEFAULT_AGENT_MODEL,
  DEFAULT_ALLOWED_SHELL_COMMANDS,
  LoggingConfigSchema,
  type LogLevel,
  LogLevelSchema,
  PermissionLevelSchema,
  PowerShellExecutionPolicySchema,
  type PreferredShell,
  PreferredShellSchema,
  SecurityConfigSchema,
  ShellConfigSchema,
  type SynapseConfig,
  type SynapseConfigInput,
  SynapseConfigInputSchema,
  SynapseConfigSchema,
} from "./schema.js";
