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
