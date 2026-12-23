import { SettingsSectionFrame } from "@client/pages/settings/components/SettingsSectionFrame";
import {
  hasCurrentSubscription,
  hasPaymentProblem,
} from "@client/pages/settings/subscription-status";
import {
  ACTION_PRICE_MILLS,
  type BillingStatusResponse,
  type HostedUsageAction,
  type PaidPlan,
  PLAN_LABELS,
} from "@shared/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";
import { cn } from "@/lib/utils";

type BillingSettingsSectionProps = {
  status: BillingStatusResponse | undefined;
  isLoading: boolean;
  isBusy: boolean;
  /** How the checkout the person just came back from ended. */
  checkoutResult?: "success" | "cancelled" | null;
  onUpgrade: (plan: PaidPlan) => void;
  onManage: () => void;
};

const usageLabels: Record<HostedUsageAction, string> = {
  job_score: "Jobs scored",
  job_search: "Job-source searches",
  pipeline_run: "Search runs",
  tailoring: "AI writing (resumes, letters, checks)",
  ghostwriter: "Ghostwriter replies",
  pdf_export: "PDF exports",
  application: "Applications",
  own_key_ai: "AI on your own key",
};

const dollars = (mills: number, digits = 2) => `$${(mills / 1_000).toFixed(digits)}`;

function formatPeriodEnd(value: number | null): string | null {
  if (!value) return null;
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(new Date(value * 1_000));
}

export function BillingSettingsSection({
  status,
  isLoading,
  isBusy,
  checkoutResult = null,
  onUpgrade,
  onManage,
}: BillingSettingsSectionProps) {
  const plan = status?.plan ?? "free";
  const subscribed = Boolean(
    status?.subscription &&
    !["canceled", "incomplete_expired"].includes(status.subscription.status),
  );
  const granted = Boolean(status?.grantedPlan && status.grantedPlan === plan && !subscribed);
  const periodEnd = formatPeriodEnd(status?.subscription?.currentPeriodEnd ?? null);
  const usage = status?.usage;
  const credit = usage?.creditMills ?? 0;
  const spent = usage?.spentMills ?? 0;
  const percentage = credit ? Math.min(100, (spent / credit) * 100) : 0;
  const paymentProblem = hasPaymentProblem(status);
  const checkoutMessage =
    checkoutResult === "cancelled" && !subscribed
      ? "Checkout was cancelled. You have not been charged."
      : checkoutResult === "success" && !paymentProblem
        ? hasCurrentSubscription(status)
          ? `Thank you. Your ${PLAN_LABELS[plan]} plan is active.`
          : "Thank you. Waiting for Stripe to confirm your payment. This usually takes a few seconds; reload the page if it takes longer than a minute."
        : null;
  const busy = isLoading || isBusy || !status;
  const watchLimit = status?.plans.find((offer) => offer.plan === plan)?.watchSourceLimit;

  return (
    <SettingsSectionFrame mode="panel" title="Plan & Billing" value="billing">
      {checkoutMessage ? (
        <p
          role="status"
          className="mb-4 rounded-md border border-border/60 bg-muted/40 p-3 text-sm"
        >
          {checkoutMessage}
        </p>
      ) : null}
      {paymentProblem ? (
        <p
          role="alert"
          className="mb-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm"
        >
          Stripe could not take your payment, so your subscription is on hold. Update your payment
          method to get your plan back.
        </p>
      ) : null}
      <Card>
        <CardHeader className="flex flex-col gap-4 p-6 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <h3 className="text-lg font-semibold tracking-tight">{PLAN_LABELS[plan]}</h3>
              <Badge variant="outline">{granted ? "Free of charge" : "Current plan"}</Badge>
            </div>
            <p className="max-w-xl text-sm text-muted-foreground">
              {granted
                ? "Given with your account. There is nothing to pay."
                : status
                  ? `Each month includes ${dollars(status.creditMills)} of usage.`
                  : ""}
              {status?.platformAiIncluded ? " AI is included." : " Connect your own AI provider."}
              {" Scoring, tailoring and Ghostwriter are free on your own AI key."}
              {watchLimit === undefined ? "" : ` You can watch up to ${watchLimit} companies.`}
            </p>
            {status?.subscription?.cancelAtPeriodEnd ? (
              <p className="text-sm text-warning">
                Your plan remains active
                {periodEnd ? ` until ${periodEnd}` : " until the current period ends"}.
              </p>
            ) : null}
          </div>

          {subscribed ? (
            <Button type="button" variant="outline" disabled={busy} onClick={onManage}>
              {isBusy
                ? "Opening Stripe…"
                : paymentProblem
                  ? "Update payment method"
                  : "Manage subscription"}
            </Button>
          ) : granted && plan === "pro" ? null : (
            <div className="flex flex-col gap-2">
              {(status?.plans ?? []).map((offer) =>
                offer.plan === "free" || offer.plan === plan ? null : (
                  <Button
                    key={offer.plan}
                    type="button"
                    disabled={busy}
                    onClick={() => onUpgrade(offer.plan as PaidPlan)}
                  >
                    {PLAN_LABELS[offer.plan]} · ${offer.priceUsd} / month
                  </Button>
                ),
              )}
            </div>
          )}
        </CardHeader>

        {usage ? (
          <>
            <Separator />
            <CardContent className="flex flex-col gap-5 p-6">
              <div className="flex items-baseline justify-between gap-4">
                <h4 className="font-semibold tracking-tight">Monthly usage</h4>
                <span className="text-xs text-muted-foreground">Resets monthly</span>
              </div>
              {usage.quotasEnabled ? (
                <>
                  <div className="flex flex-col gap-2">
                    <span className="text-sm font-medium tabular-nums">
                      {dollars(spent)} of {dollars(credit)} used
                    </span>
                    <Progress
                      value={percentage}
                      aria-label="Monthly credit usage"
                      className={cn(
                        "h-1.5 bg-muted [&>div]:bg-foreground/50",
                        percentage >= 80 && percentage < 100 && "[&>div]:bg-warning",
                        percentage >= 100 && "[&>div]:bg-destructive",
                      )}
                    />
                  </div>
                  <table className="w-full text-sm">
                    <thead className="text-left text-xs text-muted-foreground">
                      <tr>
                        <th className="pb-2 font-medium">Use</th>
                        <th className="pb-2 text-right font-medium">Price each</th>
                        <th className="pb-2 text-right font-medium">Used</th>
                      </tr>
                    </thead>
                    <tbody className="tabular-nums">
                      {usage.actions.map((item) => (
                        <tr key={item.action} className="border-t border-border/50">
                          <td className="py-2">{usageLabels[item.action]}</td>
                          <td className="py-2 text-right text-muted-foreground">
                            {ACTION_PRICE_MILLS[item.action]
                              ? dollars(ACTION_PRICE_MILLS[item.action], 3)
                              : "Free"}
                          </td>
                          <td className="py-2 text-right">{item.usedUnits + item.reservedUnits}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </>
              ) : (
                <p className="text-sm text-muted-foreground">
                  Usage limits are not enabled for this workspace.
                </p>
              )}
            </CardContent>
          </>
        ) : null}
      </Card>
    </SettingsSectionFrame>
  );
}
