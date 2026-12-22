import { recordGeminiResponse } from "@server/services/llm/gemini-usage";
import { normalizeGeminiModelName } from "@server/services/llm/utils/gemini-model";
import { getPositiveIntEnv } from "@server/utils/env";
import { asArray, asRecord, toText } from "@shared/utils/type-conversion";
import { randomUUID } from "node:crypto";
import {
  AppError,
  badRequest,
  getErrorMessage,
  serviceUnavailable,
  upstreamError,
} from "@infra/errors";
import { logger } from "@infra/logger";
import { sanitizeUnknown } from "@infra/sanitize";
import { getRequestId } from "@server/infra/request-context";
import {
  DocxTextExtractionError,
  extractDocxText,
  extractPdfText,
  PdfTextExtractionError,
} from "@server/services/document-text-extraction";
import { withHostedUsageReservation } from "@server/services/hosted-usage";
import { ClaudeCliClient } from "@server/services/llm/claude-cli/client";
import { CodexClient } from "@server/services/llm/codex/client";
import { GeminiCliClient } from "@server/services/llm/gemini-cli/client";
import { strategies } from "@server/services/llm/providers";
import { resolveGlmChatCompletionsUrl } from "@server/services/llm/providers/glm";
import { resolveOpenAiCompatibleChatCompletionsUrl } from "@server/services/llm/providers/openai-compatible";
import { type LlmTraceObserver, traceLlmCall } from "@server/services/llm/tracing";
import type { JsonSchemaDefinition } from "@server/services/llm/types";
import { resolveLlmRuntimeSettings } from "@server/services/modelSelection";
import { normalizeResumeV5Document } from "@server/services/resume-document/document";
import {
  getResumeSchemaValidationMessage,
  safeParseV5ResumeData,
} from "@server/services/resume-document/schema";
import { decodeBase64Upload } from "@server/services/upload-base64";
import { DOCX_MIME } from "@shared/job-document-classification.js";
import { normalizeLlmProviderName } from "@shared/settings-registry";
import type { DesignResumeDocument, DesignResumeJson } from "@shared/types";
import { jsonrepair } from "jsonrepair";
import { buildHeaders, getResponseDetail, joinUrl } from "../llm/utils/http";
import { parseErrorMessage, truncate } from "../llm/utils/string";
import { ensureImportedProjectIds, replaceCurrentDesignResumeDocument } from "./index";

type SupportedImportMediaType =
  | "application/pdf"
  | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  | "application/json"
  | "text/plain";

/** How a file reached the model as text, named in the prompt and in errors. */
type ImportTextSource = "DOCX" | "PDF" | "TEXT";

function importTextSource(mediaType: SupportedImportMediaType): ImportTextSource {
  if (mediaType === "application/pdf") return "PDF";
  return mediaType === "text/plain" ? "TEXT" : "DOCX";
}

type SupportedRuntimeProvider =
  | "openai"
  | "anthropic"
  | "openrouter"
  | "orcarouter"
  | "litellm"
  | "glm"
  | "gemini"
  | "gemini_cli"
  | "claude_cli"
  | "codex"
  | "openai_compatible"
  | "ollama"
  | "lmstudio";

const DESIGN_RESUME_IMPORT_CLI_JSON_SCHEMA: JsonSchemaDefinition = {
  name: "design_resume_import",
  schema: {
    type: "object",
    properties: {
      picture: { type: "object" },
      basics: { type: "object" },
      summary: { type: "object" },
      sections: { type: "object" },
      metadata: { type: "object" },
      customSections: { type: "array" },
    },
    required: ["picture", "basics", "summary", "sections", "metadata", "customSections"],
    additionalProperties: true,
  },
};

function strictSchemaObject(properties: Record<string, unknown>) {
  return {
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}

function schemaArrayOf(items: unknown) {
  return { type: "array", items };
}

const STRING_SCHEMA = { type: "string" };
const NUMBER_SCHEMA = { type: "number" };
const BOOLEAN_SCHEMA = { type: "boolean" };
const URL_SCHEMA = strictSchemaObject({
  url: STRING_SCHEMA,
  label: STRING_SCHEMA,
});
const ITEM_URL_SCHEMA = strictSchemaObject({
  url: STRING_SCHEMA,
  label: STRING_SCHEMA,
  inlineLink: BOOLEAN_SCHEMA,
});

function sectionSchema(itemSchema: unknown) {
  return strictSchemaObject({
    items: schemaArrayOf(itemSchema),
  });
}

const DESIGN_RESUME_IMPORT_CODEX_JSON_SCHEMA: JsonSchemaDefinition = {
  name: "codex_output_schema",
  schema: {
    type: "object",
    properties: {
      picture: strictSchemaObject({}),
      basics: strictSchemaObject({
        name: STRING_SCHEMA,
        headline: STRING_SCHEMA,
        email: STRING_SCHEMA,
        phone: STRING_SCHEMA,
        location: STRING_SCHEMA,
        website: URL_SCHEMA,
        customFields: schemaArrayOf(
          strictSchemaObject({
            icon: STRING_SCHEMA,
            text: STRING_SCHEMA,
            link: STRING_SCHEMA,
          }),
        ),
      }),
      summary: strictSchemaObject({
        content: STRING_SCHEMA,
      }),
      sections: strictSchemaObject({
        profiles: sectionSchema(
          strictSchemaObject({
            network: STRING_SCHEMA,
            username: STRING_SCHEMA,
            website: ITEM_URL_SCHEMA,
          }),
        ),
        experience: sectionSchema(
          strictSchemaObject({
            company: STRING_SCHEMA,
            position: STRING_SCHEMA,
            location: STRING_SCHEMA,
            period: STRING_SCHEMA,
            website: ITEM_URL_SCHEMA,
            description: STRING_SCHEMA,
            roles: schemaArrayOf(
              strictSchemaObject({
                position: STRING_SCHEMA,
                period: STRING_SCHEMA,
                description: STRING_SCHEMA,
              }),
            ),
          }),
        ),
        education: sectionSchema(
          strictSchemaObject({
            school: STRING_SCHEMA,
            degree: STRING_SCHEMA,
            area: STRING_SCHEMA,
            grade: STRING_SCHEMA,
            location: STRING_SCHEMA,
            period: STRING_SCHEMA,
            website: ITEM_URL_SCHEMA,
            description: STRING_SCHEMA,
          }),
        ),
        projects: sectionSchema(
          strictSchemaObject({
            name: STRING_SCHEMA,
            period: STRING_SCHEMA,
            website: ITEM_URL_SCHEMA,
            description: STRING_SCHEMA,
          }),
        ),
        skills: sectionSchema(
          strictSchemaObject({
            icon: STRING_SCHEMA,
            name: STRING_SCHEMA,
            proficiency: STRING_SCHEMA,
            level: NUMBER_SCHEMA,
            keywords: schemaArrayOf(STRING_SCHEMA),
          }),
        ),
        languages: sectionSchema(
          strictSchemaObject({
            language: STRING_SCHEMA,
            fluency: STRING_SCHEMA,
            level: NUMBER_SCHEMA,
          }),
        ),
        interests: sectionSchema(
          strictSchemaObject({
            icon: STRING_SCHEMA,
            name: STRING_SCHEMA,
            keywords: schemaArrayOf(STRING_SCHEMA),
          }),
        ),
        awards: sectionSchema(
          strictSchemaObject({
            title: STRING_SCHEMA,
            awarder: STRING_SCHEMA,
            date: STRING_SCHEMA,
            website: ITEM_URL_SCHEMA,
            description: STRING_SCHEMA,
          }),
        ),
        certifications: sectionSchema(
          strictSchemaObject({
            title: STRING_SCHEMA,
            issuer: STRING_SCHEMA,
            date: STRING_SCHEMA,
            website: ITEM_URL_SCHEMA,
            description: STRING_SCHEMA,
          }),
        ),
        publications: sectionSchema(
          strictSchemaObject({
            title: STRING_SCHEMA,
            publisher: STRING_SCHEMA,
            date: STRING_SCHEMA,
            website: ITEM_URL_SCHEMA,
            description: STRING_SCHEMA,
          }),
        ),
        volunteer: sectionSchema(
          strictSchemaObject({
            organization: STRING_SCHEMA,
            location: STRING_SCHEMA,
            period: STRING_SCHEMA,
            website: ITEM_URL_SCHEMA,
            description: STRING_SCHEMA,
          }),
        ),
        references: sectionSchema(
          strictSchemaObject({
            name: STRING_SCHEMA,
            position: STRING_SCHEMA,
            website: ITEM_URL_SCHEMA,
            phone: STRING_SCHEMA,
            description: STRING_SCHEMA,
          }),
        ),
      }),
      customSections: schemaArrayOf(strictSchemaObject({})),
      metadata: strictSchemaObject({}),
    },
    required: ["picture", "basics", "summary", "sections", "customSections", "metadata"],
    additionalProperties: false,
  },
};

type ResumeImportFileInput = {
  fileName: string;
  mediaType?: string | null;
  dataBase64: string;
};

const MAX_IMPORT_FILE_BYTES = 10 * 1024 * 1024;

const OPENAI_DEFAULT_TIMEOUT_MS = () => getPositiveIntEnv("LLM_IMPORT_OPENAI_TIMEOUT_MS", 60_000);
const OPENROUTER_DEFAULT_TIMEOUT_MS = () =>
  getPositiveIntEnv("LLM_IMPORT_OPENROUTER_TIMEOUT_MS", 90_000);
const ANTHROPIC_DEFAULT_TIMEOUT_MS = () =>
  getPositiveIntEnv("LLM_IMPORT_ANTHROPIC_TIMEOUT_MS", 90_000);
const ANTHROPIC_IMPORT_MAX_TOKENS = 16_000;
const GEMINI_DEFAULT_TIMEOUT_MS = () => getPositiveIntEnv("LLM_IMPORT_GEMINI_TIMEOUT_MS", 90_000);
const LOCAL_CHAT_COMPLETIONS_TIMEOUT_MS = () =>
  getPositiveIntEnv("LLM_IMPORT_LOCAL_TIMEOUT_MS", 120_000);

const SUPPORTED_RUNTIME_PROVIDERS = new Set<SupportedRuntimeProvider>([
  "openai",
  "anthropic",
  "openrouter",
  "orcarouter",
  "litellm",
  "glm",
  "gemini",
  "gemini_cli",
  "claude_cli",
  "codex",
  "openai_compatible",
  "ollama",
  "lmstudio",
]);

const SUPPORTED_EXTENSION_TO_MEDIA_TYPE: Record<string, SupportedImportMediaType> = {
  pdf: "application/pdf",
  docx: DOCX_MIME,
  json: "application/json",
  txt: "text/plain",
  md: "text/plain",
};

const SYSTEM_PROMPT = `
You extract a resume into a single JSON object.

Rules:
- Extract only information explicitly present in the provided resume input.
- Do not guess, infer, summarize, embellish, or invent missing values.
- Preserve the source language and wording as closely as possible.
- Return JSON only. Do not wrap it in markdown or prose.
- If a field is unknown, use an empty string, empty array, or default placeholder that matches the template.
- For rich text descriptions and summaries, preserve structure using simple HTML tags only: <p>, <ul>, <li>, <strong>, <em>.
- Do not add sections or keys that do not exist in the template.
- Keep dates, names, locations, and organization names exactly as written when possible.
- Work experience, projects, volunteer and education entries: capture EVERY bullet point, duty and achievement listed under an entry. Put them in that entry's "description" as a single <ul> with one <li> per bullet (any short intro sentence goes in a <p> before the list). Never drop, merge or summarize bullets. Join a bullet that wraps over several lines into one <li>, and remove the leading bullet glyph (•, -, *, ▪).
- Create one experience item per job title held. If several positions at the same company are listed, repeat the company on each item with its own position, period and bullets. Leave "roles" as an empty array.
`.trim();

type RecordLike = Record<string, unknown>;

function trimText(value: unknown): string {
  return toText(value).trim();
}

function elapsedMs(startedAt: number): number {
  return Date.now() - startedAt;
}

function normalizeRuntimeProvider(provider: string | null): SupportedRuntimeProvider | null {
  const normalized = normalizeLlmProviderName(provider);
  return SUPPORTED_RUNTIME_PROVIDERS.has(normalized as SupportedRuntimeProvider)
    ? (normalized as SupportedRuntimeProvider)
    : null;
}

function normalizeFileName(fileName: string): string {
  const trimmed = fileName.trim();
  if (!trimmed) {
    throw badRequest("Resume import requires a file name.");
  }
  if (trimmed.length > 255) {
    throw badRequest("Resume file names must be 255 characters or shorter.");
  }
  return trimmed;
}

function extensionFromFileName(fileName: string): string {
  const match = /\.([^.]+)$/.exec(fileName.toLowerCase());
  return match?.[1] ?? "";
}

function normalizeImportMediaType(input: {
  fileName: string;
  mediaType?: string | null;
}): SupportedImportMediaType {
  const extension = extensionFromFileName(input.fileName);
  const fromExtension = SUPPORTED_EXTENSION_TO_MEDIA_TYPE[extension];
  const normalizedMediaType = input.mediaType?.trim().toLowerCase() ?? "";
  if (normalizedMediaType === "application/pdf") return "application/pdf";
  if (normalizedMediaType === DOCX_MIME) return DOCX_MIME;
  if (normalizedMediaType === "application/json" || normalizedMediaType === "text/json") {
    return "application/json";
  }
  if (normalizedMediaType === "text/plain" || normalizedMediaType === "text/markdown") {
    return "text/plain";
  }

  if (
    (!normalizedMediaType || normalizedMediaType === "application/octet-stream") &&
    fromExtension
  ) {
    return fromExtension;
  }

  throw badRequest("Only PDF, DOCX, plain text, and Reactive Resume JSON files are supported.");
}

function decodeBase64Payload(dataBase64: string): {
  decoded: Buffer;
  normalizedBase64: string;
} {
  const decoded = decodeBase64Upload({
    dataBase64,
    maxBytes: MAX_IMPORT_FILE_BYTES,
    emptyMessage: "Resume import requires file data.",
    decodedEmptyMessage: "Resume file data must not be empty.",
    invalidMessage: "Resume file data must be valid base64.",
    tooLargeMessage: "Resume files must be 10 MB or smaller.",
  });

  return { decoded, normalizedBase64: decoded.toString("base64") };
}

function buildDataUrl(mediaType: SupportedImportMediaType, dataBase64: string): string {
  return `data:${mediaType};base64,${dataBase64}`;
}

function buildUserPrompt(): string {
  const template = {
    picture: {
      hidden: false,
      url: "",
      size: 80,
      rotation: 0,
      aspectRatio: 1,
      borderRadius: 0,
      borderColor: "rgba(0, 0, 0, 0.5)",
      borderWidth: 0,
      shadowColor: "rgba(0, 0, 0, 0.5)",
      shadowWidth: 0,
    },
    basics: {
      name: "",
      headline: "",
      email: "",
      phone: "",
      location: "",
      website: { url: "", label: "" },
      customFields: [],
    },
    summary: {
      title: "",
      columns: 1,
      hidden: false,
      content: "",
    },
    sections: {
      profiles: {
        title: "",
        columns: 1,
        hidden: false,
        items: [
          {
            id: "",
            hidden: false,
            icon: "",
            network: "",
            username: "",
            website: { url: "", label: "", inlineLink: false },
          },
        ],
      },
      experience: {
        title: "",
        columns: 1,
        hidden: false,
        items: [
          {
            id: "",
            hidden: false,
            company: "",
            position: "",
            location: "",
            period: "",
            website: { url: "", label: "", inlineLink: false },
            description: "",
            roles: [],
          },
        ],
      },
      education: {
        title: "",
        columns: 1,
        hidden: false,
        items: [
          {
            id: "",
            hidden: false,
            school: "",
            degree: "",
            area: "",
            grade: "",
            location: "",
            period: "",
            website: { url: "", label: "", inlineLink: false },
            description: "",
          },
        ],
      },
      projects: {
        title: "",
        columns: 1,
        hidden: false,
        items: [
          {
            id: "",
            hidden: false,
            name: "",
            period: "",
            website: { url: "", label: "", inlineLink: false },
            description: "",
          },
        ],
      },
      skills: {
        title: "",
        columns: 1,
        hidden: false,
        items: [
          {
            id: "",
            hidden: false,
            icon: "",
            name: "",
            proficiency: "",
            level: 0,
            keywords: [],
          },
        ],
      },
      languages: {
        title: "",
        columns: 1,
        hidden: false,
        items: [
          {
            id: "",
            hidden: false,
            language: "",
            fluency: "",
            level: 0,
          },
        ],
      },
      interests: {
        title: "",
        columns: 1,
        hidden: false,
        items: [
          {
            id: "",
            hidden: false,
            icon: "",
            name: "",
            keywords: [],
          },
        ],
      },
      awards: {
        title: "",
        columns: 1,
        hidden: false,
        items: [
          {
            id: "",
            hidden: false,
            title: "",
            awarder: "",
            date: "",
            website: { url: "", label: "", inlineLink: false },
            description: "",
          },
        ],
      },
      certifications: {
        title: "",
        columns: 1,
        hidden: false,
        items: [
          {
            id: "",
            hidden: false,
            title: "",
            issuer: "",
            date: "",
            website: { url: "", label: "", inlineLink: false },
            description: "",
          },
        ],
      },
      publications: {
        title: "",
        columns: 1,
        hidden: false,
        items: [
          {
            id: "",
            hidden: false,
            title: "",
            publisher: "",
            date: "",
            website: { url: "", label: "", inlineLink: false },
            description: "",
          },
        ],
      },
      volunteer: {
        title: "",
        columns: 1,
        hidden: false,
        items: [
          {
            id: "",
            hidden: false,
            organization: "",
            location: "",
            period: "",
            website: { url: "", label: "", inlineLink: false },
            description: "",
          },
        ],
      },
      references: {
        title: "",
        columns: 1,
        hidden: false,
        items: [
          {
            id: "",
            hidden: false,
            name: "",
            position: "",
            website: { url: "", label: "", inlineLink: false },
            phone: "",
            description: "",
          },
        ],
      },
    },
    customSections: [],
    metadata: {
      template: "onyx",
      layout: {
        sidebarWidth: 35,
        pages: [
          {
            fullWidth: false,
            main: [
              "profiles",
              "summary",
              "education",
              "experience",
              "projects",
              "volunteer",
              "references",
            ],
            sidebar: [
              "skills",
              "certifications",
              "awards",
              "languages",
              "interests",
              "publications",
            ],
          },
        ],
      },
      css: { enabled: false, value: "" },
      page: {
        gapX: 4,
        gapY: 6,
        marginX: 14,
        marginY: 12,
        format: "a4",
        locale: "en-US",
        hideIcons: false,
      },
      design: {
        colors: {
          primary: "rgba(220, 38, 38, 1)",
          text: "rgba(0, 0, 0, 1)",
          background: "rgba(255, 255, 255, 1)",
        },
        level: {
          icon: "star",
          type: "circle",
        },
      },
      typography: {
        body: {
          fontFamily: "IBM Plex Serif",
          fontWeights: ["400", "500"],
          fontSize: 10,
          lineHeight: 1.5,
        },
        heading: {
          fontFamily: "IBM Plex Serif",
          fontWeights: ["600"],
          fontSize: 14,
          lineHeight: 1.5,
        },
      },
      notes: "",
    },
  };

  return `
The resume input is provided in the request.
Return the final JSON object only.

Use this exact target shape and keys:
${JSON.stringify(template, null, 2)}
`.trim();
}

async function extractResumeDocxText(decoded: Buffer): Promise<string> {
  let text: string;
  try {
    text = await extractDocxText(decoded);
  } catch (error) {
    if (error instanceof DocxTextExtractionError && error.code === "MISSING_DOCUMENT") {
      throw badRequest("Resume DOCX file is missing document content.");
    }
    throw badRequest("Resume DOCX file could not be read.");
  }

  if (!text) {
    throw badRequest("Resume DOCX file did not contain readable text.");
  }

  return text;
}

async function extractResumePdfText(decoded: Buffer): Promise<string> {
  try {
    return await extractPdfText(decoded);
  } catch (error) {
    if (error instanceof PdfTextExtractionError) {
      if (error.code === "EMPTY_TEXT") {
        throw badRequest("Resume PDF did not contain readable text.");
      }
      throw badRequest("Resume PDF file could not be read or is encrypted.");
    }
    throw badRequest("Resume PDF file could not be read or is encrypted.");
  }
}

function sourceLine(source: ImportTextSource): string {
  return source === "TEXT"
    ? "The resume was supplied as plain text."
    : `The resume file was uploaded as ${source} and converted locally to plain text before extraction.`;
}

function buildTextExtractPrompt(
  documentText: string,
  fileName: string,
  source: ImportTextSource,
): string {
  return `
${sourceLine(source)}
File name: ${fileName}

Extracted resume text:
${documentText}

${buildUserPrompt()}
`.trim();
}

function buildCodexTextExtractPrompt(
  documentText: string,
  fileName: string,
  source: ImportTextSource,
): string {
  return `
${sourceLine(source)}
File name: ${fileName}

Extracted resume text:
${documentText}

Extract the resume into the provided structured output schema.
Use empty strings, empty arrays, or empty objects for missing values.
For rich text descriptions and summaries, use simple HTML tags only: <p>, <ul>, <li>, <strong>, <em>.
Capture every bullet point, duty and achievement under each job, project, volunteer and education entry as one <li> inside a single <ul> in that entry's "description". Do not drop or merge bullets, and join wrapped lines into one bullet.
Create one experience item per job title held (repeat the company for several positions there) and leave "roles" as an empty array.
Return normal JSON matching the schema, not JSON serialized inside a string.
`.trim();
}

function buildDocumentTextPrompt(
  documentText: string,
  fileName: string,
  mediaType: SupportedImportMediaType,
): string {
  return buildTextExtractPrompt(documentText, fileName, importTextSource(mediaType));
}

function extractProbablyJsonObject(content: string): string {
  const stripped = content
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```$/i, "")
    .trim();
  const firstBrace = stripped.indexOf("{");
  const lastBrace = stripped.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    return stripped;
  }
  return stripped.slice(firstBrace, lastBrace + 1).trim();
}

function repairLikelyJson(candidate: string): string {
  return candidate
    .replace(/^\uFEFF/, "")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/,\s*([}\]])/g, "$1")
    .replaceAll("\u0000", "")
    .trim();
}

function parseImportedResumeJson(content: string): unknown {
  const candidate = extractProbablyJsonObject(content);
  const repaired = repairLikelyJson(candidate);

  try {
    return JSON.parse(repaired) as unknown;
  } catch {
    try {
      return JSON.parse(jsonrepair(repaired)) as unknown;
    } catch (error) {
      throw badRequest(
        `Imported resume did not produce valid JSON. ${getErrorMessage(error, "Unknown parsing error.")}`,
      );
    }
  }
}

function parseCodexResumeImportResponse(content: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    throw upstreamError(
      `Codex returned malformed resume import JSON. ${getErrorMessage(error, "Unknown parsing error.")}`,
    );
  }

  if (!asRecord(parsed)) {
    throw upstreamError("Codex returned an invalid resume import payload.");
  }
  return JSON.stringify(parsed);
}

function filterRequiredItems(items: unknown, requiredField: string): unknown[] {
  return asArray(items).filter((item) => trimText(asRecord(item)?.[requiredField]));
}

const BULLET_GLYPH_PATTERN = /^\s*(?:[•●▪■◦○‣∙·*–—-]|\d{1,2}[.)])\s*/;
const BULLET_GLYPH_START_PATTERN = /^\s*(?:[•●▪■◦○‣∙·*]|[–—-]\s|\d{1,2}[.)]\s)/;

function escapeHtmlText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Models sometimes return a job's duties as raw text ("• did x\n• did y") or glyph-prefixed
 * paragraphs instead of the <ul><li> list the editor and PDF templates read as bullets.
 * Convert those to a real list, folding wrapped continuation lines into the previous bullet.
 */
function normalizeDescriptionBullets(value: unknown): string {
  const description = toText(value);
  if (!description.trim() || /<li\b/i.test(description)) return description;

  const segments = description
    .replace(/^\s*<p[^>]*>/i, "")
    .replace(/<\/p>\s*$/i, "")
    .split(/<\/p>\s*<p[^>]*>|<br\s*\/?>|\r?\n/i)
    .map((segment) => segment.trim())
    .filter(Boolean);
  if (!segments.some((segment) => BULLET_GLYPH_START_PATTERN.test(segment))) return description;

  const toHtml = (text: string) => (text.includes("<") ? text : escapeHtmlText(text));
  const intro: string[] = [];
  const bullets: string[] = [];
  for (const segment of segments) {
    if (BULLET_GLYPH_START_PATTERN.test(segment)) {
      bullets.push(segment.replace(BULLET_GLYPH_PATTERN, "").trim());
    } else if (bullets.length > 0) {
      bullets[bullets.length - 1] = `${bullets[bullets.length - 1]} ${segment}`;
    } else {
      intro.push(segment);
    }
  }
  const listItems = bullets.filter(Boolean);
  if (listItems.length === 0) return description;
  return `${intro.map((line) => `<p>${toHtml(line)}</p>`).join("")}<ul>${listItems
    .map((item) => `<li>${toHtml(item)}</li>`)
    .join("")}</ul>`;
}

/**
 * Editor and PDF templates only read an experience item's own `description`, so duties placed
 * under nested `roles` would vanish. Promote each role to its own entry at the same employer.
 */
function flattenExperienceRoles(items: unknown): unknown[] {
  return asArray(items).flatMap((item) => {
    const record = asRecord(item);
    if (!record) return [item];
    const roles = asArray(record.roles)
      .map((role) => asRecord(role))
      .filter(
        (role): role is RecordLike =>
          role !== null && Boolean(trimText(role.position) || trimText(role.description)),
      );
    if (roles.length === 0) return [item];

    const { id: _id, roles: _roles, ...employer } = record;
    const promoted = roles.map((role) => ({
      ...employer,
      position: trimText(role.position) || toText(record.position),
      period: trimText(role.period) || toText(record.period),
      description: toText(role.description),
      roles: [],
    }));
    return trimText(record.description) ? [{ ...record, roles: [] }, ...promoted] : promoted;
  });
}

function withNormalizedDescriptions(items: unknown): unknown[] {
  return asArray(items).map((item) => {
    const record = asRecord(item);
    if (!record) return item;
    return {
      ...record,
      id: trimText(record.id) || randomUUID(),
      description: normalizeDescriptionBullets(record.description),
    };
  });
}

function sanitizeNormalizedResume(input: unknown): DesignResumeJson {
  const rawSections = asRecord(asRecord(input)?.sections);
  const rawExperience = asRecord(rawSections?.experience);
  const prepared =
    rawSections && rawExperience
      ? {
          ...asRecord(input),
          sections: {
            ...rawSections,
            experience: {
              ...rawExperience,
              items: flattenExperienceRoles(rawExperience.items),
            },
          },
        }
      : input;
  const normalized = normalizeResumeV5Document(prepared) as RecordLike;
  const sections = asRecord(normalized.sections) ?? {};

  normalized.sections = {
    ...sections,
    profiles: {
      ...asRecord(sections.profiles),
      items: filterRequiredItems(asRecord(sections.profiles)?.items, "network"),
    },
    experience: {
      ...asRecord(sections.experience),
      items: withNormalizedDescriptions(
        filterRequiredItems(asRecord(sections.experience)?.items, "company"),
      ),
    },
    education: {
      ...asRecord(sections.education),
      items: withNormalizedDescriptions(
        filterRequiredItems(asRecord(sections.education)?.items, "school"),
      ),
    },
    projects: {
      ...asRecord(sections.projects),
      items: withNormalizedDescriptions(
        filterRequiredItems(asRecord(sections.projects)?.items, "name"),
      ),
    },
    skills: {
      ...asRecord(sections.skills),
      items: filterRequiredItems(asRecord(sections.skills)?.items, "name"),
    },
    languages: {
      ...asRecord(sections.languages),
      items: filterRequiredItems(asRecord(sections.languages)?.items, "language"),
    },
    interests: {
      ...asRecord(sections.interests),
      items: filterRequiredItems(asRecord(sections.interests)?.items, "name"),
    },
    awards: {
      ...asRecord(sections.awards),
      items: filterRequiredItems(asRecord(sections.awards)?.items, "title"),
    },
    certifications: {
      ...asRecord(sections.certifications),
      items: filterRequiredItems(asRecord(sections.certifications)?.items, "title"),
    },
    publications: {
      ...asRecord(sections.publications),
      items: filterRequiredItems(asRecord(sections.publications)?.items, "title"),
    },
    volunteer: {
      ...asRecord(sections.volunteer),
      items: withNormalizedDescriptions(
        filterRequiredItems(asRecord(sections.volunteer)?.items, "organization"),
      ),
    },
    references: {
      ...asRecord(sections.references),
      items: filterRequiredItems(asRecord(sections.references)?.items, "name"),
    },
  };

  const parsed = safeParseV5ResumeData(normalized);
  if (!parsed.success) {
    throw badRequest(
      `Imported resume could not be normalized into a valid base resume document. ${getResumeSchemaValidationMessage(parsed.error)}`,
    );
  }

  return parsed.data as DesignResumeJson;
}

function asResumeExportObject(input: unknown): RecordLike | null {
  const record = asRecord(input);
  if (!record) return null;
  if (asRecord(record.basics) && asRecord(record.sections)) return record;

  const data = asRecord(record.data);
  if (data && asRecord(data.basics) && asRecord(data.sections)) return data;

  const resume = asRecord(record.resume);
  const resumeData = asRecord(resume?.data);
  if (resumeData && asRecord(resumeData.basics) && asRecord(resumeData.sections)) {
    return resumeData;
  }

  return null;
}

function parseResumeJsonFile(content: string): DesignResumeJson {
  const parsed = parseImportedResumeJson(content);
  const candidate = asResumeExportObject(parsed);
  if (!candidate) {
    throw badRequest(
      "Reactive Resume JSON must contain a v5 resume document or a data-wrapped v5 resume document.",
    );
  }

  const validation = safeParseV5ResumeData(candidate);
  if (!validation.success) {
    throw badRequest(
      `Reactive Resume JSON must be a valid v5 resume document. ${getResumeSchemaValidationMessage(validation.error)}`,
    );
  }

  return validation.data as DesignResumeJson;
}

function buildCapabilityErrorMessage(provider: string): string {
  return `Resume file import is not available for the current AI provider (${provider}). Connect OpenAI, Anthropic, OpenRouter, OrcaRouter, Gemini, Gemini (CLI), Codex, OpenAI-compatible, Ollama, or LM Studio to import resumes. PDF and DOCX files can be converted to plain text locally before extraction when native file upload is unavailable.`;
}

function isFileCapabilityError(message: string): boolean {
  const normalized = message.toLowerCase();
  const fileSignal = [
    "input file",
    "input-file",
    "input_file",
    "file_data",
    "file data",
    "inline_data",
    "inline data",
    "attachment",
    "attached file",
  ].some((pattern) => normalized.includes(pattern));
  const capabilitySignal = [
    "does not support",
    "not support",
    "unsupported",
    "not available",
    "native file support",
    "native",
    "modality",
  ].some((pattern) => normalized.includes(pattern));
  return fileSignal && capabilitySignal;
}

function shouldRetryOpenRouterPdfWithAlternateEngine(input: {
  status: number;
  message: string;
}): boolean {
  if (input.status < 400 || input.status >= 500) {
    return false;
  }

  const normalized = input.message.toLowerCase();
  return [
    "file",
    "pdf",
    "document",
    "attachment",
    "parser",
    "plugin",
    "input_file",
    "file_data",
    "inline_data",
    "native",
  ].some((pattern) => normalized.includes(pattern));
}

function isTextOnlyImportProvider(provider: SupportedRuntimeProvider): boolean {
  return (
    provider === "openai_compatible" ||
    provider === "glm" ||
    provider === "ollama" ||
    provider === "lmstudio" ||
    provider === "orcarouter" ||
    provider === "litellm" ||
    provider === "codex"
  );
}

function providerRequiresApiKey(provider: SupportedRuntimeProvider): boolean {
  return (
    provider === "openai" ||
    provider === "anthropic" ||
    provider === "openrouter" ||
    provider === "orcarouter" ||
    provider === "gemini" ||
    provider === "glm"
  );
}

async function extractInitialDocumentText(input: {
  provider: SupportedRuntimeProvider;
  mediaType: SupportedImportMediaType;
  decoded: Buffer;
}): Promise<string | null> {
  if (input.mediaType === DOCX_MIME) {
    return extractResumeDocxText(input.decoded);
  }
  if (input.mediaType === "text/plain") {
    const text = input.decoded.toString("utf8").trim();
    if (!text) throw badRequest("Resume text must not be empty.");
    return text;
  }
  if (
    input.mediaType === "application/pdf" &&
    (input.provider === "gemini_cli" ||
      input.provider === "claude_cli" ||
      isTextOnlyImportProvider(input.provider))
  ) {
    return extractResumePdfText(input.decoded);
  }
  return null;
}

function shouldFallbackToExtractedPdfText(input: {
  provider: SupportedRuntimeProvider;
  mediaType: SupportedImportMediaType;
  documentText: string | null;
  error: unknown;
}): boolean {
  if (
    input.mediaType !== "application/pdf" ||
    input.documentText ||
    input.provider === "gemini_cli" ||
    input.provider === "claude_cli" ||
    isTextOnlyImportProvider(input.provider)
  ) {
    return false;
  }

  const message = getErrorMessage(input.error);
  return isFileCapabilityError(message);
}

async function buildProviderHttpError(args: {
  response: Response;
  provider: SupportedRuntimeProvider;
  label: string;
  model: string;
  requestId: string | undefined;
  extraDetails?: Record<string, unknown>;
}): Promise<AppError> {
  const detail = parseErrorMessage(await getResponseDetail(args.response));
  return new AppError({
    status: args.response.status >= 500 ? 502 : 503,
    message: detail || `${args.label} returned ${args.response.status}.`,
    details: {
      provider: args.provider,
      model: args.model,
      requestId: args.requestId ?? null,
      ...args.extraDetails,
    },
  });
}

async function extractWithOpenAi(args: {
  apiKey: string;
  baseUrl: string | null;
  model: string;
  mediaType: SupportedImportMediaType;
  fileName: string;
  dataBase64: string;
  documentText?: string | null;
  requestId: string | undefined;
  observer?: LlmTraceObserver;
}): Promise<string> {
  const url = joinUrl(args.baseUrl || strategies.openai.defaultBaseUrl, "/v1/responses");
  const response = await fetch(url, {
    method: "POST",
    headers: buildHeaders({
      apiKey: args.apiKey,
      provider: "openai",
    }),
    body: JSON.stringify({
      model: args.model,
      text: {
        format: {
          type: "json_object",
        },
      },
      input: [
        {
          role: "system",
          content: SYSTEM_PROMPT,
        },
        {
          role: "user",
          content: args.documentText
            ? [
                {
                  type: "input_text",
                  text: buildDocumentTextPrompt(args.documentText, args.fileName, args.mediaType),
                },
              ]
            : [
                {
                  type: "input_text",
                  text: buildUserPrompt(),
                },
                {
                  type: "input_file",
                  filename: args.fileName,
                  file_data: buildDataUrl(args.mediaType, args.dataBase64),
                },
              ],
        },
      ],
    }),
    signal: AbortSignal.timeout(OPENAI_DEFAULT_TIMEOUT_MS()),
  });

  if (!response.ok) {
    throw await buildProviderHttpError({
      response,
      provider: "openai",
      label: "OpenAI",
      model: args.model,
      requestId: args.requestId,
    });
  }

  const payload = await response.json();
  args.observer?.response(payload);
  const text = strategies.openai.extractText(payload)?.trim() || null;
  if (!text) {
    throw upstreamError("OpenAI returned an empty response for resume import.");
  }
  return text;
}

async function extractWithOpenRouter(args: {
  apiKey: string;
  baseUrl: string | null;
  model: string;
  mediaType: SupportedImportMediaType;
  fileName: string;
  dataBase64: string;
  documentText?: string | null;
  requestId: string | undefined;
  observer?: LlmTraceObserver;
}): Promise<string> {
  const url = joinUrl(
    args.baseUrl || strategies.openrouter.defaultBaseUrl,
    "/api/v1/chat/completions",
  );
  const pdfEngines =
    args.mediaType === "application/pdf"
      ? (["cloudflare-ai", "mistral-ocr", null] as const)
      : ([null] as const);

  let lastError: AppError | null = null;
  for (const engine of pdfEngines) {
    const response = await fetch(url, {
      method: "POST",
      headers: buildHeaders({
        apiKey: args.apiKey,
        provider: "openrouter",
      }),
      body: JSON.stringify({
        model: args.model,
        stream: false,
        response_format: {
          type: "json_object",
        },
        messages: [
          {
            role: "system",
            content: SYSTEM_PROMPT,
          },
          {
            role: "user",
            content: args.documentText
              ? buildDocumentTextPrompt(args.documentText, args.fileName, args.mediaType)
              : [
                  {
                    type: "text",
                    text: buildUserPrompt(),
                  },
                  {
                    type: "file",
                    file: {
                      filename: args.fileName,
                      file_data: buildDataUrl(args.mediaType, args.dataBase64),
                    },
                  },
                ],
          },
        ],
        ...(args.mediaType === "application/pdf" && engine
          ? {
              plugins: [
                {
                  id: "file-parser",
                  pdf: {
                    engine,
                  },
                },
              ],
            }
          : {}),
      }),
      signal: AbortSignal.timeout(OPENROUTER_DEFAULT_TIMEOUT_MS()),
    });

    if (!response.ok) {
      const appError = await buildProviderHttpError({
        response,
        provider: "openrouter",
        label: "OpenRouter",
        model: args.model,
        requestId: args.requestId,
        extraDetails: { pdfEngine: engine },
      });

      lastError = appError;
      if (
        args.mediaType !== "application/pdf" ||
        !shouldRetryOpenRouterPdfWithAlternateEngine({
          status: response.status,
          message: appError.message,
        })
      ) {
        throw appError;
      }
      continue;
    }

    const payload = await response.json();
    args.observer?.response(payload);
    const text = strategies.openrouter.extractText(payload)?.trim() || null;
    if (!text) {
      throw upstreamError("OpenRouter returned an empty response for resume import.");
    }
    return text;
  }

  throw lastError ?? upstreamError("OpenRouter returned an empty response for resume import.");
}

async function extractWithAnthropic(args: {
  apiKey: string;
  baseUrl: string | null;
  model: string;
  mediaType: SupportedImportMediaType;
  dataBase64: string;
  documentText?: string | null;
  fileName: string;
  requestId: string | undefined;
  observer?: LlmTraceObserver;
}): Promise<string> {
  const url = joinUrl(args.baseUrl || strategies.anthropic.defaultBaseUrl, "/v1/messages");
  const response = await fetch(url, {
    method: "POST",
    headers: buildHeaders({
      apiKey: args.apiKey,
      provider: "anthropic",
    }),
    body: JSON.stringify({
      model: args.model,
      max_tokens: ANTHROPIC_IMPORT_MAX_TOKENS,
      system: SYSTEM_PROMPT,
      messages: [
        {
          role: "user",
          content: args.documentText
            ? [
                {
                  type: "text",
                  text: buildDocumentTextPrompt(args.documentText, args.fileName, args.mediaType),
                },
              ]
            : [
                {
                  type: "document",
                  source: {
                    type: "base64",
                    media_type: args.mediaType,
                    data: args.dataBase64,
                  },
                },
                {
                  type: "text",
                  text: buildUserPrompt(),
                },
              ],
        },
      ],
    }),
    signal: AbortSignal.timeout(ANTHROPIC_DEFAULT_TIMEOUT_MS()),
  });

  if (!response.ok) {
    throw await buildProviderHttpError({
      response,
      provider: "anthropic",
      label: "Anthropic",
      model: args.model,
      requestId: args.requestId,
    });
  }

  const payload = await response.json();
  args.observer?.response(payload);
  const text = strategies.anthropic.extractText(payload)?.trim() || null;
  if (!text) {
    throw upstreamError("Anthropic returned an empty response for resume import.");
  }
  return text;
}

async function extractWithGemini(args: {
  apiKey: string;
  baseUrl: string | null;
  model: string;
  mediaType: SupportedImportMediaType;
  dataBase64: string;
  documentText?: string | null;
  fileName: string;
  requestId: string | undefined;
  observer?: LlmTraceObserver;
}): Promise<string> {
  const model = normalizeGeminiModelName(args.model);
  const baseUrl = args.baseUrl || strategies.gemini.defaultBaseUrl;
  const url = `${joinUrl(baseUrl, `/v1beta/models/${encodeURIComponent(model)}:generateContent`)}?key=${encodeURIComponent(args.apiKey)}`;
  const response = await fetch(url, {
    method: "POST",
    headers: buildHeaders({
      apiKey: null,
      provider: "gemini",
    }),
    body: JSON.stringify({
      systemInstruction: {
        parts: [{ text: SYSTEM_PROMPT }],
      },
      contents: [
        {
          role: "user",
          parts: args.documentText
            ? [
                {
                  text: buildDocumentTextPrompt(args.documentText, args.fileName, args.mediaType),
                },
              ]
            : [
                {
                  text: buildUserPrompt(),
                },
                {
                  inlineData: {
                    mimeType: args.mediaType,
                    data: args.dataBase64,
                  },
                },
              ],
        },
      ],
      generationConfig: {
        responseMimeType: "application/json",
      },
    }),
    signal: AbortSignal.timeout(GEMINI_DEFAULT_TIMEOUT_MS()),
  });

  if (!response.ok) {
    throw await buildProviderHttpError({
      response,
      provider: "gemini",
      label: "Gemini",
      model: args.model,
      requestId: args.requestId,
    });
  }

  const payload = await response.json();
  args.observer?.response(payload);
  await recordGeminiResponse({ model, baseUrl, payload });
  const text = strategies.gemini.extractText(payload)?.trim() || null;
  if (!text) {
    throw upstreamError("Gemini returned an empty response for resume import.");
  }
  return text;
}

async function extractWithTextChatCompletions(args: {
  provider: "openai_compatible" | "glm" | "ollama" | "lmstudio" | "orcarouter" | "litellm";
  apiKey: string | null;
  baseUrl: string | null;
  model: string;
  mediaType: SupportedImportMediaType;
  fileName: string;
  documentText: string;
  requestId: string | undefined;
  observer?: LlmTraceObserver;
}): Promise<string> {
  const baseUrl = args.baseUrl || strategies[args.provider].defaultBaseUrl;
  const url =
    args.provider === "glm"
      ? resolveGlmChatCompletionsUrl(baseUrl)
      : resolveOpenAiCompatibleChatCompletionsUrl(baseUrl);
  const response = await fetch(url, {
    method: "POST",
    headers: buildHeaders({
      apiKey: args.apiKey,
      provider: args.provider,
    }),
    body: JSON.stringify({
      model: args.model,
      stream: false,
      messages: [
        {
          role: "system",
          content: SYSTEM_PROMPT,
        },
        {
          role: "user",
          content: buildDocumentTextPrompt(args.documentText, args.fileName, args.mediaType),
        },
      ],
    }),
    signal: AbortSignal.timeout(LOCAL_CHAT_COMPLETIONS_TIMEOUT_MS()),
  });

  if (!response.ok) {
    throw await buildProviderHttpError({
      response,
      provider: args.provider,
      label: args.provider,
      model: args.model,
      requestId: args.requestId,
    });
  }

  const payload = await response.json();
  args.observer?.response(payload);
  const text = strategies[args.provider].extractText(payload)?.trim() || null;
  if (!text) {
    throw upstreamError(`${args.provider} returned an empty response for resume import.`);
  }
  return text;
}

const CLI_PROVIDER_LABELS = {
  gemini_cli: "Gemini CLI",
  claude_cli: "Claude CLI",
  codex: "Codex",
} as const;

async function extractWithTextCli(args: {
  provider: "gemini_cli" | "claude_cli";
  model: string;
  mediaType: SupportedImportMediaType;
  fileName: string;
  documentText: string;
  requestId: string | undefined;
}): Promise<string> {
  const source = importTextSource(args.mediaType);
  const userContent = buildTextExtractPrompt(args.documentText, args.fileName, source);
  const client = args.provider === "gemini_cli" ? new GeminiCliClient() : new ClaudeCliClient();
  try {
    const { text } = await client.callJson({
      model: args.model,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: userContent },
      ],
      jsonSchema: DESIGN_RESUME_IMPORT_CLI_JSON_SCHEMA,
    });
    if (!text?.trim()) {
      throw upstreamError(
        `${CLI_PROVIDER_LABELS[args.provider]} returned an empty response for resume import.`,
      );
    }
    return text;
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }
    const message = getErrorMessage(error);
    throw upstreamError(
      truncate(message, 500),
      args.requestId
        ? {
            provider: args.provider,
            model: args.model,
            requestId: args.requestId,
          }
        : { provider: args.provider, model: args.model },
    );
  }
}

async function extractWithCodex(args: {
  model: string;
  mediaType: SupportedImportMediaType;
  fileName: string;
  documentText: string;
  requestId: string | undefined;
}): Promise<string> {
  const source = importTextSource(args.mediaType);
  const startedAt = Date.now();
  const userContent = buildCodexTextExtractPrompt(args.documentText, args.fileName, source);
  const client = new CodexClient();
  try {
    logger.info("Codex resume import extraction started", {
      requestId: args.requestId ?? null,
      provider: "codex",
      model: args.model,
      fileName: args.fileName,
      mediaType: args.mediaType,
      documentTextChars: args.documentText.length,
    });
    const { text } = await client.callJson({
      model: args.model,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: userContent },
      ],
      jsonSchema: DESIGN_RESUME_IMPORT_CODEX_JSON_SCHEMA,
    });
    if (!text?.trim()) {
      throw upstreamError("Codex returned an empty response for resume import.");
    }
    const parsedText = parseCodexResumeImportResponse(text);
    logger.info("Codex resume import extraction completed", {
      requestId: args.requestId ?? null,
      provider: "codex",
      model: args.model,
      fileName: args.fileName,
      mediaType: args.mediaType,
      durationMs: elapsedMs(startedAt),
      responseChars: text.length,
      resumeJsonChars: parsedText.length,
    });
    return parsedText;
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }
    const message = getErrorMessage(error);
    throw upstreamError(
      truncate(message, 500),
      args.requestId
        ? {
            provider: "codex",
            model: args.model,
            requestId: args.requestId,
          }
        : { provider: "codex", model: args.model },
    );
  }
}

/** Traces the resume import prompt, which goes to providers directly rather than via LlmService. */
async function extractResumeFromProvider(
  args: Parameters<typeof requestResumeExtraction>[0],
): Promise<string> {
  let failure: unknown;
  const result = await traceLlmCall<string>(
    {
      name: "design_resume_import",
      provider: args.provider,
      model: args.model,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        // An uploaded file sent as-is is never captured, only the text extracted from it.
        { role: "user", content: args.documentText || `[Attached file: ${args.mediaType}]` },
      ],
    },
    async (observer) => {
      try {
        const data = await requestResumeExtraction({ ...args, observer });
        observer?.output(data);
        return { success: true, data };
      } catch (error) {
        failure = error;
        return { success: false, error: getErrorMessage(error) };
      }
    },
  );
  // Rethrow the original error: callers act on its status and type.
  if (!result.success) throw failure;
  return result.data;
}

async function requestResumeExtraction(args: {
  provider: SupportedRuntimeProvider;
  apiKey: string;
  baseUrl: string | null;
  model: string;
  mediaType: SupportedImportMediaType;
  fileName: string;
  dataBase64: string;
  documentText?: string | null;
  requestId: string | undefined;
  observer?: LlmTraceObserver;
}): Promise<string> {
  if (
    args.provider === "gemini_cli" ||
    args.provider === "claude_cli" ||
    args.provider === "codex"
  ) {
    const text = args.documentText?.trim();
    if (!text) {
      throw badRequest(
        `${CLI_PROVIDER_LABELS[args.provider]} resume import requires plain-text resume content (DOCX or extracted PDF text).`,
      );
    }
    const cliArgs = {
      model: args.model,
      mediaType: args.mediaType,
      fileName: args.fileName,
      documentText: text,
      requestId: args.requestId,
    };
    return args.provider === "codex"
      ? extractWithCodex(cliArgs)
      : extractWithTextCli({ ...cliArgs, provider: args.provider });
  }
  if (args.provider === "openai") {
    return extractWithOpenAi(args);
  }
  if (args.provider === "openrouter") {
    return extractWithOpenRouter(args);
  }
  if (args.provider === "anthropic") {
    return extractWithAnthropic(args);
  }
  if (
    args.provider === "openai_compatible" ||
    args.provider === "glm" ||
    args.provider === "ollama" ||
    args.provider === "lmstudio" ||
    args.provider === "orcarouter" ||
    args.provider === "litellm"
  ) {
    const text = args.documentText?.trim();
    if (!text) {
      throw badRequest(
        `${args.provider} resume import requires plain-text resume content (DOCX or extracted PDF text).`,
      );
    }
    return extractWithTextChatCompletions({
      provider: args.provider,
      apiKey: args.apiKey || null,
      baseUrl: args.baseUrl,
      model: args.model,
      mediaType: args.mediaType,
      fileName: args.fileName,
      documentText: text,
      requestId: args.requestId,
    });
  }
  return extractWithGemini(args);
}

/** Reading a file with the model is charged like other AI writing; a failed read is refunded. */
function extractCharged(args: Parameters<typeof extractResumeFromProvider>[0]): Promise<string> {
  return withHostedUsageReservation({ action: "tailoring", purpose: "default" }, async () => ({
    result: await extractResumeFromProvider(args),
  }));
}

export async function importDesignResumeFromFile(
  input: ResumeImportFileInput,
): Promise<DesignResumeDocument> {
  const importStartedAt = Date.now();
  const fileName = normalizeFileName(input.fileName);
  const mediaType = normalizeImportMediaType({
    fileName,
    mediaType: input.mediaType,
  });
  const { decoded, normalizedBase64 } = decodeBase64Payload(input.dataBase64);
  const requestId = getRequestId();

  if (mediaType === "application/json") {
    logger.info("Reactive Resume JSON import started", {
      requestId: requestId ?? null,
      fileName,
      mediaType,
      byteSize: decoded.byteLength,
    });

    try {
      const resumeJson = ensureImportedProjectIds(parseResumeJsonFile(decoded.toString("utf8")));
      const saved = await replaceCurrentDesignResumeDocument({
        importedAt: new Date().toISOString(),
        resumeJson,
        sourceMode: "v5",
        sourceResumeId: null,
      });

      logger.info("Reactive Resume JSON import completed", {
        requestId: requestId ?? null,
        fileName,
        mediaType,
        documentId: saved.id,
      });

      return saved;
    } catch (error) {
      logger.warn("Reactive Resume JSON import failed", {
        requestId: requestId ?? null,
        fileName,
        mediaType,
        error: sanitizeUnknown(error),
      });

      if (error instanceof AppError) {
        throw error;
      }

      const message = getErrorMessage(error, "Reactive Resume JSON import failed.");
      throw badRequest(truncate(message, 400));
    }
  }

  const runtimeStartedAt = Date.now();
  const runtime = await resolveLlmRuntimeSettings();
  const provider = normalizeRuntimeProvider(runtime.provider);
  logger.info("Design resume file import runtime resolved", {
    requestId: requestId ?? null,
    provider: runtime.provider ?? null,
    normalizedProvider: provider,
    model: runtime.model,
    fileName,
    mediaType,
    durationMs: elapsedMs(runtimeStartedAt),
    totalElapsedMs: elapsedMs(importStartedAt),
  });

  logger.info("Design resume file import started", {
    requestId: requestId ?? null,
    provider: runtime.provider ?? null,
    model: runtime.model,
    fileName,
    mediaType,
    byteSize: decoded.byteLength,
  });

  if (!provider) {
    throw serviceUnavailable(buildCapabilityErrorMessage(runtime.provider ?? "unknown"));
  }

  if (providerRequiresApiKey(provider) && !runtime.apiKey) {
    throw serviceUnavailable(
      "Configure an LLM API key in Settings or set LLM_API_KEY in your environment before importing a resume file.",
    );
  }

  try {
    const textExtractionStartedAt = Date.now();
    let documentText = await extractInitialDocumentText({
      provider,
      mediaType,
      decoded,
    });
    logger.info("Design resume file import text extraction completed", {
      requestId: requestId ?? null,
      provider,
      model: runtime.model,
      fileName,
      mediaType,
      durationMs: elapsedMs(textExtractionStartedAt),
      totalElapsedMs: elapsedMs(importStartedAt),
      documentTextChars: documentText?.length ?? 0,
      usedLocalTextExtraction: Boolean(documentText),
    });

    let rawText: string;
    try {
      const providerExtractionStartedAt = Date.now();
      rawText = await extractCharged({
        provider,
        apiKey: runtime.apiKey ?? "",
        baseUrl: runtime.baseUrl,
        model: runtime.model,
        mediaType,
        fileName,
        dataBase64: normalizedBase64,
        documentText,
        requestId,
      });
      logger.info("Design resume file import provider extraction completed", {
        requestId: requestId ?? null,
        provider,
        model: runtime.model,
        fileName,
        mediaType,
        durationMs: elapsedMs(providerExtractionStartedAt),
        totalElapsedMs: elapsedMs(importStartedAt),
        outputChars: rawText.length,
      });
    } catch (error) {
      if (
        !shouldFallbackToExtractedPdfText({
          provider,
          mediaType,
          documentText,
          error,
        })
      ) {
        throw error;
      }

      logger.info("Retrying design resume file import with extracted PDF text", {
        requestId: requestId ?? null,
        provider,
        model: runtime.model,
        fileName,
        mediaType,
        totalElapsedMs: elapsedMs(importStartedAt),
      });

      const fallbackTextExtractionStartedAt = Date.now();
      documentText = await extractResumePdfText(decoded);
      logger.info("Design resume file import fallback text extraction completed", {
        requestId: requestId ?? null,
        provider,
        model: runtime.model,
        fileName,
        mediaType,
        durationMs: elapsedMs(fallbackTextExtractionStartedAt),
        totalElapsedMs: elapsedMs(importStartedAt),
        documentTextChars: documentText.length,
      });
      const fallbackProviderExtractionStartedAt = Date.now();
      rawText = await extractCharged({
        provider,
        apiKey: runtime.apiKey ?? "",
        baseUrl: runtime.baseUrl,
        model: runtime.model,
        mediaType,
        fileName,
        dataBase64: normalizedBase64,
        documentText,
        requestId,
      });
      logger.info("Design resume file import fallback provider extraction completed", {
        requestId: requestId ?? null,
        provider,
        model: runtime.model,
        fileName,
        mediaType,
        durationMs: elapsedMs(fallbackProviderExtractionStartedAt),
        totalElapsedMs: elapsedMs(importStartedAt),
        outputChars: rawText.length,
      });
    }
    const parseStartedAt = Date.now();
    const parsed = parseImportedResumeJson(rawText);
    logger.info("Design resume file import JSON parsed", {
      requestId: requestId ?? null,
      provider,
      model: runtime.model,
      fileName,
      mediaType,
      durationMs: elapsedMs(parseStartedAt),
      totalElapsedMs: elapsedMs(importStartedAt),
    });
    const normalizeStartedAt = Date.now();
    const normalized = ensureImportedProjectIds(sanitizeNormalizedResume(parsed));
    logger.info("Design resume file import normalized", {
      requestId: requestId ?? null,
      provider,
      model: runtime.model,
      fileName,
      mediaType,
      durationMs: elapsedMs(normalizeStartedAt),
      totalElapsedMs: elapsedMs(importStartedAt),
      sectionCount: Object.keys(asRecord(normalized.sections) ?? {}).length,
    });
    const saveStartedAt = Date.now();
    const saved = await replaceCurrentDesignResumeDocument({
      importedAt: new Date().toISOString(),
      resumeJson: normalized,
      sourceMode: null,
      sourceResumeId: null,
    });
    logger.info("Design resume file import document saved", {
      requestId: requestId ?? null,
      provider,
      model: runtime.model,
      fileName,
      mediaType,
      durationMs: elapsedMs(saveStartedAt),
      totalElapsedMs: elapsedMs(importStartedAt),
      documentId: saved.id,
    });

    logger.info("Design resume file import completed", {
      requestId: requestId ?? null,
      provider,
      model: runtime.model,
      fileName,
      mediaType,
      documentId: saved.id,
      durationMs: elapsedMs(importStartedAt),
    });

    return saved;
  } catch (error) {
    logger.warn("Design resume file import failed", {
      requestId: requestId ?? null,
      provider,
      model: runtime.model,
      fileName,
      mediaType,
      durationMs: elapsedMs(importStartedAt),
      error: sanitizeUnknown(error),
    });

    if (error instanceof AppError) {
      if (isFileCapabilityError(error.message)) {
        throw serviceUnavailable(
          `The configured ${provider} model could not accept this attached ${importTextSource(mediaType)} file directly. Choose a model with native file support and try again.`,
        );
      }
      if (error.status >= 500) {
        throw upstreamError(error.message, error.details);
      }
      throw error;
    }

    const message = getErrorMessage(error, "Resume import failed.");
    if (isFileCapabilityError(message)) {
      throw serviceUnavailable(
        `The configured ${provider} model could not accept this attached ${importTextSource(mediaType)} file directly. Choose a model with native file support and try again.`,
      );
    }

    throw upstreamError(truncate(message, 400));
  }
}
