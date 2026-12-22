import { createHmac } from "node:crypto";
import { isIPv6 } from "node:net";
import { getJwtSecret } from "./jwt";

/**
 * What counts as one address for the sign-up limit. An IPv6 connection is usually given a whole
 * /64, so any address inside it counts as the same one.
 */
export function signupAddress(ip: string): string {
  const value = ip.trim().toLowerCase().split("%")[0];
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(value);
  if (mapped) return mapped[1];
  if (!isIPv6(value)) return value;
  const [head, tail] = value.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups =
    tail === undefined
      ? left
      : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  return `${groups
    .slice(0, 4)
    .map((group) => Number.parseInt(group, 16).toString(16))
    .join(":")}::/64`;
}

/** Keyed so the stored value cannot be turned back into an address by trying every IPv4. */
export async function hashSignupAddress(ip: string): Promise<string> {
  return createHmac("sha256", await getJwtSecret())
    .update(`signup:${signupAddress(ip)}`)
    .digest("hex");
}
