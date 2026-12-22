export const HOSTED_USAGE_ACTIONS = [
  "job_search",
  "pipeline_run",
  "tailoring",
  "ghostwriter",
  "pdf_export",
  "application",
  "job_score",
  /** Scoring, tailoring or Ghostwriter that ran on the account's own AI key: free, but counted. */
  "own_key_ai",
] as const;

export type HostedUsageAction = (typeof HOSTED_USAGE_ACTIONS)[number];

export type HostedUsageReservationStatus = "reserved" | "settled" | "refunded";

export interface HostedUsageActionSummary {
  action: HostedUsageAction;
  period: string;
  usedUnits: number;
  reservedUnits: number;
  limitUnits: number;
  availableUnits: number;
}

export interface HostedUsageSummary {
  /** This month's credit and how much of it is used, in mills (thousandths of a dollar). */
  creditMills: number | null;
  spentMills: number;
  tenantId: string | null;
  userId: string | null;
  period: string;
  quotasEnabled: boolean;
  actions: HostedUsageActionSummary[];
}
