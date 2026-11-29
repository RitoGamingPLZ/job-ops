/**
 * Queue rules shared by both careers-task queues: the Cloudflare coordinator (Durable Object
 * SQLite) and the local coordinator (Drizzle SQLite). They store tasks differently, so each keeps
 * its own storage code, but the decisions below must not drift between them.
 *
 * Import-free on purpose: the Cloudflare Worker imports it.
 */

/** Most scans / crawls that may run at once across all hosts. */
const MAX_ACTIVE_CAREERS_SCANS = 2;
const MAX_ACTIVE_CAREERS_CRAWLS = 4;

/** A queued task is dispatched at most this many times before it settles as failed. */
export const CAREERS_TASK_MAX_ATTEMPTS = 3;

/** A finished crawl result is reused for this long instead of queueing another crawl. */
export const CAREERS_RESULT_FRESHNESS_MS = 5 * 60_000;

type CareersScanOutcomeName = "found" | "none" | "failed" | "unavailable" | "blocked";

export function maxActiveCareersTasks(kind: "scan" | "crawl"): number {
  return kind === "scan" ? MAX_ACTIVE_CAREERS_SCANS : MAX_ACTIVE_CAREERS_CRAWLS;
}

/**
 * How long after a finished scan another scan of the same listing is not queued.
 *
 * - `failed`: back off for a short while, even when the user asks for a repair.
 * - `unavailable`: the browser could not be reached, so nothing is known about the site and a retry
 *   is always allowed.
 * - `found`, `none`, `blocked`: the answer is unlikely to change soon, unless the user asked for a
 *   repair.
 */
export function scanCooldownMs(outcome: CareersScanOutcomeName, repair: boolean): number {
  if (outcome === "failed") return 30 * 60_000;
  if (outcome === "unavailable") return 0;
  return repair ? 0 : 6 * 60 * 60_000;
}

/**
 * What to do with a running task whose lease expired (its container or dispatcher went away).
 *
 * `submitStartedAt` is the checkpoint a task records immediately before an action that cannot be
 * undone (submitting an application). Past it the work may or may not have happened, so running it
 * again could repeat it: the task is settled as `unverified` and a person or a confirmation signal
 * decides what happened.
 */
export function reclaimDecision(task: {
  attempts: number;
  maxAttempts: number;
  submitStartedAt: number | null | undefined;
}): "retry" | "fail" | "unverified" {
  if (task.submitStartedAt != null) return "unverified";
  return task.attempts >= task.maxAttempts ? "fail" : "retry";
}
