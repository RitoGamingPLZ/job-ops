import { flattenExperienceRoles, getItemLines, setItemLines } from "@shared/resume-links";
import type { ResumeV5Document } from "@shared/types";

/** Duties kept per role: the most recent roles get more room, older roles fewer. */
export const RECENT_ROLE_DUTIES = 4;
export const OLDER_ROLE_DUTIES = 3;
const RECENT_ROLE_COUNT = 2;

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

/** How many duties a role may keep, given its position in the (recent-first) experience list. */
export function dutyCapForRole(index: number): number {
  return index < RECENT_ROLE_COUNT ? RECENT_ROLE_DUTIES : OLDER_ROLE_DUTIES;
}

const words = (text: string) => text.toLowerCase().match(/[a-z0-9+#]+/g) ?? [];

/** Keep the `cap` lines that overlap the job description most, in their original order. */
export function pickLines<T extends { text: string }>(
  lines: readonly T[],
  jobDescription: string,
  cap: number,
): T[] {
  if (lines.length <= cap) return [...lines];
  const terms = new Set(words(jobDescription));
  const scored = lines.map((line, index) => ({
    line,
    index,
    score: words(line.text).filter((word) => terms.has(word)).length,
  }));
  const keep = new Set(
    [...scored]
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .slice(0, cap)
      .map(({ index }) => index),
  );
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
  const items = flattenExperienceRoles(document).sections.experience.items;
  const latest = (item: ExperienceItem) =>
    [item.period, ...(item.roles ?? []).map((role) => role.period)].join(" ");
  const ordered = sortByRecency(items, latest);
  let position = 0;
  const shaped = ordered.map((item) => {
    const hasOwnRole = Boolean(item.position) || getItemLines(item as never).length > 0;
    const ownCap = hasOwnRole ? dutyCapForRole(position++) : 0;
    const roles = sortByRecency(item.roles ?? [], (role) => role.period).map((role) =>
      limitItem(role, jobDescription, dutyCapForRole(position++)),
    );
    return { ...(ownCap ? limitItem(item, jobDescription, ownCap) : item), roles };
  });
  return {
    ...document,
    sections: {
      ...document.sections,
      experience: { ...document.sections.experience, items: shaped },
    },
  };
}
