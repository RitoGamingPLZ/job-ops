import { describe, expect, it } from "vitest";
import { decideRequest } from "./network-policy";

const request = (url: string, over: Partial<Parameters<typeof decideRequest>[0]> = {}) =>
  decideRequest({ url, method: "GET", resourceType: "document", isNavigation: true, ...over });

describe("apply browser network policy", () => {
  it("lets the platform's own pages load and receive form posts", () => {
    expect(request("https://boards.greenhouse.io/acme/jobs/1")).toEqual({ allow: true });
    expect(
      request("https://boards.greenhouse.io/acme/jobs/1/applications", {
        method: "POST",
        resourceType: "fetch",
        isNavigation: false,
      }),
    ).toEqual({ allow: true });
  });

  it("allows scripts and styles from widget hosts, but never form data", () => {
    expect(request("https://www.gstatic.com/recaptcha/api.js", { resourceType: "script" })).toEqual(
      { allow: true },
    );
    expect(
      request("https://www.google.com/search?q=x", { method: "POST", resourceType: "xhr" }),
    ).toMatchObject({ allow: false, reason: "host_not_allowed" });
  });

  it("lets CAPTCHA widgets load and talk to their own servers, and nothing else on those hosts", () => {
    expect(
      request("https://newassets.hcaptcha.com/captcha/v1/static/hcaptcha.html", {
        isNavigation: false,
      }),
    ).toEqual({ allow: true });
    expect(
      request("https://www.google.com/recaptcha/enterprise/reload", {
        method: "POST",
        resourceType: "fetch",
      }),
    ).toEqual({ allow: true });
    expect(request("https://hcaptcha.com.evil.example/x")).toMatchObject({ allow: false });
  });

  it("lets the page read static data from the platform's CDN, but not send anything there", () => {
    expect(
      request("https://job-boards.cdn.greenhouse.io/data.json", {
        resourceType: "fetch",
        isNavigation: false,
      }),
    ).toEqual({ allow: true });
    expect(
      request("https://job-boards.cdn.greenhouse.io/collect", {
        method: "POST",
        resourceType: "fetch",
        isNavigation: false,
      }),
    ).toMatchObject({ allow: false });
  });

  it("refuses to send anything to another site", () => {
    for (const url of ["https://evil.example/collect", "https://greenhouse.io.evil.example/x"])
      expect(
        request(url, { method: "POST", resourceType: "fetch", isNavigation: false }),
      ).toMatchObject({
        allow: false,
      });
    expect(request("https://acme.com/careers")).toMatchObject({
      allow: false,
      reason: "host_not_allowed",
    });
  });

  it("refuses plain http, credentials, odd ports and unparseable URLs", () => {
    expect(request("http://boards.greenhouse.io/x")).toMatchObject({ reason: "not_https" });
    expect(request("https://user:pw@boards.greenhouse.io/x")).toMatchObject({
      reason: "credentials_in_url",
    });
    expect(request("https://boards.greenhouse.io:8443/x")).toMatchObject({
      reason: "non_default_port",
    });
    expect(request("not a url")).toMatchObject({ reason: "invalid_url" });
  });

  it("does not fetch images, media or fonts", () => {
    for (const resourceType of ["image", "media", "font"])
      expect(request("https://boards.greenhouse.io/a.png", { resourceType })).toMatchObject({
        reason: "resource_type",
      });
  });
});
