import { getJobsFromBoard, isGreenhouseUrl, parseGreenhouseUrl } from "@career-boards/greenhouse";
import { type ApplyTarget, detectApplyTarget } from "@server/apply/platforms";
import type { ApplyRunner } from "@server/apply/runner";
import greenhouseCatalog from "@server/config/career-boards-greenhouse.json";
import { tryParseSafeHttpsUrl } from "@server/watchlist/adapters/url";
import { normalizeCompanyName, normalizeJobTitle } from "@shared/job-matching";
import type { ApplicationTraceEntry, Job } from "@shared/types";

type TraceLookup = (code: ApplicationTraceEntry["code"]) => void;

function httpsUrls(values: (string | null)[]): string[] {
  const urls = values.flatMap((value) => {
    const url = value ? tryParseSafeHttpsUrl(value) : null;
    return url ? [url.href] : [];
  });
  return [...new Set(urls)];
}

function targets(links: string[]): ApplyTarget[] {
  const candidates = new Map<string, ApplyTarget>();
  for (const link of links) {
    const target = detectApplyTarget(link);
    if (target) {
      const url = new URL(target.applyUrl);
      const jobId = url.searchParams.get("token") ?? url.searchParams.get("gh_jid") ?? "";
      const key = `${url.origin}${url.pathname.replace(/\/$/, "")}:${jobId}`;
      if (!candidates.has(key)) candidates.set(key, target);
    }
  }
  return [...candidates.values()];
}

async function matchingGreenhouseTargets(
  links: string[],
  job: Job,
  trustedBoard: boolean,
  signal: AbortSignal,
  trace: TraceLookup,
): Promise<ApplyTarget[]> {
  const boards = new Map<string, string>();
  for (const link of links.filter(isGreenhouseUrl)) {
    const { token, canonicalCareersUrl } = parseGreenhouseUrl(link);
    if (!boards.has(token)) boards.set(token, canonicalCareersUrl.split("?")[0]);
  }
  if (!boards.size) return [];
  const title = normalizeJobTitle(job.title);
  const company = normalizeCompanyName(job.employer);
  const location = job.location ? normalizeJobTitle(job.location) : "";
  const byBoard = await Promise.all(
    [...boards].slice(0, 5).map(async ([token, careersUrl]) => {
      try {
        const { jobs } = await getJobsFromBoard({ careersUrl, signal });
        return jobs
          .filter(
            (posting) =>
              normalizeJobTitle(posting.title) === title &&
              /^\d+$/.test(posting.externalId) &&
              (posting.company
                ? normalizeCompanyName(posting.company) === company
                : trustedBoard) &&
              (!location || normalizeJobTitle(posting.locationText ?? "") === location),
          )
          .map((posting) => {
            if (detectApplyTarget(posting.jobUrl)?.platform === "greenhouse") return posting.jobUrl;
            const params = new URLSearchParams({ for: token, token: posting.externalId });
            return `https://boards.greenhouse.io/embed/job_app?${params}`;
          });
      } catch {
        return null;
      }
    }),
  );
  const matches = targets(byBoard.flatMap((links) => links ?? []));
  if (matches.length === 1) trace("greenhouse_match_found");
  else if (matches.length > 1) trace("multiple_matches");
  else if (byBoard.includes(null)) trace("greenhouse_lookup_unavailable");
  else trace("greenhouse_match_missing");
  return matches;
}

/** Resolve the posting before sending any applicant data to the browser. */
export async function resolveApplyTarget(
  job: Job,
  runner: ApplyRunner,
  requestId: string | undefined,
  trace: TraceLookup,
): Promise<ApplyTarget | null> {
  const postingUrls = httpsUrls([job.jobUrlDirect, job.applicationLink, job.jobUrl]);
  const direct = targets(postingUrls);
  trace(direct.length ? "direct_form_found" : "direct_form_missing");
  if (direct.length) return direct.find((target) => target.platform === "greenhouse") ?? direct[0];

  const signal = AbortSignal.timeout(50_000);
  const jobTitle = job.title.slice(0, 300);
  const findLinks = (url: string) =>
    runner.findLinks(url, { signal, requestId, jobTitle }).catch(() => null);
  const employerUrls = httpsUrls([job.companyUrlDirect, job.employerUrl]);
  const company = normalizeCompanyName(job.employer);
  const catalogLinks = greenhouseCatalog
    .filter((entry) => normalizeCompanyName(entry.label) === company)
    .map((entry) => entry.greenhouseUrl);
  const linksFor = async (urls: string[], source: "employer" | "posting") => {
    if (!urls.length) {
      trace(`${source}_lookup_skipped`);
      return [];
    }
    const results = await Promise.all(
      urls.map((url) => (isGreenhouseUrl(url) ? [url] : findLinks(url))),
    );
    const links = results.flatMap((result) => result ?? []);
    if (links.length) trace(`${source}_links_found`);
    else if (results.includes(null)) trace(`${source}_lookup_unavailable`);
    else trace(`${source}_links_missing`);
    return links;
  };
  const employerLinks = await linksFor(employerUrls, "employer");
  const officialMatches = await matchingGreenhouseTargets(
    [...employerLinks, ...catalogLinks],
    job,
    true,
    signal,
    trace,
  );
  if (officialMatches.length) return officialMatches.length === 1 ? officialMatches[0] : null;

  const officialForms = targets(employerLinks);
  if (officialForms.length === 1 && officialForms[0].platform !== "greenhouse") {
    return officialForms[0];
  }

  const linked = await linksFor(
    postingUrls.filter((url) => !employerUrls.includes(url)),
    "posting",
  );
  const matches = await matchingGreenhouseTargets(linked, job, false, signal, trace);
  if (matches.length) return matches.length === 1 ? matches[0] : null;
  const linkedForms = targets(linked);
  if (linkedForms.length > 1) trace("multiple_matches");
  return linkedForms.length === 1 && linkedForms[0].platform !== "greenhouse"
    ? linkedForms[0]
    : null;
}
