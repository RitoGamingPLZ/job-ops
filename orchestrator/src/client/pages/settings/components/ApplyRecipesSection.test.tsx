import * as api from "@client/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApplyRecipesSection } from "./ApplyRecipesSection";

vi.mock("@client/api", () => ({
  listApplyRecipePromotions: vi.fn(),
  revertApplyRecipePromotion: vi.fn(),
}));
vi.mock("@client/lib/error-toast", () => ({ showErrorToast: vi.fn() }));

const promotion: api.ApplyRecipePromotion = {
  id: "patch-1",
  platform: "greenhouse",
  host: "boards.greenhouse.io",
  fingerprint: "0a0a0a0a",
  label: "Phone",
  source: { kind: "profile", path: "basics.phone" },
  successes: 1,
  failures: 0,
  promotedAt: "2026-11-29T00:00:00.000Z",
};

function renderSection() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ApplyRecipesSection />
    </QueryClientProvider>,
  );
}

describe("ApplyRecipesSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("lists promoted rules and reverts the chosen one", async () => {
    vi.mocked(api.listApplyRecipePromotions).mockResolvedValue([promotion]);
    vi.mocked(api.revertApplyRecipePromotion).mockResolvedValue([]);
    renderSection();
    expect(await screen.findByText(/profile: basics.phone/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Revert rule: Phone" }));
    expect(api.revertApplyRecipePromotion).toHaveBeenCalledWith("patch-1");
    expect(await screen.findByText("No promoted rules yet.")).toBeTruthy();
  });
});
