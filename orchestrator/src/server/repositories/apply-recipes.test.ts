import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fieldKey } from "../apply/form-model";
import { type FieldRule, emptyStats } from "../apply/types";
import { useSqliteTestDb } from "../testing/sqlite-test-db";

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

function rule(label: string, name: string, path: "basics.phone" | "basics.email"): FieldRule {
  return {
    key: fieldKey(label, "text", name),
    label,
    locator: { css: `input[name="${name}"]` },
    control: "text",
    required: true,
    source: { kind: "profile", path },
    stats: emptyStats("llm"),
  };
}

const phone = rule("Phone", "phone", "basics.phone");
const email = rule("Email", "email", "basics.email");
const target = { platform: "greenhouse" as const, host: "boards.greenhouse.io" };

describe("shared apply recipes", () => {
  const database = useSqliteTestDb();
  let repo: typeof import("./apply-recipes");

  beforeEach(async () => {
    await database.open();
    vi.doMock("@infra/logger", () => ({ logger: log }));
    Object.values(log).forEach((fn) => fn.mockClear());
    repo = await import("./apply-recipes");
  });

  afterEach(async () => {
    vi.doUnmock("@infra/logger");
    await database.close();
  });

  const learn = (fingerprint: string, rules: FieldRule[]) =>
    repo.saveLearnedPatch({
      ...target,
      fingerprint,
      patch: { steps: [{ stepId: "s0", rules }] },
      tenantId: "tenant-a",
    });
  const confirm = (fingerprint: string, rules: FieldRule[]) =>
    repo.recordAttemptOutcome({
      ...target,
      fingerprint,
      used: rules.map((item) => ({ key: item.key, trusted: false, ok: true, source: item.source })),
      confirmed: true,
      tenantId: "tenant-a",
    });

  it("notes every new form fingerprint on a host, with how many it already had", () => {
    learn("0a0a0a0a", [phone]);
    learn("0a0a0a0a", [email]); // the same form again is not new
    learn("0b0b0b0b", [phone]);
    const notes = log.info.mock.calls.filter(
      ([message]) => message === "New apply form fingerprint for host",
    );
    expect(notes.map(([, meta]) => [meta.fingerprint, meta.knownForms])).toEqual([
      ["0a0a0a0a", 0],
      ["0b0b0b0b", 1],
    ]);
  });

  it("promotes a rule into the recipe after its second confirmed submission", () => {
    learn("0a0a0a0a", [phone, email]);
    expect(repo.loadRecipeBundle(target.platform, target.host).forms[0].candidates).toHaveLength(2);
    // One confirmation is evidence, not yet trust.
    expect(confirm("0a0a0a0a", [phone]).promoted).toBe(0);
    expect(repo.loadRecipeBundle(target.platform, target.host).forms[0].recipe.steps).toHaveLength(
      0,
    );
    expect(confirm("0a0a0a0a", [phone]).promoted).toBe(1);
    const form = repo.loadRecipeBundle(target.platform, target.host).forms[0];
    expect(form.recipe.steps.flatMap((step) => step.fields).map((item) => item.label)).toEqual([
      "Phone",
    ]);
    expect(form.candidates.map((item) => item.label)).toEqual(["Email"]); // the other rule is still unproven
  });

  it("lists promotions for review and reverts only the chosen rule", () => {
    learn("0a0a0a0a", [phone, email]);
    confirm("0a0a0a0a", [phone, email]);
    confirm("0a0a0a0a", [phone, email]);
    const promotions = repo.listPromotions();
    expect(promotions.map((item) => item.label).sort()).toEqual(["Email", "Phone"]);
    expect(promotions[0]).toMatchObject({
      platform: "greenhouse",
      host: target.host,
      successes: 2,
      failures: 0,
    });

    const phonePromotion = promotions.find((item) => item.label === "Phone");
    expect(repo.revertPromotion(phonePromotion?.id as string)).toBe(true);
    const form = repo.loadRecipeBundle(target.platform, target.host).forms[0];
    expect(form.recipe.steps.flatMap((step) => step.fields).map((item) => item.label)).toEqual([
      "Email",
    ]);
    expect(repo.listPromotions().map((item) => item.label)).toEqual(["Email"]);

    // A reverted rule is not promoted again by the next confirmed application.
    confirm("0a0a0a0a", [phone]);
    expect(
      repo
        .loadRecipeBundle(target.platform, target.host)
        .forms[0].recipe.steps.flatMap((step) => step.fields)
        .map((item) => item.label),
    ).toEqual(["Email"]);
  });

  it("does not revert something that was never promoted, or twice", () => {
    learn("0a0a0a0a", [phone]);
    expect(repo.revertPromotion("no-such-id")).toBe(false);
    confirm("0a0a0a0a", [phone]);
    confirm("0a0a0a0a", [phone]);
    const [promotion] = repo.listPromotions();
    expect(repo.revertPromotion(promotion.id)).toBe(true);
    expect(repo.revertPromotion(promotion.id)).toBe(false);
  });
});
