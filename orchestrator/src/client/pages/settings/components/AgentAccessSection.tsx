import * as api from "@client/api";
import { showErrorToast } from "@client/lib/error-toast";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

const QUERY_KEY = ["agents", "access"] as const;

async function copy(value: string) {
  try {
    await navigator.clipboard.writeText(value);
    toast.success("Copied");
  } catch {
    toast.error("Could not copy. Select the text and copy it yourself.");
  }
}

function CopyRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center gap-2">
      <Input readOnly value={value} aria-label={label} className="font-mono text-xs" />
      <Button type="button" variant="outline" size="icon" onClick={() => void copy(value)}>
        <Copy className="size-4" />
        <span className="sr-only">Copy {label}</span>
      </Button>
    </div>
  );
}

/** Lets AI assistants use this account over MCP. */
export function AgentAccessSection() {
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: QUERY_KEY, queryFn: () => api.getAgentAccess() });
  const [name, setName] = useState("");
  // Shown once: the server keeps only a hash.
  const [newToken, setNewToken] = useState<string | null>(null);
  const refresh = () => queryClient.invalidateQueries({ queryKey: QUERY_KEY });
  const create = useMutation({
    mutationFn: (keyName: string) => api.createAgentKey(keyName),
    onSuccess: (key) => {
      setNewToken(key.token);
      setName("");
      void refresh();
    },
    onError: (error) => showErrorToast(error, "Could not create the key"),
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api.revokeAgentKey(id),
    onSuccess: () => void refresh(),
    onError: (error) => showErrorToast(error, "Could not remove access"),
  });

  if (query.isLoading) return <p className="text-sm text-muted-foreground">Loading…</p>;
  const keys = query.data?.keys ?? [];

  return (
    <div className="space-y-5">
      <p className="text-sm text-muted-foreground">
        Connect an AI assistant that supports MCP to search jobs, tailor resumes and track
        applications for you. It can fill in applications, but you approve each one here before it
        is sent.
      </p>
      {query.data ? <CopyRow label="MCP server address" value={query.data.mcpUrl} /> : null}
      <p className="text-sm text-muted-foreground">
        Apps with their own sign-in only need that address. For the others, create a key and send it
        as a bearer token.
      </p>
      <form
        className="flex gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (name.trim()) create.mutate(name.trim());
        }}
      >
        <Input
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Key name, for example Claude Code"
          aria-label="Key name"
          maxLength={100}
        />
        <Button type="submit" disabled={!name.trim() || create.isPending}>
          Create key
        </Button>
      </form>
      {newToken ? (
        <div className="space-y-2 rounded-md border border-warning/40 p-3">
          <p className="text-sm font-medium">Copy this key now. It is not shown again.</p>
          <CopyRow label="New key" value={newToken} />
        </div>
      ) : null}
      {keys.length === 0 ? (
        <p className="rounded-md border border-dashed border-border/60 p-4 text-sm text-muted-foreground">
          Nothing is connected.
        </p>
      ) : (
        <ul className="divide-y divide-border/50 rounded-md border border-border/60">
          {keys.map((key) => (
            <li key={key.id} className="flex items-center justify-between gap-3 p-3 text-sm">
              <span>
                <span className="font-medium">{key.name}</span>
                <span className="block text-muted-foreground">
                  {key.connection === "oauth" ? "Signed-in app" : `Key ending ${key.hint}`} ·{" "}
                  {key.lastUsedAt
                    ? `last used ${new Date(key.lastUsedAt).toLocaleDateString()}`
                    : "never used"}
                </span>
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                disabled={revoke.isPending}
                onClick={() => revoke.mutate(key.id)}
              >
                <Trash2 className="size-4" />
                <span className="sr-only">Remove access for {key.name}</span>
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
