import {
  type FieldSource,
  type ApplyRecipe,
  type ApplyStep,
  emptyStats,
  type FieldRule,
  type LearnedStep,
  type RecipePatch,
  type RuleStats,
} from "./types";

/**
 * How a shared recipe gets better. Pure functions over recipes and rules: storage and tenancy live
 * in the repository, so every rule here can be unit tested.
 *
 * - A run's learned rules are stored as *candidates*; a run only trusts them with review.
 * - A candidate becomes part of the recipe after two confirmed submissions (see `shouldPromote`).
 * - Conflicting rules for one field are kept side by side, best first.
 * - Rules that stop matching, or keep failing, are demoted back to candidates.
 */

const IDLE_DEMOTION_DAYS = 90;
const DEMOTION_MIN_RUNS = 5;
const DEMOTION_MAX_FAIL_RATE = 0.5;
const MAX_ALTERNATIVES = 3;

/** Evidence collected for one candidate rule across attempts. */
interface CandidateEvidence {
  successes: number;
  failures: number;
}

/**
 * A candidate joins the recipe after its second confirmed submission, and then keeps being
 * measured: failures lower its score and can push an alternative ahead of it, and a rule that goes
 * quiet or keeps failing is demoted again (see `decayRecipe`). One confirmation shows the form
 * accepted an application a person had reviewed; a second shows the rule was not a one-off. Each
 * person also still reviews the first application they make through a form, and a promotion can
 * be reverted. A rule that has failed as often as it has succeeded is never promoted.
 */
const PROMOTION_MIN_SUCCESSES = 2;

export function shouldPromote(evidence: CandidateEvidence): boolean {
  return evidence.successes >= PROMOTION_MIN_SUCCESSES && evidence.failures < evidence.successes;
}

export function sourceSignature(rule: Pick<FieldRule, "source">): string {
  return JSON.stringify(rule.source);
}

function score(stats: RuleStats): number {
  const runs = stats.succeeded + stats.failed;
  return runs === 0 ? 0 : stats.succeeded / runs;
}

/** Put the best-performing option first; a challenger needs real evidence to displace the leader. */
function reorder(rule: FieldRule): FieldRule {
  const options = [stripAlternatives(rule), ...(rule.alternatives ?? [])];
  const best = options.reduce((leader, option) =>
    option.stats.succeeded >= 2 && score(option.stats) > score(leader.stats) + 0.2
      ? option
      : leader,
  );
  if (best === options[0]) return rule;
  const rest = options.filter((option) => option !== best);
  return { ...best, alternatives: rest.slice(0, MAX_ALTERNATIVES) };
}

function stripAlternatives(rule: FieldRule): Omit<FieldRule, "alternatives"> {
  const { alternatives: _alternatives, ...base } = rule;
  return base;
}

/** Merge one incoming rule into the existing rule for the same field. */
export function mergeRule(existing: FieldRule | undefined, incoming: FieldRule): FieldRule {
  if (!existing) return incoming;
  if (sourceSignature(existing) === sourceSignature(incoming)) {
    return {
      ...existing,
      visibleWhen: existing.visibleWhen ?? incoming.visibleWhen,
      options: existing.options ?? incoming.options,
      required: existing.required || incoming.required,
    };
  }
  const known = [existing, ...(existing.alternatives ?? [])];
  if (known.some((rule) => sourceSignature(rule) === sourceSignature(incoming))) return existing;
  const { alternatives: _ignored, ...challenger } = incoming;
  return reorder({
    ...existing,
    alternatives: [...(existing.alternatives ?? []), challenger].slice(0, MAX_ALTERNATIVES),
  });
}

function stepFor(recipe: ApplyRecipe, learned: LearnedStep): ApplyStep {
  const found = recipe.steps.find(
    (step) =>
      step.id === learned.stepId || (learned.heading && step.guard.heading === learned.heading),
  );
  if (found) return found;
  const created: ApplyStep = {
    id: learned.stepId,
    guard: {
      ...(learned.heading ? { heading: learned.heading } : {}),
      ...(learned.urlPattern ? { urlPattern: learned.urlPattern } : {}),
      requiredLocators: [],
    },
    fields: [],
    advance: learned.advance ?? { kind: "click", locator: { role: "button", name: "Next" } },
  };
  recipe.steps.push(created);
  return created;
}

/** Add learned rules to a recipe (returns a new recipe, version bumped when anything changed). */
export function mergePatch(recipe: ApplyRecipe, patch: RecipePatch): ApplyRecipe {
  const next: ApplyRecipe = structuredClone(recipe);
  let changed = false;
  for (const learned of patch.steps) {
    const step = stepFor(next, learned);
    if (learned.advance && step.fields.length === 0) step.advance = learned.advance;
    for (const rule of learned.rules) {
      const index = step.fields.findIndex((field) => field.key === rule.key);
      const merged = mergeRule(index >= 0 ? step.fields[index] : undefined, rule);
      if (index >= 0) {
        if (JSON.stringify(step.fields[index]) !== JSON.stringify(merged)) changed = true;
        step.fields[index] = merged;
      } else {
        step.fields.push(merged);
        changed = true;
      }
    }
  }
  if (changed) next.version = recipe.version + 1;
  return next;
}

/** Form rules win over platform rules for the same field; steps and success come from the form. */
export function mergeRecipes(
  platform: ApplyRecipe | null,
  form: ApplyRecipe | null,
): ApplyRecipe | null {
  if (!platform) return form;
  if (!form) return platform;
  const merged = structuredClone(form);
  const known = new Set(merged.steps.flatMap((step) => step.fields.map((field) => field.key)));
  const extras = platform.steps
    .flatMap((step) => step.fields)
    .filter((field) => !known.has(field.key));
  if (extras.length) {
    const first = merged.steps[0];
    if (first) first.fields = [...first.fields, ...extras];
  }
  if (!Object.keys(merged.success).length) merged.success = platform.success;
  return merged;
}

/** Flatten a recipe's rules, keyed for quick lookup. */
export function recipeRules(recipe: ApplyRecipe | null): FieldRule[] {
  return recipe?.steps.flatMap((step) => step.fields) ?? [];
}

/** Count one finished attempt against the rules it used. */
export function recordOutcome(
  recipe: ApplyRecipe,
  used: { key: string; ok: boolean }[],
  options: { success: boolean; newTenant: boolean; at: string },
): ApplyRecipe {
  const next = structuredClone(recipe);
  const byKey = new Map(used.map((item) => [item.key, item]));
  // A rule that filled its field counts as a success only when the whole submission was confirmed
  // (a failed attempt may be unrelated to it); a rule that could not fill its field is a failure.
  const touch = (stats: RuleStats, ok: boolean) => {
    stats.matched += 1;
    if (ok && options.success) stats.succeeded += 1;
    else if (!ok) stats.failed += 1;
    stats.lastSeenAt = options.at;
    if (options.newTenant && options.success) stats.distinctTenants += 1;
  };
  for (const step of next.steps)
    for (const rule of step.fields) {
      const hit = byKey.get(rule.key);
      if (!hit) continue;
      touch(rule.stats, hit.ok);
      step.fields[step.fields.indexOf(rule)] = reorder(rule);
    }
  touch(next.stats, true);
  return next;
}

/** Demote rules that went quiet or keep failing. Demoted rules are returned as candidates. */
export function decayRecipe(
  recipe: ApplyRecipe,
  now: Date,
): { recipe: ApplyRecipe; demoted: FieldRule[] } {
  const next = structuredClone(recipe);
  const demoted: FieldRule[] = [];
  const cutoff = now.getTime() - IDLE_DEMOTION_DAYS * 86_400_000;
  for (const step of next.steps) {
    step.fields = step.fields.filter((rule) => {
      const runs = rule.stats.succeeded + rule.stats.failed;
      const idle = rule.stats.lastSeenAt && Date.parse(rule.stats.lastSeenAt) < cutoff;
      const failing =
        runs >= DEMOTION_MIN_RUNS && rule.stats.failed / runs > DEMOTION_MAX_FAIL_RATE;
      if (!idle && !failing) return true;
      demoted.push({ ...rule, stats: { ...rule.stats, createdBy: rule.stats.createdBy } });
      return false;
    });
  }
  if (demoted.length) next.version = recipe.version + 1;
  return { recipe: next, demoted };
}

/**
 * Rules that several hosts' forms agree on belong to the platform recipe. Returns the rules to
 * lift (same key and same source in at least `minHosts` different forms).
 */
export function commonRules(
  forms: { host: string; recipe: ApplyRecipe }[],
  minHosts = 3,
): FieldRule[] {
  const seen = new Map<string, { rule: FieldRule; hosts: Set<string> }>();
  for (const { host, recipe } of forms)
    for (const rule of recipeRules(recipe)) {
      const signature = `${rule.key}|${sourceSignature(rule)}`;
      const entry = seen.get(signature) ?? { rule, hosts: new Set<string>() };
      entry.hosts.add(host);
      seen.set(signature, entry);
    }
  return [...seen.values()]
    .filter((entry) => entry.hosts.size >= minHosts)
    .map(({ rule }) => {
      const { alternatives: _alternatives, visibleWhen: _visibleWhen, ...base } = rule;
      return { ...base, stats: emptyStats("learner") };
    });
}

/**
 * Take one rule (a field's key and source) back out of a recipe, as when a promotion turns out to
 * be wrong. If the field has other sources they remain, the next best first. Everything else in
 * the recipe, including promotions made since, is left alone.
 */
export function removeRule(recipe: ApplyRecipe, key: string, source: FieldSource): ApplyRecipe {
  const next: ApplyRecipe = structuredClone(recipe);
  const target = sourceSignature({ source });
  let changed = false;
  for (const step of next.steps)
    step.fields = step.fields.flatMap((rule) => {
      if (rule.key !== key) return [rule];
      const options = [stripAlternatives(rule), ...(rule.alternatives ?? [])];
      const kept = options.filter((option) => sourceSignature(option) !== target);
      if (kept.length === options.length) return [rule];
      changed = true;
      if (!kept.length) return [];
      const [first, ...rest] = kept;
      return [{ ...first, ...(rest.length ? { alternatives: rest } : {}) }];
    });
  if (changed) next.version = recipe.version + 1;
  return next;
}
