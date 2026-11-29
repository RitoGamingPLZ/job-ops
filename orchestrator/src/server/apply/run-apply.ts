import { collectGeminiResponses } from "@server/services/llm/gemini-usage";
import { LlmService } from "@server/services/llm/service";
import { withApplyBrowser } from "./browser/session";
import { executeApply } from "./executor";
import { createLlmGenerator, createLlmPlanner } from "./planner";
import { defaultSuccessGuard } from "./platforms";
import { type ApplyRunRequest, type ApplyRunResponse, recipeResolver } from "./wire";

/**
 * Runs one fill or submit attempt in a fresh browser. Shared by the stateless apply container
 * (Cloudflare) and the local server; everything it needs arrives in `request`, and nothing is
 * kept afterwards.
 */
export async function runApply(
  request: ApplyRunRequest,
  options: { signal: AbortSignal; allowEnvironmentCredentials?: boolean },
): Promise<ApplyRunResponse> {
  const { signal } = options;
  const llm = request.llm
    ? {
        // Only the caller's own connection: never this process's environment credentials or CLIs.
        service: new LlmService({
          provider: request.llm.provider,
          baseUrl: request.llm.baseUrl,
          apiKey: request.llm.apiKey,
          allowEnvironmentCredentials:
            options.allowEnvironmentCredentials === true &&
            request.llm.allowEnvironmentCredentials === true,
          allowCliProviders: false,
        }),
        model: request.llm.model,
      }
    : null;
  // The model only ever plans a form that is being filled for review. A submit run follows what was
  // approved, and anything unfamiliar stops it.
  const planner = llm && request.mode === "fill" ? createLlmPlanner(llm, signal) : null;
  const generator =
    llm && request.mode === "fill" && request.generation
      ? createLlmGenerator(llm, request.generation, signal)
      : null;

  // Token usage is reported back, not recorded here: this process has no account to record against.
  const { result: outcome, responses } = await collectGeminiResponses(() =>
    withApplyBrowser(signal, async (page) => {
      const result = await executeApply({
        mode: request.mode,
        page,
        entryUrl: request.entryUrl,
        recipe: null,
        candidates: [],
        resolveRecipes: recipeResolver(request.recipes),
        values: request.values,
        planner,
        generator,
        expectedFingerprint: request.expectedFingerprint,
        approved: request.approved,
        successGuard: defaultSuccessGuard(request.platform),
      });
      // Evidence for the person reviewing (or finishing by hand). Taken only when it is useful.
      const wantsScreenshot =
        result.status === "ready" ||
        result.status === "needs_user_action" ||
        result.status === "needs_input";
      const screenshot = wantsScreenshot ? await page.screenshot().catch(() => null) : null;
      return {
        result,
        ...(screenshot ? { screenshotBase64: Buffer.from(screenshot).toString("base64") } : {}),
      };
    }),
  );
  return { ...outcome, ...(responses.length ? { usage: responses } : {}) };
}
