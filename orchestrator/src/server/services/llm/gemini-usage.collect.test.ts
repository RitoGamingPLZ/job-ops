import { describe, expect, it, vi } from "vitest";

const insertGeminiUsage = vi.fn();
vi.mock("@server/repositories/gemini-usage", () => ({ insertGeminiUsage }));

describe("collecting Gemini usage for a stateless worker", () => {
  it("keeps only token metadata and records nothing itself", async () => {
    const { collectGeminiResponses, recordGeminiResponse } = await import("./gemini-usage");
    const { result, responses } = await collectGeminiResponses(async () => {
      await recordGeminiResponse({
        model: "gemini-3-flash-preview",
        baseUrl: "https://generativelanguage.googleapis.com",
        payload: {
          modelVersion: "gemini-3-flash-preview",
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
          candidates: [{ content: { parts: [{ text: "a private answer" }] } }],
        },
      });
      return "done";
    });
    expect(result).toBe("done");
    expect(responses).toEqual([
      {
        model: "gemini-3-flash-preview",
        baseUrl: "https://generativelanguage.googleapis.com",
        payload: {
          modelVersion: "gemini-3-flash-preview",
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
        },
      },
    ]);
    expect(JSON.stringify(responses)).not.toContain("private answer");
    expect(insertGeminiUsage).not.toHaveBeenCalled();
  });

  it("keeps concurrent runs apart", async () => {
    const { collectGeminiResponses, recordGeminiResponse } = await import("./gemini-usage");
    const run = (model: string) =>
      collectGeminiResponses(async () => {
        await new Promise((resolve) => setTimeout(resolve, model === "a" ? 10 : 0));
        await recordGeminiResponse({ model, baseUrl: "https://example.com", payload: {} });
      });
    const [a, b] = await Promise.all([run("a"), run("b")]);
    expect(a.responses.map((item) => item.model)).toEqual(["a"]);
    expect(b.responses.map((item) => item.model)).toEqual(["b"]);
  });
});
