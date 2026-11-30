import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { launchChromium } from "@infra/launch-chromium";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromiumExecutablePath } from "../../watchlist/careers-site/fetch";
import { executeApply } from "../executor";
import { questionKey } from "../form-model";
import type { Planner, PlannedAction } from "../planner";
import type { FieldRule, FieldSource } from "../types";
import type { ApplyValues } from "../values";
import { PlaywrightApplyPage } from "./playwright-page";

/**
 * The submit path against a real browser and a real HTTP form: native multipart POST, a
 * conditional field revealed by script, and a redirect to a confirmation page. The form is served
 * locally, so the apply browser's network policy (which only allows the supported platforms) is not
 * in play; this exercises the page layer and the executor, not the policy.
 *
 * Skipped where no Chromium is installed.
 */
let executablePath: string | null = null;
try {
  executablePath = await chromiumExecutablePath();
} catch {
  executablePath = null;
}

const FORM = `<!doctype html><html><head><title>Apply</title></head><body>
<form id="f" method="post" action="/submit" enctype="multipart/form-data">
  <h2>Apply for Engineer</h2>
  <div class="field"><label for="first_name">First Name *</label><input id="first_name" name="first_name" required></div>
  <div class="field"><label for="email">Email *</label><input id="email" name="email" type="email" required></div>
  <div class="field"><label for="resume">Resume/CV *</label><input id="resume" name="resume" type="file" required></div>
  <div class="field"><label for="auth">Are you authorized to work here? *</label>
    <select id="auth" name="auth" required><option value="">Select</option><option>Yes</option><option>No</option></select></div>
  <div class="field" id="visa-wrap" style="display:none"><label for="visa">Visa type *</label><input id="visa" name="visa"></div>
  <button type="submit">Submit application</button>
</form>
<script>
  var auth = document.getElementById('auth'), wrap = document.getElementById('visa-wrap'), visa = document.getElementById('visa');
  auth.addEventListener('change', function () {
    var needs = auth.value === 'No';
    wrap.style.display = needs ? 'block' : 'none';
    visa.required = needs;
  });
</script></body></html>`;

describe.skipIf(!executablePath)("submitting a real form in a real browser", () => {
  let server: Server;
  let baseUrl = "";
  const posts: { body: string }[] = [];

  beforeAll(async () => {
    server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (request.method === "POST" && url.pathname === "/submit") {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          posts.push({ body: Buffer.concat(chunks).toString("latin1") });
          response.writeHead(303, { Location: "/confirmation" }).end();
        });
        return;
      }
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end(
        url.pathname === "/confirmation"
          ? "<html><body><h1>Thank you for applying</h1></body></html>"
          : FORM,
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const values: ApplyValues = {
    profile: { "basics.firstName": "Ada", "basics.email": "ada@example.com" },
    answers: [
      {
        questionKey: questionKey("Visa type", "text"),
        label: "Visa type",
        answer: "H-1B",
        askEveryTime: false,
      },
    ],
    documents: {
      resume: { name: "resume.pdf", bytesBase64: Buffer.from("%PDF-1.4 test").toString("base64") },
    },
  };

  const planner: Planner = {
    async plan(input) {
      return input.fields.flatMap((field): PlannedAction[] => {
        const source = ((): FieldSource | null => {
          if (field.control === "file") return { kind: "document", doc: "resume" };
          if (field.label === "First Name") return { kind: "profile", path: "basics.firstName" };
          if (field.label === "Email") return { kind: "profile", path: "basics.email" };
          if (field.control === "select") return { kind: "constant", value: "no" };
          if (field.label === "Visa type")
            return { kind: "answer", questionKey: questionKey("Visa type", "text") };
          return null;
        })();
        return source ? [{ fieldKey: field.key, source }] : [{ fieldKey: field.key, ask: true }];
      });
    },
  };

  async function inFreshBrowser<T>(work: (page: PlaywrightApplyPage) => Promise<T>): Promise<T> {
    const browser = await launchChromium({
      executablePath: executablePath as string,
      headless: true,
    });
    try {
      const context = await browser.newContext();
      return await work(new PlaywrightApplyPage(await context.newPage()));
    } finally {
      await browser.close();
    }
  }

  it("fills for review without sending, then submits exactly once after approval", async () => {
    // 1. Fill: learns the form (including the field the answer reveals) and stops before Submit.
    const filled = await inFreshBrowser((page) =>
      executeApply({
        mode: "fill",
        page,
        entryUrl: `${baseUrl}/apply`,
        recipe: null,
        candidates: [],
        values,
        planner,
        generator: null,
      }),
    );
    expect(filled.status).toBe("ready");
    expect(filled.reviewReasons).toContain("planner");
    expect(posts).toHaveLength(0);
    const rules = (filled.patch?.steps.flatMap((step) => step.rules) ?? []) as FieldRule[];
    const visa = rules.find((rule) => rule.label === "Visa type");
    expect(visa?.visibleWhen).toMatchObject({ op: "equals", value: "No" });
    expect(filled.fingerprint).toBeTruthy();

    // 2. Submit: a fresh browser, using what was learned, on the approved form.
    const submitted = await inFreshBrowser((page) =>
      executeApply({
        mode: "submit",
        page,
        entryUrl: `${baseUrl}/apply`,
        recipe: null,
        candidates: rules,
        values,
        planner: null,
        generator: null,
        expectedFingerprint: filled.fingerprint as string,
        successGuard: { text: "Thank you for applying" },
        limits: { successWaitMs: 5000 },
      }),
    );
    expect(submitted.status).toBe("confirmed");
    expect(submitted.plannerCalls).toBe(0);

    // The site received exactly one application, with the real values and the real file.
    expect(posts).toHaveLength(1);
    const body = posts[0].body;
    expect(body).toContain("Ada");
    expect(body).toContain("ada@example.com");
    expect(body).toContain("H-1B");
    expect(body).toContain('filename="resume.pdf"');
    expect(body).toContain("%PDF-1.4 test");
  });

  it("does not submit a form that changed after it was approved", async () => {
    const before = posts.length;
    const result = await inFreshBrowser((page) =>
      executeApply({
        mode: "submit",
        page,
        entryUrl: `${baseUrl}/apply`,
        recipe: null,
        candidates: [],
        values,
        planner: null,
        generator: null,
        expectedFingerprint: "deadbeef",
        successGuard: { text: "Thank you for applying" },
      }),
    );
    expect(result.status).toBe("drifted");
    expect(posts).toHaveLength(before);
  });
});
