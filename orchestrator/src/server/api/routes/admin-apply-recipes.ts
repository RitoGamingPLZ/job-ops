import { notFound } from "@infra/errors";
import { asyncRoute, ok } from "@infra/http";
import { listPromotions, revertPromotion } from "@server/repositories/apply-recipes";
import { type Request, type Response, Router } from "express";

/**
 * Shared apply recipes are global, so reviewing and reverting what was promoted into them is a
 * system-admin action (mounted behind `requireSystemAdminMiddleware`).
 */
export const adminApplyRecipesRouter = Router();

adminApplyRecipesRouter.get(
  "/promotions",
  asyncRoute(async (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    ok(res, listPromotions());
  }),
);

adminApplyRecipesRouter.post(
  "/promotions/:id/revert",
  asyncRoute(async (req: Request, res: Response) => {
    if (!revertPromotion(req.params.id)) throw notFound("Promotion not found");
    ok(res, listPromotions());
  }),
);
