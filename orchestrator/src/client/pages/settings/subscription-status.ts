import type { BillingStatusResponse } from "@shared/types";

/** Paid up: the account has what the plan includes. */
export function hasCurrentSubscription(status: BillingStatusResponse | undefined): boolean {
  return ["active", "trialing"].includes(status?.subscription?.status ?? "");
}

/** Stripe could not take a payment, so the plan is on hold until the card is fixed. */
export function hasPaymentProblem(status: BillingStatusResponse | undefined): boolean {
  return ["past_due", "unpaid", "incomplete"].includes(status?.subscription?.status ?? "");
}
