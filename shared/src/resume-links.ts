/**
 * Links between a job resume (v5 resume document) and the candidate library.
 *
 * Spec: docs/prd/resume-editor-candidate-library.md (§5, §6)
 * Plan: docs/prd/resume-editor-candidate-library.PLAN.md
 *
 * Storage, all inside the v5 document so it saves with the same revision:
 * - item.libraryId   on experience/projects/skills/education/awards/
 *                    certifications items = the library role/project/skill/
 *                    education/award/certification id.
 * - item.bulletRefs  on experience/projects items = one library id (or null)
 *                    per bullet line, same order as the bullets in
 *                    item.description (`splitDescription` in resume-bullets).
 *
 * "Reworded" is not stored: a linked line is reworded when its text differs
 * from its library item's text (compare with `sameLineText`).
 *
 * Every function is pure and never mutates its inputs.
 */

import { foldedLibraryText } from "./candidate-library-schema";
import {
  bulletsToHtml,
  htmlToPlainText,
  joinDescription,
  splitDescription,
} from "./resume-bullets";
import type { CandidateItemKind, ExperienceBullet } from "./types/cowork";
import type { ResumeV5Document } from "./types/design-resume";

export type ResumeDoc = ResumeV5Document;
export type ResumeItem = Record<string, unknown>;

/** Resume section that holds each top-level library kind. */
export const KIND_SECTION: Partial<Record<CandidateItemKind, string>> = {
  role: "experience",
  project: "projects",
  skill: "skills",
  education: "education",
  award: "awards",
  certification: "certifications",
};

/** Library kinds that are lines inside a parent resume item. */
export const LINE_KINDS: readonly CandidateItemKind[] = [
  "bullet",
  "project_point",
  "education_point",
];

/** The line kind a parent library kind holds, and the parent kind of each line kind. */
export const LINE_KIND_FOR_PARENT: Partial<Record<CandidateItemKind, CandidateItemKind>> = {
  role: "bullet",
  project: "project_point",
  education: "education_point",
};
export const PARENT_KIND_FOR_LINE: Partial<Record<CandidateItemKind, CandidateItemKind>> = {
  bullet: "role",
  project_point: "project",
  education_point: "education",
};
/** The kind of library line kept in a resume section's items. */
export function lineKindForSection(section: string): CandidateItemKind {
  return section === "projects"
    ? "project_point"
    : section === "education"
      ? "education_point"
      : "bullet";
}

export interface ResumeLine {
  text: string;
  ref: string | null;
}

/** Normalised comparison (trim, collapse whitespace). */
export function sameLineText(a: string, b: string): boolean {
  return a.trim().replace(/\s+/g, " ") === b.trim().replace(/\s+/g, " ");
}

/** Bullet lines of an experience/projects item with their refs. */
export function getItemLines(item: ResumeItem): ResumeLine[] {
  const refs = Array.isArray(item.bulletRefs) ? item.bulletRefs : [];
  return splitDescription(string(item.description)).bullets.map((text, index) => ({
    text,
    ref: typeof refs[index] === "string" ? refs[index] : null,
  }));
}

/**
 * Writes lines back: description bullets (keeping intro prose, via
 * joinDescription) and bulletRefs in the same order.
 */
export function setItemLines(item: ResumeItem, lines: ResumeLine[]): ResumeItem {
  const current = getItemLines(item);
  const refs = lines.map((line) => line.ref);
  if (equal(current, lines) && (item.bulletRefs === undefined || equal(item.bulletRefs, refs)))
    return item;
  const original = string(item.description);
  return {
    ...item,
    description: equal(
      current.map((line) => line.text),
      lines.map((line) => line.text),
    )
      ? original
      : descriptionWithLines(original, current, lines),
    bulletRefs: refs,
  };
}

// Keep original markup for unchanged lines, including when lines move or a
// sibling is removed. Match refs as well as text so duplicate lines stay distinct.
function descriptionWithLines(
  original: string,
  current: ResumeLine[],
  lines: ResumeLine[],
): string {
  const markup = [...original.matchAll(/<(ul|ol)\b[^>]*>[\s\S]*?<\/\1\s*>/gi)]
    .flatMap(([list]) => [...list.matchAll(/<li\b[^>]*>[\s\S]*?<\/li>/gi)])
    .map(([html]) => html)
    .filter((html) => htmlToPlainText(html));
  const used = new Set<number>();
  const rendered = lines.map((line) => {
    const index = current.findIndex(
      (value, index) => !used.has(index) && value.ref === line.ref && value.text === line.text,
    );
    if (index >= 0 && markup[index]) {
      used.add(index);
      return markup[index];
    }
    return bulletsToHtml([line.text]).slice(4, -5).replace(/\r?\n/g, "<br>");
  });
  let index = 0;
  return joinDescription(
    splitDescription(original).introHtml,
    lines.map((line) => line.text),
    original,
  ).replace(/<li\b[^>]*>[\s\S]*?<\/li>/gi, () => rendered[index++]);
}

function matchesContactProfile(
  profile: ResumeDoc["sections"]["profiles"]["items"][number],
  item: ExperienceBullet,
): boolean {
  return (
    profile.libraryId === item.id ||
    (profile.website.url || profile.username) === string(item.data?.value)
  );
}

/** Contact selection follows document values, including contacts without library links. */
export function isContactOnResume(doc: ResumeDoc, item: ExperienceBullet): boolean {
  const data = item.data ?? {};
  const value = string(data.value);
  if (!value) return false;
  switch (data.type) {
    case "email":
    case "phone":
    case "location":
      return doc.basics[data.type] === value;
    case "website":
      return doc.basics.website.url === value;
    case "profile":
      return doc.sections.profiles.items.some((profile) => matchesContactProfile(profile, item));
    default:
      return false;
  }
}

/** Set one basic contact (radio semantics) or add/remove one profile. Pure. */
export function setContactOnResume(
  doc: ResumeDoc,
  item: ExperienceBullet,
  checked: boolean,
): ResumeDoc {
  if (isContactOnResume(doc, item) === checked) return doc;
  const data = item.data ?? {};
  const value = string(data.value);
  switch (data.type) {
    case "email":
    case "phone":
    case "location":
      return {
        ...doc,
        basics: { ...doc.basics, [data.type]: checked ? value : "" },
      };
    case "website":
      return {
        ...doc,
        basics: {
          ...doc.basics,
          website: {
            ...doc.basics.website,
            url: checked ? value : "",
            label: checked ? string(data.label) : "",
          },
        },
      };
    case "profile": {
      const section = doc.sections.profiles;
      const items = checked
        ? [
            ...section.items,
            {
              id: globalThis.crypto.randomUUID(),
              hidden: false,
              icon: "",
              libraryId: item.id,
              network: string(data.network),
              username: string(data.username),
              website: {
                url: typeof data.url === "string" ? data.url : value,
                label: string(data.label),
              },
            },
          ]
        : section.items.filter((profile) => !matchesContactProfile(profile, item));
      return {
        ...doc,
        sections: { ...doc.sections, profiles: { ...section, items } },
      };
    }
    default:
      return doc;
  }
}

/** true when the library item (any kind) is on this resume. */
export function isOnResume(doc: ResumeDoc, libraryId: string): boolean {
  let found = false;
  mapItems(doc, (item) => {
    if (item.libraryId === libraryId || getItemLines(item).some((line) => line.ref === libraryId))
      found = true;
    return item;
  });
  return found;
}

function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}
/** An education's description holds its prose and its points; the library field is the prose. */
function proseOf(html: unknown): string {
  return splitDescription(string(html)).introHtml;
}
function equal(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
function websiteValue(value: unknown, existing?: unknown) {
  const fallback =
    existing && typeof existing === "object" ? (existing as Record<string, unknown>) : {};
  const website =
    value && typeof value === "object" ? (value as Record<string, unknown>) : { url: value };
  return {
    url: typeof website.url === "string" ? website.url : string(fallback.url),
    ...(typeof website.inlineLink === "boolean" ? { inlineLink: website.inlineLink } : {}),
    label: typeof website.label === "string" ? website.label : string(fallback.label),
  };
}
function fields(item: ExperienceBullet, existingWebsite?: unknown): ResumeItem {
  const data = item.data ?? {};
  const website = websiteValue(data.website, existingWebsite);
  switch (item.kind) {
    case "role":
      return {
        company: string(data.company).trim() ? string(data.company) : "—",
        position: item.text,
        location: string(data.location),
        period: string(data.period),
        website,
      };
    case "project":
      return { name: item.text, period: string(data.period), website };
    case "skill":
      return { name: item.text };
    case "education":
      return {
        degree: item.text,
        school: string(data.school).trim() ? string(data.school) : "—",
        location: string(data.location),
        period: string(data.period),
        area: string(data.area),
        grade: string(data.grade),
        // The library keeps only the prose; an education's points are its own lines.
        description: proseOf(data.description),
        website,
      };
    case "award":
      return {
        title: item.text,
        date: string(data.date),
        awarder: string(data.awarder),
        description: string(data.description),
        website,
      };
    case "certification":
      return {
        title: item.text,
        issuer: string(data.issuer),
        date: string(data.date),
        website,
        description: string(data.description),
      };
    default:
      throw new Error("A library line requires its parent resume item");
  }
}

/**
 * Builds the v5 item for a top-level library item (role → experience entry
 * with position/period from the role and company/location/website from its
 * data; project; skill with ALL its keywords; education; award;
 * certification), with a fresh id, hidden: false, libraryId set, and — for
 * role/project — no bullet lines.
 */
export function libraryItemToResumeItem(item: ExperienceBullet): ResumeItem {
  const base = {
    id: globalThis.crypto.randomUUID(),
    hidden: false,
    libraryId: item.id,
  };
  const derived = fields(item);
  switch (item.kind) {
    case "role":
      return {
        ...base,
        ...derived,
        description: "",
        bulletRefs: [],
        roles: [],
      };
    case "project":
      return { ...base, ...derived, description: "", bulletRefs: [] };
    case "skill":
      return {
        ...base,
        ...derived,
        icon: "",
        proficiency: "",
        level: 0,
        keywords: Array.isArray(item.data?.keywords)
          ? item.data.keywords.filter((word): word is string => typeof word === "string")
          : [],
      };
    case "education":
      return {
        ...base,
        website: { url: "", label: "" },
        ...derived,
        bulletRefs: [],
      };
    case "award":
      return { ...base, website: { url: "", label: "" }, ...derived };
    default:
      return { ...base, ...derived };
  }
}

/**
 * Fields of a linked top-level item that differ from its library item, as
 * field → library value ("website" compares the URL). Like a reworded line,
 * this is derived, not stored. Skill keywords are a per-resume pick: ignored.
 */
export function changedLibraryFields(
  item: ResumeItem,
  library: readonly ExperienceBullet[],
): Record<string, string> {
  const source = library.find((entry) => entry.id === item.libraryId);
  if (!source || !KIND_SECTION[source.kind]) return {};
  const changed: Record<string, string> = {};
  for (const [field, value] of Object.entries(fields(source))) {
    const plain = (v: unknown) =>
      field === "description"
        ? htmlToPlainText(source.kind === "education" ? proseOf(v) : string(v))
        : string(v);
    const [mine, theirs] =
      field === "website"
        ? [(item.website as { url?: unknown } | undefined)?.url, (value as { url: string }).url]
        : [item[field], value];
    if (!sameLineText(plain(mine), plain(theirs))) changed[field] = plain(theirs);
  }
  // Skill keywords are a per-job selection from the library's full pool, not
  // a single canonical value to diff/reset to (resetEntryFields leaves them
  // as picked) -- but the AI's selection for this job is still worth tinting.
  if (source.kind === "skill" && Array.isArray(source.data?.keywords)) {
    const pool = source.data.keywords.filter((value): value is string => typeof value === "string");
    const mine = Array.isArray(item.keywords)
      ? item.keywords.filter((value): value is string => typeof value === "string")
      : [];
    if (!equal(mine, pool)) changed.keywords = pool.join(", ");
  }
  return changed;
}

/** The item with its library fields restored (skill keywords stay as picked). */
export function resetEntryFields(
  item: ResumeItem,
  library: readonly ExperienceBullet[],
): ResumeItem {
  const source = library.find((entry) => entry.id === item.libraryId);
  if (!source || !KIND_SECTION[source.kind]) return item;
  const reset = fields(source, item.website);
  // Reset the prose only: the points stay.
  if (source.kind === "education")
    reset.description = joinDescription(
      string(reset.description),
      getItemLines(item).map((line) => line.text),
      string(item.description),
    );
  return { ...item, ...reset };
}

// Copy only changed paths; this also visits linked items in custom sections.
function mapItems(doc: ResumeDoc, update: (item: ResumeItem) => ResumeItem | null): ResumeDoc {
  const section = <T extends { items: ResumeItem[] }>(value: T): T => {
    const items = value.items.map(update).filter((item): item is ResumeItem => item !== null);
    return items.length === value.items.length &&
      items.every((item, index) => item === value.items[index])
      ? value
      : { ...value, items };
  };
  const sections = Object.fromEntries(
    Object.entries(doc.sections).map(([key, value]) => [
      key,
      value && typeof value === "object" && "items" in value && Array.isArray(value.items)
        ? section(value as { items: ResumeItem[] })
        : value,
    ]),
  );
  const customSections = doc.customSections.map(section);
  if (
    Object.keys(sections).every((key) => sections[key] === doc.sections[key]) &&
    customSections.every((value, index) => value === doc.customSections[index])
  )
    return doc;
  return {
    ...doc,
    sections: sections as ResumeDoc["sections"],
    customSections,
  };
}

function appendItem(doc: ResumeDoc, kind: CandidateItemKind, item: ResumeItem): ResumeDoc {
  const key = KIND_SECTION[kind];
  if (!key) return doc;
  const section = doc.sections[key] as { items: ResumeItem[] };
  let insertionIndex = section.items.length;
  if (kind === "role") {
    section.items.forEach((entry, index) => {
      if (sameLineText(string(entry.company), string(item.company))) insertionIndex = index + 1;
    });
  }
  const items = [...section.items];
  items.splice(insertionIndex, 0, item);
  return {
    ...doc,
    sections: {
      ...doc.sections,
      [key]: { ...section, items },
    },
  };
}

/**
 * Ticks a library item on (PRD R2):
 * - top-level kind: append its resume item to the end of its section, except
 *   a role goes right after the last experience entry with the same company
 *   (end of its job) when there is one; for role/project also append ALL its
 *   library children as linked lines, and for education only its first point.
 * - bullet/project_point/education_point: append as a linked line to its parent's resume
 *   item, adding the parent first (without other children) if missing.
 * No-op when already on the resume. `library` = all library items.
 */
export function addToResume(
  doc: ResumeDoc,
  libraryId: string,
  library: ExperienceBullet[],
): ResumeDoc {
  if (isOnResume(doc, libraryId)) return doc;
  const item = library.find((value) => value.id === libraryId);
  if (!item) return doc;
  if (item.kind === "contact") return setContactOnResume(doc, item, true);
  if (LINE_KINDS.includes(item.kind)) {
    const parent = library.find(
      (value) => value.id === item.parentId && value.kind === PARENT_KIND_FOR_LINE[item.kind],
    );
    if (!parent) return doc;
    const next = isOnResume(doc, parent.id)
      ? doc
      : appendItem(doc, parent.kind, libraryItemToResumeItem(parent));
    return mapItems(next, (entry) =>
      entry.libraryId === parent.id
        ? setItemLines(entry, [...getItemLines(entry), { text: item.text, ref: item.id }])
        : entry,
    );
  }
  let entry = libraryItemToResumeItem(item);
  if (LINE_KIND_FOR_PARENT[item.kind]) {
    entry = setItemLines(
      entry,
      library
        .filter(
          (child) => child.parentId === item.id && child.kind === LINE_KIND_FOR_PARENT[item.kind],
        )
        .sort((a, b) => a.position - b.position)
        // A school project or thesis: one point is enough. Others can be ticked one by one.
        .slice(0, item.kind === "education" ? 1 : undefined)
        .map((child) => ({ text: child.text, ref: child.id })),
    );
  }
  return appendItem(doc, item.kind, entry);
}

/** Ticks off: removes the item (and its lines) or the line. No-op if absent. */
export function removeFromResume(doc: ResumeDoc, libraryId: string): ResumeDoc {
  return mapItems(doc, (item) => {
    if (item.libraryId === libraryId) return null;
    const lines = getItemLines(item);
    return lines.some((line) => line.ref === libraryId)
      ? setItemLines(
          item,
          lines.filter((line) => line.ref !== libraryId),
        )
      : item;
  });
}

/**
 * Library item changed from `before` to `after` (R3, R9):
 * - lines with ref === id whose text still equals before.text → after.text
 *   (reworded lines are left alone);
 * - top-level items with libraryId === id get their fields re-derived from
 *   `after` only while each field still equals its previous library value.
 *   Skills: the label follows the library; the resume keeps its own ticked keywords (keywords have no ids).
 * Returns the same object when nothing changed.
 */
export function applyLibraryUpdate(
  doc: ResumeDoc,
  before: ExperienceBullet,
  after: ExperienceBullet,
): ResumeDoc {
  if (before.kind === "contact") {
    if (equal(before.data, after.data) || !isContactOnResume(doc, before)) return doc;
    if (before.data?.type === "profile" && after.data?.type === "profile") {
      const section = doc.sections.profiles;
      const data = after.data;
      return {
        ...doc,
        sections: {
          ...doc.sections,
          profiles: {
            ...section,
            items: section.items.map((profile) =>
              matchesContactProfile(profile, before)
                ? {
                    ...profile,
                    libraryId: after.id,
                    network: string(data.network),
                    username: string(data.username),
                    website: {
                      ...profile.website,
                      url: typeof data.url === "string" ? data.url : string(data.value),
                      label: string(data.label),
                    },
                  }
                : profile,
            ),
          },
        },
      };
    }
    return setContactOnResume(setContactOnResume(doc, before, false), after, true);
  }
  return mapItems(doc, (item) => {
    let next = item;
    if (item.libraryId === before.id) {
      const previous = fields(before);
      const derived = fields(after, item.website);
      // An education's description also holds its points; only its prose follows the library.
      const mine = (key: string) =>
        before.kind === "education" && key === "description" ? proseOf(item[key]) : item[key];
      const changes = Object.fromEntries(
        Object.entries(derived)
          .filter(
            ([key, value]) =>
              key !== "website" && equal(mine(key), previous[key]) && !equal(mine(key), value),
          )
          .map(([key, value]) => [
            key,
            before.kind === "education" && key === "description"
              ? joinDescription(
                  string(value),
                  getItemLines(item).map((line) => line.text),
                  string(item.description),
                )
              : value,
          ]),
      );
      if (derived.website && item.website && typeof item.website === "object") {
        const current = item.website as Record<string, unknown>;
        const oldWebsite = previous.website as Record<string, unknown>;
        const websiteChanges = Object.fromEntries(
          Object.entries(derived.website).filter(
            ([key, value]) => equal(current[key], oldWebsite[key]) && !equal(current[key], value),
          ),
        );
        if (Object.keys(websiteChanges).length) changes.website = { ...current, ...websiteChanges };
      }
      if (Object.keys(changes).length) next = { ...item, ...changes };
    }
    const lines = getItemLines(next);
    if (
      lines.some(
        (line) =>
          line.ref === before.id &&
          sameLineText(line.text, before.text) &&
          line.text !== after.text,
      )
    ) {
      next = setItemLines(
        next,
        lines.map((line) =>
          line.ref === before.id && sameLineText(line.text, before.text)
            ? { ...line, text: after.text }
            : line,
        ),
      );
    }
    return next;
  });
}

/** "Reset to library text": sets the line text back to the library text. */
export function resetLine(
  doc: ResumeDoc,
  resumeItemId: string,
  lineIndex: number,
  library: ExperienceBullet[],
): ResumeDoc {
  return mapItems(doc, (item) => {
    if (item.id !== resumeItemId) return item;
    const lines = getItemLines(item);
    const line = lines[lineIndex];
    const original = line?.ref ? library.find((value) => value.id === line.ref) : undefined;
    if (!line || !original || line.text === original.text) return item;
    return setItemLines(
      item,
      lines.map((value, index) =>
        index === lineIndex ? { ...value, text: original.text } : value,
      ),
    );
  });
}

function entryText(item: ResumeItem, kind: CandidateItemKind): string {
  switch (kind) {
    case "role":
      return string(item.position);
    case "project":
    case "skill":
      return string(item.name);
    case "education":
      return string(item.degree);
    case "award":
      return string(item.title);
    case "certification":
      return string(item.title);
    default:
      return "";
  }
}

/**
 * Migration / sync: for items and lines without links, find the library item
 * by kind + normalised text (lines: only children of the item's matched
 * parent; an item with no matched parent gets no line links) and stamp
 * libraryId / bulletRefs. Never changes any text. Refs to ids missing from
 * the library (deleted items on frozen resumes) count as unlinked
 * everywhere and are left as they are.
 */
export function stampLibraryRefs(
  doc: ResumeDoc,
  library: ExperienceBullet[],
): { doc: ResumeDoc; linked: number } {
  let linked = 0;
  const stamp = (item: ResumeItem, kind: CandidateItemKind): ResumeItem => {
    let next = item;
    if (!item.libraryId) {
      // An education's points are its own lines, so only its prose takes part in the match.
      const folded = (text: string, data: Record<string, unknown> | null) =>
        foldedLibraryText(
          kind,
          text,
          kind === "education" && data
            ? { ...data, description: splitDescription(string(data.description)).introHtml }
            : data,
        );
      const matches = library.filter(
        (value) =>
          value.kind === kind &&
          (["education", "award", "certification"].includes(kind)
            ? sameLineText(folded(value.text, value.data), folded(entryText(item, kind), item))
            : sameLineText(value.text, entryText(item, kind))),
      );
      const match =
        matches.find((value) =>
          kind === "role"
            ? sameLineText(string(value.data?.company), string(item.company)) &&
              sameLineText(string(value.data?.period), string(item.period))
            : kind === "education"
              ? sameLineText(string(value.data?.school), string(item.school)) &&
                sameLineText(string(value.data?.period), string(item.period))
              : kind === "award"
                ? sameLineText(string(value.data?.date), string(item.date))
                : kind === "certification"
                  ? sameLineText(string(value.data?.issuer), string(item.issuer)) &&
                    sameLineText(string(value.data?.date), string(item.date))
                  : kind === "project"
                    ? sameLineText(string(value.data?.period), string(item.period))
                    : true,
        ) ??
        (!["education", "award", "certification"].includes(kind) && matches.length === 1
          ? matches[0]
          : undefined);
      if (match) {
        next = { ...next, libraryId: match.id };
        linked++;
      }
    }
    if (
      LINE_KIND_FOR_PARENT[kind] &&
      library.some((value) => value.id === next.libraryId && value.kind === kind)
    ) {
      let changed = false;
      const lines = getItemLines(next).map((line) => {
        if (line.ref) return line;
        const match = library.find(
          (value) =>
            value.kind === LINE_KIND_FOR_PARENT[kind] &&
            value.parentId === next.libraryId &&
            sameLineText(value.text, line.text),
        );
        if (!match) return line;
        changed = true;
        linked++;
        return { ...line, ref: match.id };
      });
      if (changed) next = { ...next, bulletRefs: lines.map((line) => line.ref) };
    }
    return next;
  };
  let next = doc;
  for (const [kind, key] of Object.entries(KIND_SECTION)) {
    const section = next.sections[key] as { items: ResumeItem[] };
    const items = section.items.map((item) => stamp(item, kind as CandidateItemKind));
    if (items.some((item, index) => item !== section.items[index]))
      next = {
        ...next,
        sections: { ...next.sections, [key]: { ...section, items } },
      };
  }
  const customSections = next.customSections.map((section) => {
    const kind = Object.entries(KIND_SECTION).find(([, key]) => key === section.type)?.[0] as
      | CandidateItemKind
      | undefined;
    if (!kind) return section;
    const items = section.items.map((item) => stamp(item, kind));
    return items.some((item, index) => item !== section.items[index])
      ? { ...section, items }
      : section;
  });
  if (customSections.some((section, index) => section !== next.customSections[index]))
    next = {
      ...next,
      customSections: customSections as ResumeDoc["customSections"],
    };
  return { doc: next, linked };
}

export function includeLibraryItem(
  document: ResumeDoc,
  libraryId: string,
  library: ExperienceBullet[],
): ResumeDoc {
  const linked = library.find((row) => row.id === libraryId);
  const next = structuredClone(addToResume(document, libraryId, library));
  for (const section of Object.values(next.sections)) {
    if (
      !section ||
      typeof section !== "object" ||
      !("items" in section) ||
      !Array.isArray(section.items)
    )
      continue;
    for (const item of section.items as ResumeItem[])
      if (
        item.libraryId === libraryId ||
        (linked?.parentId && item.libraryId === linked.parentId)
      ) {
        item.hidden = false;
        (section as { hidden?: boolean }).hidden = false;
      }
  }
  return next;
}

/**
 * Brings a resume up to date with the library: links what has no link yet, restores every linked
 * line and entry to its library text, adds the contacts that fill an empty slot, and adds the
 * library roles, projects, skills, education, awards and certifications the resume lacks (each
 * with its points). Nothing is removed. Used to refresh the base resume from the library.
 */
export function refreshFromLibrary(
  document: ResumeDoc,
  library: ExperienceBullet[],
): { doc: ResumeDoc; added: number; updated: number } {
  let next = stampLibraryRefs(document, library).doc;
  let updated = 0;
  next = mapItems(next, (item) => {
    let out = item;
    if (out.libraryId) {
      const reset = resetEntryFields(out, library);
      if (!equal(reset, out)) {
        out = reset;
        updated++;
      }
    }
    const lines = getItemLines(out);
    const fresh = lines.map((line) => {
      const source = line.ref ? library.find((row) => row.id === line.ref) : undefined;
      return source && source.text !== line.text ? { ...line, text: source.text } : line;
    });
    if (fresh.some((line, index) => line !== lines[index])) {
      updated += fresh.filter((line, index) => line !== lines[index]).length;
      out = setItemLines(out, fresh);
    }
    return out;
  });
  let added = 0;
  for (const item of library) {
    if (item.kind === "contact") {
      const type = string(item.data?.type);
      const single = ["email", "phone", "location", "website"].includes(type);
      const taken = single
        ? type === "website"
          ? Boolean(next.basics.website?.url)
          : Boolean(next.basics[type as "email" | "phone" | "location"])
        : false;
      if (isContactOnResume(next, item) || taken) continue;
      next = setContactOnResume(next, item, true);
      added++;
    } else if (KIND_SECTION[item.kind] && !isOnResume(next, item.id)) {
      next = addToResume(next, item.id, library);
      added++;
    }
  }
  return { doc: next, added, updated };
}

/**
 * Replaces the contacts and every library-backed section of a resume with what the library holds:
 * every contact, role, project, skill group, education, award and certification, each with all its
 * points, all linked. Layout, summary, headline and custom sections are kept.
 */
export function resetToLibrary(
  document: ResumeDoc,
  library: ExperienceBullet[],
): { doc: ResumeDoc; added: number } {
  const sections = { ...document.sections } as Record<string, { items: unknown[] }>;
  for (const key of [...Object.values(KIND_SECTION), "profiles"] as string[])
    if (sections[key]) sections[key] = { ...sections[key], items: [] };
  const blank = {
    ...document,
    basics: {
      ...document.basics,
      email: "",
      phone: "",
      location: "",
      website: { ...document.basics.website, url: "", label: "" },
    },
    sections: sections as unknown as ResumeDoc["sections"],
  } as ResumeDoc;
  const { doc, added } = refreshFromLibrary(blank, library);
  return { doc, added };
}

/**
 * Employers with several positions keep the extra positions in `item.roles`, which the editor does
 * not show, so their duties could be neither read nor edited there. Give every position its own
 * experience entry (the shape generated resumes already use), keeping each one's own library
 * links, dates and duties.
 */
export function flattenExperienceRoles<T extends ResumeDoc>(document: T): T {
  type Entry = ResumeDoc["sections"]["experience"]["items"][number];
  const items = document.sections.experience.items;
  if (!items.some((item) => item.roles?.length)) return document;
  const flat = items.flatMap((item): Entry[] => {
    const roles = item.roles ?? [];
    if (!roles.length) return [item];
    const own = Boolean(item.position) || getItemLines(item as unknown as ResumeItem).length > 0;
    return [
      ...(own ? [{ ...item, roles: [] }] : []),
      ...roles.map((role) => {
        const { libraryId: _employerLink, bulletRefs: _employerRefs, ...employer } = item;
        return {
          ...employer,
          ...role,
          ...(role.libraryId ? { libraryId: role.libraryId } : {}),
          roles: [],
        } as Entry;
      }),
    ];
  });
  return {
    ...document,
    sections: {
      ...document.sections,
      experience: { ...document.sections.experience, items: flat },
    },
  } as T;
}
