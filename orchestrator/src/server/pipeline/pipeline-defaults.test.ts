import { describe, expect, it } from "vitest";
import { withPipelineDefaults } from "./orchestrator";

describe("withPipelineDefaults", () => {
  it("keeps the default job boards and score when a search leaves them undefined", () => {
    // What an agent's search_jobs call forwards: optional fields it did not set, as undefined.
    const config = withPipelineDefaults({
      topN: 1,
      minSuitabilityScore: undefined,
      sources: undefined,
      runBudget: undefined,
    });

    expect(config.sources).toEqual(["linkedin", "indeed", "freehire"]);
    expect(config.minSuitabilityScore).toBe(50);
    expect(config.topN).toBe(1);
    expect("runBudget" in config).toBe(false);
  });

  it("uses settings that are given, including zero", () => {
    const config = withPipelineDefaults({ sources: ["indeed"], minSuitabilityScore: 0 });

    expect(config.sources).toEqual(["indeed"]);
    expect(config.minSuitabilityScore).toBe(0);
  });
});
