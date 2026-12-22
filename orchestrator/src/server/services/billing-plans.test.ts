import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSqliteTestDb } from "../testing/sqlite-test-db";

const price = (over: Record<string, unknown> = {}) => ({
  active: true,
  currency: "usd",
  unit_amount: 1_200,
  recurring: { interval: "month", interval_count: 1 },
  ...over,
});
const stripe = (result: unknown) => ({ prices: { retrieve: vi.fn(async () => result) } }) as never;

describe("billing plans", () => {
  const database = useSqliteTestDb();

  beforeEach(async () => {
    vi.stubEnv("JOBOPS_BILLING_ENABLED", "true");
    vi.stubEnv("STRIPE_STARTER_PRICE_ID", "price_env_starter");
    await database.open();
  });

  afterEach(async () => {
    await database.close();
    vi.unstubAllEnvs();
  });

  it("starts from the seeded rows and takes a missing price ID from the environment once", async () => {
    const { getBillingPlans } = await import("./billing-plans");
    const seeded = await getBillingPlans();
    expect(seeded.free).toMatchObject({ priceUsd: 0, creditMills: 1_000, watchSourceLimit: 5 });
    expect(seeded.starter.watchSourceLimit).toBe(10);
    expect(seeded.pro.watchSourceLimit).toBe(20);
    expect(seeded.pro).toMatchObject({ priceUsd: 40, creditMills: 40_000 });
    expect(seeded.starter).toMatchObject({
      priceUsd: 15,
      creditMills: 15_000,
      stripePriceId: "price_env_starter",
    });

    vi.stubEnv("STRIPE_STARTER_PRICE_ID", "price_env_other");
    expect((await getBillingPlans()).starter.stripePriceId).toBe("price_env_starter");
  });

  it("reads the new price from Stripe and keeps subscribers on the old one", async () => {
    const { getBillingPlans, planForPrice } = await import("./billing-plans");
    const { updateBillingPlan } = await import("./billing");

    await updateBillingPlan(
      "starter",
      { creditMills: 12_000, stripePriceId: "price_new" },
      stripe(price()),
    );

    const plans = await getBillingPlans();
    expect(plans.starter).toMatchObject({
      priceUsd: 12,
      creditMills: 12_000,
      stripePriceId: "price_new",
    });
    expect(planForPrice(plans, "price_new")).toBe("starter");
    expect(planForPrice(plans, "price_env_starter")).toBe("starter");
    await expect(
      updateBillingPlan("pro", { creditMills: 1, stripePriceId: "price_new" }, stripe(price())),
    ).rejects.toThrow("Another plan");
  });

  it("keeps the free credit at most a tenth of the Starter price", async () => {
    const { getBillingPlans } = await import("./billing-plans");
    const { updateBillingPlan } = await import("./billing");

    // A $15 Starter allows up to $1.50 of free credit; the seeded $1 is inside it.
    expect((await getBillingPlans()).free.creditMills).toBe(1_000);
    await updateBillingPlan("free", { creditMills: 1_500 });
    await expect(updateBillingPlan("free", { creditMills: 1_501 })).rejects.toThrow(
      "at most $1.50 (the Starter price ÷ 10)",
    );
    // A cheaper Starter price would leave the free credit above the line.
    await expect(
      updateBillingPlan(
        "starter",
        { creditMills: 8_000, stripePriceId: "price_cheap" },
        stripe(price({ unit_amount: 800 })),
      ),
    ).rejects.toThrow("at most $0.80");
    expect((await getBillingPlans()).starter.priceUsd).toBe(15);
    // A dearer one makes room for more.
    await updateBillingPlan(
      "starter",
      { creditMills: 20_000, stripePriceId: "price_dear" },
      stripe(price({ unit_amount: 2_000 })),
    );
    await updateBillingPlan("free", { creditMills: 2_000 });
    expect((await getBillingPlans()).free.creditMills).toBe(2_000);
  });

  it.each([
    { active: false },
    { currency: "gbp" },
    { recurring: { interval: "year", interval_count: 1 } },
  ])("refuses a price that is not monthly US dollars: %o", async (over) => {
    const { updateBillingPlan } = await import("./billing");
    await expect(
      updateBillingPlan("pro", { creditMills: 1, stripePriceId: "price_bad" }, stripe(price(over))),
    ).rejects.toThrow("active monthly price");
  });
});
