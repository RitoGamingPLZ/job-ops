import type { ApplyPlatform, SuccessGuard } from "./types";

/**
 * Supported application platforms. The host lists are code, not data: they are what the apply
 * browser is allowed to navigate to and POST to, so a recipe can never widen them.
 */
const PLATFORM_HOSTS: Record<ApplyPlatform, string[]> = {
  greenhouse: [
    "boards.greenhouse.io",
    "job-boards.greenhouse.io",
    "boards.eu.greenhouse.io",
    "job-boards.eu.greenhouse.io",
  ],
  lever: ["jobs.lever.co", "jobs.eu.lever.co"],
  ashby: ["jobs.ashbyhq.com"],
};

/** Hosts a form page may load scripts and widgets from (CAPTCHA widgets are shown, never solved). */
const SUPPORT_HOST_SUFFIXES = [
  "greenhouse.io",
  "lever.co",
  "ashbyhq.com",
  "ashbyprd.com",
  "gstatic.com",
  "cloudflare.com",
  "cloudfront.net",
  "jsdelivr.net",
];

export interface ApplyTarget {
  platform: ApplyPlatform;
  host: string;
  /** The page that holds the application form. */
  applyUrl: string;
}

function parse(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.port ? url : null;
  } catch {
    return null;
  }
}

function platformForHost(host: string): ApplyPlatform | null {
  const lowered = host.toLowerCase();
  for (const [platform, hosts] of Object.entries(PLATFORM_HOSTS))
    if (hosts.includes(lowered)) return platform as ApplyPlatform;
  return null;
}

/** Recognise a posting URL on a supported platform and work out where its form lives. */
export function detectApplyTarget(value: string | null | undefined): ApplyTarget | null {
  const url = value ? parse(value) : null;
  if (!url) return null;
  const platform = platformForHost(url.hostname);
  if (!platform) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  const origin = url.origin;
  if (platform === "lever") {
    if (parts.length < 2) return null;
    const base = `${origin}/${parts[0]}/${parts[1]}`;
    return { platform, host: url.hostname, applyUrl: `${base}/apply` };
  }
  if (platform === "ashby") {
    if (parts.length < 2) return null;
    const base = `${origin}/${parts[0]}/${parts[1]}`;
    return { platform, host: url.hostname, applyUrl: `${base}/application` };
  }
  const isPosting =
    /^\/(?:[\w-]+\/jobs\/)?\d+\/?$/.test(url.pathname) ||
    (/^\/[\w-]+\/?$/.test(url.pathname) && /^\d+$/.test(url.searchParams.get("gh_jid") ?? ""));
  const board = url.searchParams.get("for");
  const isEmbeddedForm =
    /^\/(?:embed\/)?job_app\/?$/.test(url.pathname) &&
    (!board || /^[\w-]+$/.test(board)) &&
    /^\d+$/.test(url.searchParams.get("token") ?? "");
  if (!isPosting && !isEmbeddedForm) return null;
  url.hash = "";
  return { platform, host: url.hostname, applyUrl: url.href };
}

/** Hosts the browser may navigate to or send form data to during an attempt. */
export function isPlatformHost(host: string): boolean {
  return platformForHost(host) !== null;
}

/** Hosts a page may load subresources from. */
export function isSupportHost(host: string): boolean {
  const lowered = host.toLowerCase();
  return SUPPORT_HOST_SUFFIXES.some(
    (suffix) => lowered === suffix || lowered.endsWith(`.${suffix}`),
  );
}

/**
 * CAPTCHA widgets. They load and talk to their own servers as designed so the page behaves normally;
 * nothing here solves a challenge, and a visible one is handed to the person (see the extractor).
 */
export function isCaptchaHost(host: string, path: string): boolean {
  const lowered = host.toLowerCase();
  if (lowered === "hcaptcha.com" || lowered.endsWith(".hcaptcha.com")) return true;
  if (lowered === "recaptcha.net" || lowered.endsWith(".recaptcha.net")) return true;
  return lowered === "www.google.com" && path.startsWith("/recaptcha/");
}

/** What the confirmation page looks like when a recipe has not recorded its own guard. */
export function defaultSuccessGuard(platform: ApplyPlatform): SuccessGuard {
  switch (platform) {
    case "greenhouse":
      return { urlPattern: "/confirmation", text: "Thank you for applying" };
    case "lever":
      return { urlPattern: "/thanks", text: "Application submitted" };
    case "ashby":
      return { text: "successfully submitted" };
  }
}
