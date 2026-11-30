/**
 * Automated applications: what the API returns and what the client renders. See
 * `docs/auto-apply-design-plan.md`.
 */

export const APPLICATION_ATTEMPT_STATUSES = [
  "queued", // accepted, waiting for a browser
  "running", // filling the form
  "needs_input", // required values are missing; the user answers and the attempt reruns
  "needs_user_action", // CAPTCHA, login or MFA: only the user can continue
  "awaiting_approval", // filled; the user reviews every answer before anything is sent
  "submitting", // the submit checkpoint was written; never retried automatically
  "confirmed", // the application is confirmed received
  "submitted_unverified", // clicked Submit, outcome unknown: check email
  "failed",
  "cancelled",
] as const;
export type ApplicationAttemptStatus = (typeof APPLICATION_ATTEMPT_STATUSES)[number];

export type ApplicationFieldControl =
  | "text"
  | "email"
  | "tel"
  | "url"
  | "textarea"
  | "select"
  | "combobox"
  | "radio"
  | "checkbox"
  | "file"
  | "date";

export interface ApplicationMissingField {
  fieldKey: string;
  questionKey: string;
  label: string;
  control: ApplicationFieldControl;
  options?: string[];
  required: boolean;
  reason: "no_value" | "no_option" | "no_document" | "no_source";
}

export interface ApplicationAnswerEntry {
  fieldKey: string;
  questionKey: string;
  label: string;
  control: ApplicationFieldControl;
  /** What was entered (a file name for uploads). */
  display: string;
  sourceKind: "profile" | "answer" | "document" | "generated" | "constant";
  generated: boolean;
  askEvery: boolean;
  /** Whether the rule behind this answer is already trusted (shared recipe) or newly learned. */
  origin: "trusted" | "candidate" | "planner";
}

export type ApplicationReviewReason =
  | "planner"
  | "candidate_rule"
  | "generated"
  | "ask_every_time"
  | "drift"
  | "first_use_of_form"
  | "always_review";

/** Fixed events for the attempt history. The trace carries no URLs or applicant values. */
export const APPLICATION_TRACE_CODES = [
  "direct_form_found",
  "direct_form_missing",
  "saved_form_reused",
  "employer_links_found",
  "employer_links_missing",
  "employer_lookup_unavailable",
  "employer_lookup_skipped",
  "posting_links_found",
  "posting_links_missing",
  "posting_lookup_unavailable",
  "posting_lookup_skipped",
  "greenhouse_match_found",
  "greenhouse_match_missing",
  "greenhouse_lookup_unavailable",
  "multiple_matches",
  "form_found",
  "form_not_found",
  "browser_unavailable",
  "preparing_application",
  "filling_form",
  "advance",
  "missing",
  "error",
  "form_ready",
  "form_needs_answers",
  "form_needs_user",
  "form_fill_failed",
  "form_next_control_missing",
  "form_validation_failed",
  "form_page_limit_reached",
  "attempt_interrupted",
  "submitting_form",
  "form_changed",
  "submission_failed",
  "submission_confirmed",
  "submission_unverified",
] as const;

export interface ApplicationTraceEntry {
  seq: number;
  code: (typeof APPLICATION_TRACE_CODES)[number];
  /** Zero-based page of the form, when the browser reported a page-specific action. */
  stepIndex?: number;
}

export interface ApplicationAttempt {
  id: string;
  jobId: string;
  status: ApplicationAttemptStatus;
  platform: string | null;
  applyUrl: string | null;
  reviewReasons: ApplicationReviewReason[];
  missingFields: ApplicationMissingField[];
  answers: ApplicationAnswerEntry[];
  skippedFields: { fieldKey: string; label: string }[];
  blockers: string[];
  errorCode: string | null;
  errorMessage: string | null;
  trace: ApplicationTraceEntry[];
  hasScreenshot: boolean;
  createdAt: string;
  updatedAt: string;
  submittedAt: string | null;
  confirmedAt: string | null;
}

/** One saved answer in the per-user answer bank. */
export interface ApplicationSavedAnswer {
  questionKey: string;
  label: string;
  control: ApplicationFieldControl;
  options: string[];
  answer: string;
  askEveryTime: boolean;
  updatedAt: string;
}

export interface ApplicationAnswerInput {
  questionKey: string;
  label: string;
  control: ApplicationFieldControl;
  options?: string[];
  answer: string;
  askEveryTime?: boolean;
}

export interface ApplicationPreferences {
  /** Stop for review before every application, even when the form is fully trusted. */
  alwaysReview: boolean;
}
