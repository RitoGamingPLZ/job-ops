import { getJobOpsAppConfig } from "@server/config/app-mode";
import { getAccountSubscription } from "@server/repositories/account-subscriptions";
import { getGrantedPlan } from "@server/repositories/users";
import { getPrivateDataScope } from "@server/tenancy/private-scope";
import {
  ACCOUNT_PLANS,
  type AccountEntitlements,
  type AccountPlan,
  PLAN_CREDIT_MILLS,
} from "@shared/types";

const PAYING_STATUSES = new Set(["active", "trialing"]);

/** The plan a Stripe price buys, or null for a price this server does not sell. */
function planForPrice(priceId: string | null | undefined): AccountPlan | null {
  if (!priceId) return null;
  if (priceId === process.env.STRIPE_PRO_PRICE_ID?.trim()) return "pro";
  if (priceId === process.env.STRIPE_STARTER_PRICE_ID?.trim()) return "starter";
  return null;
}

const higher = (a: AccountPlan, b: AccountPlan) =>
  ACCOUNT_PLANS.indexOf(a) >= ACCOUNT_PLANS.indexOf(b) ? a : b;

/** What an account is entitled to: the better of what it pays for and what an admin gave it. */
export async function getEntitlementsFor(scope: {
  tenantId: string;
  userId: string;
}): Promise<AccountEntitlements> {
  const config = getJobOpsAppConfig();
  const [subscription, grantedPlan] = await Promise.all([
    getAccountSubscription({ tenantId: scope.tenantId, userId: scope.userId }),
    getGrantedPlan(scope.userId),
  ]);
  const paid = PAYING_STATUSES.has(subscription?.stripeStatus ?? "")
    ? planForPrice(subscription?.stripePriceId)
    : null;
  const plan = higher(paid ?? "free", grantedPlan ?? "free");
  const hosted = config.appMode === "hosted";
  // On a local server a paid or granted plan includes the server's AI model.
  const platformAiIncluded = hosted ? config.capabilities.platformLlm : plan !== "free";

  return {
    plan,
    grantedPlan,
    platformAiIncluded,
    userEditableLlmSettings: hosted ? !platformAiIncluded : true,
    creditMills: PLAN_CREDIT_MILLS[plan],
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
