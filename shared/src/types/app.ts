export const JOBOPS_APP_MODE_VALUES = ["local", "hosted"] as const;

export type JobOpsAppMode = (typeof JOBOPS_APP_MODE_VALUES)[number];

export interface JobOpsAppCapabilities {
  /** Anyone may create an account, without an invitation. */
  signups: boolean;
  platformLlm: boolean;
  quotas: boolean;
  /** Plans, quotas and Stripe are on: always in hosted mode, opt-in for a local server. */
  billing: boolean;
  userEditableLlmSettings: boolean;
}

export interface JobOpsAppStatusResponse {
  appMode: JobOpsAppMode;
  capabilities: JobOpsAppCapabilities;
  hostedTenantConfigured: boolean;
}
