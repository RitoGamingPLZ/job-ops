import { describe, expect, it } from "vitest";
import {
  commonRules,
  decayRecipe,
  mergePatch,
  mergeRecipes,
  mergeRule,
  recordOutcome,
  removeRule,
  shouldPromote,
} from "./recipe-evolution";
import { type FakeField, ruleFor } from "./testing/fake-form";
import { type ApplyRecipe, applyRecipeSchema, emptyStats, type FieldRule } from "./types";

const CITY: FakeField = { label: "City", control: "text", name: "city", required: true };
const PHONE: FakeField = { label: "Phone", control: "tel", name: "phone" };

function recipe(rules: FieldRule[], extra: Partial<ApplyRecipe> = {}): ApplyRecipe {
  return applyRecipeSchema.parse({
    platform: "greenhouse",
    scope: { kind: "platform" },
    version: 1,
    steps: [
      {
        id: "s0",
        guard: {},
        fields: rules,
        advance: { kind: "submit", locator: { role: "button", name: "Submit" } },
      },
    ],
    ...extra,
  });
}

const city = (path: "basics.location.city" | "basics.location.region") =>
  ruleFor(CITY, { kind: "profile", path });

describe("shouldPromote", () => {
  it("promotes a rule after its second confirmed submission", () => {
    expect(shouldPromote({ successes: 0, failures: 0 })).toBe(false);
    expect(shouldPromote({ successes: 1, failures: 0 })).toBe(false);
    expect(shouldPromote({ successes: 2, failures: 0 })).toBe(true);
  });

  it("never promotes a rule that fails as often as it succeeds", () => {
    expect(shouldPromote({ successes: 2, failures: 2 })).toBe(false);
    expect(shouldPromote({ successes: 3, failures: 3 })).toBe(false);
    expect(shouldPromote({ successes: 3, failures: 2 })).toBe(true);
  });
});

describe("mergeRule", () => {
  it("keeps a rule and adds the visibility condition it learned", () => {
    const merged = mergeRule(city("basics.location.city"), {
      ...city("basics.location.city"),
      visibleWhen: { field: "f:00000001", op: "equals", value: "No" },
    });
    expect(merged.visibleWhen).toEqual({ field: "f:00000001", op: "equals", value: "No" });
    expect(merged.alternatives).toBeUndefined();
  });

  it("keeps a conflicting source as an alternative instead of replacing the rule", () => {
    const merged = mergeRule(city("basics.location.city"), city("basics.location.region"));
    expect(merged.source).toEqual({ kind: "profile", path: "basics.location.city" });
    expect(merged.alternatives?.map((rule) => rule.source)).toEqual([
      { kind: "profile", path: "basics.location.region" },
    ]);
  });

  it("does not store the same alternative twice", () => {
    const once = mergeRule(city("basics.location.city"), city("basics.location.region"));
    const twice = mergeRule(once, city("basics.location.region"));
    expect(twice.alternatives).toHaveLength(1);
  });

  it("promotes an alternative that clearly outperforms the leader", () => {
    const leader = city("basics.location.city");
    leader.stats = { ...emptyStats(), succeeded: 1, failed: 4 };
    const challenger = city("basics.location.region");
    challenger.stats = { ...emptyStats(), succeeded: 6, failed: 0 };
    const merged = mergeRule({ ...leader, alternatives: [] }, challenger);
    expect(merged.source).toEqual({ kind: "profile", path: "basics.location.region" });
    expect(merged.alternatives?.[0].source).toEqual({
      kind: "profile",
      path: "basics.location.city",
    });
  });
});

describe("mergePatch", () => {
  it("adds learned rules to the matching step and bumps the version only on change", () => {
    const base = recipe([city("basics.location.city")]);
    const patch = {
      steps: [{ stepId: "s0", rules: [ruleFor(PHONE, { kind: "profile", path: "basics.phone" })] }],
    };
    const next = mergePatch(base, patch);
    expect(next.steps[0].fields.map((rule) => rule.label)).toEqual(["City", "Phone"]);
    expect(next.version).toBe(2);
    expect(base.steps[0].fields).toHaveLength(1); // the input is not mutated
    expect(mergePatch(next, patch).version).toBe(2);
  });

  it("creates a step for a heading the recipe has not seen", () => {
    const next = mergePatch(recipe([]), {
      steps: [
        {
          stepId: "h:documents",
          heading: "Documents",
          rules: [ruleFor(PHONE, { kind: "profile", path: "basics.phone" })],
        },
      ],
    });
    expect(next.steps.map((step) => step.guard.heading)).toEqual([undefined, "Documents"]);
  });
});

describe("mergeRecipes", () => {
  it("lets the form's rule win and adds platform rules the form lacks", () => {
    const platform = recipe([
      city("basics.location.region"),
      ruleFor(PHONE, { kind: "profile", path: "basics.phone" }),
    ]);
    const form = recipe([city("basics.location.city")]);
    const merged = mergeRecipes(platform, form);
    const fields = merged?.steps.flatMap((step) => step.fields) ?? [];
    expect(fields.find((rule) => rule.label === "City")?.source).toEqual({
      kind: "profile",
      path: "basics.location.city",
    });
    expect(fields.map((rule) => rule.label).sort()).toEqual(["City", "Phone"]);
  });

  it("passes either recipe through when the other is missing", () => {
    const only = recipe([]);
    expect(mergeRecipes(only, null)).toBe(only);
    expect(mergeRecipes(null, only)).toBe(only);
  });
});

describe("recordOutcome", () => {
  it("counts a confirmed submission as a success for each rule that filled its field", () => {
    const base = recipe([city("basics.location.city")]);
    const key = base.steps[0].fields[0].key;
    const next = recordOutcome(base, [{ key, ok: true }], {
      success: true,
      newTenant: true,
      at: "2026-11-29T00:00:00.000Z",
    });
    expect(next.steps[0].fields[0].stats).toMatchObject({
      matched: 1,
      succeeded: 1,
      distinctTenants: 1,
    });
  });

  it("does not blame rules for a submission that failed for another reason", () => {
    const base = recipe([city("basics.location.city")]);
    const key = base.steps[0].fields[0].key;
    const next = recordOutcome(base, [{ key, ok: true }], {
      success: false,
      newTenant: false,
      at: "2026-11-29T00:00:00.000Z",
    });
    expect(next.steps[0].fields[0].stats).toMatchObject({ succeeded: 0, failed: 0 });
  });
});

describe("decayRecipe", () => {
  it("demotes idle rules and rules that keep failing, and keeps healthy ones", () => {
    const idle = city("basics.location.city");
    idle.stats = { ...emptyStats(), succeeded: 3, lastSeenAt: "2026-01-01T00:00:00.000Z" };
    const failing = ruleFor(PHONE, { kind: "profile", path: "basics.phone" });
    failing.stats = {
      ...emptyStats(),
      succeeded: 1,
      failed: 6,
      lastSeenAt: "2026-11-28T00:00:00.000Z",
    };
    const healthy = ruleFor(
      { ...PHONE, label: "Name", name: "name" },
      { kind: "profile", path: "basics.fullName" },
    );
    healthy.stats = {
      ...emptyStats(),
      succeeded: 9,
      failed: 0,
      lastSeenAt: "2026-11-28T00:00:00.000Z",
    };
    const { recipe: next, demoted } = decayRecipe(
      recipe([idle, failing, healthy]),
      new Date("2026-11-29"),
    );
    expect(next.steps[0].fields.map((rule) => rule.label)).toEqual(["Name"]);
    expect(demoted.map((rule) => rule.label).sort()).toEqual(["City", "Phone"]);
    expect(next.version).toBe(2);
  });
});

describe("commonRules", () => {
  it("lifts a rule that several hosts' forms agree on", () => {
    const forms = ["a.example", "b.example", "c.example"].map((host) => ({
      host,
      recipe: recipe([city("basics.location.city")]),
    }));
    forms.push({ host: "d.example", recipe: recipe([city("basics.location.region")]) });
    const lifted = commonRules(forms, 3);
    expect(lifted).toHaveLength(1);
    expect(lifted[0].source).toEqual({ kind: "profile", path: "basics.location.city" });
    expect(lifted[0].stats.createdBy).toBe("learner");
  });
});

describe("applyRecipeSchema", () => {
  it("rejects constants outside the allowlist and unsafe patterns", () => {
    const bad = (extra: unknown) => applyRecipeSchema.safeParse(extra).success;
    const rule = {
      ...city("basics.location.city"),
      source: { kind: "constant", value: "ada@example.com" },
    };
    expect(bad({ ...recipe([]), steps: [{ ...recipe([]).steps[0], fields: [rule] }] })).toBe(false);
    expect(
      bad({
        ...recipe([]),
        steps: [{ ...recipe([]).steps[0], guard: { urlPattern: "(a+)+$" } }],
      }),
    ).toBe(false);
  });
});

describe("removeRule", () => {
  const city = (path: "basics.location.city" | "basics.location.region") =>
    ruleFor(
      { label: "City", control: "text", name: "city", required: true },
      { kind: "profile", path },
    );

  it("removes only the named source and keeps the rest of the recipe", () => {
    const base = recipe([
      city("basics.location.city"),
      ruleFor(
        { label: "Phone", control: "tel", name: "phone" },
        { kind: "profile", path: "basics.phone" },
      ),
    ]);
    const next = removeRule(base, base.steps[0].fields[0].key, {
      kind: "profile",
      path: "basics.location.city",
    });
    expect(next.steps[0].fields.map((rule) => rule.label)).toEqual(["Phone"]);
    expect(next.version).toBe(2);
    expect(base.steps[0].fields).toHaveLength(2); // the input is not mutated
  });

  it("falls back to the next best source for the field", () => {
    const merged = mergeRule(city("basics.location.city"), city("basics.location.region"));
    const base = recipe([merged]);
    const next = removeRule(base, merged.key, { kind: "profile", path: "basics.location.city" });
    expect(next.steps[0].fields[0].source).toEqual({
      kind: "profile",
      path: "basics.location.region",
    });
    expect(next.steps[0].fields[0].alternatives).toBeUndefined();
  });

  it("changes nothing when the rule is not there", () => {
    const base = recipe([city("basics.location.city")]);
    const next = removeRule(base, base.steps[0].fields[0].key, {
      kind: "profile",
      path: "basics.phone",
    });
    expect(next.version).toBe(base.version);
    expect(next.steps[0].fields).toHaveLength(1);
  });
});
