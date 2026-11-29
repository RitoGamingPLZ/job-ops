import { describe, expect, it } from "vitest";
import {
  fieldKey,
  formFingerprint,
  matchOption,
  normalizeLabel,
  questionKey,
  type SnapshotField,
} from "./form-model";

const field = (label: string, name?: string): SnapshotField => ({
  key: fieldKey(label, "text", name),
  label,
  control: "text",
  required: false,
  locator: { css: "input" },
});

describe("field and question keys", () => {
  it("ignores case, punctuation and required markers in labels", () => {
    expect(normalizeLabel("  First Name * (required):")).toBe("first name");
    expect(fieldKey("First name*", "text", "a")).toBe(fieldKey("FIRST NAME", "text", "a"));
  });

  it("separates the same label on different controls and names", () => {
    expect(fieldKey("City", "text", "a")).not.toBe(fieldKey("City", "select", "a"));
    expect(fieldKey("City", "text", "a")).not.toBe(fieldKey("City", "text", "b"));
  });

  it("keys a question the same way on every form, whatever the control's name", () => {
    expect(questionKey("Do you need sponsorship?", "select", ["Yes", "No"])).toBe(
      questionKey("do you need sponsorship", "select", ["No", "Yes"]),
    );
    expect(questionKey("Do you need sponsorship?", "select", ["Yes", "No"])).not.toBe(
      questionKey("Do you need sponsorship?", "select", ["Yes", "No", "Maybe"]),
    );
  });

  it("fingerprints a form by its set of fields, not their order", () => {
    expect(formFingerprint([field("A"), field("B")])).toBe(
      formFingerprint([field("B"), field("A")]),
    );
    expect(formFingerprint([field("A")])).not.toBe(formFingerprint([field("A"), field("B")]));
  });
});

describe("matchOption", () => {
  const options = ["Yes, I am authorized", "No, I need sponsorship", "Prefer not to say"];

  it("maps yes/no to the option that starts with it", () => {
    expect(matchOption("Yes", options)).toBe("Yes, I am authorized");
    expect(matchOption("no", options)).toBe("No, I need sponsorship");
  });

  it("matches exactly, then by a unique substring", () => {
    expect(matchOption("prefer not to say", options)).toBe("Prefer not to say");
    expect(matchOption("sponsorship", options)).toBe("No, I need sponsorship");
  });

  it("refuses an ambiguous or unknown answer instead of guessing", () => {
    expect(matchOption("I", options)).toBeNull();
    expect(matchOption("maybe", options)).toBeNull();
    expect(matchOption("yes", ["Yes (US)", "Yes (EU)"])).toBeNull();
  });
});
