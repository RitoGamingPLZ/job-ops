import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { badRequest, conflict, notFound } from "@infra/errors";
import { getJobOpsAppConfig } from "@server/config/app-mode";
import * as repo from "@server/repositories/agent-access";
import * as usersRepo from "@server/repositories/users";
import { getEntitlementsFor } from "@server/services/account-entitlements";
import { getRequiredUserScope } from "@server/tenancy/private-scope";
import type { AgentKey, CreatedAgentKey } from "@shared/types";

/**
 * How AI agents sign in. A key is a bearer secret that acts as one user, limited to the routes the
 * MCP tools use (see `mcp/tools.ts`). Only its hash is stored.
 */
export const AGENT_KEY_PREFIX = "jobops_";
const MAX_MANUAL_KEYS = 20;
const MAX_OAUTH_CLIENTS = 5_000;
const ACCESS_TOKEN_SECONDS = 3_600;
/** An app left unused this long after its access token ran out has to sign in again. */
const REFRESH_IDLE_MS = 30 * 24 * 60 * 60_000;
const CODE_TTL_MS = 5 * 60_000;
const UNUSED_CLIENT_TTL_MS = 24 * 60 * 60_000;
/** The same, once the table is full. */
const FULL_CLIENT_TTL_MS = 60 * 60_000;
const LAST_USED_WRITE_MS = 60_000;

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const secret = (prefix = AGENT_KEY_PREFIX) => `${prefix}${randomBytes(32).toString("base64url")}`;

function toAgentKey(
  row: Pick<repo.AgentKeyRow, "id" | "name" | "hint" | "clientId" | "createdAt" | "lastUsedAt">,
): AgentKey {
  return {
    id: row.id,
    name: row.name,
    hint: row.hint,
    connection: row.clientId ? "oauth" : "key",
    createdAt: new Date(row.createdAt).toISOString(),
    lastUsedAt: row.lastUsedAt ? new Date(row.lastUsedAt).toISOString() : null,
  };
}

export function listAgentKeys(): AgentKey[] {
  return repo.listAgentKeys(getRequiredUserScope()).map(toAgentKey);
}

export function createAgentKey(name: string): CreatedAgentKey {
  const scope = getRequiredUserScope();
  if (repo.countManualAgentKeys(scope) >= MAX_MANUAL_KEYS)
    throw conflict("Too many keys. Delete one you no longer use.");
  const token = secret();
  const row = {
    id: randomUUID(),
    ...scope,
    name,
    tokenHash: sha256(token),
    hint: token.slice(-4),
    createdAt: Date.now(),
  };
  repo.insertAgentKey(row);
  return { ...toAgentKey({ ...row, clientId: null, lastUsedAt: null }), token };
}

export function revokeAgentKey(id: string): void {
  if (!repo.deleteAgentKey(getRequiredUserScope(), id)) throw notFound("Key not found");
}

export interface AgentIdentity {
  userId: string;
  tenantId: string;
  username: string;
}

/** The account a key acts as, or null when the key is unknown, expired or its user cannot sign in. */
export async function verifyAgentKey(token: string): Promise<AgentIdentity | null> {
  if (!token.startsWith(AGENT_KEY_PREFIX)) return null;
  const row = repo.findAgentKeyByTokenHash(sha256(token));
  const now = Date.now();
  if (!row || (row.expiresAt !== null && row.expiresAt <= now)) return null;
  const user = await usersRepo.getUserById(row.userId);
  const config = getJobOpsAppConfig();
  if (
    !user ||
    user.isDisabled ||
    user.workspaceId !== row.tenantId ||
    (config.appMode === "hosted" && user.workspaceId !== config.hostedTenantId)
  )
    return null;
  if (!row.lastUsedAt || now - row.lastUsedAt > LAST_USED_WRITE_MS)
    repo.updateAgentKey(row.id, { lastUsedAt: now });
  return { userId: user.id, tenantId: row.tenantId, username: user.username };
}

/**
 * With billing on, the operator can make agent access a paid feature
 * (`JOBOPS_AGENT_ACCESS=paid`). Otherwise every account has it, within its monthly quota.
 */
export async function agentAccessAllowed(identity: AgentIdentity): Promise<boolean> {
  if (!getJobOpsAppConfig().capabilities.billing) return true;
  if (process.env.JOBOPS_AGENT_ACCESS?.trim().toLowerCase() !== "paid") return true;
  return (await getEntitlementsFor(identity)).plan !== "free";
}

// ---- OAuth 2.1 for platforms that connect on the user's behalf (public clients, PKCE) ----

/** HTTPS anywhere, or a local app on this machine. */
export function isAllowedRedirectUri(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.hash || url.username || url.password) return false;
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

export function registerOauthClient(name: string, redirectUris: string[]): { clientId: string } {
  if (!redirectUris.length || !redirectUris.every(isAllowedRedirectUri))
    throw badRequest("redirect_uris must be https or local http URLs");
  repo.deleteUnusedOauthClients(Date.now() - UNUSED_CLIENT_TTL_MS);
  // Registration is anonymous: a flood of it must not lock everyone else out for a day.
  if (repo.countOauthClients() >= MAX_OAUTH_CLIENTS)
    repo.deleteUnusedOauthClients(Date.now() - FULL_CLIENT_TTL_MS);
  if (repo.countOauthClients() >= MAX_OAUTH_CLIENTS)
    throw conflict("Too many registered apps. Try again later.");
  const clientId = randomUUID();
  repo.insertOauthClient({
    id: clientId,
    name: name.slice(0, 100),
    redirectUrisJson: JSON.stringify(redirectUris),
    createdAt: Date.now(),
  });
  return { clientId };
}

/** The app asking to connect. Its redirect address must be one it registered, exactly. */
export function describeOauthClient(clientId: string, redirectUri: string) {
  const client = repo.getOauthClient(clientId);
  if (!client || !(JSON.parse(client.redirectUrisJson) as string[]).includes(redirectUri))
    throw badRequest("This connection request is not valid. Start again from the app.");
  return { name: client.name, redirectHost: new URL(redirectUri).host };
}

/** The signed-in user agreed: hand the app a one-time code. */
export function approveOauthClient(input: {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
}): { redirectUrl: string } {
  describeOauthClient(input.clientId, input.redirectUri);
  const code = randomBytes(32).toString("base64url");
  repo.insertOauthCode({
    codeHash: sha256(code),
    clientId: input.clientId,
    ...getRequiredUserScope(),
    redirectUri: input.redirectUri,
    codeChallenge: input.codeChallenge,
    expiresAt: Date.now() + CODE_TTL_MS,
  });
  const url = new URL(input.redirectUri);
  url.searchParams.set("code", code);
  if (input.state !== undefined) url.searchParams.set("state", input.state);
  return { redirectUrl: url.href };
}

function issueTokens() {
  const accessToken = secret();
  const refreshToken = secret("jobops_refresh_");
  return {
    fields: {
      tokenHash: sha256(accessToken),
      refreshHash: sha256(refreshToken),
      hint: accessToken.slice(-4),
      expiresAt: Date.now() + ACCESS_TOKEN_SECONDS * 1000,
    },
    response: {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_SECONDS,
      refresh_token: refreshToken,
    },
  };
}

export function exchangeOauthCode(input: {
  code: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
}) {
  const row = repo.takeOauthCode(sha256(input.code));
  const challenge = createHash("sha256").update(input.codeVerifier).digest("base64url");
  if (
    !row ||
    row.expiresAt <= Date.now() ||
    row.clientId !== input.clientId ||
    row.redirectUri !== input.redirectUri ||
    challenge.length !== row.codeChallenge.length ||
    !timingSafeEqual(Buffer.from(challenge), Buffer.from(row.codeChallenge))
  )
    return null;
  const scope = { tenantId: row.tenantId, userId: row.userId };
  repo.deleteClientKeys(scope, row.clientId);
  const issued = issueTokens();
  repo.insertAgentKey({
    id: randomUUID(),
    ...scope,
    name: repo.getOauthClient(row.clientId)?.name ?? "Connected app",
    clientId: row.clientId,
    createdAt: Date.now(),
    ...issued.fields,
  });
  return issued.response;
}

/** Refresh tokens are single use: each refresh replaces both tokens. */
export function refreshOauthToken(input: { refreshToken: string; clientId: string }) {
  const row = repo.findAgentKeyByRefreshHash(sha256(input.refreshToken));
  if (!row || row.clientId !== input.clientId) return null;
  if (row.expiresAt !== null && row.expiresAt + REFRESH_IDLE_MS <= Date.now()) return null;
  const issued = issueTokens();
  repo.updateAgentKey(row.id, issued.fields);
  return issued.response;
}
