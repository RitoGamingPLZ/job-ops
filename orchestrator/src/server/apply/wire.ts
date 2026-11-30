import { z } from "zod";
import type { CollectedGeminiResponse } from "../services/llm/gemini-usage";
import type { ExecuteResult } from "./executor";
import { mergeRecipes } from "./recipe-evolution";
import {
  APPLY_PLATFORMS,
  applyRecipeSchema,
  FIELD_CONTROLS,
  fieldRuleSchema,
  fieldSourceSchema,
  recipePatchSchema,
} from "./types";
import { applyValuesSchema } from "./values";

/** What the app server sends to an apply browser, and what comes back. */
const fingerprint = z.string().regex(/^[0-9a-f]{8}$/);
const fieldKey = z.string().regex(/^f:[0-9a-f]{8}$/);

export const applyRunRequestSchema = z.object({
  mode: z.enum(["fill", "submit"]),
  platform: z.enum(APPLY_PLATFORMS),
  entryUrl: z.string().url().max(2000),
  /** Every form recipe known for the posting's host; the browser picks by the form it finds. */
  recipes: z.object({
    platform: applyRecipeSchema.nullable(),
    platformCandidates: z.array(fieldRuleSchema).max(300),
    forms: z
      .array(
        z.object({
          fingerprint,
          recipe: applyRecipeSchema,
          candidates: z.array(fieldRuleSchema).max(300),
        }),
      )
      .max(30),
  }),
  values: applyValuesSchema,
  /** The caller's own LLM connection. Null: the form can only be filled from known rules. */
  llm: z
    .object({
      provider: z.string().max(100).nullable(),
      model: z.string().min(1).max(200),
      baseUrl: z.string().url().max(500).nullable(),
      apiKey: z.string().max(4000).nullable(),
      /** Honoured only by a local, in-process run; the stateless container never reads its own environment. */
      allowEnvironmentCredentials: z.boolean().optional(),
    })
    .nullable(),
  /** The least context free-text answers need. */
  generation: z
    .object({
      jobTitle: z.string().max(300),
      employer: z.string().max(300),
      jobDescription: z.string().max(8000),
      candidateSummary: z.string().max(2000),
    })
    .nullable(),
  expectedFingerprint: fingerprint.optional(),
  /** Submit mode: literal values the user approved, by field key. */
  approved: z.record(fieldKey, z.string().max(4000)).optional(),
});
export type ApplyRunRequest = z.infer<typeof applyRunRequestSchema>;

const missingFieldSchema = z.object({
  fieldKey: z.string().max(20),
  questionKey: z.string().max(20),
  label: z.string().max(300),
  control: z.enum(FIELD_CONTROLS),
  options: z.array(z.string().max(300)).max(120).optional(),
  required: z.boolean(),
  stepIndex: z.number().int(),
  reason: z.enum(["no_value", "no_option", "no_document", "no_source"]),
});

const answerSchema = z.object({
  stepIndex: z.number().int(),
  fieldKey: z.string().max(20),
  questionKey: z.string().max(20),
  label: z.string().max(300),
  control: z.enum(FIELD_CONTROLS),
  display: z.string().max(4000),
  sourceKind: z.enum(["profile", "answer", "document", "generated", "constant"]),
  origin: z.enum(["trusted", "candidate", "planner"]),
  generated: z.boolean(),
  askEvery: z.boolean(),
});

export const applyRunResponseSchema = z.object({
  result: z.object({
    status: z.enum([
      "ready",
      "needs_input",
      "needs_user_action",
      "drifted",
      "failed",
      "confirmed",
      "unverified",
    ]),
    reasonCode: z.string().max(60).optional(),
    blockers: z.array(z.string().max(20)).max(5).optional(),
    missingFields: z.array(missingFieldSchema).max(200),
    skippedFields: z
      .array(z.object({ fieldKey: z.string().max(20), label: z.string().max(300) }))
      .max(300),
    answers: z.array(answerSchema).max(300),
    trace: z
      .array(
        z.object({
          stepIndex: z.number().int(),
          action: z.enum(["plan", "fill", "upload", "advance", "missing", "skip", "error"]),
          fieldKey: z.string().max(20).optional(),
          sourceKind: z.enum(["profile", "answer", "document", "generated", "constant"]).optional(),
          outcome: z.enum(["ok", "failed"]),
        }),
      )
      .max(1000),
    plannerCalls: z.number().int().min(0),
    reviewReasons: z.array(
      z.enum([
        "planner",
        "candidate_rule",
        "generated",
        "ask_every_time",
        "drift",
        "always_review",
      ]),
    ),
    fingerprint: fingerprint.nullable(),
    patch: recipePatchSchema.nullable(),
    usedRules: z
      .array(
        z.object({
          key: z.string().max(20),
          trusted: z.boolean(),
          ok: z.boolean(),
          source: fieldSourceSchema,
        }),
      )
      .max(500),
    finalUrl: z.string().max(2000).nullable(),
    validationErrors: z
      .array(z.object({ fieldKey: z.string().max(20), label: z.string().max(300) }))
      .optional(),
  }),
  screenshotBase64: z.string().max(12_000_000).optional(),
  /** Gemini token metadata for the calls this run made, so the app server can record them. */
  usage: z
    .array(
      z.object({
        model: z.string().max(200),
        baseUrl: z.string().url().max(500),
        payload: z.object({
          modelVersion: z.string().max(200).optional(),
          usageMetadata: z.record(z.string(), z.unknown()).optional(),
        }),
      }),
    )
    .max(50)
    .optional(),
});
export type ApplyRunResponse = {
  result: ExecuteResult;
  screenshotBase64?: string;
  usage?: CollectedGeminiResponse[];
};

export const applyResolveRequestSchema = z.object({
  url: z.string().url().max(2000),
  jobTitle: z.string().max(300).optional(),
});

/** Pick the recipe for the form the browser found, from what the server sent for the host. */
export function recipeResolver(recipes: ApplyRunRequest["recipes"]) {
  return (formFingerprint: string) => {
    const form = recipes.forms.find((item) => item.fingerprint === formFingerprint);
    return {
      recipe: mergeRecipes(recipes.platform, form?.recipe ?? null),
      candidates: [...(form?.candidates ?? []), ...recipes.platformCandidates],
    };
  };
}

export type ApplyRunResult = z.infer<typeof applyRunResponseSchema>["result"];
