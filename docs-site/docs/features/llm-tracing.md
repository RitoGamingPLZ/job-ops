---
id: llm-tracing
title: LLM Tracing with Langfuse
description: Optionally send one trace per LLM call to Langfuse to monitor and improve prompt quality.
sidebar_position: 16
---

## What it is

An optional, server-level integration that records each LLM call the app server makes as a trace in [Langfuse](https://langfuse.com). It is off unless both Langfuse keys are set.

Each trace contains:

- A stable name for the prompt, such as the name of its JSON schema (`design_resume_import` for resume file import)
- Provider and model
- Latency
- Success, or an error class such as `http_429`, `timeout` or `invalid_response`
- Token usage, when the provider reports it (CLI providers and Codex do not)
- Request, pipeline run and job ids
- The user and tenant as keyed hashes, never the ids themselves

## Why it exists

To see which prompts fail, run slowly or use many tokens, and to compare their output over time.

## How to use it

1. Create a project in Langfuse and copy its public and secret keys.
2. Set the variables on the app server:

```bash
LANGFUSE_PUBLIC_KEY=pk-lf-...
LANGFUSE_SECRET_KEY=sk-lf-...
# Optional. Defaults to https://cloud.langfuse.com (EU region).
LANGFUSE_BASE_URL=https://us.cloud.langfuse.com
```

On Cloudflare, add the keys with `wrangler secret put LANGFUSE_PUBLIC_KEY` and `wrangler secret put LANGFUSE_SECRET_KEY`.

3. Restart or redeploy, then run any AI feature. The trace appears in Langfuse.

JobOps sends to the OpenTelemetry endpoint (`/api/public/otel/v1/traces`) and the scores endpoint (`/api/public/scores`). A self-hosted Langfuse must be recent enough to provide both.

### Prompt and completion text

Prompts contain resumes, so no prompt or completion text is sent by default. To send it:

```bash
LANGFUSE_CAPTURE_CONTENT=true
```

Emails, phone numbers and URLs are replaced with placeholders, and each message is cut at 8,000 characters (20 messages at most). Attached images and files sent as-is are not included.

This is not anonymisation: names, postal addresses, employers and work history are still sent. Turn it on only if your Langfuse project may hold that data.

### Scores

Server code can attach a quality signal to a traced call:

```ts
const result = await llm.callJson(options);
recordLlmScore({ traceId: result.traceId, name: "accepted", value: 1, comment: "Kept as written" });
```

String values and comments are redacted and cut at 500 characters, whatever the content capture setting. No feature records scores yet.

### Limits

- Only the app server's own calls are traced. The stateless container workers (careers-site crawling and learning, and apply runs on Cloudflare) do not get the Langfuse keys, so calls made there do not appear.
- Sending never delays or fails an LLM call. Each send times out after 5 seconds and is not retried.

## Common problems

### No traces appear

Check that both keys are set on the app server and that `LANGFUSE_BASE_URL` matches the region of your project. The server logs `Langfuse tracing send failed` once per process with the HTTP status; `401` means the keys or region are wrong.

### Token usage is missing

The provider did not report it.

## Related pages

- [Settings](/docs/features/settings)
- [Ghostwriter](/docs/features/ghostwriter)
