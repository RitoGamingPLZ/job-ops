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
export const PLAN_PRICES_USD: Record<PaidPlan, number> = { starter: 15, pro: 40 };

/**
 * Usage is billed per event against a monthly credit, in mills (thousandths of a dollar).
 * A paid plan's credit equals its price. AI prices are about 5x what the call cost on the live
 * server (gemini-3.1-flash-lite, measured 2026-12-22: a score ~$0.0022, a resume or resume import
 * $0.0024-0.006, each one AI call), so a plan used to the last mill is still profitable.
 */
export const PLAN_CREDIT_MILLS: Record<AccountPlan, number> = {
  free: 1_000,
  starter: PLAN_PRICES_USD.starter * 1_000,
  pro: PLAN_PRICES_USD.pro * 1_000,
};

/**
 * One Starter subscription pays for this many free accounts. AI prices are about 5x cost, so a
 * credit costs us about a fifth of its face value.
 */
export const FREE_USERS_PER_STARTER = 20;

/**
 * The free credit is at most the Starter price divided by this. Twenty free users then hold twice
 * the Starter price in credit, which costs us about 40% of it; with the Starter's own use (about
 * 20%) and Stripe (about 7%), one Starter still pays for all of them.
 */
export const FREE_CREDIT_STARTER_DIVISOR = 10;

export const ACTION_PRICE_MILLS: Record<HostedUsageAction, number> = {
  job_score: 10,
  job_search: 10,
  pipeline_run: 50,
  tailoring: 25,
  ghostwriter: 50,
  pdf_export: 5,
  application: 200,
  own_key_ai: 0,
};

/** AI uses that cost nothing when they run on the account's own key. */
export const OWN_KEY_FREE_ACTIONS: ReadonlySet<HostedUsageAction> = new Set([
  "job_score",
  "tailoring",
  "ghostwriter",
]);

/** Free uses still run on our server, so an account gets this many a month, on any plan. */
export const OWN_KEY_AI_MONTHLY_LIMIT = 5_000;

/**
 * Uses a plan allows a set number of times a month, whatever credit is left. A full search scores
 * hundreds of jobs, far more than the free credit buys, so a free account gets one smaller search.
 */
export const PLAN_ACTION_LIMITS: Readonly<
  Partial<Record<AccountPlan, Partial<Record<HostedUsageAction, number>>>>
> = {
  free: { pipeline_run: 1 },
};

/**
 * How many jobs a free account's search looks for. Of the $1 free credit, the search run, three job
 * boards and 80 scores take $0.88, leaving enough for about four tailored resumes.
 */
export const FREE_PLAN_SEARCH_JOBS = 80;

/** How many companies a plan can watch. */
export const PLAN_WATCH_SOURCE_LIMITS: Record<AccountPlan, number> = {
  free: 5,
  starter: 10,
  pro: 20,
};

export interface BillingPlanSettings {
  plan: AccountPlan;
  /** Monthly price in US dollars, read from the Stripe price. */
  priceUsd: number;
  /** Monthly usage credit, in mills. */
  creditMills: number;
  /** How many companies the plan can watch. */
  watchSourceLimit: number;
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
