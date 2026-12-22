/**
 * Optional Langfuse tracing of LLM calls, over plain `fetch` so it runs in both Node and workerd.
 *
 * Off unless LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY are set. Traces go to Langfuse's
 * OpenTelemetry endpoint (OTLP/HTTP JSON) and scores to `/api/public/scores`; the older
 * `/api/public/ingestion` API has been removed from Langfuse Cloud.
 *
 * Tracing never delays or fails a call: sends are not awaited, are bounded by a timeout, and
 * errors are swallowed after one warning.
 */

import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { logger } from "@infra/logger";
import { getRequestContext } from "@infra/request-context";
import { asRecord } from "@shared/utils/type-conversion";
import { getLlmMessageText, type LlmMessage, type LlmResponse } from "./types";

const DEFAULT_BASE_URL = "https://cloud.langfuse.com";
const SEND_TIMEOUT_MS = 5_000;
const MAX_MESSAGE_CHARS = 8_000;
const MAX_MESSAGES = 20;
const MAX_COMMENT_CHARS = 500;

interface LangfuseConfig {
  publicKey: string;
  secretKey: string;
  baseUrl: string;
}

export interface LlmTraceMeta {
  /** Stable name of this use of the model, e.g. the JSON schema name. */
  name: string;
  provider: string;
  model: string;
  jobId?: string;
  signal?: AbortSignal;
  /** Only read when content capture is switched on. */
  messages: LlmMessage[];
}

export interface LlmTraceObserver {
  /** A parsed provider response, read for token usage only. */
  response(payload: unknown): void;
  /** The completion text, kept only when content capture is switched on. */
  output(text: string): void;
}

type BackgroundKeeper = (task: Promise<unknown>) => void;

let keepAlive: BackgroundKeeper | null = null;
let warned = false;

/** Lets a Durable Object hold itself open until a send finishes (`ctx.waitUntil`). */
export function setLlmTraceBackgroundKeeper(keeper: BackgroundKeeper | null): void {
  keepAlive = keeper;
}

export function resetLlmTracingForTests(): void {
  keepAlive = null;
  warned = false;
}

/**
 * Runs one LLM call and traces it. When tracing is on, the returned result carries the
 * `traceId` that {@link recordLlmScore} takes.
 */
export async function traceLlmCall<T>(
  meta: LlmTraceMeta,
  run: (observer: LlmTraceObserver | undefined) => Promise<LlmResponse<T>>,
): Promise<LlmResponse<T>> {
  const config = readConfig();
  if (!config) return run(undefined);

  const traceId = randomBytes(16).toString("hex");
  const startedAt = Date.now();
  const usage: Record<string, number> = {};
  let outputText: string | undefined;
  const observer: LlmTraceObserver = {
    response: (payload) => addUsage(usage, payload),
    output: (text) => {
      outputText = text;
    },
  };
  const finish = (error: string | null) =>
    sendTrace(config, { meta, traceId, startedAt, usage, outputText, error });

  try {
    const result = await run(observer);
    finish(result.success ? null : classifyError(result.error, meta.signal));
    return { ...result, traceId };
  } catch (error) {
    finish(classifyError(error instanceof Error ? error.message : "", meta.signal));
    throw error;
  }
}

/**
 * Attaches a quality signal to a traced call. A no-op when tracing is off or the call was not
 * traced. The comment and any string value are redacted and truncated before they are sent.
 */
export function recordLlmScore(score: {
  traceId: string | undefined;
  name: string;
  value: number | string;
  comment?: string;
}): void {
  const config = readConfig();
  if (!config || !score.traceId) return;

  const { traceId, name, value, comment } = score;
  send(config, "/api/public/scores", () => [
    {
      id: randomUUID(),
      traceId,
      name,
      value: typeof value === "string" ? redactForTrace(value, MAX_COMMENT_CHARS) : value,
      dataType: typeof value === "string" ? "CATEGORICAL" : "NUMERIC",
      ...(comment ? { comment: redactForTrace(comment, MAX_COMMENT_CHARS) } : {}),
    },
  ]);
}

/** Removes emails, URLs and phone numbers, then truncates. Names and addresses remain. */
export function redactForTrace(text: string, maxChars = MAX_MESSAGE_CHARS): string {
  // Bound the regex work, with slack so a value cut at the limit is still recognised.
  const redacted = text
    .slice(0, maxChars + 500)
    .replace(
      /[\p{L}\p{N}._%+-]{1,64}@[\p{L}\p{N}-]{1,63}(?:\.[\p{L}\p{N}-]{1,63}){1,8}/gu,
      "[EMAIL]",
    )
    .replace(/\b(?:https?:\/\/|mailto:|tel:|www\.)[^\s<>"')\]]+/gi, "[URL]")
    // Bare links as resumes write them: linkedin.com/in/name, name.dev
    .replace(
      /\b(?:[a-z0-9-]{1,63}\.){1,8}(?:[a-z]{2,24}\/[^\s<>"')\]]*|(?:com|org|net|io|dev|co|uk|ai|app|me|info|xyz|tech|site)\b)/gi,
      "[URL]",
    )
    .replace(/(?<![\p{L}\p{N}])\+?\(?\d[\d \t().-]{5,22}\d(?![\p{L}\p{N}])/gu, (match) => {
      const digits = match.replace(/\D/g, "").length;
      // Leave year ranges and ISO dates alone.
      const isDate = /^\(?(?:19|20)\d\d(?:[ .-]{1,3}(?:\d\d[ .-]{1,3})?(?:19|20)?\d\d)\)?$/.test(
        match,
      );
      return digits >= 7 && digits <= 15 && !isDate ? "[PHONE]" : match;
    });
  return redacted.length > maxChars ? `${redacted.slice(0, maxChars)}…(truncated)` : redacted;
}

function readConfig(): LangfuseConfig | null {
  const publicKey = process.env.LANGFUSE_PUBLIC_KEY?.trim();
  const secretKey = process.env.LANGFUSE_SECRET_KEY?.trim();
  if (!publicKey || !secretKey) return null;
  const baseUrl = process.env.LANGFUSE_BASE_URL?.trim() || DEFAULT_BASE_URL;
  return { publicKey, secretKey, baseUrl: baseUrl.replace(/\/+$/, "") };
}

/** A keyed hash, so Langfuse can group by account without learning which account it is. */
function opaqueId(config: LangfuseConfig, id: string | undefined): string | undefined {
  if (!id) return undefined;
  return createHmac("sha256", config.secretKey).update(id).digest("hex").slice(0, 16);
}

/** A fixed vocabulary: error messages can quote the provider, and so the prompt. */
function classifyError(message: string, signal?: AbortSignal): string {
  const status = /LLM API error: (\d{3})|returned (\d{3})/.exec(message);
  if (status) return `http_${status[1] ?? status[2]}`;
  if (/tim(?:ed? ?)?out/i.test(message)) return "timeout";
  if (signal?.aborted || /abort|cancel/i.test(message)) return "aborted";
  if (/empty (?:content|response)|no content/i.test(message)) return "empty_response";
  if (/parse|json/i.test(message)) return "invalid_response";
  if (/fetch failed|network|ECONN|ENOTFOUND|EAI_AGAIN/i.test(message)) return "network";
  if (/provider modes failed/i.test(message)) return "unsupported_mode";
  return "provider_error";
}

/** Adds one response's token counts, so retries that were billed are counted too. */
function addUsage(total: Record<string, number>, payload: unknown): void {
  const root = asRecord(payload);
  const usage = asRecord(root?.usage);
  const gemini = asRecord(root?.usageMetadata);
  const count = (value: unknown) => (typeof value === "number" && value > 0 ? value : 0);
  const add = (key: string, value: number) => {
    if (value > 0) total[key] = (total[key] ?? 0) + value;
  };

  if (gemini) {
    const cached = count(gemini.cachedContentTokenCount);
    add("input", count(gemini.promptTokenCount) - cached);
    add("cache_read_input_tokens", cached);
    add("output", count(gemini.candidatesTokenCount) + count(gemini.thoughtsTokenCount));
    return;
  }

  // Ollama's native shape reports counts at the top level.
  if (!usage) {
    add("input", count(root?.prompt_eval_count));
    add("output", count(root?.eval_count));
    return;
  }

  // OpenAI-style input counts include cached tokens; Anthropic's do not.
  const cachedWithin = count(
    (asRecord(usage.input_tokens_details) ?? asRecord(usage.prompt_tokens_details))?.cached_tokens,
  );
  add("input", count(usage.input_tokens ?? usage.prompt_tokens) - cachedWithin);
  add("cache_read_input_tokens", cachedWithin + count(usage.cache_read_input_tokens));
  add("cache_creation_input_tokens", count(usage.cache_creation_input_tokens));
  add("output", count(usage.output_tokens ?? usage.completion_tokens));
}

function sendTrace(
  config: LangfuseConfig,
  trace: {
    meta: LlmTraceMeta;
    traceId: string;
    startedAt: number;
    usage: Record<string, number>;
    outputText: string | undefined;
    error: string | null;
  },
): void {
  const { meta, usage, outputText, error } = trace;
  const endedAt = Date.now();
  // Read now: the request context belongs to this call.
  const context = getRequestContext();

  send(config, "/api/public/otel/v1/traces", () => {
    const captureContent = process.env.LANGFUSE_CAPTURE_CONTENT?.trim().toLowerCase() === "true";
    const attributes: Record<string, string | boolean | undefined> = {
      "langfuse.trace.name": meta.name,
      "langfuse.observation.type": "generation",
      "langfuse.observation.model.name": meta.model,
      "langfuse.observation.level": error ? "ERROR" : "DEFAULT",
      "langfuse.observation.status_message": error ?? undefined,
      "langfuse.observation.usage_details": Object.keys(usage).length
        ? JSON.stringify(usage)
        : undefined,
      "langfuse.user.id": opaqueId(config, context?.userId),
      "langfuse.trace.metadata.tenant": opaqueId(config, context?.tenantId),
      "langfuse.trace.metadata.provider": meta.provider,
      "langfuse.trace.metadata.success": !error,
      "langfuse.trace.metadata.error_class": error ?? undefined,
      "langfuse.trace.metadata.request_id": context?.requestId,
      "langfuse.trace.metadata.pipeline_run_id": context?.pipelineRunId,
      "langfuse.trace.metadata.job_id": meta.jobId ?? context?.jobId,
      "langfuse.observation.input": captureContent
        ? JSON.stringify(
            meta.messages.slice(0, MAX_MESSAGES).map((message) => ({
              role: message.role,
              content: redactForTrace(getLlmMessageText(message.content)),
            })),
          )
        : undefined,
      "langfuse.observation.output":
        captureContent && outputText ? redactForTrace(outputText) : undefined,
    };

    return {
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: "service.name", value: { stringValue: "job-ops" } }],
          },
          scopeSpans: [
            {
              scope: { name: "job-ops.llm" },
              spans: [
                {
                  traceId: trace.traceId,
                  spanId: randomBytes(8).toString("hex"),
                  name: meta.name,
                  kind: 3, // client
                  startTimeUnixNano: `${trace.startedAt}000000`,
                  endTimeUnixNano: `${endedAt}000000`,
                  attributes: Object.entries(attributes)
                    .filter(([, value]) => value !== undefined)
                    .map(([key, value]) => ({
                      key,
                      value:
                        typeof value === "boolean" ? { boolValue: value } : { stringValue: value },
                    })),
                  status: { code: error ? 2 : 1 },
                },
              ],
            },
          ],
        },
      ],
    };
  });
}

function send(config: LangfuseConfig, path: string, buildBody: () => unknown): void {
  const task = (async () => {
    const response = await fetch(`${config.baseUrl}${path}`, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${config.publicKey}:${config.secretKey}`).toString("base64")}`,
        "content-type": "application/json",
        "x-langfuse-ingestion-version": "4",
      },
      body: JSON.stringify(buildBody()),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    await response.body?.cancel();
    // 207 is how the scores endpoint reports rejected items.
    if (!response.ok || response.status === 207) {
      warnOnce({ path, status: response.status });
    }
  })().catch((error: unknown) => {
    // The name only: a fetch error message can include the configured URL.
    warnOnce({ path, error: error instanceof Error ? error.name : "unknown" });
  });

  try {
    keepAlive?.(task);
  } catch {
    // The send is already running; losing the keep-alive only risks this one trace.
  }
}

function warnOnce(details: { path: string; status?: number; error?: string }): void {
  if (warned) return;
  warned = true;
  logger.warn("Langfuse tracing send failed; further failures are not logged", details);
}
