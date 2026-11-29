import { describe, expect, it, vi } from "vitest";
import { publishGmailOauthResult, waitForGmailOauthResult } from "./gmail-oauth";

describe("Gmail OAuth popup handoff", () => {
  it("receives the callback on its state channel without reading the popup", async () => {
    const authorizationUrl = "https://accounts.google.com/o/oauth2/v2/auth";
    const state = crypto.randomUUID();
    const replace = vi.fn(() => {
      publishGmailOauthResult("different-state", { error: "wrong attempt" });
      publishGmailOauthResult(state, { code: "authorization-code" });
    });
    const popup = {
      location: { replace },
      get closed() {
        throw new Error("Popup status is unavailable after cross-origin navigation");
      },
    } as unknown as Window;

    await expect(waitForGmailOauthResult(popup, authorizationUrl, state)).resolves.toEqual({
      code: "authorization-code",
      error: undefined,
    });
    expect(replace).toHaveBeenCalledWith(authorizationUrl);
  });
});
