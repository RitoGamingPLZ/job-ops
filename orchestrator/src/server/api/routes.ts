/**
 * API routes for the orchestrator.
 */

import { notFound } from "@infra/errors";
import { fail } from "@infra/http";
import { featureFlags } from "@shared/feature-flags";
import { Router } from "express";
import {
  heavyActionLimiter,
  invitationLimiter,
  loginAccountLimiter,
  loginIpLimiter,
  outboundFetchLimiter,
  pipelineRunLimiter,
  signupIpLimiter,
  validationLimiter,
} from "./rate-limits";
import {
  requireAnyPermissionMiddleware,
  requirePermissionMiddleware,
  requireSystemAdminMiddleware,
} from "./require-admin";
import { adminApplyRecipesRouter } from "./routes/admin-apply-recipes";
import { agentAccessRouter } from "./routes/agent-access";
import { appStatusRouter } from "./routes/app-status";
import { applyAttemptsRouter } from "./routes/apply-attempts";
import { authRouter } from "./routes/auth";
import { authSsoRouter } from "./routes/auth-sso";
import { backupRouter } from "./routes/backup";
import { billingRouter } from "./routes/billing";
import { coworkRouter } from "./routes/cowork";
import { databaseRouter } from "./routes/database";
import { demoRouter } from "./routes/demo";
import { designResumeRouter } from "./routes/design-resume";
import { extractorHealthRouter } from "./routes/extractor-health";
import { geminiUsageRouter } from "./routes/gemini-usage";
import { ghostwriterRouter } from "./routes/ghostwriter";
import { internalD1SyncRouter } from "./routes/internal-d1-sync";
import { internalScrapeRouter } from "./routes/internal-scrape";
import { jobsRouter } from "./routes/jobs";
import { manualJobsRouter } from "./routes/manual-jobs";
import { onboardingRouter } from "./routes/onboarding";
import { pipelineRouter } from "./routes/pipeline";
import { postApplicationProvidersRouter } from "./routes/post-application-providers";
import { postApplicationReviewRouter } from "./routes/post-application-review";
import { profileRouter } from "./routes/profile";
import { settingsRouter } from "./routes/settings";
import { watchlistRouter } from "./routes/watchlist";
import { watchlistAutofilterRouter } from "./routes/watchlist-autofilter";
import { webhookRouter } from "./routes/webhook";
import { workspacesRouter } from "./routes/workspaces";

export const apiRouter = Router();

apiRouter.use("/auth/login", loginIpLimiter, loginAccountLimiter);
apiRouter.use("/auth/invitations", invitationLimiter);
apiRouter.use("/auth/signup", signupIpLimiter);
apiRouter.use(
  "/pipeline/run",
  requirePermissionMiddleware("jobs"),
  requirePermissionMiddleware("pipeline"),
  pipelineRunLimiter,
);
apiRouter.use("/pipeline", requireAnyPermissionMiddleware("jobs", "inProgress"));
apiRouter.use(
  "/manual-jobs/fetch",
  requirePermissionMiddleware("jobs"),
  requirePermissionMiddleware("urlImport"),
);
apiRouter.use("/manual-jobs", requirePermissionMiddleware("jobs"), outboundFetchLimiter);
apiRouter.use("/watchlist", requirePermissionMiddleware("watchlist"), outboundFetchLimiter);
apiRouter.use("/jobs/actions", heavyActionLimiter);
apiRouter.use("/apply", requirePermissionMiddleware("jobs"), heavyActionLimiter);
apiRouter.use(
  "/jobs/:id/chat",
  requireAnyPermissionMiddleware("jobs", "inProgress", "resumes"),
  heavyActionLimiter,
);
apiRouter.use("/design-resume", requirePermissionMiddleware("resumes"), heavyActionLimiter);
apiRouter.use("/settings/llm-models", validationLimiter);
apiRouter.use("/app", appStatusRouter);
apiRouter.use("/agents", agentAccessRouter);
apiRouter.use("/billing", billingRouter);
apiRouter.use("/jobs", jobsRouter);
apiRouter.use("/apply", applyAttemptsRouter);
apiRouter.use("/admin/apply-recipes", requireSystemAdminMiddleware, adminApplyRecipesRouter);
apiRouter.use("/jobs/:id/chat", ghostwriterRouter);
apiRouter.use("/demo", demoRouter);
apiRouter.use("/settings", settingsRouter);
apiRouter.use("/settings/gemini-usage", geminiUsageRouter);
apiRouter.use("/pipeline", pipelineRouter);
// Email sorting is switched off for everyone; see featureFlags.emailSorting.
apiRouter.use("/post-application", (_req, res, next) => {
  if (featureFlags.emailSorting) next();
  else fail(res, notFound("Email sorting is turned off."));
});
apiRouter.use("/post-application", requirePermissionMiddleware("emailTracking"));
apiRouter.use("/post-application", postApplicationProvidersRouter);
apiRouter.use("/post-application", postApplicationReviewRouter);
apiRouter.use("/manual-jobs", manualJobsRouter);
apiRouter.use("/webhook", webhookRouter);
apiRouter.use("/internal/d1-sync", internalD1SyncRouter);
apiRouter.use("/internal/scrape", internalScrapeRouter);
apiRouter.use("/profile", profileRouter);
apiRouter.use("/database", databaseRouter);
apiRouter.use("/design-resume", designResumeRouter);
apiRouter.use("/onboarding", onboardingRouter);
apiRouter.use("/backups", backupRouter);
apiRouter.use("/workspaces", workspacesRouter);
apiRouter.use("/auth/sso", authSsoRouter);
apiRouter.use("/auth", authRouter);
apiRouter.use("/watchlist", watchlistRouter);
apiRouter.use("/watchlist", watchlistAutofilterRouter);
apiRouter.use("/", extractorHealthRouter);

apiRouter.use(coworkRouter);
