import { randomUUID } from "node:crypto";
import { db, schema } from "@server/db";
import { getRequiredUserScope, requiredUserScopeFilter } from "@server/tenancy/private-scope";
import {
  APPLICATION_TRACE_CODES,
  type ApplicationAnswerEntry,
  type ApplicationAttempt,
  type ApplicationAttemptStatus,
  type ApplicationMissingField,
  type ApplicationReviewReason,
  type ApplicationTraceEntry,
} from "@shared/types";
import { and, desc, eq, gte, inArray } from "drizzle-orm";

const { applicationAttempts, applicationAttemptSteps } = schema;

type AttemptRow = typeof applicationAttempts.$inferSelect;

/** Statuses that count as "still being worked on" for the one-attempt-per-job rule. */
const OPEN_ATTEMPT_STATUSES: ApplicationAttemptStatus[] = [
  "queued",
  "running",
  "needs_input",
  "needs_user_action",
  "awaiting_approval",
  "submitting",
];

function parseJson<T>(value: string | null, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function getApplicationTrace(attemptId: string): ApplicationTraceEntry[] {
  return db
    .select({
      seq: applicationAttemptSteps.seq,
      action: applicationAttemptSteps.action,
      stepIndex: applicationAttemptSteps.stepIndex,
    })
    .from(applicationAttemptSteps)
    .innerJoin(applicationAttempts, eq(applicationAttempts.id, applicationAttemptSteps.attemptId))
    .where(
      and(
        requiredUserScopeFilter(applicationAttempts),
        eq(applicationAttemptSteps.attemptId, attemptId),
        inArray(applicationAttemptSteps.action, APPLICATION_TRACE_CODES),
      ),
    )
    .orderBy(desc(applicationAttemptSteps.seq))
    .limit(100)
    .all()
    .reverse()
    .map(({ seq, action, stepIndex }) => ({
      seq,
      code: action as ApplicationTraceEntry["code"],
      ...(stepIndex >= 0 ? { stepIndex } : {}),
    }));
}

export function toApplicationAttempt(row: AttemptRow): ApplicationAttempt {
  const trace = getApplicationTrace(row.id);
  if (trace.length === 0 && row.errorCode === "unsupported_platform") {
    trace.push({ seq: 0, code: "form_not_found" });
  }
  return {
    id: row.id,
    jobId: row.jobId,
    status: row.status,
    platform: row.platform,
    applyUrl: row.applyUrl,
    reviewReasons: parseJson<ApplicationReviewReason[]>(row.reviewReasonsJson, []),
    missingFields: parseJson<ApplicationMissingField[]>(row.missingFieldsJson, []),
    answers: parseJson<ApplicationAnswerEntry[]>(row.answersJson, []),
    skippedFields: parseJson(row.skippedJson, []),
    blockers: parseJson(row.blockersJson, []),
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    trace,
    hasScreenshot: Boolean(row.screenshotKey),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    submittedAt: row.submittedAt,
    confirmedAt: row.confirmedAt,
  };
}

export type AttemptUpdate = Partial<
  Omit<AttemptRow, "id" | "tenantId" | "userId" | "jobId" | "createdAt">
>;

export function createApplicationAttempt(jobId: string): AttemptRow {
  const { tenantId, userId } = getRequiredUserScope();
  const id = randomUUID();
  db.insert(applicationAttempts).values({ id, tenantId, userId, jobId }).run();
  return getApplicationAttemptRow(id) as AttemptRow;
}

export function getApplicationAttemptRow(id: string): AttemptRow | null {
  return (
    db
      .select()
      .from(applicationAttempts)
      .where(and(requiredUserScopeFilter(applicationAttempts), eq(applicationAttempts.id, id)))
      .get() ?? null
  );
}

export function getLatestApplicationAttemptRow(jobId: string): AttemptRow | null {
  return (
    db
      .select()
      .from(applicationAttempts)
      .where(
        and(requiredUserScopeFilter(applicationAttempts), eq(applicationAttempts.jobId, jobId)),
      )
      .orderBy(desc(applicationAttempts.createdAt), desc(applicationAttempts.id))
      .limit(1)
      .get() ?? null
  );
}

export function findOpenApplicationAttempt(jobId: string): AttemptRow | null {
  return (
    db
      .select()
      .from(applicationAttempts)
      .where(
        and(
          requiredUserScopeFilter(applicationAttempts),
          eq(applicationAttempts.jobId, jobId),
          inArray(applicationAttempts.status, OPEN_ATTEMPT_STATUSES),
        ),
      )
      .limit(1)
      .get() ?? null
  );
}

/** How many attempts the caller started since `since` (ISO), for the daily cap. */
export function countApplicationAttemptsSince(since: string): number {
  return db
    .select({ id: applicationAttempts.id })
    .from(applicationAttempts)
    .where(
      and(requiredUserScopeFilter(applicationAttempts), gte(applicationAttempts.createdAt, since)),
    )
    .all().length;
}

export function updateApplicationAttempt(id: string, update: AttemptUpdate): void {
  db.update(applicationAttempts)
    .set({ ...update, updatedAt: new Date().toISOString() })
    .where(and(requiredUserScopeFilter(applicationAttempts), eq(applicationAttempts.id, id)))
    .run();
}

/**
 * Move an attempt to a new status only if it is still in one of `from`. Returns whether it moved,
 * so two requests (approve twice, cancel while approving) cannot both win.
 */
export function transitionApplicationAttempt(
  id: string,
  from: ApplicationAttemptStatus[],
  update: AttemptUpdate & { status: ApplicationAttemptStatus },
): boolean {
  const moved = db
    .update(applicationAttempts)
    .set({ ...update, updatedAt: new Date().toISOString() })
    .where(
      and(
        requiredUserScopeFilter(applicationAttempts),
        eq(applicationAttempts.id, id),
        inArray(applicationAttempts.status, from),
      ),
    )
    .run();
  return moved.changes > 0;
}

export function traceApplicationAttempt(
  row: Pick<AttemptRow, "id" | "status">,
  code: ApplicationTraceEntry["code"],
): void {
  appendApplicationAttemptSteps(
    row.id,
    [row.status],
    [{ stepIndex: -1, action: code, outcome: "recorded" }],
  );
}

/** How many times the browser has filled this attempt's form. */
export function countApplicationAttemptFills(attemptId: string): number {
  return getApplicationTrace(attemptId).filter((entry) => entry.code === "filling_form").length;
}

/** Keep the step log across fill and submit passes. Rows hold actions and field keys, never values. */
export function appendApplicationAttemptSteps(
  attemptId: string,
  statuses: ApplicationAttemptStatus[],
  trace: {
    stepIndex: number;
    action: string;
    fieldKey?: string;
    sourceKind?: string;
    outcome: string;
  }[],
): void {
  if (!trace.length) return;
  db.transaction((tx) => {
    const attempt = tx
      .select({ id: applicationAttempts.id })
      .from(applicationAttempts)
      .where(
        and(
          requiredUserScopeFilter(applicationAttempts),
          eq(applicationAttempts.id, attemptId),
          inArray(applicationAttempts.status, statuses),
        ),
      )
      .get();
    if (!attempt) return;
    const last = tx
      .select({ seq: applicationAttemptSteps.seq })
      .from(applicationAttemptSteps)
      .where(eq(applicationAttemptSteps.attemptId, attemptId))
      .orderBy(desc(applicationAttemptSteps.seq))
      .limit(1)
      .get();
    const firstSeq = (last?.seq ?? -1) + 1;
    trace.forEach((entry, index) => {
      tx.insert(applicationAttemptSteps)
        .values({
          attemptId,
          seq: firstSeq + index,
          stepIndex: entry.stepIndex,
          action: entry.action,
          fieldKey: entry.fieldKey ?? null,
          sourceKind: entry.sourceKind ?? null,
          outcome: entry.outcome,
        })
        .run();
    });
  });
}

/** Whether the caller already has a confirmed application through this form's recipe. */
export function hasConfirmedAttemptWithRecipe(recipeId: string): boolean {
  return Boolean(
    db
      .select({ id: applicationAttempts.id })
      .from(applicationAttempts)
      .where(
        and(
          requiredUserScopeFilter(applicationAttempts),
          eq(applicationAttempts.recipeId, recipeId),
          inArray(applicationAttempts.status, ["confirmed", "submitted_unverified"]),
        ),
      )
      .limit(1)
      .get(),
  );
}
