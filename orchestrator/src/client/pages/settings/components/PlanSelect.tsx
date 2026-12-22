import * as api from "@client/api";
import { queryKeys } from "@client/lib/queryKeys";
import { ACCOUNT_PLANS, type AccountPlan, PLAN_LABELS } from "@shared/types";
import { useQuery } from "@tanstack/react-query";

export function useBillingEnabled(): boolean {
  const status = useQuery({ queryKey: queryKeys.app.status(), queryFn: api.getAppStatus });
  return Boolean(status.data?.capabilities?.billing);
}

/** The plan an admin gives an account without payment. */
export function PlanSelect({
  value,
  onChange,
  disabled,
  label,
}: {
  value: AccountPlan;
  onChange: (plan: AccountPlan) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <select
      className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      value={value}
      disabled={disabled}
      aria-label={label}
      onChange={(event) => onChange(event.currentTarget.value as AccountPlan)}
    >
      {ACCOUNT_PLANS.map((plan) => (
        <option key={plan} value={plan}>
          {plan === "free"
            ? "No free plan (they pay for upgrades)"
            : `${PLAN_LABELS[plan]}, free of charge`}
        </option>
      ))}
    </select>
  );
}
