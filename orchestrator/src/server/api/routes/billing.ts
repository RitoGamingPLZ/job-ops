import { badRequest, notFound } from "@infra/errors";
import { asyncRoute, ok } from "@infra/http";
import { requireSystemAdminMiddleware } from "@server/api/require-admin";
import { getJobOpsAppConfig } from "@server/config/app-mode";
import { getCurrentAccountEntitlements } from "@server/services/account-entitlements";
import {
  createCheckoutSession,
  createPortalSession,
  handleStripeWebhook,
  updateBillingPlan,
} from "@server/services/billing";
import { getBillingPlans } from "@server/services/billing-plans";
import { getHostedUsageSummary } from "@server/services/hosted-usage";
import {
  ACCOUNT_PLANS,
  type BillingPlanSettings,
  type BillingStatusResponse,
  MAX_WATCHLIST_SOURCES,
} from "@shared/types";
import { Router } from "express";
import { z } from "zod";

export const billingRouter = Router();

billingRouter.use((_req, _res, next) => {
  next(getJobOpsAppConfig().capabilities.billing ? undefined : notFound("Route not found"));
});

billingRouter.get(
  "/status",
  asyncRoute(async (_req, res) => {
    const [entitlements, usage, plans] = await Promise.all([
      getCurrentAccountEntitlements(),
      getHostedUsageSummary(),
      getBillingPlans(),
    ]);
    const data: BillingStatusResponse = {
      ...entitlements,
      usage,
      plans: ACCOUNT_PLANS.map((plan) => ({
        plan,
        priceUsd: plans[plan].priceUsd,
        creditMills: plans[plan].creditMills,
        watchSourceLimit: plans[plan].watchSourceLimit,
      })),
    };
    ok(res, data);
  }),
);

const listPlans = async (): Promise<BillingPlanSettings[]> => {
  const plans = await getBillingPlans();
  return ACCOUNT_PLANS.map((plan) => {
    const { previousPriceIds: _, ...settings } = plans[plan];
    return settings;
  });
};

billingRouter.get(
  "/plans",
  requireSystemAdminMiddleware,
  asyncRoute(async (_req, res) => {
    ok(res, await listPlans());
  }),
);

billingRouter.put(
  "/plans/:plan",
  requireSystemAdminMiddleware,
  asyncRoute(async (req, res) => {
    const plan = z.enum(ACCOUNT_PLANS).safeParse(req.params.plan);
    const input = z
      .object({
        creditMills: z.number().int().min(0).max(10_000_000),
        watchSourceLimit: z.number().int().min(0).max(MAX_WATCHLIST_SOURCES).optional(),
        stripePriceId: z.string().trim().startsWith("price_").max(200).optional(),
      })
      .safeParse(req.body);
    if (!plan.success || !input.success) throw badRequest("Invalid plan settings.");
    await updateBillingPlan(plan.data, input.data);
    ok(res, await listPlans());
  }),
);

billingRouter.post(
  "/checkout",
  asyncRoute(async (req, res) => {
    const { plan } = z
      .object({ plan: z.enum(["starter", "pro"]).default("starter") })
      .parse(req.body ?? {});
    ok(res, await createCheckoutSession(undefined, plan));
  }),
);

billingRouter.post(
  "/portal",
  asyncRoute(async (_req, res) => {
    ok(res, await createPortalSession());
  }),
);

billingRouter.post(
  "/webhook",
  asyncRoute(async (req, res) => {
    if (!Buffer.isBuffer(req.body)) {
      throw badRequest("Stripe webhook body must be raw JSON.");
    }
    await handleStripeWebhook(req.body, req.header("stripe-signature"));
    ok(res, { received: true });
  }),
);
