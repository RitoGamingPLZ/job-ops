import { getJobOpsAppConfig } from "@server/config/app-mode";
import { getAccountSubscription } from "@server/repositories/account-subscriptions";
import { getGrantedPlan, getUserPermissions } from "@server/repositories/users";
import { getBillingPlans, planForPrice } from "@server/services/billing-plans";
import { getPrivateDataScope } from "@server/tenancy/private-scope";
import {
  ACCOUNT_PLANS,
  type AccountEntitlements,
  type AccountPlan,
  PLAN_CREDIT_MILLS,
} from "@shared/types";

const PAYING_STATUSES = new Set(["active", "trialing"]);

const higher = (a: AccountPlan, b: AccountPlan) =>
  ACCOUNT_PLANS.indexOf(a) >= ACCOUNT_PLANS.indexOf(b) ? a : b;

/** What an account is entitled to: the better of what it pays for and what an admin gave it. */
export async function getEntitlementsFor(scope: {
  tenantId: string;
  userId: string;
}): Promise<AccountEntitlements> {
  const config = getJobOpsAppConfig();
  const [subscription, grantedPlan, plans, permissions] = await Promise.all([
    getAccountSubscription({ tenantId: scope.tenantId, userId: scope.userId }),
    getGrantedPlan(scope.userId),
    getBillingPlans(),
    getUserPermissions(scope.userId),
  ]);
  const paid = PAYING_STATUSES.has(subscription?.stripeStatus ?? "")
    ? planForPrice(plans, subscription?.stripePriceId)
    : null;
  const plan = higher(paid ?? "free", grantedPlan ?? "free");
  const hosted = config.appMode === "hosted";
  // On a local server a paid or granted plan includes the server's AI model, as does being given
  // access to it, which open sign-up does.
  const platformAiIncluded = hosted
    ? config.capabilities.platformLlm
    : plan !== "free" || Boolean(permissions?.defaultModel);

  return {
    plan,
    grantedPlan,
    platformAiIncluded,
    userEditableLlmSettings: hosted ? !platformAiIncluded : true,
    creditMills: plans[plan].creditMills,
    subscription: subscription?.stripeStatus
      ? {
          status: subscription.stripeStatus,
          currentPeriodEnd: subscription.currentPeriodEnd,
          cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
        }
      : null,
  };
}

export async function getCurrentAccountEntitlements(): Promise<AccountEntitlements> {
  if (!getJobOpsAppConfig().capabilities.billing) {
    return {
      plan: "free",
      grantedPlan: null,
      platformAiIncluded: false,
      userEditableLlmSettings: true,
      creditMills: PLAN_CREDIT_MILLS.free,
      subscription: null,
    };
  }

  const scope = getPrivateDataScope();
  if (!scope.userId) throw new Error("Account scope requires a user");
  return getEntitlementsFor({ tenantId: scope.tenantId, userId: scope.userId });
}
