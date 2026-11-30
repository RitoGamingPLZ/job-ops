import type {
  ApplicationAnswerEntry,
  ApplicationAttempt,
  ApplicationMissingField,
  ApplicationReviewReason,
  ApplicationTraceEntry,
  Job,
} from "@shared/types";
import { isTargeted } from "@shared/types.js";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, ExternalLink, Loader2, Send, TriangleAlert } from "lucide-react";
import React from "react";
import { toast } from "sonner";
import * as api from "@/client/api";
import { invalidateJobData } from "@/client/hooks/queries/invalidate";
import { showErrorToast } from "@/client/lib/error-toast";
import { queryKeys } from "@/client/lib/queryKeys";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

const ACTIVE = new Set(["queued", "running", "submitting"]);

const REVIEW_REASON_TEXT: Record<ApplicationReviewReason, string> = {
  planner: "The assistant filled in fields it had not seen on this form before.",
  candidate_rule: "Some fields use rules that are still being verified.",
  generated: "Some answers were written for you.",
  ask_every_time: "You asked to confirm some answers every time.",
  drift: "The form changed after you looked at it.",
  first_use_of_form: "This is your first application through this form.",
  always_review: "You asked to review every application.",
};

const BLOCKER_TEXT: Record<string, string> = {
  captcha: "a CAPTCHA",
  login: "a sign-in",
  mfa: "a verification code",
};

const TRACE_TEXT: Record<ApplicationTraceEntry["code"], string> = {
  direct_form_found: "Found a supported form in the saved job links.",
  direct_form_missing: "The saved job links did not point directly to a supported form.",
  saved_form_reused: "Reused the form found earlier in this attempt.",
  employer_links_found: "Found application or board links on the employer’s site.",
  employer_links_missing: "Found no supported application or board link on the employer’s site.",
  employer_lookup_unavailable: "Could not complete the employer site lookup.",
  employer_lookup_skipped: "Skipped the employer site lookup because no HTTPS link was available.",
  posting_links_found: "Found application or board links on the saved posting.",
  posting_links_missing: "Found no supported application or board link on the saved posting.",
  posting_lookup_unavailable: "Could not complete the saved posting lookup.",
  posting_lookup_skipped: "No additional posting links to check.",
  greenhouse_match_found: "Matched the job to a Greenhouse posting.",
  greenhouse_match_missing: "No Greenhouse posting matched the job details.",
  greenhouse_lookup_unavailable: "Could not complete the Greenhouse board lookup.",
  multiple_matches: "Found multiple possible forms and could not choose one safely.",
  form_found: "Identified the application form.",
  form_not_found: "Stopped at form discovery. No matching form was selected.",
  browser_unavailable: "The application browser was unavailable.",
  preparing_application: "Preparing the resume and saved answers.",
  filling_form: "Started filling the form.",
  advance: "Continued to the next page.",
  missing: "A required field was missing an answer.",
  error: "An action failed on this page.",
  form_ready: "The form was filled.",
  form_needs_answers: "Paused for required answers.",
  form_needs_user: "Paused for a check on the company’s site.",
  form_fill_failed: "Could not finish filling the form.",
  form_next_control_missing: "Could not find the form’s Next or Submit button.",
  form_validation_failed: "The site reported a field validation error.",
  form_page_limit_reached: "Stopped after reaching the form page limit.",
  attempt_interrupted: "The attempt was interrupted.",
  submitting_form: "Started the submission step.",
  form_changed: "The form changed and needs another review.",
  submission_failed: "Could not submit the application.",
  submission_confirmed: "The site confirmed receipt.",
  submission_unverified: "The site did not confirm receipt.",
};

const selectClass =
  "h-9 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring";

type ApplyPanelProps = {
  job: Pick<Job, "id" | "status" | "readyAt">;
  beforeStart?: () => Promise<boolean>;
};

export function ApplyButton({
  job,
  beforeStart,
  disabled,
}: ApplyPanelProps & { disabled?: boolean }) {
  if (job.status !== "ready" && !isTargeted(job)) return null;
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button size="sm" variant="outline" disabled={disabled || job.status === "processing"}>
          Apply
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogTitle>Job application</DialogTitle>
        <ApplyPanel job={job} beforeStart={beforeStart} />
      </DialogContent>
    </Dialog>
  );
}

export const ApplyPanel: React.FC<ApplyPanelProps> = ({ job, beforeStart }) => {
  const queryClient = useQueryClient();
  const latestKey = queryKeys.apply.latest(job.id);
  const latestQuery = useQuery({
    queryKey: latestKey,
    queryFn: () => api.getLatestApplication(job.id),
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status && ACTIVE.has(status) ? 2500 : false;
    },
  });
  const attempt = latestQuery.data ?? null;

  // A confirmed application changes the job itself (it is now applied).
  const lastStatus = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (attempt?.status === "confirmed" && lastStatus.current !== "confirmed")
      void invalidateJobData(queryClient, job.id);
    lastStatus.current = attempt?.status ?? null;
  }, [attempt?.status, job.id, queryClient]);

  const refresh = (next: ApplicationAttempt | null) => queryClient.setQueryData(latestKey, next);
  const start = useMutation({
    mutationFn: async () => {
      if (beforeStart && !(await beforeStart()))
        throw new Error("Save your resume edits before applying.");
      let current = await api.getJob(job.id);
      if (
        current.status === "discovered" &&
        isTargeted(current) &&
        current.pdfFreshness === "missing"
      ) {
        current = await api.processJob(job.id);
        await invalidateJobData(queryClient, job.id);
        if (current.status === "processing") {
          toast.info("Preparing your resume. Click Apply again when it is ready.");
          return null;
        }
      }
      if (
        current.status === "processing" ||
        current.pdfRegenerating ||
        current.pdfFreshness === "regenerating"
      )
        throw new Error("Your resume is being prepared. Try again when it is ready.");
      if (
        current.status === "ready" &&
        (current.pdfFreshness === "missing" || current.pdfFreshness === "stale")
      )
        await api.generateJobPdf(job.id);
      return api.startApplication(job.id);
    },
    onSuccess: refresh,
    onError: (error) => showErrorToast(error, "Could not start the application"),
  });

  const open =
    attempt &&
    !["confirmed", "submitted_unverified", "failed", "cancelled"].includes(attempt.status);
  const canStart =
    (job.status === "ready" || (job.status === "discovered" && isTargeted(job))) && !open;
  if (!attempt && !canStart) return null;

  return (
    <article className="rounded-xl border border-border/50 bg-card/75 p-4" aria-label="Apply">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2 text-sm font-semibold">
          <Send className="h-4 w-4 text-primary" />
          Apply for me
        </div>
        {attempt && <StatusBadge status={attempt.status} />}
      </div>

      {!attempt || !open ? (
        <>
          {attempt && <Outcome attempt={attempt} />}
          {canStart && (
            <div className="mt-3 space-y-2">
              <p className="text-sm text-muted-foreground">
                Fills this job&apos;s application form with your resume and saved answers. New forms
                stop for your review before anything is sent.
              </p>
              <Button
                size="sm"
                disabled={start.isPending || latestQuery.isPending || latestQuery.isError}
                onClick={() => start.mutate()}
              >
                {start.isPending && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                {attempt ? "Try again" : "Apply"}
              </Button>
            </div>
          )}
        </>
      ) : (
        <ActiveAttempt attempt={attempt} onChange={refresh} />
      )}
      {attempt && <ApplicationHistory key={attempt.id} trace={attempt.trace ?? []} />}
    </article>
  );
};

function ApplicationHistory({ trace }: { trace: ApplicationTraceEntry[] }) {
  if (!trace.length) return null;
  return (
    <details className="mt-3 rounded-md border border-border/60 p-2 text-sm">
      <summary className="cursor-pointer font-medium">Application history</summary>
      <ol className="mt-2 max-h-48 list-decimal space-y-1 overflow-y-auto pl-6 text-muted-foreground">
        {trace.map(({ seq, code, stepIndex }) => (
          <li key={seq}>
            {stepIndex !== undefined && (
              <span className="mr-2 font-medium">Page {stepIndex + 1}</span>
            )}
            {TRACE_TEXT[code]}
          </li>
        ))}
      </ol>
    </details>
  );
}

function StatusBadge({ status }: { status: ApplicationAttempt["status"] }) {
  const labels: Record<ApplicationAttempt["status"], string> = {
    queued: "Starting",
    running: "Filling",
    needs_input: "Needs answers",
    needs_user_action: "Needs you",
    awaiting_approval: "Review",
    submitting: "Submitting",
    confirmed: "Submitted",
    submitted_unverified: "Check email",
    failed: "Failed",
    cancelled: "Cancelled",
  };
  return (
    <Badge variant={status === "confirmed" ? "default" : "secondary"} className="text-[10px]">
      {labels[status]}
    </Badge>
  );
}

function Outcome({ attempt }: { attempt: ApplicationAttempt }) {
  if (attempt.status === "confirmed")
    return (
      <p className="mt-3 flex items-center gap-2 text-sm">
        <CheckCircle2 className="h-4 w-4 text-green-600" />
        Application received by the site.
      </p>
    );
  if (attempt.status === "submitted_unverified" || attempt.status === "failed")
    return (
      <p className="mt-3 flex items-start gap-2 text-sm text-muted-foreground">
        <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
        {attempt.errorMessage ?? "The application did not finish."}
      </p>
    );
  return null;
}

function ActiveAttempt({
  attempt,
  onChange,
}: {
  attempt: ApplicationAttempt;
  onChange: (next: ApplicationAttempt | null) => void;
}) {
  const cancel = useMutation({
    mutationFn: () => api.cancelApplication(attempt.id),
    onSuccess: onChange,
    onError: (error) => showErrorToast(error, "Could not cancel"),
  });
  const cancelButton = (
    <Button size="sm" variant="ghost" disabled={cancel.isPending} onClick={() => cancel.mutate()}>
      Cancel
    </Button>
  );

  if (ACTIVE.has(attempt.status))
    return (
      <div className="mt-3 flex items-center justify-between gap-3 text-sm text-muted-foreground">
        <span className="flex items-center gap-2">
          <Loader2 className="h-4 w-4 animate-spin" />
          {attempt.status === "submitting"
            ? "Submitting your application…"
            : "Filling in the form…"}
        </span>
        {attempt.status !== "submitting" && cancelButton}
      </div>
    );

  if (attempt.status === "needs_input")
    return <MissingAnswers attempt={attempt} onChange={onChange} cancel={cancelButton} />;

  if (attempt.status === "needs_user_action")
    return (
      <div className="mt-3 space-y-2 text-sm">
        <p className="flex items-start gap-2 text-muted-foreground">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
          The site needs{" "}
          {attempt.blockers.map((blocker) => BLOCKER_TEXT[blocker] ?? blocker).join(" and ") ||
            "you"}
          , which only you can complete. Finish on the company&apos;s site.
        </p>
        <div className="flex gap-2">
          {attempt.applyUrl && (
            <Button asChild size="sm" variant="outline">
              <a href={attempt.applyUrl} target="_blank" rel="noopener noreferrer">
                Open application <ExternalLink className="ml-1.5 h-3.5 w-3.5" />
              </a>
            </Button>
          )}
          {cancelButton}
        </div>
      </div>
    );

  return <Review attempt={attempt} onChange={onChange} cancel={cancelButton} />;
}

function MissingAnswers({
  attempt,
  onChange,
  cancel,
}: {
  attempt: ApplicationAttempt;
  onChange: (next: ApplicationAttempt | null) => void;
  cancel: React.ReactNode;
}) {
  const [values, setValues] = React.useState<Record<string, string>>({});
  const [askEvery, setAskEvery] = React.useState<Record<string, boolean>>({});
  const save = useMutation({
    mutationFn: () =>
      api.answerApplication(
        attempt.id,
        attempt.missingFields
          .filter((field) => values[field.questionKey]?.trim())
          .map((field) => ({
            questionKey: field.questionKey,
            label: field.label,
            control: field.control,
            options: field.options,
            answer: values[field.questionKey].trim(),
            askEveryTime: askEvery[field.questionKey] ?? false,
          })),
      ),
    onSuccess: onChange,
    onError: (error) => showErrorToast(error, "Could not save your answers"),
  });
  const complete = attempt.missingFields.every((field) => values[field.questionKey]?.trim());

  return (
    <div className="mt-3 space-y-3">
      <p className="text-sm text-muted-foreground">
        The form asks for a few things we do not have yet. Your answers are saved and reused on your
        next applications.
      </p>
      {attempt.missingFields.map((field) => (
        <MissingFieldInput
          key={field.questionKey}
          field={field}
          value={values[field.questionKey] ?? ""}
          onChange={(value) => setValues((current) => ({ ...current, [field.questionKey]: value }))}
          askEvery={askEvery[field.questionKey] ?? false}
          onAskEvery={(value) =>
            setAskEvery((current) => ({ ...current, [field.questionKey]: value }))
          }
        />
      ))}
      <div className="flex items-center gap-2">
        <Button size="sm" disabled={!complete || save.isPending} onClick={() => save.mutate()}>
          {save.isPending && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
          Save and continue
        </Button>
        {cancel}
      </div>
    </div>
  );
}

function MissingFieldInput({
  field,
  value,
  onChange,
  askEvery,
  onAskEvery,
}: {
  field: ApplicationMissingField;
  value: string;
  onChange: (value: string) => void;
  askEvery: boolean;
  onAskEvery: (value: boolean) => void;
}) {
  const id = `apply-${field.questionKey}`;
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="text-sm font-medium">
        {field.label}
      </label>
      {field.options?.length ? (
        <select
          id={id}
          className={selectClass}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="">Choose…</option>
          {field.options.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      ) : field.control === "textarea" ? (
        <textarea
          id={id}
          rows={4}
          className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      ) : field.control === "file" ? (
        <p className="text-sm text-muted-foreground">
          This form wants a file we could not attach. Finish this one on the company&apos;s site.
        </p>
      ) : (
        <Input id={id} value={value} onChange={(event) => onChange(event.target.value)} />
      )}
      <label className="flex items-center gap-2 text-xs text-muted-foreground">
        <input
          type="checkbox"
          checked={askEvery}
          onChange={(event) => onAskEvery(event.target.checked)}
        />
        Ask me every time (do not fill this in on its own)
      </label>
    </div>
  );
}

function Review({
  attempt,
  onChange,
  cancel,
}: {
  attempt: ApplicationAttempt;
  onChange: (next: ApplicationAttempt | null) => void;
  cancel: React.ReactNode;
}) {
  const [edits, setEdits] = React.useState<Record<string, string>>({});
  const screenshot = useQuery({
    queryKey: [...queryKeys.apply.all, "screenshot", attempt.id],
    queryFn: async () => URL.createObjectURL(await api.getApplicationScreenshot(attempt.id)),
    enabled: attempt.hasScreenshot,
    staleTime: Infinity,
    gcTime: 0,
  });
  React.useEffect(() => {
    const url = screenshot.data;
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [screenshot.data]);
  const approve = useMutation({
    mutationFn: () => api.approveApplication(attempt.id, edits),
    onSuccess: onChange,
    onError: (error) => showErrorToast(error, "Could not submit the application"),
  });

  return (
    <div className="mt-3 space-y-3">
      {attempt.errorMessage && (
        <p className="text-sm text-amber-700 dark:text-amber-400">{attempt.errorMessage}</p>
      )}
      <div className="rounded-md border border-border/60 p-3 text-sm">
        <p className="font-medium">Check this before it is sent</p>
        <ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted-foreground">
          {attempt.reviewReasons.map((reason) => (
            <li key={reason}>{REVIEW_REASON_TEXT[reason]}</li>
          ))}
        </ul>
      </div>
      <ul className="divide-y divide-border/50 rounded-md border border-border/60">
        {attempt.answers.map((answer) => (
          <AnswerRow
            key={answer.fieldKey}
            answer={answer}
            value={edits[answer.fieldKey]}
            onChange={(value) => setEdits((current) => ({ ...current, [answer.fieldKey]: value }))}
          />
        ))}
        {attempt.skippedFields.length > 0 && (
          <li className="p-3 text-xs text-muted-foreground">
            Left blank: {attempt.skippedFields.map((field) => field.label).join(", ")}
          </li>
        )}
      </ul>
      {screenshot.data && (
        <details className="rounded-md border border-border/60 p-2 text-sm">
          <summary className="cursor-pointer">Screenshot of the filled form</summary>
          <img
            src={screenshot.data}
            alt="The filled application form"
            className="mt-2 max-h-96 w-full object-contain"
          />
        </details>
      )}
      <div className="flex items-center gap-2">
        <Button size="sm" disabled={approve.isPending} onClick={() => approve.mutate()}>
          {approve.isPending && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
          Approve and submit
        </Button>
        {cancel}
      </div>
    </div>
  );
}

function AnswerRow({
  answer,
  value,
  onChange,
}: {
  answer: ApplicationAnswerEntry;
  value: string | undefined;
  onChange: (value: string) => void;
}) {
  const editable =
    answer.generated ||
    answer.control === "text" ||
    answer.control === "textarea" ||
    answer.control === "email" ||
    answer.control === "tel" ||
    answer.control === "url";
  return (
    <li className="space-y-1 p-3 text-sm">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">{answer.label}</span>
        <span className="flex gap-1">
          {answer.generated && (
            <Badge variant="secondary" className="text-[10px]">
              Written for you
            </Badge>
          )}
          {answer.origin !== "trusted" && !answer.generated && (
            <Badge variant="outline" className="text-[10px]">
              New
            </Badge>
          )}
        </span>
      </div>
      {editable && (answer.control === "textarea" || answer.control === "file") ? (
        <textarea
          rows={4}
          className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
          value={value ?? answer.display}
          onChange={(event) => onChange(event.target.value)}
          aria-label={answer.label}
        />
      ) : editable ? (
        <Input
          value={value ?? answer.display}
          onChange={(event) => onChange(event.target.value)}
          aria-label={answer.label}
        />
      ) : (
        <p className="text-muted-foreground">{answer.display}</p>
      )}
    </li>
  );
}
