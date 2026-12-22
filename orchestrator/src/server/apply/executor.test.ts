import { describe, expect, it, vi } from "vitest";
import { executeApply, type ExecuteInput } from "./executor";
import { fieldKey, questionKey } from "./form-model";
import type { Planner, PlannedAction } from "./planner";
import { type FakeField, FakeForm, ruleFor } from "./testing/fake-form";
import { type ApplyRecipe, emptyStats, type FieldRule, type FieldSource } from "./types";
import type { ApplyValues } from "./values";

const FIRST: FakeField = {
  label: "First Name",
  control: "text",
  name: "first_name",
  required: true,
};
const EMAIL: FakeField = { label: "Email", control: "email", name: "email", required: true };
const RESUME: FakeField = { label: "Resume/CV", control: "file", name: "resume", required: true };
const AUTH: FakeField = {
  label: "Are you legally authorized to work in the US?",
  control: "select",
  name: "q_auth",
  required: true,
  options: ["Yes", "No"],
};
const VISA: FakeField = {
  label: "Which visa do you hold?",
  control: "text",
  name: "q_visa",
  required: true,
  revealWhen: { label: AUTH.label, value: "No" },
};
const WHY: FakeField = { label: "Why us?", control: "textarea", name: "q_why", required: false };

const values: ApplyValues = {
  profile: { "basics.firstName": "Ada", "basics.email": "ada@example.com" },
  answers: [],
  documents: { resume: { name: "ada.pdf", bytesBase64: Buffer.from("pdf").toString("base64") } },
};

function singlePage(fields: FakeField[]) {
  return new FakeForm([{ heading: "Apply", fields, advance: "submit" }]);
}

function recipeWith(rules: FieldRule[]): ApplyRecipe {
  return {
    platform: "greenhouse",
    scope: { kind: "platform" },
    version: 1,
    steps: [
      {
        id: "s0",
        guard: { requiredLocators: [] },
        fields: rules,
        advance: { kind: "submit", locator: { role: "button", name: "Submit application" } },
      },
    ],
    success: {},
    stats: emptyStats("learner"),
  };
}

const profile = (path: "basics.firstName" | "basics.email"): FieldSource => ({
  kind: "profile",
  path,
});
const trustedRules = [
  ruleFor(FIRST, profile("basics.firstName")),
  ruleFor(EMAIL, profile("basics.email")),
  ruleFor(RESUME, { kind: "document", doc: "resume" }),
];

function planner(map: Record<string, FieldSource | "ask">): Planner & { calls: number } {
  const instance = {
    calls: 0,
    async plan(input: Parameters<Planner["plan"]>[0]): Promise<PlannedAction[]> {
      instance.calls++;
      return input.fields.flatMap((field): PlannedAction[] => {
        const choice = map[field.label];
        if (!choice) return [];
        return choice === "ask"
          ? [{ fieldKey: field.key, ask: true }]
          : [{ fieldKey: field.key, source: choice }];
      });
    },
  };
  return instance;
}

function input(page: FakeForm, overrides: Partial<ExecuteInput> = {}): ExecuteInput {
  return {
    mode: "fill",
    page,
    entryUrl: "https://boards.greenhouse.io/acme/jobs/1",
    recipe: recipeWith(trustedRules),
    candidates: [],
    values,
    planner: null,
    generator: null,
    limits: { successWaitMs: 0 },
    ...overrides,
  };
}

describe("executeApply with a trusted recipe", () => {
  it("fills the form without the model and stops before Submit", async () => {
    const page = singlePage([FIRST, EMAIL, RESUME]);
    const result = await executeApply(input(page));
    expect(result.status).toBe("ready");
    expect(result.plannerCalls).toBe(0);
    expect(result.reviewReasons).toEqual([]);
    expect(result.patch).toBeNull();
    expect(page.values.get("First Name")).toBe("Ada");
    expect(page.uploads.get("Resume/CV")).toBe("ada.pdf");
    expect(page.submitClicks).toBe(0);
    expect(result.answers.map((answer) => answer.display)).toContain("Ada");
    expect(result.usedRules.every((rule) => rule.trusted && rule.ok)).toBe(true);
  });

  it("matches a rule by label when the field's name attribute changed", async () => {
    const renamed: FakeField = { ...FIRST, name: "applicant_first_name" };
    const page = singlePage([renamed, EMAIL, RESUME]);
    const result = await executeApply(input(page));
    expect(result.status).toBe("ready");
    expect(page.values.get("First Name")).toBe("Ada");
  });

  it("hands a blocker such as a CAPTCHA to the user", async () => {
    const page = singlePage([FIRST]);
    page.blockers = ["captcha"];
    const result = await executeApply(input(page));
    expect(result.status).toBe("needs_user_action");
    expect(result.blockers).toEqual(["captcha"]);
    expect(page.fillCalls).toBe(0);
  });
});

describe("executeApply learning", () => {
  it("asks the model about unfamiliar fields once, records them and asks for review", async () => {
    const page = singlePage([FIRST, EMAIL, RESUME, WHY]);
    const model = planner({ "Why us?": { kind: "generated", prompt: "why_company" } });
    const generator = { generate: vi.fn().mockResolvedValue("Because it is great.") };
    const result = await executeApply(
      input(page, { recipe: recipeWith(trustedRules.slice(0, 2)), planner: model, generator }),
    );
    // The resume field has no rule, so the model is asked for both new fields in one call.
    expect(model.calls).toBe(1);
    expect(result.status).toBe("needs_input");
    expect(result.reviewReasons).toContain("planner");
    expect(result.missingFields.map((field) => field.label)).toEqual(["Resume/CV"]);
  });

  it("records what the model decided as candidate rules and marks generated answers", async () => {
    const page = singlePage([FIRST, WHY]);
    const model = planner({
      "First Name": profile("basics.firstName"),
      "Why us?": { kind: "generated", prompt: "why_company" },
    });
    const generator = { generate: vi.fn().mockResolvedValue("Because it is great.") };
    const result = await executeApply(input(page, { recipe: null, planner: model, generator }));
    expect(result.status).toBe("ready");
    expect(result.reviewReasons).toEqual(expect.arrayContaining(["planner", "generated"]));
    expect(result.answers.find((answer) => answer.label === "Why us?")?.generated).toBe(true);
    const rules = result.patch?.steps.flatMap((step) => step.rules) ?? [];
    expect(rules.map((rule) => rule.source.kind).sort()).toEqual(["generated", "profile"]);
    // Recipes carry sources, never values.
    expect(JSON.stringify(result.patch)).not.toContain("Ada");
    expect(JSON.stringify(result.patch)).not.toContain("Because it is great");
  });

  it("learns when a field appears: the conditional branch is recorded on the new rule", async () => {
    const authRule = ruleFor(AUTH, {
      kind: "answer",
      questionKey: questionKey(AUTH.label, "select", AUTH.options),
    });
    const page = singlePage([FIRST, AUTH, VISA]);
    const model = planner({
      [VISA.label]: { kind: "answer", questionKey: questionKey(VISA.label, "text") },
    });
    const answered: ApplyValues = {
      ...values,
      answers: [
        {
          questionKey: questionKey(AUTH.label, "select", AUTH.options),
          label: AUTH.label,
          answer: "No",
          askEveryTime: false,
        },
        {
          questionKey: questionKey(VISA.label, "text"),
          label: VISA.label,
          answer: "H-1B",
          askEveryTime: false,
        },
      ],
    };
    const result = await executeApply(
      input(page, {
        recipe: recipeWith([ruleFor(FIRST, profile("basics.firstName")), authRule]),
        planner: model,
        values: answered,
      }),
    );
    expect(result.status).toBe("ready");
    expect(page.values.get(VISA.label)).toBe("H-1B");
    const visa = result.patch?.steps
      .flatMap((step) => step.rules)
      .find((rule) => rule.label === VISA.label);
    expect(visa?.visibleWhen).toEqual({
      field: fieldKey(AUTH.label, "select", AUTH.name),
      op: "equals",
      value: "No",
    });
  });

  it("runs a candidate rule without the model but still asks for review", async () => {
    const page = singlePage([FIRST]);
    const candidate = ruleFor(FIRST, profile("basics.firstName"));
    const result = await executeApply(input(page, { recipe: null, candidates: [candidate] }));
    expect(result.status).toBe("ready");
    expect(result.plannerCalls).toBe(0);
    expect(result.reviewReasons).toEqual(["candidate_rule"]);
    expect(result.usedRules).toEqual([
      { key: candidate.key, trusted: false, ok: true, source: candidate.source },
    ]);
  });

  it("falls back to an alternative rule when the best one has no value", async () => {
    const page = singlePage([FIRST]);
    const rule: FieldRule = {
      ...ruleFor(FIRST, profile("basics.email")),
      alternatives: [{ ...ruleFor(FIRST, profile("basics.firstName")) }],
    };
    const noEmail: ApplyValues = { ...values, profile: { "basics.firstName": "Ada" } };
    const result = await executeApply(input(page, { recipe: recipeWith([rule]), values: noEmail }));
    expect(result.status).toBe("ready");
    expect(page.values.get("First Name")).toBe("Ada");
  });
});

describe("executeApply with missing information", () => {
  it("lists every missing required field, does not advance, and keeps optional gaps out of the way", async () => {
    const page = singlePage([FIRST, EMAIL, AUTH, WHY]);
    const model = planner({ [AUTH.label]: "ask" });
    const noProfile: ApplyValues = { ...values, profile: {} };
    const result = await executeApply(input(page, { planner: model, values: noProfile }));
    expect(result.status).toBe("needs_input");
    expect(result.missingFields.map((field) => field.label)).toEqual([
      "First Name",
      "Email",
      AUTH.label,
    ]);
    expect(result.missingFields[2]).toMatchObject({
      options: ["Yes", "No"],
      questionKey: questionKey(AUTH.label, "select", AUTH.options),
      reason: "no_source",
    });
    expect(result.skippedFields.map((field) => field.label)).toEqual(["Why us?"]);
    expect(page.submitClicks).toBe(0);
  });

  it("reports an answer that does not match any option instead of guessing", async () => {
    const page = singlePage([AUTH]);
    const key = questionKey(AUTH.label, "select", AUTH.options);
    const result = await executeApply(
      input(page, {
        recipe: recipeWith([ruleFor(AUTH, { kind: "answer", questionKey: key })]),
        values: {
          ...values,
          answers: [{ questionKey: key, label: AUTH.label, answer: "Maybe", askEveryTime: false }],
        },
      }),
    );
    expect(result.status).toBe("needs_input");
    expect(result.missingFields[0].reason).toBe("no_option");
  });

  it("flags an ask-every-time answer for review", async () => {
    const page = singlePage([AUTH]);
    const key = questionKey(AUTH.label, "select", AUTH.options);
    const result = await executeApply(
      input(page, {
        recipe: recipeWith([ruleFor(AUTH, { kind: "answer", questionKey: key })]),
        values: {
          ...values,
          answers: [{ questionKey: key, label: AUTH.label, answer: "Yes", askEveryTime: true }],
        },
      }),
    );
    expect(result.status).toBe("ready");
    expect(result.reviewReasons).toEqual(["ask_every_time"]);
  });

  it("stops asking the model after its budget is spent", async () => {
    const page = singlePage([FIRST, EMAIL]);
    const model = planner({});
    const result = await executeApply(
      input(page, {
        recipe: null,
        planner: model,
        limits: { maxPlannerCalls: 0, successWaitMs: 0 },
      }),
    );
    expect(model.calls).toBe(0);
    expect(result.status).toBe("needs_input");
  });
});

describe("executeApply multi-step", () => {
  it("moves through each step and stops at the final one", async () => {
    const page = new FakeForm([
      { heading: "Contact", fields: [FIRST], advance: "next" },
      { heading: "Documents", fields: [RESUME], advance: "submit" },
    ]);
    const result = await executeApply(
      input(page, {
        recipe: recipeWith([
          ruleFor(FIRST, profile("basics.firstName")),
          ruleFor(RESUME, { kind: "document", doc: "resume" }),
        ]),
      }),
    );
    expect(result.status).toBe("ready");
    expect(page.stepIndex).toBe(1);
    expect(result.trace.filter((entry) => entry.action === "advance")).toHaveLength(1);
  });
});

describe("executeApply in submit mode", () => {
  const approvedFingerprint = async () => {
    const dry = singlePage([FIRST, EMAIL, RESUME]);
    return (await executeApply(input(dry))).fingerprint as string;
  };

  it("submits an approved form and reports the confirmation", async () => {
    const page = singlePage([FIRST, EMAIL, RESUME]);
    const result = await executeApply(
      input(page, { mode: "submit", expectedFingerprint: await approvedFingerprint() }),
    );
    expect(result.status).toBe("confirmed");
    expect(page.submitClicks).toBe(1);
  });

  it("does not submit a form that changed since it was approved", async () => {
    const page = singlePage([FIRST, EMAIL, RESUME, AUTH]);
    const result = await executeApply(
      input(page, { mode: "submit", expectedFingerprint: await approvedFingerprint() }),
    );
    expect(result.status).toBe("drifted");
    expect(result.reviewReasons).toContain("drift");
    expect(page.submitClicks).toBe(0);
    expect(page.fillCalls).toBe(0);
  });

  it("does not submit when a required value is missing at submit time", async () => {
    const page = singlePage([FIRST, EMAIL, RESUME]);
    const result = await executeApply(
      input(page, {
        mode: "submit",
        expectedFingerprint: await approvedFingerprint(),
        values: { ...values, profile: {} },
      }),
    );
    expect(result.status).toBe("drifted");
    expect(page.submitClicks).toBe(0);
  });

  it("uses the text the user approved for a field, not the original source", async () => {
    const page = singlePage([FIRST, WHY]);
    const rules = [
      ruleFor(FIRST, profile("basics.firstName")),
      ruleFor(WHY, { kind: "generated", prompt: "why_company" }),
    ];
    const dry = singlePage([FIRST, WHY]);
    const fingerprint = (
      await executeApply(
        input(dry, { recipe: recipeWith(rules), generator: { generate: async () => "draft" } }),
      )
    ).fingerprint as string;
    const result = await executeApply(
      input(page, {
        mode: "submit",
        recipe: recipeWith(rules),
        expectedFingerprint: fingerprint,
        approved: { [fieldKey(WHY.label, "textarea", WHY.name)]: "Edited by the user" },
      }),
    );
    expect(result.status).toBe("confirmed");
    expect(page.values.get("Why us?")).toBe("Edited by the user");
  });

  it("hands a CAPTCHA that appears after Submit to the user instead of guessing", async () => {
    const page = singlePage([FIRST, EMAIL, RESUME]);
    page.silentSubmit = true;
    const original = page.snapshot.bind(page);
    let afterSubmit = false;
    page.snapshot = async () => {
      const snapshot = await original();
      if (afterSubmit) snapshot.blockers = ["captcha"];
      return snapshot;
    };
    const fingerprint = await approvedFingerprint();
    const advance = page.advance.bind(page);
    page.advance = async (control) => {
      await advance(control);
      afterSubmit = true;
    };
    const result = await executeApply(
      input(page, { mode: "submit", expectedFingerprint: fingerprint }),
    );
    expect(result.status).toBe("needs_user_action");
    expect(result.reasonCode).toBe("blocked_on_submit");
  });

  it("selects the recipe by the fingerprint of the form it finds", async () => {
    const page = singlePage([FIRST, EMAIL, RESUME]);
    const seen: string[] = [];
    const result = await executeApply(
      input(page, {
        recipe: null,
        resolveRecipes: (fingerprint) => {
          seen.push(fingerprint);
          return { recipe: recipeWith(trustedRules), candidates: [] };
        },
      }),
    );
    expect(seen).toEqual([result.fingerprint]);
    expect(result.status).toBe("ready");
    expect(result.plannerCalls).toBe(0);
  });

  it("reports an unverified submission when the page shows nothing conclusive", async () => {
    const page = singlePage([FIRST, EMAIL, RESUME]);
    page.silentSubmit = true;
    const result = await executeApply(
      input(page, { mode: "submit", expectedFingerprint: await approvedFingerprint() }),
    );
    expect(page.submitClicks).toBe(1);
    // The fake form shows no error and no confirmation: we cannot tell, so we say so.
    expect(result.status).toBe("unverified");
  });
});

describe("executeApply cover letters", () => {
  const COVER: FakeField = {
    label: "Cover letter",
    control: "file",
    name: "cover_letter",
    required: true,
  };
  const rules = [ruleFor(COVER, { kind: "document", doc: "coverLetter" })];

  it("writes one for the job when the person has none, and asks for review", async () => {
    const page = singlePage([COVER]);
    const generator = { generate: vi.fn().mockResolvedValue("Dear team, I would like to join.") };
    const result = await executeApply(input(page, { recipe: recipeWith(rules), generator }));
    expect(result.status).toBe("ready");
    expect(generator.generate).toHaveBeenCalledWith("cover_note", expect.anything());
    expect(page.uploads.get("Cover letter")).toBe("cover-letter.txt");
    expect(page.uploadedText.get("Cover letter")).toBe("Dear team, I would like to join.");
    expect(result.reviewReasons).toContain("generated");
    // The review shows the text itself, so the person can read and change it.
    expect(result.answers[0]).toMatchObject({
      generated: true,
      sourceKind: "generated",
      display: "Dear team, I would like to join.",
    });
  });

  it("uploads the text the person approved or edited, without writing a new one", async () => {
    const page = singlePage([COVER]);
    const generator = { generate: vi.fn() };
    const fieldKeyValue = fieldKey(COVER.label, COVER.control, COVER.name);
    const dry = singlePage([COVER]);
    const fingerprint = (
      await executeApply(
        input(dry, { recipe: recipeWith(rules), generator: { generate: async () => "draft" } }),
      )
    ).fingerprint as string;
    const result = await executeApply(
      input(page, {
        mode: "submit",
        recipe: recipeWith(rules),
        generator: null,
        expectedFingerprint: fingerprint,
        approved: { [fieldKeyValue]: "My own cover letter" },
      }),
    );
    expect(result.status).toBe("confirmed");
    expect(generator.generate).not.toHaveBeenCalled();
    expect(page.uploadedText.get("Cover letter")).toBe("My own cover letter");
  });

  it("uses the person's own cover letter file when they have one", async () => {
    const page = singlePage([COVER]);
    const generator = { generate: vi.fn() };
    const result = await executeApply(
      input(page, {
        recipe: recipeWith(rules),
        generator,
        values: {
          ...values,
          documents: {
            ...values.documents,
            coverLetter: { name: "mine.pdf", bytesBase64: Buffer.from("mine").toString("base64") },
          },
        },
      }),
    );
    expect(result.status).toBe("ready");
    expect(generator.generate).not.toHaveBeenCalled();
    expect(page.uploads.get("Cover letter")).toBe("mine.pdf");
    expect(result.reviewReasons).not.toContain("generated");
  });

  it("leaves a required cover letter as missing when nothing can write it", async () => {
    const page = singlePage([COVER]);
    const result = await executeApply(input(page, { recipe: recipeWith(rules) }));
    expect(result.status).toBe("needs_input");
    expect(result.missingFields[0]).toMatchObject({ label: "Cover letter", reason: "no_document" });
  });
});

describe("filling reliably", () => {
  it("does not treat a button with nothing to fill as a ready application", async () => {
    const page = singlePage([]);
    const result = await executeApply(input(page, { mode: "submit" }));
    expect(result).toMatchObject({ status: "failed", reasonCode: "no_form_fields" });
    expect(page.submitClicks).toBe(0);
  });

  it("uses a saved answer for the same question without a recipe or a model", async () => {
    const page = singlePage([FIRST, AUTH]);
    const answer = {
      questionKey: questionKey(AUTH.label, AUTH.control, AUTH.options),
      label: AUTH.label,
      answer: "Yes",
      askEveryTime: false,
    };
    const result = await executeApply(input(page, { values: { ...values, answers: [answer] } }));
    expect(result.status).toBe("ready");
    expect(page.values.get(AUTH.label)).toBe("Yes");
    expect(result.reviewReasons).toContain("candidate_rule");
    expect(result.patch?.steps[0].rules.map((rule) => rule.label)).toContain(AUTH.label);
  });

  it("puts back a value the site replaced, and gives up rather than send a wrong one", async () => {
    const page = singlePage([FIRST, EMAIL, RESUME]);
    const fill = page.fill.bind(page);
    let overwritten = false;
    page.fill = async (field, value) => {
      await fill(field, value);
      if (!overwritten && field.label === EMAIL.label) {
        overwritten = true;
        page.values.set(EMAIL.label, "parsed@resume.example");
      }
    };
    expect((await executeApply(input(page))).status).toBe("ready");
    expect(page.values.get(EMAIL.label)).toBe("ada@example.com");

    const stubborn = singlePage([FIRST, EMAIL, RESUME]);
    stubborn.holds = async (field) => field.label !== EMAIL.label;
    expect(await executeApply(input(stubborn))).toMatchObject({
      status: "failed",
      reasonCode: "fill_failed",
    });
  });
});
