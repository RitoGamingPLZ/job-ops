import { describe, expect, it } from "vitest";
import {
  CAREERS_TASK_MAX_ATTEMPTS,
  maxActiveCareersTasks,
  reclaimDecision,
  scanCooldownMs,
} from "./task-policy";

const HOUR = 60 * 60_000;

describe("scan cooldown", () => {
  it("backs off after a failure even when the user asks for a repair", () => {
    expect(scanCooldownMs("failed", false)).toBe(30 * 60_000);
    expect(scanCooldownMs("failed", true)).toBe(30 * 60_000);
  });

  it("always allows another scan when the browser was unreachable", () => {
    expect(scanCooldownMs("unavailable", false)).toBe(0);
    expect(scanCooldownMs("unavailable", true)).toBe(0);
  });

  it("keeps a settled answer for six hours unless the user asks for a repair", () => {
    for (const outcome of ["found", "none", "blocked"] as const) {
      expect(scanCooldownMs(outcome, false)).toBe(6 * HOUR);
      expect(scanCooldownMs(outcome, true)).toBe(0);
    }
  });
});

describe("reclaiming a task whose lease expired", () => {
  const base = { attempts: 1, maxAttempts: CAREERS_TASK_MAX_ATTEMPTS, submitStartedAt: null };

  it("retries until attempts run out", () => {
    expect(reclaimDecision(base)).toBe("retry");
    expect(reclaimDecision({ ...base, attempts: CAREERS_TASK_MAX_ATTEMPTS })).toBe("fail");
  });

  it("never retries a task that passed its checkpoint, even with attempts left", () => {
    expect(reclaimDecision({ ...base, submitStartedAt: 1 })).toBe("unverified");
    expect(reclaimDecision({ ...base, attempts: 99, submitStartedAt: 1 })).toBe("unverified");
  });

  it("treats a missing checkpoint column like no checkpoint", () => {
    expect(reclaimDecision({ ...base, submitStartedAt: undefined })).toBe("retry");
  });
});

describe("concurrency", () => {
  it("allows fewer scans than crawls", () => {
    expect(maxActiveCareersTasks("scan")).toBeLessThan(maxActiveCareersTasks("crawl"));
  });
});
