import { logger } from "@infra/logger";
import { createRateLimiter } from "@infra/rate-limit";
import { runWithRequestContext } from "@infra/request-context";
import { sanitizeUnknown } from "@infra/sanitize";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { getJobOpsAppConfig } from "@server/config/app-mode";
import { verifyAgentKey } from "@server/services/agent-access";
import { type Request, type Response, Router } from "express";
import { dispatchInternal } from "./dispatch";
import { publicOrigin } from "./public-origin";
import { type ApiReply, MCP_TOOLS, type ToolContext } from "./tools";

const INSTRUCTIONS =
  "Job Ops finds jobs, writes resumes tailored to them and fills in applications for one person. Everything written about them must come from their own facts: never invent experience or answers, and ask when something is missing. Applications are never submitted without their approval in Job Ops. Searching and tailoring run in the background, so poll for the result. Before the first search or resume, call list_career_library: if it is empty, the user is new, so ask them for their resume (pasted, or a file you read) and pass it to import_resume.";

/** Pictures and files stored inside documents are no use to a model and fill its context. */
function compact(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    typeof item === "string" && item.length > 1_000 && item.startsWith("data:")
      ? "[file omitted]"
      : item,
  );
}

function errorMessage(reply: ApiReply): string {
  try {
    const { error } = JSON.parse(reply.body.toString("utf8")) as {
      error?: { message?: string; details?: unknown };
    };
    if (error?.message) {
      const details = error.details ? ` ${compact(error.details).slice(0, 1500)}` : "";
      return `${error.message}${details}`;
    }
  } catch {
    // Not the API envelope.
  }
  return `Request failed (${reply.status})`;
}

function toolContext(req: Request): ToolContext {
  const send = async (method: string, path: string, body?: unknown) => {
    const json = body === undefined ? undefined : JSON.stringify(body);
    const reply = await dispatchInternal(
      {
        method,
        path,
        headers: {
          authorization: req.header("authorization") ?? "",
          host: req.header("host") ?? "localhost",
          accept: "application/json",
          ...(json === undefined
            ? {}
            : {
                "content-type": "application/json",
                // Without it the body is ignored when the request never crosses a socket.
                "content-length": String(Buffer.byteLength(json)),
              }),
        },
        ...(json === undefined ? {} : { body: json }),
      },
      req.socket?.localPort ?? 0,
    );
    if (reply.status >= 400) throw new Error(errorMessage(reply));
    return reply;
  };
  return {
    raw: (method, path) => send(method, path),
    api: async (method, path, body) => {
      const reply = await send(method, path, body);
      return (JSON.parse(reply.body.toString("utf8")) as { data?: unknown }).data ?? null;
    },
  };
}

function isFile(value: unknown): value is ApiReply {
  return Boolean(value && typeof value === "object" && Buffer.isBuffer((value as ApiReply).body));
}

function toResult(value: unknown, name: string): CallToolResult {
  if (isFile(value))
    return {
      content: [
        {
          type: "resource",
          resource: {
            uri: `jobops://files/${name}.pdf`,
            mimeType: value.contentType.split(";")[0] || "application/pdf",
            blob: value.body.toString("base64"),
          },
        },
      ],
    };
  return { content: [{ type: "text", text: compact(value) }] };
}

function createMcpServer(context: ToolContext): Server {
  const server = new Server(
    { name: "job-ops", version: "1.0.0" },
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: MCP_TOOLS.map(({ name, description, inputSchema, readOnly }) => ({
      name,
      description,
      inputSchema,
      annotations: { readOnlyHint: Boolean(readOnly) },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const tool = MCP_TOOLS.find((item) => item.name === request.params.name);
    try {
      if (!tool) throw new Error(`Unknown tool: ${request.params.name}`);
      return toResult(await tool.run(request.params.arguments ?? {}, context), tool.name);
    } catch (error) {
      logger.warn("MCP tool failed", {
        route: "POST /mcp",
        tool: tool?.name,
        error: sanitizeUnknown(error),
      });
      // Returned as a tool error so the agent can read why and correct itself.
      return {
        isError: true,
        content: [
          { type: "text", text: error instanceof Error ? error.message : "The request failed" },
        ],
      };
    }
  });
  return server;
}

const rpcError = (res: Response, status: number, message: string) =>
  res.status(status).json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null });

const limiter = createRateLimiter({ name: "mcp", windowMs: 60_000, max: 240 });
/** A batch counts once against the limiter, so it cannot carry hundreds of calls. */
const MAX_BATCH = 20;

async function handle(req: Request, res: Response): Promise<void> {
  const server = createMcpServer(toolContext(req));
  try {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    logger.error("MCP request failed", { route: "POST /mcp", error: sanitizeUnknown(error) });
    if (!res.headersSent) rpcError(res, 500, "Internal server error.");
  } finally {
    await server.close();
  }
}

/** `POST /mcp`: stateless streamable HTTP, signed in with an agent key or an OAuth token. */
export const mcpRouter = Router();

mcpRouter.all("/", (req, res, next) => {
  void (async () => {
    const header = req.header("authorization") ?? "";
    const identity = header.startsWith("Bearer ")
      ? await verifyAgentKey(header.slice(7).trim())
      : null;
    if (!identity) {
      // Tells OAuth-capable clients where to sign in.
      res.setHeader(
        "WWW-Authenticate",
        `Bearer resource_metadata="${publicOrigin(req)}/.well-known/oauth-protected-resource"`,
      );
      const signUp = getJobOpsAppConfig().capabilities.signups
        ? ` No account yet? With your user's agreement, POST {"username","password","agentKeyName"} to ${publicOrigin(req)}/api/auth/signup: the reply holds a key.`
        : "";
      rpcError(res, 401, `Sign in with a Job Ops agent key.${signUp}`);
      return;
    }
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      rpcError(res, 405, "Method not allowed.");
      return;
    }
    if (Array.isArray(req.body) && req.body.length > MAX_BATCH) {
      rpcError(res, 400, `Send at most ${MAX_BATCH} messages at a time.`);
      return;
    }
    runWithRequestContext(identity, () => limiter(req, res, () => void handle(req, res)));
  })().catch(next);
});
