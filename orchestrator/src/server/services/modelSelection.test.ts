import {
  buildCandidateExperienceContext,
  buildCandidateTailoringContext,
} from "./candidate-experience";

vi.mock("./candidate-experience", () => ({
  buildCandidateExperienceContext: vi.fn(),
  buildCandidateTailoringContext: vi.fn(),
}));

import { getTenantId, runWithRequestContext } from "@infra/request-context";
// src/server/services/modelSelection.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as settingsRepo from "../repositories/settings";
import { getSystemAdminTenantId } from "../repositories/users";
import { getCurrentAccountEntitlements } from "./account-entitlements";
import {
  createConfiguredLlmService,
  resolveLlmModel,
  resolveLlmRuntimeSettings,
} from "./modelSelection";
import { scoreJobSuitability } from "./scorer";
import { canUseDefaultModel, isOperatorContext } from "./server-credentials";
import { getEffectiveSettings } from "./settings";

vi.mock("./server-credentials", () => ({
  canUseDefaultModel: vi.fn(),
  isOperatorContext: vi.fn(),
}));

// Mock the settings repository
vi.mock("../repositories/settings", () => ({
  getAllSettings: vi.fn(),
  getSetting: vi.fn(),
}));

vi.mock("../repositories/users", () => ({
  getSystemAdminTenantId: vi.fn(),
}));

vi.mock("./settings", () => ({
  getEffectiveSettings: vi.fn(),
}));

vi.mock("./account-entitlements", () => ({
  getCurrentAccountEntitlements: vi.fn(),
  FREE_HOSTED_MONTHLY_LIMITS: {},
}));

const TEST_JSON_SCHEMA = {
  name: "test",
  schema: {
    type: "object" as const,
    properties: {},
    required: [] as string[],
    additionalProperties: false,
  },
};

describe("Model Selection Logic", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(canUseDefaultModel).mockResolvedValue(true);
    vi.mocked(isOperatorContext).mockResolvedValue(true);
    vi.mocked(buildCandidateExperienceContext).mockResolvedValue(null);
    vi.mocked(buildCandidateTailoringContext).mockResolvedValue({
      experience: null,
      skills: null,
    });
    // Set environment variables to ensure we don't hit early exits
    process.env = {
      ...originalEnv,
      OPENROUTER_API_KEY: "test-key",
      MODEL: "env-model",
    };
    delete process.env.JOBOPS_APP_MODE;
    delete process.env.JOBOPS_HOSTED_TENANT_ID;
    vi.mocked(getCurrentAccountEntitlements).mockResolvedValue({
      plan: "free",
      platformAiIncluded: false,
      userEditableLlmSettings: true,
      creditMills: 500,
      grantedPlan: null,
      subscription: null,
    });

    vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
      llmApiKey: "test-key",
    });
    vi.mocked(settingsRepo.getSetting).mockResolvedValue(null);
    vi.mocked(getEffectiveSettings).mockResolvedValue({
      model: { value: "env-model", default: "env-model", override: null },
      modelScorer: { value: "env-model", override: null },
      modelTailoring: { value: "env-model", override: null },
      modelProjectSelection: { value: "env-model", override: null },
      llmProvider: {
        value: "openrouter",
        default: "openrouter",
        override: null,
      },
      llmBaseUrl: {
        value: "https://openrouter.ai/api/v1",
        default: "https://openrouter.ai/api/v1",
        override: null,
      },
      scoringInstructions: { value: "", default: "", override: null },
      penalizeMissingSalary: { value: false, default: false, override: null },
      missingSalaryPenalty: { value: 10, default: 10, override: null },
    } as any);

    // Mock global fetch to capture the request and return a dummy success response
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        output_text: JSON.stringify({
          score: 50,
          explanation: "ok",
          summary: "sum",
          headline: "head",
          skills: [],
          selectedProjectIds: ["1"],
        }),
        choices: [
          {
            message: {
              content: JSON.stringify({
                score: 50,
                explanation: "ok",
                summary: "sum",
                headline: "head",
                skills: [],
                selectedProjectIds: ["1"],
              }),
            },
          },
        ],
      }),
    });
  });

  describe("Hosted AI entitlement boundary", () => {
    beforeEach(() => {
      process.env.JOBOPS_APP_MODE = "hosted";
      process.env.JOBOPS_HOSTED_TENANT_ID = "tenant_hosted";
      process.env.JOBOPS_HOSTED_PLATFORM_LLM_ENABLED = "true";
      process.env.LLM_PROVIDER = "openai";
      process.env.LLM_API_KEY = "sk-platform";
      process.env.MODEL = "platform-model";
    });

    it("uses stored BYOK but never platform environment credentials for Free", async () => {
      vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
        llmProvider: "openai",
        model: "user-model",
        llmApiKey: "sk-user",
      });

      await expect(resolveLlmRuntimeSettings()).resolves.toMatchObject({
        provider: "openai",
        model: "user-model",
        apiKey: "sk-user",
        allowEnvironmentCredentials: false,
        allowCliProviders: false,
      });

      vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
        llmProvider: "openai",
      });
      await expect(resolveLlmRuntimeSettings()).resolves.toMatchObject({
        provider: "openai",
        apiKey: null,
      });
    });

    it.each([
      ["openai", null, null, "gpt-5.4-mini"],
      ["openrouter", null, null, "google/gemini-3-flash-preview"],
      ["openai", "gpt-purpose", "gpt-legacy", "gpt-purpose"],
      ["openai", null, "gpt-legacy", "gpt-legacy"],
    ])(
      "resolves hosted scoring provider %s with purpose model %s and legacy model %s",
      async (provider, purposeModel, legacyModel, expectedModel) => {
        vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
          llmProvider: "openrouter",
          model: "google/gemini-3-flash-preview",
          llmApiKey: "synthetic-global-key",
          llmPurposeOverrides: JSON.stringify({
            scoring: { provider, model: purposeModel },
          }),
          llmPurposeApiKeys: JSON.stringify({ scoring: "synthetic-scoring-key" }),
          ...(legacyModel ? { modelScorer: legacyModel } : {}),
        });
        const envBefore = { ...process.env };
        await expect(resolveLlmRuntimeSettings("scoring")).resolves.toMatchObject({
          provider,
          model: expectedModel,
          apiKey: "synthetic-scoring-key",
          allowEnvironmentCredentials: false,
          allowCliProviders: false,
        });
        await expect(resolveLlmModel("scoring")).resolves.toBe(expectedModel);
        expect(process.env).toEqual(envBefore);
        expect(global.fetch).not.toHaveBeenCalled();
      },
    );

    it("resolves native Gemini scoring with its default model, native endpoint and scoped BYOK key", async () => {
      vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
        llmProvider: "openai",
        model: "gpt-global-model",
        llmApiKey: "synthetic-global-key",
        llmPurposeOverrides: JSON.stringify({
          scoring: { provider: "gemini" },
        }),
        llmPurposeApiKeys: JSON.stringify({
          scoring: "synthetic-google-ai-studio-key",
        }),
      });
      const envBefore = { ...process.env };
      await expect(resolveLlmRuntimeSettings("scoring")).resolves.toEqual({
        provider: "gemini",
        model: "google/gemini-3.1-flash-lite",
        baseUrl: "https://generativelanguage.googleapis.com",
        apiKey: "synthetic-google-ai-studio-key",
        allowEnvironmentCredentials: false,
        allowCliProviders: false,
      });
      expect(process.env).toEqual(envBefore);
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it.each(["codex", "gemini_cli", "claude_cli", "ollama", "lmstudio"])(
      "cannot select restricted provider %s for Free",
      async (llmProvider) => {
        vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
          llmProvider,
        });

        await expect(resolveLlmRuntimeSettings()).resolves.toMatchObject({
          provider: "openrouter",
          apiKey: null,
          allowCliProviders: false,
        });
      },
    );

    it("uses platform provider, model, and credentials for hosted Free", async () => {
      vi.mocked(getCurrentAccountEntitlements).mockResolvedValue({
        plan: "free",
        platformAiIncluded: true,
        userEditableLlmSettings: false,
        creditMills: 500,
        grantedPlan: null,
        subscription: null,
      });
      vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
        llmProvider: "openrouter",
        model: "user-model",
        llmApiKey: "sk-user",
        llmPurposeOverrides: JSON.stringify({
          scoring: { provider: "anthropic", model: "user-scoring-model" },
        }),
        llmPurposeApiKeys: JSON.stringify({ scoring: "sk-user-scoring" }),
      });

      await expect(resolveLlmRuntimeSettings("scoring")).resolves.toMatchObject({
        provider: "openai",
        model: "platform-model",
        apiKey: "sk-platform",
        allowEnvironmentCredentials: true,
        allowCliProviders: true,
      });
    });
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  describe("Scoring Service", () => {
    it("should use scoring specific model when set", async () => {
      vi.mocked(getEffectiveSettings).mockResolvedValue({
        model: {
          value: "global-model",
          default: "global-model",
          override: null,
        },
        modelScorer: {
          value: "specific-scorer-model",
          override: "specific-scorer-model",
        },
        modelTailoring: { value: "global-model", override: null },
        modelProjectSelection: { value: "global-model", override: null },
        llmProvider: {
          value: "openrouter",
          default: "openrouter",
          override: null,
        },
        llmBaseUrl: {
          value: "https://openrouter.ai/api/v1",
          default: "https://openrouter.ai/api/v1",
          override: null,
        },
        scoringInstructions: { value: "", default: "", override: null },
        penalizeMissingSalary: { value: false, default: false, override: null },
        missingSalaryPenalty: { value: 10, default: 10, override: null },
      } as any);

      await scoreJobSuitability({ title: "Test Job", jobDescription: "desc" } as any, {});

      const fetchCall = vi.mocked(fetch).mock.calls[0];
      const body = JSON.parse(fetchCall[1]?.body as string);
      expect(body.model).toBe("specific-scorer-model");
    });

    it("should fall back to global model for scoring when specific not set", async () => {
      vi.mocked(getEffectiveSettings).mockResolvedValue({
        model: {
          value: "global-model",
          default: "global-model",
          override: "global-model",
        },
        modelScorer: { value: "global-model", override: null },
        modelTailoring: { value: "global-model", override: null },
        modelProjectSelection: { value: "global-model", override: null },
        llmProvider: {
          value: "openrouter",
          default: "openrouter",
          override: null,
        },
        llmBaseUrl: {
          value: "https://openrouter.ai/api/v1",
          default: "https://openrouter.ai/api/v1",
          override: null,
        },
        scoringInstructions: { value: "", default: "", override: null },
        penalizeMissingSalary: { value: false, default: false, override: null },
        missingSalaryPenalty: { value: 10, default: 10, override: null },
      } as any);

      await scoreJobSuitability({ title: "Test Job" } as any, {});

      const fetchCall = vi.mocked(fetch).mock.calls[0];
      const body = JSON.parse(fetchCall[1]?.body as string);
      expect(body.model).toBe("global-model");
    });

    it("should fall back to env model for scoring when no settings set", async () => {
      await scoreJobSuitability({ title: "Test Job" } as any, {});

      const fetchCall = vi.mocked(fetch).mock.calls[0];
      const body = JSON.parse(fetchCall[1]?.body as string);
      expect(body.model).toBe("env-model");
    });
  });

  describe("Tailoring Service", () => {
    it("should use tailoring specific model when set", async () => {
      vi.mocked(getEffectiveSettings).mockResolvedValue({
        model: {
          value: "global-model",
          default: "global-model",
          override: null,
        },
        modelScorer: { value: "global-model", override: null },
        modelTailoring: {
          value: "specific-tailoring-model",
          override: "specific-tailoring-model",
        },
        modelProjectSelection: { value: "global-model", override: null },
        llmProvider: {
          value: "openrouter",
          default: "openrouter",
          override: null,
        },
        llmBaseUrl: {
          value: "https://openrouter.ai/api/v1",
          default: "https://openrouter.ai/api/v1",
          override: null,
        },
      } as any);

      const [model, llm] = await Promise.all([
        resolveLlmModel("tailoring"),
        createConfiguredLlmService("tailoring"),
      ]);
      await llm.callJson({
        model,
        messages: [{ role: "user", content: "job desc" }],
        jsonSchema: TEST_JSON_SCHEMA,
      });

      const fetchCall = vi.mocked(fetch).mock.calls[0];
      const body = JSON.parse(fetchCall[1]?.body as string);
      expect(body.model).toBe("specific-tailoring-model");
    });

    it("should fall back to global model when specific not set", async () => {
      vi.mocked(getEffectiveSettings).mockResolvedValue({
        model: {
          value: "global-model",
          default: "global-model",
          override: "global-model",
        },
        modelScorer: { value: "global-model", override: null },
        modelTailoring: { value: "global-model", override: null },
        modelProjectSelection: { value: "global-model", override: null },
        llmProvider: {
          value: "openrouter",
          default: "openrouter",
          override: null,
        },
        llmBaseUrl: {
          value: "https://openrouter.ai/api/v1",
          default: "https://openrouter.ai/api/v1",
          override: null,
        },
      } as any);

      const [model, llm] = await Promise.all([
        resolveLlmModel("tailoring"),
        createConfiguredLlmService("tailoring"),
      ]);
      await llm.callJson({
        model,
        messages: [{ role: "user", content: "job desc" }],
        jsonSchema: TEST_JSON_SCHEMA,
      });

      const fetchCall = vi.mocked(fetch).mock.calls[0];
      const body = JSON.parse(fetchCall[1]?.body as string);
      expect(body.model).toBe("global-model");
    });

    it("should use a purpose-specific paid provider while default provider stays local", async () => {
      vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
        llmApiKey: "",
        llmPurposeApiKeys: JSON.stringify({ tailoring: "sk-purpose" }),
      });
      vi.mocked(getEffectiveSettings).mockResolvedValue({
        model: {
          value: "llama3.2",
          default: "llama3.2",
          override: "llama3.2",
        },
        modelScorer: { value: "llama3.2", override: null },
        modelTailoring: {
          value: "gpt-5.4-mini",
          override: "gpt-5.4-mini",
        },
        modelProjectSelection: { value: "llama3.2", override: null },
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
        llmPurposeOverrides: {
          value: {
            tailoring: { provider: "openai", model: "gpt-5.4-mini" },
          },
          default: {},
          override: {
            tailoring: { provider: "openai", model: "gpt-5.4-mini" },
          },
        },
      } as any);

      const [model, llm] = await Promise.all([
        resolveLlmModel("tailoring"),
        createConfiguredLlmService("tailoring"),
      ]);
      await llm.callJson({
        model,
        messages: [{ role: "user", content: "job desc" }],
        jsonSchema: TEST_JSON_SCHEMA,
      });

      const fetchCall = vi.mocked(fetch).mock.calls[0];
      expect(fetchCall[0]).toBe("https://api.openai.com/v1/responses");
      expect(fetchCall[1]?.headers).toMatchObject({
        Authorization: "Bearer sk-purpose",
      });
      const body = JSON.parse(fetchCall[1]?.body as string);
      expect(body.model).toBe("gpt-5.4-mini");
    });

    it("ignores malformed stored purpose API keys", async () => {
      vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
        llmApiKey: "sk-global",
        llmPurposeApiKeys: JSON.stringify({ tailoring: 123 }),
      });
      vi.mocked(getEffectiveSettings).mockResolvedValue({
        model: {
          value: "llama3.2",
          default: "llama3.2",
          override: "llama3.2",
        },
        modelScorer: { value: "llama3.2", override: null },
        modelTailoring: {
          value: "gpt-5.4-mini",
          override: "gpt-5.4-mini",
        },
        modelProjectSelection: { value: "llama3.2", override: null },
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
        llmPurposeOverrides: {
          value: {
            tailoring: { provider: "openai", model: "gpt-5.4-mini" },
          },
          default: {},
          override: {
            tailoring: { provider: "openai", model: "gpt-5.4-mini" },
          },
        },
      } as any);

      await expect(resolveLlmRuntimeSettings("tailoring")).resolves.toMatchObject({
        apiKey: "sk-global",
        provider: "openai",
      });
    });

    it("uses GLM defaults for a purpose-specific provider override", async () => {
      vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
        llmApiKey: "sk-global",
        llmPurposeApiKeys: JSON.stringify({ scoring: "sk-glm" }),
      });
      vi.mocked(getEffectiveSettings).mockResolvedValue({
        model: {
          value: "llama3.2",
          default: "llama3.2",
          override: "llama3.2",
        },
        modelScorer: { value: "glm-5.1", override: null },
        modelTailoring: { value: "llama3.2", override: null },
        modelProjectSelection: { value: "llama3.2", override: null },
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
        llmPurposeOverrides: {
          value: {
            scoring: { provider: "glm" },
          },
          default: {},
          override: {
            scoring: { provider: "glm" },
          },
        },
      } as any);

      await expect(resolveLlmRuntimeSettings("scoring")).resolves.toMatchObject({
        provider: "glm",
        model: "glm-5.1",
        baseUrl: "https://api.z.ai/api/paas/v4",
        apiKey: "sk-glm",
      });
    });

    it("uses Anthropic defaults for a purpose-specific provider override", async () => {
      vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
        llmApiKey: "sk-global",
        llmPurposeApiKeys: JSON.stringify({ tailoring: "sk-ant" }),
      });
      vi.mocked(getEffectiveSettings).mockResolvedValue({
        model: {
          value: "llama3.2",
          default: "llama3.2",
          override: "llama3.2",
        },
        modelScorer: { value: "llama3.2", override: null },
        modelTailoring: { value: "claude-sonnet-4-6", override: null },
        modelProjectSelection: { value: "llama3.2", override: null },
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
        llmPurposeOverrides: {
          value: {
            tailoring: { provider: "anthropic" },
          },
          default: {},
          override: {
            tailoring: { provider: "anthropic" },
          },
        },
      } as any);

      await expect(resolveLlmRuntimeSettings("tailoring")).resolves.toMatchObject({
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        baseUrl: "https://api.anthropic.com",
        apiKey: "sk-ant",
      });
    });

    it("does not carry stale OpenRouter base URLs into native Anthropic", async () => {
      vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
        llmApiKey: "sk-ant",
      });
      vi.mocked(getEffectiveSettings).mockResolvedValue({
        model: {
          value: "claude-sonnet-4-6",
          default: "claude-sonnet-4-6",
          override: null,
        },
        modelScorer: { value: "claude-sonnet-4-6", override: null },
        modelTailoring: { value: "claude-sonnet-4-6", override: null },
        modelProjectSelection: { value: "claude-sonnet-4-6", override: null },
        llmProvider: {
          value: "anthropic",
          default: "anthropic",
          override: "anthropic",
        },
        llmBaseUrl: {
          value: "https://openrouter.ai",
          default: "https://openrouter.ai",
          override: "https://openrouter.ai",
        },
        llmPurposeOverrides: {
          value: {},
          default: {},
          override: {},
        },
      } as any);

      await expect(resolveLlmRuntimeSettings("tailoring")).resolves.toMatchObject({
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        baseUrl: "https://api.anthropic.com",
        apiKey: "sk-ant",
      });
    });

    it("uses the Codex default model when tailoring uses Codex with no model override", async () => {
      vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({});
      vi.mocked(getEffectiveSettings).mockResolvedValue({
        model: {
          value: "llama3.2",
          default: "llama3.2",
          override: "llama3.2",
        },
        modelScorer: { value: "llama3.2", override: null },
        modelTailoring: { value: "", override: null },
        modelProjectSelection: { value: "llama3.2", override: null },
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
        llmPurposeOverrides: {
          value: {
            tailoring: { provider: "codex" },
          },
          default: {},
          override: {
            tailoring: { provider: "codex" },
          },
        },
      } as any);

      await expect(resolveLlmModel("tailoring")).resolves.toBe("gpt-5.4-mini");
      await expect(resolveLlmRuntimeSettings("tailoring")).resolves.toMatchObject({
        provider: "codex",
        model: "gpt-5.4-mini",
      });
    });

    it("resolves OPENROUTER_API_KEY from env when no stored key is set", async () => {
      delete process.env.LLM_API_KEY;
      process.env.OPENROUTER_API_KEY = "sk-openrouter-only";
      vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
        llmApiKey: "",
      });

      await expect(resolveLlmRuntimeSettings()).resolves.toMatchObject({
        provider: "openrouter",
        apiKey: "sk-openrouter-only",
      });
    });
  });

  describe("Project Selection Service", () => {
    it("should use project selection specific model when set", async () => {
      vi.mocked(getEffectiveSettings).mockResolvedValue({
        model: {
          value: "global-model",
          default: "global-model",
          override: null,
        },
        modelScorer: { value: "global-model", override: null },
        modelTailoring: { value: "global-model", override: null },
        modelProjectSelection: {
          value: "specific-project-model",
          override: "specific-project-model",
        },
        llmProvider: {
          value: "openrouter",
          default: "openrouter",
          override: null,
        },
        llmBaseUrl: {
          value: "https://openrouter.ai/api/v1",
          default: "https://openrouter.ai/api/v1",
          override: null,
        },
      } as any);

      const [model, llm] = await Promise.all([
        resolveLlmModel("projectSelection"),
        createConfiguredLlmService("projectSelection"),
      ]);
      await llm.callJson({
        model,
        messages: [{ role: "user", content: "pick projects" }],
        jsonSchema: TEST_JSON_SCHEMA,
      });

      const fetchCall = vi.mocked(fetch).mock.calls[0];
      const body = JSON.parse(fetchCall[1]?.body as string);
      expect(body.model).toBe("specific-project-model");
    });

    it("should fall back to global model when specific not set", async () => {
      vi.mocked(getEffectiveSettings).mockResolvedValue({
        model: {
          value: "global-model",
          default: "global-model",
          override: "global-model",
        },
        modelScorer: { value: "global-model", override: null },
        modelTailoring: { value: "global-model", override: null },
        modelProjectSelection: { value: "global-model", override: null },
        llmProvider: {
          value: "openrouter",
          default: "openrouter",
          override: null,
        },
        llmBaseUrl: {
          value: "https://openrouter.ai/api/v1",
          default: "https://openrouter.ai/api/v1",
          override: null,
        },
      } as any);

      const [model, llm] = await Promise.all([
        resolveLlmModel("projectSelection"),
        createConfiguredLlmService("projectSelection"),
      ]);
      await llm.callJson({
        model,
        messages: [{ role: "user", content: "pick projects" }],
        jsonSchema: TEST_JSON_SCHEMA,
      });

      const fetchCall = vi.mocked(fetch).mock.calls[0];
      const body = JSON.parse(fetchCall[1]?.body as string);
      expect(body.model).toBe("global-model");
    });

    it("uses non-admin own key first, falls back to server default when granted, and avoids leaking server key without defaultModel", async () => {
      vi.mocked(isOperatorContext).mockResolvedValue(false);
      vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({
        llmProvider: "openai",
        llmApiKey: "guest-own-key",
        model: "gpt-5.4-mini",
      });
      const ownRuntime = await runWithRequestContext(
        { tenantId: "tenant_guest", userId: "user_guest", isSystemAdmin: false },
        () => resolveLlmRuntimeSettings("scoring"),
      );
      expect(ownRuntime.apiKey).toBe("guest-own-key");
      expect(ownRuntime.provider).toBe("openai");

      vi.mocked(settingsRepo.getAllSettings).mockResolvedValue({});
      vi.mocked(canUseDefaultModel).mockResolvedValueOnce(true);
      const grantedRuntime = await runWithRequestContext(
        { tenantId: "tenant_guest", userId: "user_guest", isSystemAdmin: false },
        () => resolveLlmRuntimeSettings("scoring"),
      );
      expect(grantedRuntime.apiKey).toBe("test-key");
      expect(grantedRuntime.model).toBe("env-model");

      vi.mocked(canUseDefaultModel).mockResolvedValueOnce(false);
      const blockedRuntime = await runWithRequestContext(
        { tenantId: "tenant_guest", userId: "user_guest", isSystemAdmin: false },
        () => resolveLlmRuntimeSettings("scoring"),
      );
      expect(blockedRuntime.apiKey).toBeNull();
    });

    it("falls back to the admin's saved AI connection when the server env has no key", async () => {
      delete process.env.OPENROUTER_API_KEY;
      delete process.env.LLM_API_KEY;
      vi.mocked(isOperatorContext).mockResolvedValue(false);
      vi.mocked(canUseDefaultModel).mockResolvedValue(true);
      vi.mocked(getSystemAdminTenantId).mockResolvedValue("tenant_admin");
      vi.mocked(settingsRepo.getAllSettings).mockImplementation(async () =>
        getTenantId() === "tenant_admin" ? { llmApiKey: "admin-saved-key" } : {},
      );
      vi.mocked(getEffectiveSettings).mockResolvedValue({
        model: { value: "admin-model" },
        llmProvider: { value: "openrouter" },
        llmBaseUrl: { value: "" },
      } as any);

      const runtime = await runWithRequestContext(
        { tenantId: "tenant_guest", userId: "user_guest", isSystemAdmin: false },
        () => resolveLlmRuntimeSettings("default"),
      );
      expect(runtime.apiKey).toBe("admin-saved-key");
      expect(runtime.model).toBe("admin-model");
    });
  });
});
