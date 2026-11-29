import { badRequest } from "@infra/errors";
import { asyncRoute, ok } from "@infra/http";
import { getGeminiUsage } from "@server/repositories/gemini-usage";
import { Router } from "express";
import { requireSystemAdminMiddleware } from "../require-admin";

export const geminiUsageRouter = Router();

function usageHandler(scope: "personal" | "global") {
  return asyncRoute(async (req, res) => {
    const days = req.query.days ?? "30";
    if (days !== "7" && days !== "14" && days !== "30" && days !== "90") {
      throw badRequest("days must be 7, 14, 30, or 90");
    }
    res.setHeader("Cache-Control", "no-store");
    ok(res, await getGeminiUsage(scope, Number(days)));
  });
}

geminiUsageRouter.get("/", usageHandler("personal"));
geminiUsageRouter.get("/global", requireSystemAdminMiddleware, usageHandler("global"));
