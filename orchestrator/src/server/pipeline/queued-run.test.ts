import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSqliteTestDb } from "../testing/sqlite-test-db";

const discovery = vi.hoisted(() => ({ finish: [] as Array<() => void> }));
const settle = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@server/services/hosted-usage", () => ({ settleHostedUsageReservation: settle }));

vi.mock("../repositories/pipeline", async () => {
  const { createPipelineRepoMock } = await import("./testing/mocks");
  return createPipelineRepoMock("run-queued");
});

vi.mock("./steps", async () => {
  const { createPipelineStepsMock } = await import("./testing/mocks");
  return {
    ...createPipelineStepsMock(),
    discoverJobsStep: vi.fn(
      () =>
        new Promise((resolve) => {
          discovery.finish.push(() =>
            resolve({ discoveredJobs: [], sourceErrors: [], pendingChallenges: [] }),
          );
        }),
    ),
  };
});

describe("queued searches", () => {
  const database = useSqliteTestDb({ MAX_CONCURRENT_PIPELINES: "1" });

  // Imported after the module reset, so the test and the code share one request context.
  let runWithRequestContext: typeof import("@infra/request-context").runWithRequestContext;

  beforeEach(async () => {
    vi.clearAllMocks();
    discovery.finish = [];
    await database.open();
    ({ runWithRequestContext } = await import("@infra/request-context"));
  });

  afterEach(async () => {
    await database.close();
  });

  const as = <T>(tenantId: string, fn: () => T): T =>
    runWithRequestContext({ tenantId, userId: `user-${tenantId}` }, fn);

  async function load() {
    const pipeline = await import("./orchestrator");
    const progress = await import("./progress");
    const step = (tenantId: string) => as(tenantId, () => progress.getProgress().step);
    const isRunning = (tenantId: string) =>
      as(tenantId, () => pipeline.getPipelineStatus().isRunning);
    return { pipeline, step, isRunning };
  }

  it("waits for a slot, shows it only to its owner, and starts in turn", async () => {
    const { pipeline, step, isRunning } = await load();
    const onQueued = vi.fn(async () => undefined);
    const onDequeued = vi.fn(async () => undefined);

    const first = as("tenant-a", () => pipeline.runPipeline({ sources: [] }));
    const second = as("tenant-b", () =>
      pipeline.runPipeline({ sources: [] }, { onQueued, onDequeued }),
    );

    expect(step("tenant-b")).toBe("queued");
    expect(step("tenant-a")).not.toBe("queued");
    expect(isRunning("tenant-b")).toBe(true);
    expect(pipeline.getActivePipelineCount()).toBe(1);

    await vi.waitFor(() => expect(discovery.finish).toHaveLength(1));
    expect(onQueued).toHaveBeenCalledOnce();
    expect(onDequeued).not.toHaveBeenCalled();
    discovery.finish[0]?.();
    expect((await first).success).toBe(true);

    await vi.waitFor(() => expect(discovery.finish).toHaveLength(2));
    expect(onDequeued).toHaveBeenCalledOnce();
    discovery.finish[1]?.();
    expect((await second).success).toBe(true);
    expect(pipeline.getActivePipelineCount()).toBe(0);
  });

  it("gives the slot back when a run fails before it starts", async () => {
    const { pipeline, isRunning } = await load();
    const repo = await import("../repositories/pipeline");
    vi.mocked(repo.createPipelineRun).mockRejectedValueOnce(new Error("database unavailable"));

    await expect(as("tenant-a", () => pipeline.runPipeline({ sources: [] }))).rejects.toThrow(
      "database unavailable",
    );

    expect(isRunning("tenant-a")).toBe(false);
    expect(pipeline.getActivePipelineCount()).toBe(0);
  });

  it("cancels only the caller's queued search, which never starts", async () => {
    const { pipeline, step, isRunning } = await load();
    const steps = await import("./steps");

    const first = as("tenant-a", () => pipeline.runPipeline({ sources: [] }));
    const second = as("tenant-b", () => pipeline.runPipeline({ sources: [] }));
    const third = as("tenant-c", () => pipeline.runPipeline({ sources: [] }));

    expect(as("tenant-b", () => pipeline.requestPipelineCancel()).accepted).toBe(true);
    expect((await second).success).toBe(false);
    expect(step("tenant-b")).toBe("cancelled");
    expect(isRunning("tenant-b")).toBe(false);
    expect(step("tenant-c")).toBe("queued");
    expect(isRunning("tenant-a")).toBe(true);

    await vi.waitFor(() => expect(discovery.finish).toHaveLength(1));
    discovery.finish[0]?.();
    await first;
    await vi.waitFor(() => expect(discovery.finish).toHaveLength(2));
    discovery.finish[1]?.();
    expect((await third).success).toBe(true);
    expect(steps.discoverJobsStep).toHaveBeenCalledTimes(2);
    expect(pipeline.getActivePipelineCount()).toBe(0);
  });

  it("charges a search that ran and refunds one cancelled while waiting, once each", async () => {
    const { pipeline } = await load();
    const run = (tenantId: string) =>
      as(tenantId, () =>
        pipeline.runPipeline({ sources: [] }, { hostedUsageReservationId: `usage-${tenantId}` }),
      );
    const first = run("tenant-a");
    const second = run("tenant-b");

    as("tenant-b", () => pipeline.requestPipelineCancel());
    await second;
    expect(settle.mock.calls).toEqual([[{ reservationId: "usage-tenant-b", usedUnits: 0 }]]);

    await vi.waitFor(() => expect(discovery.finish).toHaveLength(1));
    discovery.finish[0]?.();
    await first;
    expect(settle.mock.calls.slice(1)).toEqual([
      [{ reservationId: "usage-tenant-a", usedUnits: 1 }],
    ]);
  });
});
