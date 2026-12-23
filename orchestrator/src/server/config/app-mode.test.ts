import { describe, expect, it } from "vitest";
import { getJobOpsAppConfig, getJobOpsAppStatus } from "./app-mode";

describe("hosted app-mode config", () => {
  it("defaults to local mode with hosted capabilities disabled", () => {
    expect(getJobOpsAppStatus({})).toEqual({
      appMode: "local",
      capabilities: {
        signups: false,
        platformLlm: false,
        quotas: false,
        userEditableLlmSettings: true,
        billing: false,
      },
      hostedTenantConfigured: false,
    });
  });

  it("requires a hosted tenant id in hosted mode", () => {
    expect(() =>
      getJobOpsAppConfig({
        JOBOPS_APP_MODE: "hosted",
      }),
    ).toThrow("JOBOPS_HOSTED_TENANT_ID is required when JOBOPS_APP_MODE=hosted.");
  });

  it("accepts JOBOPS_MODE as the hosted-mode alias", () => {
    expect(
      getJobOpsAppStatus({
        JOBOPS_MODE: "hosted",
        JOBOPS_HOSTED_TENANT_ID: "tenant_hosted",
      }),
    ).toMatchObject({ appMode: "hosted", hostedTenantConfigured: true });
  });

  it("rejects an invalid app mode", () => {
    expect(() =>
      getJobOpsAppConfig({
        JOBOPS_APP_MODE: "cloud",
      }),
    ).toThrow('JOBOPS_APP_MODE must be "local" or "hosted"');
  });

  it("rejects invalid boolean flags", () => {
    expect(() =>
      getJobOpsAppConfig({
        JOBOPS_HOSTED_SIGNUPS_ENABLED: "sometimes",
      }),
    ).toThrow("JOBOPS_HOSTED_SIGNUPS_ENABLED must be a boolean flag");
  });

  it("opens sign-up on a local server only with its own flag", () => {
    const status = (env: Record<string, string>) => getJobOpsAppStatus(env).capabilities.signups;
    expect(status({ JOBOPS_OPEN_SIGNUPS_ENABLED: "true" })).toBe(true);
    expect(
      status({
        JOBOPS_APP_MODE: "hosted",
        JOBOPS_HOSTED_TENANT_ID: "tenant_hosted",
        JOBOPS_OPEN_SIGNUPS_ENABLED: "true",
      }),
    ).toBe(false);
  });

  it("only activates hosted flags in hosted mode", () => {
    const localStatus = getJobOpsAppStatus({
      JOBOPS_HOSTED_SIGNUPS_ENABLED: "true",
      JOBOPS_HOSTED_PLATFORM_LLM_ENABLED: "true",
      JOBOPS_HOSTED_QUOTAS_ENABLED: "true",
      JOBOPS_HOSTED_TENANT_ID: "tenant_hosted",
    });
    expect(localStatus).toEqual({
      appMode: "local",
      capabilities: {
        signups: false,
        platformLlm: false,
        quotas: false,
        userEditableLlmSettings: true,
        billing: false,
      },
      hostedTenantConfigured: false,
    });

    const hostedStatus = getJobOpsAppStatus({
      JOBOPS_APP_MODE: "hosted",
      JOBOPS_HOSTED_SIGNUPS_ENABLED: "true",
      JOBOPS_HOSTED_PLATFORM_LLM_ENABLED: "true",
      JOBOPS_HOSTED_QUOTAS_ENABLED: "true",
      JOBOPS_HOSTED_TENANT_ID: "tenant_hosted",
    });
    expect(hostedStatus).toEqual({
      appMode: "hosted",
      capabilities: {
        signups: true,
        platformLlm: true,
        quotas: true,
        userEditableLlmSettings: false,
        billing: true,
      },
      hostedTenantConfigured: true,
    });
  });
});
