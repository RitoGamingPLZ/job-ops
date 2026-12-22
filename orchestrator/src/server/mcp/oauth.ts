/**
 * The public half of OAuth: discovery, app registration and token exchange. Consent happens in the
 * web app (`/oauth/authorize`) with the person's own session.
 */
import { asyncRoute } from "@infra/http";
import { clientIp, createRateLimiter } from "@infra/rate-limit";
import {
  exchangeOauthCode,
  refreshOauthToken,
  registerOauthClient,
} from "@server/services/agent-access";
import express, { type Request, type Response, Router } from "express";
import { z } from "zod";
import { publicOrigin } from "./public-origin";

export const oauthRouter = Router();

const byAddress = (name: string, max: number) =>
  createRateLimiter({
    name,
    windowMs: 10 * 60_000,
    max,
    methods: ["POST"],
    key: (req) => `ip:${clientIp(req)}`,
  });
// Token requests for every user of an AI platform come from its few addresses, hourly each.
// Codes and refresh tokens are 256-bit, so this only has to stop floods.
const registerLimiter = byAddress("oauth-register", 30);
const tokenLimiter = byAddress("oauth-token", 3_000);

oauthRouter.get(/^\/\.well-known\/oauth-protected-resource(\/mcp)?$/, (req, res) => {
  const origin = publicOrigin(req);
  res.json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
});

oauthRouter.get(/^\/\.well-known\/oauth-authorization-server(\/mcp)?$/, (req, res) => {
  const origin = publicOrigin(req);
  res.json({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
  });
});

const registration = z.object({
  client_name: z.string().trim().max(200).optional(),
  redirect_uris: z.array(z.string().max(2000)).min(1).max(10),
});

/** OAuth has its own error shape, not the API envelope. */
const oauthError = (res: Response, error: string, description: string): void => {
  res.status(400).json({ error, error_description: description });
};

oauthRouter.post(
  "/oauth/register",
  registerLimiter,
  express.json({ limit: "20kb" }),
  asyncRoute(async (req: Request, res: Response) => {
    const parsed = registration.safeParse(req.body);
    if (!parsed.success)
      return oauthError(res, "invalid_client_metadata", "redirect_uris required");
    const name = parsed.data.client_name || "AI app";
    const { clientId } = registerOauthClient(name, parsed.data.redirect_uris);
    res.status(201).json({
      client_id: clientId,
      client_name: name,
      redirect_uris: parsed.data.redirect_uris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
  }),
);

const tokenRequest = z.discriminatedUnion("grant_type", [
  z.object({
    grant_type: z.literal("authorization_code"),
    code: z.string().max(200),
    client_id: z.string().max(200),
    redirect_uri: z.string().max(2000),
    code_verifier: z.string().min(43).max(128),
  }),
  z.object({
    grant_type: z.literal("refresh_token"),
    refresh_token: z.string().max(200),
    client_id: z.string().max(200),
  }),
]);

oauthRouter.post(
  "/oauth/token",
  tokenLimiter,
  express.urlencoded({ extended: false, limit: "20kb" }),
  express.json({ limit: "20kb" }),
  asyncRoute(async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const parsed = tokenRequest.safeParse(req.body);
    if (!parsed.success) return oauthError(res, "invalid_request", "Unsupported token request");
    const input = parsed.data;
    const tokens =
      input.grant_type === "authorization_code"
        ? exchangeOauthCode({
            code: input.code,
            clientId: input.client_id,
            redirectUri: input.redirect_uri,
            codeVerifier: input.code_verifier,
          })
        : refreshOauthToken({ refreshToken: input.refresh_token, clientId: input.client_id });
    if (!tokens) return oauthError(res, "invalid_grant", "The code or token is no longer valid");
    res.json(tokens);
  }),
);
