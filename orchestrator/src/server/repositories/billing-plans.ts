import { and, eq, isNull } from "drizzle-orm";
import { db, schema } from "../db";

const { billingPlans } = schema;

type BillingPlanRow = typeof billingPlans.$inferSelect;

export async function listBillingPlanRows(): Promise<BillingPlanRow[]> {
  return db.select().from(billingPlans);
}

/** Record a price that so far only the server's environment knows. Never replaces one. */
export async function seedStripePriceId(plan: string, stripePriceId: string): Promise<void> {
  await db
    .update(billingPlans)
    .set({ stripePriceId })
    .where(and(eq(billingPlans.plan, plan), isNull(billingPlans.stripePriceId)));
}

export async function updateBillingPlanRow(
  plan: string,
  values: {
    priceCents: number;
    creditMills: number;
    watchSourceLimit: number;
    stripePriceId: string | null;
    previousPriceIds: string[];
  },
): Promise<void> {
  await db
    .update(billingPlans)
    .set({
      ...values,
      previousPriceIds: JSON.stringify(values.previousPriceIds),
      updatedAt: new Date().toISOString(),
    })
    .where(eq(billingPlans.plan, plan));
}
