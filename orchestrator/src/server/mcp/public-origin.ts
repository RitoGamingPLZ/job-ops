import type { Request } from "express";

/** The address agents reach this server on. */
export function publicOrigin(req: Request): string {
  const configured = process.env.JOBOPS_PUBLIC_BASE_URL?.trim();
  if (configured) {
    try {
      return new URL(configured).origin;
    } catch {
      // Fall back to what the request says.
    }
  }
  const host = req.header("host") ?? "localhost";
  const forwarded = req.header("x-forwarded-proto")?.split(",")[0]?.trim();
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host);
  return `${forwarded || (local ? "http" : "https")}://${host}`;
}
