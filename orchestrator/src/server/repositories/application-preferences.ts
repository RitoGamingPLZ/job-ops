import { db, schema } from "@server/db";
import { getRequiredUserScope, requiredUserScopeFilter } from "@server/tenancy/private-scope";
import type { ApplicationPreferences } from "@shared/types";

const { applicationPreferences } = schema;

export function getApplicationPreferences(): ApplicationPreferences {
  const row = db
    .select()
    .from(applicationPreferences)
    .where(requiredUserScopeFilter(applicationPreferences))
    .get();
  return { alwaysReview: row?.alwaysReview ?? false };
}

export function saveApplicationPreferences(
  preferences: ApplicationPreferences,
): ApplicationPreferences {
  const { tenantId, userId } = getRequiredUserScope();
  const values = { alwaysReview: preferences.alwaysReview, updatedAt: new Date().toISOString() };
  db.insert(applicationPreferences)
    .values({ tenantId, userId, ...values })
    .onConflictDoUpdate({
      target: [applicationPreferences.tenantId, applicationPreferences.userId],
      set: values,
    })
    .run();
  return getApplicationPreferences();
}
