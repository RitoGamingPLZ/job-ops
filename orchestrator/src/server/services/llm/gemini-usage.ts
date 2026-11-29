import { AsyncLocalStorage } from "node:async_hooks";
import { logger } from "@infra/logger";
import { getRequestContext } from "@infra/request-context";
import { insertGeminiUsage } from "@server/repositories/gemini-usage";
import { asRecord } from "@shared/utils/type-conversion";
import { normalizeGeminiModelName } from "./utils/gemini-model";

type Rates = { input: number; cached: number; output: number };
type StandardRates = Rates & { longPrompt?: Rates };

// Standard paid Gemini Developer API rates in USD per million tokens.
// https://ai.google.dev/gemini-api/docs/pricing
const STANDARD_RATES: Readonly<Record<string, StandardRates>> = {
  "gemini-2.5-flash-lite": { input: 0.1, cached: 0.01, output: 0.4 },
  "gemini-2.5-flash": { input: 0.3, cached: 0.03, output: 2.5 },
  "gemini-2.5-pro": {
    input: 1.25,
    cached: 0.125,
    output: 10,
    longPrompt: { input: 2.5, cached: 0.25, output: 15 },
  },
  "gemini-3-flash-preview": { input: 0.5, cached: 0.05, output: 3 },
  "gemini-3.1-flash-lite": { input: 0.25, cached: 0.025, output: 1.5 },
  "gemini-3.1-pro-preview": {
    input: 2,
    cached: 0.2,
    output: 12,
    longPrompt: { input: 4, cached: 0.4, output: 18 },
  },
  "gemini-3.5-flash-lite": { input: 0.3, cached: 0.03, output: 2.5 },
  "gemini-3.8-flash": { input: 1.5, cached: 0.15, output: 7.5 },
};

function tokenCount(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 2_147_483_647
    ? value
    : null;
}

function modelId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = normalizeGeminiModelName(value);
  return /^gemini-[a-z0-9.-]{1,80}$/.test(normalized) ? normalized : null;
}

function estimateCostNanos(
  model: string,
  day: string,
  prompt: number,
  cached: number,
  output: number,
): number | null {
  const family = model.replace(/-\d{3}$/, "");
  const standard =
    family === "gemini-3.8-flash" && day < "2027-01-01"
      ? { input: 0.75, cached: 0.075, output: 3.75 }
      : STANDARD_RATES[family];
  if (!standard || cached > prompt) return null;
  const rates = prompt > 200_000 ? (standard.longPrompt ?? standard) : standard;
  return Math.round(
    ((prompt - cached) * rates.input + cached * rates.cached + output * rates.output) * 1000,
  );
}

/** The part of a Gemini response that accounting needs: token counts and the model, never content. */
export interface CollectedGeminiResponse {
  model: string;
  baseUrl: string;
  payload: { modelVersion?: string; usageMetadata?: Record<string, unknown> };
}

const collector = new AsyncLocalStorage<CollectedGeminiResponse[]>();

/**
 * Collect the Gemini responses made inside `work` instead of recording them. A stateless worker has
 * no account or database, so it reports what it used and the app server records it for the caller.
 */
export async function collectGeminiResponses<T>(
  work: () => Promise<T>,
): Promise<{ result: T; responses: CollectedGeminiResponse[] }> {
  const responses: CollectedGeminiResponse[] = [];
  const result = await collector.run(responses, work);
  return { result, responses };
}

export async function recordGeminiResponse(args: {
  model: string;
  baseUrl: string;
  payload: unknown;
  jobId?: string;
}): Promise<void> {
  const sink = collector.getStore();
  if (sink) {
    const response = asRecord(args.payload);
    const meta = asRecord(response?.usageMetadata);
    sink.push({
      model: args.model,
      baseUrl: args.baseUrl,
      payload: {
        ...(typeof response?.modelVersion === "string"
          ? { modelVersion: response.modelVersion }
          : {}),
        ...(meta ? { usageMetadata: meta } : {}),
      },
    });
    return;
  }
  const context = getRequestContext();
  // Local webhook-triggered pipelines use the default workspace without an account.
  if (!context?.tenantId && !context?.pipelineRunId) return;
  try {
    const response = asRecord(args.payload);
    const model = modelId(response?.modelVersion) ?? modelId(args.model) ?? "Unknown model";
    const meta = asRecord(response?.usageMetadata);
    const prompt = tokenCount(meta?.promptTokenCount);
    const cached = tokenCount(meta?.cachedContentTokenCount ?? 0);
    const candidates = tokenCount(meta?.candidatesTokenCount ?? 0);
    const thoughts = tokenCount(meta?.thoughtsTokenCount ?? 0);
    const tool = tokenCount(meta?.toolUsePromptTokenCount ?? 0);
    const sum =
      prompt !== null && candidates !== null && thoughts !== null && tool !== null
        ? prompt + candidates + thoughts + tool
        : null;
    const totalTokens = tokenCount(meta?.totalTokenCount) ?? sum;
    const day = new Date().toISOString().slice(0, 10);
    const isStandardGoogle =
      new URL(args.baseUrl).origin === "https://generativelanguage.googleapis.com" &&
      (meta?.serviceTier == null || meta.serviceTier === "standard");
    const estimatedCostNanos =
      isStandardGoogle &&
      prompt !== null &&
      cached !== null &&
      candidates !== null &&
      thoughts !== null &&
      tool === 0 &&
      totalTokens === sum
        ? estimateCostNanos(model, day, prompt, cached, candidates + thoughts)
        : null;

    await insertGeminiUsage({ day, model, totalTokens, estimatedCostNanos });
  } catch {
    // Telemetry should never cause a generation to fail or retry.
    logger.warn("Failed to record Gemini usage", { jobId: args.jobId });
  }
}
