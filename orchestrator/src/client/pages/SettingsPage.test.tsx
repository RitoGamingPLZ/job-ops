import { getDefaultPromptTemplate } from "@shared/prompt-template-definitions.js";
import { createAppSettings } from "@shared/testing/factories.js";
import { type BillingStatusResponse, DEFAULT_USER_PERMISSIONS } from "@shared/types.js";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../api";
import { renderWithQueryClient } from "../test/renderWithQueryClient";
import { SettingsPage } from "./SettingsPage";

const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;

const render = (ui: Parameters<typeof renderWithQueryClient>[0]) => renderWithQueryClient(ui);

vi.mock("../api", () => ({
  getBillingStatus: vi.fn(),
  createBillingCheckout: vi.fn(),
  createBillingPortal: vi.fn(),
  getAppStatus: vi.fn(),
  getSettings: vi.fn(),
  getLlmModels: vi.fn().mockResolvedValue([]),
  getCodexAuthStatus: vi.fn().mockResolvedValue({
    authenticated: false,
    username: null,
    validationMessage:
      "Codex is not authenticated in this container. Run `codex login` and try again.",
    flowStatus: "idle",
    loginInProgress: false,
    verificationUrl: null,
    userCode: null,
    startedAt: null,
    expiresAt: null,
    flowMessage: null,
  }),
  startCodexAuth: vi.fn().mockResolvedValue({
    authenticated: false,
    username: null,
    validationMessage:
      "Codex is not authenticated in this container. Run `codex login` and try again.",
    flowStatus: "running",
    loginInProgress: true,
    verificationUrl: "https://auth.openai.com/codex/device",
    userCode: "ABCD-EFGH",
    startedAt: "2026-04-14T16:00:00.000Z",
    expiresAt: "2026-04-14T16:15:00.000Z",
    flowMessage: "Open the verification URL and enter the one-time code to finish login.",
  }),
  disconnectCodexAuth: vi.fn(),
  updateSettings: vi.fn(),
  clearDatabase: vi.fn(),
  deleteJobsByStatus: vi.fn(),
  getBackups: vi.fn().mockResolvedValue({
    backups: [],
    nextScheduled: null,
    storage: { kind: "local", label: "Local data storage (backups/)" },
  }),
  createManualBackup: vi.fn(),
  downloadBackup: vi.fn(),
  deleteBackup: vi.fn(),
  getCurrentAuthUser: vi.fn().mockResolvedValue({
    id: "user-1",
    username: "test",
    displayName: null,
    isSystemAdmin: false,
    isDisabled: false,
    hasPassword: true,
    mustChangePassword: false,
    workspaceId: "tenant_default",
    workspaceName: "JobOps",
    permissions: {
      ...DEFAULT_USER_PERMISSIONS,
      pipeline: true,
    },
    createdAt: "2026-04-27T00:00:00.000Z",
    updatedAt: "2026-04-27T00:00:00.000Z",
  }),
  listWorkspaceUsers: vi.fn().mockResolvedValue([]),
  createWorkspaceUser: vi.fn(),
  setWorkspaceUserPermissions: vi.fn(),
  setWorkspaceUserDisabled: vi.fn(),
  resetWorkspaceUserPassword: vi.fn(),
  listUserInvitations: vi.fn().mockResolvedValue([]),
  createUserInvitation: vi.fn(),
  deleteUserInvitation: vi.fn(),
  deleteWorkspaceUser: vi.fn(),
  changeOwnPassword: vi.fn(),
  getSsoProviders: vi.fn().mockResolvedValue([]),
  listSsoIdentities: vi.fn().mockResolvedValue([]),
  startSsoLink: vi.fn(),
  unlinkSsoIdentity: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

const baseSettings = createAppSettings({
  profileProjects: [
    {
      id: "proj-1",
      name: "Project One",
      description: "Desc 1",
      date: "2024",
      isVisibleInBase: true,
    },
    {
      id: "proj-2",
      name: "Project Two",
      description: "Desc 2",
      date: "2023",
      isVisibleInBase: false,
    },
  ],
});

const localAppStatus = {
  appMode: "local" as const,
  capabilities: {
    signups: false,
    platformLlm: false,
    quotas: false,
    userEditableLlmSettings: true,
    billing: false,
  },
  hostedTenantConfigured: false,
};

const hostedPlatformLlmStatus = {
  appMode: "hosted" as const,
  capabilities: {
    signups: true,
    platformLlm: true,
    quotas: true,
    userEditableLlmSettings: false,
    billing: true,
  },
  hostedTenantConfigured: true,
};

const renderPage = (initialEntries: string[] = ["/settings"]) => {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <SettingsPage />
    </MemoryRouter>,
  );
};

const getSaveButton = () => screen.getByRole("button", { name: /save changes/i });

const openNavGroup = async (name: RegExp) => {
  const groupButton = await screen.findByRole("button", { name });
  fireEvent.click(groupButton);
};

const clickLastButtonByName = async (name: RegExp) => {
  const buttons = await screen.findAllByRole("button", { name });
  const target = buttons.at(-1);
  expect(target).toBeDefined();
  fireEvent.click(target as HTMLElement);
};

const openModelSection = async () => {
  await openNavGroup(/^ai$/i);
  await clickLastButtonByName(/models/i);
};

const openWritingStyleSection = async () => {
  await openNavGroup(/^ai$/i);
  await clickLastButtonByName(/writing style/i);
};

const openPromptTemplatesSection = async () => {
  await openNavGroup(/^ai$/i);
  await clickLastButtonByName(/prompt templates/i);
};

const openResumePdfSection = async () => {
  await openNavGroup(/^integrations$/i);
  await clickLastButtonByName(/resume pdf/i);
};

const openDisplaySection = async () => {
  await openNavGroup(/^display$/i);
  await clickLastButtonByName(/display preferences/i);
};

const openEnvironmentSection = async () => {
  await openNavGroup(/^workspaces & security$/i);
  await clickLastButtonByName(/workspace access/i);
};

const openScoringSection = async () => {
  await openNavGroup(/^scoring$/i);
  await clickLastButtonByName(/rules.*filters/i);
};

const openDangerZoneSection = async () => {
  await openNavGroup(/^danger zone$/i);
  await clickLastButtonByName(/danger zone/i);
};

async function withSystemAdmin(run: () => Promise<void>) {
  const previous = await vi.mocked(api.getCurrentAuthUser)();
  vi.mocked(api.getCurrentAuthUser).mockResolvedValue({ ...previous, isSystemAdmin: true });
  try {
    await run();
  } finally {
    vi.mocked(api.getCurrentAuthUser).mockResolvedValue(previous);
  }
}

describe("SettingsPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: vi.fn(),
    });
    vi.mocked(api.getAppStatus).mockResolvedValue(localAppStatus);
    vi.mocked(api.getBillingStatus).mockResolvedValue({
      plan: "free",
      platformAiIncluded: false,
      userEditableLlmSettings: true,
      creditMills: 500,
      grantedPlan: null,
      plans: [],
      subscription: null,
      usage: {
        tenantId: "tenant_default",
        userId: "user-1",
        period: "2026-09",
        quotasEnabled: true,
        creditMills: 500,
        spentMills: 0,
        actions: [],
      },
    });
  });

  it("does not show or request billing in local mode", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(baseSettings);
    renderPage();

    await screen.findByRole("heading", { name: "Models" });
    expect(screen.queryByRole("button", { name: /plan.*billing/i })).toBeNull();
    expect(api.getBillingStatus).not.toHaveBeenCalled();
  });

  it("lets the system admin set the daily search switch and hour for every user", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(baseSettings);
    vi.mocked(api.updateSettings).mockResolvedValue(baseSettings);
    const admin = await vi.mocked(api.getCurrentAuthUser)();
    vi.mocked(api.getCurrentAuthUser).mockResolvedValue({ ...admin, isSystemAdmin: true });
    try {
      renderPage();
      await openNavGroup(/^backups$/i);
      await clickLastButtonByName(/^backups$/i);
      fireEvent.click(
        await screen.findByRole("switch", { name: "Run every user's job search daily" }),
      );
      fireEvent.change(screen.getByLabelText("Daily search hour (server local time)"), {
        target: { value: "9" },
      });
      await waitFor(() => expect(getSaveButton()).toBeEnabled());
      fireEvent.click(getSaveButton());
      await waitFor(() =>
        expect(api.updateSettings).toHaveBeenCalledWith(
          expect.objectContaining({
            pipelineScheduleEnabled: true,
            pipelineScheduleHour: 9,
          }),
        ),
      );
    } finally {
      vi.mocked(api.getCurrentAuthUser).mockResolvedValue(admin);
    }
  });

  it("gives non-admin users no daily search schedule to set", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(baseSettings);
    renderPage();

    await screen.findByRole("heading", { name: "Models" });
    expect(screen.queryByRole("button", { name: /^schedule$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^daily search$/i })).not.toBeInTheDocument();
  });

  it("shows server-wide backups to system admins", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(baseSettings);
    vi.mocked(api.getBackups).mockResolvedValueOnce({
      backups: [
        {
          filename: "jobs_manual_2026_11_26_01_00_00.json.gz",
          type: "manual",
          size: 1024,
          createdAt: "2026-11-26T01:00:00.000Z",
        },
      ],
      nextScheduled: null,
      storage: { kind: "r2", label: "Cloudflare R2 (backups/)" },
    });
    vi.mocked(api.downloadBackup).mockResolvedValueOnce(new Blob(["backup-bytes"]));
    const originalCreateObjectUrl = URL.createObjectURL;
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:mock-backup");
    URL.revokeObjectURL = vi.fn();
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    const admin = await vi.mocked(api.getCurrentAuthUser)();
    vi.mocked(api.getCurrentAuthUser).mockResolvedValue({ ...admin, isSystemAdmin: true });
    try {
      renderPage();
      await openNavGroup(/^backups$/i);
      await clickLastButtonByName(/^backups$/i);
      expect(await screen.findByText("Enable automatic backups")).toBeInTheDocument();
      expect(screen.getByText("Backup History")).toBeInTheDocument();
      expect(await screen.findByText("Cloudflare R2 (backups/)")).toBeInTheDocument();
      fireEvent.click(
        screen.getByRole("button", { name: "Download jobs_manual_2026_11_26_01_00_00.json.gz" }),
      );
      await waitFor(() =>
        expect(api.downloadBackup).toHaveBeenCalledWith("jobs_manual_2026_11_26_01_00_00.json.gz"),
      );
    } finally {
      clickSpy.mockRestore();
      URL.createObjectURL = originalCreateObjectUrl;
      URL.revokeObjectURL = originalRevokeObjectUrl;
      vi.mocked(api.getCurrentAuthUser).mockResolvedValue(admin);
    }
  });

  it("does not request system backups for non-admin users", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(baseSettings);
    renderPage();

    await waitFor(() => expect(api.getCurrentAuthUser).toHaveBeenCalled());
    expect(api.getBackups).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("hides workspace admin and danger zone sections from non-admin users", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(baseSettings);
    renderPage(["/settings#danger-zone"]);

    await waitFor(() => expect(api.getCurrentAuthUser).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: /danger zone/i })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /workspaces & security/i }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Clear Entire Database")).not.toBeInTheDocument();

    const search = await screen.findByLabelText(/search settings/i);
    fireEvent.change(search, { target: { value: "danger zone" } });
    expect(screen.queryByRole("button", { name: /danger zone/i })).not.toBeInTheDocument();

    fireEvent.change(search, { target: { value: "single sign-on" } });
    expect(
      screen.queryByRole("button", { name: /workspaces & security/i }),
    ).not.toBeInTheDocument();
  });

  afterAll(() => {
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: originalScrollIntoView,
    });
  });

  it("saves trimmed model overrides", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(baseSettings);
    vi.mocked(api.updateSettings).mockResolvedValue({
      ...baseSettings,
      model: {
        value: "gpt-4",
        default: baseSettings.model.default,
        override: "gpt-4",
      },
    });

    renderPage();
    await openModelSection();

    const modelInput = screen.getByLabelText(/default model/i);
    await waitFor(() => expect(modelInput).toBeEnabled());
    fireEvent.change(modelInput, { target: { value: "  gpt-4  " } });

    const saveButton = getSaveButton();
    await waitFor(() => expect(saveButton).toBeEnabled());

    fireEvent.click(saveButton);

    await waitFor(() => expect(api.updateSettings).toHaveBeenCalled());
    expect(api.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "gpt-4",
      }),
    );
    expect(toast.success).toHaveBeenCalledWith("Settings saved");
  });

  it("starts codex sign-in from model settings", () =>
    withSystemAdmin(async () => {
      vi.mocked(api.getSettings).mockResolvedValue(
        createAppSettings({
          llmProvider: {
            value: "codex",
            default: "codex",
            override: "codex",
          },
        }),
      );

      renderPage();
      await openModelSection();

      await waitFor(() => expect(api.getCodexAuthStatus).toHaveBeenCalled());

      const startButton = await screen.findByRole("button", {
        name: /start sign-in/i,
      });
      fireEvent.click(startButton);

      await waitFor(() => expect(api.startCodexAuth).toHaveBeenCalled());
      expect(await screen.findByText(/ABCD-EFGH/)).toBeInTheDocument();
      const openVerificationLink = await screen.findByRole("link", {
        name: /open verification page/i,
      });
      expect(openVerificationLink).toHaveAttribute("href", "https://auth.openai.com/codex/device");
    }));

  it("hides stale codex device code after login completes", () =>
    withSystemAdmin(async () => {
      vi.mocked(api.getSettings).mockResolvedValue(
        createAppSettings({
          llmProvider: {
            value: "codex",
            default: "codex",
            override: "codex",
          },
        }),
      );
      vi.mocked(api.getCodexAuthStatus).mockResolvedValueOnce({
        authenticated: false,
        username: null,
        validationMessage:
          "Codex is not authenticated in this container. Run `codex login` and try again.",
        flowStatus: "completed",
        loginInProgress: false,
        verificationUrl: "https://auth.openai.com/codex/device",
        userCode: "ABCD-EFGH",
        startedAt: "2026-04-14T16:00:00.000Z",
        expiresAt: "2026-04-14T16:15:00.000Z",
        flowMessage: "Codex login completed.",
      });

      renderPage();
      await openModelSection();

      expect(
        await screen.findByText(
          "Codex is not authenticated in this container. Run `codex login` and try again.",
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText("Codex login completed.")).not.toBeInTheDocument();
      expect(screen.queryByText(/ABCD-EFGH/)).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /check status/i })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: /start sign-in/i })).toBeInTheDocument();
    }));

  it("shows validation error for too long model override", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(baseSettings);

    renderPage();
    await openModelSection();

    const modelInput = screen.getByLabelText(/default model/i);
    await waitFor(() => expect(modelInput).toBeEnabled());

    // Change to > 200 chars
    fireEvent.change(modelInput, { target: { value: "a".repeat(201) } });

    // Should see error message
    expect(await screen.findByText(/(?:at most 200|<=200)/i)).toBeInTheDocument();

    // Save button should be disabled due to validation error (isValid will be false)
    const saveButton = getSaveButton();
    expect(saveButton).toBeDisabled();
  });

  it("clears jobs by status and summarizes results", () =>
    withSystemAdmin(async () => {
      vi.mocked(api.getSettings).mockResolvedValue(baseSettings);
      vi.mocked(api.deleteJobsByStatus).mockResolvedValue({
        message: "",
        count: 2,
      });

      renderPage();

      await openDangerZoneSection();

      const clearSelectedButton = await screen.findByRole("button", {
        name: /clear selected/i,
      });
      fireEvent.click(clearSelectedButton);

      const confirmButton = await screen.findByRole("button", {
        name: /clear 1 status/i,
      });
      fireEvent.click(confirmButton);

      await waitFor(() => expect(api.deleteJobsByStatus).toHaveBeenCalledWith("discovered"));
      expect(toast.success).toHaveBeenCalledWith(
        "Jobs cleared",
        expect.objectContaining({
          description: "Deleted 2 jobs: 2 discovered",
        }),
      );
    }));

  it("enables save button when model is changed", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(baseSettings);
    renderPage();
    const saveButton = getSaveButton();
    expect(saveButton).toBeDisabled();
    await openModelSection();

    const modelInput = screen.getByLabelText(/default model/i);
    // Wait for the query to resolve and input to be enabled
    await waitFor(() => expect(modelInput).toBeEnabled());

    fireEvent.change(modelInput, { target: { value: "new-model" } });
    await waitFor(() => expect(saveButton).toBeEnabled());
  });

  it("saves a paid tailoring provider while the default provider stays local", async () => {
    const localSettings = createAppSettings({
      model: {
        value: "llama3.2",
        default: "llama3.2",
        override: "llama3.2",
      },
      llmProvider: {
        value: "ollama",
        default: "ollama",
        override: "ollama",
      },
      llmBaseUrl: {
        value: "http://localhost:11434",
        default: "http://localhost:11434",
        override: null,
      },
    });
    vi.mocked(api.getSettings).mockResolvedValue(localSettings);
    vi.mocked(api.updateSettings).mockResolvedValue(localSettings);

    renderPage();
    await openModelSection();
    await clickLastButtonByName(/tailoring/i);

    const providerSelectors = await screen.findAllByRole("combobox", {
      name: /provider/i,
    });
    fireEvent.click(providerSelectors.at(-1) as HTMLElement);
    fireEvent.click(await screen.findByText("OpenAI"));

    const purposeModels = screen.getAllByLabelText(/^model$/i);
    fireEvent.change(purposeModels.at(-1) as HTMLElement, {
      target: { value: "gpt-5.4-mini" },
    });
    fireEvent.change(screen.getByLabelText(/^api key$/i), {
      target: { value: "sk-tailoring" },
    });

    fireEvent.click(getSaveButton());

    await waitFor(() => expect(api.updateSettings).toHaveBeenCalled());
    expect(api.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        llmPurposeOverrides: {
          tailoring: { provider: "openai", model: "gpt-5.4-mini" },
        },
        llmPurposeApiKeys: { tailoring: "sk-tailoring" },
      }),
    );
  });

  it("treats blank purpose API key input as a no-op", async () => {
    const localSettings = createAppSettings({
      model: {
        value: "llama3.2",
        default: "llama3.2",
        override: "llama3.2",
      },
      llmProvider: {
        value: "ollama",
        default: "ollama",
        override: "ollama",
      },
      llmBaseUrl: {
        value: "http://localhost:11434",
        default: "http://localhost:11434",
        override: null,
      },
    });
    vi.mocked(api.getSettings).mockResolvedValue(localSettings);
    vi.mocked(api.updateSettings).mockResolvedValue(localSettings);

    renderPage();
    await openModelSection();
    await clickLastButtonByName(/tailoring/i);

    const providerSelectors = await screen.findAllByRole("combobox", {
      name: /provider/i,
    });
    fireEvent.click(providerSelectors.at(-1) as HTMLElement);
    fireEvent.click(await screen.findByText("OpenAI"));
    fireEvent.change(screen.getByLabelText(/^api key$/i), {
      target: { value: "   " },
    });

    fireEvent.click(getSaveButton());

    await waitFor(() => expect(api.updateSettings).toHaveBeenCalled());
    expect(api.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        llmPurposeOverrides: {
          tailoring: { provider: "openai" },
        },
        llmPurposeApiKeys: {},
      }),
    );
  });

  it("shows the selected purpose provider base URL as current", () =>
    withSystemAdmin(async () => {
      const localSettings = createAppSettings({
        llmProvider: {
          value: "ollama",
          default: "ollama",
          override: "ollama",
        },
        llmBaseUrl: {
          value: "http://localhost:11434",
          default: "http://localhost:11434",
          override: null,
        },
      });
      vi.mocked(api.getSettings).mockResolvedValue(localSettings);

      renderPage();
      await openModelSection();
      await clickLastButtonByName(/tailoring/i);

      const providerSelectors = await screen.findAllByRole("combobox", {
        name: /provider/i,
      });
      fireEvent.click(providerSelectors.at(-1) as HTMLElement);
      fireEvent.click(await screen.findByText("LM Studio"));

      expect(await screen.findByText("http://localhost:1234")).toBeVisible();
    }));

  it("clears stale model overrides when the provider changes", () =>
    withSystemAdmin(async () => {
      vi.mocked(api.getSettings).mockResolvedValue(
        createAppSettings({
          model: {
            value: "google/gemini-3-flash-preview",
            default: "google/gemini-3-flash-preview",
            override: "google/gemini-3-flash-preview",
          },
          modelScorer: { value: "google/gemini-3-flash-preview", override: null },
          modelTailoring: {
            value: "google/gemini-3-flash-preview",
            override: "google/gemini-3-flash-preview",
          },
          modelProjectSelection: {
            value: "google/gemini-3-flash-preview",
            override: null,
          },
          llmProvider: { value: "gemini", default: "gemini", override: "gemini" },
          llmPurposeOverrides: {
            value: {
              scoring: { model: "google/gemini-3-flash-preview" },
              tailoring: {
                provider: "openai_compatible",
                baseUrl: "https://synthetic.example/v1",
                model: "tailoring-custom-model",
              },
              projectSelection: {
                baseUrl: "https://generativelanguage.googleapis.com",
                model: "google/gemini-3-flash-preview",
              },
            },
            default: {},
            override: {
              scoring: { model: "google/gemini-3-flash-preview" },
              tailoring: {
                provider: "openai_compatible",
                baseUrl: "https://synthetic.example/v1",
                model: "tailoring-custom-model",
              },
              projectSelection: {
                baseUrl: "https://generativelanguage.googleapis.com",
                model: "google/gemini-3-flash-preview",
              },
            },
          },
        }),
      );
      vi.mocked(api.updateSettings).mockResolvedValue(baseSettings);

      renderPage();
      await openModelSection();

      // Draft secrets must survive clearing inherited-provider purpose fields.
      fireEvent.change(screen.getByLabelText(/^llm api key$/i), {
        target: { value: "synthetic-default-key" },
      });
      await clickLastButtonByName(/tailoring/i);
      fireEvent.change(screen.getByLabelText(/^api key$/i), {
        target: { value: "synthetic-purpose-key" },
      });
      await clickLastButtonByName(/tailoring/i);

      fireEvent.click(screen.getByRole("combobox", { name: /provider/i }));
      fireEvent.click(await screen.findByText("OpenAI"));

      const preview = within(
        screen.getByText("Configuration preview").parentElement as HTMLElement,
      );
      const previewValue = (label: string) =>
        preview.getByText(label, { exact: true }).nextElementSibling;
      expect(previewValue("Scoring provider")).toHaveTextContent("openai");
      expect(previewValue("Scoring model")).toHaveTextContent("gpt-5.4-mini");
      expect(previewValue("Project selection")).toHaveTextContent("gpt-5.4-mini");
      expect(previewValue("Tailoring model")).toHaveTextContent("tailoring-custom-model");
      await clickLastButtonByName(/^scoring/i);
      const scoringModel = screen.getByLabelText(/^model$/i);
      expect(
        within(scoringModel.parentElement as HTMLElement).getByText(/^Current:/),
      ).toHaveTextContent("gpt-5.4-mini");
      expect(scoringModel).toHaveValue("");
      await clickLastButtonByName(/tailoring/i);
      const tailoringModel = screen.getByLabelText(/^model$/i);
      expect(
        within(tailoringModel.parentElement as HTMLElement).getByText("tailoring-custom-model", {
          exact: true,
        }),
      ).toHaveTextContent("tailoring-custom-model");
      expect(screen.getByLabelText(/^api key$/i)).toHaveValue("synthetic-purpose-key");
      expect(screen.getByLabelText(/^base url$/i)).toHaveValue("https://synthetic.example/v1");
      expect(screen.getByLabelText(/^llm api key$/i)).toHaveValue("synthetic-default-key");

      const saveButton = getSaveButton();
      await waitFor(() => expect(saveButton).toBeEnabled());
      fireEvent.click(saveButton);

      await waitFor(() => expect(api.updateSettings).toHaveBeenCalled());
      expect(api.updateSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          llmProvider: "openai",
          model: null,
          llmApiKey: "synthetic-default-key",
          llmPurposeApiKeys: { tailoring: "synthetic-purpose-key" },
          modelScorer: null,
          modelTailoring: null,
          modelProjectSelection: null,
          llmPurposeOverrides: {
            tailoring: {
              provider: "openai_compatible",
              baseUrl: "https://synthetic.example/v1",
              model: "tailoring-custom-model",
            },
          },
        }),
      );
    }));

  it("opens billing after checkout and refreshes until the plan is active", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(baseSettings);
    vi.mocked(api.getAppStatus).mockResolvedValue(hostedPlatformLlmStatus);
    const waiting: BillingStatusResponse = {
      plan: "free",
      platformAiIncluded: true,
      userEditableLlmSettings: false,
      creditMills: 1_000,
      grantedPlan: null,
      plans: [],
      subscription: null,
      usage: {
        tenantId: "tenant_default",
        userId: "user-1",
        period: "2026-12",
        quotasEnabled: true,
        creditMills: 1_000,
        spentMills: 0,
        actions: [],
      },
    };
    vi.mocked(api.getBillingStatus)
      .mockResolvedValueOnce(waiting)
      .mockResolvedValue({
        ...waiting,
        plan: "starter",
        subscription: { status: "active", currentPeriodEnd: null, cancelAtPeriodEnd: false },
      });

    renderPage(["/settings?billing=success"]);

    expect(await screen.findByText(/Waiting for Stripe/)).toBeInTheDocument();
    expect(
      await screen.findByText(/Your Starter plan is active/, {}, { timeout: 4_000 }),
    ).toBeInTheDocument();
  });

  it("does not mark model settings dirty on initial load when provider comes from effective settings", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(baseSettings);

    renderPage();
    await openModelSection();

    const saveButton = getSaveButton();
    await waitFor(() => expect(saveButton).toBeDisabled());
  });

  it("hides model settings and defaults to writing style for hosted platform LLM", async () => {
    vi.mocked(api.getAppStatus).mockResolvedValue(hostedPlatformLlmStatus);
    vi.mocked(api.getBillingStatus).mockResolvedValue({
      plan: "pro",
      platformAiIncluded: true,
      userEditableLlmSettings: false,
      creditMills: 500,
      grantedPlan: null,
      plans: [],
      subscription: {
        status: "active",
        currentPeriodEnd: 1_800_000_000,
        cancelAtPeriodEnd: false,
      },
      usage: {
        tenantId: "tenant_default",
        userId: "user-1",
        period: "2026-09",
        quotasEnabled: true,
        creditMills: 500,
        spentMills: 0,
        actions: [],
      },
    });
    vi.mocked(api.getSettings).mockResolvedValue(baseSettings);

    render(
      <MemoryRouter initialEntries={["/settings#model"]}>
        <SettingsPage />
      </MemoryRouter>,
    );

    await openNavGroup(/^ai$/i);

    expect(screen.queryByRole("button", { name: /models/i })).toBeNull();
    expect(await screen.findByText("Current plan")).toBeInTheDocument();
  });

  it("does not clear the model override when saving an unrelated setting", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(
      createAppSettings({
        model: {
          value: "gpt-4.1-mini",
          default: "gpt-4o",
          override: "gpt-4.1-mini",
        },
        llmProvider: {
          value: "openai",
          default: "openai",
          override: null,
        },
      }),
    );
    vi.mocked(api.updateSettings).mockResolvedValue(
      createAppSettings({
        model: {
          value: "gpt-4.1-mini",
          default: "gpt-4o",
          override: "gpt-4.1-mini",
        },
        llmProvider: {
          value: "openai",
          default: "openai",
          override: null,
        },
        renderMarkdownInJobDescriptions: {
          value: false,
          default: true,
          override: false,
        },
      }),
    );

    renderPage();

    await openDisplaySection();
    fireEvent.click(screen.getByLabelText(/render markdown/i));

    const saveButton = getSaveButton();
    await waitFor(() => expect(saveButton).toBeEnabled());
    fireEvent.click(saveButton);

    await waitFor(() => expect(api.updateSettings).toHaveBeenCalled());
    expect(api.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "gpt-4.1-mini",
        renderMarkdownInJobDescriptions: false,
      }),
    );
  });

  it("hides pipeline tuning sections that moved to run modal", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(baseSettings);
    renderPage();

    await openModelSection();
    expect(screen.queryByRole("button", { name: /adzuna extractor/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /jobindex extractor/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /search terms/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /jobspy scraper/i })).not.toBeInTheDocument();
  });

  it("enables save button when display setting is changed", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(baseSettings);
    renderPage();
    const saveButton = getSaveButton();

    await openDisplaySection();
    const markdownCheckbox = screen.getByLabelText(/render markdown/i);
    fireEvent.click(markdownCheckbox);
    await waitFor(() => expect(saveButton).toBeEnabled());
  });

  it("saves the PDF paper size from the Resume PDF section", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(baseSettings);
    vi.mocked(api.updateSettings).mockResolvedValue(
      createAppSettings({
        pdfPaperSize: { value: "letter", default: "auto", override: "letter" },
      }),
    );

    renderPage();
    await openResumePdfSection();

    const paperSizeSelect = screen.getByRole("combobox", {
      name: /paper size/i,
    });
    await waitFor(() => expect(paperSizeSelect).toBeEnabled());
    expect(paperSizeSelect).toHaveTextContent("Renderer default");

    fireEvent.click(paperSizeSelect);
    fireEvent.click(await screen.findByText("US Letter"));

    const saveButton = getSaveButton();
    await waitFor(() => expect(saveButton).toBeEnabled());
    fireEvent.click(saveButton);

    await waitFor(() => expect(api.updateSettings).toHaveBeenCalled());
    expect(api.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({ pdfPaperSize: "letter" }),
    );
  });

  it("saves the writing language mode through the settings page", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(baseSettings);
    vi.mocked(api.updateSettings).mockResolvedValue(
      createAppSettings({
        chatStyleLanguageMode: {
          value: "match-resume",
          default: "manual",
          override: "match-resume",
        },
      }),
    );

    renderPage();
    await openWritingStyleSection();

    fireEvent.click(screen.getByRole("combobox", { name: /output language/i }));
    fireEvent.click(await screen.findByText("Match current resume language"));

    expect(screen.queryByRole("combobox", { name: /specific language/i })).not.toBeInTheDocument();

    const saveButton = getSaveButton();
    await waitFor(() => expect(saveButton).toBeEnabled());
    fireEvent.click(saveButton);

    await waitFor(() => expect(api.updateSettings).toHaveBeenCalled());
    expect(api.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        chatStyleLanguageMode: "match-resume",
        chatStyleManualLanguage: null,
      }),
    );
  });

  it("saves the match job description language mode through the settings page", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(baseSettings);
    vi.mocked(api.updateSettings).mockResolvedValue(
      createAppSettings({
        chatStyleLanguageMode: {
          value: "match-job-description",
          default: "manual",
          override: "match-job-description",
        },
      }),
    );

    renderPage();
    await openWritingStyleSection();

    fireEvent.click(screen.getByRole("combobox", { name: /output language/i }));
    fireEvent.click(await screen.findByText("Match job description"));

    expect(screen.queryByRole("combobox", { name: /specific language/i })).not.toBeInTheDocument();

    const saveButton = getSaveButton();
    await waitFor(() => expect(saveButton).toBeEnabled());
    fireEvent.click(saveButton);

    await waitFor(() => expect(api.updateSettings).toHaveBeenCalled());
    expect(api.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        chatStyleLanguageMode: "match-job-description",
        chatStyleManualLanguage: null,
      }),
    );
  });

  it("saves the Ghostwriter Stop Slop toggle through the settings page", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(baseSettings);
    vi.mocked(api.updateSettings).mockResolvedValue(
      createAppSettings({
        ghostwriterStopSlopEnabled: {
          value: true,
          default: false,
          override: true,
        },
      }),
    );

    renderPage();
    await openWritingStyleSection();

    const stopSlopCheckbox = screen.getByLabelText(/use stop slop for ghostwriter/i);
    expect(stopSlopCheckbox).not.toBeChecked();

    fireEvent.click(stopSlopCheckbox);

    const saveButton = getSaveButton();
    await waitFor(() => expect(saveButton).toBeEnabled());
    fireEvent.click(saveButton);

    await waitFor(() => expect(api.updateSettings).toHaveBeenCalled());
    expect(api.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        ghostwriterStopSlopEnabled: true,
      }),
    );
  });

  it("does not render legacy Basic Auth controls in environment settings", () =>
    withSystemAdmin(async () => {
      vi.mocked(api.getSettings).mockResolvedValue(baseSettings);
      renderPage();

      await openEnvironmentSection();
      expect(screen.queryByLabelText(/enable authentication/i)).toBeNull();
      expect(screen.queryByPlaceholderText("username")).toBeNull();
    }));

  it("finds workspace access by searching for single sign-on", () =>
    withSystemAdmin(async () => {
      vi.mocked(api.getSettings).mockResolvedValue(baseSettings);
      renderPage();

      const search = await screen.findByLabelText(/search settings/i);
      fireEvent.change(search, { target: { value: "single sign-on" } });

      expect(await screen.findAllByRole("button", { name: /workspace access/i })).not.toHaveLength(
        0,
      );
      expect(screen.queryAllByRole("button", { name: /display preferences/i })).toHaveLength(0);
    }));

  it("saves blocked company keywords from scoring settings", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(baseSettings);
    vi.mocked(api.updateSettings).mockResolvedValue({
      ...baseSettings,
      blockedCompanyKeywords: {
        value: ["staffing"],
        default: [],
        override: ["staffing"],
      },
    });

    renderPage();

    await openScoringSection();

    const input = screen.getByPlaceholderText('e.g. "recruitment", "staffing"');
    fireEvent.change(input, { target: { value: "staffing" } });
    fireEvent.keyDown(input, { key: "Enter" });

    const saveButton = getSaveButton();
    await waitFor(() => expect(saveButton).toBeEnabled());
    fireEvent.click(saveButton);

    await waitFor(() => expect(api.updateSettings).toHaveBeenCalled());
    expect(api.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        blockedCompanyKeywords: ["staffing"],
      }),
    );
  });

  it("saves auto-skip score threshold from scoring settings", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(baseSettings);
    vi.mocked(api.updateSettings).mockResolvedValue({
      ...baseSettings,
      autoSkipScoreThreshold: {
        value: 42,
        default: null,
        override: 42,
      },
    });

    renderPage();

    await openScoringSection();

    const input = screen.getByLabelText(/auto-skip score threshold/i);
    fireEvent.change(input, { target: { value: "42" } });

    const saveButton = getSaveButton();
    await waitFor(() => expect(saveButton).toBeEnabled());
    fireEvent.click(saveButton);

    await waitFor(() => expect(api.updateSettings).toHaveBeenCalled());
    expect(api.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        autoSkipScoreThreshold: 42,
      }),
    );
  });

  it("sends null for both numeric limit fields on reset-to-default", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(
      createAppSettings({
        chatStyleSummaryMaxWords: {
          value: 35,
          default: null,
          override: 35,
        },
        chatStyleMaxKeywordsPerSkill: {
          value: 8,
          default: null,
          override: 8,
        },
      }),
    );
    vi.mocked(api.updateSettings).mockResolvedValue(baseSettings);

    renderPage();

    const resetButton = await screen.findByRole("button", {
      name: /reset to default/i,
    });
    fireEvent.click(resetButton);

    await waitFor(() => expect(api.updateSettings).toHaveBeenCalled());
    expect(api.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        chatStyleSummaryMaxWords: null,
        chatStyleMaxKeywordsPerSkill: null,
      }),
    );
  });

  it("does not expose global scoring instructions in scoring settings", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(baseSettings);

    renderPage();

    await openScoringSection();

    expect(screen.queryByLabelText(/scoring instructions/i)).not.toBeInTheDocument();
  });

  it("saves a custom resume generation template", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(baseSettings);
    vi.mocked(api.updateSettings).mockResolvedValue(baseSettings);
    renderPage();
    await openPromptTemplatesSection();
    fireEvent.change(screen.getByLabelText(/resume generation prompt/i), {
      target: { value: "Custom library selection instructions" },
    });
    const saveButton = getSaveButton();
    await waitFor(() => expect(saveButton).toBeEnabled());
    fireEvent.click(saveButton);
    await waitFor(() =>
      expect(api.updateSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          resumeGenerationPromptTemplate: "Custom library selection instructions",
        }),
      ),
    );
  });
  it("resets the resume generation template to its default without storing an override", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(
      createAppSettings({
        resumeGenerationPromptTemplate: {
          value: "Custom selection",
          default: getDefaultPromptTemplate("resumeGenerationPromptTemplate"),
          override: "Custom selection",
        },
      }),
    );
    vi.mocked(api.updateSettings).mockResolvedValue(baseSettings);
    renderPage();
    await openPromptTemplatesSection();
    fireEvent.click(screen.getByRole("button", { name: /reset all prompts/i }));
    const saveButton = getSaveButton();
    await waitFor(() => expect(saveButton).toBeEnabled());
    fireEvent.click(saveButton);
    await waitFor(() =>
      expect(api.updateSettings).toHaveBeenCalledWith(
        expect.objectContaining({ resumeGenerationPromptTemplate: null }),
      ),
    );
  });
  it("serializes prompt templates back to null when reset to defaults", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(
      createAppSettings({
        ghostwriterSystemPromptTemplate: {
          value: "Custom Ghostwriter",
          default: getDefaultPromptTemplate("ghostwriterSystemPromptTemplate"),
          override: "Custom Ghostwriter",
        },
      }),
    );
    vi.mocked(api.updateSettings).mockResolvedValue(baseSettings);

    renderPage();

    await openPromptTemplatesSection();

    fireEvent.click(screen.getAllByRole("button", { name: /^reset$/i })[0]);

    const saveButton = getSaveButton();
    await waitFor(() => expect(saveButton).toBeEnabled());
    fireEvent.click(saveButton);

    await waitFor(() => expect(api.updateSettings).toHaveBeenCalled());
    expect(api.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        ghostwriterSystemPromptTemplate: null,
      }),
    );
  });

  it("restricts LLM providers, hides Base URL, masks keys, and shows defaultModelStatus for non-admin users", async () => {
    const previous = await vi.mocked(api.getCurrentAuthUser)();
    try {
      vi.mocked(api.getCurrentAuthUser).mockResolvedValue({
        ...previous,
        isSystemAdmin: false,
        permissions: { ...previous.permissions, defaultModel: false },
      });
      vi.mocked(api.getSettings).mockResolvedValue(
        createAppSettings({
          llmProvider: { value: "openai", default: "openai", override: "openai" },
          llmApiKeyHint: null,
        }),
      );

      renderPage();
      await openModelSection();

      expect(await screen.findByText("Personal API key required")).toBeInTheDocument();
      expect(screen.queryByLabelText(/base url/i)).not.toBeInTheDocument();

      const providerCombobox = screen.getByRole("combobox", { name: /provider/i });
      fireEvent.click(providerCombobox);
      expect(screen.queryByRole("option", { name: "Ollama" })).not.toBeInTheDocument();
      expect(screen.queryByRole("option", { name: "LiteLLM" })).not.toBeInTheDocument();
      expect(screen.queryByRole("option", { name: "Codex" })).not.toBeInTheDocument();
      expect(screen.getByRole("option", { name: "OpenAI" })).toBeInTheDocument();

      vi.mocked(api.getSettings).mockResolvedValue(
        createAppSettings({
          llmProvider: { value: "openai", default: "openai", override: "openai" },
          llmApiKeyHint: "********",
        }),
      );
      vi.mocked(api.getCurrentAuthUser).mockResolvedValue({
        ...previous,
        isSystemAdmin: false,
        permissions: { ...previous.permissions, defaultModel: true },
      });
      renderPage(["/settings#model"]);
      await waitFor(() =>
        expect(screen.getAllByText(/default ai model/i).length).toBeGreaterThan(0),
      );
      expect((await screen.findAllByText("••••••••")).length).toBeGreaterThan(0);
    } finally {
      vi.mocked(api.getCurrentAuthUser).mockResolvedValue(previous);
    }
  });
});
