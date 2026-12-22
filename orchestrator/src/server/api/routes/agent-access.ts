/** Agent keys and OAuth consent. Only the person's own session reaches these, never an agent key. */
import { asyncRoute, ok } from "@infra/http";
import { publicOrigin } from "@server/mcp/public-origin";
import {
  approveOauthClient,
  createAgentKey,
  describeOauthClient,
  listAgentKeys,
  revokeAgentKey,
} from "@server/services/agent-access";
import { type Request, type Response, Router } from "express";
import { z } from "zod";

export const agentAccessRouter = Router();

agentAccessRouter.get(
  "/keys",
  asyncRoute(async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    ok(res, { mcpUrl: `${publicOrigin(req)}/mcp`, keys: listAgentKeys() });
  }),
);

agentAccessRouter.post(
  "/keys",
  asyncRoute(async (req: Request, res: Response) => {
    const { name } = z.object({ name: z.string().trim().min(1).max(100) }).parse(req.body);
    res.setHeader("Cache-Control", "no-store");
    ok(res, createAgentKey(name), 201);
  }),
);

agentAccessRouter.delete(
  "/keys/:id",
  asyncRoute(async (req: Request, res: Response) => {
    revokeAgentKey(req.params.id);
    ok(res, { revoked: true });
  }),
);

agentAccessRouter.get(
  "/oauth/client",
  asyncRoute(async (req: Request, res: Response) => {
    const query = z
      .object({ client_id: z.string().max(200), redirect_uri: z.string().max(2000) })
      .parse(req.query);
    ok(res, describeOauthClient(query.client_id, query.redirect_uri));
  }),
);

agentAccessRouter.post(
  "/oauth/approve",
  asyncRoute(async (req: Request, res: Response) => {
    const body = z
      .object({
        clientId: z.string().max(200),
        redirectUri: z.string().max(2000),
        codeChallenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
        state: z.string().max(2000).optional(),
      })
      .parse(req.body);
    ok(res, approveOauthClient(body));
  }),
);
