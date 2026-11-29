import type React from "react";
import { useEffect } from "react";
import { useSearchParams } from "react-router-dom";
import { publishGmailOauthResult } from "@client/lib/gmail-oauth";

export const GmailOauthCallbackPage: React.FC = () => {
  const [searchParams] = useSearchParams();

  useEffect(() => {
    const code = searchParams.get("code");
    const state = searchParams.get("state");
    const error = searchParams.get("error");

    if (!state || typeof BroadcastChannel === "undefined") return;
    publishGmailOauthResult(state, {
      code: code ?? undefined,
      error: error ?? (code ? undefined : "no_authorization_code"),
    });

    window.close();
  }, [searchParams]);

  return (
    <main className="flex min-h-screen items-center justify-center px-4">
      <div className="text-center">
        <h1 className="text-lg font-semibold">Completing Gmail connection…</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          You can close this window if it does not close automatically.
        </p>
      </div>
    </main>
  );
};
