/** A way an AI agent can sign in to this account over MCP. */
export interface AgentKey {
  id: string;
  name: string;
  /** The last characters of the secret, to tell keys apart. */
  hint: string;
  connection: "key" | "oauth";
  createdAt: string;
  lastUsedAt: string | null;
}

/** Returned once, when a key is made. */
export interface CreatedAgentKey extends AgentKey {
  token: string;
}

export interface AgentAccessInfo {
  mcpUrl: string;
  keys: AgentKey[];
}
