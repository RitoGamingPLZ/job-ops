import { createHash, randomUUID } from "node:crypto";
import { logger } from "@infra/logger";
import { db, schema } from "@server/db";
import { hash32 } from "../apply/form-model";
import {
  commonRules,
  decayRecipe,
  mergePatch,
  mergeRule,
  recordOutcome,
  removeRule,
  shouldPromote,
  sourceSignature,
} from "../apply/recipe-evolution";
import {
  type ApplyPlatform,
  type ApplyRecipe,
  applyRecipeSchema,
  emptyStats,
  type FieldRule,
  type FieldSource,
  type LearnedStep,
  learnedStepSchema,
  type RecipePatch,
} from "../apply/types";
import { and, desc, eq } from "drizzle-orm";

/**
 * Explicitly global: apply recipes describe forms, never values, and every tenant reads and
 * patches them. Tenants are only ever recorded as opaque hashes.
 */
const { applyRecipes, applyRecipePatches } = schema;

type RecipeRow = typeof applyRecipes.$inferSelect;
type PatchRow = typeof applyRecipePatches.$inferSelect;

interface RecipeBundle {
  platform: ApplyRecipe | null;
  platformCandidates: FieldRule[];
  forms: { fingerprint: string; recipe: ApplyRecipe; candidates: FieldRule[] }[];
}

function tenantHash(tenantId: string): string {
  return createHash("sha256").update(`apply-tenant:${tenantId}`).digest("hex").slice(0, 16);
}

function parseRecipe(row: RecipeRow | undefined | null): ApplyRecipe | null {
  if (!row) return null;
  const parsed = applyRecipeSchema.safeParse(JSON.parse(row.recipeJson));
  return parsed.success ? parsed.data : null;
}

function emptyRecipe(
  platform: ApplyPlatform,
  host: string,
  fingerprint: string | null,
): ApplyRecipe {
  return applyRecipeSchema.parse({
    platform,
    scope: fingerprint
      ? { kind: "form", host, formFingerprint: fingerprint }
      : { kind: "platform" },
    version: 1,
    steps: [],
    success: {},
  });
}

function findRow(
  platform: ApplyPlatform,
  host: string,
  fingerprint: string | null,
): RecipeRow | undefined {
  return db
    .select()
    .from(applyRecipes)
    .where(
      and(
        eq(applyRecipes.platform, platform),
        eq(applyRecipes.scopeKind, fingerprint ? "form" : "platform"),
        eq(applyRecipes.host, fingerprint ? host : ""),
        eq(applyRecipes.formFingerprint, fingerprint ?? ""),
      ),
    )
    .get();
}

function ensureRow(platform: ApplyPlatform, host: string, fingerprint: string | null): RecipeRow {
  const existing = findRow(platform, host, fingerprint);
  if (existing) return existing;
  const recipe = emptyRecipe(platform, host, fingerprint);
  db.insert(applyRecipes)
    .values({
      id: randomUUID(),
      platform,
      scopeKind: fingerprint ? "form" : "platform",
      host: fingerprint ? host : "",
      formFingerprint: fingerprint ?? "",
      version: recipe.version,
      recipeJson: JSON.stringify(recipe),
    })
    .onConflictDoNothing()
    .run();
  return findRow(platform, host, fingerprint) as RecipeRow;
}

function saveRecipe(row: RecipeRow, recipe: ApplyRecipe): void {
  db.update(applyRecipes)
    .set({
      recipeJson: JSON.stringify(recipe),
      version: recipe.version,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(applyRecipes.id, row.id))
    .run();
}

function candidateRule(row: PatchRow): FieldRule | null {
  const parsed = learnedStepSchema.safeParse(JSON.parse(row.stepJson));
  return parsed.success ? (parsed.data.rules[0] ?? null) : null;
}

function candidatesOf(recipeId: string): FieldRule[] {
  return db
    .select()
    .from(applyRecipePatches)
    .where(
      and(eq(applyRecipePatches.recipeId, recipeId), eq(applyRecipePatches.state, "candidate")),
    )
    .orderBy(desc(applyRecipePatches.successes))
    .all()
    .flatMap((row) => {
      const rule = candidateRule(row);
      return rule ? [rule] : [];
    });
}

/** The recipes the browser may need for a posting on `host`: the platform's and every known form. */
export function loadRecipeBundle(platform: ApplyPlatform, host: string): RecipeBundle {
  const platformRow = findRow(platform, "", null);
  const formRows = db
    .select()
    .from(applyRecipes)
    .where(
      and(
        eq(applyRecipes.platform, platform),
        eq(applyRecipes.scopeKind, "form"),
        eq(applyRecipes.host, host.toLowerCase()),
      ),
    )
    .orderBy(desc(applyRecipes.updatedAt))
    .limit(30)
    .all();
  return {
    platform: parseRecipe(platformRow),
    platformCandidates: platformRow ? candidatesOf(platformRow.id) : [],
    forms: formRows.flatMap((row) => {
      const recipe = parseRecipe(row);
      return recipe && recipe.scope.kind === "form"
        ? [{ fingerprint: recipe.scope.formFingerprint, recipe, candidates: candidatesOf(row.id) }]
        : [];
    }),
  };
}

/** The recipe a run used, as the attempt will remember it. */
export function recipeVersionFor(
  platform: ApplyPlatform,
  host: string,
  fingerprint: string,
): { id: string; version: number } | null {
  const row = findRow(platform, host.toLowerCase(), fingerprint);
  return row ? { id: row.id, version: row.version } : null;
}

function sourceHash(source: FieldSource): string {
  return hash32(sourceSignature({ source }));
}

/** Store what a run learned as candidate rules on the form's recipe. Never changes trusted rules. */
export function saveLearnedPatch(input: {
  platform: ApplyPlatform;
  host: string;
  fingerprint: string;
  patch: RecipePatch;
  tenantId: string;
}): { id: string; version: number } {
  const host = input.host.toLowerCase();
  if (!findRow(input.platform, host, input.fingerprint)) {
    // How often a company's form splits into new fingerprints decides whether form identity needs
    // loosening, so each new one is noted along with how many this host already had.
    const knownForms = db
      .select({ id: applyRecipes.id })
      .from(applyRecipes)
      .where(
        and(
          eq(applyRecipes.platform, input.platform),
          eq(applyRecipes.scopeKind, "form"),
          eq(applyRecipes.host, host),
        ),
      )
      .all().length;
    logger.info("New apply form fingerprint for host", {
      platform: input.platform,
      host,
      fingerprint: input.fingerprint,
      knownForms,
    });
  }
  const recipeRow = ensureRow(input.platform, host, input.fingerprint);
  for (const step of input.patch.steps) {
    for (const rule of step.rules) {
      const hash = sourceHash(rule.source);
      const single: LearnedStep = { ...step, rules: [rule] };
      const existing = db
        .select()
        .from(applyRecipePatches)
        .where(
          and(
            eq(applyRecipePatches.recipeId, recipeRow.id),
            eq(applyRecipePatches.ruleKey, rule.key),
            eq(applyRecipePatches.sourceHash, hash),
          ),
        )
        .get();
      if (existing) {
        const known = candidateRule(existing);
        const merged = known ? mergeRule(known, rule) : rule;
        db.update(applyRecipePatches)
          .set({
            stepJson: JSON.stringify({ ...single, rules: [merged] }),
            updatedAt: new Date().toISOString(),
          })
          .where(eq(applyRecipePatches.id, existing.id))
          .run();
        continue;
      }
      db.insert(applyRecipePatches)
        .values({
          id: randomUUID(),
          recipeId: recipeRow.id,
          ruleKey: rule.key,
          sourceHash: hash,
          stepJson: JSON.stringify(single),
          createdByTenant: tenantHash(input.tenantId),
        })
        .onConflictDoNothing()
        .run();
    }
  }
  return { id: recipeRow.id, version: recipeRow.version };
}

interface UsedRule {
  key: string;
  trusted: boolean;
  ok: boolean;
  source?: FieldSource;
}

/**
 * Count a finished attempt against the rules it used. A confirmed submission credits every rule
 * that filled its field; candidates that gather enough evidence are promoted into the recipe.
 * A failed attempt only counts against rules that could not fill their field.
 */
export function recordAttemptOutcome(input: {
  platform: ApplyPlatform;
  host: string;
  fingerprint: string;
  used: UsedRule[];
  confirmed: boolean;
  tenantId: string;
  now?: Date;
}): { promoted: number } {
  const host = input.host.toLowerCase();
  const recipeRow = findRow(input.platform, host, input.fingerprint);
  if (!recipeRow) return { promoted: 0 };
  const now = input.now ?? new Date();
  const tenant = tenantHash(input.tenantId);
  let recipe = parseRecipe(recipeRow);
  if (!recipe) return { promoted: 0 };

  // Trusted rules: stats only.
  const trusted = input.used.filter((rule) => rule.trusted);
  if (trusted.length)
    recipe = recordOutcome(recipe, trusted, {
      success: input.confirmed,
      newTenant: false,
      at: now.toISOString(),
    });

  // Candidates: evidence, then promotion.
  let promoted = 0;
  const touched: PatchRow[] = [];
  for (const rule of input.used.filter((item) => !item.trusted && item.source)) {
    if (input.confirmed && !rule.ok) continue;
    if (!input.confirmed && rule.ok) continue;
    const row = db
      .select()
      .from(applyRecipePatches)
      .where(
        and(
          eq(applyRecipePatches.recipeId, recipeRow.id),
          eq(applyRecipePatches.ruleKey, rule.key),
          eq(applyRecipePatches.sourceHash, sourceHash(rule.source as FieldSource)),
          eq(applyRecipePatches.state, "candidate"),
        ),
      )
      .get();
    if (!row) continue;
    const tenants = JSON.parse(row.tenantsJson) as string[];
    if (input.confirmed && !tenants.includes(tenant)) tenants.push(tenant);
    const update = {
      successes: row.successes + (input.confirmed ? 1 : 0),
      failures: row.failures + (input.confirmed ? 0 : 1),
      tenantsJson: JSON.stringify(tenants.slice(-20)),
      updatedAt: now.toISOString(),
    };
    db.update(applyRecipePatches).set(update).where(eq(applyRecipePatches.id, row.id)).run();
    touched.push({ ...row, ...update });
  }

  for (const row of touched) {
    const evidence = { successes: row.successes, failures: row.failures };
    if (row.failures >= 3 && row.failures > row.successes) {
      db.update(applyRecipePatches)
        .set({ state: "rejected", updatedAt: now.toISOString() })
        .where(eq(applyRecipePatches.id, row.id))
        .run();
      continue;
    }
    const step = learnedStepSchema.safeParse(JSON.parse(row.stepJson));
    if (!step.success || !shouldPromote(evidence)) continue;
    const before = JSON.stringify(recipe);
    recipe = mergePatch(recipe, { steps: [step.data] });
    db.update(applyRecipePatches)
      .set({
        state: "promoted",
        previousRecipeJson: before,
        promotedAt: now.toISOString(),
        updatedAt: now.toISOString(),
      })
      .where(eq(applyRecipePatches.id, row.id))
      .run();
    promoted++;
  }

  // Rules that went quiet or keep failing go back to being candidates.
  const decayed = decayRecipe(recipe, now);
  recipe = decayed.recipe;
  for (const rule of decayed.demoted) {
    db.insert(applyRecipePatches)
      .values({
        id: randomUUID(),
        recipeId: recipeRow.id,
        ruleKey: rule.key,
        sourceHash: sourceHash(rule.source),
        stepJson: JSON.stringify({
          stepId: "demoted",
          rules: [{ ...rule, stats: emptyStats(rule.stats.createdBy) }],
        }),
        createdByTenant: tenant,
      })
      .onConflictDoNothing()
      .run();
  }

  saveRecipe(recipeRow, recipe);
  if (promoted) liftCommonRules(input.platform);
  return { promoted };
}

/** Rules that three or more hosts' forms agree on belong to the platform recipe. */
function liftCommonRules(platform: ApplyPlatform): void {
  const rows = db
    .select()
    .from(applyRecipes)
    .where(and(eq(applyRecipes.platform, platform), eq(applyRecipes.scopeKind, "form")))
    .limit(200)
    .all();
  const forms = rows.flatMap((row) => {
    const recipe = parseRecipe(row);
    return recipe ? [{ host: row.host, recipe }] : [];
  });
  const lifted = commonRules(forms, 3);
  if (!lifted.length) return;
  const platformRow = ensureRow(platform, "", null);
  const current = parseRecipe(platformRow);
  if (!current) return;
  const next = mergePatch(current, { steps: [{ stepId: "common", rules: lifted }] });
  if (next.version !== current.version) saveRecipe(platformRow, next);
}

export interface PromotionSummary {
  id: string;
  platform: string;
  host: string;
  fingerprint: string;
  label: string;
  source: FieldSource;
  successes: number;
  failures: number;
  promotedAt: string | null;
}

/** Recently promoted rules, newest first, for the admin to review. */
export function listPromotions(limit = 50): PromotionSummary[] {
  return db
    .select()
    .from(applyRecipePatches)
    .where(eq(applyRecipePatches.state, "promoted"))
    .orderBy(desc(applyRecipePatches.promotedAt))
    .limit(limit)
    .all()
    .flatMap((patch) => {
      const recipeRow = db
        .select()
        .from(applyRecipes)
        .where(eq(applyRecipes.id, patch.recipeId))
        .get();
      const rule = candidateRule(patch);
      if (!recipeRow || !rule) return [];
      return [
        {
          id: patch.id,
          platform: recipeRow.platform,
          host: recipeRow.host,
          fingerprint: recipeRow.formFingerprint,
          label: rule.label,
          source: rule.source,
          successes: patch.successes,
          failures: patch.failures,
          promotedAt: patch.promotedAt,
        },
      ];
    });
}

/**
 * Take a promoted rule back out of its recipe and stop it being promoted again. Only that rule is
 * removed; promotions made since are untouched. Returns whether anything was reverted.
 */
export function revertPromotion(patchId: string): boolean {
  const patch = db
    .select()
    .from(applyRecipePatches)
    .where(and(eq(applyRecipePatches.id, patchId), eq(applyRecipePatches.state, "promoted")))
    .get();
  const rule = patch ? candidateRule(patch) : null;
  if (!patch || !rule) return false;
  const recipeRow = db.select().from(applyRecipes).where(eq(applyRecipes.id, patch.recipeId)).get();
  const recipe = parseRecipe(recipeRow);
  if (!recipeRow || !recipe) return false;
  saveRecipe(recipeRow, removeRule(recipe, rule.key, rule.source));
  db.update(applyRecipePatches)
    .set({ state: "rejected", updatedAt: new Date().toISOString() })
    .where(eq(applyRecipePatches.id, patch.id))
    .run();
  return true;
}
