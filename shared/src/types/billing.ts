import type { HostedUsageAction, HostedUsageSummary } from "./usage";

export const ACCOUNT_PLANS = ["free", "starter", "pro"] as const;
export type AccountPlan = (typeof ACCOUNT_PLANS)[number];
export type PaidPlan = Exclude<AccountPlan, "free">;

export const PLAN_LABELS: Record<AccountPlan, string> = {
  free: "Free",
  starter: "Starter",
  pro: "Pro",
};

/** Monthly price in US dollars. What is charged is the Stripe price configured for the plan. */
export const PLAN_PRICES_USD: Record<PaidPlan, number> = { starter: 10, pro: 20 };

/**
 * Usage is billed per event against a monthly credit, in mills (thousandths of a dollar).
 * A paid plan's credit equals its price. Every price is several times what the event costs to run,
 * so a plan used to the last mill is still profitable.
 */
export const PLAN_CREDIT_MILLS: Record<AccountPlan, number> = {
  free: 500,
  starter: PLAN_PRICES_USD.starter * 1_000,
  pro: PLAN_PRICES_USD.pro * 1_000,
};

export const ACTION_PRICE_MILLS: Record<HostedUsageAction, number> = {
  job_score: 5,
  job_search: 10,
  pipeline_run: 50,
  tailoring: 50,
  ghostwriter: 50,
  pdf_export: 5,
  application: 200,
};

export interface BillingPlanSettings {
  plan: AccountPlan;
  /** Monthly price in US dollars, read from the Stripe price. */
  priceUsd: number;
  /** Monthly usage credit, in mills. */
  creditMills: number;
  stripePriceId: string | null;
}

export interface AccountSubscriptionSummary {
  status: string;
  currentPeriodEnd: number | null;
  cancelAtPeriodEnd: boolean;
}

export interface AccountEntitlements {
  plan: AccountPlan;
  /** A plan given by an admin, which needs no payment. */
  grantedPlan: AccountPlan | null;
  platformAiIncluded: boolean;
  userEditableLlmSettings: boolean;
  /** This month's usage credit, in mills. */
  creditMills: number;
  subscription: AccountSubscriptionSummary | null;
}

export interface BillingStatusResponse extends AccountEntitlements {
  usage: HostedUsageSummary;
  plans: Array<Omit<BillingPlanSettings, "stripePriceId">>;
}
