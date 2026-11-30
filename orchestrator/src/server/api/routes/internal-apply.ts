import { badRequest } from "@infra/errors";
import { asyncRoute, ok } from "@infra/http";
import { logger } from "@infra/logger";
import { findApplicationLinks } from "@server/apply/resolve";
import { runApply } from "@server/apply/run-apply";
import { applyResolveRequestSchema, applyRunRequestSchema } from "@server/apply/wire";
import { json, Router } from "express";
import { verifyInternalScrapeSecret } from "./internal-auth";

/**
 * Application forms for deployments whose app server has no browser (Cloudflare Durable Objects).
 * The caller owns every piece of state (recipes, the person's values, the LLM connection); this
 * container drives a fresh browser per request and returns what happened. Nothing is stored here,
 * and values are never logged.
 */
const FILL_TIMEOUT_MS = 170_000;
const SUBMIT_TIMEOUT_MS = 120_000;
const RESOLVE_TIMEOUT_MS = 40_000;

export const internalApplyRouter = Router();
// Request bodies carry the resume as base64, so the limit is larger than other internal routes.
internalApplyRouter.use(verifyInternalScrapeSecret, json({ limit: "24mb" }));

internalApplyRouter.post(
  "/run",
  asyncRoute(async (req, res) => {
    const parsed = applyRunRequestSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Invalid apply request.");
    const request = parsed.data;
    try {
      const response = await runApply(request, {
        signal: AbortSignal.timeout(request.mode === "fill" ? FILL_TIMEOUT_MS : SUBMIT_TIMEOUT_MS),
      });
      ok(res, { kind: "ok", response });
    } catch (error) {
      // Bounded text only: never page content, field values or the request body.
      logger.warn("Apply run failed in the apply container", {
        mode: request.mode,
        platform: request.platform,
        reason: error instanceof Error ? error.name : "unknown",
      });
      ok(res, { kind: "failed", message: "The application form could not be processed." });
    }
  }),
);

internalApplyRouter.post(
  "/resolve",
  asyncRoute(async (req, res) => {
    const parsed = applyResolveRequestSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Invalid apply link request.");
    try {
      const links = await findApplicationLinks(
        parsed.data.url,
        AbortSignal.timeout(RESOLVE_TIMEOUT_MS),
        parsed.data.jobTitle,
      );
      ok(res, { kind: "links", links });
    } catch {
      ok(res, { kind: "failed" });
    }
  }),
);
