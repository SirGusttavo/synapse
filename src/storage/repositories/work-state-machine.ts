import { WorkError } from "../../kernel/errors.js";
import type { WorkItemStatus, WorkTaskStatus } from "../../kernel/work-types.js";

/**
 * Explicit, closed state machine for WorkItem lifecycle.
 * Terminal states: COMPLETED, CANCELLED.
 */
export const VALID_WORK_ITEM_TRANSITIONS: Readonly<
  Record<WorkItemStatus, readonly WorkItemStatus[]>
> = {
  DRAFT: ["PLANNING", "CANCELLED"],
  PLANNING: ["READY", "BLOCKED", "FAILED", "CANCELLED"],
  READY: ["RUNNING", "PAUSED", "BLOCKED", "CANCELLED"],
  RUNNING: ["PAUSED", "BLOCKED", "COMPLETED", "FAILED", "CANCELLED"],
  PAUSED: ["READY", "RUNNING", "BLOCKED", "CANCELLED"],
  BLOCKED: ["READY", "PAUSED", "FAILED", "CANCELLED"],
  FAILED: ["READY", "CANCELLED"],
  COMPLETED: [],
  CANCELLED: [],
};

/**
 * Explicit, closed state machine for WorkTask lifecycle.
 * Terminal states: COMPLETED, SKIPPED, CANCELLED.
 * Invariants:
 * - COMPLETED can ONLY be reached from RUNNING.
 * - FAILED can NEVER transition directly to COMPLETED.
 * - RUNNING -> READY is reserved for controlled recovery of verified side-effect-free tasks.
 * - RUNNING -> WAITING_APPROVAL is used for approval gates or indeterminate side-effect reconciliation.
 */
export const VALID_WORK_TASK_TRANSITIONS: Readonly<
  Record<WorkTaskStatus, readonly WorkTaskStatus[]>
> = {
  PENDING: ["READY", "SKIPPED", "CANCELLED"],
  READY: ["RUNNING", "WAITING_APPROVAL", "FAILED", "SKIPPED", "CANCELLED"],
  WAITING_APPROVAL: ["READY", "RUNNING", "FAILED", "SKIPPED", "CANCELLED"],
  RUNNING: ["COMPLETED", "FAILED", "READY", "WAITING_APPROVAL", "CANCELLED"],
  FAILED: ["READY", "SKIPPED", "CANCELLED"],
  COMPLETED: [],
  SKIPPED: [],
  CANCELLED: [],
};

export const TERMINAL_WORK_ITEM_STATUSES: ReadonlySet<WorkItemStatus> = new Set([
  "COMPLETED",
  "CANCELLED",
]);

export const TERMINAL_WORK_TASK_STATUSES: ReadonlySet<WorkTaskStatus> = new Set([
  "COMPLETED",
  "SKIPPED",
  "CANCELLED",
]);

export const SATISFIED_DEPENDENCY_STATUSES: ReadonlySet<WorkTaskStatus> = new Set([
  "COMPLETED",
  "SKIPPED",
]);

export function isValidWorkItemTransition(from: WorkItemStatus, to: WorkItemStatus): boolean {
  return VALID_WORK_ITEM_TRANSITIONS[from].includes(to);
}

export function assertValidWorkItemTransition(from: WorkItemStatus, to: WorkItemStatus): void {
  if (!isValidWorkItemTransition(from, to)) {
    throw new WorkError(`Invalid work item state transition: ${from} -> ${to}`, {
      details: { entity: "work_item", from, to },
    });
  }
}

export function isValidWorkTaskTransition(from: WorkTaskStatus, to: WorkTaskStatus): boolean {
  return VALID_WORK_TASK_TRANSITIONS[from].includes(to);
}

export function assertValidWorkTaskTransition(from: WorkTaskStatus, to: WorkTaskStatus): void {
  if (!isValidWorkTaskTransition(from, to)) {
    throw new WorkError(`Invalid work task state transition: ${from} -> ${to}`, {
      details: { entity: "work_task", from, to },
    });
  }
}
