/** The one message a spent monthly credit is reported with. */
export const QUOTA_MESSAGE = "Monthly usage quota exceeded";

export function isQuotaExceeded(error: unknown): boolean {
  return error instanceof Error && error.message === QUOTA_MESSAGE;
}
