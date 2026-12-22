import { createHash, randomBytes } from "node:crypto";
import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AUTH_ENV, login, startServer, stopServer } from "../api/routes/test-utils";
import { isAgentRoute, MCP_TOOLS } from "./tools";

const bearer = (token: string) => ({
  Authorization: `Bearer ${token}`,
  "Content-Type": "application/json",
});

describe("MCP and agent access", () => {
  let server: Server;
  let baseUrl: string;
  let closeDb: () => void;
  let tempDir: string;
  let adminToken: string;
  const clients: Client[] = [];

  beforeEach(async () => {
    ({ server, baseUrl, closeDb, tempDir } = await startServer({ env: { ...AUTH_ENV } }));
    adminToken = await login(baseUrl, "admin", "secret");
  });

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()));
    await stopServer({ server, closeDb, tempDir });
  });

  async function guest(username: string): Promise<string> {
    const created = await fetch(`${baseUrl}/api/workspaces/users`, {
      method: "POST",
      headers: bearer(adminToken),
      body: JSON.stringify({ username, password: "guest-password-1" }),
    });
    expect(created.status).toBe(201);
    return login(baseUrl, username, "guest-password-1");
  }

  async function createKey(session: string): Promise<{ id: string; token: string }> {
    const res = await fetch(`${baseUrl}/api/agents/keys`, {
      method: "POST",
      headers: bearer(session),
      body: JSON.stringify({ name: "test agent" }),
    });
    expect(res.status).toBe(201);
    return (await res.json()).data;
  }

  async function connect(token: string): Promise<Client> {
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    clients.push(client);
    return client;
  }

  async function callTool(client: Client, name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: args });
    const [first] = result.content as { type: string; text?: string }[];
    return { isError: Boolean(result.isError), text: first?.text ?? "" };
  }

  const addJob = {
    skipTailoring: true,
    job: {
      title: "Agent Engineer",
      employer: "Acme",
      jobUrl: "https://example.com/agent-job",
      jobDescription: "Build agents",
    },
  };

  it("refuses a caller without a key and points it at sign-in", async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("/.well-known/oauth-protected-resource");
    // A web session is not an agent key.
    const session = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: bearer(adminToken),
      body: "{}",
    });
    expect(session.status).toBe(401);
  });

  it("lets an agent work as its own user and nobody else", async () => {
    const alice = await connect((await createKey(await guest("alice"))).token);
    const bob = await connect((await createKey(await guest("bob"))).token);

    const tools = await alice.listTools();
    expect(tools.tools.map((tool) => tool.name)).toEqual(MCP_TOOLS.map((tool) => tool.name));

    const added = await callTool(alice, "add_job", addJob);
    expect(added.isError).toBe(false);
    const jobId = JSON.parse(added.text).id as string;

    expect(JSON.parse((await callTool(alice, "list_jobs")).text).total).toBe(1);
    expect(JSON.parse((await callTool(bob, "list_jobs")).text).total).toBe(0);
    expect((await callTool(bob, "get_job", { jobId })).isError).toBe(true);

    const noted = await callTool(alice, "add_job_note", {
      jobId,
      title: "Research",
      content: "Small team",
    });
    expect(noted.isError).toBe(false);
  });

  it("gives an agent key nothing beyond the tool routes", async () => {
    const session = await guest("carol");
    const { id, token } = await createKey(session);
    for (const [method, path] of [
      ["GET", "/api/settings"],
      ["PATCH", "/api/settings"],
      ["GET", "/api/agents/keys"],
      ["POST", "/api/agents/keys"],
      ["POST", "/api/apply/attempts/abc/approve"],
      ["GET", "/api/backups"],
      ["DELETE", "/api/jobs/abc"],
    ]) {
      const res = await fetch(`${baseUrl}${path}`, { method, headers: bearer(token) });
      expect(`${method} ${path} ${res.status}`).toBe(`${method} ${path} 403`);
    }
    // A crafted id cannot walk to another route.
    const client = await connect(token);
    expect((await callTool(client, "get_job", { jobId: "../settings" })).isError).toBe(true);
    for (const jobId of ["..", " ..", ".. ", " . "])
      expect((await callTool(client, "get_job", { jobId })).text).toBe("Invalid jobId");

    const revoked = await fetch(`${baseUrl}/api/agents/keys/${id}`, {
      method: "DELETE",
      headers: bearer(session),
    });
    expect(revoked.status).toBe(200);
    await expect(connect(token)).rejects.toThrow();
  });

  it("connects an app with OAuth and rotates its refresh token", async () => {
    const session = await guest("dana");
    const redirectUri = "https://platform.example/callback";
    const metadata = await (
      await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)
    ).json();
    expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);

    const unsafe = await fetch(`${baseUrl}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["http://attacker.example/cb"] }),
    });
    expect(unsafe.status).toBe(400);

    const registered = await fetch(`${baseUrl}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Agent Platform", redirect_uris: [redirectUri] }),
    });
    expect(registered.status).toBe(201);
    const clientId = (await registered.json()).client_id as string;

    const verifier = randomBytes(32).toString("base64url");
    const codeChallenge = createHash("sha256").update(verifier).digest("base64url");
    const approve = async (redirect: string) =>
      fetch(`${baseUrl}/api/agents/oauth/approve`, {
        method: "POST",
        headers: bearer(session),
        body: JSON.stringify({ clientId, redirectUri: redirect, codeChallenge, state: "xyz" }),
      });
    expect((await approve("https://attacker.example/cb")).status).toBe(400);

    const token = (fields: Record<string, string>) =>
      fetch(`${baseUrl}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields).toString(),
      });
    const getCode = async () => {
      const approved = await (await approve(redirectUri)).json();
      const url = new URL(approved.data.redirectUrl);
      expect(url.searchParams.get("state")).toBe("xyz");
      return url.searchParams.get("code") as string;
    };
    const exchange = (code: string, codeVerifier: string) =>
      token({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      });

    expect((await exchange(await getCode(), "w".repeat(43))).status).toBe(400);
    const code = await getCode();
    const issued = await exchange(code, verifier);
    expect(issued.status).toBe(200);
    const tokens = await issued.json();
    expect((await exchange(code, verifier)).status).toBe(400);

    const client = await connect(tokens.access_token);
    expect((await callTool(client, "list_jobs")).isError).toBe(false);

    const refresh = () =>
      token({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: clientId,
      });
    const refreshed = await refresh();
    expect(refreshed.status).toBe(200);
    expect((await refresh()).status).toBe(400);
    await expect(connect(tokens.access_token)).rejects.toThrow();
    await connect((await refreshed.json()).access_token);

    // A password reset also cancels a code that was approved but not exchanged yet.
    const pending = await getCode();
    const users = await (
      await fetch(`${baseUrl}/api/workspaces/users`, { headers: bearer(adminToken) })
    ).json();
    const dana = users.data.users.find((user: { username: string }) => user.username === "dana");
    const reset = await fetch(`${baseUrl}/api/workspaces/users/${dana.id}/reset-password`, {
      method: "POST",
      headers: bearer(adminToken),
      body: JSON.stringify({ password: "another-password-1" }),
    });
    expect(reset.status).toBe(200);
    expect((await exchange(pending, verifier)).status).toBe(400);
  });

  it("limits how many calls one batch can carry", async () => {
    const { token } = await createKey(await guest("frank"));
    const call = { jsonrpc: "2.0", method: "tools/list" };
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { ...bearer(token), Accept: "application/json, text/event-stream" },
      body: JSON.stringify(Array.from({ length: 21 }, (_, id) => ({ ...call, id }))),
    });
    expect(res.status).toBe(400);
  });

  it("sends a body's length, which an in-process dispatcher needs to read it", async () => {
    const client = await connect((await createKey(await guest("erin"))).token);
    // The same module instance the server loaded.
    const { setInternalDispatcher } = await import("./dispatch");
    const seen: Record<string, string>[] = [];
    setInternalDispatcher(async (request) => {
      seen.push(request.headers);
      expect(request.headers["content-length"]).toBe(String(Buffer.byteLength(request.body ?? "")));
      return { status: 200, contentType: "application/json", body: Buffer.from('{"data":{}}') };
    });
    try {
      expect(
        (await callTool(client, "read_job_page", { url: "https://x.example/é" })).isError,
      ).toBe(false);
      expect(seen).toHaveLength(1);
    } finally {
      setInternalDispatcher(null);
    }
  });

  it("only allows the routes its tools declare", () => {
    expect(isAgentRoute("GET", "/api/jobs/abc")).toBe(true);
    expect(isAgentRoute("GET", "/api/jobs/abc/emails")).toBe(false);
    expect(isAgentRoute("POST", "/api/apply/attempts/abc/approve")).toBe(false);
    expect(isAgentRoute("POST", "/api/design-resume/import/file")).toBe(true);
    expect(isAgentRoute("PATCH", "/api/design-resume")).toBe(false);
  });

  it("tells a new user's agent to ask for a resume, and takes it as text", async () => {
    const client = await connect((await createKey(await guest("dana"))).token);
    expect(client.getInstructions()).toContain("ask them for their resume");
    expect((await callTool(client, "import_resume", { text: "  " })).text).toBe("text is required");
    // The request reaches the importer (no AI model is set up in tests), not an access error.
    const imported = await callTool(client, "import_resume", { text: "Dana Lee\nEngineer" });
    expect(imported.isError).toBe(true);
    expect(imported.text).not.toMatch(/Agent keys cannot use this|Only PDF/);
  });
});
