import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("hosted billing service", () => {
  const originalEnv = { ...process.env };
  let tempDir: string;
  let closeDb: (() => void) | null = null;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "job-ops-billing-"));
    vi.resetModules();
    process.env = {
      ...originalEnv,
      DATA_DIR: tempDir,
      NODE_ENV: "test",
      JOBOPS_APP_MODE: "hosted",
      JOBOPS_HOSTED_TENANT_ID: "tenant_default",
      JOBOPS_PUBLIC_BASE_URL: "https://cloud.jobops.example/path",
      STRIPE_SECRET_KEY: "sk_test_jobops",
      STRIPE_WEBHOOK_SECRET: "whsec_jobops",
      STRIPE_PRO_PRICE_ID: "price_pro",
    };
    await import("@server/db/migrate");
    ({ closeDb } = await import("@server/db"));
    const { db, schema } = await import("@server/db");
    await db.insert(schema.users).values({
      id: "alice",
      username: "alice",
      displayName: "Alice",
      passwordHash: "hash",
      passwordSalt: "salt",
    });
    await db.insert(schema.tenantMemberships).values({
      id: "membership-alice",
      userId: "alice",
      tenantId: "tenant_default",
      role: "member",
    });
  });

  afterEach(async () => {
    closeDb?.();
    process.env = { ...originalEnv };
    await rm(tempDir, { recursive: true, force: true });
  });

  async function withAlice<T>(work: () => Promise<T>) {
    const { runWithRequestContext } = await import("@infra/request-context");
    return runWithRequestContext(
      {
        tenantId: "tenant_default",
        userId: "alice",
        username: "alice",
      },
      work,
    );
  }

  function subscription(status: Stripe.Subscription.Status = "active") {
    return {
      id: "sub_alice",
      object: "subscription",
      created: 100,
      customer: "cus_alice",
      status,
      cancel_at_period_end: false,
      metadata: {
        jobops_tenant_id: "tenant_default",
        jobops_user_id: "alice",
      },
      items: {
        data: [
          {
            current_period_end: 2_000_000_000,
            price: { id: "price_pro" },
          },
        ],
      },
    } as unknown as Stripe.Subscription;
  }

  it("creates one server-priced Checkout session tied to tenant and user", async () => {
    const createCustomer = vi.fn().mockResolvedValue({ id: "cus_alice" });
    const createSession = vi
      .fn()
      .mockResolvedValue({ url: "https://checkout.stripe.test/session" });
    const stripe = {
      customers: { create: createCustomer },
      checkout: { sessions: { create: createSession } },
    } as unknown as Stripe;
    const { createCheckoutSession } = await import("./billing");

    await expect(withAlice(() => createCheckoutSession(stripe))).resolves.toEqual({
      url: "https://checkout.stripe.test/session",
    });
    expect(createCustomer).toHaveBeenCalledWith({
      metadata: {
        jobops_tenant_id: "tenant_default",
        jobops_user_id: "alice",
      },
    });
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        customer: "cus_alice",
        client_reference_id: "alice",
        line_items: [{ price: "price_pro", quantity: 1 }],
        metadata: {
          jobops_tenant_id: "tenant_default",
          jobops_user_id: "alice",
        },
        success_url: "https://cloud.jobops.example/settings?billing=success",
      }),
    );
  });

  it("does not create a second Checkout subscription while one is open", async () => {
    const { saveSubscriptionState } = await import("@server/repositories/account-subscriptions");
    await saveSubscriptionState({
      scope: { tenantId: "tenant_default", userId: "alice" },
      stripeCustomerId: "cus_alice",
      stripeSubscriptionId: "sub_alice",
      stripeSubscriptionCreatedAt: 100,
      stripePriceId: "price_old",
      stripeStatus: "past_due",
      currentPeriodEnd: 2_000_000_000,
      cancelAtPeriodEnd: false,
    });

    const createSession = vi.fn();
    const stripe = {
      customers: { create: vi.fn() },
      checkout: { sessions: { create: createSession } },
    } as unknown as Stripe;
    const { createCheckoutSession } = await import("./billing");

    await expect(withAlice(() => createCheckoutSession(stripe))).rejects.toMatchObject({
      status: 409,
      code: "CONFLICT",
    });
    expect(createSession).not.toHaveBeenCalled();
  });

  async function saveAlice(stripeStatus: string | null) {
    const repo = await import("@server/repositories/account-subscriptions");
    const scope = { tenantId: "tenant_default", userId: "alice" };
    await repo.saveStripeCustomer(scope, "cus_alice");
    if (stripeStatus)
      await repo.saveSubscriptionState({
        scope,
        stripeCustomerId: "cus_alice",
        stripeSubscriptionId: "sub_alice",
        stripeSubscriptionCreatedAt: 100,
        stripePriceId: "price_pro",
        stripeStatus,
        currentPeriodEnd: 2_000_000_000,
        cancelAtPeriodEnd: false,
      });
    return () => repo.getAccountSubscription(scope);
  }

  /** Enough of Stripe to hold one customer's checkout pages and subscriptions. */
  function fakeStripe(subscriptions: Stripe.Subscription[] = []) {
    const pages: { id: string; status: string }[] = [];
    const calls = {
      createCustomer: vi.fn(async () => ({ id: "cus_new" })),
      list: vi.fn(async () => ({ data: pages.filter((page) => page.status === "open") })),
      expire: vi.fn(async (id: string) => {
        pages.find((page) => page.id === id)!.status = "expired";
      }),
      createSession: vi.fn(async (_input: { customer: string }) => {
        const id = `cs_${pages.length + 1}`;
        pages.push({ id, status: "open" });
        return { id, url: `https://checkout.stripe.test/${id}` };
      }),
    };
    const stripe = {
      customers: { create: calls.createCustomer },
      checkout: {
        sessions: { create: calls.createSession, list: calls.list, expire: calls.expire },
      },
      subscriptions: { list: vi.fn(async () => ({ data: subscriptions })) },
    } as unknown as Stripe;
    return { stripe, pages, ...calls };
  }

  it("leaves only the newest checkout payable, even when two are asked for at once", async () => {
    const { stripe, pages, createCustomer } = fakeStripe();
    const { createCheckoutSession } = await import("./billing");
    await withAlice(() =>
      Promise.all([createCheckoutSession(stripe, "pro"), createCheckoutSession(stripe, "pro")]),
    );
    expect(pages.map((page) => page.status)).toEqual(["expired", "open"]);
    expect(createCustomer).toHaveBeenCalledOnce();
  });

  it("stops when the earlier checkout was just paid", async () => {
    await saveAlice(null);
    const { stripe, pages, expire, createSession } = fakeStripe();
    pages.push({ id: "cs_paid", status: "open" });
    expire.mockRejectedValueOnce(new Error("already complete"));
    const { createCheckoutSession } = await import("./billing");
    await expect(withAlice(() => createCheckoutSession(stripe))).rejects.toMatchObject({
      status: 409,
    });
    expect(createSession).not.toHaveBeenCalled();
  });

  it("finds a subscription at Stripe whose webhook has not arrived", async () => {
    const saved = await saveAlice(null);
    const { stripe, createSession } = fakeStripe([subscription("active")]);
    const { createCheckoutSession } = await import("./billing");
    await expect(withAlice(() => createCheckoutSession(stripe))).rejects.toMatchObject({
      status: 409,
    });
    expect(createSession).not.toHaveBeenCalled();
    expect(await saved()).toMatchObject({ stripeStatus: "active" });
  });

  it("makes a new customer when the key's Stripe account does not have the saved one", async () => {
    const saved = await saveAlice(null);
    const { stripe, list, createSession } = fakeStripe();
    list.mockRejectedValueOnce(Object.assign(new Error("none"), { code: "resource_missing" }));
    const { createCheckoutSession } = await import("./billing");
    await withAlice(() => createCheckoutSession(stripe));
    expect(createSession.mock.calls[0][0].customer).toBe("cus_new");
    expect(await saved()).toMatchObject({ stripeCustomerId: "cus_new" });
  });

  it("deletes the Stripe customer with the account, and reports when Stripe did not", async () => {
    await saveAlice("active");
    const del = vi.fn().mockResolvedValue({ deleted: true });
    const stripe = { customers: { del } } as unknown as Stripe;
    const { deleteStripeCustomer } = await import("./billing");
    const scope = { tenantId: "tenant_default", userId: "alice" };

    await deleteStripeCustomer({ ...scope, userId: "never-paid" }, stripe);
    expect(del).not.toHaveBeenCalled();
    await deleteStripeCustomer(scope, stripe);
    expect(del).toHaveBeenCalledWith("cus_alice");

    del.mockRejectedValueOnce(Object.assign(new Error("gone"), { code: "resource_missing" }));
    await deleteStripeCustomer(scope, stripe);
    del.mockRejectedValueOnce(new Error("down"));
    await expect(deleteStripeCustomer(scope, stripe)).rejects.toMatchObject({ status: 502 });
    // Without a key nothing can be cancelled, so an account that is being charged must stay.
    delete process.env.STRIPE_SECRET_KEY;
    await expect(deleteStripeCustomer(scope)).rejects.toMatchObject({ status: 503 });
  });

  it("rejects invalid webhook signatures before handling payloads", async () => {
    const stripe = {
      webhooks: {
        constructEvent: vi.fn(() => {
          throw new Error("bad signature");
        }),
      },
    } as unknown as Stripe;
    const { handleStripeWebhook } = await import("./billing");

    await expect(handleStripeWebhook(Buffer.from("{}"), "invalid", stripe)).rejects.toMatchObject({
      status: 400,
      code: "INVALID_REQUEST",
      message: "Invalid Stripe webhook signature.",
    });
  });

  it("applies subscription webhooks idempotently and ignores an older replacement", async () => {
    const active = subscription("active");
    const constructEvent = vi.fn();
    const retrieve = vi.fn().mockResolvedValue(active);
    const stripe = {
      webhooks: { constructEvent },
      subscriptions: { retrieve },
    } as unknown as Stripe;
    const { handleStripeWebhook } = await import("./billing");
    const { getCurrentAccountEntitlements } = await import("./account-entitlements");

    constructEvent.mockReturnValue({
      type: "customer.subscription.created",
      data: { object: active },
    });
    await handleStripeWebhook(Buffer.from("{}"), "valid", stripe);
    await handleStripeWebhook(Buffer.from("{}"), "valid", stripe);
    await expect(withAlice(getCurrentAccountEntitlements)).resolves.toMatchObject({ plan: "pro" });

    constructEvent.mockReturnValue({
      type: "customer.subscription.deleted",
      data: { object: { ...active, status: "canceled" } },
    });
    await handleStripeWebhook(Buffer.from("{}"), "valid", stripe);
    await expect(withAlice(getCurrentAccountEntitlements)).resolves.toMatchObject({ plan: "free" });

    const older = {
      ...active,
      id: "sub_older",
      created: 50,
      customer: "cus_older",
      status: "active",
    } as Stripe.Subscription;
    retrieve.mockResolvedValue(older);
    constructEvent.mockReturnValue({
      type: "customer.subscription.updated",
      data: { object: older },
    });
    await handleStripeWebhook(Buffer.from("{}"), "valid", stripe);
    await expect(withAlice(getCurrentAccountEntitlements)).resolves.toMatchObject({ plan: "free" });
    const { getAccountSubscription } = await import("@server/repositories/account-subscriptions");
    await expect(
      getAccountSubscription({ tenantId: "tenant_default", userId: "alice" }),
    ).resolves.toMatchObject({
      stripeCustomerId: "cus_alice",
      stripeSubscriptionId: "sub_alice",
      stripeStatus: "canceled",
    });
  });
});
