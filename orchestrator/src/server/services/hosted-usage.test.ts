import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("hosted usage service", () => {
  const originalEnv = { ...process.env };
  let tempDir: string;
  let closeDb: (() => void) | null = null;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "job-ops-hosted-usage-"));
    vi.resetModules();
    process.env = {
      ...originalEnv,
      DATA_DIR: tempDir,
      NODE_ENV: "test",
      JOBOPS_TEST_AUTH_BYPASS: "0",
    };
    delete process.env.JOBOPS_APP_MODE;
    delete process.env.JOBOPS_HOSTED_QUOTAS_ENABLED;
    delete process.env.JOBOPS_HOSTED_SIGNUPS_ENABLED;
    delete process.env.JOBOPS_HOSTED_TENANT_ID;
    await import("@server/db/migrate");
    ({ closeDb } = await import("@server/db"));
  });

  afterEach(async () => {
    closeDb?.();
    closeDb = null;
    process.env = { ...originalEnv };
    await rm(tempDir, { recursive: true, force: true });
  });

  async function usageRowCounts(): Promise<{
    counters: number;
    reservations: number;
  }> {
    const { db, schema } = await import("@server/db");
    const counters = await db.select().from(schema.hostedUsageCounters);
    const reservations = await db.select().from(schema.hostedUsageReservations);
    return { counters: counters.length, reservations: reservations.length };
  }

  async function createUser(id: string): Promise<void> {
    const { db, schema } = await import("@server/db");
    await db.insert(schema.users).values({
      id,
      username: id,
      displayName: id,
      passwordHash: "hash",
      passwordSalt: "salt",
    });
    await db.insert(schema.tenantMemberships).values({
      id: `membership-${id}`,
      userId: id,
      tenantId: "tenant_default",
      role: "member",
    });
  }

  async function withUser<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const { runWithRequestContext } = await import("@infra/request-context");
    return runWithRequestContext(
      {
        requestId: `req-${userId}`,
        tenantId: "tenant_default",
        userId,
        username: userId,
      },
      fn,
    );
  }

  function enableHostedQuotas(): void {
    process.env.JOBOPS_APP_MODE = "hosted";
    process.env.JOBOPS_HOSTED_TENANT_ID = "tenant_default";
    process.env.JOBOPS_HOSTED_QUOTAS_ENABLED = "true";
  }

  it("does not charge AI that runs on the account's own key, up to a monthly number", async () => {
    enableHostedQuotas();
    await createUser("own-key");
    const service = await import("./hosted-usage");
    const settings = await import("@server/repositories/settings");

    await withUser("own-key", async () => {
      const tailoring = { action: "tailoring", purpose: "tailoring" } as const;
      const charged = await service.reserveHostedUsage(tailoring);
      expect(charged.reservation?.action).toBe("tailoring");

      await settings.setSetting("llmApiKey", "my-own-key");
      // All of the $1 free credit is spent on searches, which a key does not cover.
      await service.consumeHostedUsage({ action: "job_search", units: 97 });
      const free = await service.reserveHostedUsage(tailoring);
      expect(free.reservation?.action).toBe("own_key_ai");
      expect((await service.getHostedUsageSummary()).spentMills).toBe(995);
      await expect(service.reserveHostedUsage({ action: "job_search" })).rejects.toThrow();

      await expect(service.reserveHostedUsage({ ...tailoring, units: 5_000 })).rejects.toThrow(
        "your own key are used up",
      );
    });
  });

  it("returns no-op allowance and writes no rows outside hosted quota mode", async () => {
    process.env.JOBOPS_HOSTED_QUOTAS_ENABLED = "true";
    delete process.env.JOBOPS_BILLING_ENABLED;
    const service = await import("./hosted-usage");

    const allowance = await service.consumeHostedUsage({
      action: "job_search",
      units: 3,
      now: new Date("2026-01-15T12:00:00.000Z"),
    });
    const summary = await service.getHostedUsageSummary(new Date("2026-01-15T12:00:00.000Z"));

    expect(allowance).toMatchObject({
      quotasEnabled: false,
      action: "job_search",
      period: "2026-01",
      requestedUnits: 3,
      limitUnits: null,
      usedUnits: 0,
      reservedUnits: 0,
      availableUnits: null,
    });
    expect(summary).toEqual({
      tenantId: null,
      userId: null,
      period: "2026-01",
      quotasEnabled: false,
      creditMills: null,
      spentMills: 0,
      actions: [],
    });
    await expect(usageRowCounts()).resolves.toEqual({
      counters: 0,
      reservations: 0,
    });
  });

  it("returns no-op allowance and writes no rows when hosted quotas are disabled", async () => {
    process.env.JOBOPS_APP_MODE = "hosted";
    process.env.JOBOPS_HOSTED_TENANT_ID = "tenant_default";
    process.env.JOBOPS_HOSTED_QUOTAS_ENABLED = "false";
    const service = await import("./hosted-usage");

    const allowance = await service.reserveHostedUsage({
      action: "pipeline_run",
      units: 2,
    });

    expect(allowance.reservation).toBeNull();
    expect(allowance.allowance.quotasEnabled).toBe(false);
    await expect(usageRowCounts()).resolves.toEqual({
      counters: 0,
      reservations: 0,
    });
  });

  it("increments hosted usage per authenticated user", async () => {
    enableHostedQuotas();
    await createUser("alice");
    const service = await import("./hosted-usage");

    await withUser("alice", async () => {
      await service.consumeHostedUsage({
        action: "job_search",
        units: 4,
        now: new Date("2026-02-01T00:00:00.000Z"),
      });
      await service.consumeHostedUsage({
        action: "job_search",
        units: 2,
        now: new Date("2026-02-15T00:00:00.000Z"),
      });
      const summary = await service.getHostedUsageSummary(new Date("2026-02-28T23:59:59.000Z"));
      const search = summary.actions.find((action) => action.action === "job_search");

      expect(search).toMatchObject({
        period: "2026-02",
        usedUnits: 6,
        reservedUnits: 0,
        limitUnits: 100,
        availableUnits: 94,
      });
      await expect(usageRowCounts()).resolves.toEqual({
        counters: 1,
        reservations: 0,
      });
    });
  });

  it("isolates counters between hosted users in the same tenant", async () => {
    enableHostedQuotas();
    await createUser("alice");
    await createUser("bob");
    const service = await import("./hosted-usage");

    await withUser("alice", () => service.consumeHostedUsage({ action: "tailoring", units: 7 }));
    await withUser("bob", () => service.consumeHostedUsage({ action: "tailoring", units: 2 }));

    await withUser("alice", async () => {
      const summary = await service.getHostedUsageSummary();
      expect(summary.actions.find((action) => action.action === "tailoring")).toMatchObject({
        usedUnits: 7,
        availableUnits: 33,
      });
    });
    await withUser("bob", async () => {
      const summary = await service.getHostedUsageSummary();
      expect(summary.actions.find((action) => action.action === "tailoring")).toMatchObject({
        usedUnits: 2,
        availableUnits: 38,
      });
    });
  });

  it("reserves, settles, and refunds hosted usage", async () => {
    enableHostedQuotas();
    await createUser("alice");
    const service = await import("./hosted-usage");

    await withUser("alice", async () => {
      const reserved = await service.reserveHostedUsage({
        action: "job_search",
        units: 10,
      });
      expect(reserved.reservation).toMatchObject({
        action: "job_search",
        reservedUnits: 10,
        usedUnits: 0,
        refundedUnits: 0,
        status: "reserved",
      });

      let summary = await service.getHostedUsageSummary();
      expect(summary.actions.find((action) => action.action === "job_search")).toMatchObject({
        usedUnits: 0,
        reservedUnits: 10,
        availableUnits: 90,
      });

      const settled = await service.settleHostedUsageReservation({
        reservationId: reserved.reservation?.id ?? "",
        usedUnits: 6,
      });
      expect(settled).toMatchObject({
        usedUnits: 6,
        refundedUnits: 4,
        status: "settled",
      });

      summary = await service.getHostedUsageSummary();
      expect(summary.actions.find((action) => action.action === "job_search")).toMatchObject({
        usedUnits: 6,
        reservedUnits: 0,
        availableUnits: 94,
      });

      const second = await service.reserveHostedUsage({
        action: "job_search",
        units: 5,
      });
      const refunded = await service.refundHostedUsageReservation(second.reservation?.id ?? "");
      expect(refunded).toMatchObject({
        usedUnits: 0,
        refundedUnits: 5,
        status: "refunded",
      });

      summary = await service.getHostedUsageSummary();
      expect(summary.actions.find((action) => action.action === "job_search")).toMatchObject({
        usedUnits: 6,
        reservedUnits: 0,
        availableUnits: 94,
      });
    });
  });

  it("wraps work with reservation settlement and partial refunds", async () => {
    enableHostedQuotas();
    await createUser("alice");
    const service = await import("./hosted-usage");

    await withUser("alice", async () => {
      const result = await service.withHostedUsageReservation(
        { action: "job_search", units: 4 },
        async () => ({ result: "completed", usedUnits: 2 }),
      );

      expect(result).toBe("completed");
      const summary = await service.getHostedUsageSummary();
      expect(summary.actions.find((action) => action.action === "job_search")).toMatchObject({
        usedUnits: 2,
        reservedUnits: 0,
        availableUnits: 98,
      });
    });
  });

  it("refunds wrapped reservations when work throws", async () => {
    enableHostedQuotas();
    await createUser("alice");
    const service = await import("./hosted-usage");

    await withUser("alice", async () => {
      await expect(
        service.withHostedUsageReservation({ action: "job_search", units: 3 }, async () => {
          throw new Error("generation failed");
        }),
      ).rejects.toThrow("generation failed");

      const summary = await service.getHostedUsageSummary();
      expect(summary.actions.find((action) => action.action === "job_search")).toMatchObject({
        usedUnits: 0,
        reservedUnits: 0,
        availableUnits: 100,
      });
    });
  });

  it("does not let another hosted user settle or refund a reservation", async () => {
    enableHostedQuotas();
    await createUser("alice");
    await createUser("bob");
    const service = await import("./hosted-usage");

    const reservationId = await withUser("alice", async () => {
      const reserved = await service.reserveHostedUsage({
        action: "job_search",
        units: 10,
      });
      return reserved.reservation?.id ?? "";
    });

    await withUser("bob", async () => {
      await expect(
        service.settleHostedUsageReservation({
          reservationId,
          usedUnits: 1,
        }),
      ).rejects.toMatchObject({
        status: 404,
        code: "NOT_FOUND",
      });
      await expect(service.refundHostedUsageReservation(reservationId)).rejects.toMatchObject({
        status: 404,
        code: "NOT_FOUND",
      });
    });

    await withUser("alice", async () => {
      const summary = await service.getHostedUsageSummary();
      expect(summary.actions.find((action) => action.action === "job_search")).toMatchObject({
        usedUnits: 0,
        reservedUnits: 10,
        availableUnits: 90,
      });
    });
  });

  it("throws a standard 422-compatible error when quota is exhausted", async () => {
    enableHostedQuotas();
    await createUser("alice");
    const service = await import("./hosted-usage");

    await withUser("alice", async () => {
      await service.consumeHostedUsage({ action: "job_search", units: 100 });
      await expect(
        service.requireHostedUsageAllowance({
          action: "job_search",
          units: 1,
        }),
      ).rejects.toMatchObject({
        status: 422,
        code: "UNPROCESSABLE_ENTITY",
        details: {
          action: "job_search",
          requested: 1,
          priceUsd: 0.01,
          remainingUsd: 0,
          creditUsd: 1,
        },
      });
    });
  });

  it("draws every kind of use from one credit", async () => {
    enableHostedQuotas();
    await createUser("alice");
    const service = await import("./hosted-usage");

    await withUser("alice", async () => {
      // $0.85 of the free $1 goes on writing, leaving too little for an application.
      await service.consumeHostedUsage({ action: "tailoring", units: 34 });
      await expect(service.consumeHostedUsage({ action: "application" })).rejects.toMatchObject({
        status: 422,
      });
      await service.consumeHostedUsage({ action: "job_score", units: 15 });

      const summary = await service.getHostedUsageSummary();
      expect(summary).toMatchObject({ creditMills: 1_000, spentMills: 1_000 });
      expect(
        summary.actions
          .filter((action) => action.action !== "own_key_ai")
          .every((action) => action.availableUnits === 0),
      ).toBe(true);
    });
  });

  it("gives a free account one search a month, and gives it back when the search is refunded", async () => {
    enableHostedQuotas();
    await createUser("alice");
    const service = await import("./hosted-usage");
    const users = await import("@server/repositories/users");
    const searches = async () =>
      (await service.getHostedUsageSummary()).actions.find(
        (action) => action.action === "pipeline_run",
      );

    await withUser("alice", async () => {
      expect(await service.getBilledPlan()).toBe("free");
      expect(await searches()).toMatchObject({ limitUnits: 1, availableUnits: 1 });

      const first = await service.reserveHostedUsage({ action: "pipeline_run" });
      expect(await searches()).toMatchObject({ reservedUnits: 1, availableUnits: 0 });
      // Credit is left, but the month's one search is taken.
      await expect(service.reserveHostedUsage({ action: "pipeline_run" })).rejects.toMatchObject({
        status: 422,
        message: expect.stringContaining("Free plan includes 1 search a month"),
      });

      // A search that never ran hands its credit back, and the search with it.
      await service.refundHostedUsageReservation(first.reservation?.id ?? "");
      await service.reserveHostedUsage({ action: "pipeline_run" });

      // A paid or granted plan has no count limit.
      await users.setGrantedPlan("alice", "starter");
      expect(await service.getBilledPlan()).toBe("starter");
      await service.reserveHostedUsage({ action: "pipeline_run" });
      await service.reserveHostedUsage({ action: "pipeline_run" });
    });
  });

  it("limits an invited account on a local server, and lifts the limit with a granted plan", async () => {
    process.env.JOBOPS_BILLING_ENABLED = "true";
    await createUser("alice");
    const service = await import("./hosted-usage");
    const users = await import("@server/repositories/users");

    await withUser("alice", async () => {
      await expect(
        service.consumeHostedUsage({ action: "application", units: 6 }),
      ).rejects.toMatchObject({ status: 422 });
      await users.setGrantedPlan("alice", "starter");
      await service.consumeHostedUsage({ action: "application", units: 6 });
      expect(await service.getHostedUsageSummary()).toMatchObject({
        creditMills: 15_000,
        spentMills: 1_200,
      });
    });
  });

  it("gives back credit held by work that died, and renews a subscriber with their payment", async () => {
    enableHostedQuotas();
    process.env.STRIPE_PRO_PRICE_ID = "price_pro";
    await createUser("alice");
    const service = await import("./hosted-usage");
    const { db, schema } = await import("@server/db");
    const { saveSubscriptionState } = await import("@server/repositories/account-subscriptions");

    await withUser("alice", async () => {
      await service.reserveHostedUsage({ action: "tailoring", units: 40 });
      await expect(service.consumeHostedUsage({ action: "job_score" })).rejects.toMatchObject({
        status: 422,
      });
      db.update(schema.hostedUsageReservations)
        .set({ createdAt: new Date(Date.now() - 3 * 60 * 60_000).toISOString() })
        .run();
      await service.consumeHostedUsage({ action: "job_score" });
      expect(await service.getHostedUsageSummary()).toMatchObject({ spentMills: 10 });

      await saveSubscriptionState({
        scope: { tenantId: "tenant_default", userId: "alice" },
        stripeCustomerId: "cus_alice",
        stripeSubscriptionId: "sub_alice",
        stripeSubscriptionCreatedAt: 100,
        stripePriceId: "price_pro",
        stripeStatus: "active",
        currentPeriodEnd: 2_000_000_000,
        cancelAtPeriodEnd: false,
      });
      expect(await service.getHostedUsageSummary()).toMatchObject({
        period: "sub-2000000000",
        spentMills: 0,
        creditMills: 40_000,
      });
    });
  });

  it("still charges work that finished after its credit was handed back as stale", async () => {
    enableHostedQuotas();
    await createUser("alice");
    const service = await import("./hosted-usage");
    const { db, schema } = await import("@server/db");

    await withUser("alice", async () => {
      const { reservation } = await service.reserveHostedUsage({ action: "pipeline_run" });
      db.update(schema.hostedUsageReservations)
        .set({ createdAt: new Date(Date.now() - 3 * 60 * 60_000).toISOString() })
        .run();
      await service.consumeHostedUsage({ action: "job_score" });
      expect(await service.getHostedUsageSummary()).toMatchObject({ spentMills: 10 });

      const settle = () =>
        service.settleHostedUsageReservation({
          reservationId: reservation?.id ?? "",
          usedUnits: 1,
        });
      expect(await settle()).toMatchObject({ status: "settled", usedUnits: 1 });
      await settle();
      expect(await service.getHostedUsageSummary()).toMatchObject({ spentMills: 60 });
    });
  });

  it("uses separate UTC month periods", async () => {
    enableHostedQuotas();
    await createUser("alice");
    const service = await import("./hosted-usage");

    await withUser("alice", async () => {
      await service.consumeHostedUsage({
        action: "pdf_export",
        units: 3,
        now: new Date("2026-03-31T23:59:59.000Z"),
      });
      await service.consumeHostedUsage({
        action: "pdf_export",
        units: 1,
        now: new Date("2026-04-01T00:00:00.000Z"),
      });

      const march = await service.getHostedUsageSummary(new Date("2026-03-15T00:00:00.000Z"));
      const april = await service.getHostedUsageSummary(new Date("2026-04-15T00:00:00.000Z"));

      expect(march.actions.find((action) => action.action === "pdf_export")).toMatchObject({
        period: "2026-03",
        usedUnits: 3,
      });
      expect(april.actions.find((action) => action.action === "pdf_export")).toMatchObject({
        period: "2026-04",
        usedUnits: 1,
      });
    });
  });

  it("reuses idempotent reservations without double-reserving", async () => {
    enableHostedQuotas();
    await createUser("alice");
    const service = await import("./hosted-usage");

    await withUser("alice", async () => {
      const first = await service.reserveHostedUsage({
        action: "job_search",
        units: 3,
        idempotencyKey: "pipeline-run-1",
      });
      const second = await service.reserveHostedUsage({
        action: "job_search",
        units: 10,
        idempotencyKey: "pipeline-run-1",
      });

      expect(second.reservation?.id).toBe(first.reservation?.id);
      const summary = await service.getHostedUsageSummary();
      expect(summary.actions.find((action) => action.action === "job_search")).toMatchObject({
        usedUnits: 0,
        reservedUnits: 3,
        availableUnits: 97,
      });
    });
  });

  it("updates an existing monthly counter when the account moves Free → Pro → Free", async () => {
    enableHostedQuotas();
    process.env.STRIPE_PRO_PRICE_ID = "price_pro";
    await createUser("alice");
    const service = await import("./hosted-usage");
    const { saveSubscriptionState } = await import("@server/repositories/account-subscriptions");

    await withUser("alice", async () => {
      await service.consumeHostedUsage({ action: "job_search", units: 40 });
      expect(
        (await service.getHostedUsageSummary()).actions.find(
          (action) => action.action === "job_search",
        ),
      ).toMatchObject({ limitUnits: 100, availableUnits: 60 });

      await saveSubscriptionState({
        scope: { tenantId: "tenant_default", userId: "alice" },
        stripeCustomerId: "cus_alice",
        stripeSubscriptionId: "sub_alice",
        stripeSubscriptionCreatedAt: 100,
        stripePriceId: "price_pro",
        stripeStatus: "active",
        currentPeriodEnd: 2_000_000_000,
        cancelAtPeriodEnd: false,
      });
      expect(
        (await service.getHostedUsageSummary()).actions.find(
          (action) => action.action === "job_search",
        ),
      ).toMatchObject({ limitUnits: 4_000, availableUnits: 4_000 });

      await saveSubscriptionState({
        scope: { tenantId: "tenant_default", userId: "alice" },
        stripeCustomerId: "cus_alice",
        stripeSubscriptionId: "sub_alice",
        stripeSubscriptionCreatedAt: 100,
        stripePriceId: "price_pro",
        stripeStatus: "canceled",
        currentPeriodEnd: 2_000_000_000,
        cancelAtPeriodEnd: false,
      });
      expect(
        (await service.getHostedUsageSummary()).actions.find(
          (action) => action.action === "job_search",
        ),
      ).toMatchObject({ limitUnits: 100, availableUnits: 60 });
    });
  });
});
