import type { ApplicationSavedAnswer } from "@shared/types";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@client/api";
import { ApplicationAnswersSection } from "./ApplicationAnswersSection";

vi.mock("@client/api", () => ({
  listApplicationAnswers: vi.fn(),
  saveApplicationAnswers: vi.fn(),
  deleteApplicationAnswer: vi.fn(),
  getApplicationPreferences: vi.fn(),
  saveApplicationPreferences: vi.fn(),
}));
vi.mock("@client/lib/error-toast", () => ({ showErrorToast: vi.fn() }));

const answer: ApplicationSavedAnswer = {
  questionKey: "q:00000001",
  label: "Do you need sponsorship?",
  control: "select",
  options: ["Yes", "No"],
  answer: "No",
  askEveryTime: false,
  updatedAt: "2026-11-29T00:00:00.000Z",
};

function renderSection() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ApplicationAnswersSection />
    </QueryClientProvider>,
  );
}

describe("ApplicationAnswersSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.listApplicationAnswers).mockResolvedValue([answer]);
    vi.mocked(api.getApplicationPreferences).mockResolvedValue({ alwaysReview: false });
  });

  it("turns on review for every application", async () => {
    vi.mocked(api.saveApplicationPreferences).mockResolvedValue({ alwaysReview: true });
    renderSection();
    const toggle = await screen.findByRole("checkbox", {
      name: /Review every application before it is sent/,
    });
    await userEvent.click(toggle);
    expect(api.saveApplicationPreferences).toHaveBeenCalledWith({ alwaysReview: true });
  });

  it("lists saved answers and lets one be changed or deleted", async () => {
    vi.mocked(api.saveApplicationAnswers).mockResolvedValue([{ ...answer, answer: "Yes" }]);
    vi.mocked(api.deleteApplicationAnswer).mockResolvedValue([]);
    renderSection();
    await userEvent.selectOptions(await screen.findByLabelText("Do you need sponsorship?"), "Yes");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(api.saveApplicationAnswers).toHaveBeenCalledWith([
      expect.objectContaining({ questionKey: "q:00000001", answer: "Yes", askEveryTime: false }),
    ]);
    await userEvent.click(
      await screen.findByRole("button", { name: "Delete answer: Do you need sponsorship?" }),
    );
    expect(api.deleteApplicationAnswer).toHaveBeenCalledWith("q:00000001");
  });
});
