import { loadPage } from "../watchlist/careers-site/fetch";
import { detectApplyTarget } from "./platforms";

const HREF = /(?:href|src)\s*=\s*["']([^"'#][^"']*)["']/gi;

/** Links on a company's own posting page that lead to a supported application form. */
export function applicationLinksIn(html: string, pageUrl: string): string[] {
  const found: string[] = [];
  for (const match of html.matchAll(HREF)) {
    let absolute: string;
    try {
      absolute = new URL(match[1].replace(/&amp;/g, "&"), pageUrl).href;
    } catch {
      continue;
    }
    if (detectApplyTarget(absolute) && !found.includes(absolute)) found.push(absolute);
    if (found.length >= 10) break;
  }
  return found;
}

/**
 * Read a posting page (plain, then rendered) with the crawler's public-address-checked, GET-only
 * browser and return the supported application links it contains.
 */
export async function findApplicationLinks(url: string, signal: AbortSignal): Promise<string[]> {
  for (const render of [false, true]) {
    try {
      const page = await loadPage(url, { render, signal });
      if (page.status >= 200 && page.status < 300) {
        const links = applicationLinksIn(page.html, page.url);
        if (links.length) return links;
      }
    } catch {
      signal.throwIfAborted();
    }
  }
  return [];
}
