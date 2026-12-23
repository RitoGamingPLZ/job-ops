import { badRequest, conflict, notFound, serviceUnavailable, upstreamError } from "@infra/errors";
import { updateBillingPlanRow } from "@server/repositories/billing-plans";
import { getBillingPlans, planForPrice } from "@server/services/billing-plans";
import { getJobOpsAppConfig } from "@server/config/app-mode";
import {
  type AccountBillingScope,
  getAccountSubscription,
  getAccountSubscriptionByCustomerId,
  saveStripeCustomer,
  saveSubscriptionState,
} from "@server/repositories/account-subscriptions";
import * as usersRepo from "@server/repositories/users";
import { getPrivateDataScope } from "@server/tenancy/private-scope";
import {
  type AccountPlan,
  FREE_CREDIT_STARTER_DIVISOR,
  FREE_USERS_PER_STARTER,
  type PaidPlan,
} from "@shared/types";
import Stripe from "stripe";

const TENANT_METADATA_KEY = "jobops_tenant_id";
const USER_METADATA_KEY = "jobops_user_id";
const OPEN_SUBSCRIPTION_STATUSES = new Set<Stripe.Subscription.Status>([
  "active",
  "trialing",
  "past_due",
  "unpaid",
  "incomplete",
  "paused",
]);

let stripeClient: Stripe | null = null;
let stripeClientKey: string | null = null;

function requireBilling(): void {
  if (!getJobOpsAppConfig().capabilities.billing) {
    throw notFound("Route not found");
  }
}

function requireEnv(key: string): string {
  const value = process.env[key]?.trim();
  if (!value) {
    throw serviceUnavailable(`${key} is required for hosted billing.`);
  }
  return value;
}

function getStripe(): Stripe {
  const key = requireEnv("STRIPE_SECRET_KEY");
  if (!stripeClient || stripeClientKey !== key) {
    // The default Node HTTP client never gets an answer inside a Cloudflare Durable Object.
    stripeClient = new Stripe(key, { httpClient: Stripe.createFetchHttpClient(), timeout: 20_000 });
    stripeClientKey = key;
  }
  return stripeClient;
}

function getPublicBaseUrl(): string {
  const raw = requireEnv("JOBOPS_PUBLIC_BASE_URL");
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") throw null;
    return url.origin;
  } catch {
    throw serviceUnavailable(
      "JOBOPS_PUBLIC_BASE_URL must be a valid HTTP(S) URL for hosted billing.",
    );
  }
}

function getCurrentScope(): AccountBillingScope {
  const scope = getPrivateDataScope();
  if (!scope.userId) throw badRequest("Hosted billing requires a user");
  return { tenantId: scope.tenantId, userId: scope.userId };
}

function metadataFor(scope: AccountBillingScope): Stripe.MetadataParam {
  return {
    [TENANT_METADATA_KEY]: scope.tenantId,
    [USER_METADATA_KEY]: scope.userId,
  };
}

function idOf(value: string | { id: string } | null): string | null {
  return typeof value === "string" ? value : (value?.id ?? null);
}

function subscriptionPeriodEnd(subscription: Stripe.Subscription): number | null {
  const ends = subscription.items.data
    .map((item) => item.current_period_end)
    .filter((value): value is number => typeof value === "number");
  return ends.length > 0 ? Math.max(...ends) : null;
}

async function subscriptionPriceId(subscription: Stripe.Subscription): Promise<string | null> {
  const plans = await getBillingPlans();
  return (
    subscription.items.data.find((item) => planForPrice(plans, item.price.id))?.price.id ??
    subscription.items.data[0]?.price.id ??
    null
  );
}

async function scopeFromStripeObject(
  customerId: string,
  metadata: Stripe.Metadata | null,
): Promise<AccountBillingScope | null> {
  const appConfig = getJobOpsAppConfig();
  const existing = await getAccountSubscriptionByCustomerId(customerId);
  if (existing) {
    if (appConfig.appMode === "hosted" && existing.tenantId !== appConfig.hostedTenantId) {
      return null;
    }
    return { tenantId: existing.tenantId, userId: existing.userId };
  }

  const tenantId = metadata?.[TENANT_METADATA_KEY]?.trim();
  const userId = metadata?.[USER_METADATA_KEY]?.trim();
  if (!tenantId || !userId) return null;
  if (appConfig.appMode === "hosted" && tenantId !== appConfig.hostedTenantId) {
    return null;
  }
  const user = await usersRepo.getUserById(userId);
  if (!user || user.workspaceId !== tenantId) return null;
  const scope = { tenantId, userId };
  if (!(await getAccountSubscription(scope))) {
    await saveStripeCustomer(scope, customerId);
  }
  return scope;
}

async function persistSubscription(subscription: Stripe.Subscription) {
  const customerId = idOf(subscription.customer);
  if (!customerId) return null;
  const scope = await scopeFromStripeObject(customerId, subscription.metadata);
  if (!scope) return null;

  return saveSubscriptionState({
    scope,
    stripeCustomerId: customerId,
    stripeSubscriptionId: subscription.id,
    stripeSubscriptionCreatedAt: subscription.created,
    stripePriceId: await subscriptionPriceId(subscription),
    stripeStatus: subscription.status,
    currentPeriodEnd: subscriptionPeriodEnd(subscription),
    cancelAtPeriodEnd: subscription.cancel_at_period_end,
  });
}

function isMissingInStripe(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "resource_missing"
  );
}

async function retrieveCurrentSubscription(
  stripe: Stripe,
  subscription: Stripe.Subscription,
): Promise<Stripe.Subscription> {
  try {
    return await stripe.subscriptions.retrieve(subscription.id);
  } catch (error) {
    if (isMissingInStripe(error)) {
      return { ...subscription, status: "canceled" };
    }
    throw error;
  }
}

const checkoutQueue = new Map<string, Promise<unknown>>();

/** One checkout at a time per account, so two clicks cannot open two pages that both take money. */
async function inCheckoutQueue<T>(scope: AccountBillingScope, work: () => Promise<T>): Promise<T> {
  const key = `${scope.tenantId}:${scope.userId}`;
  const previous = checkoutQueue.get(key) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(work);
  checkoutQueue.set(key, current);
  try {
    return await current;
  } finally {
    if (checkoutQueue.get(key) === current) checkoutQueue.delete(key);
  }
}

/**
 * Make sure a new checkout is the only way this customer can subscribe: close earlier checkout
 * pages, then ask Stripe for a subscription whose webhook has not arrived yet. Returns false when
 * Stripe does not know the customer, for example after changing from a test key to a live one.
 */
async function prepareForCheckout(client: Stripe, customerId: string): Promise<boolean> {
  let open: Stripe.Checkout.Session[];
  try {
    open = (
      await client.checkout.sessions.list({ customer: customerId, status: "open", limit: 100 })
    ).data;
  } catch (error) {
    if (isMissingInStripe(error)) return false;
    throw error;
  }
  for (const session of open) {
    try {
      await client.checkout.sessions.expire(session.id);
    } catch {
      // It was paid a moment ago, or Stripe is unreachable: neither is safe to continue from.
      throw conflict("An earlier checkout is still being processed. Try again in a minute.");
    }
  }
  const { data } = await client.subscriptions.list({ customer: customerId, limit: 100 });
  const subscription = data.find((item) => OPEN_SUBSCRIPTION_STATUSES.has(item.status));
  if (subscription) {
    await persistSubscription(subscription);
    throw conflict("This account already has a Stripe subscription.");
  }
  return true;
}

export async function createCheckoutSession(
  stripe?: Stripe,
  plan: PaidPlan = "pro",
): Promise<{ url: string }> {
  requireBilling();
  const client = stripe ?? getStripe();
  const scope = getCurrentScope();
  return inCheckoutQueue(scope, () => openCheckout(client, scope, plan));
}

async function openCheckout(
  client: Stripe,
  scope: AccountBillingScope,
  plan: PaidPlan,
): Promise<{ url: string }> {
  const existing = await getAccountSubscription(scope);
  if (
    existing?.stripeSubscriptionId &&
    existing.stripeStatus &&
    OPEN_SUBSCRIPTION_STATUSES.has(existing.stripeStatus as Stripe.Subscription.Status)
  ) {
    throw conflict("This account already has a Stripe subscription.");
  }

  const price = (await getBillingPlans())[plan].stripePriceId;
  if (!price) throw serviceUnavailable("This plan has no Stripe price configured.");

  let customerId = existing?.stripeCustomerId;
  if (!customerId || !(await prepareForCheckout(client, customerId))) {
    customerId = (await client.customers.create({ metadata: metadataFor(scope) })).id;
    await saveStripeCustomer(scope, customerId);
  }
  const baseUrl = getPublicBaseUrl();
  const session = await client.checkout.sessions.create({
    mode: "subscription",
    customer: customerId,
    client_reference_id: scope.userId,
    line_items: [
      {
        price,
        quantity: 1,
      },
    ],
    metadata: metadataFor(scope),
    subscription_data: { metadata: metadataFor(scope) },
    success_url: `${baseUrl}/settings?billing=success`,
    cancel_url: `${baseUrl}/settings?billing=cancelled`,
  });
  if (!session.url) throw serviceUnavailable("Stripe Checkout is unavailable.");
  return { url: session.url };
}

export async function createPortalSession(stripe?: Stripe): Promise<{ url: string }> {
  requireBilling();
  const client = stripe ?? getStripe();
  const subscription = await getAccountSubscription(getCurrentScope());
  if (!subscription?.stripeCustomerId) {
    throw badRequest("This account does not have a Stripe customer yet.");
  }
  const session = await client.billingPortal.sessions.create({
    customer: subscription.stripeCustomerId,
    return_url: `${getPublicBaseUrl()}/settings`,
  });
  return { url: session.url };
}

/**
 * Before an account is deleted: delete its Stripe customer, which cancels every subscription and
 * leaves no checkout page that could still be paid. Throws when Stripe did not confirm, so the
 * account is kept rather than charged with nobody able to cancel it.
 */
export async function deleteStripeCustomer(
  scope: AccountBillingScope,
  stripe?: Stripe,
): Promise<void> {
  const existing = await getAccountSubscription(scope);
  if (!existing) return;
  const mayBeCharged = OPEN_SUBSCRIPTION_STATUSES.has(
    existing.stripeStatus as Stripe.Subscription.Status,
  );
  if (!stripe && !process.env.STRIPE_SECRET_KEY?.trim() && !mayBeCharged) return;
  const client = stripe ?? getStripe();
  try {
    await client.customers.del(existing.stripeCustomerId);
  } catch (error) {
    if (isMissingInStripe(error)) return;
    throw upstreamError(
      "Stripe did not confirm that this account's subscription was cancelled, so the account was not deleted. Try again.",
    );
  }
}

export async function handleStripeWebhook(
  payload: Buffer,
  signature: string | undefined,
  stripe?: Stripe,
): Promise<void> {
  requireBilling();
  const client = stripe ?? getStripe();
  if (!signature) throw badRequest("Missing Stripe signature.");

  let event: Stripe.Event;
  try {
    event = client.webhooks.constructEvent(payload, signature, requireEnv("STRIPE_WEBHOOK_SECRET"));
  } catch {
    throw badRequest("Invalid Stripe webhook signature.");
  }

  if (event.type === "checkout.session.completed") {
    const session = event.data.object;
    const customerId = idOf(session.customer);
    if (customerId) {
      await scopeFromStripeObject(customerId, session.metadata);
    }
    const subscriptionId = idOf(session.subscription);
    if (subscriptionId) {
      await persistSubscription(await client.subscriptions.retrieve(subscriptionId));
    }
    return;
  }

  if (
    event.type === "customer.subscription.created" ||
    event.type === "customer.subscription.updated"
  ) {
    const incoming = event.data.object;
    await persistSubscription(await retrieveCurrentSubscription(client, incoming));
    return;
  }

  if (event.type === "customer.subscription.deleted") {
    await persistSubscription(event.data.object);
  }
}

/**
 * Change what a plan costs or includes. The price shown to people is read from Stripe, so it
 * cannot differ from what is charged. Subscribers on an earlier price keep their plan.
 */
export async function updateBillingPlan(
  plan: AccountPlan,
  input: { creditMills: number; watchSourceLimit?: number; stripePriceId?: string },
  stripe?: Stripe,
): Promise<void> {
  requireBilling();
  const plans = await getBillingPlans();
  const current = plans[plan];
  let { priceUsd, stripePriceId, previousPriceIds } = current;

  if (input.stripePriceId && input.stripePriceId !== stripePriceId) {
    if (plan === "free") throw badRequest("The free plan has no Stripe price.");
    const owner = planForPrice(plans, input.stripePriceId);
    if (owner && owner !== plan) throw conflict("Another plan already uses this price.");
    let price: Stripe.Price;
    try {
      price = await (stripe ?? getStripe()).prices.retrieve(input.stripePriceId);
    } catch {
      throw badRequest("Stripe has no price with this ID for the configured key.");
    }
    if (
      !price.active ||
      price.currency !== "usd" ||
      price.recurring?.interval !== "month" ||
      price.recurring.interval_count !== 1 ||
      !price.unit_amount
    ) {
      throw badRequest("The price must be an active monthly price in US dollars.");
    }
    previousPriceIds = [...previousPriceIds, ...(stripePriceId ? [stripePriceId] : [])].filter(
      (id) => id !== input.stripePriceId,
    );
    stripePriceId = input.stripePriceId;
    priceUsd = price.unit_amount / 100;
  }

  // Checked on every edit: raising the free credit and lowering the Starter price both break it.
  const freeCreditMills = plan === "free" ? input.creditMills : plans.free.creditMills;
  const starterPriceMills = (plan === "starter" ? priceUsd : plans.starter.priceUsd) * 1_000;
  const maxFreeMills = Math.floor(starterPriceMills / FREE_CREDIT_STARTER_DIVISOR);
  if (freeCreditMills > maxFreeMills)
    throw badRequest(
      `The free credit can be at most $${(maxFreeMills / 1_000).toFixed(2)} (the Starter price ÷ ${FREE_CREDIT_STARTER_DIVISOR}), so one Starter subscription pays for ${FREE_USERS_PER_STARTER} free users.`,
    );

  await updateBillingPlanRow(plan, {
    priceCents: Math.round(priceUsd * 100),
    creditMills: input.creditMills,
    watchSourceLimit: input.watchSourceLimit ?? current.watchSourceLimit,
    stripePriceId,
    previousPriceIds,
  });
}
