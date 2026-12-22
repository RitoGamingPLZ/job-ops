import { afterEach, describe, expect, it, vi } from "vitest";

const runJobSpy = vi.hoisted(() => vi.fn());
vi.mock("../../../extractors/jobspy/src/run", () => ({ runJobSpy }));

import { createExtractorWorkerApp } from "./extractor-worker-app";

describe("extractor worker", () => {
  const originalSecret = process.env.INTERNAL_SYNC_SECRET;
  let close: (() => void) | undefined;

  afterEach(() => {
    close?.();
    close = undefined;
    process.env.INTERNAL_SYNC_SECRET = originalSecret;
  });

  const listen = async () => {
    process.env.INTERNAL_SYNC_SECRET = "test-secret";
    const server = createExtractorWorkerApp().listen(0);
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    close = () => server.close();
    const address = server.address() as { port: number };
    return `http://127.0.0.1:${address.port}`;
  };

  const scrape = (base: string, secret: string) =>
    fetch(`${base}/scrape`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-sync-secret": secret },
      body: JSON.stringify({ source: "indeed", params: { searchTerms: ["engineer"] } }),
    });

  it("serves health and runs a scrape only with the internal secret", async () => {
    runJobSpy.mockResolvedValue({ success: true, jobs: [] });
    const base = await listen();

    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect((await scrape(base, "wrong")).status).toBe(401);
    expect(runJobSpy).not.toHaveBeenCalled();

    const response = await scrape(base, "test-secret");
    const body = (await response.json()) as { data: { extractorSucceeded: boolean } };
    expect(body.data.extractorSucceeded).toBe(true);
    expect(runJobSpy).toHaveBeenCalledOnce();
  });
});
