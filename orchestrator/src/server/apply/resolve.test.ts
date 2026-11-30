import { describe, expect, it, vi } from "vitest";
import { loadPage } from "../watchlist/careers-site/fetch";
import { applicationLinksIn, findApplicationLinks } from "./resolve";

vi.mock("../watchlist/careers-site/fetch", () => ({ loadPage: vi.fn() }));

describe("applicationLinksIn", () => {
  const page = "https://acme.com/careers/engineer";

  it("finds links and embedded frames that lead to a supported form", () => {
    const html = `
      <a href="/about">About</a>
      <a href="https://jobs.lever.co/acme/abc-123?lever-source=site">Apply</a>
      <iframe src="https://boards.greenhouse.io/embed/job_app?for=acme&amp;token=1"></iframe>
      <a href='https://jobs.ashbyhq.com/acme/9'>Ashby</a>`;
    expect(applicationLinksIn(html, page)).toEqual([
      "https://jobs.lever.co/acme/abc-123?lever-source=site",
      "https://boards.greenhouse.io/embed/job_app?for=acme&token=1",
      "https://jobs.ashbyhq.com/acme/9",
    ]);
  });

  it("resolves relative links and ignores unsupported or unsafe ones", () => {
    const html = `
      <a href="/apply/now">same site</a>
      <a href="http://jobs.lever.co/acme/1">plain http</a>
      <a href="https://jobs.lever.co.evil.example/acme/1">look-alike</a>
      <a href="javascript:void(0)">js</a>`;
    expect(applicationLinksIn(html, page)).toEqual([]);
  });

  it("lists each link once and stops at a sensible number", () => {
    const link = `<a href="https://jobs.lever.co/acme/1">x</a>`;
    expect(applicationLinksIn(link.repeat(5), page)).toHaveLength(1);
    const many = Array.from(
      { length: 30 },
      (_, index) => `<a href="https://jobs.lever.co/acme/${index}">x</a>`,
    ).join("");
    expect(applicationLinksIn(many, page)).toHaveLength(10);
  });
});

describe("findApplicationLinks", () => {
  const home = "https://acme.example/";
  const careers = "https://jobs.acme.example/careers";
  const posting = "https://jobs.acme.example/careers/engineer";
  const greenhouse = "https://boards.greenhouse.io/acme/jobs/42";

  function pages(html: Record<string, string>) {
    vi.mocked(loadPage).mockReset();
    vi.mocked(loadPage).mockImplementation(async (url) => ({
      url,
      html: html[url] ?? "",
      status: html[url] ? 200 : 404,
    }));
  }

  it("follows the employer's careers link and opens the posting with the requested title", async () => {
    pages({
      [home]: `<a href="${careers}">Careers</a>`,
      [careers]: `<a href="/careers/other">Product Engineer</a><a href="${posting}">Engineer</a>`,
      [posting]: `<a href="${greenhouse}">Apply</a>`,
    });
    const links = await findApplicationLinks(home, new AbortController().signal, "Engineer");
    expect(links).toContain(greenhouse);
    expect(loadPage).not.toHaveBeenCalledWith(
      "https://jobs.acme.example/careers/other",
      expect.anything(),
    );
  });

  it("returns the board reference for an embedded Greenhouse directory", async () => {
    pages({
      [careers]: '<script src="https://boards.greenhouse.io/embed/job_board/js?for=acme"></script>',
    });
    await expect(
      findApplicationLinks(careers, new AbortController().signal, "Engineer"),
    ).resolves.toEqual(["https://job-boards.greenhouse.io/acme"]);
  });

  it("stops when multiple employer posting links have the same title", async () => {
    pages({
      [careers]: '<a href="/jobs/1">Engineer</a><a href="/jobs/2">Engineer</a>',
    });
    await expect(
      findApplicationLinks(careers, new AbortController().signal, "Engineer"),
    ).resolves.toEqual([]);
    expect(vi.mocked(loadPage).mock.calls.map(([url]) => url)).toEqual([careers, careers]);
  });
});
