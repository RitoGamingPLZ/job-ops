import type { Server } from "node:http";
import type { PipelineSearchPresetConfig } from "@shared/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startServer, stopServer } from "./test-utils";

const { mockCallJson, mockResolveCountryAtPoint, mockResolveNearbyPlaceNames } = vi.hoisted(() => ({
  mockCallJson: vi.fn(),
  mockResolveCountryAtPoint: vi.fn().mockResolvedValue("united kingdom"),
  mockResolveNearbyPlaceNames: vi.fn().mockResolvedValue(["Leeds", "Bradford"]),
}));

vi.mock("@server/services/modelSelection", () => ({
  resolveLlmModel: vi.fn().mockResolvedValue("test-model"),
  createConfiguredLlmService: vi.fn().mockResolvedValue({
    callJson: mockCallJson,
  }),
}));

vi.mock("@server/services/proximity-search", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@server/services/proximity-search")>()),
  resolveCountryAtPoint: mockResolveCountryAtPoint,
  resolveNearbyPlaceNames: mockResolveNearbyPlaceNames,
}));

describe("Pipeline API routes", () => {
  let server: Server;
  let baseUrl: string;
  let closeDb: () => void;
  let tempDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    ({ server, baseUrl, closeDb, tempDir } = await startServer());
  });

  afterEach(async () => {
    await stopServer({ server, closeDb, tempDir });
  });

  it("reports pipeline status", async () => {
    const res = await fetch(`${baseUrl}/api/pipeline/status`);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.data.isRunning).toBe(false);
    expect(body.data.lastRun).toBeNull();
  });

  it("returns nextScheduledRun after schedule settings change", async () => {
    // The daily search schedule is the admin's, so it needs an admin workspace to live in.
    const { createPrivateWorkspaceUser } = await import("@server/repositories/users");
    await createPrivateWorkspaceUser({
      username: "schedule-admin",
      password: "schedule-admin-password",
      isSystemAdmin: true,
      useDefaultTenant: true,
    });
    const update = await fetch(`${baseUrl}/api/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pipelineScheduleEnabled: true,
        pipelineScheduleHour: 7,
      }),
    });
    expect(update.status).toBe(200);
    const body = await (await fetch(`${baseUrl}/api/pipeline/status`)).json();
    const expected = new Date();
    expected.setHours(7, 0, 0, 0);
    if (expected <= new Date()) expected.setDate(expected.getDate() + 1);
    expect(body.data.nextScheduledRun).toBe(expected.toISOString());
    await fetch(`${baseUrl}/api/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pipelineScheduleEnabled: false }),
    });
    const disabled = await (await fetch(`${baseUrl}/api/pipeline/status`)).json();
    expect(disabled.data.nextScheduledRun).toBeNull();
  });

  it("reuses the accepted manual request for a scheduled run", async () => {
    const request = {
      topN: 5,
      minSuitabilityScore: 65,
      runBudget: 300,
      sources: ["freehire"],
      searchTerms: ["backend developer"],
      scoringInstructions: "Prefer API roles",
      country: "united kingdom",
      cityLocations: ["London"],
      workplaceTypes: ["hybrid"],
      searchScope: "selected_only",
      matchStrictness: "flexible",
      watchlistSelectedSourceIds: [],
    };
    const response = await fetch(`${baseUrl}/api/pipeline/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });
    expect(response.status).toBe(200);
    const { loadRunRequest } = await import("@server/services/pipeline-scheduler/storage");
    expect(await loadRunRequest()).toEqual(request);
    const { runPipeline } = await import("@server/pipeline/index");
    const firstCall = vi.mocked(runPipeline).mock.calls.at(-1);
    const { runScheduledPipeline } = await import("@server/services/pipeline-scheduler");
    await runScheduledPipeline();
    // A scheduled run replays the saved request but covers every saved
    // Watchlist source, so it drops the manual run's Watchlist selection.
    expect(vi.mocked(runPipeline).mock.calls.at(-1)).toEqual([
      { ...firstCall?.[0], watchlistSelectedSourceIds: undefined },
      expect.objectContaining({
        hostedUsageReservationId: firstCall?.[1]?.hostedUsageReservationId,
      }),
    ]);
    expect(runPipeline).toHaveBeenCalledTimes(2);
  });

  it("saves the daily search sources and filters without starting a run", async () => {
    const request = {
      topN: 8,
      minSuitabilityScore: 60,
      sources: ["freehire"],
      searchTerms: ["data engineer"],
      country: "united kingdom",
      cityLocations: ["Leeds"],
      workplaceTypes: ["remote"],
      searchScope: "selected_only",
      matchStrictness: "flexible",
    };
    const response = await fetch(`${baseUrl}/api/pipeline/scheduled-search`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });
    expect(response.status).toBe(200);
    const { loadRunRequest } = await import("@server/services/pipeline-scheduler/storage");
    expect(await loadRunRequest()).toMatchObject(request);
    const { runPipeline } = await import("@server/pipeline/index");
    expect(runPipeline).not.toHaveBeenCalled();

    // Saving again replaces the earlier snapshot instead of stacking up.
    const updated = await fetch(`${baseUrl}/api/pipeline/scheduled-search`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...request, searchTerms: ["ml engineer"] }),
    });
    expect(updated.status).toBe(200);
    expect(await loadRunRequest()).toMatchObject({ searchTerms: ["ml engineer"] });
  });

  it("rejects an invalid daily search", async () => {
    const response = await fetch(`${baseUrl}/api/pipeline/scheduled-search`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sources: [] }),
    });
    expect(response.status).toBe(400);
    const { loadRunRequest } = await import("@server/services/pipeline-scheduler/storage");
    expect(await loadRunRequest()).toBeNull();
  });

  it("detects the country at a selected map point", async () => {
    const res = await fetch(`${baseUrl}/api/pipeline/location-country`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ latitude: 53.8, longitude: -1.55 }),
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      data: { country: "united kingdom" },
    });
    expect(mockResolveCountryAtPoint).toHaveBeenCalledWith({
      latitude: 53.8,
      longitude: -1.55,
    });

    const invalidRes = await fetch(`${baseUrl}/api/pipeline/location-country`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ latitude: 100, longitude: -1.55 }),
    });
    expect(invalidRes.status).toBe(400);
  });

  it("previews named locations in a selected map area", async () => {
    const proximity = {
      latitude: 53.8,
      longitude: -1.55,
      radiusMiles: 25,
    };
    const res = await fetch(`${baseUrl}/api/pipeline/location-area-preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(proximity),
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      data: { locations: ["Leeds", "Bradford"] },
    });
    expect(mockResolveNearbyPlaceNames).toHaveBeenCalledWith(proximity);
  });

  it("returns the current pipeline progress snapshot in the API envelope", async () => {
    const res = await fetch(`${baseUrl}/api/pipeline/progress/snapshot`);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.meta.requestId).toBeTruthy();
    expect(body.data).toEqual(
      expect.objectContaining({
        step: "idle",
        message: "Ready",
      }),
    );
  });

  it("requires auth for the pipeline progress snapshot when auth is enabled", async () => {
    await stopServer({ server, closeDb, tempDir });
    ({ server, baseUrl, closeDb, tempDir } = await startServer({
      env: {
        BASIC_AUTH_USER: "admin",
        BASIC_AUTH_PASSWORD: "secret",
        JOBOPS_TEST_AUTH_BYPASS: "0",
        JWT_SECRET: "an-explicit-jwt-secret-with-at-least-32-chars",
      },
    }));

    const unauthorizedRes = await fetch(`${baseUrl}/api/pipeline/progress/snapshot`);
    expect(unauthorizedRes.status).toBe(401);

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "secret" }),
    });
    const loginBody = await loginRes.json();

    const authorizedRes = await fetch(`${baseUrl}/api/pipeline/progress/snapshot`, {
      headers: { Authorization: `Bearer ${loginBody.data.token}` },
    });
    const authorizedBody = await authorizedRes.json();

    expect(authorizedRes.status).toBe(200);
    expect(authorizedBody.ok).toBe(true);
    expect(authorizedBody.meta.requestId).toBeTruthy();
  });

  it("returns recent pipeline runs in the API envelope", async () => {
    const { db, schema } = await import("@server/db");

    await db.insert(schema.pipelineRuns).values({
      id: "run-history-1",
      startedAt: "2026-04-18T10:00:00.000Z",
      completedAt: "2026-04-18T10:05:00.000Z",
      status: "completed",
      jobsDiscovered: 12,
      jobsProcessed: 3,
      errorMessage: null,
    });

    const res = await fetch(`${baseUrl}/api/pipeline/runs`);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.meta.requestId).toBeTruthy();
    expect(body.data).toEqual([
      expect.objectContaining({
        id: "run-history-1",
        status: "completed",
        jobsDiscovered: 12,
        jobsProcessed: 3,
      }),
    ]);
  });

  it("creates, applies, updates, lists, and deletes pipeline saved searches", async () => {
    const config: PipelineSearchPresetConfig = {
      searchTerms: ["backend engineer"],
      sources: ["linkedin"],
      country: "united kingdom",
      cityLocations: ["London"],
      locationMode: "cities",
      proximity: null,
      workplaceTypes: ["remote", "hybrid"],
      searchScope: "selected_only",
      matchStrictness: "exact_only",
      topN: 10,
      minSuitabilityScore: 55,
      runBudget: 250,
      scoringInstructions: "",
      automaticPresetId: "custom",
      watchlistSelectedSourceIds: ["wl-source-a"],
    };

    const createRes = await fetch(`${baseUrl}/api/pipeline/search-presets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "London backend", config }),
    });
    const createBody = await createRes.json();

    expect(createRes.status).toBe(201);
    expect(createBody.ok).toBe(true);
    expect(createBody.meta.requestId).toBeTruthy();
    expect(createBody.data).toEqual(
      expect.objectContaining({
        id: expect.any(String),
        name: "London backend",
        config: {
          ...config,
          runBudget: 300,
        },
        lastUsedAt: null,
      }),
    );
    expect(createBody.data.config.watchlistSelectedSourceIds).toEqual(["wl-source-a"]);

    const duplicateRes = await fetch(`${baseUrl}/api/pipeline/search-presets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "London backend", config }),
    });
    const duplicateBody = await duplicateRes.json();
    expect(duplicateRes.status).toBe(409);
    expect(duplicateBody.error.code).toBe("CONFLICT");

    const usedRes = await fetch(
      `${baseUrl}/api/pipeline/search-presets/${createBody.data.id}/used`,
      { method: "POST" },
    );
    const usedBody = await usedRes.json();
    expect(usedRes.status).toBe(200);
    expect(usedBody.data.lastUsedAt).toEqual(expect.any(String));

    const updateRes = await fetch(`${baseUrl}/api/pipeline/search-presets/${createBody.data.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Senior backend",
        config: { ...config, searchTerms: ["senior backend engineer"] },
      }),
    });
    const updateBody = await updateRes.json();
    expect(updateRes.status).toBe(200);
    expect(updateBody.data.name).toBe("Senior backend");
    expect(updateBody.data.config.searchTerms).toEqual(["senior backend engineer"]);

    const listRes = await fetch(`${baseUrl}/api/pipeline/search-presets`);
    const listBody = await listRes.json();
    expect(listRes.status).toBe(200);
    expect(listBody.ok).toBe(true);
    expect(listBody.data.searches).toHaveLength(1);
    expect(listBody.data.searches[0].name).toBe("Senior backend");

    const deleteRes = await fetch(`${baseUrl}/api/pipeline/search-presets/${createBody.data.id}`, {
      method: "DELETE",
    });
    const deleteBody = await deleteRes.json();
    expect(deleteRes.status).toBe(200);
    expect(deleteBody.data).toEqual({ deleted: true });

    const missingDeleteRes = await fetch(
      `${baseUrl}/api/pipeline/search-presets/${createBody.data.id}`,
      { method: "DELETE" },
    );
    expect(missingDeleteRes.status).toBe(404);
  });

  it("plans a natural-language pipeline search in the API envelope", async () => {
    const currentConfig: PipelineSearchPresetConfig = {
      searchTerms: ["backend engineer"],
      sources: ["linkedin"],
      country: "united kingdom",
      cityLocations: ["London"],
      workplaceTypes: ["remote", "hybrid"],
      searchScope: "selected_only",
      matchStrictness: "exact_only",
      topN: 10,
      minSuitabilityScore: 55,
      runBudget: 250,
      scoringInstructions: "",
      automaticPresetId: "custom",
    };
    mockCallJson.mockResolvedValueOnce({
      success: true,
      data: {
        config: {
          searchTerms: ["Senior Backend Engineer", "Platform Engineer", "Senior Backend Engineer"],
          sources: ["jobindex", "manual", "linkedin"],
          country: "United Kingdom",
          cityLocations: [],
          workplaceTypes: ["remote"],
          searchScope: "selected_plus_remote_worldwide",
          matchStrictness: "flexible",
          topN: 80,
          minSuitabilityScore: -10,
          runBudget: 5000,
          scoringInstructions: "Prioritize senior backend platform roles and remote-first options.",
          automaticPresetId: "detailed",
        },
        summary: "The search was updated to focus on senior backend/platform roles.",
        warnings: ["Assumed remote-first roles."],
      },
    });

    const res = await fetch(`${baseUrl}/api/pipeline/search-plan`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-request-id": "search-plan-request-id",
      },
      body: JSON.stringify({
        prompt: "Find senior backend platform roles, remote first.",
        currentConfig,
      }),
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.meta.requestId).toBe("search-plan-request-id");
    expect(body.data.source).toBe("ai");
    expect(body.data.summary).toBe(
      "The search was updated to focus on senior backend/platform roles.",
    );
    const searchPlanPrompt = mockCallJson.mock.calls.at(-1)?.[0]?.messages?.[0]?.content;
    expect(searchPlanPrompt).toContain("Write summary in neutral product voice");
    expect(searchPlanPrompt).toContain("never 'I updated...'");
    expect(body.data.config).toEqual(
      expect.objectContaining({
        searchTerms: ["Senior Backend Engineer", "Platform Engineer"],
        sources: ["linkedin"],
        country: "united kingdom",
        cityLocations: [],
        workplaceTypes: ["remote"],
        searchScope: "selected_plus_remote_worldwide",
        matchStrictness: "flexible",
        topN: 50,
        minSuitabilityScore: 0,
        runBudget: 1000,
        scoringInstructions: "Prioritize senior backend platform roles and remote-first options.",
        automaticPresetId: "detailed",
      }),
    );
    expect(body.data.warnings).toEqual(
      expect.arrayContaining([
        "Assumed remote-first roles.",
        expect.stringContaining("Ignored unavailable sources"),
        expect.stringContaining("Removed sources"),
      ]),
    );
  });

  it("falls back safely when natural-language search planning fails", async () => {
    const currentConfig: PipelineSearchPresetConfig = {
      searchTerms: ["backend engineer"],
      sources: ["linkedin"],
      country: "united kingdom",
      cityLocations: ["London"],
      locationMode: "cities",
      proximity: null,
      workplaceTypes: ["remote", "hybrid"],
      searchScope: "selected_only",
      matchStrictness: "exact_only",
      topN: 10,
      minSuitabilityScore: 55,
      runBudget: 250,
      scoringInstructions: "",
      automaticPresetId: "custom",
    };
    mockCallJson.mockResolvedValueOnce({
      success: false,
      error: "LLM API key not configured",
    });

    const res = await fetch(`${baseUrl}/api/pipeline/search-plan`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "super secret prompt should not be returned",
        currentConfig,
      }),
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.meta.requestId).toBeTruthy();
    expect(body.data).toEqual(
      expect.objectContaining({
        source: "fallback",
        config: {
          ...currentConfig,
          runBudget: 300,
        },
      }),
    );
    expect(JSON.stringify(body)).not.toContain("super secret prompt");
  });

  it("scopes pipeline saved searches by tenant and user", async () => {
    const { db, schema } = await import("@server/db");
    const { runWithRequestContext } = await import("@server/infra/request-context");
    const repo = await import("@server/repositories/pipeline-search-presets");
    const config: PipelineSearchPresetConfig = {
      searchTerms: ["platform engineer"],
      sources: ["linkedin"],
      country: "united states",
      cityLocations: ["New York"],
      workplaceTypes: ["remote"],
      searchScope: "selected_only",
      matchStrictness: "exact_only",
      topN: 5,
      minSuitabilityScore: 65,
      runBudget: 150,
      scoringInstructions: "",
      automaticPresetId: "fast",
    };

    await db.insert(schema.tenants).values({
      id: "tenant-alt",
      name: "Alt",
      slug: "tenant-alt",
    });

    await runWithRequestContext(
      {
        requestId: "saved-search-user-a",
        tenantId: "tenant_default",
        userId: "user-a",
      },
      () =>
        repo.createPipelineSearchPreset({
          name: "Same name",
          config,
        }),
    );
    await runWithRequestContext(
      {
        requestId: "saved-search-user-b",
        tenantId: "tenant_default",
        userId: "user-b",
      },
      () =>
        repo.createPipelineSearchPreset({
          name: "Same name",
          config,
        }),
    );
    await runWithRequestContext(
      {
        requestId: "saved-search-tenant-alt",
        tenantId: "tenant-alt",
        userId: "user-a",
      },
      () =>
        repo.createPipelineSearchPreset({
          name: "Same name",
          config,
        }),
    );

    const userAResults = await runWithRequestContext(
      {
        requestId: "saved-search-list-a",
        tenantId: "tenant_default",
        userId: "user-a",
      },
      () => repo.listPipelineSearchPresets(),
    );
    const userBResults = await runWithRequestContext(
      {
        requestId: "saved-search-list-b",
        tenantId: "tenant_default",
        userId: "user-b",
      },
      () => repo.listPipelineSearchPresets(),
    );
    const tenantAltResults = await runWithRequestContext(
      {
        requestId: "saved-search-list-alt",
        tenantId: "tenant-alt",
        userId: "user-a",
      },
      () => repo.listPipelineSearchPresets(),
    );

    expect(userAResults).toHaveLength(1);
    expect(userBResults).toHaveLength(1);
    expect(tenantAltResults).toHaveLength(1);
    expect(new Set([userAResults[0].id, userBResults[0].id, tenantAltResults[0].id]).size).toBe(3);
  });

  it("returns pipeline run insights for a completed run", async () => {
    const { db, schema } = await import("@server/db");

    await db.insert(schema.pipelineRuns).values({
      id: "run-insight-1",
      startedAt: "2026-04-18T10:00:00.000Z",
      completedAt: "2026-04-18T10:10:00.000Z",
      status: "completed",
      jobsDiscovered: 8,
      jobsProcessed: 1,
      errorMessage: null,
      requestedConfig: {
        topN: 10,
        minSuitabilityScore: 55,
        sources: ["linkedin", "indeed"],
        watchlistSelectedSourceIds: null,
      },
      effectiveConfig: {
        country: "united states",
        countryLabel: "United States",
        searchCities: ["London"],
        searchTermsCount: 2,
        workplaceTypes: ["remote"],
        locationSearchScope: "selected_only",
        locationMatchStrictness: "exact_only",
        compatibleSources: ["linkedin", "indeed"],
        skippedSources: [],
        blockedCompanyKeywordsCount: 1,
        sourceLimits: {
          adzunaMaxJobsPerTerm: 50,
          hiringcafeMaxJobsPerTerm: 50,
          jobindexMaxJobsPerTerm: 50,
          freehireMaxJobsPerTerm: 50,
          jobspyResultsWanted: 20,
        },
        autoSkipScoreThreshold: 65,
        pdfRenderer: "typst",
        models: {
          scorer: "model-scorer",
          tailoring: "model-tailoring",
          projectSelection: "model-project-selection",
        },
        resumeProjects: {
          maxProjects: 3,
          lockedProjectCount: 1,
          aiSelectableProjectCount: 2,
        },
      },
      resultSummary: {
        stage: "processing",
        jobsScored: 5,
        jobsSelected: 2,
        sourceErrors: ["indeed: upstream timeout"],
      },
    });

    await db.insert(schema.jobs).values([
      {
        id: "job-in-window-1",
        source: "manual",
        title: "Backend Engineer",
        employer: "Acme",
        jobUrl: "https://example.com/jobs/1",
        discoveredAt: "2026-04-18T10:01:00.000Z",
        createdAt: "2026-04-18T10:01:00.000Z",
        updatedAt: "2026-04-18T10:03:00.000Z",
        processedAt: "2026-04-18T10:06:00.000Z",
      },
      {
        id: "job-in-window-2",
        source: "manual",
        title: "Platform Engineer",
        employer: "Acme",
        jobUrl: "https://example.com/jobs/2",
        discoveredAt: "2026-04-18T10:02:00.000Z",
        createdAt: "2026-04-18T10:02:00.000Z",
        updatedAt: "2026-04-18T10:08:00.000Z",
      },
      {
        id: "job-outside-window",
        source: "manual",
        title: "Site Reliability Engineer",
        employer: "Acme",
        jobUrl: "https://example.com/jobs/3",
        discoveredAt: "2026-04-18T09:40:00.000Z",
        createdAt: "2026-04-18T09:40:00.000Z",
        updatedAt: "2026-04-18T09:50:00.000Z",
        processedAt: "2026-04-18T09:55:00.000Z",
      },
    ]);

    const res = await fetch(`${baseUrl}/api/pipeline/runs/run-insight-1/insights`);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.meta.requestId).toBeTruthy();
    expect(body.data.run).toEqual(
      expect.objectContaining({
        id: "run-insight-1",
        status: "completed",
      }),
    );
    expect(body.data.exactMetrics.durationMs).toBe(600000);
    expect(body.data.savedDetails).toEqual(
      expect.objectContaining({
        requestedConfig: expect.objectContaining({
          topN: 10,
          sources: ["linkedin", "indeed"],
        }),
        resultSummary: expect.objectContaining({
          stage: "processing",
          sourceErrors: ["indeed: upstream timeout"],
        }),
      }),
    );
    expect(body.data.inferredMetrics.jobsCreated).toEqual({
      value: 2,
      quality: "inferred_from_timestamps",
    });
    expect(body.data.inferredMetrics.jobsUpdated).toEqual({
      value: 2,
      quality: "inferred_from_timestamps",
    });
    expect(body.data.inferredMetrics.jobsProcessed).toEqual({
      value: 1,
      quality: "inferred_from_timestamps",
    });
  });

  it("returns unavailable inferred metrics for incomplete runs", async () => {
    const { db, schema } = await import("@server/db");

    await db.insert(schema.pipelineRuns).values({
      id: "run-incomplete-1",
      startedAt: "2026-04-18T11:00:00.000Z",
      completedAt: null,
      status: "running",
      jobsDiscovered: 4,
      jobsProcessed: 0,
      errorMessage: null,
    });

    const res = await fetch(`${baseUrl}/api/pipeline/runs/run-incomplete-1/insights`);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.data.savedDetails).toBeNull();
    expect(body.data.inferredMetrics.jobsCreated).toEqual({
      value: null,
      quality: "unavailable",
    });
    expect(body.data.inferredMetrics.jobsUpdated).toEqual({
      value: null,
      quality: "unavailable",
    });
    expect(body.data.inferredMetrics.jobsProcessed).toEqual({
      value: null,
      quality: "unavailable",
    });
  });

  it("returns not found for an unknown run insights request", async () => {
    const res = await fetch(`${baseUrl}/api/pipeline/runs/does-not-exist/insights`);
    const body = await res.json();

    expect(res.status).toBe(404);
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("NOT_FOUND");
    expect(body.meta.requestId).toBeTruthy();
  });

  it("validates pipeline run payloads", async () => {
    const { trackCanonicalActivationEvent } = await import("@server/services/activation-funnel");
    const badRun = await fetch(`${baseUrl}/api/pipeline/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ minSuitabilityScore: 120 }),
    });
    expect(badRun.status).toBe(400);

    const { runPipeline } = await import("@server/pipeline/index");
    const runRes = await fetch(`${baseUrl}/api/pipeline/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        topN: 5,
        minSuitabilityScore: 65,
        runBudget: 150,
        searchTerms: ["backend engineer"],
        scoringInstructions: "Prefer backend API roles above GBP 60k.",
        country: "united kingdom",
        cityLocations: ["London"],
        workplaceTypes: ["remote", "hybrid"],
        searchScope: "selected_plus_remote_worldwide",
        matchStrictness: "flexible",
        sources: ["freehire"],
      }),
    });
    const runBody = await runRes.json();
    expect(runBody.ok).toBe(true);
    expect(runPipeline).toHaveBeenCalledWith(
      expect.objectContaining({
        topN: 5,
        minSuitabilityScore: 65,
        sources: ["freehire"],
        scoringInstructions: "Prefer backend API roles above GBP 60k.",
        runBudget: 300,
        locationIntent: expect.objectContaining({
          selectedCountry: "united kingdom",
          country: "united kingdom",
          cityLocations: ["London"],
          workplaceTypes: ["remote", "hybrid"],
          geoScope: "selected_plus_remote_worldwide",
          searchScope: "selected_plus_remote_worldwide",
          matchStrictness: "flexible",
        }),
      }),
      expect.objectContaining({
        hostedUsageReservationId: null,
      }),
    );
    expect(trackCanonicalActivationEvent).toHaveBeenCalledWith(
      "jobs_pipeline_run_started",
      expect.objectContaining({
        source_count: 1,
        selected_sources: "freehire",
        top_n: 5,
        min_suitability_score: 65,
        run_budget: 300,
        country: "united kingdom",
        has_city_locations: true,
        search_terms_count: 1,
      }),
      expect.objectContaining({
        urlPath: "/jobs",
      }),
    );

    const incompatibleRunRes = await fetch(`${baseUrl}/api/pipeline/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sources: ["jobindex"], country: "united kingdom" }),
    });
    const incompatibleRunBody = await incompatibleRunRes.json();
    expect(incompatibleRunRes.status).toBe(400);
    expect(incompatibleRunBody.ok).toBe(false);
    expect(incompatibleRunBody.error.message).toContain("incompatible");

    const adzunaRunRes = await fetch(`${baseUrl}/api/pipeline/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sources: ["adzuna"],
        country: "united kingdom",
      }),
    });
    const adzunaRunBody = await adzunaRunRes.json();
    expect(adzunaRunBody.ok).toBe(true);
    expect(runPipeline).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        sources: ["adzuna"],
        locationIntent: expect.objectContaining({
          selectedCountry: "united kingdom",
          country: "united kingdom",
          cityLocations: [],
          workplaceTypes: [],
          geoScope: "selected_only",
          searchScope: "selected_only",
          matchStrictness: "exact_only",
        }),
      }),
      expect.objectContaining({
        hostedUsageReservationId: null,
      }),
    );

    const jobindexRunRes = await fetch(`${baseUrl}/api/pipeline/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sources: ["jobindex"],
        country: "denmark",
      }),
    });
    const jobindexRunBody = await jobindexRunRes.json();
    expect(jobindexRunBody.ok).toBe(true);
    expect(runPipeline).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        sources: ["jobindex"],
        locationIntent: expect.objectContaining({
          selectedCountry: "denmark",
          country: "denmark",
        }),
      }),
      expect.objectContaining({
        hostedUsageReservationId: null,
      }),
    );

    const blockedJobindexRes = await fetch(`${baseUrl}/api/pipeline/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sources: ["jobindex"],
        country: "united kingdom",
      }),
    });
    const blockedJobindexBody = await blockedJobindexRes.json();
    expect(blockedJobindexRes.status).toBe(400);
    expect(blockedJobindexBody.ok).toBe(false);
    expect(blockedJobindexBody.error.message).toContain("incompatible");
  });

  it("returns a standard quota error when hosted pipeline runs are exhausted", async () => {
    await stopServer({ server, closeDb, tempDir });
    ({ server, baseUrl, closeDb, tempDir } = await startServer({
      env: {
        JOBOPS_APP_MODE: "hosted",
        JOBOPS_HOSTED_TENANT_ID: "tenant_default",
        JOBOPS_HOSTED_QUOTAS_ENABLED: "true",
      },
    }));

    const { runWithRequestContext } = await import("@server/infra/request-context");
    const { db, schema } = await import("@server/db");
    const usage = await import("@server/services/hosted-usage");

    await db
      .insert(schema.users)
      .values({
        id: "test-user",
        username: "test-user",
        displayName: "Test User",
        passwordHash: "hash",
        passwordSalt: "salt",
      })
      .onConflictDoNothing()
      .run();
    await db
      .insert(schema.tenantMemberships)
      .values({
        id: "membership-test-user",
        userId: "test-user",
        tenantId: "tenant_default",
        role: "member",
      })
      .onConflictDoNothing()
      .run();

    await runWithRequestContext(
      {
        requestId: "seed-quota",
        tenantId: "tenant_default",
        userId: "test-user",
        username: "test-user",
      },
      // Spend the whole free credit on something else, so the search is refused for credit.
      () => usage.consumeHostedUsage({ action: "job_search", units: 100 }),
    );

    const res = await fetch(`${baseUrl}/api/pipeline/run`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-request-id": "quota-pipeline-run",
      },
      body: JSON.stringify({ sources: ["linkedin"] }),
    });
    const body = await res.json();

    expect(res.status).toBe(422);
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("UNPROCESSABLE_ENTITY");
    expect(body.error.details).toMatchObject({
      action: "pipeline_run",
      priceUsd: 0.05,
      creditUsd: 1,
      remainingUsd: 0,
      requested: 1,
    });
    expect(body.meta.requestId).toBe("quota-pipeline-run");
  });

  it("gives the credit back when a run dies before it starts", async () => {
    vi.stubEnv("JOBOPS_BILLING_ENABLED", "true");
    try {
      const { runWithRequestContext } = await import("@server/infra/request-context");
      const { db, schema } = await import("@server/db");
      const usage = await import("@server/services/hosted-usage");
      const { startRequestedPipeline } =
        await import("@server/services/pipeline-scheduler/run-request");
      const { runPipeline } = await import("@server/pipeline/index");
      vi.mocked(runPipeline).mockRejectedValueOnce(new Error("no run"));
      db.insert(schema.users)
        .values({
          id: "guest",
          username: "guest",
          permissions: JSON.stringify({ defaultModel: true }),
        })
        .run();
      await runWithRequestContext(
        { requestId: "refund", tenantId: "tenant_default", userId: "guest", isSystemAdmin: false },
        async () => {
          await startRequestedPipeline({ searchTerms: ["engineer"] }, false);
          await vi.waitFor(async () => {
            const summary = await usage.getHostedUsageSummary();
            expect(summary).toMatchObject({ quotasEnabled: true, spentMills: 0 });
          });
          const [reservation] = db.select().from(schema.hostedUsageReservations).all();
          expect(reservation).toMatchObject({ action: "pipeline_run", status: "refunded" });
        },
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("forwards Watchlist source filter to the pipeline runner (#621)", async () => {
    const { runPipeline } = await import("@server/pipeline/index");
    const { trackCanonicalActivationEvent } = await import("@server/services/activation-funnel");

    const runRes = await fetch(`${baseUrl}/api/pipeline/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        topN: 5,
        minSuitabilityScore: 50,
        sources: ["linkedin"],
        searchTerms: ["engineer"],
        country: "united kingdom",
        cityLocations: ["London"],
        workplaceTypes: ["remote"],
        searchScope: "selected_only",
        matchStrictness: "exact_only",
        watchlistSelectedSourceIds: ["watchlist-a", "watchlist-b"],
      }),
    });
    const runBody = await runRes.json();
    expect(runBody.ok).toBe(true);

    expect(runPipeline).toHaveBeenCalledWith(
      expect.objectContaining({
        watchlistSelectedSourceIds: ["watchlist-a", "watchlist-b"],
      }),
      expect.objectContaining({
        hostedUsageReservationId: null,
      }),
    );
    // Analytics records the count only — never raw IDs (tenant safety).
    expect(trackCanonicalActivationEvent).toHaveBeenCalledWith(
      "jobs_pipeline_run_started",
      expect.objectContaining({
        watchlist_source_filter_count: 2,
      }),
      expect.anything(),
    );
  });

  it("rejects malformed Watchlist source IDs on /pipeline/run (#621)", async () => {
    const badRun = await fetch(`${baseUrl}/api/pipeline/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sources: ["linkedin"],
        watchlistSelectedSourceIds: [123, ""],
      }),
    });
    expect(badRun.status).toBe(400);
  });

  it("returns conflict when cancelling with no active pipeline", async () => {
    const res = await fetch(`${baseUrl}/api/pipeline/cancel`, {
      method: "POST",
    });
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("CONFLICT");
    expect(typeof body.meta.requestId).toBe("string");
  });

  it("accepts cancellation when pipeline is running", async () => {
    const { requestPipelineCancel } = await import("@server/pipeline/index");
    vi.mocked(requestPipelineCancel).mockReturnValue({
      accepted: true,
      pipelineRunId: "run-1",
      alreadyRequested: false,
    });

    const res = await fetch(`${baseUrl}/api/pipeline/cancel`, {
      method: "POST",
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.data.pipelineRunId).toBe("run-1");
    expect(body.data.alreadyRequested).toBe(false);
    expect(typeof body.meta.requestId).toBe("string");
  });

  // -- Challenge endpoints --
  // Route-level tests only: validates wiring, request validation, and 404 on
  // unknown extractor. The actual solver (browser-utils/solver.ts) launches a
  // headed browser for human interaction — not feasible to unit test. Deferring
  // solver-level tests until a real regression justifies the complexity.

  it("prepares the challenge viewer lazily", async () => {
    const { ensureChallengeViewer } = await import("@server/services/challenge-viewer");
    vi.mocked(ensureChallengeViewer).mockResolvedValueOnce({
      available: true,
    });

    const res = await fetch(`${baseUrl}/api/pipeline/challenge-viewer`, {
      method: "POST",
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.data).toEqual({
      available: true,
      viewerUrl: "/challenge-viewer/session/viewer-token/vnc.html",
      reason: null,
    });
    expect(ensureChallengeViewer).toHaveBeenCalledTimes(1);
  });

  it("serves a persistent completion page after the viewer disconnects", async () => {
    const res = await fetch(`${baseUrl}/challenge-viewer/solved`);
    const html = await res.text();

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(html).toContain("Challenge solved");
    expect(html).toContain("return to Job Ops");
    expect(html).not.toContain("websockify");
  });

  it("keeps another workspace from starting a solve on a busy viewer", async () => {
    const viewer = await import("@server/services/challenge-viewer");
    vi.mocked(viewer.ensureChallengeViewer).mockResolvedValueOnce({
      available: true,
    });
    vi.mocked(viewer.createChallengeViewerSession).mockReturnValueOnce(null);

    const res = await fetch(`${baseUrl}/api/pipeline/challenge-viewer`, {
      method: "POST",
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      ok: false,
      error: { code: "CONFLICT" },
    });
  });

  it("rejects solve-challenge with invalid payload", async () => {
    const res = await fetch(`${baseUrl}/api/pipeline/solve-challenge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });

  it("returns 404 when solving a challenge for unknown extractor", async () => {
    const res = await fetch(`${baseUrl}/api/pipeline/solve-challenge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        extractorId: "nonexistent",
      }),
    });
    const body = await res.json();
    expect(res.status).toBe(404);
    expect(body.ok).toBe(false);
  });

  it("solves Hiring Cafe through its existing browser page without a cookie", async () => {
    const pipeline = await import("@server/pipeline/index");
    const browser = await import("@server/services/hiring-cafe-browser");
    const viewer = await import("@server/services/challenge-viewer");
    const url = "https://hiringcafe.com/job/req-1";
    vi.mocked(pipeline.getPendingChallenges).mockReturnValueOnce([
      {
        extractorId: "hiringcafe",
        extractorName: "Hiring Cafe",
        url,
        sources: ["hiringcafe"],
      },
    ]);
    vi.mocked(pipeline.beginPipelineChallengeSolve).mockReturnValueOnce(vi.fn());
    vi.mocked(pipeline.resolvePipelineChallenge).mockReturnValueOnce({
      resolved: true,
      remaining: 0,
    });
    vi.mocked(viewer.ensureChallengeViewer).mockResolvedValueOnce({
      available: true,
    });
    vi.mocked(browser.hasHiringCafeBrowserChallenge)
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(true);
    vi.mocked(browser.waitForHiringCafeBrowserChallenge).mockResolvedValueOnce("clear");

    const res = await fetch(`${baseUrl}/api/pipeline/solve-challenge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ extractorId: "hiringcafe" }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true,
      data: { status: "solved", cookiesSaved: 0 },
    });
    expect(browser.waitForHiringCafeBrowserChallenge).toHaveBeenCalledWith(
      expect.any(String),
      url,
      5 * 60 * 1000,
    );
    expect(browser.hasHiringCafeBrowserChallenge).toHaveBeenCalledWith(expect.any(String), url);
    expect(pipeline.resolvePipelineChallenge).toHaveBeenCalledWith("hiringcafe");
  });

  it("rejects invalid skip requests and unknown challenges with the API contract", async () => {
    const invalid = await fetch(`${baseUrl}/api/pipeline/skip-challenge-search`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-request-id": "skip-invalid",
      },
      body: JSON.stringify({}),
    });
    expect(invalid.status).toBe(400);
    expect(invalid.headers.get("x-request-id")).toBe("skip-invalid");
    expect(await invalid.json()).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
      meta: { requestId: "skip-invalid" },
    });

    const missing = await fetch(`${baseUrl}/api/pipeline/skip-challenge-search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ extractorId: "hiringcafe" }),
    });
    const missingBody = await missing.json();
    expect(missing.status, JSON.stringify(missingBody)).toBe(404);
    expect(missingBody).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
  });

  it("streams pipeline progress over SSE", async () => {
    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/api/pipeline/progress`, {
      signal: controller.signal,
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const reader = res.body?.getReader();
    if (reader) {
      try {
        const { value } = await reader.read();
        const text = new TextDecoder().decode(value);
        expect(text).toContain("data:");
        expect(text).toContain('"crawlingSource"');
        expect(text).toContain('"crawlingSourcesTotal"');
      } finally {
        await reader.cancel();
        controller.abort();
      }
    } else {
      controller.abort();
    }
  });
});
