import type { FieldControl, Locator } from "./types";

/** What a page reports about its current form step. Values the user typed are never included. */
export interface SnapshotField {
  /** `fieldKey` of label + control + name: identifies the field within one form. */
  key: string;
  label: string;
  control: FieldControl;
  /** The control's name/id attribute when it has one. */
  name?: string;
  required: boolean;
  options?: string[];
  locator: Locator;
  /** Current validation message next to the field, when the page shows one. */
  error?: string;
  /** Whether the field already holds a value. */
  filled?: boolean;
  /** Page-internal: how the browser layer finds this control again. Recipes and the executor never read it. */
  handle?: string;
  /** Page-internal: handle of each choice of a radio group, by option label. */
  optionHandles?: Record<string, string>;
}

export type Blocker = "captcha" | "login" | "mfa";

export interface AdvanceControl {
  label: string;
  locator: Locator;
  /** `submit` is the button that sends the application; `next` moves to another step. */
  kind: "next" | "submit";
  /** Page-internal: how the browser layer finds this control again. */
  handle?: string;
}

export interface FormSnapshot {
  url: string;
  heading: string;
  fields: SnapshotField[];
  advance: AdvanceControl[];
  blockers: Blocker[];
}

/** FNV-1a, 32 bit, as 8 hex digits. Stable across runtimes; not a security boundary. */
export function hash32(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** Lowercase, strip required markers and punctuation, collapse whitespace. */
export function normalizeLabel(label: string): string {
  return label
    .toLowerCase()
    .replace(/\(\s*(?:required|optional)\s*\)/g, " ")
    .replace(/[*✱:?]/g, " ")
    .replace(/[^\p{L}\p{N}\s/&-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Identifies a field inside one form. Includes the name attribute, so it is form specific. */
export function fieldKey(label: string, control: FieldControl, name?: string): string {
  return `f:${hash32(`${normalizeLabel(label)}|${control}|${(name ?? "").toLowerCase()}`)}`;
}

/**
 * Identifies a *question* across forms, so a saved answer follows the user to every posting that
 * asks the same thing. Deliberately ignores the name attribute (custom questions get per-form ids).
 */
export function questionKey(label: string, control: FieldControl, options?: string[]): string {
  const sorted = (options ?? []).map(normalizeLabel).sort().join("|");
  return `q:${hash32(`${normalizeLabel(label)}|${control}|${sorted}`)}`;
}

/** Fingerprint of a form: the set of fields on its first step. */
export function formFingerprint(fields: SnapshotField[]): string {
  return hash32([...new Set(fields.map((field) => field.key))].sort().join(","));
}

const YES = new Set(["yes", "y", "true", "1", "checked", "i agree", "agree"]);
const NO = new Set(["no", "n", "false", "0", "unchecked"]);

export function isYes(value: string): boolean {
  return YES.has(value.trim().toLowerCase());
}
export function isNo(value: string): boolean {
  return NO.has(value.trim().toLowerCase());
}

/**
 * Pick from a place search, which answers "London" with "London, England, ...". Several places of
 * that name are told apart by the profile's region and country; if none fit, leave it to a person.
 */
export function matchPlace(city: string, options: string[], hints: string[]): number {
  const wanted = normalizeLabel(city);
  const places = options
    .map((option, index) => ({ index, parts: option.split(",").map(normalizeLabel) }))
    .filter((place) => place.parts[0] === wanted);
  if (places.length < 2 || !hints.length) return places[0]?.index ?? -1;
  const known = new Set(hints.map(normalizeLabel));
  const score = (parts: string[]) => parts.slice(1).filter((part) => known.has(part)).length;
  const best = Math.max(...places.map((place) => score(place.parts)));
  return best ? (places.find((place) => score(place.parts) === best)?.index ?? -1) : -1;
}

/** Pick the option a stored answer means: exact, yes/no, then a unique substring. */
export function matchOption(answer: string, options: string[]): string | null {
  const wanted = normalizeLabel(answer);
  if (!wanted) return null;
  const exact = options.find((option) => normalizeLabel(option) === wanted);
  if (exact) return exact;
  if (isYes(answer) || isNo(answer)) {
    const polarity = isYes(answer);
    const polar = options.filter((option) => {
      const normalized = normalizeLabel(option);
      return polarity ? /^(yes|true)\b/.test(normalized) : /^(no|false)\b/.test(normalized);
    });
    // Never guess further: "no" is also inside "I do not wish to answer".
    return polar.length === 1 ? polar[0] : null;
  }
  // Whole words only: "male" is not "female".
  const within = (text: string, part: string) => ` ${text} `.includes(` ${part} `);
  const contains = options.filter((option) => {
    const normalized = normalizeLabel(option);
    return within(normalized, wanted) || (normalized.length > 2 && within(wanted, normalized));
  });
  return contains.length === 1 ? contains[0] : null;
}

/**
 * Whether a control still holds what was entered. Lenient about the site's own formatting (phone
 * masks, added scheme, autocompleted suffixes); it is looking for a value that was wiped or replaced.
 */
export function valueHeld(control: FieldControl, expected: string, actual: string): boolean {
  const squash = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const wanted = squash(expected);
  const held = squash(actual);
  if (!wanted) return true;
  if (!held) return false;
  if (control === "tel") {
    const digits = (value: string) => value.replace(/\D/g, "").replace(/^0+/, "");
    const a = digits(expected).slice(-7);
    return !a || digits(actual).endsWith(a);
  }
  if (control === "date") return true;
  return held.includes(wanted) || wanted.includes(held);
}
