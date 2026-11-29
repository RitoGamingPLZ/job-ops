import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { buildSnapshot, EXTRACT_FORM_SOURCE } from "./extract";

function read(html: string, options: { widgetSize?: boolean } = {}) {
  const dom = new JSDOM(html, {
    url: "https://boards.greenhouse.io/acme/jobs/1",
    runScripts: "outside-only",
  });
  if (options.widgetSize)
    dom.window.Element.prototype.getBoundingClientRect = () =>
      ({ width: 304, height: 78, top: 0, left: 0, right: 304, bottom: 78 }) as DOMRect;
  const extract = dom.window.eval(EXTRACT_FORM_SOURCE) as (opts: unknown) => never;
  return buildSnapshot(extract({ assumeVisible: true }));
}

const GREENHOUSE = `
<h1>Software Engineer</h1>
<form id="application-form">
  <h2>Apply for this job</h2>
  <div class="text-input-wrapper"><label for="first_name">First Name<span aria-hidden="true">*</span></label>
    <input id="first_name" name="first_name" type="text" required aria-required="true"></div>
  <div class="text-input-wrapper"><label for="email">Email *</label><input id="email" name="email" type="email" required></div>
  <div class="text-input-wrapper"><label for="phone">Phone</label><input id="phone" name="phone" type="tel"></div>
  <div class="file-upload"><label for="resume">Resume/CV *</label><input id="resume" name="resume" type="file" style="display:none"></div>
  <div class="select"><label for="question_1">Are you legally authorized to work in the US? *</label>
    <select id="question_1" name="question_1" required><option value="">Please select</option><option value="1">Yes</option><option value="0">No</option></select></div>
  <fieldset class="question"><legend>Will you now or in the future require sponsorship? *</legend>
    <label><input type="radio" name="sponsor" value="1" required> Yes</label>
    <label><input type="radio" name="sponsor" value="0"> No</label></fieldset>
  <div class="field"><label for="why">Why do you want to work here?</label><textarea id="why" name="why"></textarea></div>
  <div><label><input type="checkbox" name="consent"> I agree to the privacy policy</label></div>
  <input type="hidden" name="token" value="x">
  <button type="button">Save draft</button>
  <button type="submit">Submit application</button>
</form>`;

describe("form extraction", () => {
  it("reads controls with labels, requirement, options and stable locators", () => {
    const snapshot = read(GREENHOUSE);
    expect(snapshot.heading).toBe("Apply for this job");
    const byLabel = Object.fromEntries(snapshot.fields.map((field) => [field.label, field]));
    expect(byLabel["First Name"]).toMatchObject({
      control: "text",
      required: true,
      locator: { css: 'input[name="first_name"]' },
    });
    expect(byLabel.Email).toMatchObject({ control: "email", required: true });
    expect(byLabel.Phone).toMatchObject({ control: "tel", required: false });
    expect(byLabel["Resume/CV"]).toMatchObject({ control: "file", required: true });
    expect(byLabel["Are you legally authorized to work in the US?"]).toMatchObject({
      control: "select",
      options: ["Yes", "No"],
    });
    expect(byLabel["Why do you want to work here?"]).toMatchObject({
      control: "textarea",
      required: false,
    });
    expect(byLabel["I agree to the privacy policy"]).toMatchObject({ control: "checkbox" });
  });

  it("groups radio buttons into one field under their question", () => {
    const snapshot = read(GREENHOUSE);
    const radios = snapshot.fields.filter((field) => field.control === "radio");
    expect(radios).toHaveLength(1);
    expect(radios[0]).toMatchObject({
      label: "Will you now or in the future require sponsorship?",
      options: ["Yes", "No"],
      required: true,
    });
    expect(Object.keys(radios[0].optionHandles ?? {})).toEqual(["Yes", "No"]);
  });

  it("skips hidden inputs and buttons, and classifies the way forward", () => {
    const snapshot = read(GREENHOUSE);
    expect(snapshot.fields.some((field) => field.name === "token")).toBe(false);
    expect(snapshot.advance.map((control) => [control.label, control.kind])).toEqual([
      ["Submit application", "submit"],
    ]);
  });

  it("gives every control a handle the page layer can find again", () => {
    const snapshot = read(GREENHOUSE);
    expect(snapshot.fields.every((field) => field.handle?.startsWith("[data-jobops-id="))).toBe(
      true,
    );
    const handles = new Set(snapshot.fields.map((field) => field.handle));
    expect(handles.size).toBe(snapshot.fields.length);
  });

  it("keeps duplicate controls apart", () => {
    const snapshot = read(
      `<form><label>Company <input name="co"></label><label>Company <input name="co"></label></form>`,
    );
    expect(snapshot.fields).toHaveLength(2);
    expect(new Set(snapshot.fields.map((field) => field.key)).size).toBe(2);
  });

  it("recognises a multi-step form's next button", () => {
    const snapshot = read(
      `<form><h2>Contact</h2><label>Name <input name="n"></label><button>Next</button></form>`,
    );
    expect(snapshot.advance).toMatchObject([{ label: "Next", kind: "next" }]);
  });

  it("reads a validation message next to a field", () => {
    const snapshot = read(
      `<form><div class="field"><label for="e">Email *</label><input id="e" name="e" type="email" aria-invalid="true" aria-describedby="e-err"><span id="e-err" role="alert">Enter a valid email</span></div></form>`,
    );
    expect(snapshot.fields[0].error).toBe("Enter a valid email");
  });

  it("flags a visible CAPTCHA challenge and a login wall, but not an invisible widget", () => {
    const challenge = read(
      `<form><input name="a" aria-label="A"><div class="g-recaptcha" data-sitekey="k"></div></form>`,
      {
        widgetSize: true,
      },
    );
    expect(challenge.blockers).toEqual(["captcha"]);
    const invisible = read(
      `<form><input name="a" aria-label="A"><div class="g-recaptcha" data-sitekey="k" data-size="invisible"></div></form>`,
      { widgetSize: true },
    );
    expect(invisible.blockers).toEqual([]);
    const badge = read(
      `<form><input name="a" aria-label="A"></form><div class="grecaptcha-badge"><iframe title="reCAPTCHA" src="https://www.recaptcha.net/recaptcha/enterprise/anchor"></iframe></div>`,
      { widgetSize: true },
    );
    expect(badge.blockers).toEqual([]);
    const login = read(
      `<form><input name="u" aria-label="User"><input type="password" name="p"></form>`,
    );
    expect(login.blockers).toEqual(["login"]);
  });

  it("does not read a control back from a form it did not create (labels never come from values)", () => {
    const snapshot = read(`<form><label>Name <input name="n" value="Ada Lovelace"></label></form>`);
    expect(JSON.stringify(snapshot)).not.toContain("Ada Lovelace");
    expect(snapshot.fields[0].filled).toBe(true);
  });
});
