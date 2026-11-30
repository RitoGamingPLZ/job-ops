import { isWorkerdRuntime } from "../watchlist/runtime";
import type { ApplyRunRequest, ApplyRunResponse } from "./wire";

/**
 * Where an attempt's browser runs. The Cloudflare Durable Object has no browser, so the deployment
 * registers a runner that calls the apply container; a local server runs the browser in process.
 * Either way the browser is stateless: the request carries everything and nothing is kept.
 */
export type ApplyRunOutcome =
  | { kind: "ok"; response: ApplyRunResponse }
  | {
      kind: "unavailable";
      message: string;
      /** The browser never began the request (it was still starting), so nothing was done. */
      notStarted?: boolean;
    }
  | { kind: "failed"; message: string };

export interface ApplyRunner {
  run(
    request: ApplyRunRequest,
    options: { signal: AbortSignal; routeKey: string; requestId?: string },
  ): Promise<ApplyRunOutcome>;
  /** Discover form or Greenhouse board links. With a title, look for that posting on the careers site. */
  findLinks(
    url: string,
    options: { signal: AbortSignal; requestId?: string; jobTitle?: string },
  ): Promise<string[] | null>;
}

let remoteRunner: ApplyRunner | null = null;

export function setRemoteApplyRunner(runner: ApplyRunner | null): void {
  remoteRunner = runner;
}

export async function getApplyRunner(): Promise<ApplyRunner | null> {
  if (isWorkerdRuntime()) return remoteRunner;
  const { localApplyRunner } = await import("./local-runner");
  return localApplyRunner;
}
