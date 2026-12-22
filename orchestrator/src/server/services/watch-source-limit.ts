import { getJobOpsAppConfig } from "@server/config/app-mode";
import { getEntitlementsFor } from "@server/services/account-entitlements";
import { billedLocalAccount } from "@server/services/billed-account";
import { getBillingPlans } from "@server/services/billing-plans";
import { getPrivateDataScope } from "@server/tenancy/private-scope";
import { type AccountPlan, MAX_WATCHLIST_SOURCES, PLAN_LABELS } from "@shared/types";

/** How many companies the current account can watch, and the plan that says so. */
export async function getWatchSourceLimit(): Promise<{ limit: number; planLabel: string | null }> {
  const plan = await currentPlan();
  if (!plan) return { limit: MAX_WATCHLIST_SOURCES, planLabel: null };
  const { watchSourceLimit } = (await getBillingPlans())[plan];
  return { limit: Math.min(watchSourceLimit, MAX_WATCHLIST_SOURCES), planLabel: PLAN_LABELS[plan] };
}

/** Null when no plan applies: billing is off, or this is the operator. */
async function currentPlan(): Promise<AccountPlan | null> {
  const config = getJobOpsAppConfig();
  if (!config.capabilities.billing) return null;
  if (config.appMode !== "hosted") {
    const account = await billedLocalAccount();
    return account ? (await getEntitlementsFor(account)).plan : null;
  }
  const { tenantId, userId } = getPrivateDataScope();
  return userId ? (await getEntitlementsFor({ tenantId, userId })).plan : null;
}
