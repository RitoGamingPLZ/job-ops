import { describe, expect, it } from "vitest";
import { detectApplyTarget, isPlatformHost, isSupportHost } from "./platforms";
import { profileValues, resolveSource } from "./values";

describe("detectApplyTarget", () => {
  it("finds the form of a Greenhouse, Lever and Ashby posting", () => {
    expect(detectApplyTarget("https://boards.greenhouse.io/acme/jobs/4001#app")).toEqual({
      platform: "greenhouse",
      host: "boards.greenhouse.io",
      applyUrl: "https://boards.greenhouse.io/acme/jobs/4001",
    });
    expect(detectApplyTarget("https://jobs.lever.co/acme/abc-123")?.applyUrl).toBe(
      "https://jobs.lever.co/acme/abc-123/apply",
    );
    expect(detectApplyTarget("https://jobs.ashbyhq.com/acme/abc-123")?.applyUrl).toBe(
      "https://jobs.ashbyhq.com/acme/abc-123/application",
    );
  });

  it("refuses anything else, including look-alike hosts and unsafe URLs", () => {
    expect(detectApplyTarget("https://acme.com/careers/1")).toBeNull();
    expect(detectApplyTarget("https://boards.greenhouse.io.evil.example/acme/jobs/1")).toBeNull();
    expect(detectApplyTarget("http://boards.greenhouse.io/acme/jobs/1")).toBeNull();
    expect(detectApplyTarget("https://user:pw@jobs.lever.co/acme/1")).toBeNull();
    expect(detectApplyTarget("https://jobs.lever.co/acme")).toBeNull();
    expect(detectApplyTarget(null)).toBeNull();
  });

  it("recognizes a specific Greenhouse form and rejects generic boards and widgets", () => {
    expect(detectApplyTarget("https://boards.greenhouse.io/acme")).toBeNull();
    expect(detectApplyTarget("https://boards.greenhouse.io/embed/job_board?for=acme")).toBeNull();
    expect(detectApplyTarget("https://boards.greenhouse.io/embed/job_app?for=acme")).toBeNull();
    const embedded = "https://boards.greenhouse.io/embed/job_app?for=acme&token=4001";
    expect(detectApplyTarget(embedded)?.applyUrl).toBe(embedded);
    expect(detectApplyTarget("https://boards.greenhouse.io/4001")?.platform).toBe("greenhouse");
    expect(detectApplyTarget("https://boards.greenhouse.io/acme?gh_jid=4001")?.platform).toBe(
      "greenhouse",
    );
  });

  it("allows only listed hosts", () => {
    expect(isPlatformHost("jobs.lever.co")).toBe(true);
    expect(isPlatformHost("lever.co")).toBe(false);
    expect(isSupportHost("www.gstatic.com")).toBe(true);
    expect(isSupportHost("gstatic.com.evil.example")).toBe(false);
  });
});

describe("profile values", () => {
  it("splits the name and flattens the profile into the closed set of paths", () => {
    const values = profileValues({
      basics: {
        name: "Ada King Lovelace",
        email: "ada@example.com",
        location: { city: "London" },
        profiles: [{ network: "LinkedIn", url: "https://linkedin.com/in/ada" }],
      },
    });
    expect(values).toMatchObject({
      "basics.fullName": "Ada King Lovelace",
      "basics.firstName": "Ada",
      "basics.lastName": "King Lovelace",
      "basics.email": "ada@example.com",
      "basics.location.city": "London",
      "profiles.linkedin": "https://linkedin.com/in/ada",
    });
    expect(values["basics.phone"]).toBeUndefined();
  });

  it("resolves a value onto a choice field only when an option matches", () => {
    const field = {
      key: "f:1",
      label: "Country",
      control: "select" as const,
      required: true,
      options: ["United Kingdom", "United States"],
      locator: { css: "x" },
    };
    const values = {
      profile: { "basics.location.countryCode": "United Kingdom" },
      answers: [],
      documents: {},
    };
    expect(
      resolveSource({ kind: "profile", path: "basics.location.countryCode" }, field, values),
    ).toEqual({
      kind: "value",
      value: "United Kingdom",
      askEvery: false,
    });
    expect(
      resolveSource({ kind: "profile", path: "basics.location.countryCode" }, field, {
        ...values,
        profile: { "basics.location.countryCode": "GB" },
      }),
    ).toEqual({ kind: "value", value: "United Kingdom", askEvery: false });
    expect(
      resolveSource({ kind: "profile", path: "basics.location.countryCode" }, field, {
        ...values,
        profile: { "basics.location.countryCode": "FR" },
      }),
    ).toEqual({ kind: "missing", reason: "no_option" });
  });
});

describe("place search values", () => {
  it("carries the profile's region and country with the city", () => {
    const values = {
      profile: {
        "basics.location.city": "London",
        "basics.location.countryCode": "GB",
      },
      answers: [],
      documents: {},
    };
    const field = {
      key: "f:2",
      label: "Location",
      control: "combobox" as const,
      required: true,
      locator: { css: "x" },
    };
    expect(
      resolveSource({ kind: "profile", path: "basics.location.city" }, field, values),
    ).toMatchObject({ placeHints: expect.arrayContaining(["GB", "United Kingdom"]) });
  });
});
