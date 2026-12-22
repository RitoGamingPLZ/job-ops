import type {
  AccountPlan,
  BillingPlanSettings,
  BillingStatusResponse,
  PaidPlan,
} from "@shared/types";
import { fetchApi } from "./core";

export async function getBillingStatus(): Promise<BillingStatusResponse> {
  return fetchApi<BillingStatusResponse>("/billing/status");
}

export async function createBillingCheckout(plan: PaidPlan): Promise<{ url: string }> {
  return fetchApi<{ url: string }>("/billing/checkout", {
    method: "POST",
    body: JSON.stringify({ plan }),
  });
}

export async function getBillingPlans(): Promise<BillingPlanSettings[]> {
  return fetchApi<BillingPlanSettings[]>("/billing/plans");
}

export async function updateBillingPlan(
  plan: AccountPlan,
  input: { creditMills: number; watchSourceLimit: number; stripePriceId?: string },
): Promise<BillingPlanSettings[]> {
  return fetchApi<BillingPlanSettings[]>(`/billing/plans/${plan}`, {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export async function createBillingPortal(): Promise<{ url: string }> {
  return fetchApi<{ url: string }>("/billing/portal", { method: "POST" });
}
