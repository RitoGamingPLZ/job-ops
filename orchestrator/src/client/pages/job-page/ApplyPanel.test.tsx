import type { ApplicationAttempt, Job } from "@shared/types";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/client/api";
import { ApplyPanel } from "./ApplyPanel";

vi.mock("@/client/api", () => ({
  getJob: vi.fn(),
  processJob: vi.fn(),
  getLatestApplication: vi.fn(),
  startApplication: vi.fn(),
  answerApplication: vi.fn(),
  approveApplication: vi.fn(),
  cancelApplication: vi.fn(),
  getApplicationScreenshot: vi.fn(),
}));
vi.mock("@/client/hooks/queries/invalidate", () => ({ invalidateJobData: vi.fn() }));
vi.mock("@/client/lib/error-toast", () => ({ showErrorToast: vi.fn() }));

const job = { id: "job-1", status: "ready" } as Job;

function attempt(overrides: Partial<ApplicationAttempt>): ApplicationAttempt {
  return {
    id: "attempt-1",
    jobId: "job-1",
    status: "running",
    platform: "greenhouse",
    applyUrl: "https://boards.greenhouse.io/acme/jobs/1",
    reviewReasons: [],
    missingFields: [],
    answers: [],
    skippedFields: [],
    blockers: [],
    errorCode: null,
    errorMessage: null,
    trace: [],
    hasScreenshot: false,
    createdAt: "2026-11-29T00:00:00.000Z",
    updatedAt: "2026-11-29T00:00:00.000Z",
    submittedAt: null,
    confirmedAt: null,
    ...overrides,
  };
}

function renderPanel(element: React.ReactElement = <ApplyPanel job={job} />) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{element}</QueryClientProvider>);
}

describe("ApplyPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getJob).mockResolvedValue(job);
  });

  it("offers to apply for a ready job and starts the attempt", async () => {
    vi.mocked(api.getLatestApplication).mockResolvedValue(null);
    vi.mocked(api.startApplication).mockResolvedValue(attempt({ status: "running" }));
    renderPanel();
    await userEvent.click(await screen.findByRole("button", { name: "Apply" }));
    expect(api.startApplication).toHaveBeenCalledWith("job-1");
    expect(await screen.findByText(/Filling in the form/)).toBeTruthy();
  });

  it("prepares a targeted job with a missing resume before applying", async () => {
    const target = {
      ...job,
      status: "discovered",
      readyAt: new Date().toISOString(),
      pdfFreshness: "missing",
    } as Job;
    vi.mocked(api.getLatestApplication).mockResolvedValue(null);
    vi.mocked(api.getJob).mockResolvedValue(target);
    vi.mocked(api.processJob).mockResolvedValue({ ...job, pdfFreshness: "current" });
    vi.mocked(api.startApplication).mockResolvedValue(attempt({ status: "running" }));
    renderPanel(<ApplyPanel job={target} />);
    await userEvent.click(await screen.findByRole("button", { name: "Apply" }));
    await waitFor(() => expect(api.startApplication).toHaveBeenCalledWith(job.id));
    expect(api.processJob).toHaveBeenCalledWith(job.id);
  });

  it("shows nothing for a job that cannot be applied to and has no attempt", async () => {
    vi.mocked(api.getLatestApplication).mockResolvedValue(null);
    const { container } = renderPanel(<ApplyPanel job={{ ...job, status: "discovered" } as Job} />);
    await waitFor(() => expect(api.getLatestApplication).toHaveBeenCalled());
    expect(container.textContent).toBe("");
  });

  it("shows the discovery steps of an unsuccessful attempt in order", async () => {
    vi.mocked(api.getLatestApplication).mockResolvedValue(
      attempt({
        status: "failed",
        trace: [
          { seq: 0, code: "direct_form_missing" },
          { seq: 1, code: "form_not_found" },
        ],
      }),
    );
    renderPanel();
    await userEvent.click(await screen.findByText("Application history"));
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "The saved job links did not point directly to a supported form.",
      "Stopped at form discovery. No matching form was selected.",
    ]);
  });

  it("asks for each missing answer and sends them", async () => {
    vi.mocked(api.getLatestApplication).mockResolvedValue(
      attempt({
        status: "needs_input",
        missingFields: [
          {
            fieldKey: "f:00000001",
            questionKey: "q:00000001",
            label: "Do you need sponsorship?",
            control: "select",
            options: ["Yes", "No"],
            required: true,
            reason: "no_source",
          },
        ],
      }),
    );
    vi.mocked(api.answerApplication).mockResolvedValue(attempt({ status: "running" }));
    renderPanel();
    const save = await screen.findByRole("button", { name: "Save and continue" });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    await userEvent.selectOptions(screen.getByLabelText("Do you need sponsorship?"), "No");
    await userEvent.click(save);
    expect(api.answerApplication).toHaveBeenCalledWith("attempt-1", [
      expect.objectContaining({ questionKey: "q:00000001", answer: "No", askEveryTime: false }),
    ]);
  });

  it("lets the person review, edit a written answer and approve", async () => {
    vi.mocked(api.getLatestApplication).mockResolvedValue(
      attempt({
        status: "awaiting_approval",
        reviewReasons: ["planner", "generated"],
        answers: [
          {
            fieldKey: "f:00000002",
            questionKey: "q:00000002",
            label: "Why us?",
            control: "textarea",
            display: "Because it is great.",
            sourceKind: "generated",
            generated: true,
            askEvery: false,
            origin: "planner",
          },
        ],
      }),
    );
    vi.mocked(api.approveApplication).mockResolvedValue(attempt({ status: "submitting" }));
    renderPanel();
    expect(await screen.findByText("Written for you")).toBeTruthy();
    expect(screen.getByText(/Some answers were written for you/)).toBeTruthy();
    const box = screen.getByLabelText("Why us?");
    await userEvent.clear(box);
    await userEvent.type(box, "My own words");
    await userEvent.click(screen.getByRole("button", { name: "Approve and submit" }));
    expect(api.approveApplication).toHaveBeenCalledWith("attempt-1", {
      "f:00000002": "My own words",
    });
  });

  it("hands a CAPTCHA to the person with a link to the form", async () => {
    vi.mocked(api.getLatestApplication).mockResolvedValue(
      attempt({ status: "needs_user_action", blockers: ["captcha"] }),
    );
    renderPanel();
    expect(await screen.findByText(/a CAPTCHA/)).toBeTruthy();
    expect(screen.getByRole("link", { name: /Open application/ }).getAttribute("href")).toBe(
      "https://boards.greenhouse.io/acme/jobs/1",
    );
  });

  it("says plainly when the outcome is unknown, and offers another try", async () => {
    vi.mocked(api.getLatestApplication).mockResolvedValue(
      attempt({
        status: "submitted_unverified",
        errorMessage: "We could not confirm that the site received your application.",
      }),
    );
    renderPanel();
    expect(await screen.findByText(/could not confirm/)).toBeTruthy();
    expect(screen.getByText("Check email")).toBeTruthy();
  });
});
