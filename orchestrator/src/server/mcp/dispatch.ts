import { request as httpRequest } from "node:http";
import type { ApiReply } from "./tools";

export interface InternalRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: string;
}

export type InternalDispatcher = (request: InternalRequest) => Promise<ApiReply>;

let remoteDispatcher: InternalDispatcher | null = null;

/** A Durable Object cannot call itself over the network, so it registers its own dispatcher. */
export function setInternalDispatcher(dispatcher: InternalDispatcher | null): void {
  remoteDispatcher = dispatcher;
}

/** Run a request through this server's own API. */
export function dispatchInternal(request: InternalRequest, localPort: number): Promise<ApiReply> {
  if (remoteDispatcher) return remoteDispatcher(request);
  return new Promise((resolve, reject) => {
    // node:http rather than fetch, which will not send the caller's Host header.
    const outgoing = httpRequest(
      {
        host: "127.0.0.1",
        port: localPort,
        method: request.method,
        path: request.path,
        headers: request.headers,
        timeout: 120_000,
      },
      (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
        incoming.on("error", reject);
        incoming.on("end", () =>
          resolve({
            status: incoming.statusCode ?? 500,
            contentType: String(incoming.headers["content-type"] ?? ""),
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    outgoing.on("timeout", () => outgoing.destroy(new Error("The request timed out")));
    outgoing.on("error", reject);
    outgoing.end(request.body);
  });
}
