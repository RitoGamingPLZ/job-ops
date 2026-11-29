import { describe, expect, it, vi } from "vitest";
import { fieldKey, questionKey, type SnapshotField } from "./form-model";
import { createLlmPlanner, validatePlan, type PlannerInput } from "./planner";

const field = (
  label: string,
  control: SnapshotField["control"],
  options?: string[],
): SnapshotField => ({
  key: fieldKey(label, control),
  label,
  control,
  required: true,
  ...(options ? { options } : {}),
  locator: { css: "x" },
});

const email = field("Email address", "email");
const resume = field("Resume", "file");
const why = field("Why do you want to work here?", "textarea");
const auth = field("Authorized to work?", "select", ["Yes", "No"]);

const input: PlannerInput = {
  heading: "Apply",
  fields: [email, resume, why, auth],
  availableProfile: ["basics.email"],
  savedAnswers: [{ questionKey: "q:12345678", label: "Work authorization" }],
  documents: ["resume"],
};

const raw = (over: Record<string, string>) => ({
  fieldKey: email.key,
  action: "use_profile",
  profilePath: "",
  questionKey: "",
  document: "",
  prompt: "",
  constant: "",
  ...over,
});

describe("validatePlan", () => {
  it("accepts sources from the closed set that fit the field", () => {
    const plan = validatePlan(
      {
        actions: [
          raw({ profilePath: "basics.email" }),
          raw({ fieldKey: resume.key, action: "use_document", document: "resume" }),
          raw({ fieldKey: why.key, action: "generate", prompt: "why_company" }),
        ],
      },
      input,
    );
    expect(plan).toEqual([
      { fieldKey: email.key, source: { kind: "profile", path: "basics.email" } },
      { fieldKey: resume.key, source: { kind: "document", doc: "resume" } },
      { fieldKey: why.key, source: { kind: "generated", prompt: "why_company" } },
    ]);
  });

  it("drops anything outside the contract", () => {
    const plan = validatePlan(
      {
        actions: [
          raw({ profilePath: "basics.ssn" }), // not a profile path
          raw({ fieldKey: "f:00000000", profilePath: "basics.email" }), // unknown field
          raw({ fieldKey: resume.key, action: "use_profile", profilePath: "basics.email" }), // file needs a document
          raw({ fieldKey: email.key, action: "use_document", document: "resume" }), // document on a text field
          raw({ fieldKey: email.key, action: "generate", prompt: "why_company" }), // generated only for textarea
          raw({ fieldKey: auth.key, action: "constant", constant: "my social security number" }),
        ],
      },
      input,
    );
    expect(plan).toEqual([]);
  });

  it("does not use a profile value that the user has not provided", () => {
    expect(validatePlan({ actions: [raw({ profilePath: "basics.phone" })] }, input)).toEqual([]);
  });

  it("only reuses a saved answer the model names, otherwise ties the answer to this very question", () => {
    const reused = validatePlan(
      { actions: [raw({ fieldKey: auth.key, action: "use_answer", questionKey: "q:12345678" })] },
      input,
    );
    expect(reused).toEqual([
      { fieldKey: auth.key, source: { kind: "answer", questionKey: "q:12345678" } },
    ]);
    const invented = validatePlan(
      { actions: [raw({ fieldKey: auth.key, action: "use_answer", questionKey: "q:deadbeef" })] },
      input,
    );
    expect(invented).toEqual([
      {
        fieldKey: auth.key,
        source: { kind: "answer", questionKey: questionKey(auth.label, "select", ["Yes", "No"]) },
      },
    ]);
  });

  it("keeps ask_user and ignores a second action for the same field", () => {
    const plan = validatePlan(
      {
        actions: [
          raw({ fieldKey: auth.key, action: "ask_user" }),
          raw({ fieldKey: auth.key, action: "use_answer" }),
        ],
      },
      input,
    );
    expect(plan).toEqual([{ fieldKey: auth.key, ask: true }]);
  });

  it("returns nothing for malformed output", () => {
    expect(validatePlan(null, input)).toEqual([]);
    expect(validatePlan({ actions: "no" }, input)).toEqual([]);
  });
});

describe("createLlmPlanner", () => {
  it("sends field descriptions and value names to the model, never values", async () => {
    const callJson = vi.fn().mockResolvedValue({
      success: true,
      data: { actions: [raw({ profilePath: "basics.email" })] },
    });
    const planner = createLlmPlanner({ service: { callJson }, model: "m" });
    const plan = await planner.plan(input);
    expect(plan).toHaveLength(1);
    const prompt = JSON.stringify(callJson.mock.calls[0][0].messages);
    expect(prompt).toContain("basics.email");
    expect(prompt).toContain(email.key);
  });

  it("returns an empty plan when the model fails", async () => {
    const planner = createLlmPlanner({
      service: { callJson: vi.fn().mockResolvedValue({ success: false, error: "x" }) },
      model: "m",
    });
    expect(await planner.plan(input)).toEqual([]);
  });
});
