import { EventEmitter } from "node:events";
import { writeFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";

const outputs: string[] = [];

vi.mock("browser-utils", () => ({ subscribeChildProcessLines: () => () => {} }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  // Stands in for scrape_jobs.py: each call writes one posting naming its own settings.
  spawn: (_command: string, _args: string[], options: { env: Record<string, string> }) => {
    const child = new EventEmitter();
    const path = options.env.JOBSPY_OUTPUT_JSON;
    const wanted = options.env.JOBSPY_RESULTS_WANTED;
    outputs.push(path);
    setTimeout(
      async () => {
        await writeFile(
          path,
          JSON.stringify([{ site: "indeed", job_url: `https://example.com/${wanted}` }]),
        );
        child.emit("close", 0);
      },
      wanted === "1" ? 5 : 20,
    );
    return child;
  },
}));

import { runJobSpy } from "../src/run";

describe("JobSpy concurrent searches", () => {
  it("never shares output files between searches for the same term and location", async () => {
    const search = (resultsWanted: number) =>
      runJobSpy({ searchTerms: ["engineer"], locations: ["Toronto"], resultsWanted });

    const [first, second] = await Promise.all([search(1), search(2)]);

    expect(new Set(outputs).size).toBe(2);
    expect(first.jobs.map((job) => job.jobUrl)).toEqual(["https://example.com/1"]);
    expect(second.jobs.map((job) => job.jobUrl)).toEqual(["https://example.com/2"]);
  });
});
