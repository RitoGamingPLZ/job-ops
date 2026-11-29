import { fetchApi, withQuery } from "@client/api/core";
import { DurationSelector, type DurationValue } from "@client/components/charts/DurationSelector";
import { queryKeys } from "@client/lib/queryKeys";
import type { AuthUser } from "@shared/types";
import type { GeminiUsageSummary } from "@shared/types/gemini-usage";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { CartesianGrid, Line, LineChart, XAxis, YAxis } from "recharts";
import { Button } from "@/components/ui/button";
import { ChartContainer, ChartTooltip, ChartTooltipContent } from "@/components/ui/chart";

const usd = new Intl.NumberFormat(undefined, {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 6,
});
const counts = new Intl.NumberFormat();
const compactCounts = new Intl.NumberFormat(undefined, { notation: "compact" });
const utcDate = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

const chartConfig = {
  estimatedCostUsd: { label: "Estimated cost", color: "var(--chart-1)" },
  tokens: { label: "Tokens", color: "var(--chart-1)" },
  responses: { label: "Responses", color: "var(--chart-1)" },
};

type TrendMetric = keyof typeof chartConfig;
const metrics = Object.keys(chartConfig) as TrendMetric[];

function formatCost(value: number): string {
  return value > 0 && value < 0.000001 ? `<${usd.format(0.000001)}` : usd.format(value);
}

function metricValue(totals: GeminiUsageSummary["totals"], metric: TrendMetric): string {
  if (metric === "estimatedCostUsd") {
    return totals.pricedResponses ? formatCost(totals.estimatedCostUsd) : "—";
  }
  if (metric === "tokens" && !totals.responsesWithTokens) return "—";
  return counts.format(totals[metric]);
}

export function GeminiUsageSection({
  user,
  scope,
}: {
  user: AuthUser | undefined;
  scope: "personal" | "global";
}) {
  const [days, setDays] = useState<DurationValue>(30);
  const [metric, setMetric] = useState<TrendMetric>("estimatedCostUsd");
  const canView = Boolean(user && (scope === "personal" || user.isSystemAdmin));
  const query = useQuery({
    queryKey: queryKeys.settings.geminiUsage(user?.workspaceId, user?.id, scope, days),
    enabled: canView,
    queryFn: ({ signal }) =>
      fetchApi<GeminiUsageSummary>(
        withQuery(`/settings/gemini-usage${scope === "global" ? "/global" : ""}`, { days }),
        { signal },
      ),
  });
  if (!canView) {
    return (
      <p className="text-sm text-muted-foreground">
        {user ? "System admin access is required." : "Sign in to see Gemini usage."}
      </p>
    );
  }
  const data = query.data;
  const chartData = data?.daily.map((day) => ({
    ...day,
    estimatedCostUsd: day.responses && !day.pricedResponses ? null : day.estimatedCostUsd,
    tokens: day.responses && !day.responsesWithTokens ? null : day.tokens,
  }));
  const costMetric = metric === "estimatedCostUsd";
  const hasMetric = data && metricValue(data.totals, metric) !== "—";

  return (
    <div className="min-w-0 space-y-4">
      <section aria-labelledby="gemini-trend-title" className="min-w-0 rounded-lg border">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b p-4">
          <div>
            <h3 id="gemini-trend-title" className="text-sm font-semibold">
              Daily trend
            </h3>
            <p className="mt-1 text-xs text-muted-foreground">Last {days} days · UTC</p>
          </div>
          <DurationSelector value={days} onChange={setDays} />
        </header>
        {query.isError ? (
          <div className="space-y-2 p-4 text-sm" role="alert">
            <p>Gemini usage could not be loaded.</p>
            <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
              Try again
            </Button>
          </div>
        ) : !data ? (
          <p className="p-4 text-sm text-muted-foreground" role="status">
            Loading Gemini usage…
          </p>
        ) : !data.totals.responses ? (
          <p className="p-4 text-sm text-muted-foreground">
            No Gemini API responses were recorded in this period. Usage appears after a workflow
            runs with the Gemini API provider.
          </p>
        ) : (
          <>
            <div
              className="grid grid-cols-1 border-b sm:grid-cols-3"
              role="group"
              aria-label="Trend metric"
            >
              {metrics.map((key) => (
                <Button
                  key={key}
                  variant="ghost"
                  aria-pressed={metric === key}
                  onClick={() => setMetric(key)}
                  className="h-auto flex-col items-start gap-1 rounded-none border-b px-4 py-3 text-left last:border-b-0 aria-pressed:bg-muted sm:border-r sm:border-b-0 sm:last:border-r-0"
                >
                  <span className="text-xs text-muted-foreground">{chartConfig[key].label}</span>
                  <span className="text-xl font-semibold tabular-nums">
                    {metricValue(data.totals, key)}
                  </span>
                </Button>
              ))}
            </div>
            {hasMetric ? (
              <div className="px-2 py-4 sm:px-4">
                <ChartContainer config={chartConfig} className="aspect-auto h-[240px] w-full">
                  <LineChart accessibilityLayer data={chartData} margin={{ right: 16 }}>
                    <CartesianGrid vertical={false} />
                    <XAxis
                      dataKey="day"
                      tickLine={false}
                      axisLine={false}
                      minTickGap={24}
                      tickFormatter={(day: string) => utcDate.format(new Date(day))}
                    />
                    <YAxis
                      width={costMetric ? 74 : 42}
                      tickLine={false}
                      axisLine={false}
                      allowDecimals={costMetric}
                      tickFormatter={(value: number) =>
                        costMetric ? formatCost(value) : compactCounts.format(value)
                      }
                    />
                    <ChartTooltip
                      content={
                        <ChartTooltipContent
                          formatter={(value) =>
                            costMetric ? formatCost(Number(value)) : counts.format(Number(value))
                          }
                        />
                      }
                    />
                    <Line
                      dataKey={metric}
                      type="linear"
                      stroke={`var(--color-${metric})`}
                      strokeWidth={2}
                      dot={{ r: 2, strokeWidth: 0, fill: `var(--color-${metric})` }}
                      isAnimationActive={false}
                    />
                  </LineChart>
                </ChartContainer>
              </div>
            ) : (
              <p className="p-4 text-sm text-muted-foreground">
                {costMetric
                  ? "Cost estimates are unavailable for the recorded responses."
                  : "Gemini did not report token counts for these responses."}
              </p>
            )}
          </>
        )}
      </section>
      {data && !query.isError && data.models.length > 0 ? (
        <section aria-labelledby="gemini-models-title" className="min-w-0 rounded-lg border">
          <h3 id="gemini-models-title" className="border-b p-4 text-sm font-semibold">
            Usage by model
          </h3>
          <div className="overflow-x-auto">
            <table aria-labelledby="gemini-models-title" className="w-full text-sm">
              <thead className="border-b text-xs text-muted-foreground">
                <tr>
                  <th scope="col" className="p-3 text-left font-medium">
                    Model
                  </th>
                  <th scope="col" className="p-3 text-right font-medium">
                    Responses
                  </th>
                  <th scope="col" className="p-3 text-right font-medium">
                    Tokens
                  </th>
                  <th scope="col" className="p-3 text-right font-medium">
                    Est. cost
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {data.models.map((row) => (
                  <tr key={row.model}>
                    <th scope="row" className="p-3 text-left font-normal">
                      {row.model}
                      <div
                        className="mt-1 h-1 w-full max-w-32 overflow-hidden rounded-full bg-muted"
                        aria-hidden="true"
                      >
                        <div
                          className="h-full bg-[var(--chart-1)]"
                          style={{ width: `${(row.responses / data.totals.responses) * 100}%` }}
                        />
                      </div>
                    </th>
                    <td className="p-3 text-right tabular-nums">{metricValue(row, "responses")}</td>
                    <td className="p-3 text-right tabular-nums">{metricValue(row, "tokens")}</td>
                    <td className="p-3 text-right tabular-nums">
                      {metricValue(row, "estimatedCostUsd")}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
      <p className="text-xs leading-5 text-muted-foreground">
        Estimates use standard paid Gemini API token rates in USD. Free-tier usage, credits, and
        other billing adjustments may change the amount Google charges.
        {data && data.totals.responses > data.totals.pricedResponses
          ? ` Cost is unavailable for ${counts.format(data.totals.responses - data.totals.pricedResponses)} of ${counts.format(data.totals.responses)} responses.`
          : null}
        {data && data.totals.responses > data.totals.responsesWithTokens
          ? ` Token counts are unavailable for ${counts.format(data.totals.responses - data.totals.responsesWithTokens)} responses.`
          : null}
      </p>
    </div>
  );
}
