import { z } from "zod";
import { safeRegex } from "../watchlist/careers-site/safe-regex";

/**
 * Contract for shared apply recipes. Recipes are global (every tenant reads and patches them), so
 * they describe structure and the *meaning* of fields, never a value: a field names where its value
 * comes from (a profile path, a saved answer, a document) and the executor substitutes it at run
 * time. Everything here is closed (enums, caps, allowlists) because a recipe written by one user's
 * LLM run is executed against other users' data.
 *
 * Import-light on purpose: the container worker bundle and the app server both load it.
 */

export const APPLY_PLATFORMS = ["greenhouse", "lever", "ashby"] as const;
export type ApplyPlatform = (typeof APPLY_PLATFORMS)[number];

export const FIELD_CONTROLS = [
  "text",
  "email",
  "tel",
  "url",
  "textarea",
  "select",
  "combobox",
  "radio",
  "checkbox",
  "file",
  "date",
] as const;
export type FieldControl = (typeof FIELD_CONTROLS)[number];

/** Closed set of profile values a recipe may name. */
export const PROFILE_PATHS = [
  "basics.fullName",
  "basics.firstName",
  "basics.lastName",
  "basics.email",
  "basics.phone",
  "basics.url",
  "basics.location.address",
  "basics.location.city",
  "basics.location.region",
  "basics.location.postalCode",
  "basics.location.countryCode",
  "profiles.linkedin",
  "profiles.github",
] as const;
export type ProfilePath = (typeof PROFILE_PATHS)[number];

export const GENERATED_PROMPTS = [
  "why_company",
  "why_role",
  "cover_note",
  "additional_info",
] as const;
export type GeneratedPrompt = (typeof GENERATED_PROMPTS)[number];

/** The only literal values a recipe may carry: consent boxes and similar. Never personal data. */
export const CONSTANT_ALLOWLIST = [
  "yes",
  "no",
  "true",
  "i agree",
  "agree",
  "i acknowledge",
  "acknowledged",
] as const;

const text = (max: number) => z.string().trim().min(1).max(max);

export const locatorSchema = z.union([
  z.object({ role: text(40), name: text(200) }),
  z.object({ css: text(200) }),
]);
export type Locator = z.infer<typeof locatorSchema>;

export const fieldSourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("profile"), path: z.enum(PROFILE_PATHS) }),
  // Saved per-user answer, keyed by the normalized question (see form-model `questionKey`).
  z.object({ kind: z.literal("answer"), questionKey: z.string().regex(/^[a-z]+:[0-9a-f]{8}$/) }),
  z.object({ kind: z.literal("document"), doc: z.enum(["resume", "coverLetter"]) }),
  z.object({ kind: z.literal("generated"), prompt: z.enum(GENERATED_PROMPTS) }),
  z.object({
    kind: z.literal("constant"),
    value: z
      .string()
      .transform((value) => value.trim().toLowerCase())
      .pipe(z.enum(CONSTANT_ALLOWLIST)),
  }),
]);
export type FieldSource = z.infer<typeof fieldSourceSchema>;

export const visibleWhenSchema = z.object({
  field: z.string().regex(/^[a-z]+:[0-9a-f]{8}$/),
  op: z.enum(["equals", "in", "checked"]),
  value: z.union([text(200), z.array(text(200)).min(1).max(20)]).optional(),
});
export type VisibleWhen = z.infer<typeof visibleWhenSchema>;

export const ruleStatsSchema = z.object({
  matched: z.number().int().min(0).default(0),
  succeeded: z.number().int().min(0).default(0),
  failed: z.number().int().min(0).default(0),
  distinctTenants: z.number().int().min(0).default(0),
  lastSeenAt: z.string().max(40).nullable().default(null),
  createdBy: z.enum(["learner", "llm", "user"]).default("llm"),
});
export type RuleStats = z.infer<typeof ruleStatsSchema>;

const baseFieldRuleSchema = z.object({
  key: z.string().regex(/^[a-z]+:[0-9a-f]{8}$/),
  label: text(300),
  locator: locatorSchema,
  control: z.enum(FIELD_CONTROLS),
  required: z.boolean().default(false),
  source: fieldSourceSchema,
  visibleWhen: visibleWhenSchema.optional(),
  options: z.array(text(200)).max(100).optional(),
  stats: ruleStatsSchema.default(() => ruleStatsSchema.parse({})),
});

export const fieldRuleSchema = baseFieldRuleSchema.extend({
  /** Conflicting rules for the same field, best first. */
  alternatives: z.array(baseFieldRuleSchema).max(3).optional(),
});
export type FieldRule = z.infer<typeof fieldRuleSchema>;

const patternSchema = z
  .string()
  .max(300)
  .refine((source) => {
    if (!safeRegex(source)) return false;
    try {
      new RegExp(source);
      return true;
    } catch {
      return false;
    }
  }, "Unsafe or invalid pattern");

export const applyStepSchema = z.object({
  id: text(60),
  guard: z.object({
    urlPattern: patternSchema.optional(),
    heading: text(200).optional(),
    requiredLocators: z.array(locatorSchema).max(6).default([]),
  }),
  fields: z.array(fieldRuleSchema).max(80),
  advance: z.object({
    kind: z.enum(["click", "submit"]),
    locator: locatorSchema,
  }),
});
export type ApplyStep = z.infer<typeof applyStepSchema>;

export const successGuardSchema = z.object({
  urlPattern: patternSchema.optional(),
  text: text(200).optional(),
  selector: text(200).optional(),
});
export type SuccessGuard = z.infer<typeof successGuardSchema>;

export const applyRecipeSchema = z.object({
  platform: z.enum(APPLY_PLATFORMS),
  scope: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("platform") }),
    z.object({
      kind: z.literal("form"),
      host: z.string().min(1).max(200),
      formFingerprint: z.string().regex(/^[0-9a-f]{8}$/),
    }),
  ]),
  version: z.number().int().min(1).default(1),
  steps: z.array(applyStepSchema).max(12),
  success: successGuardSchema.default({}),
  stats: ruleStatsSchema.default(() => ruleStatsSchema.parse({})),
});
export type ApplyRecipe = z.infer<typeof applyRecipeSchema>;

/** One thing the executor learned or changed during a run, ready to be stored as a candidate. */
export const learnedStepSchema = z.object({
  stepId: text(60),
  heading: text(200).optional(),
  urlPattern: patternSchema.optional(),
  advance: z.object({ kind: z.enum(["click", "submit"]), locator: locatorSchema }).optional(),
  rules: z.array(fieldRuleSchema).max(80),
});
export const recipePatchSchema = z.object({ steps: z.array(learnedStepSchema).max(12) });
export type RecipePatch = z.infer<typeof recipePatchSchema>;
export type LearnedStep = z.infer<typeof learnedStepSchema>;

export function emptyStats(createdBy: RuleStats["createdBy"] = "llm"): RuleStats {
  return ruleStatsSchema.parse({ createdBy });
}
