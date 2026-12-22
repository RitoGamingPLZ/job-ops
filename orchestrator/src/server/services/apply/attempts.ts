import { AppError, conflict, notFound, tooManyRequests, unprocessableEntity } from "@infra/errors";
import { getBlobStore } from "@infra/blob-store";
import { logger } from "@infra/logger";
import { getRequestContext, runWithRequestContext } from "@infra/request-context";
import { detectApplyTarget, type ApplyTarget } from "@server/apply/platforms";
import { getApplyRunner } from "@server/apply/runner";
import { type ApplyValues, profileValues } from "@server/apply/values";
import {
  applyRunResponseSchema,
  type ApplyRunRequest,
  type ApplyRunResult,
} from "@server/apply/wire";
import { getJobOpsAppConfig } from "@server/config/app-mode";
import * as jobsRepo from "@server/repositories/jobs";
import {
  appendApplicationAttemptSteps,
  countApplicationAttemptFills,
  countApplicationAttemptsSince,
  createApplicationAttempt,
  findOpenApplicationAttempt,
  getApplicationAttemptRow,
  getLatestApplicationAttemptRow,
  hasConfirmedAttemptWithRecipe,
  traceApplicationAttempt as traceAttempt,
  toApplicationAttempt,
  transitionApplicationAttempt,
  updateApplicationAttempt,
  type AttemptUpdate,
} from "@server/repositories/application-attempts";
import {
  listApplicationAnswers,
  saveApplicationAnswers,
} from "@server/repositories/application-answers";
import { getApplicationPreferences } from "@server/repositories/application-preferences";
import {
  loadRecipeBundle,
  recipeVersionFor,
  recordAttemptOutcome,
  saveLearnedPatch,
} from "@server/repositories/apply-recipes";
import { transitionStage } from "@server/services/applicationTracking";
import { reserveHostedUsage, settleHostedUsageReservation } from "@server/services/hosted-usage";
import { recordGeminiResponse } from "@server/services/llm/gemini-usage";
import { resolveLlmRuntimeSettings } from "@server/services/modelSelection";
import { getProfile } from "@server/services/profile";
import { readStoredJobPdf, storedJobPdfExists } from "@server/services/pdf-storage";
import { getActiveTenantId } from "@server/tenancy/context";
import type {
  ApplicationAnswerEntry,
  ApplicationAnswerInput,
  ApplicationAttempt,
  ApplicationAttemptStatus,
  ApplicationReviewReason,
  ApplicationTraceEntry,
  Job,
} from "@shared/types";
import { resolveApplyTarget } from "./targets";

/**
 * The life of one automated application. The browser is stateless, so everything that matters is
 * kept here, in `application_attempts`:
 *
 *   queued → running → needs_input ⇄ (answers) → running
 *                    → needs_user_action | failed
 *                    → awaiting_approval → submitting → confirmed | submitted_unverified
 *                    → (a run that used only trusted rules) submitting directly
 *
 * `submitting` is entered by writing `submit_started_at` *before* the browser is asked to click
 * Submit. From that moment the attempt is never run again automatically: if the browser dies or
 * the answer is lost, the application may or may not have been sent, so it is settled as
 * `submitted_unverified` for a person to check.
 */
const DAILY_ATTEMPT_LIMIT = 20;
/** One charged application covers this many fills; each one costs a browser run and AI calls. */
const MAX_CHARGED_FILLS = 6;
const FILL_TIMEOUT_MS = 185_000;
const SUBMIT_TIMEOUT_MS = 130_000;
/** A run that has not reported back after this long was lost with its process. */
const STALE_RUN_MS = 6 * 60_000;
const SCREENSHOT_PREFIX = "apply-screenshots";
const FILL_FAILURE_TRACE = new Map<string, ApplicationTraceEntry["code"]>([
  ["no_advance_control", "form_next_control_missing"],
  ["validation_error", "form_validation_failed"],
  ["too_many_steps", "form_page_limit_reached"],
]);

type AttemptRow = NonNullable<ReturnType<typeof getApplicationAttemptRow>>;

function now(): string {
  return new Date().toISOString();
}

function screenshotKey(row: Pick<AttemptRow, "id" | "tenantId" | "userId">): string {
  return `${SCREENSHOT_PREFIX}/${row.tenantId}/${row.userId}/${row.id}.png`;
}

async function deleteScreenshot(row: AttemptRow): Promise<void> {
  if (!row.screenshotKey) return;
  await getBlobStore()
    .delete(row.screenshotKey)
    .catch(() => undefined);
}

/** SQLite defaults write "YYYY-MM-DD HH:MM:SS" in UTC; our own updates are ISO. */
function parseTime(value: string): number {
  return Date.parse(value.includes("T") ? value : `${value.replace(" ", "T")}Z`);
}

function requireAttempt(id: string): AttemptRow {
  const row = getApplicationAttemptRow(id);
  if (!row) throw notFound("Application not found");
  return row;
}

function parseJson<T>(value: string | null, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

/** Run `work` after the request returns, as the same tenant and user. Errors are logged and settled. */
function inBackground(row: AttemptRow, work: () => Promise<void>): void {
  const context = getRequestContext();
  void runWithRequestContext(
    {
      tenantId: row.tenantId,
      userId: row.userId,
      isSystemAdmin: context?.isSystemAdmin,
      requestId: context?.requestId,
      jobId: row.jobId,
    },
    async () => {
      try {
        await work();
      } catch (error) {
        logger.error("Application attempt crashed", {
          attemptId: row.id,
          reason: error instanceof Error ? error.name : "unknown",
        });
        const current = getApplicationAttemptRow(row.id);
        if (!current) return;
        // Past the checkpoint the outcome is unknown, never "failed": it may have been sent.
        if (current.status === "submitting")
          settle(current, "submitted_unverified", {
            errorCode: "interrupted",
            errorMessage:
              "We lost contact with the browser. Check your email to see if it went through.",
            submittedAt: now(),
          });
        else if (current.status === "running" || current.status === "queued")
          settle(current, "failed", {
            errorCode: "internal_error",
            errorMessage:
              error instanceof AppError ? error.message : "Something went wrong. Try again.",
          });
      }
    },
  );
}

/** Move to a terminal or waiting status, only from a status that still owns the attempt. */
function settle(
  row: AttemptRow,
  status: ApplicationAttemptStatus,
  update: AttemptUpdate = {},
  from?: ApplicationAttemptStatus[],
): boolean {
  const moved = transitionApplicationAttempt(row.id, from ?? [row.status], { ...update, status });
  if (!moved) return false;
  const updated = { id: row.id, status };
  if (status === "confirmed") traceAttempt(updated, "submission_confirmed");
  else if (status === "submitted_unverified") traceAttempt(updated, "submission_unverified");
  else if (update.errorCode === "interrupted" || update.errorCode === "internal_error")
    traceAttempt(updated, "attempt_interrupted");
  if (["confirmed", "submitted_unverified", "failed", "cancelled"].includes(status))
    void deleteScreenshot(row);
  return true;
}

async function loadJob(row: AttemptRow): Promise<Job> {
  const job = await jobsRepo.getJobById(row.jobId);
  if (!job) throw notFound("Job not found");
  return job;
}

function safeFileName(name: string | undefined): string {
  const base = (name ?? "resume").replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_+|_+$/g, "");
  return `${base.slice(0, 60) || "resume"}_resume.pdf`;
}

async function gatherValues(job: Job): Promise<{
  values: ApplyValues;
  llm: ApplyRunRequest["llm"];
  generation: ApplyRunRequest["generation"];
}> {
  const profile = await getProfile().catch(() => null);
  if (!profile) throw unprocessableEntity("Import your resume before applying.");
  const pdf = await readStoredJobPdf(job.id);
  const answers = listApplicationAnswers().map((answer) => ({
    questionKey: answer.questionKey,
    label: answer.label,
    answer: answer.answer,
    askEveryTime: answer.askEveryTime,
  }));
  const runtime = await resolveLlmRuntimeSettings("default").catch(() => null);
  const llm: ApplyRunRequest["llm"] =
    runtime && (runtime.apiKey || runtime.allowEnvironmentCredentials)
      ? {
          provider: runtime.provider,
          model: runtime.model,
          baseUrl: runtime.baseUrl,
          apiKey: runtime.apiKey,
          allowEnvironmentCredentials: runtime.allowEnvironmentCredentials,
        }
      : null;
  const summary = [profile.basics?.headline, profile.basics?.summary]
    .filter(Boolean)
    .join("\n")
    .slice(0, 1500);
  return {
    values: {
      profile: profileValues(profile),
      answers,
      documents: pdf
        ? {
            resume: {
              name: safeFileName(profile.basics?.name),
              bytesBase64: Buffer.from(pdf).toString("base64"),
            },
          }
        : {},
    },
    llm,
    generation: {
      jobTitle: job.title,
      employer: job.employer,
      jobDescription: (job.jobDescription ?? "").slice(0, 8000),
      candidateSummary: summary,
    },
  };
}

function toResultUpdate(result: ApplyRunResult): AttemptUpdate {
  return {
    formFingerprint: result.fingerprint,
    answersJson: JSON.stringify(result.answers),
    missingFieldsJson: JSON.stringify(result.missingFields),
    skippedJson: JSON.stringify(result.skippedFields),
    blockersJson: JSON.stringify(result.blockers ?? []),
    usedRulesJson: JSON.stringify(result.usedRules),
    plannerCalls: result.plannerCalls,
  };
}

/** Whether a finished fill may go straight to Submit, or needs the person to look first. */
function reviewReasons(
  row: AttemptRow,
  target: ApplyTarget,
  result: {
    reviewReasons: ApplicationReviewReason[];
    usedRules: { trusted: boolean }[];
    fingerprint: string | null;
  },
): ApplicationReviewReason[] {
  const reasons = new Set<ApplicationReviewReason>([
    ...result.reviewReasons,
    ...parseJson<ApplicationReviewReason[]>(row.reviewReasonsJson, []).filter(
      (reason) => reason === "drift" || reason === "always_review",
    ),
  ]);
  // The person asked to review every application.
  if (getApplicationPreferences().alwaysReview) reasons.add("always_review");
  const recipe = result.fingerprint
    ? recipeVersionFor(target.platform, target.host, result.fingerprint)
    : null;
  // The first time this person applies through a form, they check it once even if its rules are trusted.
  if (
    result.usedRules.some((rule) => rule.trusted) &&
    recipe &&
    !hasConfirmedAttemptWithRecipe(recipe.id)
  )
    reasons.add("first_use_of_form");
  return [...reasons];
}

async function storeScreenshot(
  row: AttemptRow,
  base64: string | undefined,
): Promise<string | null> {
  if (!base64) return null;
  const key = screenshotKey(row);
  await getBlobStore().put(key, Buffer.from(base64, "base64"), { contentType: "image/png" });
  return key;
}

async function fillAttempt(attemptId: string): Promise<void> {
  const row = requireAttempt(attemptId);
  const job = await loadJob(row);
  const requestId = getRequestContext()?.requestId;
  const runner = await getApplyRunner();
  if (!runner) {
    traceAttempt(row, "browser_unavailable");
    settle(row, "failed", {
      errorCode: "browser_unavailable",
      errorMessage: "The application browser is not available on this server.",
    });
    return;
  }
  const savedTarget = detectApplyTarget(row.applyUrl);
  if (savedTarget) traceAttempt(row, "saved_form_reused");
  const target =
    savedTarget ??
    (await resolveApplyTarget(job, runner, requestId, (code) => traceAttempt(row, code)));
  if (!target) {
    traceAttempt(row, "form_not_found");
    settle(row, "failed", {
      errorCode: "unsupported_platform",
      errorMessage:
        "We couldn't identify a matching supported application form. Find the posting on the company's careers site and apply there.",
    });
    return;
  }
  if (getApplicationAttemptRow(row.id)?.status !== "running") return;
  traceAttempt(row, "form_found");
  updateApplicationAttempt(row.id, { platform: target.platform, applyUrl: target.applyUrl });

  traceAttempt(row, "preparing_application");
  const { values, llm, generation } = await gatherValues(job);
  if (getApplicationAttemptRow(row.id)?.status !== "running") return;
  traceAttempt(row, "filling_form");
  const outcome = await runner.run(
    {
      mode: "fill",
      platform: target.platform,
      entryUrl: target.applyUrl,
      recipes: loadRecipeBundle(target.platform, target.host),
      values,
      llm,
      generation,
    },
    { signal: AbortSignal.timeout(FILL_TIMEOUT_MS), routeKey: row.id, requestId },
  );
  if (outcome.kind !== "ok") {
    traceAttempt(row, outcome.kind === "unavailable" ? "browser_unavailable" : "form_fill_failed");
    settle(row, "failed", {
      errorCode: outcome.kind === "unavailable" ? "browser_unavailable" : "run_failed",
      errorMessage: outcome.message,
    });
    return;
  }
  const parsed = applyRunResponseSchema.safeParse(outcome.response);
  if (!parsed.success) {
    traceAttempt(row, "form_fill_failed");
    settle(row, "failed", {
      errorCode: "invalid_response",
      errorMessage: "The application browser sent an unreadable answer.",
    });
    return;
  }
  const { result, screenshotBase64, usage } = parsed.data;
  appendApplicationAttemptSteps(row.id, ["running"], result.trace);
  // The browser has no account, so it reports the AI calls it made and they are recorded here.
  for (const entry of usage ?? []) await recordGeminiResponse(entry);
  const fresh = requireAttempt(row.id);
  if (fresh.status !== "running") return; // cancelled while the browser worked

  // What the run learned becomes candidate rules, never trusted ones.
  const recipe =
    result.fingerprint && result.patch
      ? saveLearnedPatch({
          platform: target.platform,
          host: target.host,
          fingerprint: result.fingerprint,
          patch: result.patch,
          tenantId: getActiveTenantId(),
        })
      : result.fingerprint
        ? recipeVersionFor(target.platform, target.host, result.fingerprint)
        : null;
  const base: AttemptUpdate = {
    ...toResultUpdate(result),
    recipeId: recipe?.id ?? null,
    recipeVersion: recipe?.version ?? null,
    errorCode: null,
    errorMessage: null,
  };
  const shot = await storeScreenshot(fresh, screenshotBase64).catch(() => null);
  if (shot) base.screenshotKey = shot;

  switch (result.status) {
    case "ready": {
      traceAttempt(fresh, "form_ready");
      const reasons = reviewReasons(fresh, target, result);
      if (reasons.length) {
        settle(
          fresh,
          "awaiting_approval",
          { ...base, reviewReasonsJson: JSON.stringify(reasons) },
          ["running"],
        );
        return;
      }
      // Nothing new or model-written: this form is known and every value came from saved facts.
      updateApplicationAttempt(row.id, { ...base, reviewReasonsJson: "[]" });
      await startSubmit(requireAttempt(row.id), ["running"], {});
      return;
    }
    case "needs_input":
      traceAttempt(fresh, "form_needs_answers");
      settle(fresh, "needs_input", base, ["running"]);
      return;
    case "needs_user_action":
      traceAttempt(fresh, "form_needs_user");
      settle(
        fresh,
        "needs_user_action",
        {
          ...base,
          errorCode: "needs_user_action",
          errorMessage: `The site needs you: ${(result.blockers ?? ["a check"]).join(", ")}. Finish on the company's site.`,
        },
        ["running"],
      );
      return;
    default:
      traceAttempt(fresh, FILL_FAILURE_TRACE.get(result.reasonCode ?? "") ?? "form_fill_failed");
      if (result.reasonCode === "fill_failed" && result.fingerprint)
        recordAttemptOutcome({
          platform: target.platform,
          host: target.host,
          fingerprint: result.fingerprint,
          used: result.usedRules,
          confirmed: false,
          tenantId: getActiveTenantId(),
        });
      settle(
        fresh,
        "failed",
        {
          ...base,
          errorCode: result.reasonCode ?? "failed",
          errorMessage: "The form could not be filled. Apply on the company's site.",
        },
        ["running"],
      );
  }
}

/**
 * Write the submit checkpoint, then ask the browser to submit. Callers only reach this from
 * `running` (a run that needs no review) or `awaiting_approval` (after the person approved).
 */
async function startSubmit(
  row: AttemptRow,
  from: ApplicationAttemptStatus[],
  approved: Record<string, string>,
): Promise<void> {
  const moved = transitionApplicationAttempt(row.id, from, {
    status: "submitting",
    submitStartedAt: now(),
    approvedJson: JSON.stringify(approved),
  });
  if (!moved) return;
  await submitAttempt(row.id);
}

async function submitAttempt(attemptId: string): Promise<void> {
  const row = requireAttempt(attemptId);
  const job = await loadJob(row);
  const requestId = getRequestContext()?.requestId;
  const target = row.applyUrl ? detectApplyTarget(row.applyUrl) : null;
  const runner = await getApplyRunner();
  if (!runner || !target || !row.formFingerprint) {
    traceAttempt(row, !runner ? "browser_unavailable" : "submission_failed");
    // Nothing was sent: the checkpoint was written but the browser was never asked.
    settle(
      row,
      "failed",
      { errorCode: "submit_not_possible", errorMessage: "The application could not be submitted." },
      ["submitting"],
    );
    return;
  }
  traceAttempt(row, "submitting_form");
  const { values, generation } = await gatherValues(job);
  const outcome = await runner
    .run(
      {
        mode: "submit",
        platform: target.platform,
        entryUrl: target.applyUrl,
        recipes: loadRecipeBundle(target.platform, target.host),
        values,
        llm: null,
        generation,
        expectedFingerprint: row.formFingerprint,
        approved: parseJson<Record<string, string>>(row.approvedJson, {}),
      },
      { signal: AbortSignal.timeout(SUBMIT_TIMEOUT_MS), routeKey: row.id, requestId },
    )
    .catch(() => null);

  const unknown = {
    errorCode: "outcome_unknown",
    errorMessage:
      "We could not confirm that the site received your application. Check your email before trying again.",
    submittedAt: now(),
  };
  // No answer, or an answer that cannot be read, after the checkpoint: it may have been sent.
  if (!outcome) return void settle(row, "submitted_unverified", unknown, ["submitting"]);
  if (outcome.kind === "unavailable" && outcome.notStarted) {
    traceAttempt(row, "browser_unavailable");
    // The browser never took the request, so nothing was sent and the person can try again.
    settle(
      row,
      "awaiting_approval",
      { submitStartedAt: null, errorCode: "browser_unavailable", errorMessage: outcome.message },
      ["submitting"],
    );
    return;
  }
  if (outcome.kind !== "ok")
    return void settle(row, "submitted_unverified", unknown, ["submitting"]);
  const parsed = applyRunResponseSchema.safeParse(outcome.response);
  if (!parsed.success) return void settle(row, "submitted_unverified", unknown, ["submitting"]);
  const { result } = parsed.data;

  if (result.reasonCode === "validation_error" && result.status !== "confirmed") {
    traceAttempt(row, "form_validation_failed");
    const labels = (result.validationErrors ?? [])
      .slice(0, 5)
      .map((field) => field.label.slice(0, 100));
    const fields = labels.length ? ` (${labels.join(", ")})` : "";
    return void settle(
      row,
      "submitted_unverified",
      {
        ...unknown,
        errorCode: "validation_error",
        errorMessage: `The site showed a field error${fields}. Check your email before trying again.`,
      },
      ["submitting"],
    );
  }

  const used = result.usedRules;
  switch (result.status) {
    case "confirmed": {
      const confirmedAt = now();
      const moved = settle(
        row,
        "confirmed",
        { confirmedAt, submittedAt: confirmedAt, errorCode: null, errorMessage: null },
        ["submitting", "submitted_unverified"],
      );
      if (!moved) return;
      transitionStage(job.id, "applied");
      if (result.fingerprint)
        recordAttemptOutcome({
          platform: target.platform,
          host: target.host,
          fingerprint: result.fingerprint,
          used,
          confirmed: true,
          tenantId: getActiveTenantId(),
        });
      return;
    }
    case "drifted": {
      traceAttempt(row, "form_changed");
      // The form changed since the person approved it, and nothing was sent: fill it again and
      // bring the difference back for review.
      const reasons = new Set(parseJson<ApplicationReviewReason[]>(row.reviewReasonsJson, []));
      reasons.add("drift");
      settle(
        row,
        "running",
        {
          submitStartedAt: null,
          approvedJson: null,
          reviewReasonsJson: JSON.stringify([...reasons]),
          errorCode: null,
          errorMessage: null,
        },
        ["submitting"],
      );
      await fillAttempt(row.id);
      return;
    }
    case "needs_user_action":
      traceAttempt(row, "form_needs_user");
      settle(
        row,
        "needs_user_action",
        {
          blockersJson: JSON.stringify(result.blockers ?? []),
          errorCode: "needs_user_action",
          errorMessage:
            "The site asked for a check after you approved. Finish on the company's site; it may not have been sent.",
        },
        ["submitting"],
      );
      return;
    case "failed":
      traceAttempt(row, "submission_failed");
      settle(
        row,
        "failed",
        {
          errorCode: result.reasonCode ?? "failed",
          errorMessage:
            "The site did not accept the application. Nothing was sent. Apply on the company's site.",
        },
        ["submitting"],
      );
      return;
    default:
      settle(
        row,
        "submitted_unverified",
        { ...unknown, errorCode: result.reasonCode ?? unknown.errorCode },
        ["submitting"],
      );
  }
}

// ---- Entry points used by the API ----

/** Nothing an agent started is submitted until the person has seen it. */
function requireReviewForAgents(attemptId: string): void {
  if (!getRequestContext()?.viaAgent) return;
  const row = requireAttempt(attemptId);
  const reasons = new Set(parseJson<ApplicationReviewReason[]>(row.reviewReasonsJson, []));
  reasons.add("always_review");
  updateApplicationAttempt(attemptId, { reviewReasonsJson: JSON.stringify([...reasons]) });
}

/** The first fill of an application, which is charged unless there was no browser to run it. */
async function chargedFill(attemptId: string, reservationId: string | undefined): Promise<void> {
  try {
    await fillAttempt(attemptId);
  } finally {
    if (reservationId) {
      const row = getApplicationAttemptRow(attemptId);
      const neverRan = row?.status === "failed" && row.errorCode === "browser_unavailable";
      await settleHostedUsageReservation({ reservationId, usedUnits: neverRan ? 0 : 1 });
    }
  }
}

export async function startApplication(jobId: string): Promise<ApplicationAttempt> {
  const job = await jobsRepo.getJobById(jobId);
  if (!job) throw notFound("Job not found");
  if (job.status !== "ready" && job.status !== "discovered")
    throw conflict(`This job is already ${job.status.replace("_", " ")}.`);
  if (!(await storedJobPdfExists(jobId)))
    throw unprocessableEntity("Generate a resume for this job before applying.");
  if (findOpenApplicationAttempt(jobId))
    throw conflict("An application is already in progress for this job.");
  const since = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
  if (countApplicationAttemptsSince(since) >= DAILY_ATTEMPT_LIMIT)
    throw tooManyRequests("Daily application limit reached. Try again tomorrow.");

  const reservationId = (await reserveHostedUsage({ action: "application" })).reservation?.id;
  // Another request may have started this application while the credit was being reserved.
  if (findOpenApplicationAttempt(jobId)) {
    if (reservationId) await settleHostedUsageReservation({ reservationId, usedUnits: 0 });
    throw conflict("An application is already in progress for this job.");
  }
  const row = createApplicationAttempt(jobId);
  requireReviewForAgents(row.id);
  transitionApplicationAttempt(row.id, ["queued"], { status: "running" });
  inBackground(row, () => chargedFill(row.id, reservationId));
  return toApplicationAttempt(requireAttempt(row.id));
}

/** Latest attempt for a job. A run whose process was lost is settled here, not left spinning. */
export function getLatestApplication(jobId: string): ApplicationAttempt | null {
  const row = getLatestApplicationAttemptRow(jobId);
  if (!row) return null;
  const stale = Date.now() - parseTime(row.updatedAt) > STALE_RUN_MS;
  if (stale && (row.status === "queued" || row.status === "running")) {
    settle(row, "failed", {
      errorCode: "interrupted",
      errorMessage: "The application was interrupted. Try again.",
    });
  } else if (stale && row.status === "submitting") {
    settle(row, "submitted_unverified", {
      errorCode: "interrupted",
      errorMessage: "We lost contact with the browser. Check your email to see if it went through.",
      submittedAt: now(),
    });
  }
  return toApplicationAttempt(requireAttempt(row.id));
}

/** The person answered the missing questions: save them for every later application and rerun. */
export async function answerMissingFields(
  attemptId: string,
  answers: ApplicationAnswerInput[],
): Promise<ApplicationAttempt> {
  const row = requireAttempt(attemptId);
  if (row.status !== "needs_input") throw conflict("This application is not waiting for answers.");
  const missing = new Set(
    parseJson<{ questionKey: string }[]>(row.missingFieldsJson, []).map(
      (field) => field.questionKey,
    ),
  );
  const unknown = answers.find((answer) => !missing.has(answer.questionKey));
  if (unknown) throw unprocessableEntity("That question is not part of this application.");
  if (
    getJobOpsAppConfig().capabilities.quotas &&
    countApplicationAttemptFills(row.id) >= MAX_CHARGED_FILLS
  )
    throw conflict(
      "This form has been filled too many times. Finish it on the company's site, or cancel and start again.",
    );
  // Answers that came through an agent are shown to the person again before each later use.
  saveApplicationAnswers(
    getRequestContext()?.viaAgent
      ? answers.map((answer) => ({ ...answer, askEveryTime: true }))
      : answers,
  );
  requireReviewForAgents(row.id);
  if (
    !transitionApplicationAttempt(row.id, ["needs_input"], {
      status: "running",
      errorCode: null,
      errorMessage: null,
    })
  )
    throw conflict("This application is not waiting for answers.");
  inBackground(row, () => fillAttempt(row.id));
  return toApplicationAttempt(requireAttempt(row.id));
}

/**
 * The person reviewed every answer and approved. `edits` replaces text answers they changed;
 * answers written by the model are submitted exactly as shown.
 */
export async function approveApplication(
  attemptId: string,
  edits: Record<string, string> = {},
): Promise<ApplicationAttempt> {
  const row = requireAttempt(attemptId);
  if (row.status !== "awaiting_approval")
    throw conflict("This application is not waiting for approval.");
  const answers = parseJson<ApplicationAnswerEntry[]>(row.answersJson, []);
  const known = new Map(answers.map((answer) => [answer.fieldKey, answer]));
  for (const [key, value] of Object.entries(edits)) {
    const answer = known.get(key);
    // Uploads cannot be edited, except text the assistant wrote and uploaded as a file.
    if (!answer || (answer.control === "file" && !answer.generated))
      throw unprocessableEntity("That answer cannot be edited.");
    if (value.length > 4000) throw unprocessableEntity("That answer is too long.");
  }
  const approved: Record<string, string> = {};
  for (const answer of answers) {
    if (answer.control === "file" && !answer.generated) continue;
    const edited = edits[answer.fieldKey];
    if (edited !== undefined) approved[answer.fieldKey] = edited;
    else if (answer.generated) approved[answer.fieldKey] = answer.display;
  }
  const edited = answers.map((answer) =>
    edits[answer.fieldKey] !== undefined ? { ...answer, display: edits[answer.fieldKey] } : answer,
  );
  updateApplicationAttempt(row.id, { answersJson: JSON.stringify(edited) });
  const moved = transitionApplicationAttempt(row.id, ["awaiting_approval"], {
    status: "submitting",
    submitStartedAt: now(),
    approvedJson: JSON.stringify(approved),
  });
  if (!moved) throw conflict("This application is not waiting for approval.");
  inBackground(row, () => submitAttempt(row.id));
  return toApplicationAttempt(requireAttempt(row.id));
}

export async function cancelApplication(attemptId: string): Promise<ApplicationAttempt> {
  const row = requireAttempt(attemptId);
  const moved = settle(row, "cancelled", {}, [
    "queued",
    "running",
    "needs_input",
    "needs_user_action",
    "awaiting_approval",
  ]);
  if (!moved) throw conflict("This application can no longer be cancelled.");
  return toApplicationAttempt(requireAttempt(row.id));
}

export async function readApplicationScreenshot(attemptId: string): Promise<Uint8Array | null> {
  const row = requireAttempt(attemptId);
  if (!row.screenshotKey) return null;
  const object = await getBlobStore().get(row.screenshotKey);
  return object?.body ?? null;
}
