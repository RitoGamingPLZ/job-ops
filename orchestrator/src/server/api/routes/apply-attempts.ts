import { notFound } from "@infra/errors";
import { asyncRoute, ok } from "@infra/http";
import {
  getApplicationPreferences,
  saveApplicationPreferences,
} from "@server/repositories/application-preferences";
import {
  deleteApplicationAnswer,
  listApplicationAnswers,
  saveApplicationAnswers,
} from "@server/repositories/application-answers";
import {
  answerMissingFields,
  approveApplication,
  cancelApplication,
  getLatestApplication,
  readApplicationScreenshot,
  startApplication,
} from "@server/services/apply/attempts";
import { type Request, type Response, Router } from "express";
import { z } from "zod";

export const applyAttemptsRouter = Router();

const CONTROLS = [
  "text",
  "email",
  "tel",
  "url",
  "textarea",
  "select",
  "combobox",
  "radio",
  "checkbox",
  "file",
  "date",
] as const;

const answerInputSchema = z.object({
  questionKey: z.string().regex(/^q:[0-9a-f]{8}$/),
  label: z.string().trim().min(1).max(300),
  control: z.enum(CONTROLS),
  options: z.array(z.string().max(300)).max(120).optional(),
  answer: z.string().trim().max(4000),
  askEveryTime: z.boolean().optional(),
});
const answersBodySchema = z.object({ answers: z.array(answerInputSchema).min(1).max(100) });
const approveBodySchema = z.object({
  edits: z.record(z.string().regex(/^f:[0-9a-f]{8}$/), z.string().max(4000)).optional(),
});

applyAttemptsRouter.post(
  "/jobs/:jobId/attempts",
  asyncRoute(async (req: Request, res: Response) => {
    ok(res, await startApplication(req.params.jobId), 201);
  }),
);

applyAttemptsRouter.get(
  "/jobs/:jobId/attempts/latest",
  asyncRoute(async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    ok(res, getLatestApplication(req.params.jobId));
  }),
);

applyAttemptsRouter.post(
  "/attempts/:id/answers",
  asyncRoute(async (req: Request, res: Response) => {
    const { answers } = answersBodySchema.parse(req.body);
    ok(res, await answerMissingFields(req.params.id, answers));
  }),
);

applyAttemptsRouter.post(
  "/attempts/:id/approve",
  asyncRoute(async (req: Request, res: Response) => {
    const { edits } = approveBodySchema.parse(req.body ?? {});
    ok(res, await approveApplication(req.params.id, edits ?? {}));
  }),
);

applyAttemptsRouter.post(
  "/attempts/:id/cancel",
  asyncRoute(async (req: Request, res: Response) => {
    ok(res, await cancelApplication(req.params.id));
  }),
);

applyAttemptsRouter.get(
  "/attempts/:id/screenshot",
  asyncRoute(async (req: Request, res: Response) => {
    const image = await readApplicationScreenshot(req.params.id);
    if (!image) throw notFound("No screenshot for this application");
    // Contains the person's own details: never cached or shared.
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Type", "image/png");
    res.send(Buffer.from(image));
  }),
);

applyAttemptsRouter.get(
  "/answers",
  asyncRoute(async (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    ok(res, listApplicationAnswers());
  }),
);

applyAttemptsRouter.put(
  "/answers",
  asyncRoute(async (req: Request, res: Response) => {
    saveApplicationAnswers(answersBodySchema.parse(req.body).answers);
    ok(res, listApplicationAnswers());
  }),
);

applyAttemptsRouter.delete(
  "/answers/:questionKey",
  asyncRoute(async (req: Request, res: Response) => {
    deleteApplicationAnswer(req.params.questionKey);
    ok(res, listApplicationAnswers());
  }),
);

applyAttemptsRouter.get(
  "/preferences",
  asyncRoute(async (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    ok(res, getApplicationPreferences());
  }),
);

applyAttemptsRouter.put(
  "/preferences",
  asyncRoute(async (req: Request, res: Response) => {
    ok(res, saveApplicationPreferences(z.object({ alwaysReview: z.boolean() }).parse(req.body)));
  }),
);
