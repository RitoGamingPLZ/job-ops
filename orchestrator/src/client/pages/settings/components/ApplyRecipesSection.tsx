import * as api from "@client/api";
import { showErrorToast } from "@client/lib/error-toast";
import { queryKeys } from "@client/lib/queryKeys";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";

function describeSource(source: api.ApplyRecipePromotion["source"]): string {
  switch (source.kind) {
    case "profile":
      return `profile: ${String(source.path)}`;
    case "answer":
      return "saved answer";
    case "document":
      return `document: ${String(source.doc)}`;
    case "generated":
      return `written: ${String(source.prompt)}`;
    default:
      return `fixed: ${String(source.value)}`;
  }
}

/** Rules that were promoted into the shared apply recipes. Reverting one removes only that rule. */
export function ApplyRecipesSection() {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: queryKeys.apply.promotions(),
    queryFn: () => api.listApplyRecipePromotions(),
  });
  const revert = useMutation({
    mutationFn: (id: string) => api.revertApplyRecipePromotion(id),
    onSuccess: (promotions) => queryClient.setQueryData(queryKeys.apply.promotions(), promotions),
    onError: (error) => showErrorToast(error, "Could not revert the rule"),
  });
  const promotions = query.data ?? [];

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Rules learned from applications become part of the recipe for a form after their first
        confirmed submission. If one maps a field to the wrong value, revert it here: only that rule
        is removed, and it will not be promoted again.
      </p>
      {query.isLoading ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : promotions.length === 0 ? (
        <p className="rounded-md border border-dashed border-border/60 p-4 text-sm text-muted-foreground">
          No promoted rules yet.
        </p>
      ) : (
        <ul className="divide-y divide-border/50 rounded-md border border-border/60">
          {promotions.map((promotion) => (
            <li key={promotion.id} className="flex items-start justify-between gap-3 p-3 text-sm">
              <div className="space-y-0.5">
                <p className="font-medium">{promotion.label}</p>
                <p className="text-muted-foreground">
                  {promotion.platform} · {promotion.host} · form {promotion.fingerprint}
                </p>
                <p className="text-muted-foreground">
                  {describeSource(promotion.source)} · {promotion.successes} confirmed,{" "}
                  {promotion.failures} failed
                </p>
              </div>
              <Button
                size="sm"
                variant="outline"
                disabled={revert.isPending}
                onClick={() => revert.mutate(promotion.id)}
                aria-label={`Revert rule: ${promotion.label}`}
              >
                Revert
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
