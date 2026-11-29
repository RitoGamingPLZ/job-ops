import type { Page } from "playwright";
import {
  type AdvanceControl,
  type FormSnapshot,
  matchOption,
  type SnapshotField,
} from "../form-model";
import type { ApplyPage } from "../page";
import type { SuccessGuard } from "../types";
import { buildSnapshot, EXTRACT_FORM_SOURCE } from "./extract";

const ACTION_TIMEOUT_MS = 10_000;
const DEFAULT_SUCCESS =
  /thank you for (applying|your application)|application (has been )?(received|submitted)|successfully (submitted|received)|we('| ha)ve received your application/i;

const MIME_BY_EXTENSION: Record<string, string> = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  txt: "text/plain",
};

function target(page: Page, field: { handle?: string; locator: SnapshotField["locator"] }) {
  if (field.handle) return page.locator(field.handle);
  if ("css" in field.locator) return page.locator(`css=${field.locator.css}`);
  return page.getByRole(field.locator.role as never, { name: field.locator.name });
}

/** The apply browser as the executor sees it. Acts only on controls the page itself reported. */
export class PlaywrightApplyPage implements ApplyPage {
  private readonly optionCache = new Map<string, string[]>();

  constructor(private readonly page: Page) {}

  url(): string {
    return this.page.url();
  }

  private async settle(extraMs = 0): Promise<void> {
    await this.page.waitForLoadState("domcontentloaded").catch(() => undefined);
    await this.page.waitForLoadState("networkidle", { timeout: 4_000 }).catch(() => undefined);
    if (extraMs) await this.page.waitForTimeout(extraMs);
  }

  async goto(url: string): Promise<void> {
    await this.page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await this.page
      .waitForSelector("form, input, textarea", { timeout: 15_000 })
      .catch(() => undefined);
    await this.settle(500);
  }

  async snapshot(): Promise<FormSnapshot> {
    await this.settle();
    // A string is evaluated as an expression, so call the extractor ourselves.
    const raw = await this.page.evaluate(`${EXTRACT_FORM_SOURCE}({ assumeVisible: false })`);
    const snapshot = buildSnapshot(raw as Parameters<typeof buildSnapshot>[0]);
    await this.probeOptions(snapshot.fields);
    return snapshot;
  }

  /**
   * A custom dropdown only lists its choices when opened. Open each one once (and close it
   * again) so answers can be matched to a real option and the user can pick from them.
   */
  private async probeOptions(fields: SnapshotField[]): Promise<void> {
    let probed = 0;
    for (const field of fields) {
      if (field.control !== "combobox" || field.options?.length || !field.handle) continue;
      const cached = this.optionCache.get(field.handle);
      if (cached) {
        if (cached.length) field.options = cached;
        continue;
      }
      if (probed++ >= 14) break;
      let options: string[] = [];
      try {
        await this.page.locator(field.handle).click({ timeout: 2_000 });
        await this.page.waitForTimeout(150);
        options = (await this.page.getByRole("option").allInnerTexts())
          .map((text) => text.replace(/\s+/g, " ").trim())
          .filter(Boolean)
          .slice(0, 100);
        await this.page.keyboard.press("Escape");
      } catch {
        await this.page.keyboard.press("Escape").catch(() => undefined);
      }
      this.optionCache.set(field.handle, options);
      if (options.length) field.options = options;
    }
  }

  async fill(field: SnapshotField, value: string): Promise<void> {
    const element = target(this.page, field);
    switch (field.control) {
      case "select":
        await element
          .selectOption({ label: value }, { timeout: ACTION_TIMEOUT_MS })
          .catch(() => element.selectOption({ value }, { timeout: ACTION_TIMEOUT_MS }));
        return;
      case "combobox": {
        await element.click({ timeout: ACTION_TIMEOUT_MS });
        await element.pressSequentially(value, { delay: 15 });
        try {
          const shown = (await this.page.getByRole("option").allInnerTexts()).map((text) =>
            text.replace(/\s+/g, " ").trim(),
          );
          const picked = matchOption(value, shown) ?? shown.find((text) => text === value) ?? value;
          await this.page
            .getByRole("option")
            .filter({ hasText: picked })
            .first()
            .click({ timeout: 5_000 });
        } catch {
          await element.press("Enter");
        }
        return;
      }
      case "radio": {
        const handle = field.optionHandles?.[value];
        if (!handle) throw new Error("radio option not found");
        await this.page.locator(handle).check({ force: true, timeout: ACTION_TIMEOUT_MS });
        return;
      }
      default:
        await element.fill(value, { timeout: ACTION_TIMEOUT_MS });
    }
  }

  async setChecked(field: SnapshotField, checked: boolean): Promise<void> {
    await target(this.page, field).setChecked(checked, { force: true, timeout: ACTION_TIMEOUT_MS });
  }

  async upload(field: SnapshotField, file: { name: string; bytes: Uint8Array }): Promise<void> {
    const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
    await target(this.page, field).setInputFiles(
      {
        name: file.name,
        mimeType: MIME_BY_EXTENSION[extension] ?? "application/octet-stream",
        buffer: Buffer.from(file.bytes),
      },
      { timeout: ACTION_TIMEOUT_MS },
    );
  }

  async advance(control: AdvanceControl): Promise<void> {
    await target(this.page, { handle: control.handle, locator: control.locator }).click({
      timeout: ACTION_TIMEOUT_MS,
    });
    await this.settle(1_200);
  }

  async matchesSuccess(guard: SuccessGuard): Promise<boolean> {
    const checks: boolean[] = [];
    if (guard.urlPattern) checks.push(new RegExp(guard.urlPattern).test(this.page.url()));
    if (guard.text) {
      const body = await this.page
        .locator("body")
        .innerText({ timeout: 3_000 })
        .catch(() => "");
      checks.push(body.toLowerCase().includes(guard.text.toLowerCase()));
    }
    if (guard.selector && !guard.selector.includes(">>")) {
      checks.push(
        await this.page
          .locator(`css=${guard.selector}`)
          .first()
          .isVisible({ timeout: 1_000 })
          .catch(() => false),
      );
    }
    if (!checks.length) {
      const body = await this.page
        .locator("body")
        .innerText({ timeout: 3_000 })
        .catch(() => "");
      return DEFAULT_SUCCESS.test(body);
    }
    return checks.some(Boolean);
  }

  async screenshot(): Promise<Uint8Array> {
    return this.page.screenshot({
      type: "png",
      fullPage: true,
      mask: [this.page.locator('input[type="password"]')],
    });
  }
}
