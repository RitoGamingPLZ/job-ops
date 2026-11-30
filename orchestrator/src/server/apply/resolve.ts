import {
  extractGreenhouseTokenFromHtml,
  GREENHOUSE_CANONICAL_BOARD_ORIGIN,
  isGreenhouseUrl,
} from "@career-boards/greenhouse";
import { normalizeJobTitle } from "@shared/job-matching";
import { JSDOM } from "jsdom";
import { tryParseSafeHttpsUrl } from "../watchlist/adapters/url";
import { loadPage } from "../watchlist/careers-site/fetch";
import { detectApplyTarget } from "./platforms";

const HREF = /\s(?:href|src)\s*=\s*["']([^"'#][^"']*)["']/gi;
const CAREERS_PATH = /\/(?:careers|jobs|open-positions)\/?$/i;

function isEmployerSite(link: URL, base: URL): boolean {
  const host = base.hostname.replace(/^www\./, "");
  return link.hostname === host || link.hostname.endsWith(`.${host}`);
}

/** Links on a company's own posting page that lead to a supported application form. */
export function applicationLinksIn(html: string, pageUrl: string): string[] {
  const found = new Set<string>();
  for (const match of html.matchAll(HREF)) {
    const url = tryParseSafeHttpsUrl(match[1].replace(/&amp;/g, "&"), pageUrl);
    if (url && detectApplyTarget(url.href)) found.add(url.href);
    if (found.size >= 10) break;
  }
  return [...found];
}

function greenhouseBoard(html: string): string[] {
  const token = extractGreenhouseTokenFromHtml(html);
  return token ? [`${GREENHOUSE_CANONICAL_BOARD_ORIGIN}/${token}`] : [];
}

/** Read a posting or find it on the employer's site using the public, GET-only crawler. */
export async function findApplicationLinks(
  url: string,
  signal: AbortSignal,
  jobTitle?: string,
): Promise<string[]> {
  const start = tryParseSafeHttpsUrl(url);
  if (!start) return [];
  let careersUrl: string | undefined;
  const title = jobTitle ? normalizeJobTitle(jobTitle) : "";
  const visited = new Set([start.href]);

  const inspect = async (address: string, matchTitle: boolean): Promise<string[]> => {
    for (const render of [false, true]) {
      try {
        const page = await loadPage(address, { render, signal });
        if (page.status < 200 || page.status >= 300) continue;
        if (isGreenhouseUrl(page.url)) return [page.url];
        const board = greenhouseBoard(page.html);
        const links = applicationLinksIn(page.html, page.url);
        if (!matchTitle && (links.length || board.length || detectApplyTarget(page.url))) {
          return [
            ...new Set([...(detectApplyTarget(page.url) ? [page.url] : []), ...links, ...board]),
          ];
        }
        if (matchTitle) {
          const dom = new JSDOM(page.html);
          try {
            const base = new URL(page.url);
            const doc = dom.window.document;
            const headingMatches = [...doc.querySelectorAll("h1")].some(
              (heading) => normalizeJobTitle(heading.textContent ?? "") === title,
            );
            if (headingMatches && links.length) return [...links, ...board];
            if (!isEmployerSite(base, start)) return board;
            const matches = new Set<string>();
            for (const anchor of doc.querySelectorAll("a[href]")) {
              const link = tryParseSafeHttpsUrl(anchor.getAttribute("href") ?? "", base);
              if (!link) continue;
              link.hash = "";
              const sameSite = isEmployerSite(link, start);
              const supported = detectApplyTarget(link.href) !== null;
              if (
                (sameSite || supported) &&
                normalizeJobTitle(anchor.textContent ?? "") === title
              ) {
                matches.add(link.href);
              }
              if (sameSite && link.pathname !== base.pathname && CAREERS_PATH.test(link.pathname)) {
                careersUrl ??= link.href;
              }
            }
            if (matches.size === 1) {
              const [posting] = matches;
              if (detectApplyTarget(posting)) return [posting, ...board];
              if (!visited.has(posting)) {
                visited.add(posting);
                const postingLinks = await inspect(posting, false);
                if (postingLinks.length) return postingLinks;
              }
            }
          } finally {
            dom.window.close();
          }
          if (board.length || (careersUrl && !visited.has(careersUrl))) return board;
        }
      } catch {
        signal.throwIfAborted();
      }
    }
    return [];
  };

  const links = await inspect(start.href, Boolean(title));
  if (links.length || !careersUrl || visited.has(careersUrl)) return links;
  visited.add(careersUrl);
  return inspect(careersUrl, true);
}
