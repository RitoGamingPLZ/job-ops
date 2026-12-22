import { describe, expect, it } from "vitest";
import {
  coverJobSkills,
  figuresAreGrounded,
  groundedSentences,
  jobMentions,
  relevanceScorer,
} from "./resume-quality";

describe("relevanceScorer", () => {
  it("ignores filler words, folds plurals and counts a repeated word once", () => {
    const score = relevanceScorer("You will work with the team on Python APIs and Node.js.");
    expect(score("Worked with the team on things")).toBe(0);
    expect(score("Designed a Python API in Python")).toBe(2);
    expect(score("Node.js services")).toBe(1);
  });
});

describe("figuresAreGrounded", () => {
  const source = ["Cut build time by 40% for 1,200 users across three teams"];
  it("accepts the source's figures however they are written", () => {
    expect(figuresAreGrounded("Reduced builds 40 percent for 1200 users, 3 teams", source)).toBe(
      true,
    );
    expect(figuresAreGrounded("Made builds faster", source)).toBe(true);
  });
  it("rejects a figure or unit the source never stated", () => {
    expect(figuresAreGrounded("Cut build time by 60%", source)).toBe(false);
    expect(figuresAreGrounded("Served 1,200% more users", source)).toBe(false);
    expect(figuresAreGrounded("Led five teams", source)).toBe(false);
  });
  it("removes only the unsupported sentence", () => {
    expect(groundedSentences("Faster builds. Saved $2m. For 1,200 users.", source)).toBe(
      "Faster builds. For 1,200 users.",
    );
  });
});

describe("job skills", () => {
  const job = "We use C++, Node.js and Go. JavaScript a plus. Ready to go?";
  it("matches whole names only", () => {
    expect(jobMentions(job, "C++")).toBe(true);
    expect(jobMentions(job, "node.js")).toBe(true);
    expect(jobMentions(job, "Java")).toBe(false);
    expect(jobMentions(job, "Go")).toBe(true);
    expect(jobMentions("ready to go", "Go")).toBe(false);
  });
  it("puts the job's skills first, restores omitted ones and respects the limit", () => {
    const owned = ["Rust", "Go", "C++", "Python"];
    expect(coverJobSkills(job, owned, ["Rust", "C++"], null)).toEqual(["C++", "Go", "Rust"]);
    expect(coverJobSkills(job, owned, ["Rust", "C++"], 2)).toEqual(["C++", "Go"]);
  });
});
