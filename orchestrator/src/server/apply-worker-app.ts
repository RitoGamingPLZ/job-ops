import { notFound } from "@infra/errors";
import { apiErrorHandler, requestContextMiddleware } from "@infra/http";
import { logger } from "@infra/logger";
import { securityHeadersMiddleware } from "@infra/security-headers";
import express from "express";
import { internalApplyRouter } from "./api/routes/internal-apply";

/**
 * Minimal Express app for the Cloudflare apply container. Filling an application is stateless (the
 * caller sends the recipes, the person's values and the LLM connection, and stores the result), so
 * this skips the database, migrations, extractors and schedulers, like the careers-site worker.
 */
export function createApplyWorkerApp() {
  const app = express();
  app.disable("x-powered-by");
  app.use(securityHeadersMiddleware);
  app.use(requestContextMiddleware());

  app.use((req, res, next) => {
    const start = Date.now();
    res.on("finish", () => {
      const level = req.path === "/health" ? "debug" : "info";
      logger[level]("HTTP request completed", {
        method: req.method,
        path: req.path,
        status: res.statusCode,
        durationMs: Date.now() - start,
      });
    });
    next();
  });

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", timestamp: new Date().toISOString() });
  });

  app.use("/internal/apply", internalApplyRouter);

  app.use((req, _res, next) => {
    next(notFound(`Route not found: ${req.method} ${req.path}`));
  });
  app.use(apiErrorHandler);

  return app;
}
