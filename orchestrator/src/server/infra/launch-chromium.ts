import { type Browser, chromium, type LaunchOptions } from "playwright";

export async function launchChromium(options: LaunchOptions): Promise<Browser> {
  if (process.env.JOBOPS_PLAYWRIGHT_STEALTH !== "1") return chromium.launch(options);

  const [{ addExtra }, { default: createStealthPlugin }] = await Promise.all([
    import("playwright-extra"),
    import("puppeteer-extra-plugin-stealth"),
  ]);
  const stealth = createStealthPlugin();
  // Keep Playwright's default launch restrictions and the caller's browser identity settings.
  stealth.enabledEvasions.delete("defaultArgs");
  stealth.enabledEvasions.delete("user-agent-override");
  return addExtra(chromium).use(stealth).launch(options);
}
