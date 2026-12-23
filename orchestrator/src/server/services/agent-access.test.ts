import { afterEach, describe, expect, it, vi } from "vitest";

const subscription = vi.hoisted(() => ({ get: vi.fn(), granted: vi.fn() }));
vi.mock("@server/repositories/account-subscriptions", () => ({
  getAccountSubscription: subscription.get,
}));
vi.mock("@server/repositories/users", () => ({
  getGrantedPlan: subscription.granted,
  getUserPermissions: vi.fn(async () => null),
  getUserById: vi.fn(),
}));

vi.mock("@server/repositories/billing-plans", () => ({
  listBillingPlanRows: vi.fn(async () => []),
  seedStripePriceId: vi.fn(),
}));

import { agentAccessAllowed, isAllowedRedirectUri } from "./agent-access";

const identity = { tenantId: "t", userId: "u", username: "ada" };
const pro = { stripePriceId: "price_pro", stripeStatus: "active" };

describe("agent access plan gate", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    subscription.get.mockReset();
    subscription.granted.mockReset();
  });

  function hosted(access: string) {
    vi.stubEnv("JOBOPS_APP_MODE", "hosted");
    vi.stubEnv("JOBOPS_HOSTED_TENANT_ID", "t");
    vi.stubEnv("STRIPE_PRO_PRICE_ID", "price_pro");
    vi.stubEnv("JOBOPS_AGENT_ACCESS", access);
  }

  it("is open to every account unless the operator makes it paid", async () => {
    hosted("");
    expect(await agentAccessAllowed(identity)).toBe(true);
    vi.stubEnv("JOBOPS_APP_MODE", "local");
    vi.stubEnv("JOBOPS_AGENT_ACCESS", "paid");
    expect(await agentAccessAllowed(identity)).toBe(true);
    expect(subscription.get).not.toHaveBeenCalled();
  });

  it("needs a current subscription to the paid price when it is paid", async () => {
    hosted("paid");
    for (const [row, allowed] of [
      [null, false],
      [{ ...pro, stripeStatus: "past_due" }, false],
      [{ ...pro, stripePriceId: "price_other" }, false],
      [pro, true],
      [{ ...pro, stripeStatus: "trialing" }, true],
    ] as const) {
      subscription.get.mockResolvedValueOnce(row);
      expect(await agentAccessAllowed(identity)).toBe(allowed);
    }
  });

  it("lets a plan given by the admin through without payment", async () => {
    hosted("paid");
    subscription.get.mockResolvedValue(null);
    subscription.granted.mockResolvedValue("starter");
    expect(await agentAccessAllowed(identity)).toBe(true);
  });

  it("only redirects to https or this machine", () => {
    expect(isAllowedRedirectUri("https://platform.example/cb")).toBe(true);
    expect(isAllowedRedirectUri("http://127.0.0.1:3000/cb")).toBe(true);
    expect(isAllowedRedirectUri("http://platform.example/cb")).toBe(false);
    expect(isAllowedRedirectUri("javascript:alert(1)")).toBe(false);
    expect(isAllowedRedirectUri("https://user:pass@platform.example/cb")).toBe(false);
  });
});
