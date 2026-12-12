import { MIGRATION_001_INITIAL } from "./001-initial.js";
import { MIGRATION_002_AGENT_SESSIONS } from "./002-agent-sessions.js";
import { MIGRATION_003_SESSION_INDEXES } from "./003-session-indexes.js";
import { MIGRATION_004_PROJECTS } from "./004-projects.js";
import { MIGRATION_005_WORK_MANAGEMENT } from "./005-work-management.js";
import { MIGRATION_006_MEMORY_STORE } from "./006-memory-store.js";
import { MIGRATION_007_STAGE3_WORKSPACE } from "./007-stage3-workspace.js";
import { MIGRATION_008_AUTONOMY_SCHEDULER } from "./008-autonomy-scheduler.js";
import { MIGRATION_009_RESEARCH_KNOWLEDGE } from "./009-research-knowledge.js";
import { MIGRATION_010_LEARNING_INTELLIGENCE } from "./010-learning-intelligence.js";
import { MIGRATION_011_BRIEFINGS_NOTIFICATIONS } from "./011-briefings-notifications.js";
import { MIGRATION_012_STAGE5_INTELLIGENCE_GOALS } from "./012-stage5-intelligence-goals.js";
import { MIGRATION_013_STAGE5_AUDIOVISUAL } from "./013-stage5-audiovisual.js";
import { MIGRATION_014_STAGE5_SEMANTIC_EMBEDDINGS } from "./014-stage5-semantic-embeddings.js";
import { MIGRATION_015_STAGE5_COMPUTER_USE_STARTUP } from "./015-stage5-computer-use-startup.js";
import { MIGRATION_016_STAGE6_HANDOFF_LEDGER } from "./016-stage6-handoff-ledger.js";
import { MIGRATION_017_STAGE6_4_WORKORDER_LINKS } from "./017-stage6-4-workorder-links.js";
import { MIGRATION_018_STAGE7_AI_ORCHESTRATION } from "./018-stage7-ai-orchestration.js";
import { MIGRATION_019_STAGE73_MODEL_INTELLIGENCE } from "./019-stage73-model-intelligence.js";
import type { Migration } from "./types.js";

export { MIGRATION_001_INITIAL } from "./001-initial.js";
export { MIGRATION_002_AGENT_SESSIONS } from "./002-agent-sessions.js";
export { MIGRATION_003_SESSION_INDEXES } from "./003-session-indexes.js";
export { MIGRATION_004_PROJECTS } from "./004-projects.js";
export { MIGRATION_005_WORK_MANAGEMENT } from "./005-work-management.js";
export { MIGRATION_006_MEMORY_STORE } from "./006-memory-store.js";
export { MIGRATION_007_STAGE3_WORKSPACE } from "./007-stage3-workspace.js";
export { MIGRATION_008_AUTONOMY_SCHEDULER } from "./008-autonomy-scheduler.js";
export { MIGRATION_009_RESEARCH_KNOWLEDGE } from "./009-research-knowledge.js";
export { MIGRATION_010_LEARNING_INTELLIGENCE } from "./010-learning-intelligence.js";
export { MIGRATION_011_BRIEFINGS_NOTIFICATIONS } from "./011-briefings-notifications.js";
export { MIGRATION_012_STAGE5_INTELLIGENCE_GOALS } from "./012-stage5-intelligence-goals.js";
export { MIGRATION_013_STAGE5_AUDIOVISUAL } from "./013-stage5-audiovisual.js";
export { MIGRATION_014_STAGE5_SEMANTIC_EMBEDDINGS } from "./014-stage5-semantic-embeddings.js";
export { MIGRATION_015_STAGE5_COMPUTER_USE_STARTUP } from "./015-stage5-computer-use-startup.js";
export { MIGRATION_016_STAGE6_HANDOFF_LEDGER } from "./016-stage6-handoff-ledger.js";
export { MIGRATION_017_STAGE6_4_WORKORDER_LINKS } from "./017-stage6-4-workorder-links.js";
export { MIGRATION_018_STAGE7_AI_ORCHESTRATION } from "./018-stage7-ai-orchestration.js";
export { MIGRATION_019_STAGE73_MODEL_INTELLIGENCE } from "./019-stage73-model-intelligence.js";
export type { Migration } from "./types.js";

export const ALL_MIGRATIONS: readonly Migration[] = [
  MIGRATION_001_INITIAL,
  MIGRATION_002_AGENT_SESSIONS,
  MIGRATION_003_SESSION_INDEXES,
  MIGRATION_004_PROJECTS,
  MIGRATION_005_WORK_MANAGEMENT,
  MIGRATION_006_MEMORY_STORE,
  MIGRATION_007_STAGE3_WORKSPACE,
  MIGRATION_008_AUTONOMY_SCHEDULER,
  MIGRATION_009_RESEARCH_KNOWLEDGE,
  MIGRATION_010_LEARNING_INTELLIGENCE,
  MIGRATION_011_BRIEFINGS_NOTIFICATIONS,
  MIGRATION_012_STAGE5_INTELLIGENCE_GOALS,
  MIGRATION_013_STAGE5_AUDIOVISUAL,
  MIGRATION_014_STAGE5_SEMANTIC_EMBEDDINGS,
  MIGRATION_015_STAGE5_COMPUTER_USE_STARTUP,
  MIGRATION_016_STAGE6_HANDOFF_LEDGER,
  MIGRATION_017_STAGE6_4_WORKORDER_LINKS,
  MIGRATION_018_STAGE7_AI_ORCHESTRATION,
  MIGRATION_019_STAGE73_MODEL_INTELLIGENCE,
];
