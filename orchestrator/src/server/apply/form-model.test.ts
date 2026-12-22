import { describe, expect, it } from "vitest";
import {
  fieldKey,
  formFingerprint,
  matchOption,
  matchPlace,
  normalizeLabel,
  questionKey,
  type SnapshotField,
  valueHeld,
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

describe("choosing and keeping values", () => {
  it("never matches a short answer inside a longer unrelated option", () => {
    expect(matchOption("No", ["Yes", "I do not wish to answer"])).toBeNull();
    expect(matchOption("Male", ["Female", "Decline to self-identify"])).toBeNull();
    expect(matchOption("Male", ["Female", "Male"])).toBe("Male");
    expect(matchOption("London", ["Greater London Area", "Leeds"])).toBe("Greater London Area");
  });

  it("accepts the site's formatting and notices a replaced value", () => {
    expect(valueHeld("tel", "+44 7700 900123", "07700 900123")).toBe(true);
    expect(valueHeld("url", "https://ada.dev", "ada.dev")).toBe(true);
    expect(valueHeld("email", "ada@example.com", "")).toBe(false);
    expect(valueHeld("text", "Ada", "Augusta")).toBe(false);
  });
});

describe("matchPlace", () => {
  const places = [
    "London, Ontario, Canada",
    "London, England, United Kingdom",
    "Londonderry, Northern Ireland, United Kingdom",
  ];

  it("picks the place in the candidate's country over the first listed", () => {
    expect(matchPlace("London", places, ["GB", "United Kingdom"])).toBe(1);
  });

  it("chooses nothing when no namesake fits the profile", () => {
    expect(matchPlace("London", places, ["France"])).toBe(-1);
  });

  it("takes the only namesake, or the first when the profile says nothing", () => {
    expect(matchPlace("London", places.slice(1), ["France"])).toBe(0);
    expect(matchPlace("London", places, [])).toBe(0);
  });
});
