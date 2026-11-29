import { flattenExperienceRoles, getItemLines, setItemLines } from "@shared/resume-links";
import type { ResumeV5Document } from "@shared/types";

/**
 * Duties kept per role by its place in the list (most recent or most relevant first): the top
 * roles get the most room, and roles further down, being older or less relevant, get fewer.
 */
const DUTIES_BY_POSITION = [4, 4, 3, 2];
/** A role never shows more than this many duties, and keeps at least MIN_ROLE_DUTIES if it has them. */
export const MAX_ROLE_DUTIES = 4;
export const MIN_ROLE_DUTIES = 1;
/** Points kept under each education (a school project, thesis and the like). */
export const EDUCATION_POINTS = 1;
/** Duties across the whole resume, so a tailored resume stays within two pages. */
export const TOTAL_DUTY_BUDGET = 20;

/**
 * How many duties each role may show, given how many it would like (most recent role first):
 * at most MAX_ROLE_DUTIES each, and when the total passes the page budget the oldest roles give
 * up duties first, never dropping below MIN_ROLE_DUTIES.
 */
export function budgetDuties(wanted: readonly number[]): number[] {
  const allowed = wanted.map((count) => Math.min(count, MAX_ROLE_DUTIES));
  let total = allowed.reduce((sum, count) => sum + count, 0);
  while (total > TOTAL_DUTY_BUDGET) {
    let index = allowed.length - 1;
    while (index >= 0 && allowed[index] <= MIN_ROLE_DUTIES) index--;
    if (index < 0) break;
    allowed[index]--;
    total--;
  }
  return allowed;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const OPEN_ENDED = /\b(present|current|currently|now|ongoing|today)\b/i;
const DATE =
  /(?:\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?,?\s+)?\b((?:19|20)\d{2})\b/gi;

/** A sortable number for a period such as "Jan 2022 – Present"; larger is more recent. */
export function periodRecency(period: string): { end: number; start: number } | null {
  const dates = [...period.matchAll(DATE)].map((match) => {
    const month = match[1] ? MONTHS.indexOf(match[1].toLowerCase()) : -1;
    // A year alone sorts after the same year's months it may span, so use the year's end.
    return Number(match[2]) * 12 + (month >= 0 ? month : 11);
  });
  const open = OPEN_ENDED.test(period);
  if (!dates.length && !open) return null;
  const start = dates[0] ?? Number.MAX_SAFE_INTEGER;
  const end = open ? Number.MAX_SAFE_INTEGER : (dates[dates.length - 1] ?? start);
  return { end, start: dates.length ? start : end };
}

/** Most recent first (current roles on top); undated items keep their relative order at the end. */
export function sortByRecency<T>(items: readonly T[], period: (item: T) => string): T[] {
  const keyed = items.map((item, index) => ({
    item,
    index,
    recency: periodRecency(period(item)),
  }));
  return keyed
    .sort((a, b) => {
      if (a.recency && b.recency)
        return (
          b.recency.end - a.recency.end || b.recency.start - a.recency.start || a.index - b.index
        );
      if (a.recency) return -1;
      if (b.recency) return 1;
      return a.index - b.index;
    })
    .map(({ item }) => item);
}

/** How many duties a role may keep, given its position in the experience list. */
export function dutyCapForRole(index: number): number {
  return DUTIES_BY_POSITION[index] ?? MIN_ROLE_DUTIES;
}

const words = (text: string) => text.toLowerCase().match(/[a-z0-9+#]+/g) ?? [];

/** Keep the `cap` lines that overlap the job description most, in their original order. */
export function pickLines<T extends { text: string }>(
  lines: readonly T[],
  jobDescription: string,
  cap: number,
  /** List the kept lines best match first instead of in their original order. */
  byRelevance = false,
): T[] {
  if (lines.length <= cap && !byRelevance) return [...lines];
  const terms = new Set(words(jobDescription));
  const scored = lines.map((line, index) => ({
    line,
    index,
    score: words(line.text).filter((word) => terms.has(word)).length,
  }));
  const best = [...scored].sort((a, b) => b.score - a.score || a.index - b.index).slice(0, cap);
  if (byRelevance) return best.map(({ line }) => line);
  const keep = new Set(best.map(({ index }) => index));
  return scored.filter(({ index }) => keep.has(index)).map(({ line }) => line);
}

type ExperienceItem = ResumeV5Document["sections"]["experience"]["items"][number];

function limitItem<T extends { description?: unknown }>(
  item: T,
  jobDescription: string,
  cap: number,
): T {
  const lines = getItemLines(item as never);
  if (lines.length <= cap) return item;
  return setItemLines(item as never, pickLines(lines, jobDescription, cap)) as unknown as T;
}

/**
 * Order experience most recent first and trim every role to a few duties, picked for the job.
 * Used when a resume is built straight from the base resume, which lists every duty.
 */
export function shapeBaseExperience(
  document: ResumeV5Document,
  jobDescription: string,
): ResumeV5Document {
  // Every position is its own entry after flattening, so order and budget them one by one.
  const ordered = sortByRecency(
    flattenExperienceRoles(document).sections.experience.items as ExperienceItem[],
    (item) => item.period,
  );
  const allowed = budgetDuties(
    ordered.map((item, index) =>
      Math.min(getItemLines(item as never).length, dutyCapForRole(index)),
    ),
  );
  const shaped = ordered.map((item, index) => limitItem(item, jobDescription, allowed[index]));
  return {
    ...document,
    sections: {
      ...document.sections,
      experience: { ...document.sections.experience, items: shaped },
      education: {
        ...document.sections.education,
        items: document.sections.education.items.map((item) =>
          limitItem(item, jobDescription, EDUCATION_POINTS),
        ),
      },
    },
  };
}
