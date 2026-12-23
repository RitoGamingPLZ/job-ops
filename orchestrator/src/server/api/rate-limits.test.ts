import express from "express";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { signupIpLimiter } from "./rate-limits";

describe("sign-up limit", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("allows 20 attempts an hour from one address", async () => {
    vi.stubEnv("JOBOPS_TEST_RATE_LIMITS", "1");
    const app = express();
    app.post("/signup", signupIpLimiter, (_req, res) => res.sendStatus(201));
    const server = app.listen(0);
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/signup`;
    const signUp = async (ip: string) =>
      (await fetch(url, { method: "POST", headers: { "cf-connecting-ip": ip } })).status;
    try {
      for (let i = 0; i < 20; i++) expect(await signUp("203.0.113.1")).toBe(201);
      expect(await signUp("203.0.113.1")).toBe(429);
      expect(await signUp("203.0.113.2")).toBe(201);
    } finally {
      server.close();
    }
  });
});
