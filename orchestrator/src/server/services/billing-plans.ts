/**
 * What each plan costs and includes. The `billing_plans` table is the source of truth; an admin
 * edits it without a deploy. `STRIPE_*_PRICE_ID` only fills a price the table does not have yet.
 */
import { listBillingPlanRows, seedStripePriceId } from "@server/repositories/billing-plans";
import {
  ACCOUNT_PLANS,
  type AccountPlan,
  type BillingPlanSettings,
  PLAN_CREDIT_MILLS,
  PLAN_PRICES_USD,
  PLAN_WATCH_SOURCE_LIMITS,
} from "@shared/types";

export type StoredBillingPlan = BillingPlanSettings & { previousPriceIds: string[] };

const ENV_PRICE_KEYS: Partial<Record<AccountPlan, string>> = {
  starter: "STRIPE_STARTER_PRICE_ID",
  pro: "STRIPE_PRO_PRICE_ID",
};

export async function getBillingPlans(): Promise<Record<AccountPlan, StoredBillingPlan>> {
  const rows = new Map((await listBillingPlanRows()).map((row) => [row.plan, row]));
  const entries = await Promise.all(
    ACCOUNT_PLANS.map(async (plan) => {
      const row = rows.get(plan);
      let stripePriceId = row?.stripePriceId ?? null;
      const envKey = ENV_PRICE_KEYS[plan];
      const fromEnv = envKey ? process.env[envKey]?.trim() : undefined;
      if (!stripePriceId && fromEnv) {
        await seedStripePriceId(plan, fromEnv);
        stripePriceId = fromEnv;
      }
      const stored: StoredBillingPlan = {
        plan,
        priceUsd: row ? row.priceCents / 100 : plan === "free" ? 0 : PLAN_PRICES_USD[plan],
        creditMills: row?.creditMills ?? PLAN_CREDIT_MILLS[plan],
        watchSourceLimit: row?.watchSourceLimit ?? PLAN_WATCH_SOURCE_LIMITS[plan],
        stripePriceId,
        previousPriceIds: row ? (JSON.parse(row.previousPriceIds) as string[]) : [],
      };
      return [plan, stored] as const;
    }),
  );
  return Object.fromEntries(entries) as Record<AccountPlan, StoredBillingPlan>;
}

/** The plan a Stripe price buys, including prices a plan was sold at before. */
export function planForPrice(
  plans: Record<AccountPlan, StoredBillingPlan>,
  priceId: string | null | undefined,
): AccountPlan | null {
  if (!priceId) return null;
  return (
    ACCOUNT_PLANS.find(
      (plan) =>
        plans[plan].stripePriceId === priceId || plans[plan].previousPriceIds.includes(priceId),
    ) ?? null
  );
}
