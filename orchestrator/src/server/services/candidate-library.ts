import { isDeepStrictEqual } from "node:util";
import { librarySaveInput } from "@shared/library-save-input";
import { createHash, randomUUID } from "node:crypto";
import { badRequest, conflict, notFound } from "@infra/errors";
import { foldedLibraryText, parseLibraryData } from "@shared/candidate-library-schema";
import { splitDescription } from "@shared/resume-bullets";
import {
  applyLibraryUpdate,
  includeLibraryItem,
  isContactOnResume,
  isOnResume,
  PARENT_KIND_FOR_LINE,
  removeFromResume,
  setContactOnResume,
  stampLibraryRefs,
} from "@shared/resume-links";
import type {
  ExperienceBullet,
  ExperienceBulletInput,
  LibraryEditRequest,
  LibraryEditResult,
  LibraryItemUsage,
  LibrarySyncResult,
  ResumeV5Document,
} from "@shared/types";
import { and, asc, eq } from "drizzle-orm";
import { db, schema } from "../db";
import { getJobResumeSync, writeJobResume } from "../repositories/job-resumes";
import { normalizeBulletText } from "../repositories/experience-bullets";
import { getPrivateDataScope, privateDataScopeFilter } from "../tenancy/private-scope";

const table = schema.experienceBullets;
function library(): ExperienceBullet[] {
  return db
    .select()
    .from(table)
    .where(privateDataScopeFilter(table))
    .orderBy(asc(table.position), asc(table.createdAt), asc(table.id))
    .all()
    .map(({ tenantId: _t, userId: _u, ...item }) => item);
}
function resumes() {
  return db
    .select({ resume: schema.jobResumes, status: schema.jobs.status })
    .from(schema.jobResumes)
    .innerJoin(
      schema.jobs,
      and(eq(schema.jobs.id, schema.jobResumes.jobId), privateDataScopeFilter(schema.jobs)),
    )
    .where(privateDataScopeFilter(schema.jobResumes))
    .all();
}
const frozen = (status: string) => status === "applied" || status === "in_progress";
function save(row: typeof schema.jobResumes.$inferSelect, document: ResumeV5Document) {
  if (document === row.document) return false;
  const saved = db
    .update(schema.jobResumes)
    .set({
      document,
      revision: row.revision + 1,
      updatedAt: new Date().toISOString(),
    })
    .where(
      and(
        privateDataScopeFilter(schema.jobResumes),
        eq(schema.jobResumes.jobId, row.jobId),
        eq(schema.jobResumes.revision, row.revision),
      ),
    )
    .run();
  return saved.changes > 0;
}
function validate(input: ExperienceBulletInput, all: ExperienceBullet[], id?: string) {
  const kind = input.kind ?? "bullet";
  if (kind === "contact") {
    const data = input.data;
    if (
      !data ||
      !["email", "phone", "location", "website", "profile"].includes(String(data.type)) ||
      typeof data.value !== "string" ||
      !data.value.trim() ||
      ["label", "network", "username", "url"].some(
        (field) => data[field] !== undefined && typeof data[field] !== "string",
      )
    )
      throw badRequest("Invalid contact data");
  }
  const parentKind = PARENT_KIND_FOR_LINE[kind] ?? null;
  if (input.parentId) {
    const parent = all.find((item) => item.id === input.parentId);
    if (!parentKind || parent?.kind !== parentKind || parent.id === id)
      throw badRequest("Invalid library parent");
  } else if (kind === "project_point" || kind === "education_point")
    throw badRequest("A library point requires its parent");
  if (id && all.some((item) => item.parentId === id && PARENT_KIND_FOR_LINE[item.kind] !== kind))
    throw badRequest("Item kind is incompatible with its children");
}
function parentFields(parent: ExperienceBullet | undefined) {
  const period = String(parent?.data?.period ?? "").split(
    /\s+[–—−-]\s+|\s*[–—−]\s*|(?<=\d{4})\s*-\s*(?=[A-Za-z]|\d{4}(?:$|\D))/,
  );
  return {
    company: parent ? String(parent.data?.company ?? "") : null,
    role: parent?.text ?? null,
    startDate: parent ? period[0] || null : null,
    endDate: parent ? period.slice(1).join(" – ") || null : null,
  };
}
function normalizeContact(input: ExperienceBulletInput): ExperienceBulletInput {
  if (input.kind !== "contact") return input;
  const data = Object.fromEntries(
    Object.entries(input.data ?? {}).map(([key, value]) => [
      key,
      typeof value === "string" ? value.trim() : value,
    ]),
  );
  return { ...input, text: String(data.value ?? ""), data };
}
function insert(input: ExperienceBulletInput, all: ExperienceBullet[]) {
  const parent = all.find((item) => item.id === input.parentId);
  const { tenantId, userId } = getPrivateDataScope();
  const {
    tenantId: _t,
    userId: _u,
    ...item
  } = db
    .insert(table)
    .values({
      ...input,
      tenantId,
      userId,
      id: randomUUID(),
      ...(input.kind === "bullet" || input.kind === undefined
        ? parent
          ? parentFields(parent)
          : {
              company: input.company,
              role: input.role,
              startDate: input.startDate,
              endDate: input.endDate,
            }
        : { company: null, role: null, startDate: null, endDate: null }),
      position:
        input.position ??
        all.filter(
          (item) =>
            item.kind === (input.kind ?? "bullet") && item.parentId === (input.parentId ?? null),
        ).length,
      updatedAt: new Date().toISOString(),
    })
    .returning()
    .get();
  return item;
}
export function createLibraryItem(input: ExperienceBulletInput) {
  return db.transaction(() => createItem(input));
}
function createItem(input: ExperienceBulletInput) {
  const all = library();
  input = normalizeStructured(input);
  validate(input, all);
  const normalized = normalizeContact({
    ...input,
    kind: input.kind ?? "bullet",
  });
  const existing = all.find((item) => key(item) === key(normalized));
  if (existing) return existing;
  if (normalized.kind === "contact") markContacts({ forget: [key(normalized)] });
  return insert(normalized, all);
}
export function updateLibraryItem(
  id: string,
  input: Partial<ExperienceBulletInput>,
  skipJobId?: string,
) {
  return db.transaction(() => updateItem(id, input, skipJobId));
}
function updateItem(id: string, input: Partial<ExperienceBulletInput>, skipJobId?: string) {
  const all = library();
  const before = all.find((item) => item.id === id);
  if (!before) throw notFound("Bullet not found");
  if (input.kind && input.kind !== before.kind) throw badRequest("Library item kind cannot change");
  if (input.data !== undefined) input = { ...input, data: { ...before.data, ...input.data } };
  input = {
    ...input,
    data: normalizeStructured({ ...before, ...input }).data,
  };
  validate({ ...before, ...input }, all, id);
  if (before.kind === "contact") input = normalizeContact({ ...before, ...input });
  if (before.kind !== "bullet") {
    input = {
      ...input,
      company: null,
      role: null,
      startDate: null,
      endDate: null,
    };
  } else if (input.parentId !== undefined) {
    input = {
      ...input,
      ...parentFields(all.find((item) => item.id === input.parentId)),
    };
  }
  const {
    tenantId: _t,
    userId: _u,
    ...after
  } = db
    .update(table)
    .set({
      ...input,
      updatedAt: new Date(Math.max(Date.now(), Date.parse(before.updatedAt) + 1)).toISOString(),
    })
    .where(and(privateDataScopeFilter(table), eq(table.id, id)))
    .returning()
    .get();
  if (after.kind === "role") {
    db.update(table)
      .set(parentFields(after))
      .where(and(privateDataScopeFilter(table), eq(table.parentId, id)))
      .run();
  }
  if (after.kind === "contact" && key(before) !== key(after))
    markContacts({ remember: [key(before)], forget: [key(after)] });
  for (const { resume, status } of resumes())
    if (!frozen(status) && resume.jobId !== skipJobId)
      save(resume, applyLibraryUpdate(resume.document, before, after));
  return after;
}
function relatedIds(id: string, all: ExperienceBullet[]) {
  return new Set([id, ...all.filter((item) => item.parentId === id).map((item) => item.id)]);
}
export function libraryItemUsage(id: string): LibraryItemUsage {
  const all = library();
  if (!all.some((item) => item.id === id)) throw notFound("Library item not found");
  const ids = relatedIds(id, all);
  const result: LibraryItemUsage = { jobIds: [], frozenJobIds: [] };
  for (const { resume, status } of resumes())
    if (
      [...ids].some((ref) => {
        const item = all.find((item) => item.id === ref);
        return item?.kind === "contact"
          ? isContactOnResume(resume.document, item)
          : isOnResume(resume.document, ref);
      })
    )
      result[frozen(status) ? "frozenJobIds" : "jobIds"].push(resume.jobId);
  return result;
}
export function deleteLibraryItem(id: string, skipJobId?: string) {
  return db.transaction(() => {
    const all = library();
    if (!all.some((item) => item.id === id)) throw notFound("Bullet not found");
    const ids = relatedIds(id, all);
    for (const { resume, status } of resumes()) {
      if (frozen(status) || resume.jobId === skipJobId) continue;
      let document = resume.document;
      for (const ref of ids) {
        const item = all.find((item) => item.id === ref);
        document =
          item?.kind === "contact"
            ? setContactOnResume(document, item, false)
            : removeFromResume(document, ref);
      }
      save(resume, document);
    }
    const contacts = [...ids]
      .map((ref) => all.find((item) => item.id === ref))
      .filter((item): item is ExperienceBullet => item?.kind === "contact");
    if (contacts.length) markContacts({ remember: contacts.map(key) });
    for (const ref of ids)
      db.delete(table)
        .where(and(privateDataScopeFilter(table), eq(table.id, ref)))
        .run();
  });
}
function normal(value: unknown): string {
  if (typeof value === "string") return normalizeBulletText(value);
  if (Array.isArray(value)) return JSON.stringify(value.map(normal));
  if (value && typeof value === "object")
    return JSON.stringify(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, normal(v)]),
    );
  return String(value ?? "");
}
function normalPeriod(value: unknown) {
  return String(value ?? "").replace(/\s*[\p{Dash_Punctuation}−]\s*/gu, " – ");
}
function key(input: ExperienceBulletInput) {
  // A role is identified by employer/title/dates, even when old duty rows
  // lack its location or website. Skill keywords are merged by label.
  const data = input.data ?? {};
  if (input.kind === "contact") return JSON.stringify(["contact", data.type, normal(data.value)]);
  const identity =
    input.kind === "role"
      ? [data.company, normalPeriod(data.period)]
      : input.kind === "skill"
        ? null
        : input.kind === "project"
          ? [normalPeriod(data.period)]
          : input.kind === "education"
            ? [data.school, normalPeriod(data.period)]
            : input.kind === "award"
              ? [data.date]
              : input.kind === "certification"
                ? [data.issuer, data.date]
                : input.kind === "bullet" && !input.parentId
                  ? [input.company, input.role, input.startDate, input.endDate]
                  : null;
  return JSON.stringify([
    input.kind,
    normal(
      ["education", "award", "certification"].includes(input.kind ?? "")
        ? foldedLibraryText(input.kind ?? "bullet", input.text, input.data ?? null)
        : input.text,
    ),
    input.parentId ?? null,
    normal(identity),
  ]);
}
function normalizeStructured(input: ExperienceBulletInput): ExperienceBulletInput {
  if (!["education", "award", "certification"].includes(input.kind ?? "")) return input;
  try {
    return {
      ...input,
      data: parseLibraryData(input.kind ?? "bullet", input.data),
    };
  } catch {
    throw badRequest("Invalid structured library data");
  }
}
const FIRST_BUILD_KEY = "candidateLibraryFirstBuild";
const FROZEN_IMPORT_KEY = "candidateLibraryFrozenResumesImported";
// Fingerprint of the base resume the library last imported, so a replaced base is read again.
const BASE_HASH_KEY = "candidateLibraryBaseHash";
function baseFingerprint(base: ResumeV5Document): string {
  return createHash("sha256").update(JSON.stringify(base)).digest("hex");
}
function importedBaseFingerprint(): string | null {
  return (
    db
      .select({ value: schema.settings.value })
      .from(schema.settings)
      .where(and(privateDataScopeFilter(schema.settings), eq(schema.settings.key, BASE_HASH_KEY)))
      .get()?.value ?? null
  );
}
function rememberBaseFingerprint(value: string) {
  const where = and(
    privateDataScopeFilter(schema.settings),
    eq(schema.settings.key, BASE_HASH_KEY),
  );
  if (importedBaseFingerprint() === null) {
    const { tenantId, userId } = getPrivateDataScope();
    db.insert(schema.settings).values({ tenantId, userId, key: BASE_HASH_KEY, value }).run();
  } else {
    db.update(schema.settings)
      .set({ value, updatedAt: new Date().toISOString() })
      .where(where)
      .run();
  }
}
function hasImportMarker(key: string): boolean {
  return !!db
    .select({ key: schema.settings.key })
    .from(schema.settings)
    .where(and(privateDataScopeFilter(schema.settings), eq(schema.settings.key, key)))
    .get();
}
const DELETED_CONTACTS_KEY = "candidateLibraryDeletedContacts";
function deletedContacts(): Set<string> {
  const row = db
    .select({ value: schema.settings.value })
    .from(schema.settings)
    .where(
      and(privateDataScopeFilter(schema.settings), eq(schema.settings.key, DELETED_CONTACTS_KEY)),
    )
    .get();
  try {
    const parsed: unknown = row ? JSON.parse(row.value) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((v) => typeof v === "string") : []);
  } catch {
    return new Set();
  }
}
/** Remember contacts the user removed so a base-resume sync does not bring them back. */
function markContacts(change: { forget?: string[]; remember?: string[] }) {
  const keys = deletedContacts();
  for (const k of change.forget ?? []) keys.delete(k);
  for (const k of change.remember ?? []) keys.add(k);
  const value = JSON.stringify([...keys]);
  const where = and(
    privateDataScopeFilter(schema.settings),
    eq(schema.settings.key, DELETED_CONTACTS_KEY),
  );
  const exists = db.select({ key: schema.settings.key }).from(schema.settings).where(where).get();
  if (exists) {
    db.update(schema.settings)
      .set({ value, updatedAt: new Date().toISOString() })
      .where(where)
      .run();
  } else if (keys.size) {
    const { tenantId, userId } = getPrivateDataScope();
    db.insert(schema.settings).values({ tenantId, userId, key: DELETED_CONTACTS_KEY, value }).run();
  }
}
export function candidateLibraryNeedsFirstBuild(): boolean {
  return !hasImportMarker(FIRST_BUILD_KEY);
}
export function syncCandidateLibrary(
  base?: ResumeV5Document,
  revisions?: Map<string, { from: number; to: number }>,
  /** Link only this job's resume (used when it is opened), leaving the others and the base alone. */
  options?: { onlyJobId?: string },
): LibrarySyncResult {
  return db.transaction(() => {
    const firstBuild = candidateLibraryNeedsFirstBuild();
    // A base resume is imported on the first build and again whenever it has been replaced or
    // edited since; an unchanged one is not re-read, so facts the user deleted stay deleted.
    const importedBase = base ? baseFingerprint(base) : null;
    if (base && !firstBuild && importedBase === importedBaseFingerprint()) base = undefined;
    // Older completed builds already imported frozen resumes. Keep that
    // guarantee while allowing a missing base resume to be imported later.
    const importFrozen = !options?.onlyJobId && firstBuild && !hasImportMarker(FROZEN_IMPORT_KEY);
    const all = library();
    const result: LibrarySyncResult = { created: 0, skipped: 0, linked: 0 };
    function add(input: ExperienceBulletInput): ExperienceBullet {
      input = normalizeStructured(input);
      const existing = all.find((item) => key(item) === key(input));
      if (existing) {
        result.skipped++;
        // Legacy duties have no location/website. Enrich their generated role
        // from resume facts, while preserving facts already in the library.
        if (input.kind === "role") {
          const data = { ...existing.data };
          const hasValue = (value: unknown) =>
            typeof value === "string"
              ? Boolean(value.trim())
              : Boolean(value && typeof value === "object" && "url" in value && value.url);
          let changed = false;
          for (const field of ["location", "website"]) {
            if (!hasValue(data[field]) && hasValue(input.data?.[field])) {
              data[field] = input.data?.[field];
              changed = true;
            }
          }
          if (changed) {
            existing.data = data;
            db.update(table)
              .set({ data, updatedAt: new Date().toISOString() })
              .where(and(privateDataScopeFilter(table), eq(table.id, existing.id)))
              .run();
          }
        }
        if (input.kind === "skill") {
          const keywords = [
            ...(Array.isArray(existing.data?.keywords) ? (existing.data.keywords as string[]) : []),
          ];
          const seen = new Set(keywords.map(normal));
          for (const word of (input.data?.keywords ?? []) as string[])
            if (!seen.has(normal(word))) {
              keywords.push(word);
              seen.add(normal(word));
            }
          existing.data = { ...existing.data, keywords };
          db.update(table)
            .set({ data: existing.data })
            .where(and(privateDataScopeFilter(table), eq(table.id, existing.id)))
            .run();
        }
        return existing;
      }
      const item = insert(
        {
          ...normalizeContact(input),
          position: all.filter(
            (item) => item.kind === input.kind && item.parentId === (input.parentId ?? null),
          ).length,
        },
        all,
      );
      all.push(item);
      result.created++;
      return item;
    }
    if (base) {
      // Contacts the user deleted (or edited away from) must not be re-imported from the base resume.
      const removedContacts = deletedContacts();
      const addContact = (input: ExperienceBulletInput) => {
        if (removedContacts.has(key(normalizeContact(input)))) result.skipped++;
        else add(input);
      };
      for (const type of ["email", "phone", "location", "website"] as const) {
        const value = type === "website" ? base.basics.website.url : base.basics[type];
        if (value.trim())
          addContact({
            kind: "contact",
            text: value,
            source: "resume",
            data: {
              type,
              value,
              ...(type === "website" ? { label: base.basics.website.label } : {}),
            },
          });
      }
      for (const profile of base.sections.profiles.items) {
        const value = profile.website.url || profile.username;
        if (value.trim())
          addContact({
            kind: "contact",
            text: value,
            source: "resume",
            data: {
              type: "profile",
              value,
              network: profile.network,
              username: profile.username,
              url: profile.website.url,
              label: profile.website.label,
            },
          });
      }
    }
    const baseParents = new Map<string, ExperienceBullet>();
    if (base) {
      for (const item of base.sections.experience.items) {
        for (const role of [item, ...(item.roles ?? [])]) {
          if (
            role === item &&
            item.roles?.length &&
            !item.position &&
            !splitDescription(item.description).bullets.length
          )
            continue;
          baseParents.set(
            role.id,
            add({
              kind: "role",
              text: role.position,
              data: {
                company: item.company,
                location: item.location,
                website: item.website,
                period: role.period,
              },
              source: "resume",
              sourceExperienceId: role.id,
            }),
          );
        }
      }
    }
    for (const item of all.slice())
      if (item.kind === "bullet" && !item.parentId) {
        const role =
          (item.sourceExperienceId ? baseParents.get(item.sourceExperienceId) : undefined) ??
          add({
            kind: "role",
            text: item.role ?? "",
            data: {
              company: item.company || "",
              location: "",
              website: { url: "", label: "" },
              period: [item.startDate, item.endDate].filter(Boolean).join(" – "),
            },
            source: "resume",
          });
        item.parentId = role.id;
        item.position = all.filter(
          (child) => child.id !== item.id && child.kind === "bullet" && child.parentId === role.id,
        ).length;
        Object.assign(item, parentFields(role));
        db.update(table)
          .set({
            parentId: role.id,
            position: item.position,
            ...parentFields(role),
          })
          .where(and(privateDataScopeFilter(table), eq(table.id, item.id)))
          .run();
      }
    // An education keeps its points as library lines, like a project. Move the bullets an
    // older education description held into points, leaving only its prose behind.
    for (const education of all.filter((item) => item.kind === "education")) {
      const { introHtml, bullets } = splitDescription(String(education.data?.description ?? ""));
      if (!bullets.length) continue;
      for (const text of bullets)
        add({ kind: "education_point", text, parentId: education.id, source: "resume" });
      education.data = { ...education.data, description: introHtml };
      db.update(table)
        .set({ data: education.data, updatedAt: new Date().toISOString() })
        .where(and(privateDataScopeFilter(table), eq(table.id, education.id)))
        .run();
    }
    const saved = options?.onlyJobId
      ? resumes().filter(({ resume }) => resume.jobId === options.onlyJobId)
      : resumes();
    const documents = [
      ...(base ? [{ document: base, source: "resume" as const }] : []),
      ...saved
        .filter(({ status }) => importFrozen || !frozen(status))
        .map(({ resume }) => ({
          document: resume.document,
          source: "job_resume" as const,
        })),
    ];
    // Any explicit ref, including a dangling ref left by deletion, prevents
    // importing that same fact again. Still collect unlinked children.
    function parentFor(item: Record<string, unknown>, input: ExperienceBulletInput) {
      if (typeof item.libraryId === "string" && item.libraryId)
        return all.find((row) => row.id === item.libraryId);
      return add(input);
    }
    for (const { document, source } of documents) {
      for (const item of document.sections.experience.items) {
        const roles = [
          ...(!item.roles?.length ||
          item.position ||
          splitDescription(item.description).bullets.length
            ? [item]
            : []),
          ...(item.roles ?? []),
        ];
        for (const role of roles) {
          const parent =
            (source === "resume" ? baseParents.get(role.id) : undefined) ??
            parentFor(role, {
              kind: "role",
              text: role.position,
              data: {
                company: item.company,
                location: item.location,
                website: item.website,
                period: role.period,
              },
              source,
              sourceExperienceId: role.id,
            });
          if (!parent) continue;
          const refs =
            "bulletRefs" in role && Array.isArray(role.bulletRefs) ? role.bulletRefs : [];
          for (const [index, text] of splitDescription(role.description).bullets.entries()) {
            if (refs[index]) continue;
            add({
              kind: "bullet",
              text,
              parentId: parent.id,
              source,
              sourceExperienceId: role.id,
            });
          }
        }
      }
      for (const item of document.sections.projects.items) {
        const parent = parentFor(item, {
          kind: "project",
          text: item.name,
          data: { period: item.period, website: item.website },
          source,
        });
        if (!parent) continue;
        for (const [index, text] of splitDescription(item.description).bullets.entries()) {
          if (Array.isArray(item.bulletRefs) && item.bulletRefs[index]) continue;
          add({ kind: "project_point", text, parentId: parent.id, source });
        }
      }
      for (const item of document.sections.skills.items)
        if (!item.libraryId)
          add({
            kind: "skill",
            text: item.name,
            data: { keywords: item.keywords },
            source,
          });
      for (const item of document.sections.education.items) {
        const { introHtml, bullets } = splitDescription(item.description);
        const parent = parentFor(item, {
          kind: "education",
          text: item.degree,
          data: {
            schemaVersion: 2,
            area: item.area,
            grade: item.grade,
            description: introHtml,
            website: item.website,
            school: item.school,
            location: item.location,
            period: item.period,
          },
          source,
        });
        if (!parent) continue;
        for (const [index, text] of bullets.entries()) {
          if (Array.isArray(item.bulletRefs) && item.bulletRefs[index]) continue;
          add({ kind: "education_point", text, parentId: parent.id, source });
        }
      }
      for (const item of document.sections.awards.items)
        if (!item.libraryId)
          add({
            kind: "award",
            text: item.title,
            data: {
              schemaVersion: 2,
              date: item.date,
              awarder: item.awarder,
              description: item.description,
              website: item.website,
            },
            source,
          });
      for (const item of document.sections.certifications.items)
        if (!item.libraryId)
          add({
            kind: "certification",
            text: item.title,
            data: {
              schemaVersion: 2,
              description: item.description,
              issuer: item.issuer,
              website: item.website,
              date: item.date,
            },
            source,
          });
    }
    for (const { resume, status } of saved) {
      if (frozen(status)) continue;
      const stamped = stampLibraryRefs(resume.document, all);
      result.linked += stamped.linked;
      if (save(resume, stamped.doc))
        revisions?.set(resume.jobId, {
          from: resume.revision,
          to: resume.revision + 1,
        });
    }
    const { tenantId, userId } = getPrivateDataScope();
    if (importFrozen)
      db.insert(schema.settings)
        .values({ tenantId, userId, key: FROZEN_IMPORT_KEY, value: "1" })
        .run();
    if (firstBuild && base) {
      db.insert(schema.settings)
        .values({ tenantId, userId, key: FIRST_BUILD_KEY, value: "1" })
        .run();
    }
    if (base && importedBase) rememberBaseFingerprint(importedBase);
    return result;
  });
}

/** The receipt, library propagation and active resume share one synchronous transaction. */
export function commitLibraryEdit(jobId: string, request: LibraryEditRequest): LibraryEditResult {
  return db.transaction((tx) => {
    const job = tx
      .select({ status: schema.jobs.status })
      .from(schema.jobs)
      .where(and(privateDataScopeFilter(schema.jobs), eq(schema.jobs.id, jobId)))
      .get();
    if (!job) throw notFound("Job not found");
    const { action, operationId, baseRevision, document } = request;
    const all = library();
    let resume = getJobResumeSync(jobId) ?? {
      document,
      revision: 0,
      exists: false,
      updatedAt: null,
    };
    const receipts = schema.resumeLibraryReceipts;
    const fingerprint = createHash("sha256")
      .update(JSON.stringify({ action, baseRevision, document }))
      .digest("hex");
    const receipt = tx
      .select()
      .from(receipts)
      .where(
        and(
          privateDataScopeFilter(receipts),
          eq(receipts.jobId, jobId),
          eq(receipts.operationId, operationId),
        ),
      )
      .get();
    if (receipt) {
      if (receipt.fingerprint !== fingerprint)
        throw conflict("This operation was already used for another change.");
      const bullet = all.find((item) => item.id === receipt.libraryId);
      if (!bullet) throw conflict("The saved library item has since been removed.");
      return { bullet, resume, outcome: receipt.outcome };
    }
    if (resume.revision !== baseRevision) throw conflict("Resume changed. Review the latest copy.");
    let bullet: ExperienceBullet;
    let outcome: LibraryEditResult["outcome"];
    let next = resume.document;
    if (action.kind === "update") {
      const before = all.find((item) => item.id === action.target.libraryId);
      if (!before) throw notFound("Library item not found");
      if (before.updatedAt !== action.expectedUpdatedAt)
        throw conflict("Library item changed. Review its current values.");
      const reviewed = librarySaveInput(next, action.target, all);
      if ("code" in reviewed || !isDeepStrictEqual(reviewed.input, action.patch))
        throw conflict("The reviewed resume fields have changed.");

      bullet = updateItem(before.id, action.patch, jobId);
      if (!frozen(job.status)) next = applyLibraryUpdate(next, before, bullet);
      outcome = "updated";
    } else {
      bullet = createItem({ ...action.item, source: "job_resume" });
      outcome = all.some((item) => item.id === bullet.id) ? "reused" : "created";
      if (action.includeOnResume) {
        next = includeLibraryItem(next, bullet.id, outcome === "reused" ? all : [...all, bullet]);
        if (!isOnResume(next, bullet.id))
          throw badRequest("Choose a parent before adding this item to the resume.");
      }
    }
    if (next !== resume.document && !isDeepStrictEqual(next, resume.document))
      resume = writeJobResume(tx, jobId, baseRevision, next, { supersedeUploadedPdf: true });
    const { tenantId, userId } = getPrivateDataScope();
    tx.insert(receipts)
      .values({ tenantId, userId, jobId, operationId, fingerprint, libraryId: bullet.id, outcome })
      .run();
    return { bullet, resume, outcome };
  });
}
