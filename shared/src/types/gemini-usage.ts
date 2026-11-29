export type GeminiUsageTotals = {
  responses: number;
  tokens: number;
  responsesWithTokens: number;
  estimatedCostUsd: number;
  pricedResponses: number;
};

export type GeminiUsageSummary = {
  totals: GeminiUsageTotals;
  daily: Array<GeminiUsageTotals & { day: string }>;
  models: Array<GeminiUsageTotals & { model: string }>;
};
