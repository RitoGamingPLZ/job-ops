import { getTenantId, getUserId, isSystemAdmin } from "@infra/request-context";
import { getJobOpsAppConfig } from "@server/config/app-mode";
import { getSoleMember, getUserById } from "@server/repositories/users";

/**
 * On a local server, the invited account that pays for the current work: the signed-in user, or
 * for background work the only member of the workspace. Null for the operator, who is never billed.
 */
export async function billedLocalAccount(): Promise<{ tenantId: string; userId: string } | null> {
  if (getJobOpsAppConfig().appMode === "hosted" || isSystemAdmin()) return null;
  const tenantId = getTenantId();
  if (!tenantId) return null;
  const userId = getUserId();
  const user = userId ? await getUserById(userId) : await getSoleMember(tenantId);
  if (user?.isSystemAdmin) return null;
  const id = userId ?? user?.id;
  return id ? { tenantId, userId: id } : null;
}
