import type { ExtractorRunResult, ExtractorRuntimeContext } from "@shared/types";
import { describe, expect, it, vi } from "vitest";

const runJobSpy = vi.hoisted(() => vi.fn(async () => ({ success: true, jobs: [] })));
vi.mock("../../../../extractors/jobspy/src/run", () => ({ runJobSpy }));

import { manifest as jobspy } from "../../../../extractors/jobspy/manifest";
import { pickSafeContainerExtractorSettings } from "../extractors/remote-container-runner";
import { buildSharedTermCacheKey, coalesceScrape, isShareableExtractor } from "./scrape-cache";

const job = {
  source: "indeed" as const,
  title: "Engineer",
  employer: "Acme",
  jobUrl: "https://example.com/1",
};

describe("sharing scrapes between users", () => {
  // The condition for sharing: the answer depends on nothing outside the cache key.
  it("JobSpy reads only settings that are in the key, and no per-user data", async () => {
    const read = new Set<string>();
    const settings = new Proxy({} as Record<string, string>, {
      get: (_target, key) => {
        read.add(String(key));
        return undefined;
      },
    });
    const getExistingJobUrls = vi.fn(async () => []);

    await jobspy.run({
      source: "indeed",
      selectedSources: ["indeed", "linkedin"],
      settings,
      searchTerms: ["engineer"],
      selectedCountry: "canada",
      getExistingJobUrls,
    } as ExtractorRuntimeContext);

    const everything = Object.fromEntries([...read].map((key) => [key, "x"]));
    expect(Object.keys(pickSafeContainerExtractorSettings("jobspy", everything)).sort()).toEqual(
      [...read].sort(),
    );
    expect(getExistingJobUrls).not.toHaveBeenCalled();
  });

  it("shares only allow-listed extractors, keyed on everything that shapes the answer", () => {
    expect(isShareableExtractor("jobspy")).toBe(true);
    for (const id of ["adzuna", "hiringcafe", "freehire", "jobindex"]) {
      expect(isShareableExtractor(id)).toBe(false);
    }
    const input = {
      manifestId: "jobspy",
      sources: ["indeed"],
      term: "Engineer",
      locationIntent: { selectedCountry: "canada" },
      settings: { jobspyResultsWanted: "25" },
    };
    const key = buildSharedTermCacheKey(input);
    expect(buildSharedTermCacheKey({ ...input, term: " engineer " })).toBe(key);
    expect(buildSharedTermCacheKey({ ...input, settings: { jobspyResultsWanted: "50" } })).not.toBe(
      key,
    );
    expect(
      buildSharedTermCacheKey({ ...input, locationIntent: { selectedCountry: "india" } }),
    ).not.toBe(key);
  });

  it("does not hand a failed, partial or empty answer to another search", async () => {
    const answers: ExtractorRunResult[] = [
      { success: false, jobs: [], error: "cancelled" },
      { success: true, jobs: [job], sourceErrors: ["linkedin: blocked"] },
      { success: true, jobs: [] },
    ];
    for (const answer of answers) {
      const own = vi.fn(async () => ({ success: true, jobs: [job] }));
      const [first, second] = await Promise.all([
        coalesceScrape("*:key", async () => answer),
        coalesceScrape("*:key", own),
      ]);
      expect(first).toBe(answer);
      expect(own).toHaveBeenCalledOnce();
      expect(second.jobs).toEqual([job]);
    }
  });
});
