import { launchChromium } from "@infra/launch-chromium";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromiumExecutablePath } from "../../watchlist/careers-site/fetch";
import { PlaywrightApplyPage } from "./playwright-page";

let executablePath: string | null = null;
try {
  executablePath = await chromiumExecutablePath();
} catch {
  executablePath = null;
}

const PAGE = `
<form><input type="text" name="q" aria-label="Search jobs"></form>
<form onsubmit="window.sent = true; return false">
  <label for="city">City</label><input id="city" name="city" role="combobox">
  <label for="email">Email</label><input id="email" name="email" type="email">
  <label for="name">Name</label><input id="name" name="name">
  <ul id="list" role="listbox"></ul>
</form>
<select><option>London</option></select>
<script>
  var city = document.getElementById('city'), list = document.getElementById('list');
  city.addEventListener('input', function () {
    setTimeout(function () {
      list.innerHTML = '';
      if (city.value !== 'London') return;
      var item = document.createElement('li');
      item.setAttribute('role', 'option');
      item.textContent = 'London, England, United Kingdom';
      item.onclick = function () { city.value = item.textContent; list.innerHTML = ''; };
      list.appendChild(item);
    }, 400);
  });
</script>`;

describe.skipIf(!executablePath)("filling in a real browser", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await launchChromium({ executablePath: executablePath as string, headless: true });
  });
  afterAll(async () => {
    await browser?.close();
  });

  it("waits for suggestions, never submits, and sees what is still filled in", async () => {
    const tab = await browser.newPage();
    await tab.setContent(PAGE);
    const page = new PlaywrightApplyPage(tab);
    const snapshot = await page.snapshot();
    const field = (label: string) => {
      const found = snapshot.fields.find((item) => item.label === label);
      if (!found) throw new Error(label);
      return found;
    };
    expect(snapshot.fields.map((item) => item.label)).toEqual(["City", "Email", "Name"]);

    await page.fill(field("City"), "London");
    expect(await tab.inputValue("#city")).toBe("London, England, United Kingdom");
    await expect(page.fill(field("City"), "Atlantis")).rejects.toThrow("no matching option");
    expect(await tab.evaluate("window.sent === true")).toBe(false);

    await page.fill(field("Email"), "ada@example.com");
    expect(await page.holds(field("Email"), "ada@example.com")).toBe(true);
    await tab.fill("#email", "");
    expect(await page.holds(field("Email"), "ada@example.com")).toBe(false);
  }, 30_000);
});
