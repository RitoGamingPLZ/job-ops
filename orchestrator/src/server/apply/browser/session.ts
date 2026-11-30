import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { launchChromium } from "@infra/launch-chromium";
import { isPrivateAddress } from "@infra/safe-fetch";
import { chromiumExecutablePath } from "../../watchlist/careers-site/fetch";
import type { ApplyPage } from "../page";
import { decideRequest } from "./network-policy";
import { PlaywrightApplyPage } from "./playwright-page";

const MAX_REQUESTS = 800;

/**
 * One browser per attempt: its own process and context, so cookies and form state never outlive
 * the attempt or reach another one. Every request is checked against the network policy and the
 * destination must resolve to a public address before the browser is allowed to send it.
 */
export async function withApplyBrowser<T>(
  signal: AbortSignal,
  work: (page: ApplyPage) => Promise<T>,
): Promise<T> {
  const browser = await launchChromium({
    executablePath: await chromiumExecutablePath(),
    headless: true,
    args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
  });
  const onAbort = () => void browser.close().catch(() => undefined);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    signal.throwIfAborted();
    const context = await browser.newContext({
      serviceWorkers: "block",
      acceptDownloads: false,
      permissions: [],
      viewport: { width: 1280, height: 900 },
    });
    const publicHosts = new Map<string, Promise<boolean>>();
    const isPublic = (host: string): Promise<boolean> => {
      const cached = publicHosts.get(host);
      if (cached) return cached;
      const check = (async () => {
        if (isIP(host)) return !isPrivateAddress(host);
        const addresses = await lookup(host, { all: true, verbatim: true });
        return addresses.length > 0 && addresses.every(({ address }) => !isPrivateAddress(address));
      })().catch(() => false);
      publicHosts.set(host, check);
      return check;
    };
    let requests = 0;
    await context.routeWebSocket("**/*", (socket) => socket.close());
    await context.route("**/*", async (route) => {
      const request = route.request();
      const decision = decideRequest({
        url: request.url(),
        method: request.method(),
        resourceType: request.resourceType(),
        isNavigation: request.isNavigationRequest(),
      });
      if (!decision.allow || ++requests > MAX_REQUESTS) {
        await route.abort().catch(() => undefined);
        return;
      }
      const host = new URL(request.url()).hostname.replace(/^\[|\]$/g, "");
      if (!(await isPublic(host))) {
        await route.abort().catch(() => undefined);
        return;
      }
      await route.continue().catch(() => undefined);
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    return await work(new PlaywrightApplyPage(page));
  } finally {
    signal.removeEventListener("abort", onAbort);
    await browser.close().catch(() => undefined);
  }
}
