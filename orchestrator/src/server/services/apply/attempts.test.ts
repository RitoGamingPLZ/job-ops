import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSqliteTestDb } from "../../testing/sqlite-test-db";
import { fieldKey, questionKey } from "../../apply/form-model";
import type { ApplyRunRequest, ApplyRunResult } from "../../apply/wire";
import type { ApplyRunOutcome } from "../../apply/runner";
import type { FieldRule } from "../../apply/types";
import { emptyStats } from "../../apply/types";

const JOB_URL = "https://boards.greenhouse.io/acme/jobs/1";
const FINGERPRINT = "0a1b2c3d";
const CITY_KEY = fieldKey("City", "text", "city");
const WHY_KEY = fieldKey("Why us?", "textarea", "why");

const cityRule: FieldRule = {
  key: CITY_KEY,
  label: "City",
  locator: { css: 'input[name="city"]' },
  control: "text",
  required: true,
  source: { kind: "profile", path: "basics.location.city" },
  stats: emptyStats("llm"),
};

function result(overrides: Partial<ApplyRunResult> = {}): ApplyRunResult {
  return {
    status: "ready",
    missingFields: [],
    skippedFields: [],
    answers: [
      {
        stepIndex: 0,
        fieldKey: CITY_KEY,
        questionKey: "q:00000001",
        label: "City",
        control: "text",
        display: "London",
        sourceKind: "profile",
        origin: "planner",
        generated: false,
        askEvery: false,
      },
      {
        stepIndex: 0,
        fieldKey: WHY_KEY,
        questionKey: "q:00000002",
        label: "Why us?",
        control: "textarea",
        display: "Because it is great.",
        sourceKind: "generated",
        origin: "planner",
        generated: true,
        askEvery: false,
      },
    ],
    trace: [{ stepIndex: 0, action: "fill", fieldKey: CITY_KEY, outcome: "ok" }],
    plannerCalls: 1,
    reviewReasons: ["planner", "generated"],
    fingerprint: FINGERPRINT,
    patch: { steps: [{ stepId: "s0", rules: [cityRule] }] },
    usedRules: [{ key: CITY_KEY, trusted: false, ok: true, source: cityRule.source }],
    finalUrl: JOB_URL,
    ...overrides,
  };
}

describe("automated applications", () => {
  const database = useSqliteTestDb();
  let service: typeof import("./attempts");
  let jobsRepo: typeof import("../../repositories/jobs");
  let recipes: typeof import("../../repositories/apply-recipes");
  let attemptsRepo: typeof import("../../repositories/application-attempts");
  let answersRepo: typeof import("../../repositories/application-answers");
  let preferencesRepo: typeof import("../../repositories/application-preferences");
  let reconcile: typeof import("./reconcile");
  let db: Awaited<typeof import("../../db/index")>["db"];
  let schema: Awaited<typeof import("../../db/index")>["schema"];
  const requests: ApplyRunRequest[] = [];
  let script: (request: ApplyRunRequest) => Promise<ApplyRunOutcome> | ApplyRunOutcome;
  const transitionStage = vi.fn();
  const findLinks = vi.fn();
  const getJobsFromBoard = vi.fn();
  const stored = new Map<string, Uint8Array>();
  let jobId: string;

  // Loaded after the module reset so it is the same instance the service uses.
  let runWithRequestContext: (typeof import("@infra/request-context"))["runWithRequestContext"];
  const asUser = <T>(fn: () => T, userId = "user-1", tenantId = "tenant_default") =>
    runWithRequestContext({ tenantId, userId, requestId: "req-1" }, fn);

  async function until(id: string, statuses: string[]) {
    for (let index = 0; index < 200; index++) {
      const row = asUser(() => attemptsRepo.getApplicationAttemptRow(id));
      if (row && statuses.includes(row.status)) return row;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`attempt ${id} never reached ${statuses.join("/")}`);
  }

  const ok = (response: ApplyRunResult): ApplyRunOutcome => ({
    kind: "ok",
    response: { result: response, screenshotBase64: Buffer.from("png").toString("base64") },
  });

  beforeEach(async () => {
    ({ db, schema } = await database.open());
    requests.length = 0;
    transitionStage.mockReset();
    findLinks.mockReset().mockResolvedValue(null);
    getJobsFromBoard.mockReset().mockResolvedValue({ jobs: [] });
    stored.clear();
    script = () => ok(result());
    vi.doMock("../../apply/runner", () => ({
      getApplyRunner: async () => ({
        run: async (request: ApplyRunRequest) => {
          requests.push(request);
          return script(request);
        },
        findLinks,
      }),
    }));
    vi.doMock("@career-boards/greenhouse", async (importOriginal) => ({
      ...(await importOriginal<typeof import("@career-boards/greenhouse")>()),
      getJobsFromBoard,
    }));
    vi.doMock("@server/services/applicationTracking", () => ({ transitionStage }));
    vi.doMock("@server/services/profile", () => ({
      getProfile: async () => ({
        basics: { name: "Ada Lovelace", email: "ada@example.com", location: { city: "London" } },
      }),
    }));
    vi.doMock("@server/services/modelSelection", () => ({
      resolveLlmRuntimeSettings: async () => ({
        model: "m",
        provider: "openai",
        baseUrl: null,
        apiKey: "key",
        allowEnvironmentCredentials: false,
        allowCliProviders: false,
      }),
    }));
    vi.doMock("@server/services/pdf-storage", () => ({
      storedJobPdfExists: async () => true,
      readStoredJobPdf: async () => new Uint8Array([37, 80, 68, 70]),
    }));
    vi.doMock("@infra/blob-store", () => ({
      getBlobStore: () => ({
        put: async (key: string, body: Uint8Array) => void stored.set(key, body),
        get: async (key: string) => (stored.has(key) ? { body: stored.get(key) } : null),
        delete: async (key: string) => void stored.delete(key),
      }),
    }));
    ({ runWithRequestContext } = await import("@infra/request-context"));
    service = await import("./attempts");
    jobsRepo = await import("../../repositories/jobs");
    recipes = await import("../../repositories/apply-recipes");
    attemptsRepo = await import("../../repositories/application-attempts");
    answersRepo = await import("../../repositories/application-answers");
    preferencesRepo = await import("../../repositories/application-preferences");
    reconcile = await import("./reconcile");
    db.insert(schema.users).values({ id: "user-1", username: "ada" }).run();
    db.insert(schema.users).values({ id: "user-2", username: "bob" }).run();
    const job = await asUser(() =>
      jobsRepo.createJob({
        source: "manual",
        title: "Engineer",
        employer: "Acme",
        jobUrl: JOB_URL,
      }),
    );
    jobId = job.id;
  });

  afterEach(async () => {
    vi.doUnmock("../../apply/runner");
    vi.doUnmock("@career-boards/greenhouse");
    await database.close();
  });

  it("fills the form, learns rules as candidates, and waits for the person to approve", async () => {
    const attempt = await asUser(() => service.startApplication(jobId));
    expect(attempt.status).toBe("running");
    const row = await until(attempt.id, ["awaiting_approval"]);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ mode: "fill", platform: "greenhouse", entryUrl: JOB_URL });
    // Values go to the browser, never into the recipe.
    expect(requests[0].values.profile["basics.location.city"]).toBe("London");
    expect(JSON.parse(row.reviewReasonsJson)).toEqual(["planner", "generated"]);
    expect(row.submitStartedAt).toBeNull();
    const bundle = recipes.loadRecipeBundle("greenhouse", "boards.greenhouse.io");
    expect(bundle.forms).toHaveLength(1);
    expect(bundle.forms[0].candidates.map((rule) => rule.label)).toEqual(["City"]);
    expect(JSON.stringify(bundle)).not.toContain("London");
    expect(stored.size).toBe(1); // the screenshot, for review
  });

  it("lets the person edit a cover letter the assistant wrote, and submits their text", async () => {
    const COVER_KEY = fieldKey("Cover letter", "file", "cover_letter");
    const base = result();
    script = () =>
      ok({
        ...base,
        answers: [
          ...base.answers,
          {
            stepIndex: 0,
            fieldKey: COVER_KEY,
            questionKey: "q:00000003",
            label: "Cover letter",
            control: "file",
            display: "Dear team, draft.",
            sourceKind: "generated",
            origin: "planner",
            generated: true,
            askEvery: false,
          },
        ],
      });
    const attempt = await asUser(() => service.startApplication(jobId));
    await until(attempt.id, ["awaiting_approval"]);
    // A resume (an upload the assistant did not write) still cannot be edited.
    await expect(
      asUser(() =>
        service.approveApplication(attempt.id, { [fieldKey("Resume", "file", "resume")]: "x" }),
      ),
    ).rejects.toThrow(/cannot be edited/);
    script = () => ok(result({ status: "confirmed", reviewReasons: [], patch: null }));
    await asUser(() =>
      service.approveApplication(attempt.id, { [COVER_KEY]: "My own cover letter" }),
    );
    await until(attempt.id, ["confirmed"]);
    const submit = requests.find((request) => request.mode === "submit");
    expect(submit?.approved?.[COVER_KEY]).toBe("My own cover letter");
    // Written answers the person did not touch are submitted exactly as they saw them.
    expect(submit?.approved?.[WHY_KEY]).toBe("Because it is great.");
  });

  it("records the AI usage the browser reports, for the person who applied", async () => {
    script = () => ({
      kind: "ok",
      response: {
        result: result(),
        usage: [
          {
            model: "gemini-3-flash-preview",
            baseUrl: "https://generativelanguage.googleapis.com",
            payload: {
              modelVersion: "gemini-3-flash-preview",
              usageMetadata: {
                promptTokenCount: 100,
                candidatesTokenCount: 20,
                totalTokenCount: 120,
              },
            },
          },
        ],
      },
    });
    const attempt = await asUser(() => service.startApplication(jobId));
    await until(attempt.id, ["awaiting_approval"]);
    const rows = db.select().from(schema.geminiUsage).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tenantId: "tenant_default",
      userId: "user-1",
      model: "gemini-3-flash-preview",
      totalTokens: 120,
    });
  });

  it("submits exactly what was approved, writes the checkpoint first, and marks the job applied", async () => {
    const attempt = await asUser(() => service.startApplication(jobId));
    await until(attempt.id, ["awaiting_approval"]);
    script = (request) => {
      // The checkpoint is on disk before the browser is asked to submit.
      const current = asUser(() => attemptsRepo.getApplicationAttemptRow(attempt.id));
      expect(current?.status).toBe("submitting");
      expect(current?.submitStartedAt).toBeTruthy();
      expect(request).toMatchObject({
        mode: "submit",
        expectedFingerprint: FINGERPRINT,
        llm: null,
      });
      return ok(result({ status: "confirmed", reviewReasons: [], patch: null }));
    };
    await asUser(() => service.approveApplication(attempt.id, { [WHY_KEY]: "Edited by me" }));
    const row = await until(attempt.id, ["confirmed"]);
    expect(requests[1].approved).toEqual({ [WHY_KEY]: "Edited by me" });
    expect(row.confirmedAt).toBeTruthy();
    expect(transitionStage).toHaveBeenCalledWith(jobId, "applied");
    expect(stored.size).toBe(0); // screenshot removed once it no longer matters
  });

  it("accepts a late browser confirmation after stale settlement", async () => {
    const attempt = await asUser(() => service.startApplication(jobId));
    await until(attempt.id, ["awaiting_approval"]);
    script = () => {
      asUser(() =>
        attemptsRepo.transitionApplicationAttempt(attempt.id, ["submitting"], {
          status: "submitted_unverified",
        }),
      );
      return ok(result({ status: "confirmed" }));
    };
    await asUser(() => service.approveApplication(attempt.id));
    await until(attempt.id, ["confirmed"]);
    expect(transitionStage).toHaveBeenCalledTimes(1);
  });

  it("preserves post-submit validation errors as an uncertain outcome", async () => {
    const attempt = await asUser(() => service.startApplication(jobId));
    await until(attempt.id, ["awaiting_approval"]);
    script = () =>
      ok(
        result({
          status: "unverified",
          reasonCode: "validation_error",
          validationErrors: [{ fieldKey: "phone", label: "Phone" }],
        }),
      );
    await asUser(() => service.approveApplication(attempt.id));
    const row = await until(attempt.id, ["submitted_unverified"]);
    expect(row.errorMessage).toContain("Phone");
    expect(transitionStage).not.toHaveBeenCalled();
  });

  it("never retries after the checkpoint: a lost answer means unverified, not failed", async () => {
    const attempt = await asUser(() => service.startApplication(jobId));
    await until(attempt.id, ["awaiting_approval"]);
    script = () => {
      throw new Error("connection reset");
    };
    await asUser(() => service.approveApplication(attempt.id));
    const row = await until(attempt.id, ["submitted_unverified"]);
    expect(row.errorCode).toBe("outcome_unknown");
    expect(requests.filter((request) => request.mode === "submit")).toHaveLength(1);
    expect(transitionStage).not.toHaveBeenCalled();
  });

  it("lets the person retry when the browser never began the submission", async () => {
    const attempt = await asUser(() => service.startApplication(jobId));
    await until(attempt.id, ["awaiting_approval"]);
    script = () => ({ kind: "unavailable", message: "starting", notStarted: true });
    await asUser(() => service.approveApplication(attempt.id));
    const row = await until(attempt.id, ["awaiting_approval"]);
    expect(row.submitStartedAt).toBeNull();
    expect(row.errorCode).toBe("browser_unavailable");
  });

  it("will not approve twice or after cancelling", async () => {
    const attempt = await asUser(() => service.startApplication(jobId));
    await until(attempt.id, ["awaiting_approval"]);
    script = () => new Promise<ApplyRunOutcome>(() => undefined); // never answers
    await asUser(() => service.approveApplication(attempt.id));
    await expect(asUser(() => service.approveApplication(attempt.id))).rejects.toThrow(
      /not waiting/,
    );
    await expect(asUser(() => service.cancelApplication(attempt.id))).rejects.toThrow(/no longer/);
  });

  it("asks for missing answers, saves them for next time, and reruns", async () => {
    script = () =>
      ok(
        result({
          status: "needs_input",
          trace: [{ stepIndex: 0, action: "missing", fieldKey: CITY_KEY, outcome: "failed" }],
          missingFields: [
            {
              fieldKey: fieldKey("Sponsorship?", "select", "q1"),
              questionKey: questionKey("Sponsorship?", "select", ["Yes", "No"]),
              label: "Sponsorship?",
              control: "select",
              options: ["Yes", "No"],
              required: true,
              stepIndex: 0,
              reason: "no_source",
            },
          ],
        }),
      );
    const attempt = await asUser(() => service.startApplication(jobId));
    const waiting = await until(attempt.id, ["needs_input"]);
    const missing = JSON.parse(waiting.missingFieldsJson)[0];
    await expect(
      asUser(() =>
        service.answerMissingFields(attempt.id, [
          { questionKey: "q:deadbeef", label: "x", control: "text", answer: "y" },
        ]),
      ),
    ).rejects.toThrow(/not part of this application/);

    script = () => ok(result());
    await asUser(() =>
      service.answerMissingFields(attempt.id, [
        {
          questionKey: missing.questionKey,
          label: missing.label,
          control: "select",
          options: ["Yes", "No"],
          answer: "No",
        },
      ]),
    );
    await until(attempt.id, ["awaiting_approval"]);
    const trace = asUser(() => service.getLatestApplication(jobId))?.trace ?? [];
    expect(trace).toContainEqual(expect.objectContaining({ code: "missing", stepIndex: 0 }));
    expect(trace.map((entry) => entry.code)).toEqual(
      expect.arrayContaining(["form_needs_answers", "saved_form_reused", "form_ready"]),
    );
    expect(trace.at(-1)?.code).toBe("form_ready");
    expect(requests[1].values.answers).toEqual([
      expect.objectContaining({ questionKey: missing.questionKey, answer: "No" }),
    ]);
    expect(asUser(() => answersRepo.listApplicationAnswers())).toHaveLength(1);
    // Saved answers belong to one person.
    expect(asUser(() => answersRepo.listApplicationAnswers(), "user-2")).toHaveLength(0);
  });

  it("hands CAPTCHAs back to the person", async () => {
    script = () =>
      ok(result({ status: "needs_user_action", blockers: ["captcha"], answers: [], patch: null }));
    const attempt = await asUser(() => service.startApplication(jobId));
    const row = await until(attempt.id, ["needs_user_action"]);
    expect(JSON.parse(row.blockersJson)).toEqual(["captcha"]);
    expect(row.errorMessage).toMatch(/Finish on the company's site/);
  });

  it("brings a changed form back for review instead of submitting it", async () => {
    const attempt = await asUser(() => service.startApplication(jobId));
    await until(attempt.id, ["awaiting_approval"]);
    let calls = 0;
    script = (request) => {
      calls++;
      return request.mode === "submit"
        ? ok(
            result({
              status: "drifted",
              reasonCode: "fingerprint_changed",
              reviewReasons: ["drift"],
            }),
          )
        : ok(result({ reviewReasons: [] }));
    };
    await asUser(() => service.approveApplication(attempt.id));
    const row = await until(attempt.id, ["awaiting_approval"]);
    expect(calls).toBe(2); // the failed submit, then a fresh fill
    expect(JSON.parse(row.reviewReasonsJson)).toContain("drift");
    expect(row.submitStartedAt).toBeNull();
    expect(transitionStage).not.toHaveBeenCalled();
  });

  it("explains an unsupported form instead of guessing", async () => {
    findLinks.mockResolvedValue([]);
    const job = await asUser(() =>
      jobsRepo.createJob({
        source: "manual",
        title: "Other",
        employer: "Co",
        jobUrl: "https://careers.example.com/1",
      }),
    );
    const attempt = await asUser(() => service.startApplication(job.id));
    const row = await until(attempt.id, ["failed"]);
    expect(row.errorCode).toBe("unsupported_platform");
    expect(asUser(() => service.getLatestApplication(job.id))?.trace).toEqual([
      { seq: 0, code: "direct_form_missing" },
      { seq: 1, code: "employer_lookup_skipped" },
      { seq: 2, code: "posting_links_missing" },
      { seq: 3, code: "form_not_found" },
    ]);
    expect(requests).toHaveLength(0);
  });

  it("fills the matching employer Greenhouse posting without opening the aggregator", async () => {
    const aggregator = "https://board.example/listing/123";
    const employer = "https://acme.example/careers";
    const job = await asUser(() =>
      jobsRepo.createJob({
        source: "manual",
        title: "Engineer",
        employer: "Acme",
        employerUrl: employer,
        jobUrl: aggregator,
        applicationLink: aggregator,
        location: "Toronto, ON",
      }),
    );
    findLinks.mockResolvedValue(["https://job-boards.greenhouse.io/acme"]);
    getJobsFromBoard.mockResolvedValue({
      jobs: [
        {
          title: "Engineer",
          externalId: "2",
          locationText: "London",
          jobUrl: "https://boards.greenhouse.io/acme/jobs/2",
        },
        { title: "Engineer", externalId: "1", locationText: "Toronto, ON", jobUrl: JOB_URL },
      ],
    });

    await expect(
      asUser(() => service.startApplication(job.id), "user-1", "other-tenant"),
    ).rejects.toThrow("Job not found");
    expect(findLinks).not.toHaveBeenCalled();
    expect(getJobsFromBoard).not.toHaveBeenCalled();

    const attempt = await asUser(() => service.startApplication(job.id));
    const row = await until(attempt.id, ["awaiting_approval"]);
    expect(row.applyUrl).toBe(JOB_URL);
    expect(requests).toHaveLength(1);
    expect(requests[0].entryUrl).toBe(JOB_URL);
    expect(findLinks).toHaveBeenCalledExactlyOnceWith(
      employer,
      expect.objectContaining({ jobTitle: "Engineer", requestId: "req-1" }),
    );
  });

  it("stops before starting the browser when two official postings match", async () => {
    const job = await asUser(() =>
      jobsRepo.createJob({
        source: "manual",
        title: "Engineer",
        employer: "Acme",
        jobUrl: "https://board.example/listing/123",
        employerUrl: "https://job-boards.greenhouse.io/acme",
      }),
    );
    getJobsFromBoard.mockResolvedValue({
      jobs: [
        { title: "Engineer", externalId: "1", jobUrl: JOB_URL },
        { title: "Engineer", externalId: "2", jobUrl: "https://boards.greenhouse.io/acme/jobs/2" },
      ],
    });

    const attempt = await asUser(() => service.startApplication(job.id));
    expect((await until(attempt.id, ["failed"])).errorCode).toBe("unsupported_platform");
    expect(
      asUser(() => service.getLatestApplication(job.id))?.trace.map(({ code }) => code),
    ).toEqual([
      "direct_form_missing",
      "employer_links_found",
      "multiple_matches",
      "form_not_found",
    ]);
    expect(requests).toHaveLength(0);
  });

  it("allows one open application per job and a daily limit", async () => {
    script = () => new Promise<ApplyRunOutcome>(() => undefined);
    await asUser(() => service.startApplication(jobId));
    await expect(asUser(() => service.startApplication(jobId))).rejects.toThrow(
      /already in progress/,
    );
    for (let index = 0; index < 20; index++)
      db.insert(schema.applicationAttempts)
        .values({
          id: `old-${index}`,
          tenantId: "tenant_default",
          userId: "user-1",
          jobId,
          status: "failed",
        })
        .run();
    const other = await asUser(() =>
      jobsRepo.createJob({
        source: "manual",
        title: "B",
        employer: "B",
        jobUrl: "https://boards.greenhouse.io/b/jobs/2",
      }),
    );
    await expect(asUser(() => service.startApplication(other.id))).rejects.toThrow(
      /Daily application limit/,
    );
  });

  it("keeps one person's attempts invisible to another", async () => {
    const attempt = await asUser(() => service.startApplication(jobId));
    await until(attempt.id, ["awaiting_approval"]);
    expect(asUser(() => service.getLatestApplication(jobId), "user-2")).toBeNull();
    expect(asUser(() => service.getLatestApplication(jobId), "user-1", "other-tenant")).toBeNull();
    asUser(
      () =>
        attemptsRepo.appendApplicationAttemptSteps(
          attempt.id,
          ["awaiting_approval"],
          [{ stepIndex: -1, action: "form_not_found", outcome: "recorded" }],
        ),
      "user-1",
      "other-tenant",
    );
    expect(asUser(() => service.getLatestApplication(jobId))?.trace.at(-1)?.code).toBe(
      "form_ready",
    );
    await expect(asUser(() => service.cancelApplication(attempt.id), "user-2")).rejects.toThrow(
      /not found/i,
    );
    await expect(
      asUser(() => service.readApplicationScreenshot(attempt.id), "user-2"),
    ).rejects.toThrow(/not found/i);
  });

  it("settles an attempt whose process was lost instead of leaving it spinning", async () => {
    const old = new Date(Date.now() - 30 * 60_000).toISOString();
    db.insert(schema.applicationAttempts)
      .values({
        id: "lost-fill",
        tenantId: "tenant_default",
        userId: "user-1",
        jobId,
        status: "running",
        updatedAt: old,
      })
      .run();
    expect(asUser(() => service.getLatestApplication(jobId))?.status).toBe("failed");
    db.update(schema.applicationAttempts).set({ status: "submitting", updatedAt: old }).run();
    const latest = asUser(() => service.getLatestApplication(jobId));
    expect(latest?.status).toBe("submitted_unverified");
  });

  it("promotes a rule after its second confirmed application, then submits that form without review", async () => {
    const confirm = async () => {
      const attempt = await asUser(() => service.startApplication(jobId));
      await until(attempt.id, ["awaiting_approval"]);
      script = () => ok(result({ status: "confirmed", reviewReasons: [], patch: null }));
      await asUser(() => service.approveApplication(attempt.id));
      await until(attempt.id, ["confirmed"]);
      // The same job cannot be applied to twice; reopen it for the next run.
      db.update(schema.jobs).set({ status: "ready" }).run();
      script = () => ok(result());
    };
    await confirm();
    // One confirmed application is evidence, not yet trust: the rule is still a candidate.
    const afterOne = recipes.loadRecipeBundle("greenhouse", "boards.greenhouse.io").forms[0];
    expect(afterOne.recipe.steps).toHaveLength(0);
    expect(afterOne.candidates).toHaveLength(1);
    await confirm();
    const form = recipes.loadRecipeBundle("greenhouse", "boards.greenhouse.io").forms[0];
    // A second confirmed application: the rule joins the recipe, and later runs keep measuring it.
    expect(form.recipe.steps.flatMap((step) => step.fields).map((rule) => rule.label)).toEqual([
      "City",
    ]);
    expect(form.candidates).toHaveLength(0);

    // Shared recipes and their evidence hold no tenant ids and none of the person's values.
    const shared = JSON.stringify([
      db.select().from(schema.applyRecipes).all(),
      db.select().from(schema.applyRecipePatches).all(),
    ]);
    expect(shared).not.toContain("tenant_default");
    expect(shared).not.toContain("user-1");
    expect(shared).not.toContain("London");
    expect(shared).not.toContain("Because it is great");

    // The next fill uses only trusted rules and saved values: no review, straight to Submit.
    script = (request) =>
      request.mode === "fill"
        ? ok(
            result({
              reviewReasons: [],
              plannerCalls: 0,
              patch: null,
              answers: [],
              usedRules: [{ key: CITY_KEY, trusted: true, ok: true, source: cityRule.source }],
            }),
          )
        : ok(result({ status: "confirmed", reviewReasons: [], patch: null }));
    const third = await asUser(() => service.startApplication(jobId));
    const row = await until(third.id, ["confirmed"]);
    expect(JSON.parse(row.reviewReasonsJson)).toEqual([]);
    expect(requests.at(-2)?.mode).toBe("fill");
    expect(requests.at(-1)?.mode).toBe("submit");
  });

  it("stops for review on every application when the person asked for that", async () => {
    asUser(() => preferencesRepo.saveApplicationPreferences({ alwaysReview: true }));
    expect(asUser(() => preferencesRepo.getApplicationPreferences())).toEqual({
      alwaysReview: true,
    });
    // Another person's preference is their own.
    expect(asUser(() => preferencesRepo.getApplicationPreferences(), "user-2")).toEqual({
      alwaysReview: false,
    });
    // A run with nothing new and no written answers would normally submit without stopping.
    script = () =>
      ok(
        result({
          reviewReasons: [],
          plannerCalls: 0,
          patch: null,
          answers: [],
          usedRules: [],
        }),
      );
    const attempt = await asUser(() => service.startApplication(jobId));
    const row = await until(attempt.id, ["awaiting_approval"]);
    expect(JSON.parse(row.reviewReasonsJson)).toEqual(["always_review"]);
    expect(requests.every((request) => request.mode === "fill")).toBe(true);
  });

  it("always stops for the person when an agent started the application", async () => {
    // Nothing else would ask for review: a run with no model and no new rules submits directly.
    script = () => ok(result({ reviewReasons: [], usedRules: [], patch: null }));
    const attempt = await runWithRequestContext(
      { tenantId: "tenant_default", userId: "user-1", requestId: "req-1", viaAgent: true },
      () => service.startApplication(jobId),
    );
    const row = await until(attempt.id, ["awaiting_approval"]);
    expect(JSON.parse(row.reviewReasonsJson)).toEqual(["always_review"]);
    expect(requests.map((request) => request.mode)).toEqual(["fill"]);
  });

  describe("with billing on", () => {
    beforeEach(() => vi.stubEnv("JOBOPS_BILLING_ENABLED", "true"));
    afterEach(() => vi.unstubAllEnvs());
    const spent = async () => {
      const usage = await import("../hosted-usage");
      return (await asUser(() => usage.getHostedUsageSummary())).spentMills;
    };

    it("charges an application once, even when it is started twice at the same time", async () => {
      const results = await Promise.allSettled([
        asUser(() => service.startApplication(jobId)),
        asUser(() => service.startApplication(jobId)),
      ]);
      const started = results.flatMap((entry) =>
        entry.status === "fulfilled" ? [entry.value] : [],
      );
      expect(started).toHaveLength(1);
      await until(started[0].id, ["awaiting_approval"]);
      await vi.waitFor(async () => expect(await spent()).toBe(200));
      expect(requests).toHaveLength(1);
    });

    it("does not charge when there was no browser to run it", async () => {
      script = () => ({ kind: "unavailable", message: "starting" }) as ApplyRunOutcome;
      const attempt = await asUser(() => service.startApplication(jobId));
      await until(attempt.id, ["failed"]);
      await vi.waitFor(async () => expect(await spent()).toBe(0));
    });

    it("limits how often one charge can fill the form again", async () => {
      const question = {
        fieldKey: WHY_KEY,
        questionKey: "q:00000002",
        label: "Why us?",
        control: "textarea" as const,
        required: true,
        stepIndex: 0,
        reason: "no_source" as const,
      };
      script = () => ok(result({ status: "needs_input", missingFields: [question] }));
      const attempt = await asUser(() => service.startApplication(jobId));
      const answer = () =>
        asUser(() =>
          service.answerMissingFields(attempt.id, [
            { questionKey: "q:00000002", label: "Why us?", control: "textarea", answer: "" },
          ]),
        );
      await until(attempt.id, ["needs_input"]);
      for (let fills = 1; fills < 6; fills++) {
        await answer();
        await until(attempt.id, ["needs_input"]);
      }
      await expect(answer()).rejects.toMatchObject({ status: 409 });
      expect(requests).toHaveLength(6);

      vi.stubEnv("JOBOPS_BILLING_ENABLED", "false");
      await answer();
      await until(attempt.id, ["needs_input"]);
      expect(requests).toHaveLength(7);
    });
  });

  describe("an application whose outcome was unknown", () => {
    async function unverified() {
      const attempt = await asUser(() => service.startApplication(jobId));
      await until(attempt.id, ["awaiting_approval"]);
      script = () => {
        throw new Error("connection reset");
      };
      await asUser(() => service.approveApplication(attempt.id));
      return until(attempt.id, ["submitted_unverified"]);
    }

    it("is settled by the site's confirmation email, and counts as evidence for its rules", async () => {
      const row = await unverified();
      const sentAt = Date.parse(row.submittedAt as string);
      expect(asUser(() => reconcile.reconcileApplicationFromEmail(jobId, sentAt + 60_000))).toBe(
        true,
      );
      const settled = asUser(() => attemptsRepo.getApplicationAttemptRow(row.id));
      expect(settled?.status).toBe("confirmed");
      expect(settled?.confirmedAt).toBeTruthy();
      expect(asUser(() => service.getLatestApplication(jobId))?.trace.at(-1)?.code).toBe(
        "submission_confirmed",
      );
      expect(
        db
          .select()
          .from(schema.applyRecipePatches)
          .all()
          .map((patch) => patch.successes),
      ).toEqual([1]);
      // Settling twice does nothing.
      expect(asUser(() => reconcile.reconcileApplicationFromEmail(jobId, sentAt + 120_000))).toBe(
        false,
      );
    });

    it("ignores an email that arrived before the application was sent", async () => {
      const row = await unverified();
      const sentAt = Date.parse(row.submittedAt as string);
      expect(asUser(() => reconcile.reconcileApplicationFromEmail(jobId, sentAt - 3_600_000))).toBe(
        false,
      );
      expect(asUser(() => attemptsRepo.getApplicationAttemptRow(row.id))?.status).toBe(
        "submitted_unverified",
      );
    });

    it("only settles the attempt of the person the email belongs to", async () => {
      const row = await unverified();
      const sentAt = Date.parse(row.submittedAt as string);
      expect(
        asUser(() => reconcile.reconcileApplicationFromEmail(jobId, sentAt + 60_000), "user-2"),
      ).toBe(false);
      expect(asUser(() => attemptsRepo.getApplicationAttemptRow(row.id))?.status).toBe(
        "submitted_unverified",
      );
    });
  });
});
