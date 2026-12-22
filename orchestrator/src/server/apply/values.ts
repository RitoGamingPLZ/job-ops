import type { ResumeProfile } from "@shared/types";
import { z } from "zod";
import { isNo, isYes, matchOption, normalizeLabel, type SnapshotField } from "./form-model";
import { type FieldSource, PROFILE_PATHS, type ProfilePath } from "./types";

/**
 * The user's real values for one attempt. They travel from the app server to the apply container
 * with the request and are never written to a recipe, a log or a patch.
 */
const documentSchema = z.object({
  name: z.string().min(1).max(200),
  bytesBase64: z.string().max(14_000_000),
});

export const applyValuesSchema = z.object({
  profile: z.record(z.enum(PROFILE_PATHS), z.string().max(2000)),
  answers: z
    .array(
      z.object({
        questionKey: z.string().max(20),
        label: z.string().max(300),
        answer: z.string().max(4000),
        askEveryTime: z.boolean().default(false),
      }),
    )
    .max(500),
  documents: z.object({
    resume: documentSchema.optional(),
    coverLetter: documentSchema.optional(),
  }),
});
export type ApplyValues = z.infer<typeof applyValuesSchema>;
type ApplyDocument = z.infer<typeof documentSchema>;

export type Resolution =
  | { kind: "value"; value: string; askEvery: boolean; placeHints?: string[] }
  | { kind: "checkbox"; checked: boolean }
  | { kind: "document"; file: ApplyDocument }
  | { kind: "generate"; prompt: Extract<FieldSource, { kind: "generated" }>["prompt"] }
  | { kind: "missing"; reason: "no_value" | "no_option" | "no_document" };

/** Flatten a resume profile into the closed set of paths a recipe may reference. */
export function profileValues(profile: ResumeProfile | null | undefined): ApplyValues["profile"] {
  const basics = profile?.basics;
  const values: Partial<Record<ProfilePath, string>> = {};
  const set = (path: ProfilePath, value: string | undefined) => {
    const trimmed = value?.trim();
    if (trimmed) values[path] = trimmed;
  };
  const fullName = basics?.name?.trim() ?? "";
  const parts = fullName.split(/\s+/).filter(Boolean);
  set("basics.fullName", fullName);
  set("basics.firstName", parts.length > 1 ? parts[0] : fullName);
  set("basics.lastName", parts.length > 1 ? parts.slice(1).join(" ") : undefined);
  set("basics.email", basics?.email);
  set("basics.phone", basics?.phone);
  set("basics.url", basics?.url);
  set("basics.location.address", basics?.location?.address);
  set("basics.location.city", basics?.location?.city);
  set("basics.location.region", basics?.location?.region);
  set("basics.location.postalCode", basics?.location?.postalCode);
  set("basics.location.countryCode", basics?.location?.countryCode);
  const network = (name: string) =>
    basics?.profiles?.find((entry) => entry.network?.toLowerCase() === name)?.url;
  set("profiles.linkedin", network("linkedin"));
  set("profiles.github", network("github"));
  return values;
}

export function choose(field: SnapshotField, value: string, askEvery: boolean): Resolution {
  if (field.control === "checkbox") {
    if (isYes(value)) return { kind: "checkbox", checked: true };
    if (isNo(value)) return { kind: "checkbox", checked: false };
    return { kind: "missing", reason: "no_option" };
  }
  if (field.control === "select" || field.control === "radio" || field.control === "combobox") {
    if (!field.options?.length) return { kind: "value", value, askEvery };
    const option = matchOption(value, field.options);
    return option
      ? { kind: "value", value: option, askEvery }
      : { kind: "missing", reason: "no_option" };
  }
  return { kind: "value", value, askEvery };
}

const COUNTRY_ALIASES: Record<string, string[]> = {
  US: ["United States of America", "USA"],
  GB: ["UK", "Great Britain"],
  AE: ["UAE"],
};

/** Forms list countries by name; a profile usually stores the two-letter code. */
function chooseCountry(field: SnapshotField, code: string): Resolution {
  const upper = code.toUpperCase();
  let name: string | undefined;
  try {
    name = new Intl.DisplayNames(["en"], { type: "region" }).of(upper);
  } catch {
    name = undefined;
  }
  let first: Resolution | undefined;
  for (const value of [name, ...(COUNTRY_ALIASES[upper] ?? []), code]) {
    if (!value) continue;
    const resolution = choose(field, value, false);
    if (resolution.kind !== "missing") return resolution;
    first ??= resolution;
  }
  return first ?? { kind: "missing", reason: "no_value" };
}

/** What tells the candidate's city apart from others of the same name. */
function placeHints(values: ApplyValues): string[] {
  const region = values.profile["basics.location.region"];
  const code = values.profile["basics.location.countryCode"]?.toUpperCase();
  let country: string | undefined;
  try {
    country = code ? new Intl.DisplayNames(["en"], { type: "region" }).of(code) : undefined;
  } catch {
    country = undefined;
  }
  const nations = code === "GB" ? ["England", "Scotland", "Wales", "Northern Ireland"] : [];
  return [region, code, country, ...(code ? (COUNTRY_ALIASES[code] ?? []) : []), ...nations].filter(
    (hint): hint is string => Boolean(hint),
  );
}

/** Turn a rule's source into something the page can apply to this field. */
export function resolveSource(
  source: FieldSource,
  field: SnapshotField,
  values: ApplyValues,
): Resolution {
  const resolution = resolveValue(source, field, values);
  const city = values.profile["basics.location.city"];
  return resolution.kind === "value" &&
    field.control === "combobox" &&
    city &&
    normalizeLabel(resolution.value) === normalizeLabel(city)
    ? { ...resolution, placeHints: placeHints(values) }
    : resolution;
}

function resolveValue(source: FieldSource, field: SnapshotField, values: ApplyValues): Resolution {
  switch (source.kind) {
    case "profile": {
      const value = values.profile[source.path];
      if (!value) return { kind: "missing", reason: "no_value" };
      return source.path === "basics.location.countryCode"
        ? chooseCountry(field, value)
        : choose(field, value, false);
    }
    case "answer": {
      const saved = values.answers.find((answer) => answer.questionKey === source.questionKey);
      return saved?.answer.trim()
        ? choose(field, saved.answer, saved.askEveryTime)
        : { kind: "missing", reason: "no_value" };
    }
    case "document": {
      const file = values.documents[source.doc];
      return file ? { kind: "document", file } : { kind: "missing", reason: "no_document" };
    }
    case "generated":
      return { kind: "generate", prompt: source.prompt };
    case "constant":
      return choose(field, source.value, false);
  }
}
