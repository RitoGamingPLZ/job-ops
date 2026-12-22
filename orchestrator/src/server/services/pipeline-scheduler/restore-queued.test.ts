// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useSqliteTestDb } from "../../testing/sqlite-test-db";

const launched = vi.hoisted(() => vi.fn());
const refunded = vi.hoisted(() => vi.fn());
const isRunning = vi.hoisted(() => vi.fn(() => false));

vi.mock("./run-request", () => ({
  launchPipeline: launched,
  runPipelineSchema: { parse: (value: unknown) => value },
  startRequestedPipeline: vi.fn(),
  validateRequestedPipeline: vi.fn(async () => ({ selectedCountry: "canada" })),
}));
vi.mock("@server/pipeline/index", () => ({
  getActivePipelineCount: vi.fn(() => 0),
  getPipelineStatus: () => ({ isRunning: isRunning() }),
}));
vi.mock("@server/services/hosted-usage", () => ({ refundHostedUsageReservation: refunded }));
vi.mock("@server/services/server-credentials", () => ({ ensureUserHasLlmAccess: vi.fn() }));
vi.mock("@server/services/user-permissions", () => ({
  currentUserHasPermission: vi.fn(async () => true),
}));

const database = useSqliteTestDb();

beforeEach(async () => {
  vi.clearAllMocks();
  const { db, schema } = await database.open();
  await db.insert(schema.tenants).values([
    { id: "a", name: "A", slug: "a" },
    { id: "b", name: "B", slug: "b" },
  ]);
  await db.insert(schema.users).values([
    { id: "alice", username: "alice", passwordHash: "unused" },
    { id: "bob", username: "bob", passwordHash: "unused" },
  ]);
});
afterEach(() => database.close());

it("requeues each waiting search once, under its own owner", async () => {
  const storage = await import("./storage");
  const { restoreQueuedPipelineRuns } = await import("./index");
  const { getRequestContext, runWithRequestContext } = await import("@infra/request-context");
  for (const [tenantId, userId] of [
    ["a", "alice"],
    ["b", "bob"],
  ] as const) {
    await runWithRequestContext({ tenantId, userId }, () =>
      storage.saveQueuedRun({
        config: { searchTerms: [`${userId} role`] },
        hostedUsageReservationId: `reservation-${userId}`,
      }),
    );
  }
  const restoredAs: string[] = [];
  launched.mockImplementation((config, _intent, reservationId) => {
    const context = getRequestContext();
    restoredAs.push(
      `${context?.tenantId}:${context?.userId}:${config.searchTerms[0]}:${reservationId}`,
    );
  });

  await restoreQueuedPipelineRuns();
  await restoreQueuedPipelineRuns();

  expect(restoredAs.sort()).toEqual([
    "a:alice:alice role:reservation-alice",
    "b:bob:bob role:reservation-bob",
  ]);
  expect(refunded).not.toHaveBeenCalled();
});

it("drops and refunds a search that waited too long", async () => {
  const storage = await import("./storage");
  const { restoreQueuedPipelineRuns } = await import("./index");
  const { runWithRequestContext } = await import("@infra/request-context");
  await runWithRequestContext({ tenantId: "a", userId: "alice" }, () =>
    storage.saveQueuedRun({ config: {}, hostedUsageReservationId: "reservation-old" }),
  );

  await restoreQueuedPipelineRuns(new Date(Date.now() + 13 * 60 * 60 * 1000));

  expect(launched).not.toHaveBeenCalled();
  expect(refunded).toHaveBeenCalledWith("reservation-old");
});

it("refunds a waiting search when its owner already started another", async () => {
  const storage = await import("./storage");
  const { restoreQueuedPipelineRuns } = await import("./index");
  const { runWithRequestContext } = await import("@infra/request-context");
  await runWithRequestContext({ tenantId: "a", userId: "alice" }, () =>
    storage.saveQueuedRun({ config: {}, hostedUsageReservationId: "reservation-waiting" }),
  );
  isRunning.mockReturnValueOnce(true);

  await restoreQueuedPipelineRuns();

  expect(launched).not.toHaveBeenCalled();
  expect(refunded).toHaveBeenCalledWith("reservation-waiting");
});
