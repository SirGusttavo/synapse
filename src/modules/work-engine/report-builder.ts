import type { WorkItemRecord, WorkReport, WorkTaskRecord } from "../../kernel/work-types.js";
import { redactText } from "../security/index.js";

/**
 * Builds a deterministic, verifiable, redacted consolidated report for a WorkItem
 * and its current tasks.
 */
export function buildWorkReport(
  work: WorkItemRecord,
  tasks: readonly WorkTaskRecord[],
): WorkReport {
  let completedTasks = 0;
  let failedTasks = 0;
  let skippedTasks = 0;
  let cancelledTasks = 0;
  let pendingOrBlockedTasks = 0;

  const taskSummaries = tasks.map((task) => {
    switch (task.status) {
      case "COMPLETED":
        completedTasks += 1;
        break;
      case "FAILED":
        failedTasks += 1;
        break;
      case "SKIPPED":
        skippedTasks += 1;
        break;
      case "CANCELLED":
        cancelledTasks += 1;
        break;
      default:
        pendingOrBlockedTasks += 1;
        break;
    }

    return {
      taskId: task.id,
      key: task.planTaskKey,
      title: redactText(task.title),
      status: task.status,
      attempts: task.executionAttempts,
      summary: task.result ? redactText(task.result.summary) : null,
      error: task.error ? redactText(`${task.error.code}: ${task.error.message}`) : null,
    };
  });

  const summary = redactText(
    `Work '${work.title}' (${work.status}): ${completedTasks}/${tasks.length} completed, ` +
      `${failedTasks} failed, ${skippedTasks} skipped, ${cancelledTasks} cancelled, ` +
      `${pendingOrBlockedTasks} pending/waiting.`,
  );

  return {
    workId: work.id,
    projectId: work.projectId,
    title: redactText(work.title),
    objective: redactText(work.objective),
    finalStatus: work.status,
    totalTasks: tasks.length,
    completedTasks,
    failedTasks,
    skippedTasks,
    cancelledTasks,
    pendingOrBlockedTasks,
    summary,
    taskSummaries,
    completionCriteria: work.plan?.completionCriteria ?? [],
    generatedAt: new Date().toISOString(),
  };
}
