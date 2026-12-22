import express from "express";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { signupIpLimiter } from "./rate-limits";

describe("sign-up limit", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("allows three new accounts a day from one address", async () => {
    vi.stubEnv("JOBOPS_TEST_RATE_LIMITS", "1");
    const app = express();
    app.post("/signup", signupIpLimiter, (_req, res) => res.sendStatus(201));
    const server = app.listen(0);
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/signup`;
    const signUp = async (ip: string) =>
      (await fetch(url, { method: "POST", headers: { "cf-connecting-ip": ip } })).status;
    try {
      const first = [];
      for (let i = 0; i < 4; i++) first.push(await signUp("203.0.113.1"));
      expect(first).toEqual([201, 201, 201, 429]);
      expect(await signUp("203.0.113.2")).toBe(201);
    } finally {
      server.close();
    }
  });
});
