type GmailOauthResult = { code?: string; error?: string };

const GMAIL_OAUTH_TIMEOUT_MS = 3 * 60 * 1000;

function openResultChannel(state: string): BroadcastChannel {
  return new BroadcastChannel(`jobops:gmail-oauth:${state}`);
}

export function waitForGmailOauthResult(
  popup: Window,
  authorizationUrl: string,
  state: string,
): Promise<GmailOauthResult> {
  return new Promise((resolve, reject) => {
    const channel = openResultChannel(state);
    const timeout = setTimeout(() => {
      channel.close();
      reject(new Error("Gmail sign-in did not finish. Open Connect Gmail to try again."));
    }, GMAIL_OAUTH_TIMEOUT_MS);

    channel.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (!data || typeof data !== "object") return;
      const { code, error } = data as GmailOauthResult;
      if (typeof code !== "string" && typeof error !== "string") return;
      clearTimeout(timeout);
      channel.close();
      resolve({
        code: typeof code === "string" ? code : undefined,
        error: typeof error === "string" ? error : undefined,
      });
    };

    try {
      popup.location.replace(authorizationUrl);
    } catch (error) {
      clearTimeout(timeout);
      channel.close();
      reject(error);
    }
  });
}

export function publishGmailOauthResult(state: string, result: GmailOauthResult): void {
  const channel = openResultChannel(state);
  try {
    channel.postMessage(result);
  } finally {
    channel.close();
  }
}
