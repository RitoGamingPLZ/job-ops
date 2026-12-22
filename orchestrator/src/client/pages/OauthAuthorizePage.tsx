import * as api from "@client/api";
import { showErrorToast } from "@client/lib/error-toast";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useLocation } from "react-router-dom";
import { Button } from "@/components/ui/button";

/** Consent screen an AI platform sends the person to when it asks to use their account. */
export function OauthAuthorizePage() {
  const params = new URLSearchParams(useLocation().search);
  const clientId = params.get("client_id") ?? "";
  const redirectUri = params.get("redirect_uri") ?? "";
  const codeChallenge = params.get("code_challenge") ?? "";
  const state = params.get("state") ?? undefined;
  const supported =
    params.get("response_type") === "code" &&
    params.get("code_challenge_method") === "S256" &&
    Boolean(clientId && redirectUri && codeChallenge);

  const client = useQuery({
    queryKey: ["agents", "oauth-client", clientId, redirectUri],
    queryFn: () => api.getAgentOauthClient(clientId, redirectUri),
    enabled: supported,
    retry: false,
  });
  const approve = useMutation({
    mutationFn: () => api.approveAgentOauthClient({ clientId, redirectUri, codeChallenge, state }),
    onSuccess: ({ redirectUrl }) => window.location.assign(redirectUrl),
    onError: (error) => showErrorToast(error, "Could not connect the app"),
  });

  const deny = () => {
    const url = new URL(redirectUri);
    url.searchParams.set("error", "access_denied");
    if (state !== undefined) url.searchParams.set("state", state);
    window.location.assign(url.href);
  };

  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-4 p-6">
      {!supported || client.isError ? (
        <>
          <h1 className="text-xl font-semibold">This connection request is not valid</h1>
          <p className="text-sm text-muted-foreground">Start again from the app you came from.</p>
        </>
      ) : client.data ? (
        <>
          <h1 className="text-xl font-semibold">Connect {client.data.name}?</h1>
          <p className="text-sm text-muted-foreground">
            It will be able to see and change your jobs, resumes and career library, use your
            monthly allowance, and fill in applications for you to approve. You can remove it at any
            time under Settings.
          </p>
          <p className="text-sm">
            You will be sent to <strong>{client.data.redirectHost}</strong>. Only continue if you
            started this from there.
          </p>
          <div className="flex gap-2">
            <Button onClick={() => approve.mutate()} disabled={approve.isPending}>
              Allow
            </Button>
            <Button variant="outline" onClick={deny} disabled={approve.isPending}>
              Cancel
            </Button>
          </div>
        </>
      ) : (
        <p className="text-sm text-muted-foreground">Loading…</p>
      )}
    </main>
  );
}
