export {
  analyzeShellCommand,
  type CommandAnalysisResult,
} from "./command-analyzer.js";
export {
  CredentialVault,
  type CredentialVaultOptions,
  createDefaultOsCredentialBackend,
  type ICredentialVaultBackend,
  isReservedInternalCredentialKey,
  RESERVED_INTERNAL_CREDENTIAL_PREFIXES,
  type SaveCredentialInput,
  UnavailableCredentialBackend,
  WindowsCredentialManagerBackend,
} from "./credential-vault.js";
export { isBlockedEnvKey, sanitizeEnvironment } from "./env-sanitizer.js";
export {
  findMatchingDeniedPathRule,
  loadPolicyFile,
  loadWorkspacePolicy,
  mergePolicyDocuments,
  mostRestrictivePermission,
  PERMISSION_SEVERITY,
  type PolicyDocument,
  type PolicyDocumentInput,
  PolicyDocumentSchema,
  parsePolicyDocument,
} from "./policy-config.js";
export {
  isMutatingOperation,
  NonInteractiveApprovalHandler,
  PolicyEngine,
  type PolicyEngineOptions,
} from "./policy-engine.js";
export {
  createDefaultOperationPolicyRegistry,
  createFileOperationClassifier,
  createGitOperationClassifier,
  createShellOperationClassifier,
  type OperationClassification,
  type OperationPolicyClassifier,
  type OperationPolicyContext,
  OperationPolicyRegistry,
} from "./policy-registry.js";
export { scanForPromptInjection } from "./prompt-injection-guard.js";
export { isSensitiveKey, redactText, redactValue } from "./redactor.js";
export {
  type ApprovalRequest,
  type ApprovalResponse,
  AUTHORIZED_OPERATION_BRAND,
  type AuthorizedOperation,
  computeAuthorizationDigest,
  type IApprovalHandler,
  type IPolicyEngine,
  isAuthorizedOperation,
  type PolicyEvaluationResult,
  type RevalidationResult,
} from "./types.js";
export {
  assertWorkingDirectoryAllowed,
  hasReparsePointInPathChain,
  inspectWorkspacePath,
  isHardlinkedFile,
  isInternalGitPath,
  isPathWithinWorkspace,
  isSensitiveConfigPath,
  isSensitiveFilePath,
  isWorkspaceRootPath,
  type ResolvedWorkspacePath,
  resolveCanonicalPath,
  type WorkingDirectoryValidation,
} from "./workspace-guard.js";
