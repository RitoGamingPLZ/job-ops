import {
  type AdvanceControl,
  type Blocker,
  fieldKey,
  type FormSnapshot,
  type SnapshotField,
} from "../form-model";
import type { ApplyPage } from "../page";
import type { FieldControl, FieldRule, SuccessGuard } from "../types";
import { emptyStats } from "../types";

export interface FakeField {
  label: string;
  control: FieldControl;
  name: string;
  required?: boolean;
  options?: string[];
  /** Shown only once another field holds this value. */
  revealWhen?: { label: string; value: string };
}

export interface FakeStep {
  heading: string;
  fields: FakeField[];
  advance: "next" | "submit";
}

/** A small in-memory multi-step form with conditional fields and required-field validation. */
export class FakeForm implements ApplyPage {
  values = new Map<string, string>();
  uploads = new Map<string, string>();
  /** What each upload contained, by field label. */
  uploadedText = new Map<string, string>();
  stepIndex = 0;
  submitted = false;
  showErrors = false;
  blockers: Blocker[] = [];
  currentUrl = "https://boards.greenhouse.io/acme/jobs/1";
  fillCalls = 0;
  submitClicks = 0;
  /** Set to make the submit click leave the page without a confirmation. */
  silentSubmit = false;

  constructor(readonly steps: FakeStep[]) {}

  url(): string {
    return this.currentUrl;
  }

  async goto(url: string): Promise<void> {
    this.currentUrl = url;
  }

  private visible(step: FakeStep): FakeField[] {
    return step.fields.filter(
      (field) =>
        !field.revealWhen || this.values.get(field.revealWhen.label) === field.revealWhen.value,
    );
  }

  private snapshotField(field: FakeField): SnapshotField {
    const empty = !this.values.has(field.label) && !this.uploads.has(field.label);
    return {
      key: fieldKey(field.label, field.control, field.name),
      label: field.label,
      control: field.control,
      name: field.name,
      required: field.required ?? false,
      ...(field.options ? { options: field.options } : {}),
      locator: { css: `[name="${field.name}"]` },
      ...(this.showErrors && field.required && empty ? { error: "This field is required" } : {}),
    };
  }

  async snapshot(): Promise<FormSnapshot> {
    const step = this.steps[Math.min(this.stepIndex, this.steps.length - 1)];
    const advance: AdvanceControl[] = [
      {
        label: step.advance === "submit" ? "Submit application" : "Next",
        kind: step.advance === "submit" ? "submit" : "next",
        locator: {
          role: "button",
          name: step.advance === "submit" ? "Submit application" : "Next",
        },
      },
    ];
    return {
      url: this.currentUrl,
      heading: step.heading,
      fields: this.submitted ? [] : this.visible(step).map((field) => this.snapshotField(field)),
      advance,
      blockers: this.blockers,
    };
  }

  private find(field: SnapshotField): FakeField {
    const found = this.steps
      .flatMap((step) => step.fields)
      .find((item) => item.name === field.name);
    if (!found) throw new Error("no such field");
    return found;
  }

  async fill(field: SnapshotField, value: string): Promise<void> {
    const target = this.find(field);
    if (target.options && !target.options.includes(value)) throw new Error("not an option");
    this.fillCalls++;
    this.values.set(target.label, value);
  }

  async holds(field: SnapshotField, value: string): Promise<boolean> {
    return this.values.get(this.find(field).label) === value;
  }

  async setChecked(field: SnapshotField, checked: boolean): Promise<void> {
    const target = this.find(field);
    this.fillCalls++;
    this.values.set(target.label, checked ? "Yes" : "No");
  }

  async upload(field: SnapshotField, file: { name: string; bytes: Uint8Array }): Promise<void> {
    const target = this.find(field);
    this.fillCalls++;
    this.uploads.set(target.label, file.name);
    this.uploadedText.set(target.label, Buffer.from(file.bytes).toString());
  }

  private valid(): boolean {
    const step = this.steps[this.stepIndex];
    return this.visible(step).every(
      (field) => !field.required || this.values.has(field.label) || this.uploads.has(field.label),
    );
  }

  async advance(control: AdvanceControl): Promise<void> {
    this.showErrors = true;
    if (!this.valid()) return;
    this.showErrors = false;
    if (control.kind === "submit") {
      this.submitClicks++;
      if (this.silentSubmit) return;
      this.submitted = true;
      this.currentUrl = "https://boards.greenhouse.io/acme/jobs/1/confirmation";
    } else this.stepIndex++;
  }

  async matchesSuccess(_guard: SuccessGuard): Promise<boolean> {
    return this.submitted;
  }

  async screenshot(): Promise<Uint8Array> {
    return new Uint8Array([1, 2, 3]);
  }
}

/** A trusted rule for one fake field, as a recipe would store it. */
export function ruleFor(field: FakeField, source: FieldRule["source"]): FieldRule {
  return {
    key: fieldKey(field.label, field.control, field.name),
    label: field.label,
    locator: { css: `[name="${field.name}"]` },
    control: field.control,
    required: field.required ?? false,
    source,
    ...(field.options ? { options: field.options } : {}),
    stats: emptyStats("learner"),
  };
}
