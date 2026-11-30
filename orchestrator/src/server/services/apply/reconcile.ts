import { detectApplyTarget } from "@server/apply/platforms";
import {
  getLatestApplicationAttemptRow,
  traceApplicationAttempt,
  transitionApplicationAttempt,
} from "@server/repositories/application-attempts";
import { recordAttemptOutcome } from "@server/repositories/apply-recipes";

/** An email this much older than the submission cannot be its confirmation. */
const CLOCK_SKEW_MS = 5 * 60_000;

/**
 * An application whose outcome was unknown (`submitted_unverified`) is settled by the site's own
 * confirmation email. The Gmail sync calls this when it links an application-confirmation email to
 * a job. A confirmed submission counts toward promoting the rules it used, exactly like one
 * confirmed on the page. Returns whether an attempt was settled.
 */
export function reconcileApplicationFromEmail(jobId: string, receivedAtMs: number): boolean {
  const row = getLatestApplicationAttemptRow(jobId);
  if (!row || row.status !== "submitted_unverified") return false;
  const submittedAt = row.submittedAt ? Date.parse(row.submittedAt) : Number.NaN;
  if (Number.isFinite(submittedAt) && receivedAtMs < submittedAt - CLOCK_SKEW_MS) return false;

  const moved = transitionApplicationAttempt(row.id, ["submitted_unverified"], {
    status: "confirmed",
    confirmedAt: new Date().toISOString(),
    errorCode: null,
    errorMessage: null,
  });
  if (!moved) return false;
  traceApplicationAttempt({ id: row.id, status: "confirmed" }, "submission_confirmed");

  const target = row.applyUrl ? detectApplyTarget(row.applyUrl) : null;
  if (target && row.formFingerprint) {
    let used: Parameters<typeof recordAttemptOutcome>[0]["used"] = [];
    try {
      used = JSON.parse(row.usedRulesJson);
    } catch {
      // Evidence is optional; the attempt is settled either way.
    }
    recordAttemptOutcome({
      platform: target.platform,
      host: target.host,
      fingerprint: row.formFingerprint,
      used,
      confirmed: true,
      tenantId: row.tenantId,
    });
  }
  return true;
}
