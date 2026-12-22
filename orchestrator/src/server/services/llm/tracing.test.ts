import { logger } from "@infra/logger";
import { runWithRequestContext } from "@infra/request-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LlmService } from "./service";
import {
  recordLlmScore,
  redactForTrace,
  resetLlmTracingForTests,
  setLlmTraceBackgroundKeeper,
} from "./tracing";

const jsonSchema = {
  name: "job_scoring",
  schema: { type: "object" as const, properties: {}, required: [], additionalProperties: false },
};

const PROMPT = "Resume of Sam: sam@example.com, +44 7700 900123, linkedin.com/in/sam";

function call(options: { model?: string } = {}) {
  return new LlmService({ provider: "openai", apiKey: "sk-provider" }).callJson({
    model: options.model ?? "gpt-5.4-mini",
    messages: [{ role: "user", content: PROMPT }],
    jsonSchema,
  });
}

function providerResponse(text = '{"email":"sam@example.com"}') {
  return new Response(
    JSON.stringify({
      output_text: text,
      usage: { input_tokens: 120, output_tokens: 30, input_tokens_details: { cached_tokens: 20 } },
    }),
  );
}

describe("LLM tracing", () => {
  const fetchMock = vi.fn();
  let sends: Promise<unknown>[];
  let langfuseStatus: number;
  let provider: () => Response;

  const langfuseCalls = () =>
    fetchMock.mock.calls.filter(([url]) => String(url).startsWith("https://lf.test"));

  async function sentSpan() {
    await Promise.all(sends);
    const [, init] = langfuseCalls()[0];
    const span = JSON.parse(init.body).resourceSpans[0].scopeSpans[0].spans[0];
    const attributes = Object.fromEntries(
      span.attributes.map((entry: { key: string; value: Record<string, unknown> }) => [
        entry.key,
        entry.value.stringValue ?? entry.value.boolValue,
      ]),
    );
    return { span, attributes, init, body: init.body as string };
  }

  beforeEach(() => {
    resetLlmTracingForTests();
    sends = [];
    langfuseStatus = 200;
    provider = () => providerResponse();
    setLlmTraceBackgroundKeeper((task) => sends.push(task));
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url: string) =>
      url.startsWith("https://lf.test")
        ? new Response("{}", { status: langfuseStatus })
        : provider(),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("LANGFUSE_PUBLIC_KEY", "pk-lf-test");
    vi.stubEnv("LANGFUSE_SECRET_KEY", "sk-lf-test");
    vi.stubEnv("LANGFUSE_BASE_URL", "https://lf.test/");
    vi.stubEnv("LANGFUSE_CAPTURE_CONTENT", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each(["LANGFUSE_PUBLIC_KEY", "LANGFUSE_SECRET_KEY"])(
    "sends nothing without %s",
    async (key) => {
      vi.stubEnv(key, "");

      const result = await call();
      recordLlmScore({ traceId: "abc", name: "quality", value: 1 });

      expect(result).toEqual({ success: true, data: { email: "sam@example.com" } });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(sends).toHaveLength(0);
    },
  );

  it("sends metadata, usage and hashed ids, but no content by default", async () => {
    const result = await runWithRequestContext(
      { requestId: "req-1", tenantId: "tenant-secret", userId: "user-secret" },
      () => call(),
    );
    const { span, attributes, init, body } = await sentSpan();

    expect(langfuseCalls()[0][0]).toBe("https://lf.test/api/public/otel/v1/traces");
    expect(init.headers.authorization).toBe(
      `Basic ${Buffer.from("pk-lf-test:sk-lf-test").toString("base64")}`,
    );
    expect(result.traceId).toBe(span.traceId);
    expect(span.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(span.name).toBe("job_scoring");
    expect(attributes).toMatchObject({
      "langfuse.observation.model.name": "gpt-5.4-mini",
      "langfuse.observation.level": "DEFAULT",
      "langfuse.trace.metadata.success": true,
      "langfuse.trace.metadata.request_id": "req-1",
    });
    expect(JSON.parse(attributes["langfuse.observation.usage_details"] as string)).toEqual({
      input: 100,
      cache_read_input_tokens: 20,
      output: 30,
    });
    expect(attributes["langfuse.user.id"]).toMatch(/^[0-9a-f]{16}$/);
    expect(attributes["langfuse.trace.metadata.tenant"]).toMatch(/^[0-9a-f]{16}$/);
    for (const secret of ["tenant-secret", "user-secret", "Sam", "example.com", "sk-provider"]) {
      expect(body).not.toContain(secret);
    }
  });

  it("redacts captured prompt and completion text", async () => {
    vi.stubEnv("LANGFUSE_CAPTURE_CONTENT", "true");

    await call();
    const { attributes, body } = await sentSpan();

    expect(attributes["langfuse.observation.input"]).toContain("Resume of Sam: [EMAIL], [PHONE]");
    expect(attributes["langfuse.observation.output"]).toBe('{"email":"[EMAIL]"}');
    expect(body).not.toContain("example.com");
    expect(body).not.toContain("900123");
    expect(body).not.toContain("linkedin");
  });

  it("records an error class without the provider's message", async () => {
    provider = () =>
      new Response(JSON.stringify({ error: { message: "bad input sam@example.com" } }), {
        status: 429,
      });

    const result = await call();
    const { attributes, body } = await sentSpan();

    expect(result.success).toBe(false);
    expect(attributes).toMatchObject({
      "langfuse.observation.level": "ERROR",
      "langfuse.observation.status_message": "http_429",
      "langfuse.trace.metadata.success": false,
    });
    expect(body).not.toContain("bad input");
  });

  it("swallows send failures and warns once without the keys", async () => {
    const warn = vi.spyOn(logger, "warn");
    fetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith("https://lf.test")) throw new TypeError("sk-lf-test leaked");
      return provider();
    });

    await expect(call()).resolves.toMatchObject({ success: true });
    await expect(call()).resolves.toMatchObject({ success: true });
    await Promise.all(sends);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("sk-lf-test");
  });

  it("warns on a rejected send", async () => {
    const warn = vi.spyOn(logger, "warn");
    langfuseStatus = 401;

    await call();
    await Promise.all(sends);

    expect(warn).toHaveBeenCalledWith(expect.any(String), {
      path: "/api/public/otel/v1/traces",
      status: 401,
    });
  });

  it("returns without waiting for Langfuse", async () => {
    fetchMock.mockImplementation((url: string) =>
      url.startsWith("https://lf.test") ? new Promise(() => {}) : Promise.resolve(provider()),
    );

    await expect(call()).resolves.toMatchObject({ success: true });
    expect(langfuseCalls()[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  it("records a score with a redacted comment", async () => {
    recordLlmScore({
      traceId: "a".repeat(32),
      name: "quality",
      value: 0.5,
      comment: "ask sam@example.com",
    });
    await Promise.all(sends);

    const [url, init] = langfuseCalls()[0];
    expect(url).toBe("https://lf.test/api/public/scores");
    expect(JSON.parse(init.body)).toEqual([
      expect.objectContaining({
        traceId: "a".repeat(32),
        name: "quality",
        value: 0.5,
        dataType: "NUMERIC",
        comment: "ask [EMAIL]",
      }),
    ]);
  });

  it("redacts contact details, keeps dates, and truncates", () => {
    expect(redactForTrace("(555) 123-4567 https://sam.dev/x www.sam.io sam.dev")).toBe(
      "[PHONE] [URL] [URL] [URL]",
    );
    const dates = "Node.js 2019 - 2023, 2024-01-15, team of 12";
    expect(redactForTrace(dates)).toBe(dates);
    expect(redactForTrace("x".repeat(20), 5)).toBe("xxxxx…(truncated)");
  });
});
