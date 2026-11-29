import { forbidden, unauthorized } from "@infra/errors";
import { getUserId, isSystemAdmin } from "@infra/request-context";
import { db, schema } from "@server/db";
import { getActiveTenantId } from "@server/tenancy/context";
import type { GeminiUsageSummary, GeminiUsageTotals } from "@shared/types/gemini-usage";
import { and, count, eq, gte, lte, sql } from "drizzle-orm";

const { geminiUsage } = schema;
const DAY_MS = 86_400_000;
const NANOS_PER_DOLLAR = 1_000_000_000;

type UsageCounts = Omit<GeminiUsageTotals, "estimatedCostUsd"> & { costNanos: number };

function emptyCounts(): UsageCounts {
  return { responses: 0, tokens: 0, responsesWithTokens: 0, pricedResponses: 0, costNanos: 0 };
}

function addCounts(target: UsageCounts, counts: UsageCounts): void {
  target.responses += counts.responses;
  target.tokens += counts.tokens;
  target.responsesWithTokens += counts.responsesWithTokens;
  target.pricedResponses += counts.pricedResponses;
  target.costNanos += counts.costNanos;
}

function toTotals({ costNanos, ...counts }: UsageCounts): GeminiUsageTotals {
  return { ...counts, estimatedCostUsd: costNanos / NANOS_PER_DOLLAR };
}

export async function insertGeminiUsage(
  entry: Omit<typeof geminiUsage.$inferInsert, "id" | "tenantId" | "userId">,
): Promise<void> {
  await db
    .insert(geminiUsage)
    .values({ ...entry, tenantId: getActiveTenantId(), userId: getUserId() ?? null })
    .run();
}

export async function getGeminiUsage(
  scope: "personal" | "global",
  days: number,
): Promise<GeminiUsageSummary> {
  if (scope === "global" && !isSystemAdmin()) throw forbidden("System admin access is required");
  const userId = getUserId();
  if (scope === "personal" && !userId) throw unauthorized("Authentication required");

  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const dayKeys = Array.from({ length: days }, (_, index) =>
    new Date(today.getTime() - (days - 1 - index) * DAY_MS).toISOString().slice(0, 10),
  );
  const rows = await db
    .select({
      day: geminiUsage.day,
      model: geminiUsage.model,
      responses: count(),
      responsesWithTokens: count(geminiUsage.totalTokens),
      pricedResponses: count(geminiUsage.estimatedCostNanos),
      tokens: sql`coalesce(sum(${geminiUsage.totalTokens}), 0)`.mapWith(Number),
      costNanos: sql`coalesce(sum(${geminiUsage.estimatedCostNanos}), 0)`.mapWith(Number),
    })
    .from(geminiUsage)
    .where(
      and(
        gte(geminiUsage.day, dayKeys[0]),
        lte(geminiUsage.day, dayKeys[days - 1]),
        scope === "personal" && userId ? eq(geminiUsage.tenantId, getActiveTenantId()) : undefined,
        scope === "personal" && userId ? eq(geminiUsage.userId, userId) : undefined,
      ),
    )
    .groupBy(geminiUsage.day, geminiUsage.model)
    .all();

  const totals = emptyCounts();
  const daily = new Map(dayKeys.map((day) => [day, emptyCounts()]));
  const models = new Map<string, UsageCounts>();
  for (const row of rows) {
    const dayCounts = daily.get(row.day);
    if (!dayCounts) continue;
    const modelCounts = models.get(row.model) ?? emptyCounts();
    addCounts(dayCounts, row);
    addCounts(modelCounts, row);
    addCounts(totals, row);
    models.set(row.model, modelCounts);
  }

  return {
    totals: toTotals(totals),
    daily: Array.from(daily, ([day, counts]) => ({ day, ...toTotals(counts) })),
    models: Array.from(models, ([model, counts]) => ({ model, ...toTotals(counts) })).sort(
      (a, b) =>
        b.estimatedCostUsd - a.estimatedCostUsd ||
        b.responses - a.responses ||
        a.model.localeCompare(b.model),
    ),
  };
}
