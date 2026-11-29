# Automated job applications

> **Status: implemented (2026-11-29), uncommitted, not yet deployed.** Phases 1 to 6 are built and tested, including Gmail reconciliation and the always-review setting. Two things are deliberately left to the operator, both decided 2026-11-29: the first real submission to a third-party site (the operator makes it, with review on) and the browser-extension executor (not building it now). See **Implementation status** and **Follow-up work**. See **Implementation status**. The plan builds on the careers-site scan/crawl pipeline described in `docs/careers-site-recipe-implementation-plan.md`.

## Outcome and scope

After a user reviews a job (tailored resume ready, status `ready`), they click **Apply**. The server opens the posting's application form in a container browser and fills it from the user's profile, documents and saved answers. When the shared recipe for that form is known, it follows the recipe with zero model calls. When the form differs, it hands only the unfamiliar step to an LLM, completes it, and records what it learned as a patch to the shared recipe. When information is missing, the attempt stops with a list of the missing fields. The user answers them once, the answers are saved for every later application, and the attempt reruns. Over time each recipe covers more of the conditional branches its form can show, and fewer runs need the LLM or the user.

**First release:**

- Greenhouse, Lever and Ashby forms (public, no candidate account), reached directly or through a careers site that links out to them.
- Fill every step. If the run **learned or patched** the recipe (or hit another review trigger), **stop before Submit**: the user approves a summary of every answer plus a screenshot, then the server submits in a fresh run. A run that used only the trusted recipe and saved values submits directly.
- Recipes shared across all users, with values never stored in them.

**Later releases:** SmartRecruiters and generic single-page forms, and sites that need a candidate account (Workday, iCIMS, Taleo), if ever.

**Non-goals:** solving CAPTCHAs, evading bot detection, creating candidate accounts on the user's behalf, or applying to jobs the user has not explicitly chosen.

## Decisions

| Decision                    | Choice                                                                                                               | Why                                                                                                                                                                                                                                                              |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Recipe key                  | ATS **platform** recipe plus per-**form** recipe, not careers-site host                                              | Thousands of companies share one Greenhouse form layout; questions vary per posting. A host key would relearn the same platform thousands of times and still miss per-job questions.                                                                             |
| Recipe shape                | Steps with guards and conditional fields, not a linear script                                                        | Forms show and hide fields based on earlier answers (sponsorship → visa type). A linear script breaks on the first branch it has not seen.                                                                                                                       |
| Values in recipes           | Never. Recipes map a field to a **source** (`profile.basics.email`, an answer key, a document)                       | Recipes are global and cross-tenant. Any value in them leaks one user's data to everyone.                                                                                                                                                                        |
| What the LLM sees           | The form's accessibility snapshot and the **names** of available sources, not their values                           | The model only needs to map labels to sources. The container substitutes values. Free-text answers are the exception and go through Ghostwriter with the minimum job/profile fields (AGENTS.md LLM payload rules).                                               |
| Submit                      | Review before Submit whenever the run learned or patched the recipe; trusted-only runs submit directly               | Submitting cannot be undone. A learned or patched step is unproven, and model-written answers about salary, EEO or work authorization must not go out unseen. A run fully covered by the trusted recipe has already been proven by earlier reviewed submissions. |
| Missing info                | `needs_input`, not `failed`; answers saved to a per-user answer bank                                                 | It is a normal, recoverable state. The same questions (sponsorship, notice period, salary expectation) recur on almost every form.                                                                                                                               |
| CAPTCHA / login / MFA       | Detect and hand off (`needs_user_action`), never solve                                                               | Out of scope by policy, and against most ATS terms. The extension path below covers these sites with the user's own browser.                                                                                                                                     |
| Applied status              | Mark `applied` only on a verified confirmation page or confirmation email                                            | A clicked Submit is not a received application. Ambiguous outcomes become `submitted_unverified` and are reconciled by the Gmail sync.                                                                                                                           |
| Server browser vs extension | Server container is the primary path; a browser-extension filler using the same recipes is a planned second executor | The extension runs in the user's own session (their cookies, CAPTCHA solved by them, they click Submit), which removes the hardest server-side problems. Both executors read and patch the same recipes.                                                         |

## Architecture

```text
Job page → Apply (user)
    → POST /api/jobs/:id/apply-attempts          (tenant + user scoped, rate limited)
    → application_attempts row: queued
    → Background run in the app server, state in application_attempts   (no automatic retry after the submit checkpoint)
        → AppStore resolves: job URL, resume PDF, profile sources, answer bank, LLM settings (user's own key)
        → Apply container (own entrypoint + names, per-attempt browser context)
            → resolve form: posting URL → apply URL → platform + form fingerprint
            → load trusted recipe + candidate patches for that form
            → for each step:
                  match step guard → fill known fields → re-snapshot → handle newly visible fields
                  unknown field / unmatched step / still-empty required field
                      → LLM step planner (bounded actions) → fill → record patch
                  value unavailable → collect as missing field (keep going to collect all)
                  CAPTCHA / login / MFA → stop: needs_user_action
            → reached the final review step:
                  missing fields?        → needs_input   (missing list + step log)
                  review trigger hit?    → awaiting_approval (answer summary + screenshot)
                  else (trusted-only)    → write submit checkpoint → fresh submit run (no stop for review)
    → User answers missing fields → saved to answer bank → rerun from the start
    → User approves → submit task (fresh run, same recipe version) → submit checkpoint → click Submit
        → success guard matched → confirmed → transitionStage(job, "applied")
        → no clear outcome     → submitted_unverified → Gmail sync reconciles
    → Patches observed in the run are stored as candidates; promotion runs after the attempt settles
```

### Review gate

A run goes to `awaiting_approval` instead of submitting when **any** of these hold:

- **Learned or patched:** the LLM planner was called, or the run used a candidate (not yet trusted) rule or alternative. This is the confirmed rule.
- **First use of a form:** this person has no confirmed application through this form's recipe yet (`first_use_of_form`).
- **Generated answers:** any `generated` source (free text written by the model).
- **Ask-every-time answers:** any answer the user marked **ask every time** (salary expectation by default).
- **Fingerprint drift** between the fill and submit runs.

The last four are additions to the confirmed rule, for the same reason (nothing unproven or model-written goes out unseen). Otherwise the run is **trusted-only**: every field came from a trusted rule and a saved profile value, answer or document. It takes a screenshot for the record, writes the submit checkpoint and submits in the same run. A user setting **Always review before submitting** (off by default) forces the gate for every run.

When the user approves a reviewed run, every field they approved counts as a reviewed success for its candidate patch, which feeds promotion (see **Recipe evolution**). Reviewed submissions are how a form's recipe becomes trusted, and later trusted-only runs on that form skip review.

### Fresh run on approval

The approve step deliberately starts a fresh browser run instead of keeping a browser open while the user reviews. Containers stay stateless and short-lived, and an attempt that sits unapproved for a day costs nothing. Refilling is cheap because the recipe now covers every field. The form fingerprint is compared with the approved one, and any drift sends the attempt back to `awaiting_approval` with the difference highlighted.

## Prerequisites from the current pipeline

Fix or isolate these before apply work rides on the coordinator.

| Area                | Current behavior                                                                                                                                                                                                                       | Required for apply                                                                                                                                                                                                                                                                                                  |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lease reclaim       | An expired lease returns a task to `pending` and dispatches it again, up to 3 attempts (`cloudflare/src/scrape-coordinator.ts:868`, local `dispatchCareersTasks` in `orchestrator/src/server/services/scrape-coordinator/careers.ts`). | Apply tasks persist a `submit_started_at` checkpoint before clicking Submit. A reclaimed task past the checkpoint settles as `submitted_unverified` and is never redispatched. Fill-only tasks may retry.                                                                                                           |
| Browser policy      | The crawler browser allows GET only, strips `Set-Cookie`, and refuses cross-host navigation (`watchlist/careers-site/fetch.ts:461`, `:471`, `:483`). Correct for crawling.                                                             | A separate `apply-browser.ts`: POST and cookies allowed inside one per-attempt context; navigation limited to the posting host plus an ATS allowlist; file uploads from a server-supplied path only; downloads off; the same DNS-pinned public-address check for every request. The crawler policy stays unchanged. |
| Container selection | The entrypoint is chosen by the first request after a cold start (`scrape-coordinator.ts:1315`). Safe today because each workload has its own instance name.                                                                           | An `APPLY_WORKER_ENTRYPOINT`, instance names `apply-0..N` (pool size from a var), never shared with `careers-site`. The apply bundle holds no database, like the careers worker.                                                                                                                                    |
| Duplicate queues    | Cloudflare DO and local SQLite queues reimplement dispatch and have drifted (blocked-scan cooldown: none at `scrape-coordinator.ts:318`, 6 h at `careers.ts:89`).                                                                      | Extract task-kind policy (cooldowns, concurrency, retry rule, dependency) into one shared module both queues call before adding the apply kind.                                                                                                                                                                     |
| Dependency column   | The crawl→scan dependency is stored in `scrape_tasks.title` (`scrape-coordinator.ts:419`, `:923`).                                                                                                                                     | Add a `depends_on` column (the local queue already has `careersDependency`). Apply-submit depends on its fill task.                                                                                                                                                                                                 |
| Status accuracy     | A failed crawl settles `completed` with `{kind:"failed"}` (`scrape-coordinator.ts:1132`).                                                                                                                                              | Apply outcomes settle with their real terminal status; attempt status lives in `application_attempts`, not in task payloads.                                                                                                                                                                                        |

## Recipe contract

```ts
type ApplyPlatform = "greenhouse" | "lever" | "ashby" | "smartrecruiters" | "generic";

/** Shared, cross-tenant. Holds structure and field meanings only, never values. */
interface ApplyRecipe {
  id: string;
  version: number; // bumps on every promotion
  platform: ApplyPlatform;
  scope:
    | { kind: "platform" } // navigation, upload widget, submit, success for the ATS
    | { kind: "form"; host: string; formFingerprint: string };
  entry?: { applyLink?: Locator; urlTemplate?: string }; // posting → form
  steps: ApplyStep[];
  success: { urlPattern?: string; text?: string; selector?: string };
  stats: RuleStats;
}

interface ApplyStep {
  id: string;
  guard: { urlPattern?: string; heading?: string; requiredLocators: Locator[] };
  fields: FieldRule[];
  advance: { kind: "click"; locator: Locator } | { kind: "submit"; locator: Locator };
}

interface FieldRule {
  key: string; // hash(normalized label + control type + name attribute)
  label: string; // as shown, for review UI and drift matching
  locator: Locator;
  control:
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
  required: boolean;
  source: FieldSource;
  visibleWhen?: { field: string; op: "equals" | "in" | "checked"; value?: string | string[] };
  options?: string[]; // observed choices, used to map answers to choices
  alternatives?: FieldRule[]; // conflicting patches kept side by side, see Evolution
  stats: RuleStats;
}

type FieldSource =
  | { kind: "profile"; path: ProfilePath } // e.g. "basics.email", "basics.location.city"
  | { kind: "answer"; questionKey: string } // per-user answer bank
  | { kind: "document"; doc: "resume" | "coverLetter" }
  | { kind: "generated"; prompt: GeneratedPrompt } // Ghostwriter, always shown at approval
  | { kind: "constant"; value: string }; // consent checkboxes only; validated non-PII

type Locator = { role: string; name: string } | { css: string };

interface RuleStats {
  matched: number;
  succeeded: number;
  failed: number;
  distinctTenants: number;
  lastSeenAt: string;
  createdBy: "learner" | "llm" | "user";
}
```

`ProfilePath` is a closed enum over `ResumeProfile` in `shared/src/types/settings.ts` (name split into first/last, email, phone, url, location parts, `profiles[network=linkedin|github].url`), so a recipe can never name an arbitrary path. `questionKey` is a normalized question fingerprint (lowercased label, stripped punctuation, control type, sorted options), so "Will you now or in the future require sponsorship?" asked on two companies' forms resolves to the same saved answer.

Validation mirrors `recipeSchema` in `watchlist/careers-site/types.ts`: a zod schema with length caps on every string, regex-safety checks on patterns (reuse `safeRegex` from `learn.ts`), CSS locators length-limited and rejected if they contain `:has(` chains past a bound, and `constant` values limited to a short allowlist (`yes`, `no`, `i agree`, `acknowledged`).

## Executor

The executor is deterministic. The LLM is a tool it calls, not the driver.

1. **Resolve.** Load the posting, follow `entry.applyLink` or the platform URL template, and wait for the form. Compute the form fingerprint from the set of visible field labels and controls on the first step.
2. **Follow.** For the current step, check the guard. For each field rule whose `visibleWhen` holds, resolve the value from its source and fill it. After every fill, take a fresh accessibility snapshot (`page.locator("form").ariaSnapshot()`), because answers reveal fields.
3. **Detect drift.** Drift is any of: guard does not match; a visible field has no rule; a rule's locator matches nothing; a required field is still empty after filling; a validation error appeared. Only the drifting step goes to the planner.
4. **Plan (LLM).** Input: the step's snapshot (trimmed, values masked), the list of available sources (names and types only), existing rules for this step, and the drift reason. Output: a JSON list of bounded actions `fill(fieldKey, source)`, `choose(fieldKey, option, source)`, `upload(fieldKey, doc)`, `click(locator)`, `ask_user(fieldKey)`, `blocked(reason)`. Each action is validated against the snapshot before it runs. Capped at a few planner calls per step and per attempt. Uses the user's own LLM settings via `canUseServerCredentials()` and records usage through `services/llm/gemini-usage.ts`.
5. **Collect missing values per step.** A required field with no source or no value (no saved answer, empty profile field, no option that matches) is added to `missingFields`; optional fields that cannot be sourced are left blank and listed. A step with missing required values is not advanced (the site would refuse it), so a multi-step form reports the missing fields of the first step that has any. Most Greenhouse, Lever and Ashby forms are one page, where the user sees everything at once.
6. **Record patches.** Every rule the planner produced or changed becomes a candidate patch with the snapshot evidence (labels, controls, options only).
7. **At the final step,** end with `needs_input` if anything is missing, `awaiting_approval` if a review trigger fired, or continue straight to the submit sequence below for a trusted-only run.

**Submit sequence.** A submit run is always a fresh browser run, for reviewed and trusted-only attempts alike: it refills with the recipe the attempt used, compares the form fingerprint with the approved one, substitutes the exact text the user approved for edited and written answers, then clicks Submit. The app server writes `submit_started_at` to `application_attempts` _before_ it asks the browser to run, so the stateless container needs no callback. A confirmation page (the recipe's own guard, else the platform default) gives `confirmed`; a validation error leaves nothing sent and gives `failed`; a CAPTCHA that appears after Submit gives `needs_user_action`; anything else gives `submitted_unverified`. A dropped connection after the checkpoint is also `submitted_unverified`, never a retry, except when the browser reports it never accepted the request (still starting), which returns the attempt to review.

## Recipe evolution

- **Candidate vs trusted.** Planner patches are stored in `apply_recipe_patches` as candidates. A run uses the trusted recipe plus candidates only for steps the trusted recipe does not cover.
- **Promotion.** A candidate is merged into the trusted recipe after its second confirmed submission, and is then kept honest rather than proven up front: failures lower its score and let an alternative overtake it, rules that go quiet or keep failing are demoted again, a rule that fails as often as it succeeds is never promoted, and an admin can revert one. One confirmation shows the form accepted an application a person reviewed; the second shows the rule was not a one-off. Each person also reviews the first application they make through any form (`first_use_of_form`). Decided 2026-11-29 (first set to one, then to two).
- **Conditional fields.** When a field appears only after another field has a given value, the patch records `visibleWhen` from the observed transition. A new branch on a known form is a new rule with a new guard, which is exactly what accumulates over time.
- **Conflicts.** Two patches for the same field key with different sources are kept as `alternatives`, ordered by success rate. The executor tries the best one and records which worked.
- **Decay.** Rules not matched in 90 days or with failure rate above a threshold over the last N runs are demoted to candidates. A form recipe whose fingerprint has not been seen for 180 days is archived.
- **Platform vs form.** A rule that appears identically in form recipes across many hosts of the same platform is lifted into the platform recipe.
- **Audit trail and revert.** A promoted rule keeps its evidence (successes, failures, hashed tenants) and stays listed for review. A system admin can revert one under Settings → Apply Recipes: only that rule is removed from the recipe (promotions made since are untouched) and it is not promoted again.

## Missing information and the answer bank

When an attempt ends in `needs_input`, the job page shows a **Finish application** panel listing each missing field: label as the form shows it, control type, options when it is a choice, and which step it appeared on. The user's answers are saved to `application_answers` (keyed by `questionKey`) and the attempt reruns.

The answer bank is also editable from Settings, seeded with the common keys (work authorization per country, sponsorship, notice period, salary expectation, relocation, EEO choices including "prefer not to say"). Answers marked **ask every time** (salary expectation is a good default) are never filled silently; they always go to `needs_input` or to the approval summary.

## Data model

| Table                       | Scope                            | Columns (main)                                                                                                                                                                                                                                                          |
| --------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `application_attempts`      | tenant + user                    | `id, tenant_id, user_id, job_id, platform, apply_url, form_fingerprint, recipe_id, recipe_version, status, missing_fields_json, answers_summary_json, error_code, error_message, submit_started_at, submitted_at, confirmed_at, screenshot_key, created_at, updated_at` |
| `application_attempt_steps` | tenant + user                    | `attempt_id, step_index, step_id, action, field_key, source_kind, outcome, duration_ms` (no values)                                                                                                                                                                     |
| `application_answers`       | tenant + user                    | `question_key, label, control, options_json, answer, ask_every_time, updated_at`                                                                                                                                                                                        |
| `apply_recipes`             | global                           | `id, platform, scope_kind, host, form_fingerprint, version, recipe_json, stats_json, updated_at` (unique on platform + scope + host + fingerprint)                                                                                                                      |
| `apply_recipe_patches`      | global, tenants as opaque hashes | one row per candidate rule: `id, recipe_id, rule_key, source_hash, step_json, state (candidate/promoted/rejected), successes, failures, tenants_json, created_by_tenant, previous_recipe_json, promoted_at` (unique on recipe + rule key + source hash)                 |

Statuses: `queued → running → needs_input | needs_user_action | awaiting_approval → submitting → confirmed | submitted_unverified | failed`, plus `cancelled`. Only `confirmed` (or a reconciled `submitted_unverified`) calls `transitionStage` in `services/applicationTracking.ts` to move the job to `applied`.

Add tables through a Drizzle migration in `orchestrator/src/server/db/migrations/` and the matching legacy-upgrade path, as `site_recipes` did.

## Security, privacy and tenancy

- **Recipe poisoning is the main threat.** Any user's LLM run can write a patch that every other user's attempt will execute. Defenses: the closed action set and closed `ProfilePath` enum; no free-form URLs in recipes (navigation only to the posting host and the ATS allowlist); `constant` values from an allowlist; candidates run only on uncovered steps; promotion needs successes from multiple tenants; every promotion is reversible.
- **No values leave the user's scope.** Recipes, patches and step logs hold labels, controls and source names. Values exist only in the container during a run and in `application_answers`.
- **Screenshots** contain personal data. Store them under a tenant-scoped R2 key, mask password-type inputs, and delete after 14 days or when the attempt is confirmed.
- **Credentials.** The LLM key is the user's own; anything reading server env credentials gates on `canUseServerCredentials()` (`services/server-credentials.ts`). No candidate-account passwords are stored in the first release.
- **Network.** Every browser request goes through the DNS-pinned public-address check; the ATS allowlist is code, not data.
- **Consent.** Enabling auto-apply requires a one-time acknowledgement that the server fills and submits forms on the user's behalf and that some sites prohibit automation. Per-user daily cap on submissions (start with 20) and per-host pacing through `source_state`.
- **Logging.** Use `infra/logger.ts` with `attemptId`, `jobId`, `requestId`; never log snapshots, values or uploaded file names.
- **Cross-tenant tests** for: answer bank isolation, attempt visibility, screenshot keys, and a patch created by tenant A not exposing any A data when run for tenant B.

## API and UI

Routes follow the `{ ok, data/error, meta.requestId }` contract. They require the `jobs` permission, and starting an attempt is rate limited with the other heavy actions.

| Route                                                                  | Purpose                                                                                                                                                  |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/apply/jobs/:jobId/attempts`                                 | Start an attempt. 409 if one is already open for the job, 422 without a resume, 429 past 20 per 24 hours.                                                |
| `GET /api/apply/jobs/:jobId/attempts/latest`                           | Status, missing fields, answers, review reasons. The job page polls it every 2.5 seconds while a run is active.                                          |
| `POST /api/apply/attempts/:id/answers`                                 | Save answers for the missing fields to the answer bank and rerun.                                                                                        |
| `POST /api/apply/attempts/:id/approve`                                 | Submit after review, with optional edits to text answers.                                                                                                |
| `POST /api/apply/attempts/:id/cancel`                                  | Cancel before the submit checkpoint.                                                                                                                     |
| `GET /api/apply/attempts/:id/screenshot`                               | The filled form, for review. Never cached.                                                                                                               |
| `GET/PUT /api/apply/answers`, `DELETE /api/apply/answers/:questionKey` | Manage the answer bank.                                                                                                                                  |
| `POST /internal/apply/run`, `POST /internal/apply/resolve`             | Container routes behind `verifyInternalScrapeSecret`. `run` fills or submits; `resolve` finds a supported form linked from a company's own posting page. |

On the job page, the **Apply for me** panel shows progress while a run is active, a form for the missing answers, the review list (every answer, written answers marked and editable, a screenshot) with **Approve and submit**, and a hand-off with a link when the site needs the person. Saved answers are managed under Settings → Application Answers.

## Implementation sequence

### 1. Coordinator groundwork

> **Status: done (2026-11-29, uncommitted).** Shipped: `careers-site/task-policy.ts` (shared cooldown, concurrency, attempts and lease-reclaim rules, used by both queues); Cloudflare `depends_on` and `submit_started_at` columns with an in-place migration that moves existing crawl dependencies out of `title`; `checkpointTask()` and the reclaim rule (`submit_unverified`, never redispatched). Behavior changes: a blocked scan on Cloudflare now waits 6 h like the local queue (it had no cooldown); an `unavailable` scan locally is retried immediately like Cloudflare (it was treated as failed, 30 min). **Not done:** the `apply` task kind and its dispatcher (needs the apply container, phase 2/3), and the local queue has no checkpoint column yet (add it with the first local apply task).

Extract the shared task-kind policy used by both queues, add `depends_on`, and add the `apply` task kind with the submit-checkpoint rule (no redispatch past `submit_started_at`). Tests: lease expiry before and after the checkpoint in both queues.

## Implementation status

Phases 1 to 6 are built. What was called phase 7 was only ever a pointer to later work; it is listed under **Follow-up work** and is not part of this plan.

| Phase                             | State             | Where                                                                                                                                                             |
| --------------------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Coordinator groundwork         | Done              | `careers-site/task-policy.ts`, Cloudflare `depends_on` and `submit_started_at` with an in-place migration, `checkpointTask()` and the reclaim rule.               |
| 2. Apply container and browser    | Done              | `apply-worker` bundle and `apply-N` container instances, `apply/browser/` (network policy, per-attempt browser, Playwright page), `api/routes/internal-apply.ts`. |
| 3. Assisted fill                  | Done              | `apply/executor.ts`, `apply/planner.ts`, `apply/browser/extract.ts`, `application_attempts`, `application_answers`, `ApplyPanel`, Settings → Application Answers. |
| 4. Approve and submit             | Done              | `services/apply/attempts.ts`: review gate, submit checkpoint, success guards, `confirmed` → `transitionStage`.                                                    |
| 5. Recipes and sharing            | Done              | `repositories/apply-recipes.ts`, `apply/recipe-evolution.ts`: candidates, promotion, alternatives, decay, lifting common rules to the platform recipe.            |
| 6. Drift and conditional branches | Done              | Fingerprint check at submit, `visibleWhen` learned from observed transitions, planner budget per attempt and per run.                                             |
| Follow-up                         | Outside this plan | Browser-extension executor and more platforms. See **Follow-up work**.                                                                                            |

### How it differs from the design above

- **No coordinator task kind for apply.** Attempts run as background work in the app server and keep their state in `application_attempts`; the browser is a stateless request. The coordinator's `checkpointTask()` from phase 1 is a general primitive that nothing uses yet. The submit checkpoint is `application_attempts.submit_started_at`, written before the browser is called. A run whose process dies is settled lazily when the job page next reads it: `queued` or `running` for six minutes becomes `failed`, `submitting` becomes `submitted_unverified`.
- **A trusted-only run submits in a fresh run**, not in the fill run, so the container never calls back to record a checkpoint. It costs one extra page load.
- **Review trigger renamed and narrowed.** `first_use_of_form` (this person has no confirmed application through this form yet) replaced "new recipe version". A version bump alone made people re-review rules they had already approved twice.
- **Promotion happens at the second confirmed submission** (decided 2026-11-29, replacing the earlier "2 confirmed submissions from `min(2, active tenants)` tenants"; the tenant count was dropped, so one person's two confirmed applications are enough). The per-form first-use review, failure-based rejection, decay, alternatives and the admin revert are what keep a bad rule from spreading.
- **Candidates are one row per rule**, not one row per attempt, so evidence accumulates per rule. Reverting removes just that rule from the current recipe rather than restoring a snapshot, so later promotions are not undone; `previous_recipe_json` is kept as an audit copy.
- **Missing fields are collected per step**, not across steps (see **Executor**).
- **CAPTCHA frames are allowed to load.** The apply browser lets reCAPTCHA and hCaptcha frames talk to their own servers so the page behaves normally. Nothing solves a challenge. A visible challenge is detected and handed to the person; invisible ones (badges, zero-height widgets) are ignored.
- **Gmail reconciliation is built.** When the Gmail sync auto-links an email whose router target is `applied` (an application confirmation) to a job whose latest attempt is `submitted_unverified`, and the email is not older than the submission, the attempt becomes `confirmed` and counts as evidence for the rules it used (`services/apply/reconcile.ts`). A failure there never stops the email from being tracked. Only emails the router auto-links (95% confidence or more) settle an attempt.
- **The always-review setting is built** as a per-person preference (`application_preferences`), toggled under Settings → Application Answers.
- **AI usage is recorded.** The apply container reports the token metadata of its Gemini calls (never the content) and the app server records them for the person who applied, so they appear under Settings → Gemini Usage. The careers worker now bundles the same real accounting module; with no account in the container it records nothing there.
- **Cover letters are written per job** when a form asks for a cover letter file and the person has none: a plain-text file (`cover-letter.txt`, accepted by the supported platforms) written from the job and a short candidate summary with the same generator used for other written answers, shown in full at review, editable, and uploaded exactly as approved. A cover letter file the person already has is used as is.
- **Fingerprint splits are logged.** Each new form fingerprint on a host logs the host and how many forms it already had, so the evidence for open question 1 accumulates.
- **Not built:** nothing in the list above remains; the extension and more platforms are under **Follow-up work**.
- **Residual network risk.** The apply browser checks every request against its policy and that the destination resolves to a public address, then lets the browser send it. Unlike the crawler it does not pin the resolved address, so a DNS answer that changes between the check and the connection is not caught. The container has no private network to reach.

### What was verified

- Unit and service tests (including the Gmail reconciliation hook and always-review): executor against an in-memory multi-step form with conditional fields, planner output validation, recipe evolution, the network policy, form extraction in jsdom, the attempt lifecycle on a real SQLite database with a scripted browser (including checkpoint, drift, lost-answer and cross-user cases), the Apply panel, and the Cloudflare coordinator.
- **Live, fill-only, on real public forms** (never submitted): Greenhouse, Lever and Ashby postings. This found and fixed several problems the fixtures could not: hidden shadow inputs duplicating custom dropdowns, a resume field labelled "Attach", comboboxes whose options only exist when opened, an invisible reCAPTCHA badge read as a challenge, an invisible hCaptcha frame read as a challenge, labels with the site's own asterisk, and assets blocked on Ashby's CDN. After the fixes the Greenhouse form was filled end to end (contact fields, resume upload, 100-option country dropdown, yes/no questions, a written answer) up to Submit, and the bundled apply worker returned a schema-valid response for it.
- **The submit path in a real browser, against a local form** (`apply/browser/submit.integration.test.ts`): a native multipart POST with the real file bytes, a field revealed by script and learned as conditional, a redirect to a confirmation page, exactly one POST after approval, none during the fill, and none when the form changed after approval. It skips where Chromium is not installed. It does not use the platform allowlist, so it does not exercise the network policy.\n- **Not exercised, by design:** a submission to a real third-party site, and so each platform's real confirmation page. **Decided 2026-11-29: the operator makes the first real submission.** The recipe's confirmation guard for Greenhouse, Lever and Ashby is therefore a best guess until the operator makes a first real submission against a posting they control, with review on. If it is wrong the outcome is `submitted_unverified`, never a false `confirmed`.

### Before deploying

1. Rebuild the container image (the Dockerfile now requires `orchestrator/dist/apply-worker/apply-worker.mjs`; CI builds it with `build:apply-worker`).
2. Migration `0013_application_attempts` runs automatically on deploy.
3. `APPLY_POOL_SIZE` (default 2) sets the number of `apply-N` container instances.
4. Roll out the Worker and container together: the Worker calls `/internal/apply/*`, which older containers do not have.

## Follow-up work (outside this plan)

These were always "later" and are not needed for the server-side flow.

- **Browser-extension executor. Decided 2026-11-29: not building it now.** If it is revived, the options were a bridge through the already signed-in Job-Ops tab (no new credential, needs the tab open) or a pairing token pasted into the extension (works with the tab closed, adds a long-lived credential and a new auth path). Runs the same recipes in the person's own browser session, which covers sign-in and CAPTCHA sites and leaves the final click to them. It needs an authenticated way for an extension to read recipes and values from a hosted deployment; the existing helper extension only talks to a local tab.
- **More platforms** (for example SmartRecruiters, Workable). Each needs its host allowlist entries, entry URL rule and confirmation guard, and a live fill-only check like the ones that shaped the three supported platforms. Forms built from shadow-DOM components would also need the extractor to look inside them.

## Testing

- Fixture forms (an in-memory multi-step form with conditional fields, validation errors, upload and multi-step navigation) drive executor and recipe-evolution tests without a browser. Real-form markup drives the extractor tests.
- Recipe schema tests reject unsafe patterns, non-allowlisted constants and unknown profile paths.
- Queue tests in Cloudflare (`cloudflare/src/scrape-coordinator.test.mjs`) cover the checkpoint rule; the attempt lifecycle tests cover the apply checkpoint.
- Cross-tenant tests: attempts, answers and screenshots are not visible to another user; recipes store no tenant ids and no values.
- Live fill-only runs against real public postings after any change to the extractor or the browser layer.

## Decided in review (2026-11-29)

- **Written answers:** kept as built. They are drafted, marked "Written for you", editable, always reviewed, and submitted exactly as shown.
- **Cover letters:** written per job (see **How it differs**).
- **Email reconciliation:** only emails the Gmail router auto-links (95% confidence or more) settle an unverified application. Lower-confidence emails stay in the tracking inbox to link by hand.
- **Usage accounting:** built.
- **Promotion threshold:** two confirmed submissions, then keep measuring.
- **Form identity:** keep the first-step fingerprint and measure splits from the log before changing it.
- **Revert tooling:** admin action built.
- **Browser extension:** not building it now.
- **First real submission:** the operator makes it.

## Open questions

1. **Which forms count as one form?** The fingerprint is the set of fields on the first step. On the Greenhouse form checked live it was identical across runs, but a company that adds a custom question starts a new recipe. Read the new-fingerprint log after some real use; if a host splits often, match recipes loosely (most of the first step in common), with tests that a wrong match cannot fill the wrong field.
2. **Is promotion at two confirmed submissions about right?** Watch the failure rate of promoted rules and the number of admin reverts. If either is high, raise the bar (for example require a second person for a rule one person introduced); if rules take too long to become trusted, lower it.
3. **Cover letter format.** A plain-text file is accepted by Greenhouse, Lever (which also takes pasted text) and Ashby (no cover letter field seen). If a form needs a PDF, the person provides one or finishes on the site; rendering a PDF letter is possible with the existing renderer but not built.
4. **Extension, revisited.** The extension is shelved. Revisit if many attempts end `needs_user_action` (login-gated sites, frequent CAPTCHAs); that rate is the evidence to collect.
5. **Confirmation checks.** The success checks for Greenhouse, Lever and Ashby are best guesses until the first real submissions. If one is wrong the attempt ends `submitted_unverified` (settled by the confirmation email when Gmail tracking is on) and the check should be corrected from what the real page shows.
