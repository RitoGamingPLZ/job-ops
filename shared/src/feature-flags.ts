/**
 * Features switched off for now, for every user, on the server and in the app.
 * Set one to true to bring it back; tests may turn one on.
 */
export const featureFlags = {
  /** The co-work chat (Ghostwriter) beside a job's resume in the resume editor. */
  coworkChat: false,
  /**
   * Email sorting: the Tracking Inbox, which reads Gmail and has AI sort each email into a job's
   * timeline. Emails sorted before it was switched off stay on their jobs.
   */
  emailSorting: false,
};
