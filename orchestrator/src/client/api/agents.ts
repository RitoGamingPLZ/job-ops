import type { AgentAccessInfo, CreatedAgentKey } from "@shared/types";
import { fetchApi } from "./core";

export async function getAgentAccess(): Promise<AgentAccessInfo> {
  return fetchApi<AgentAccessInfo>("/agents/keys");
}

export async function createAgentKey(name: string): Promise<CreatedAgentKey> {
  return fetchApi<CreatedAgentKey>("/agents/keys", {
    method: "POST",
    body: JSON.stringify({ name }),
  });
}

export async function revokeAgentKey(id: string): Promise<{ revoked: boolean }> {
  return fetchApi<{ revoked: boolean }>(`/agents/keys/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export async function getAgentOauthClient(
  clientId: string,
  redirectUri: string,
): Promise<{ name: string; redirectHost: string }> {
  const query = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri });
  return fetchApi<{ name: string; redirectHost: string }>(`/agents/oauth/client?${query}`);
}

export async function approveAgentOauthClient(input: {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
}): Promise<{ redirectUrl: string }> {
  return fetchApi<{ redirectUrl: string }>("/agents/oauth/approve", {
    method: "POST",
    body: JSON.stringify(input),
  });
}
