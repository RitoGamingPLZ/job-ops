import { afterEach, describe, expect, it, vi } from "vitest";
import { redirectToSignIn, setAuthNavigator } from "./auth-navigation";

describe("redirectToSignIn", () => {
  afterEach(() => setAuthNavigator(null));

  it("keeps the saved return path when more requests fail on the sign-in page", () => {
    const navigate = vi.fn();
    setAuthNavigator(navigate);
    redirectToSignIn("/oauth/authorize?client_id=a");
    redirectToSignIn("/sign-in?next=%2Foauth%2Fauthorize");
    redirectToSignIn("/sign-in");
    expect(navigate.mock.calls).toEqual([["/oauth/authorize?client_id=a"]]);
  });
});
