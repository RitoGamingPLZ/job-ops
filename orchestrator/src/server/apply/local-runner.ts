import { logger } from "@infra/logger";
import { findApplicationLinks } from "./resolve";
import { runApply } from "./run-apply";
import type { ApplyRunner } from "./runner";

/** Runs the apply browser inside this process (local and self-hosted deployments). */
export const localApplyRunner: ApplyRunner = {
  async run(request, { signal }) {
    try {
      return {
        kind: "ok",
        response: await runApply(request, { signal, allowEnvironmentCredentials: true }),
      };
    } catch (error) {
      signal.throwIfAborted();
      // Browser launch problems are about this machine, not the form: report them as unavailable.
      const message = error instanceof Error ? error.message : "";
      logger.warn("Local apply run failed", { reason: message.slice(0, 120) });
      return /Chromium|executable|browserType\.launch/i.test(message)
        ? {
            kind: "unavailable",
            message: "The browser for applications is not available on this server.",
          }
        : { kind: "failed", message: "The application form could not be processed." };
    }
  },
  async findLinks(url, { signal, jobTitle }) {
    try {
      return await findApplicationLinks(url, signal, jobTitle);
    } catch {
      signal.throwIfAborted();
      return null;
    }
  },
};
