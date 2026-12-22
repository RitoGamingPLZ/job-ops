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
    expect((await getBillingPlans()).starter).toMatchObject({
      priceUsd: 10,
      creditMills: 10_000,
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
