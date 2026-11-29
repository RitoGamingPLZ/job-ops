import { isCaptchaHost, isPlatformHost, isSupportHost } from "../platforms";

/**
 * What the apply browser may request. Unlike the crawler's browser it may POST and keep cookies,
 * so the limit is the destination: form data and documents go only to the supported platforms'
 * own hosts, scripts and styles may also come from the widget hosts those pages use, and nothing
 * else (images, media, fonts, other sites) is fetched at all.
 *
 * Pure so it can be tested without a browser.
 */
export interface RequestFacts {
  url: string;
  method: string;
  resourceType: string;
  isNavigation: boolean;
}

export type RequestDecision = { allow: true } | { allow: false; reason: string };

const BLOCKED_TYPES = new Set(["image", "media", "font", "texttrack", "manifest", "eventsource"]);
// Reads of these may also come from the hosts the form's own scripts and widgets live on.
const READ_TYPES = new Set(["script", "stylesheet", "xhr", "fetch", "other"]);
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function decideRequest(facts: RequestFacts): RequestDecision {
  let url: URL;
  try {
    url = new URL(facts.url);
  } catch {
    return { allow: false, reason: "invalid_url" };
  }
  if (url.protocol !== "https:") return { allow: false, reason: "not_https" };
  if (url.username || url.password) return { allow: false, reason: "credentials_in_url" };
  if (url.port) return { allow: false, reason: "non_default_port" };
  if (BLOCKED_TYPES.has(facts.resourceType)) return { allow: false, reason: "resource_type" };

  const host = url.hostname.toLowerCase();
  // Widgets talk to their own servers whatever the method: that is how they work.
  if (isCaptchaHost(host, url.pathname)) return { allow: true };
  if (READ_TYPES.has(facts.resourceType) && READ_METHODS.has(facts.method.toUpperCase())) {
    return isPlatformHost(host) || isSupportHost(host)
      ? { allow: true }
      : { allow: false, reason: "subresource_host" };
  }
  // Documents and anything that sends data: only the platform's own hosts.
  return isPlatformHost(host) ? { allow: true } : { allow: false, reason: "host_not_allowed" };
}
