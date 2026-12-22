import { describe, expect, it } from "vitest";
import { signupAddress } from "./signup-address";

describe("signupAddress", () => {
  it("keeps an IPv4 address whole", () => {
    expect(signupAddress("203.0.113.7")).toBe("203.0.113.7");
    expect(signupAddress("::ffff:203.0.113.7")).toBe("203.0.113.7");
  });

  it("groups IPv6 addresses by their /64", () => {
    expect(signupAddress("2001:db8:1:2::1")).toBe("2001:db8:1:2::/64");
    expect(signupAddress("2001:0DB8:0001:0002:ffff:0:0:9")).toBe("2001:db8:1:2::/64");
    expect(signupAddress("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(signupAddress("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
    expect(signupAddress("2001:db8:1:3::1")).not.toBe(signupAddress("2001:db8:1:2::1"));
  });

  it("leaves anything else as it is", () => {
    expect(signupAddress("unknown")).toBe("unknown");
  });
});
