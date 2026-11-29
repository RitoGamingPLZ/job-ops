import { describe, expect, it } from "vitest";
import { applicationLinksIn } from "./resolve";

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
