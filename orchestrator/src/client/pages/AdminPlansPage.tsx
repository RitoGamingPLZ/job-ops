import * as api from "@client/api";
import { PageHeader, PageMain } from "@client/components/layout";
import { showErrorToast } from "@client/lib/error-toast";
import {
  type BillingPlanSettings,
  FREE_CREDIT_STARTER_DIVISOR,
  FREE_USERS_PER_STARTER,
  MAX_WATCHLIST_SOURCES,
  PLAN_LABELS,
} from "@shared/types";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CreditCard } from "lucide-react";
import type React from "react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

const PLANS_QUERY_KEY = ["billing", "plans"] as const;

function PlanForm({ settings }: { settings: BillingPlanSettings }) {
  const queryClient = useQueryClient();
  const [credit, setCredit] = useState(String(settings.creditMills / 1_000));
  const [watchLimit, setWatchLimit] = useState(String(settings.watchSourceLimit));
  const [priceId, setPriceId] = useState(settings.stripePriceId ?? "");
  const name = PLAN_LABELS[settings.plan];
  const paid = settings.plan !== "free";

  const save = useMutation({
    mutationFn: () =>
      api.updateBillingPlan(settings.plan, {
        creditMills: Math.round(Number(credit) * 1_000),
        watchSourceLimit: Number(watchLimit),
        ...(paid && priceId.trim() ? { stripePriceId: priceId.trim() } : {}),
      }),
    onSuccess: (plans) => {
      queryClient.setQueryData(PLANS_QUERY_KEY, plans);
      toast.success(`${name} plan saved`);
    },
    onError: (error) => showErrorToast(error, "Failed to save the plan"),
  });
  const valid =
    credit.trim() !== "" &&
    Number(credit) >= 0 &&
    Number(credit) <= 10_000 &&
    watchLimit.trim() !== "" &&
    Number.isInteger(Number(watchLimit)) &&
    Number(watchLimit) >= 0 &&
    Number(watchLimit) <= MAX_WATCHLIST_SOURCES;

  return (
    <Card>
      <CardContent className="p-6">
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate();
          }}
        >
          <div className="flex items-baseline justify-between gap-4">
            <h3 className="text-lg font-semibold tracking-tight">{name}</h3>
            <span className="text-sm text-muted-foreground">
              {paid ? `$${settings.priceUsd} / month` : "No charge"}
            </span>
          </div>
          <label className="flex flex-col gap-1.5 text-sm font-medium">
            Monthly usage credit (US$)
            <Input
              type="number"
              min={0}
              max={10_000}
              step="0.01"
              value={credit}
              onChange={(event) => setCredit(event.currentTarget.value)}
              aria-label={`${name} monthly credit`}
            />
            {paid ? null : (
              <span className="font-normal text-muted-foreground">
                At most the Starter price ÷ {FREE_CREDIT_STARTER_DIVISOR}, so one Starter
                subscription pays for {FREE_USERS_PER_STARTER} free users.
              </span>
            )}
          </label>
          <label className="flex flex-col gap-1.5 text-sm font-medium">
            Watched companies
            <Input
              type="number"
              min={0}
              max={MAX_WATCHLIST_SOURCES}
              step="1"
              value={watchLimit}
              onChange={(event) => setWatchLimit(event.currentTarget.value)}
              aria-label={`${name} watched companies`}
            />
          </label>
          {paid ? (
            <label className="flex flex-col gap-1.5 text-sm font-medium">
              Stripe price ID
              <Input
                value={priceId}
                placeholder="price_..."
                onChange={(event) => setPriceId(event.currentTarget.value)}
                aria-label={`${name} Stripe price ID`}
              />
              <span className="font-normal text-muted-foreground">
                To change the price, create a monthly US$ price in Stripe and paste its ID. Current
                subscribers keep their old price.
              </span>
            </label>
          ) : null}
          <div>
            <Button type="submit" disabled={!valid || save.isPending}>
              {save.isPending ? "Saving…" : `Save ${name}`}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

/** Administrator console: what each plan costs and includes. */
export const AdminPlansPage: React.FC = () => {
  const plansQuery = useQuery({
    queryKey: PLANS_QUERY_KEY,
    queryFn: api.getBillingPlans,
    retry: false,
  });

  return (
    <>
      <PageHeader
        icon={CreditCard}
        title="Plans"
        subtitle="Price, monthly credit and watchlist size of each plan."
      />
      <PageMain>
        <div className="mx-auto flex max-w-2xl flex-col gap-4">
          {plansQuery.isError ? (
            <p className="text-sm text-muted-foreground">
              Plans are unavailable. Billing may be switched off on this server.
            </p>
          ) : null}
          {plansQuery.data?.map((settings) => (
            <PlanForm key={settings.plan} settings={settings} />
          ))}
        </div>
      </PageMain>
    </>
  );
};
