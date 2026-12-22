import { notFound } from "@infra/errors";
import { apiErrorHandler, requestContextMiddleware } from "@infra/http";
import { securityHeadersMiddleware } from "@infra/security-headers";
import express from "express";
import { internalScrapeRouter } from "./api/routes/internal-scrape";

/**
 * Minimal Express app for the Cloudflare scraper containers (`POST /scrape`). A scrape is
 * stateless and the caller sends its parameters, so this skips the database, migrations and
 * schedulers: it fits a small instance and is ready quickly. Extractor manifests are discovered
 * from disk, as in the full server.
 */
export function createExtractorWorkerApp() {
  const app = express();
  app.disable("x-powered-by");
  app.use(securityHeadersMiddleware);
  app.use(requestContextMiddleware());

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", timestamp: new Date().toISOString() });
  });

  app.post("/scrape", express.json({ limit: "2mb" }), (req, res, next) => {
    req.url = "/run";
    internalScrapeRouter(req, res, next);
  });

  app.use((req, _res, next) => {
    next(notFound(`Route not found: ${req.method} ${req.path}`));
  });
  app.use(apiErrorHandler);

  return app;
}
