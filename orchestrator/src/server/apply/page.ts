import type { AdvanceControl, FormSnapshot, SnapshotField } from "./form-model";
import type { SuccessGuard } from "./types";

/**
 * The browser as the executor sees it. The Playwright implementation lives in
 * `apply-browser.ts`; tests drive the executor with an in-memory form instead, so the logic that
 * decides what to fill, when to ask the model and what to record is covered without a browser.
 */
export interface ApplyPage {
  url(): string;
  goto(url: string): Promise<void>;
  /** Visible fields, controls to move on, and anything that needs a person (CAPTCHA, login). */
  snapshot(): Promise<FormSnapshot>;
  /** Text, select, combobox, radio, date: choose or type `value`. */
  fill(field: SnapshotField, value: string, placeHints?: string[]): Promise<void>;
  setChecked(field: SnapshotField, checked: boolean): Promise<void>;
  /** Whether a typed or selected value is still there. Sites overwrite fields after a resume upload. */
  holds(field: SnapshotField, value: string): Promise<boolean>;
  upload(field: SnapshotField, file: { name: string; bytes: Uint8Array }): Promise<void>;
  /** Click a next/submit control and wait for the page to settle. */
  advance(control: AdvanceControl): Promise<void>;
  /** Whether the page now shows the application as received. */
  matchesSuccess(guard: SuccessGuard): Promise<boolean>;
  screenshot(): Promise<Uint8Array>;
}
