import {
  type AdvanceControl,
  type FormSnapshot,
  formFingerprint,
  normalizeLabel,
  questionKey,
  type SnapshotField,
} from "./form-model";
import type { ApplyPage } from "./page";
import { recipeRules } from "./recipe-evolution";
import type { Generator, Planner, PlannedAction } from "./planner";
import {
  type ApplyRecipe,
  emptyStats,
  type FieldControl,
  type FieldRule,
  type FieldSource,
  type LearnedStep,
  type RecipePatch,
  type SuccessGuard,
  type VisibleWhen,
} from "./types";
import { type ApplyValues, choose, type Resolution, resolveSource } from "./values";

type ReviewReason =
  | "planner"
  | "candidate_rule"
  | "generated"
  | "ask_every_time"
  | "drift"
  | "always_review";

interface MissingField {
  fieldKey: string;
  questionKey: string;
  label: string;
  control: FieldControl;
  options?: string[];
  required: boolean;
  stepIndex: number;
  reason: "no_value" | "no_option" | "no_document" | "no_source";
}

interface AnswerEntry {
  stepIndex: number;
  fieldKey: string;
  questionKey: string;
  label: string;
  control: FieldControl;
  /** What was entered. For uploads, the file name. Shown to the user at review. */
  display: string;
  sourceKind: FieldSource["kind"];
  origin: "trusted" | "candidate" | "planner";
  generated: boolean;
  askEvery: boolean;
}

interface TraceEntry {
  stepIndex: number;
  action: "plan" | "fill" | "upload" | "advance" | "missing" | "skip" | "error";
  fieldKey?: string;
  sourceKind?: FieldSource["kind"];
  outcome: "ok" | "failed";
}

type ExecuteStatus =
  | "ready" // every step filled; stopped before Submit (fill mode)
  | "needs_input"
  | "needs_user_action"
  | "drifted" // submit mode: the form no longer matches what was approved
  | "failed"
  | "confirmed"
  | "unverified"; // submit mode: clicked Submit, no clear outcome

export interface ExecuteResult {
  status: ExecuteStatus;
  reasonCode?: string;
  blockers?: string[];
  missingFields: MissingField[];
  /** Optional fields left blank because nothing could source them. */
  skippedFields: { fieldKey: string; label: string }[];
  answers: AnswerEntry[];
  trace: TraceEntry[];
  plannerCalls: number;
  reviewReasons: ReviewReason[];
  fingerprint: string | null;
  /** What this run learned, to be stored as candidate rules. Null when nothing new was learned. */
  patch: RecipePatch | null;
  usedRules: { key: string; trusted: boolean; ok: boolean; source: FieldSource }[];
  finalUrl: string | null;
  validationErrors?: { fieldKey: string; label: string }[];
}

export interface ExecuteInput {
  mode: "fill" | "submit";
  page: ApplyPage;
  entryUrl: string;
  /** Trusted rules: platform and form recipes already merged by the caller. */
  recipe: ApplyRecipe | null;
  /** Rules learned by earlier runs but not trusted yet. */
  candidates: FieldRule[];
  /**
   * Picks the recipe for the form once its first step has been seen: a form is identified by its
   * fingerprint, which is only known after loading it. Overrides `recipe` and `candidates`.
   */
  resolveRecipes?: (fingerprint: string) => { recipe: ApplyRecipe | null; candidates: FieldRule[] };
  values: ApplyValues;
  planner: Planner | null;
  generator: Generator | null;
  /** Submit mode: the fingerprint the user approved; a different form is not submitted. */
  expectedFingerprint?: string;
  /** Submit mode: literal values the user approved (including edited generated answers). */
  approved?: Record<string, string>;
  successGuard?: SuccessGuard;
  limits?: { maxSteps?: number; maxPlannerCalls?: number; successWaitMs?: number };
}

const CHOICE_CONTROLS = new Set<FieldControl>(["select", "combobox", "radio", "checkbox"]);

function labelKey(field: { label: string; control: FieldControl }): string {
  return `${normalizeLabel(field.label)}|${field.control}`;
}

class RuleIndex {
  private readonly byKey = new Map<string, FieldRule>();
  private readonly byLabel = new Map<string, FieldRule>();
  constructor(rules: FieldRule[]) {
    for (const rule of rules) {
      if (!this.byKey.has(rule.key)) this.byKey.set(rule.key, rule);
      const label = labelKey(rule);
      if (!this.byLabel.has(label)) this.byLabel.set(label, rule);
    }
  }
  find(field: SnapshotField): FieldRule | undefined {
    return this.byKey.get(field.key) ?? this.byLabel.get(labelKey(field));
  }
}

function stepIdFor(snapshot: FormSnapshot, index: number): string {
  const heading = normalizeLabel(snapshot.heading);
  return heading ? `h:${heading.slice(0, 40)}` : `s${index}`;
}

function describeValue(resolution: Resolution, field: SnapshotField): string {
  switch (resolution.kind) {
    case "value":
      return resolution.value;
    case "checkbox":
      return resolution.checked ? "Yes" : "No";
    case "document":
      return resolution.file.name;
    default:
      return field.label;
  }
}

export async function executeApply(input: ExecuteInput): Promise<ExecuteResult> {
  const { page, mode, values } = input;
  const maxSteps = input.limits?.maxSteps ?? 8;
  const maxPlannerCalls = input.limits?.maxPlannerCalls ?? 6;
  let activeRecipe = input.recipe;
  let trusted = new RuleIndex(recipeRules(activeRecipe));
  let candidate = new RuleIndex(input.candidates);
  const planned = new Map<string, FieldRule>();

  const missingFields: MissingField[] = [];
  const skippedFields: ExecuteResult["skippedFields"] = [];
  const answers: AnswerEntry[] = [];
  const trace: TraceEntry[] = [];
  const reviewReasons = new Set<ReviewReason>();
  const usedRules: ExecuteResult["usedRules"] = [];
  const learned = new Map<string, LearnedStep>();
  let plannerCalls = 0;
  let fingerprint: string | null = null;

  const finish = (status: ExecuteStatus, extra: Partial<ExecuteResult> = {}): ExecuteResult => {
    const steps = [...learned.values()].filter((step) => step.rules.length > 0);
    return {
      status,
      missingFields,
      skippedFields,
      answers,
      trace,
      plannerCalls,
      reviewReasons: [...reviewReasons],
      fingerprint,
      patch: steps.length ? { steps } : null,
      usedRules,
      finalUrl: page.url() || null,
      ...extra,
    };
  };

  const learnRule = (stepId: string, heading: string, rule: FieldRule) => {
    const step = learned.get(stepId) ?? {
      stepId,
      ...(heading ? { heading: heading.slice(0, 200) } : {}),
      rules: [],
    };
    const existing = step.rules.findIndex((item) => item.key === rule.key);
    if (existing >= 0) step.rules[existing] = rule;
    else step.rules.push(rule);
    learned.set(stepId, step);
  };

  await page.goto(input.entryUrl);

  for (let stepIndex = 0; stepIndex < maxSteps; stepIndex++) {
    let snapshot = await page.snapshot();
    if (snapshot.blockers.length)
      return finish("needs_user_action", { blockers: snapshot.blockers, reasonCode: "blocked" });
    if (stepIndex === 0) {
      fingerprint = formFingerprint(snapshot.fields);
      if (input.resolveRecipes) {
        const selected = input.resolveRecipes(fingerprint);
        activeRecipe = selected.recipe;
        trusted = new RuleIndex(recipeRules(selected.recipe));
        candidate = new RuleIndex(selected.candidates);
      }
      if (
        mode === "submit" &&
        input.expectedFingerprint &&
        fingerprint !== input.expectedFingerprint
      ) {
        reviewReasons.add("drift");
        return finish("drifted", { reasonCode: "fingerprint_changed" });
      }
    }
    const stepId = stepIdFor(snapshot, stepIndex);
    const known = new Set(snapshot.fields.map((field) => field.key));
    // Uploads go first: many sites read the resume and fill (or overwrite) other fields from it.
    const queue = [...snapshot.fields].sort(
      (a, b) => Number(b.control === "file") - Number(a.control === "file"),
    );
    const typed: { field: SnapshotField; value: string }[] = [];
    const visibleWhenFor = new Map<string, VisibleWhen>();
    const stepMissing: MissingField[] = [];

    const ensureRules = async (fields: SnapshotField[]): Promise<void> => {
      const needPlan = fields.filter(
        (field) => !trusted.find(field) && !candidate.find(field) && !planned.has(field.key),
      );
      if (!needPlan.length) return;
      if (!input.planner || plannerCalls >= maxPlannerCalls) return;
      plannerCalls++;
      reviewReasons.add("planner");
      trace.push({ stepIndex, action: "plan", outcome: "ok" });
      let actions: PlannedAction[] = [];
      try {
        const profilePaths = Object.keys(values.profile) as (keyof typeof values.profile)[];
        actions = await input.planner.plan({
          heading: snapshot.heading,
          fields: needPlan,
          availableProfile: profilePaths,
          savedAnswers: values.answers.map(({ questionKey: key, label }) => ({
            questionKey: key,
            label,
          })),
          documents: (["resume", "coverLetter"] as const).filter(
            (doc) => values.documents[doc] || (doc === "coverLetter" && input.generator),
          ),
        });
      } catch {
        trace.push({ stepIndex, action: "error", outcome: "failed" });
      }
      for (const action of actions) {
        if ("ask" in action) continue;
        const field = needPlan.find((item) => item.key === action.fieldKey);
        if (!field) continue;
        const rule: FieldRule = {
          key: field.key,
          label: field.label,
          locator: field.locator,
          control: field.control,
          required: field.required,
          source: action.source,
          ...(field.options?.length ? { options: field.options } : {}),
          ...(visibleWhenFor.has(field.key) ? { visibleWhen: visibleWhenFor.get(field.key) } : {}),
          stats: emptyStats("llm"),
        };
        planned.set(field.key, rule);
        learnRule(stepId, snapshot.heading, rule);
      }
    };

    await ensureRules(snapshot.fields);

    const handled = new Set<string>();
    for (let round = 0; queue.length && round < 3; round++) {
      while (queue.length) {
        const field = queue.shift() as SnapshotField;
        if (handled.has(field.key)) continue;
        handled.add(field.key);

        let origin: AnswerEntry["origin"] = "trusted";
        let rule = trusted.find(field);
        if (!rule) {
          rule = candidate.find(field);
          origin = "candidate";
        }
        if (!rule) {
          rule = planned.get(field.key);
          origin = "planner";
        }
        const approvedValue = input.approved?.[field.key];

        let source: FieldSource | undefined;
        let resolution: Resolution | undefined;
        if (approvedValue !== undefined && field.control !== "file") {
          resolution = choose(field, approvedValue, false);
          source = rule?.source;
        } else if (rule) {
          for (const option of [rule, ...(rule.alternatives ?? [])]) {
            const attempt = resolveSource(option.source, field, values);
            if (attempt.kind !== "missing") {
              resolution = attempt;
              source = option.source;
              break;
            }
            resolution = attempt;
            source = option.source;
          }
        }

        // A cover letter is written for the job when the person has none, and reviewed like any
        // written answer. Text the person approved (or edited) is uploaded exactly as approved.
        let coverLetterText: string | null = null;
        if (
          source?.kind === "document" &&
          source.doc === "coverLetter" &&
          (resolution?.kind === "missing" || approvedValue !== undefined)
        ) {
          const text =
            approvedValue ?? (await input.generator?.generate("cover_note", field)) ?? null;
          if (text) {
            coverLetterText = text;
            resolution = {
              kind: "document",
              file: { name: "cover-letter.txt", bytesBase64: Buffer.from(text).toString("base64") },
            };
          }
        }

        // A saved answer to this very question is used even with no rule (and no model) to say so.
        if ((!rule || !resolution || resolution.kind === "missing") && field.control !== "file") {
          const own: FieldSource = {
            kind: "answer",
            questionKey: questionKey(field.label, field.control, field.options),
          };
          const saved = resolveSource(own, field, values);
          if (saved.kind !== "missing") {
            if (!rule) {
              rule = {
                key: field.key,
                label: field.label,
                locator: field.locator,
                control: field.control,
                required: field.required,
                source: own,
                ...(field.options?.length ? { options: field.options } : {}),
                stats: emptyStats("user"),
              };
              learnRule(stepId, snapshot.heading, rule);
            }
            resolution = saved;
            source = own;
            origin = "candidate";
          }
        }

        if (!rule || !resolution || resolution.kind === "missing") {
          const reason = !rule
            ? "no_source"
            : resolution?.kind === "missing"
              ? resolution.reason
              : "no_source";
          if (field.required) {
            stepMissing.push({
              fieldKey: field.key,
              questionKey: questionKey(field.label, field.control, field.options),
              label: field.label,
              control: field.control,
              ...(field.options?.length ? { options: field.options } : {}),
              required: true,
              stepIndex,
              reason,
            });
            trace.push({ stepIndex, action: "missing", fieldKey: field.key, outcome: "failed" });
          } else {
            skippedFields.push({ fieldKey: field.key, label: field.label });
            trace.push({ stepIndex, action: "skip", fieldKey: field.key, outcome: "ok" });
          }
          continue;
        }

        if (origin === "candidate") reviewReasons.add("candidate_rule");

        let generated = coverLetterText !== null;
        if (generated) reviewReasons.add("generated");
        let askEvery = false;
        try {
          if (resolution.kind === "generate") {
            const text =
              approvedValue ?? (await input.generator?.generate(resolution.prompt, field)) ?? null;
            if (!text) {
              if (field.required) {
                stepMissing.push({
                  fieldKey: field.key,
                  questionKey: questionKey(field.label, field.control, field.options),
                  label: field.label,
                  control: field.control,
                  required: true,
                  stepIndex,
                  reason: "no_value",
                });
                trace.push({
                  stepIndex,
                  action: "missing",
                  fieldKey: field.key,
                  outcome: "failed",
                });
              }
              continue;
            }
            resolution = { kind: "value", value: text, askEvery: false };
            generated = true;
            reviewReasons.add("generated");
          }
          if (resolution.kind === "value") {
            askEvery = resolution.askEvery;
            if (askEvery) reviewReasons.add("ask_every_time");
            await page.fill(field, resolution.value, resolution.placeHints);
            typed.push({ field, value: resolution.value });
            trace.push({
              stepIndex,
              action: "fill",
              fieldKey: field.key,
              sourceKind: source?.kind,
              outcome: "ok",
            });
          } else if (resolution.kind === "checkbox") {
            await page.setChecked(field, resolution.checked);
            trace.push({
              stepIndex,
              action: "fill",
              fieldKey: field.key,
              sourceKind: source?.kind,
              outcome: "ok",
            });
          } else if (resolution.kind === "document") {
            await page.upload(field, {
              name: resolution.file.name,
              bytes: Buffer.from(resolution.file.bytesBase64, "base64"),
            });
            trace.push({
              stepIndex,
              action: "upload",
              fieldKey: field.key,
              sourceKind: "document",
              outcome: "ok",
            });
          }
        } catch {
          trace.push({ stepIndex, action: "error", fieldKey: field.key, outcome: "failed" });
          usedRules.push({
            key: rule.key,
            trusted: origin === "trusted",
            ok: false,
            source: source ?? rule.source,
          });
          if (field.required) return finish("failed", { reasonCode: "fill_failed" });
          continue;
        }

        usedRules.push({
          key: rule.key,
          trusted: origin === "trusted",
          ok: true,
          source: source ?? rule.source,
        });
        answers.push({
          stepIndex,
          fieldKey: field.key,
          questionKey: questionKey(field.label, field.control, field.options),
          label: field.label,
          control: field.control,
          display: coverLetterText ?? describeValue(resolution, field),
          sourceKind: generated ? "generated" : (source?.kind ?? "constant"),
          origin,
          generated,
          askEvery,
        });

        // Answers can reveal fields. Record what appeared and what caused it, so the recipe learns
        // its conditional branches, then queue the new fields.
        if (CHOICE_CONTROLS.has(field.control) && resolution.kind !== "document") {
          const after = await page.snapshot();
          const fresh = after.fields.filter((item) => !known.has(item.key));
          if (fresh.length) {
            const when: VisibleWhen =
              resolution.kind === "checkbox"
                ? { field: field.key, op: "checked" }
                : { field: field.key, op: "equals", value: describeValue(resolution, field) };
            for (const item of fresh) {
              known.add(item.key);
              visibleWhenFor.set(item.key, when);
              queue.push(item);
            }
            snapshot = after;
            await ensureRules(fresh);
            for (const item of fresh) {
              const knownRule = trusted.find(item) ?? candidate.find(item);
              if (knownRule && !knownRule.visibleWhen)
                learnRule(stepId, snapshot.heading, { ...knownRule, visibleWhen: when });
              const plannedRule = planned.get(item.key);
              if (plannedRule) {
                plannedRule.visibleWhen = when;
                learnRule(stepId, snapshot.heading, plannedRule);
              }
            }
          }
        }
      }

      // Fields that appeared without a choice causing it, for example after an upload was read.
      const late = (await page.snapshot()).fields.filter((item) => !known.has(item.key));
      if (late.length) {
        for (const item of late) known.add(item.key);
        await ensureRules(late);
        queue.push(...late);
      }
    }

    // Check that everything typed is still there, and put back what the site replaced.
    for (const { field, value } of typed) {
      if (field.control === "combobox" || field.control === "radio") continue;
      if (await page.holds(field, value)) continue;
      await page.fill(field, value).catch(() => undefined);
      if (await page.holds(field, value)) continue;
      trace.push({ stepIndex, action: "error", fieldKey: field.key, outcome: "failed" });
      if (field.required) return finish("failed", { reasonCode: "fill_failed" });
      const index = answers.findIndex((answer) => answer.fieldKey === field.key);
      if (index >= 0) answers.splice(index, 1);
      skippedFields.push({ fieldKey: field.key, label: field.label });
    }

    if (stepMissing.length) {
      missingFields.push(...stepMissing);
      if (mode === "submit") {
        // The user approved a complete form; a required value that is now missing means the form
        // or the saved values changed since, so nothing is sent.
        reviewReasons.add("drift");
        return finish("drifted", { reasonCode: "missing_value" });
      }
      return finish("needs_input", { reasonCode: "missing_fields" });
    }

    const submit = snapshot.advance.find((control) => control.kind === "submit");
    const next = snapshot.advance.find((control) => control.kind === "next");
    const control: AdvanceControl | undefined = submit ?? next;
    if (!control) return finish("failed", { reasonCode: "no_advance_control" });
    const step = learned.get(stepId);
    if (step && !step.advance)
      step.advance = { kind: submit ? "submit" : "click", locator: control.locator };

    if (submit) {
      // A page with a button but nothing filled is a closed posting or a landing page, not a form.
      if (!answers.length) return finish("failed", { reasonCode: "no_form_fields" });
      if (mode === "fill") return finish("ready");
      return submitAndVerify(control);
    }
    await page.advance(control);
    trace.push({ stepIndex, action: "advance", outcome: "ok" });
    const after = await page.snapshot();
    const errors = after.fields.filter((field) => field.error);
    if (errors.length && formFingerprint(after.fields) === formFingerprint(snapshot.fields))
      return finish("failed", {
        reasonCode: "validation_error",
        validationErrors: errors.map((field) => ({ fieldKey: field.key, label: field.label })),
      });
  }
  return finish("failed", { reasonCode: "too_many_steps" });

  async function submitAndVerify(control: AdvanceControl): Promise<ExecuteResult> {
    await page.advance(control);
    trace.push({ stepIndex: maxSteps, action: "advance", outcome: "ok" });
    // A recipe that recorded its own confirmation page wins over the platform's default.
    const own = activeRecipe?.success;
    const guard = own && Object.keys(own).length ? own : (input.successGuard ?? {});
    const deadline = Date.now() + (input.limits?.successWaitMs ?? 12_000);
    do {
      if (await page.matchesSuccess(guard)) return finish("confirmed");
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    } while (Date.now() < deadline);
    const after = await page.snapshot().catch(() => null);
    // A challenge that appeared after Submit means the site did not take the application yet.
    if (after?.blockers.length)
      return finish("needs_user_action", {
        blockers: after.blockers,
        reasonCode: "blocked_on_submit",
      });
    const errors = after?.fields.filter((field) => field.error) ?? [];
    if (errors.length)
      return finish("unverified", {
        reasonCode: "validation_error",
        validationErrors: errors.map((field) => ({ fieldKey: field.key, label: field.label })),
      });
    return finish("unverified", { reasonCode: "no_confirmation" });
  }
}
