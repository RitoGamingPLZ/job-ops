import { runWithRequestContext } from "@infra/request-context";
import { setRemoteContainerExtractorRunner } from "@server/extractors/remote-container-runner";
import type { PipelineConfig } from "@shared/types";
import type { ExtractorRuntimeContext } from "@shared/types/extractors";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getProgress, resetProgress, subscribeToProgress } from "../progress";
import { discoverJobsStep } from "./discover-jobs";

const hiringCafeFetch = vi.hoisted(() => vi.fn());

vi.mock("@server/services/server-credentials", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@server/services/server-credentials")>()),
  canUseServerCredentials: vi.fn(async () => true),
}));

vi.mock("impit", () => ({
  Impit: class {
    fetch = hiringCafeFetch;
  },
}));

vi.mock("@server/services/hiring-cafe-browser", () => ({
  readHiringCafeBrowserPage: vi.fn(async (_scope: string, _dir: string, url: string) => {
    const response = await hiringCafeFetch(url, {});
    const html = await response.text();
    return {
      status: response.status,
      html,
      challenged: !response.ok && html.includes("challenges.cloudflare.com"),
    };
  }),
  closeHiringCafeBrowser: vi.fn(async () => undefined),
}));

const scrapeCache = vi.hoisted(() => ({
  read: vi.fn(),
  write: vi.fn(),
}));

vi.mock("@server/services/scrape-cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@server/services/scrape-cache")>()),
  readScrapeCache: scrapeCache.read,
  writeScrapeCache: scrapeCache.write,
}));

vi.mock("@server/repositories/settings", () => ({
  getAllSettings: vi.fn(),
}));

vi.mock("@server/repositories/jobs", () => ({
  getAllJobUrls: vi.fn().mockResolvedValue([]),
}));

vi.mock("@server/extractors/registry", () => ({
  getExtractorRegistry: vi.fn(),
}));

vi.mock("@server/watchlist/results", () => ({
  listHydratedWatchlistSelectedSources: vi.fn().mockResolvedValue([]),
}));

vi.mock("./watchlist-jobs", () => ({
  discoverWatchlistJobsForPipeline: vi.fn().mockResolvedValue({
    discoveredJobs: [],
    sourceErrors: [],
    selectedSourceCount: 0,
    failedSourceCount: 0,
    searchFilteredCount: 0,
  }),
}));

const baseConfig: PipelineConfig = {
  topN: 10,
  minSuitabilityScore: 50,
  sources: ["indeed", "linkedin", "freehire"],
  outputDir: "./tmp",
};

describe("discoverJobsStep", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetProgress();
    scrapeCache.read.mockResolvedValue(null);
    scrapeCache.write.mockResolvedValue(undefined);
  });

  async function setUpJobspy(
    run: ReturnType<typeof vi.fn>,
    options: { terms?: string[]; id?: string } = {},
  ) {
    const settingsRepo = await import("@server/repositories/settings");
    const registryModule = await import("@server/extractors/registry");
    const id = options.id ?? "jobspy";
    const manifest = {
      id,
      displayName: id === "jobspy" ? "JobSpy" : "Hiring Cafe",
      providesSources: ["linkedin"],
      run,
    };
    vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
      searchTerms: JSON.stringify(options.terms ?? ["engineer"]),
    } as any);
    vi.mocked(registryModule.getExtractorRegistry).mockResolvedValue({
      manifests: new Map([[id, manifest as any]]),
      manifestBySource: new Map([["linkedin", manifest as any]]),
      availableSources: ["linkedin"],
    } as any);
    return manifest;
  }

  const jobFor = (term: string) => ({
    source: "linkedin",
    title: `${term} role`,
    employer: "Contoso",
    jobUrl: `https://example.com/${term}`,
  });

  /** Makes only the listed terms cached; the cache key embeds the normalized term. */
  const cacheTerms = (terms: string[]) =>
    scrapeCache.read.mockImplementation(async (key: string) => {
      const term = terms.find((candidate) => key.includes(`|${candidate}|`));
      return term
        ? { jobs: [jobFor(term)], sourceErrors: [], completedAt: "2026-11-25T12:00:00.000Z" }
        : null;
    });

  /** Writes to the user's own entries; shareable sources also write a shared one. */
  const ownWrites = () =>
    scrapeCache.write.mock.calls.filter(([input]) => !String(input.scrapeKey).startsWith("*:"));

  const cachedJob = {
    source: "linkedin",
    title: "Engineer",
    employer: "Contoso",
    jobUrl: "https://example.com/cached",
  };

  it("reuses a recent extractor result instead of running the source again", async () => {
    const run = vi.fn();
    await setUpJobspy(run);
    scrapeCache.read.mockResolvedValue({
      jobs: [cachedJob],
      sourceErrors: [],
      completedAt: "2026-11-25T12:00:00.000Z",
    });

    const result = await discoverJobsStep({
      mergedConfig: { ...baseConfig, sources: ["linkedin"] },
      includeWatchlist: false,
    });

    expect(run).not.toHaveBeenCalled();
    expect(scrapeCache.write).not.toHaveBeenCalled();
    expect(result.discoveredJobs.map((job) => job.jobUrl)).toEqual(["https://example.com/cached"]);
  });

  it("runs the source and stores a clean, non-empty result for reuse", async () => {
    const run = vi.fn().mockResolvedValue({ success: true, jobs: [cachedJob] });
    await setUpJobspy(run);

    await discoverJobsStep({
      mergedConfig: { ...baseConfig, sources: ["linkedin"] },
      includeWatchlist: false,
    });

    expect(run).toHaveBeenCalledTimes(1);
    expect(scrapeCache.write).toHaveBeenCalledWith(
      expect.objectContaining({ source: "jobspy", jobs: [cachedJob], sourceErrors: [] }),
    );
    const key = scrapeCache.read.mock.calls[0]?.[0];
    expect(scrapeCache.write.mock.calls[0]?.[0].scrapeKey).toBe(key);
  });

  it("scrapes only the terms that are not cached and merges the cached ones", async () => {
    const run = vi.fn().mockImplementation(async (context: { searchTerms: string[] }) => ({
      success: true,
      jobs: context.searchTerms.map(jobFor),
    }));
    await setUpJobspy(run, { terms: ["engineer", "designer", "analyst"] });
    cacheTerms(["engineer", "analyst"]);

    const result = await discoverJobsStep({
      mergedConfig: { ...baseConfig, sources: ["linkedin"] },
      includeWatchlist: false,
    });

    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ searchTerms: ["designer"] }));
    expect(result.discoveredJobs.map((job) => job.jobUrl).sort()).toEqual([
      "https://example.com/analyst",
      "https://example.com/designer",
      "https://example.com/engineer",
    ]);
    // Only the freshly scraped term is written back, under its own key.
    expect(ownWrites()).toHaveLength(1);
    expect(ownWrites()[0]?.[0].scrapeKey).toContain("|designer|");
    expect(ownWrites()[0]?.[0].jobs).toEqual([jobFor("designer")]);
  });

  it("calls the extractor once per uncached term so each term gets its own entry", async () => {
    const run = vi.fn().mockImplementation(async (context: { searchTerms: string[] }) => ({
      success: true,
      jobs: context.searchTerms.map(jobFor),
    }));
    await setUpJobspy(run, { terms: ["engineer", "Designer", "designer "] });

    const result = await discoverJobsStep({
      mergedConfig: { ...baseConfig, sources: ["linkedin"] },
      includeWatchlist: false,
    });

    // "Designer" and "designer " are the same term.
    expect(run.mock.calls.map(([context]) => context.searchTerms)).toEqual([
      ["engineer"],
      ["Designer"],
    ]);
    expect(result.discoveredJobs).toHaveLength(2);
    expect(ownWrites()).toHaveLength(2);
  });

  it("keeps the terms already collected when a later term fails", async () => {
    const run = vi
      .fn()
      .mockResolvedValueOnce({ success: true, jobs: [jobFor("engineer")] })
      .mockResolvedValueOnce({ success: false, jobs: [], error: "rate limited" });
    await setUpJobspy(run, { terms: ["engineer", "designer", "analyst"] });

    const result = await discoverJobsStep({
      mergedConfig: { ...baseConfig, sources: ["linkedin"] },
      includeWatchlist: false,
    });

    expect(run).toHaveBeenCalledTimes(2);
    expect(result.discoveredJobs.map((job) => job.jobUrl)).toEqual([
      "https://example.com/engineer",
    ]);
    expect(result.sourceErrors).toEqual([expect.stringContaining("rate limited")]);
    // The finished term is cached for the retry; the failed one is not.
    expect(ownWrites()).toHaveLength(1);
  });

  it("caches Hiring Cafe as one run because its checkpoints index the full term list", async () => {
    const run = vi.fn().mockResolvedValue({
      success: true,
      jobs: [jobFor("engineer"), jobFor("designer")],
    });
    await setUpJobspy(run, { id: "hiringcafe", terms: ["engineer", "designer"] });

    await discoverJobsStep({
      mergedConfig: { ...baseConfig, sources: ["linkedin"] },
      includeWatchlist: false,
    });

    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ searchTerms: ["engineer", "designer"] }),
    );
    expect(scrapeCache.write).toHaveBeenCalledTimes(1);
    expect(scrapeCache.write.mock.calls[0]?.[0].scrapeKey).not.toContain(":term");
  });

  it("does not store partial, challenged or checkpoint-resumed results", async () => {
    const partial = vi.fn().mockResolvedValue({
      success: true,
      jobs: [cachedJob],
      sourceErrors: ["linkedin: one term failed"],
    });
    await setUpJobspy(partial);
    await discoverJobsStep({
      mergedConfig: { ...baseConfig, sources: ["linkedin"] },
      includeWatchlist: false,
    });
    expect(scrapeCache.write).not.toHaveBeenCalled();

    const challenged = vi.fn().mockResolvedValue({
      success: true,
      jobs: [cachedJob],
      challengeRequired: "https://example.com/solve",
    });
    await setUpJobspy(challenged);
    await discoverJobsStep({
      mergedConfig: { ...baseConfig, sources: ["linkedin"] },
      includeWatchlist: false,
    });
    expect(scrapeCache.write).not.toHaveBeenCalled();

    scrapeCache.read.mockClear();
    scrapeCache.read.mockResolvedValue({
      jobs: [cachedJob],
      sourceErrors: [],
      completedAt: "2026-11-25T12:00:00.000Z",
    });
    const resumed = vi.fn().mockResolvedValue({ success: true, jobs: [cachedJob] });
    await setUpJobspy(resumed);
    await discoverJobsStep({
      mergedConfig: { ...baseConfig, sources: ["linkedin"] },
      includeWatchlist: false,
      resumeStates: { jobspy: { page: 2 } },
    });
    expect(resumed).toHaveBeenCalledTimes(1);
    expect(scrapeCache.read).not.toHaveBeenCalled();
    expect(scrapeCache.write).not.toHaveBeenCalled();
  });

  it("carries a Hiring Cafe search checkpoint into a retry", async () => {
    const settingsRepo = await import("@server/repositories/settings");
    const registryModule = await import("@server/extractors/registry");
    const searchResume = {
      locationIndex: 0,
      termIndex: 0,
      location: "Amsterdam",
      searchTerm: "Backend Engineer",
      pageNo: 2,
      termCollected: 40,
      searchState: '{"searchQuery":"Backend Engineer"}',
      seenKeys: ["job-1"],
    };
    const manifest = {
      id: "hiringcafe",
      displayName: "Hiring Cafe",
      providesSources: ["hiringcafe"],
      run: vi
        .fn()
        .mockResolvedValueOnce({
          success: true,
          jobs: [],
          challengeRequired: "https://hiringcafe.com/?page=2",
          resumeState: searchResume,
        })
        .mockResolvedValueOnce({ success: true, jobs: [] }),
    };
    vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
      searchTerms: JSON.stringify(["Backend Engineer"]),
      jobspyCountryIndeed: "worldwide",
    } as any);
    vi.mocked(registryModule.getExtractorRegistry).mockResolvedValue({
      manifests: new Map([["hiringcafe", manifest]]),
      manifestBySource: new Map([["hiringcafe", manifest]]),
      availableSources: ["hiringcafe"],
    } as any);

    const first = await discoverJobsStep({
      mergedConfig: { ...baseConfig, sources: ["hiringcafe"] },
    });
    expect(first.pendingChallenges[0]?.resumeState).toEqual(searchResume);

    await discoverJobsStep({
      mergedConfig: { ...baseConfig, sources: ["hiringcafe"] },
      includeWatchlist: false,
      resumeStates: { hiringcafe: searchResume },
    });
    expect(manifest.run).toHaveBeenLastCalledWith(
      expect.objectContaining({ resumeState: searchResume }),
    );
  });

  it("retains Hiring Cafe listing jobs and pauses on a challenged detail page", async () => {
    const settingsRepo = await import("@server/repositories/settings");
    const registryModule = await import("@server/extractors/registry");
    const { manifest: hiringCafeManifest } =
      await import("../../../../../extractors/hiringcafe/manifest");
    const hits = ["req-1", "req-2", "req-3"].map((id) => ({
      original_source_id: id,
      requisition_id: id,
      apply_url: `https://hiringcafe.com/job/${id}`,
      job_information: {
        title: `Engineer ${id}`,
        ...(id === "req-1" ? { description: "Full description" } : {}),
      },
      v5_processed_job_data: {
        company_name: "Acme",
        formatted_workplace_location: "London, United Kingdom",
        workplace_cities: ["London"],
        workplace_countries: ["GB"],
        requirements_summary: `Summary ${id}`,
      },
    }));
    const searchHtml = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
      props: {
        pageProps: {
          ssrHits: hits,
          ssrPage: 0,
          ssrTotalCount: hits.length,
          ssrPageSize: 40,
          ssrIsLastPage: true,
          ssrError: null,
        },
      },
    })}</script>`;
    hiringCafeFetch.mockImplementation(async (url: string) => ({
      ok: !url.includes("/job/"),
      status: url.includes("/job/") ? 403 : 200,
      text: async () =>
        url.includes("/job/") ? "<html>challenges.cloudflare.com</html>" : searchHtml,
    }));

    vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
      searchTerms: JSON.stringify(["engineer"]),
      jobspyCountryIndeed: "united kingdom",
    } as any);
    vi.mocked(registryModule.getExtractorRegistry).mockResolvedValue({
      manifests: new Map([["hiringcafe", hiringCafeManifest]]),
      manifestBySource: new Map([["hiringcafe", hiringCafeManifest]]),
      availableSources: ["hiringcafe"],
    } as any);

    const result = await discoverJobsStep({
      mergedConfig: { ...baseConfig, sources: ["hiringcafe"] },
    });

    expect(result.discoveredJobs).toEqual([
      expect.objectContaining({
        sourceJobId: "req-1",
        jobDescription: "Full description",
      }),
      expect.objectContaining({
        sourceJobId: "req-2",
        jobDescription: "Summary req-2",
      }),
      expect.objectContaining({
        sourceJobId: "req-3",
        jobDescription: "Summary req-3",
      }),
    ]);
    expect(result.sourceErrors).toEqual([expect.stringContaining("HTTP 403")]);
    expect(result.pendingChallenges).toEqual([
      expect.objectContaining({
        extractorId: "hiringcafe",
        url: "https://hiringcafe.com/job/req-2",
      }),
    ]);
    expect(hiringCafeFetch).toHaveBeenCalledWith(
      "https://hiringcafe.com/job/req-2",
      expect.anything(),
    );
    expect(hiringCafeFetch).not.toHaveBeenCalledWith(
      "https://hiringcafe.com/job/req-3",
      expect.anything(),
    );

    hiringCafeFetch.mockClear();
    hiringCafeFetch.mockImplementation(async (url: string) => {
      if (!url.includes("/job/")) {
        return { ok: true, status: 200, text: async () => searchHtml };
      }
      const id = url.split("/").pop();
      const hit = hits.find((job) => job.requisition_id === id);
      return {
        ok: true,
        status: 200,
        text: async () =>
          `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
            props: {
              pageProps: {
                job: {
                  ...hit,
                  job_information: {
                    title: `Engineer ${id}`,
                    description: `Full description ${id}`,
                  },
                },
              },
            },
          })}</script>`,
      };
    });
    const retryResult = await discoverJobsStep({
      mergedConfig: { ...baseConfig, sources: ["hiringcafe"] },
      retryChallengeUrls: {
        hiringcafe: "https://hiringcafe.com/job/req-2",
      },
      fanoutSeedJobs: result.discoveredJobs,
    });

    expect(hiringCafeFetch.mock.calls[0]?.[0]).toBe("https://hiringcafe.com/job/req-2");
    expect(hiringCafeFetch).toHaveBeenCalledTimes(1);
    expect(retryResult.pendingChallenges).toEqual([]);
    expect(retryResult.discoveredJobs).toHaveLength(1);
    expect(retryResult.discoveredJobs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceJobId: "req-2",
          jobDescription: "Full description req-2",
        }),
      ]),
    );
  });

  it("aggregates source errors for enabled sources", async () => {
    const settingsRepo = await import("@server/repositories/settings");
    const registryModule = await import("@server/extractors/registry");

    const jobspyManifest = {
      id: "jobspy",
      displayName: "JobSpy",
      providesSources: ["indeed", "linkedin"],
      run: vi.fn().mockResolvedValue({
        success: true,
        jobs: [
          {
            source: "linkedin",
            title: "Engineer",
            employer: "ACME",
            jobUrl: "https://example.com/job",
            location: "London, United Kingdom",
            locationEvidence: {
              location: "London, United Kingdom",
              country: "united kingdom",
              city: "London",
              source: "location",
            },
          },
        ],
      }),
    };
    const freehireManifest = {
      id: "freehire",
      displayName: "Freehire",
      providesSources: ["freehire"],
      run: vi.fn().mockResolvedValue({
        success: false,
        jobs: [],
        error: "login failed",
      }),
    };

    vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
      searchTerms: JSON.stringify(["engineer"]),
      jobspyCountryIndeed: "united kingdom",
    } as any);

    vi.mocked(registryModule.getExtractorRegistry).mockResolvedValue({
      manifests: new Map([
        ["jobspy", jobspyManifest as any],
        ["freehire", freehireManifest as any],
      ]),
      manifestBySource: new Map([
        ["indeed", jobspyManifest as any],
        ["linkedin", jobspyManifest as any],
        ["freehire", freehireManifest as any],
      ]),
      availableSources: ["indeed", "linkedin", "freehire"],
    } as any);

    const result = await discoverJobsStep({ mergedConfig: baseConfig });

    expect(result.discoveredJobs).toHaveLength(1);
    expect(getProgress().fanout).toMatchObject({
      locations: ["United Kingdom"],
      sources: ["indeed", "linkedin", "freehire"],
      total: 3,
    });
    expect(result.sourceErrors).toEqual(["Freehire: login failed (sources: freehire)"]);
    expect(jobspyManifest.run).toHaveBeenCalledWith(
      expect.objectContaining({ selectedSources: ["indeed", "linkedin"] }),
    );
  });

  it("times out a hung extractor and continues with other sources", async () => {
    vi.useFakeTimers();
    try {
      const settingsRepo = await import("@server/repositories/settings");
      const registryModule = await import("@server/extractors/registry");
      let hungContext: ExtractorRuntimeContext | undefined;
      const hungManifest = {
        id: "freehire",
        displayName: "Freehire",
        providesSources: ["freehire"],
        run: vi.fn((context: ExtractorRuntimeContext) => {
          hungContext = context;
          return new Promise<never>(() => {});
        }),
      };
      const healthyManifest = {
        id: "jobspy",
        displayName: "JobSpy",
        providesSources: ["linkedin"],
        run: vi.fn().mockResolvedValue({
          success: true,
          jobs: [
            {
              source: "linkedin",
              title: "Engineer",
              employer: "ACME",
              jobUrl: "https://example.com/job",
              location: "London, United Kingdom",
            },
          ],
        }),
      };

      vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
        searchTerms: JSON.stringify(["engineer"]),
        jobspyCountryIndeed: "united kingdom",
      } as any);
      vi.mocked(registryModule.getExtractorRegistry).mockResolvedValue({
        manifests: new Map([
          ["freehire", hungManifest as any],
          ["jobspy", healthyManifest as any],
        ]),
        manifestBySource: new Map([
          ["freehire", hungManifest as any],
          ["linkedin", healthyManifest as any],
        ]),
        availableSources: ["freehire", "linkedin"],
      } as any);

      const resultPromise = discoverJobsStep({
        mergedConfig: {
          ...baseConfig,
          sources: ["freehire", "linkedin"],
        },
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(hungContext?.shouldCancel?.()).toBe(false);
      await vi.runOnlyPendingTimersAsync();

      await expect(resultPromise).resolves.toMatchObject({
        discoveredJobs: [expect.objectContaining({ title: "Engineer" })],
        sourceErrors: ["freehire: timed out after 10 minutes"],
      });
      expect(hungContext?.shouldCancel?.()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("overrides persisted extractor limits with the normalized run budget", async () => {
    const settingsRepo = await import("@server/repositories/settings");
    const registryModule = await import("@server/extractors/registry");
    const jobspyManifest = {
      id: "jobspy",
      displayName: "JobSpy",
      providesSources: ["indeed", "linkedin"],
      run: vi.fn().mockResolvedValue({ success: true, jobs: [] }),
    };

    vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
      searchTerms: JSON.stringify(["engineer"]),
      jobspyResultsWanted: "25",
    } as any);
    vi.mocked(registryModule.getExtractorRegistry).mockResolvedValue({
      manifests: new Map([["jobspy", jobspyManifest as any]]),
      manifestBySource: new Map([
        ["indeed", jobspyManifest as any],
        ["linkedin", jobspyManifest as any],
      ]),
      availableSources: ["indeed", "linkedin"],
    } as any);

    await discoverJobsStep({
      mergedConfig: {
        ...baseConfig,
        sources: ["indeed", "linkedin"],
        runBudget: 50,
      },
    });

    expect(jobspyManifest.run).toHaveBeenCalledWith(
      expect.objectContaining({
        settings: expect.objectContaining({ jobspyResultsWanted: "150" }),
      }),
    );
  });

  it("streams extractor progress detail while discovery is still running", async () => {
    const settingsRepo = await import("@server/repositories/settings");
    const registryModule = await import("@server/extractors/registry");

    const freehireManifest = {
      id: "freehire",
      displayName: "Freehire",
      providesSources: ["freehire"],
      run: vi.fn(async (context: ExtractorRuntimeContext) => {
        context.onProgress?.({
          currentUrl: "https://www.freehire.example/challenge",
          detail: "Freehire hit a Cloudflare challenge: https://www.freehire.example/challenge",
        });

        return { success: true, jobs: [] };
      }),
    };

    vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
      searchTerms: JSON.stringify(["software developer"]),
      jobspyCountryIndeed: "united kingdom",
    } as any);

    vi.mocked(registryModule.getExtractorRegistry).mockResolvedValue({
      manifests: new Map([["freehire", freehireManifest as any]]),
      manifestBySource: new Map([["freehire", freehireManifest as any]]),
      availableSources: ["freehire"],
    } as any);

    const updates: Array<{ step: string; detail?: string }> = [];
    const unsubscribe = subscribeToProgress((progress) => {
      updates.push({ step: progress.step, detail: progress.detail });
    });

    try {
      await discoverJobsStep({
        mergedConfig: {
          ...baseConfig,
          sources: ["freehire"],
        },
      });
    } finally {
      unsubscribe();
    }

    expect(updates).toContainEqual({
      step: "crawling",
      detail: "Freehire hit a Cloudflare challenge: https://www.freehire.example/challenge",
    });
  });

  it("throws when all enabled sources fail", async () => {
    const settingsRepo = await import("@server/repositories/settings");
    const registryModule = await import("@server/extractors/registry");

    const freehireManifest = {
      id: "freehire",
      displayName: "Freehire",
      providesSources: ["freehire"],
      run: vi.fn().mockResolvedValue({
        success: false,
        jobs: [],
        error: "boom",
      }),
    };

    vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
      searchTerms: JSON.stringify(["engineer"]),
      jobspyCountryIndeed: "united kingdom",
    } as any);

    vi.mocked(registryModule.getExtractorRegistry).mockResolvedValue({
      manifests: new Map([["freehire", freehireManifest as any]]),
      manifestBySource: new Map([["freehire", freehireManifest as any]]),
      availableSources: ["freehire"],
    } as any);

    await expect(
      discoverJobsStep({
        mergedConfig: {
          ...baseConfig,
          sources: ["freehire"],
        },
      }),
    ).rejects.toThrow("All sources failed: Freehire: boom (sources: freehire)");
  });

  it("keeps non-fatal source errors when an extractor succeeds with no jobs", async () => {
    const settingsRepo = await import("@server/repositories/settings");
    const registryModule = await import("@server/extractors/registry");

    const jobspyManifest = {
      id: "jobspy",
      displayName: "JobSpy",
      providesSources: ["indeed", "linkedin"],
      run: vi.fn().mockResolvedValue({
        success: true,
        jobs: [],
        sourceErrors: [
          "linkedin: ValueError: Invalid country string: eswatini (term: forecasting)",
        ],
      }),
    };

    vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
      searchTerms: JSON.stringify(["forecasting"]),
      jobspyCountryIndeed: "netherlands",
    } as any);

    vi.mocked(registryModule.getExtractorRegistry).mockResolvedValue({
      manifests: new Map([["jobspy", jobspyManifest as any]]),
      manifestBySource: new Map([
        ["indeed", jobspyManifest as any],
        ["linkedin", jobspyManifest as any],
      ]),
      availableSources: ["indeed", "linkedin"],
    } as any);

    const result = await discoverJobsStep({
      mergedConfig: {
        ...baseConfig,
        sources: ["indeed", "linkedin"],
      },
    });

    expect(result.discoveredJobs).toEqual([]);
    expect(result.sourceErrors).toEqual([
      "linkedin: ValueError: Invalid country string: eswatini (term: forecasting)",
    ]);
  });

  it("passes distinct tenant cookie directories to extractor runs", async () => {
    const settingsRepo = await import("@server/repositories/settings");
    const registryModule = await import("@server/extractors/registry");
    const manifest = {
      id: "hiringcafe",
      displayName: "Hiring Cafe",
      providesSources: ["hiringcafe"],
      run: vi.fn().mockResolvedValue({ success: true, jobs: [] }),
    };
    vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
      searchTerms: JSON.stringify(["engineer"]),
    } as any);
    vi.mocked(registryModule.getExtractorRegistry).mockResolvedValue({
      manifests: new Map([["hiringcafe", manifest as any]]),
      manifestBySource: new Map([["hiringcafe", manifest as any]]),
      availableSources: ["hiringcafe"],
    } as any);

    for (const tenantId of ["tenant-a", "tenant-b"]) {
      await runWithRequestContext({ requestId: "test", tenantId }, () =>
        discoverJobsStep({
          mergedConfig: { ...baseConfig, sources: ["hiringcafe"] },
          includeWatchlist: false,
        }),
      );
    }

    const first = vi.mocked(manifest.run).mock.calls[0]?.[0];
    const second = vi.mocked(manifest.run).mock.calls[1]?.[0];
    expect(first.cookieStorageDir).toBeTruthy();
    expect(second.cookieStorageDir).toBeTruthy();
    expect(first.cookieStorageDir).not.toBe(second.cookieStorageDir);
  });

  it("throws when all requested sources are incompatible for country", async () => {
    const settingsRepo = await import("@server/repositories/settings");
    const registryModule = await import("@server/extractors/registry");

    vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
      searchTerms: JSON.stringify(["engineer"]),
      jobspyCountryIndeed: "united states",
    } as any);

    vi.mocked(registryModule.getExtractorRegistry).mockResolvedValue({
      manifests: new Map(),
      manifestBySource: new Map(),
      availableSources: [],
    } as any);

    await expect(
      discoverJobsStep({
        mergedConfig: {
          ...baseConfig,
          sources: ["jobindex"],
        },
      }),
    ).rejects.toThrow("No compatible sources for selected country: United States");
  });

  it("does not throw when no sources are requested", async () => {
    const settingsRepo = await import("@server/repositories/settings");
    const registryModule = await import("@server/extractors/registry");

    vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
      searchTerms: JSON.stringify(["engineer"]),
      jobspyCountryIndeed: "united states",
    } as any);

    vi.mocked(registryModule.getExtractorRegistry).mockResolvedValue({
      manifests: new Map(),
      manifestBySource: new Map(),
      availableSources: [],
    } as any);

    const result = await discoverJobsStep({
      mergedConfig: {
        ...baseConfig,
        sources: [],
      },
    });

    expect(result.discoveredJobs).toEqual([]);
    expect(result.sourceErrors).toEqual([]);
  });

  it("adds watchlist jobs to normal extractor discovery for the active user", async () => {
    const settingsRepo = await import("@server/repositories/settings");
    const registryModule = await import("@server/extractors/registry");
    const watchlistResults = await import("@server/watchlist/results");
    const watchlistStep = await import("./watchlist-jobs");

    const selectedWatchlistSource = {
      id: "watchlist-source",
      catalogSourceId: "acme",
      label: "Acme",
      careersUrl: "https://acme.wd1.myworkdayjobs.com/acme",
      cxsJobsUrl: null,
      sourceType: "workday",
      isCustom: false,
      sortOrder: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    const jobspyManifest = {
      id: "jobspy",
      displayName: "JobSpy",
      providesSources: ["linkedin"],
      run: vi.fn().mockResolvedValue({
        success: true,
        jobs: [
          {
            source: "linkedin",
            title: "Extractor Engineer",
            employer: "Extractor Co",
            jobUrl: "https://example.com/extractor",
            location: "London, United Kingdom",
          },
        ],
      }),
    };

    vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
      searchTerms: JSON.stringify(["engineer"]),
      jobspyCountryIndeed: "united kingdom",
    } as any);
    vi.mocked(registryModule.getExtractorRegistry).mockResolvedValue({
      manifests: new Map([["jobspy", jobspyManifest as any]]),
      manifestBySource: new Map([["linkedin", jobspyManifest as any]]),
      availableSources: ["linkedin"],
    } as any);
    vi.mocked(watchlistResults.listHydratedWatchlistSelectedSources).mockResolvedValue([
      selectedWatchlistSource as any,
    ]);
    vi.mocked(watchlistStep.discoverWatchlistJobsForPipeline).mockResolvedValue({
      discoveredJobs: [
        {
          source: "workday:acme",
          sourceJobId: "watchlist-job",
          title: "Watchlist Engineer",
          employer: "Acme",
          jobUrl: "https://example.com/watchlist",
          applicationLink: "https://example.com/watchlist",
          location: "London, United Kingdom",
          jobDescription: "Build product systems.",
        },
      ],
      sourceErrors: [],
      selectedSourceCount: 1,
      failedSourceCount: 0,
      searchFilteredCount: 0,
    });

    const result = await runWithRequestContext(
      { requestId: "test", tenantId: "tenant-a", userId: "user-a" },
      () =>
        discoverJobsStep({
          mergedConfig: {
            ...baseConfig,
            sources: ["linkedin"],
          },
        }),
    );

    expect(result.discoveredJobs.map((job) => job.title)).toEqual([
      "Extractor Engineer",
      "Watchlist Engineer",
    ]);
    expect(watchlistStep.discoverWatchlistJobsForPipeline).toHaveBeenCalledWith({
      selectedSources: [selectedWatchlistSource],
      searchTerms: ["engineer"],
      shouldCancel: undefined,
    });
  });

  it("does not touch watchlist discovery when no user context exists", async () => {
    const settingsRepo = await import("@server/repositories/settings");
    const registryModule = await import("@server/extractors/registry");
    const watchlistResults = await import("@server/watchlist/results");
    const watchlistStep = await import("./watchlist-jobs");

    vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
      searchTerms: JSON.stringify(["engineer"]),
    } as any);
    vi.mocked(registryModule.getExtractorRegistry).mockResolvedValue({
      manifests: new Map(),
      manifestBySource: new Map(),
      availableSources: [],
    } as any);

    await discoverJobsStep({
      mergedConfig: {
        ...baseConfig,
        sources: [],
      },
    });

    expect(watchlistResults.listHydratedWatchlistSelectedSources).not.toHaveBeenCalled();
    expect(watchlistStep.discoverWatchlistJobsForPipeline).not.toHaveBeenCalled();
  });

  it("skips watchlist discovery when disabled for a retry pass", async () => {
    const settingsRepo = await import("@server/repositories/settings");
    const registryModule = await import("@server/extractors/registry");
    const watchlistResults = await import("@server/watchlist/results");
    const watchlistStep = await import("./watchlist-jobs");

    vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
      searchTerms: JSON.stringify(["engineer"]),
    } as any);
    vi.mocked(registryModule.getExtractorRegistry).mockResolvedValue({
      manifests: new Map(),
      manifestBySource: new Map(),
      availableSources: [],
    } as any);

    await runWithRequestContext({ requestId: "test", tenantId: "tenant-a", userId: "user-a" }, () =>
      discoverJobsStep({
        mergedConfig: {
          ...baseConfig,
          sources: [],
        },
        includeWatchlist: false,
      }),
    );

    expect(watchlistResults.listHydratedWatchlistSelectedSources).not.toHaveBeenCalled();
    expect(watchlistStep.discoverWatchlistJobsForPipeline).not.toHaveBeenCalled();
  });

  it("keeps watchlist source failures non-fatal when extractors succeed", async () => {
    const settingsRepo = await import("@server/repositories/settings");
    const registryModule = await import("@server/extractors/registry");
    const watchlistResults = await import("@server/watchlist/results");
    const watchlistStep = await import("./watchlist-jobs");

    const selectedWatchlistSource = {
      id: "watchlist-source",
      catalogSourceId: null,
      label: "Acme",
      careersUrl: "https://acme.wd1.myworkdayjobs.com/acme",
      cxsJobsUrl: null,
      sourceType: "workday",
      isCustom: true,
      sortOrder: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const linkedinManifest = {
      id: "jobspy",
      displayName: "JobSpy",
      providesSources: ["linkedin"],
      run: vi.fn().mockResolvedValue({
        success: true,
        jobs: [
          {
            source: "linkedin",
            title: "Engineer",
            employer: "Contoso",
            jobUrl: "https://example.com/job",
            location: "London, United Kingdom",
          },
        ],
      }),
    };

    vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
      searchTerms: JSON.stringify(["engineer"]),
      jobspyCountryIndeed: "united kingdom",
    } as any);
    vi.mocked(registryModule.getExtractorRegistry).mockResolvedValue({
      manifests: new Map([["jobspy", linkedinManifest as any]]),
      manifestBySource: new Map([["linkedin", linkedinManifest as any]]),
      availableSources: ["linkedin"],
    } as any);
    vi.mocked(watchlistResults.listHydratedWatchlistSelectedSources).mockResolvedValue([
      selectedWatchlistSource as any,
    ]);
    vi.mocked(watchlistStep.discoverWatchlistJobsForPipeline).mockResolvedValue({
      discoveredJobs: [],
      sourceErrors: ["Watchlist Acme: failed to fetch jobs"],
      selectedSourceCount: 1,
      failedSourceCount: 1,
      searchFilteredCount: 0,
    });

    const result = await runWithRequestContext(
      { requestId: "test", tenantId: "tenant-a", userId: "user-a" },
      () =>
        discoverJobsStep({
          mergedConfig: {
            ...baseConfig,
            sources: ["linkedin"],
          },
        }),
    );

    expect(result.discoveredJobs).toHaveLength(1);
    expect(result.sourceErrors).toContain("Watchlist Acme: failed to fetch jobs");
  });

  it("filters watchlist sources to the requested subset (#621)", async () => {
    const settingsRepo = await import("@server/repositories/settings");
    const registryModule = await import("@server/extractors/registry");
    const watchlistResults = await import("@server/watchlist/results");
    const watchlistStep = await import("./watchlist-jobs");

    const acmeSource = {
      id: "watchlist-acme",
      catalogSourceId: null,
      label: "Acme",
      careersUrl: "https://acme.example/careers",
      cxsJobsUrl: null,
      sourceType: "workday",
      isCustom: false,
      sortOrder: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const beetaSource = {
      ...acmeSource,
      id: "watchlist-beeta",
      label: "Beeta",
    };

    vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
      searchTerms: JSON.stringify(["engineer"]),
    } as any);
    vi.mocked(registryModule.getExtractorRegistry).mockResolvedValue({
      manifests: new Map(),
      manifestBySource: new Map(),
      availableSources: [],
    } as any);
    vi.mocked(watchlistResults.listHydratedWatchlistSelectedSources).mockResolvedValue([
      acmeSource as any,
      beetaSource as any,
    ]);
    vi.mocked(watchlistStep.discoverWatchlistJobsForPipeline).mockResolvedValue({
      discoveredJobs: [],
      sourceErrors: [],
      selectedSourceCount: 1,
      failedSourceCount: 0,
      searchFilteredCount: 0,
    });

    await runWithRequestContext({ requestId: "test", tenantId: "tenant-a", userId: "user-a" }, () =>
      discoverJobsStep({
        mergedConfig: {
          ...baseConfig,
          sources: [],
        },
        watchlistSelectedSourceIds: ["watchlist-beeta"],
      }),
    );

    expect(watchlistStep.discoverWatchlistJobsForPipeline).toHaveBeenCalledWith({
      selectedSources: [beetaSource],
      searchTerms: ["engineer"],
      shouldCancel: undefined,
    });
  });

  it("drops unknown / cross-tenant watchlist source IDs without calling discovery (#621)", async () => {
    const settingsRepo = await import("@server/repositories/settings");
    const registryModule = await import("@server/extractors/registry");
    const watchlistResults = await import("@server/watchlist/results");
    const watchlistStep = await import("./watchlist-jobs");

    const owned = {
      id: "watchlist-owned",
      catalogSourceId: null,
      label: "Owned",
      careersUrl: "https://owned.example/careers",
      cxsJobsUrl: null,
      sourceType: "workday",
      isCustom: false,
      sortOrder: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
      searchTerms: JSON.stringify(["engineer"]),
    } as any);
    vi.mocked(registryModule.getExtractorRegistry).mockResolvedValue({
      manifests: new Map(),
      manifestBySource: new Map(),
      availableSources: [],
    } as any);
    vi.mocked(watchlistResults.listHydratedWatchlistSelectedSources).mockResolvedValue([
      owned as any,
    ]);

    await runWithRequestContext({ requestId: "test", tenantId: "tenant-a", userId: "user-a" }, () =>
      discoverJobsStep({
        mergedConfig: {
          ...baseConfig,
          sources: [],
        },
        // None of these IDs belong to user-a.
        watchlistSelectedSourceIds: ["other-tenant-id"],
      }),
    );

    // Owned sources were resolved (proves cross-tenant safety re-resolves
    // via the user-scoped listHydratedWatchlistSelectedSources call), but
    // the cross-tenant ID was dropped so the watchlist discovery step is
    // never invoked.
    expect(watchlistResults.listHydratedWatchlistSelectedSources).toHaveBeenCalled();
    expect(watchlistStep.discoverWatchlistJobsForPipeline).not.toHaveBeenCalled();
  });

  it("disables watchlist discovery when explicitly passed an empty list (#621)", async () => {
    const settingsRepo = await import("@server/repositories/settings");
    const registryModule = await import("@server/extractors/registry");
    const watchlistResults = await import("@server/watchlist/results");
    const watchlistStep = await import("./watchlist-jobs");

    vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
      searchTerms: JSON.stringify(["engineer"]),
    } as any);
    vi.mocked(registryModule.getExtractorRegistry).mockResolvedValue({
      manifests: new Map(),
      manifestBySource: new Map(),
      availableSources: [],
    } as any);

    await runWithRequestContext({ requestId: "test", tenantId: "tenant-a", userId: "user-a" }, () =>
      discoverJobsStep({
        mergedConfig: {
          ...baseConfig,
          sources: [],
        },
        watchlistSelectedSourceIds: [],
      }),
    );

    expect(watchlistResults.listHydratedWatchlistSelectedSources).not.toHaveBeenCalled();
    expect(watchlistStep.discoverWatchlistJobsForPipeline).not.toHaveBeenCalled();
  });

  it("drops discovered jobs when employer matches blocked company keywords", async () => {
    const settingsRepo = await import("@server/repositories/settings");
    const registryModule = await import("@server/extractors/registry");

    const jobspyManifest = {
      id: "jobspy",
      displayName: "JobSpy",
      providesSources: ["indeed", "linkedin"],
      run: vi.fn().mockResolvedValue({
        success: true,
        jobs: [
          {
            source: "linkedin",
            title: "Engineer",
            employer: "Acme Staffing",
            jobUrl: "https://example.com/job-1",
          },
          {
            source: "linkedin",
            title: "Engineer II",
            employer: "Contoso",
            jobUrl: "https://example.com/job-2",
          },
        ],
      }),
    };

    vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
      searchTerms: JSON.stringify(["engineer"]),
      blockedCompanyKeywords: JSON.stringify(["recruit", "staffing"]),
    } as any);

    vi.mocked(registryModule.getExtractorRegistry).mockResolvedValue({
      manifests: new Map([["jobspy", jobspyManifest as any]]),
      manifestBySource: new Map([
        ["indeed", jobspyManifest as any],
        ["linkedin", jobspyManifest as any],
      ]),
      availableSources: ["indeed", "linkedin"],
    } as any);

    const result = await discoverJobsStep({
      mergedConfig: {
        ...baseConfig,
        sources: ["linkedin"],
      },
    });

    expect(result.discoveredJobs).toHaveLength(1);
    expect(result.discoveredJobs[0]?.employer).toBe("Contoso");
  });

  it("applies shared city filtering for sources without native city filtering", async () => {
    const settingsRepo = await import("@server/repositories/settings");
    const registryModule = await import("@server/extractors/registry");

    const freehireManifest = {
      id: "freehire",
      displayName: "Freehire",
      providesSources: ["freehire"],
      run: vi.fn().mockResolvedValue({
        success: true,
        jobs: [
          {
            source: "freehire",
            title: "Engineer - Leeds",
            employer: "ACME",
            location: "Leeds, England, UK",
            jobUrl: "https://example.com/free-1",
          },
          {
            source: "freehire",
            title: "Engineer - London",
            employer: "ACME",
            location: "London, England, UK",
            jobUrl: "https://example.com/free-2",
          },
        ],
      }),
    };
    const adzunaManifest = {
      id: "adzuna",
      displayName: "Adzuna",
      providesSources: ["adzuna"],
      run: vi.fn().mockResolvedValue({
        success: true,
        jobs: [
          {
            source: "adzuna",
            title: "Developer - Leeds",
            employer: "Contoso",
            location: "Leeds, England, UK",
            jobUrl: "https://example.com/adz-1",
          },
        ],
      }),
    };

    vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
      searchTerms: JSON.stringify(["engineer"]),
      searchCities: "Leeds",
      jobspyCountryIndeed: "united kingdom",
    } as any);

    vi.mocked(registryModule.getExtractorRegistry).mockResolvedValue({
      manifests: new Map([
        ["freehire", freehireManifest as any],
        ["adzuna", adzunaManifest as any],
      ]),
      manifestBySource: new Map([
        ["freehire", freehireManifest as any],
        ["adzuna", adzunaManifest as any],
      ]),
      availableSources: ["freehire", "adzuna"],
    } as any);

    const result = await discoverJobsStep({
      mergedConfig: {
        ...baseConfig,
        sources: ["freehire", "adzuna"],
      },
    });

    expect(result.discoveredJobs).toHaveLength(2);
    expect(result.discoveredJobs.every((job) => job.location?.includes("Leeds"))).toBe(true);
  });

  it("drops discovered jobs outside the selected country when no cities are set", async () => {
    const settingsRepo = await import("@server/repositories/settings");
    const registryModule = await import("@server/extractors/registry");

    const jobspyManifest = {
      id: "jobspy",
      displayName: "JobSpy",
      providesSources: ["indeed", "linkedin"],
      run: vi.fn().mockResolvedValue({
        success: true,
        jobs: [
          {
            source: "linkedin",
            title: "Engineer - Zagreb",
            employer: "ACME Croatia",
            location: "Zagreb, Croatia",
            jobUrl: "https://example.com/hr-1",
          },
          {
            source: "linkedin",
            title: "Engineer - Bengaluru",
            employer: "ACME India",
            location: "Bengaluru, Karnataka, India",
            jobUrl: "https://example.com/in-1",
          },
          {
            source: "linkedin",
            title: "Engineer - Unknown",
            employer: "Unknown Co",
            location: null,
            jobUrl: "https://example.com/unknown-1",
          },
        ],
      }),
    };

    vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
      searchTerms: JSON.stringify(["engineer"]),
      jobspyCountryIndeed: "croatia",
      searchCities: null,
    } as any);

    vi.mocked(registryModule.getExtractorRegistry).mockResolvedValue({
      manifests: new Map([["jobspy", jobspyManifest as any]]),
      manifestBySource: new Map([
        ["indeed", jobspyManifest as any],
        ["linkedin", jobspyManifest as any],
      ]),
      availableSources: ["indeed", "linkedin"],
    } as any);

    const result = await discoverJobsStep({
      mergedConfig: {
        ...baseConfig,
        sources: ["linkedin"],
      },
    });

    expect(result.discoveredJobs).toHaveLength(1);
    expect(result.discoveredJobs[0]?.location).toBe("Zagreb, Croatia");
  });

  it("keeps jobs that only expose structured location evidence", async () => {
    const settingsRepo = await import("@server/repositories/settings");
    const registryModule = await import("@server/extractors/registry");

    const jobspyManifest = {
      id: "jobspy",
      displayName: "JobSpy",
      providesSources: ["indeed", "linkedin"],
      run: vi.fn().mockResolvedValue({
        success: true,
        jobs: [
          {
            source: "linkedin",
            title: "Engineer - Zagreb",
            employer: "ACME Croatia",
            location: null,
            locationEvidence: {
              location: "Zagreb, Croatia",
              country: "croatia",
            },
            jobUrl: "https://example.com/hr-1",
          },
        ],
      }),
    };

    vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
      searchTerms: JSON.stringify(["engineer"]),
      jobspyCountryIndeed: "croatia",
      searchCities: null,
    } as any);

    vi.mocked(registryModule.getExtractorRegistry).mockResolvedValue({
      manifests: new Map([["jobspy", jobspyManifest as any]]),
      manifestBySource: new Map([
        ["indeed", jobspyManifest as any],
        ["linkedin", jobspyManifest as any],
      ]),
      availableSources: ["indeed", "linkedin"],
    } as any);

    const result = await discoverJobsStep({
      mergedConfig: {
        ...baseConfig,
        sources: ["linkedin"],
      },
    });

    expect(result.discoveredJobs).toHaveLength(1);
    expect(result.discoveredJobs[0]?.locationEvidence).toEqual(
      expect.objectContaining({
        location: "Zagreb, Croatia",
        country: "croatia",
      }),
    );
  });

  it("keeps remote jobs worldwide when scope allows them", async () => {
    const settingsRepo = await import("@server/repositories/settings");
    const registryModule = await import("@server/extractors/registry");

    const jobspyManifest = {
      id: "jobspy",
      displayName: "JobSpy",
      providesSources: ["indeed", "linkedin"],
      run: vi.fn().mockResolvedValue({
        success: true,
        jobs: [
          {
            source: "linkedin",
            title: "Engineer - Zagreb",
            employer: "ACME Croatia",
            location: "Zagreb, Croatia",
            isRemote: false,
            jobUrl: "https://example.com/hr-1",
          },
          {
            source: "linkedin",
            title: "Engineer - Anywhere",
            employer: "Remote Co",
            location: "Bengaluru, Karnataka, India",
            isRemote: true,
            jobUrl: "https://example.com/in-remote-1",
          },
        ],
      }),
    };

    vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
      searchTerms: JSON.stringify(["engineer"]),
      jobspyCountryIndeed: "croatia",
      searchCities: null,
      workplaceTypes: JSON.stringify(["remote", "hybrid"]),
      locationSearchScope: "selected_plus_remote_worldwide",
    } as any);

    vi.mocked(registryModule.getExtractorRegistry).mockResolvedValue({
      manifests: new Map([["jobspy", jobspyManifest as any]]),
      manifestBySource: new Map([
        ["indeed", jobspyManifest as any],
        ["linkedin", jobspyManifest as any],
      ]),
      availableSources: ["indeed", "linkedin"],
    } as any);

    const result = await discoverJobsStep({
      mergedConfig: {
        ...baseConfig,
        sources: ["linkedin"],
      },
    });

    expect(result.discoveredJobs).toHaveLength(2);
    expect(result.discoveredJobs.map((job) => job.jobUrl)).toEqual([
      "https://example.com/hr-1",
      "https://example.com/in-remote-1",
    ]);
  });

  it("keeps country matches when strictness is flexible and city metadata disagrees", async () => {
    const settingsRepo = await import("@server/repositories/settings");
    const registryModule = await import("@server/extractors/registry");

    const jobspyManifest = {
      id: "jobspy",
      displayName: "JobSpy",
      providesSources: ["indeed", "linkedin"],
      run: vi.fn().mockResolvedValue({
        success: true,
        jobs: [
          {
            source: "linkedin",
            title: "Engineer - Split",
            employer: "ACME Croatia",
            location: "Split, Croatia",
            jobUrl: "https://example.com/hr-1",
          },
        ],
      }),
    };

    vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
      searchTerms: JSON.stringify(["engineer"]),
      jobspyCountryIndeed: "croatia",
      searchCities: "Zagreb",
      locationMatchStrictness: "flexible",
    } as any);

    vi.mocked(registryModule.getExtractorRegistry).mockResolvedValue({
      manifests: new Map([["jobspy", jobspyManifest as any]]),
      manifestBySource: new Map([
        ["indeed", jobspyManifest as any],
        ["linkedin", jobspyManifest as any],
      ]),
      availableSources: ["indeed", "linkedin"],
    } as any);

    const result = await discoverJobsStep({
      mergedConfig: {
        ...baseConfig,
        sources: ["linkedin"],
      },
    });

    expect(result.discoveredJobs).toHaveLength(1);
    expect(result.discoveredJobs[0]?.location).toBe("Split, Croatia");
  });

  it("tracks source completion counters across source transitions", async () => {
    const settingsRepo = await import("@server/repositories/settings");
    const jobsRepo = await import("@server/repositories/jobs");
    const registryModule = await import("@server/extractors/registry");

    const jobspyManifest = {
      id: "jobspy",
      displayName: "JobSpy",
      providesSources: ["indeed", "linkedin"],
      run: vi.fn().mockResolvedValue({ success: true, jobs: [] }),
    };
    const freehireManifest = {
      id: "freehire",
      displayName: "Freehire",
      providesSources: ["freehire"],
      run: vi.fn().mockResolvedValue({ success: true, jobs: [] }),
    };
    const hiringcafeManifest = {
      id: "hiringcafe",
      displayName: "Hiring Cafe",
      providesSources: ["hiringcafe"],
      run: vi.fn().mockResolvedValue({ success: true, jobs: [] }),
    };

    vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
      searchTerms: JSON.stringify(["engineer"]),
      jobspyCountryIndeed: "united kingdom",
    } as any);
    vi.mocked(jobsRepo.getAllJobUrls).mockResolvedValue(["https://example.com/existing"]);

    vi.mocked(registryModule.getExtractorRegistry).mockResolvedValue({
      manifests: new Map([
        ["jobspy", jobspyManifest as any],
        ["freehire", freehireManifest as any],
        ["hiringcafe", hiringcafeManifest as any],
      ]),
      manifestBySource: new Map([
        ["indeed", jobspyManifest as any],
        ["linkedin", jobspyManifest as any],
        ["freehire", freehireManifest as any],
        ["hiringcafe", hiringcafeManifest as any],
      ]),
      availableSources: ["indeed", "linkedin", "freehire", "hiringcafe"],
    } as any);

    await discoverJobsStep({
      mergedConfig: {
        ...baseConfig,
        sources: ["linkedin", "freehire", "hiringcafe"],
      },
    });

    const progress = getProgress();
    expect(progress.crawlingSourcesTotal).toBe(3);
    expect(progress.crawlingSourcesCompleted).toBe(3);
    expect(freehireManifest.run).toHaveBeenCalledWith(
      expect.objectContaining({
        getExistingJobUrls: expect.any(Function),
      }),
    );

    const [{ getExistingJobUrls }] = freehireManifest.run.mock.calls[0] as [
      { getExistingJobUrls: () => Promise<string[]> },
    ];
    await expect(getExistingJobUrls()).resolves.toEqual(["https://example.com/existing"]);
  });

  it("delegates container-runtime extractors to remote container runner with safe settings", async () => {
    const settingsRepo = await import("@server/repositories/settings");
    const registryModule = await import("@server/extractors/registry");
    const localRun = vi.fn();
    const jobspyManifest = {
      id: "jobspy",
      displayName: "JobSpy",
      runtime: "container" as const,
      providesSources: ["indeed", "linkedin"],
      run: localRun,
    };
    const remoteRunner = vi.fn().mockResolvedValue({
      success: true,
      jobs: [
        {
          source: "linkedin",
          title: "Backend Engineer",
          employer: "Acme",
          jobUrl: "https://example.com/remote-1",
          location: "London, United Kingdom",
        },
      ],
    });

    vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
      searchTerms: JSON.stringify(["engineer"]),
      jobspyResultsWanted: "20",
      jobspyCountryIndeed: "united kingdom",
      llmApiKey: "secret-llm-key",
      adzunaAppKey: "secret-adzuna-key",
    } as any);
    vi.mocked(registryModule.getExtractorRegistry).mockResolvedValue({
      manifests: new Map([["jobspy", jobspyManifest as any]]),
      manifestBySource: new Map([
        ["indeed", jobspyManifest as any],
        ["linkedin", jobspyManifest as any],
      ]),
      availableSources: ["indeed", "linkedin"],
    } as any);

    setRemoteContainerExtractorRunner(remoteRunner);
    try {
      const result = await discoverJobsStep({
        mergedConfig: { ...baseConfig, sources: ["linkedin"] },
        includeWatchlist: false,
      });

      expect(localRun).not.toHaveBeenCalled();
      expect(remoteRunner).toHaveBeenCalledTimes(1);
      expect(remoteRunner).toHaveBeenCalledWith(
        expect.objectContaining({
          manifestId: "jobspy",
          source: "linkedin",
          selectedSources: ["linkedin"],
          runtime: "container",
          settings: {
            jobspyResultsWanted: "20",
            jobspyCountryIndeed: "united kingdom",
          },
        }),
      );
      expect(result.discoveredJobs).toHaveLength(1);
      expect(result.discoveredJobs[0]?.title).toBe("Backend Engineer");
    } finally {
      setRemoteContainerExtractorRunner(null);
    }
  });

  it("shares one JobSpy scrape between users searching for the same thing at once", async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const run = vi.fn(async (context: ExtractorRuntimeContext) => {
      await gate;
      return { success: true, jobs: [jobFor(context.searchTerms[0] as string)] };
    });
    await setUpJobspy(run, { terms: ["shared"] });
    const searchAs = (tenantId: string) =>
      runWithRequestContext({ tenantId, userId: `user-${tenantId}` }, () =>
        discoverJobsStep({
          mergedConfig: { ...baseConfig, sources: ["linkedin"] },
          includeWatchlist: false,
        }),
      );

    const both = Promise.all([searchAs("tenant-a"), searchAs("tenant-b")]);
    await vi.waitFor(() => expect(scrapeCache.read).toHaveBeenCalledTimes(4));
    await new Promise((resolve) => setTimeout(resolve, 0));
    finish();
    const [first, second] = await both;

    expect(run).toHaveBeenCalledTimes(1);
    expect(first.discoveredJobs).toEqual(second.discoveredJobs);
    expect(first.discoveredJobs[0]).not.toBe(second.discoveredJobs[0]);
    // Each user gets their own entry plus the shared one.
    const keys = scrapeCache.write.mock.calls.map(([input]) => input.scrapeKey as string);
    expect(new Set(keys.map((key) => key.split(":")[0]))).toEqual(
      new Set(["tenant-a", "tenant-b", "*"]),
    );
  });

  it("never reads or writes a shared entry for extractors that are not shareable", async () => {
    const run = vi.fn(async () => ({ success: true, jobs: [jobFor("solo")] }));
    await setUpJobspy(run, { terms: ["solo"], id: "adzuna" });

    await discoverJobsStep({
      mergedConfig: { ...baseConfig, sources: ["linkedin"] },
      includeWatchlist: false,
    });

    const keys = [
      ...scrapeCache.read.mock.calls.map(([key]) => key as string),
      ...scrapeCache.write.mock.calls.map(([input]) => input.scrapeKey as string),
    ];
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.filter((key) => key.startsWith("*:"))).toEqual([]);
  });
});
