import { db, schema } from "@server/db";
import { and, count, desc, eq, isNull, lt } from "drizzle-orm";

const { agentKeys, oauthClients, oauthCodes } = schema;

export type AgentKeyRow = typeof agentKeys.$inferSelect;
type UserScope = { tenantId: string; userId: string };

const ownedBy = (scope: UserScope) =>
  and(eq(agentKeys.tenantId, scope.tenantId), eq(agentKeys.userId, scope.userId));

export function insertAgentKey(row: typeof agentKeys.$inferInsert): void {
  db.insert(agentKeys).values(row).run();
}

export function listAgentKeys(scope: UserScope): AgentKeyRow[] {
  return db.select().from(agentKeys).where(ownedBy(scope)).orderBy(desc(agentKeys.createdAt)).all();
}

/** Keys made by hand; OAuth connections are not counted against their limit. */
export function countManualAgentKeys(scope: UserScope): number {
  return (
    db
      .select({ total: count() })
      .from(agentKeys)
      .where(and(ownedBy(scope), isNull(agentKeys.clientId)))
      .get()?.total ?? 0
  );
}

export function deleteAgentKey(scope: UserScope, id: string): boolean {
  const mine = and(ownedBy(scope), eq(agentKeys.id, id));
  if (!db.select().from(agentKeys).where(mine).get()) return false;
  db.delete(agentKeys).where(mine).run();
  return true;
}

/** One connection per app and person: connecting again replaces the old one. */
export function deleteClientKeys(scope: UserScope, clientId: string): void {
  db.delete(agentKeys)
    .where(and(ownedBy(scope), eq(agentKeys.clientId, clientId)))
    .run();
}

/** Signs every agent out of an account, as a password reset does for its browser sessions. */
export function deleteUserAgentKeys(userId: string): void {
  db.delete(agentKeys).where(eq(agentKeys.userId, userId)).run();
  // A code approved just before the reset would otherwise still buy a new connection.
  db.delete(oauthCodes).where(eq(oauthCodes.userId, userId)).run();
}

export function findAgentKeyByTokenHash(tokenHash: string): AgentKeyRow | null {
  return db.select().from(agentKeys).where(eq(agentKeys.tokenHash, tokenHash)).get() ?? null;
}

export function findAgentKeyByRefreshHash(refreshHash: string): AgentKeyRow | null {
  return db.select().from(agentKeys).where(eq(agentKeys.refreshHash, refreshHash)).get() ?? null;
}

export function updateAgentKey(id: string, update: Partial<typeof agentKeys.$inferInsert>): void {
  db.update(agentKeys).set(update).where(eq(agentKeys.id, id)).run();
}

export function insertOauthClient(row: typeof oauthClients.$inferInsert): void {
  db.insert(oauthClients).values(row).run();
}

export function getOauthClient(id: string): typeof oauthClients.$inferSelect | null {
  return db.select().from(oauthClients).where(eq(oauthClients.id, id)).get() ?? null;
}

export function countOauthClients(): number {
  return db.select({ total: count() }).from(oauthClients).get()?.total ?? 0;
}

/** Registration is open to anyone, so clients nobody ever connected are cleared out. */
export function deleteUnusedOauthClients(createdBefore: number): void {
  const used = new Set(
    db
      .select({ clientId: agentKeys.clientId })
      .from(agentKeys)
      .all()
      .map((row) => row.clientId),
  );
  const stale = db
    .select({ id: oauthClients.id })
    .from(oauthClients)
    .where(lt(oauthClients.createdAt, createdBefore))
    .all();
  for (const { id } of stale)
    if (!used.has(id)) db.delete(oauthClients).where(eq(oauthClients.id, id)).run();
}

export function insertOauthCode(row: typeof oauthCodes.$inferInsert): void {
  db.delete(oauthCodes).where(lt(oauthCodes.expiresAt, Date.now())).run();
  db.insert(oauthCodes).values(row).run();
}

/** A code works once: it is removed as it is read. */
export function takeOauthCode(codeHash: string): typeof oauthCodes.$inferSelect | null {
  const row = db.select().from(oauthCodes).where(eq(oauthCodes.codeHash, codeHash)).get();
  if (!row) return null;
  db.delete(oauthCodes).where(eq(oauthCodes.codeHash, codeHash)).run();
  return row;
}
