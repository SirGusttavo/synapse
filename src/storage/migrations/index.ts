import { MIGRATION_001_INITIAL } from "./001-initial.js";
import { MIGRATION_002_AGENT_SESSIONS } from "./002-agent-sessions.js";
import { MIGRATION_003_SESSION_INDEXES } from "./003-session-indexes.js";
import { MIGRATION_004_PROJECTS } from "./004-projects.js";
import { MIGRATION_005_WORK_MANAGEMENT } from "./005-work-management.js";
import { MIGRATION_006_MEMORY_STORE } from "./006-memory-store.js";
import { MIGRATION_007_STAGE3_WORKSPACE } from "./007-stage3-workspace.js";
import type { Migration } from "./types.js";

export { MIGRATION_001_INITIAL } from "./001-initial.js";
export { MIGRATION_002_AGENT_SESSIONS } from "./002-agent-sessions.js";
export { MIGRATION_003_SESSION_INDEXES } from "./003-session-indexes.js";
export { MIGRATION_004_PROJECTS } from "./004-projects.js";
export { MIGRATION_005_WORK_MANAGEMENT } from "./005-work-management.js";
export { MIGRATION_006_MEMORY_STORE } from "./006-memory-store.js";
export { MIGRATION_007_STAGE3_WORKSPACE } from "./007-stage3-workspace.js";
export type { Migration } from "./types.js";

export const ALL_MIGRATIONS: readonly Migration[] = [
  MIGRATION_001_INITIAL,
  MIGRATION_002_AGENT_SESSIONS,
  MIGRATION_003_SESSION_INDEXES,
  MIGRATION_004_PROJECTS,
  MIGRATION_005_WORK_MANAGEMENT,
  MIGRATION_006_MEMORY_STORE,
  MIGRATION_007_STAGE3_WORKSPACE,
];
