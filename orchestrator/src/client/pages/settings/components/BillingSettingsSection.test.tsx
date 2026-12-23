import type { BillingStatusResponse } from "@shared/types";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { BillingSettingsSection } from "./BillingSettingsSection";

const usage: BillingStatusResponse["usage"] = {
  tenantId: "tenant_default",
  userId: "alice",
  period: "2026-12",
  quotasEnabled: true,
  creditMills: 500,
  spentMills: 450,
  actions: [
    {
      action: "tailoring",
      period: "2026-12",
      usedUnits: 9,
      reservedUnits: 0,
      limitUnits: 10,
      availableUnits: 1,
    },
  ],
};

const free: BillingStatusResponse = {
  plan: "free",
  grantedPlan: null,
  platformAiIncluded: false,
  userEditableLlmSettings: true,
  creditMills: 500,
  subscription: null,
  usage,
  plans: [
    { plan: "free", priceUsd: 0, creditMills: 500, watchSourceLimit: 5 },
    { plan: "starter", priceUsd: 10, creditMills: 10_000, watchSourceLimit: 10 },
    { plan: "pro", priceUsd: 20, creditMills: 20_000, watchSourceLimit: 20 },
  ],
};

function view(status: BillingStatusResponse, checkoutResult?: "success" | "cancelled") {
  const onUpgrade = vi.fn();
  const onManage = vi.fn();
  render(
    <BillingSettingsSection
      status={status}
      isLoading={false}
      isBusy={false}
      checkoutResult={checkoutResult}
      onUpgrade={onUpgrade}
      onManage={onManage}
    />,
  );
  return { onUpgrade, onManage };
}

describe("BillingSettingsSection", () => {
  it("lets someone whose first payment expired subscribe again", () => {
    view({
      ...free,
      subscription: {
        status: "incomplete_expired",
        currentPeriodEnd: null,
        cancelAtPeriodEnd: false,
      },
    });
    expect(screen.getByRole("button", { name: "Starter · $10 / month" })).toBeEnabled();
  });

  it("offers both paid plans and shows what the credit has bought", () => {
    const { onUpgrade } = view(free);
    expect(screen.getByRole("heading", { name: "Free" })).toBeVisible();
    expect(screen.getByText("$0.45 of $0.50 used")).toBeVisible();
    expect(screen.getByText("$0.025")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Starter · $10 / month" }));
    fireEvent.click(screen.getByRole("button", { name: "Pro · $20 / month" }));
    expect(onUpgrade.mock.calls).toEqual([["starter"], ["pro"]]);
  });

  it("sends a subscriber to Stripe to change or cancel", () => {
    const { onManage } = view({
      ...free,
      plan: "pro",
      creditMills: 20_000,
      subscription: { status: "active", currentPeriodEnd: 1_800_000_000, cancelAtPeriodEnd: true },
    });
    expect(screen.getByText(/remains active until/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Manage subscription" }));
    expect(onManage).toHaveBeenCalledOnce();
  });

  it("says when a payment failed and sends the person to fix it", () => {
    const { onManage } = view({
      ...free,
      subscription: { status: "past_due", currentPeriodEnd: null, cancelAtPeriodEnd: false },
    });
    expect(screen.getByRole("alert")).toHaveTextContent("could not take your payment");
    fireEvent.click(screen.getByRole("button", { name: "Update payment method" }));
    expect(onManage).toHaveBeenCalledOnce();
  });

  it("follows a checkout until the plan is active", () => {
    view(free, "success");
    expect(screen.getByRole("status")).toHaveTextContent("Waiting for Stripe");
    cleanup();
    view(
      {
        ...free,
        plan: "starter",
        subscription: { status: "active", currentPeriodEnd: null, cancelAtPeriodEnd: false },
      },
      "success",
    );
    expect(screen.getByRole("status")).toHaveTextContent("Your Starter plan is active");
    cleanup();
    view(free, "cancelled");
    expect(screen.getByRole("status")).toHaveTextContent("You have not been charged");
  });

  it("asks nothing of someone who was given the top plan", () => {
    view({ ...free, plan: "pro", grantedPlan: "pro", creditMills: 20_000 });
    expect(screen.getByText("Free of charge")).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("explains when quotas are disabled", () => {
    view({ ...free, usage: { ...usage, quotasEnabled: false, actions: [] } });
    expect(screen.getByText("Usage limits are not enabled for this workspace.")).toBeVisible();
    expect(screen.queryByRole("progressbar")).toBeNull();
  });
});
