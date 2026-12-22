-- Older databases only allow the first five usage types (a CHECK constraint SQLite cannot drop),
-- so usage moves to new tables. The old ones are left in place, unused: nothing here is destructive.
-- Rows whose account is gone are not copied, as their foreign keys would stop the migration.
CREATE TABLE IF NOT EXISTS "usage_counters" (
  "id" text PRIMARY KEY NOT NULL,
  "tenant_id" text NOT NULL REFERENCES "tenants" ("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE,
  "period" text NOT NULL,
  "action" text NOT NULL,
  "used_units" integer NOT NULL DEFAULT 0,
  "reserved_units" integer NOT NULL DEFAULT 0,
  "limit_units" integer NOT NULL,
  "created_at" text NOT NULL DEFAULT (datetime('now')),
  "updated_at" text NOT NULL DEFAULT (datetime('now'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_usage_counters_scope_action" ON "usage_counters" ("tenant_id", "user_id", "period", "action");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "usage_reservations" (
  "id" text PRIMARY KEY NOT NULL,
  "tenant_id" text NOT NULL REFERENCES "tenants" ("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE,
  "period" text NOT NULL,
  "action" text NOT NULL,
  "reserved_units" integer NOT NULL,
  "used_units" integer NOT NULL DEFAULT 0,
  "refunded_units" integer NOT NULL DEFAULT 0,
  "status" text NOT NULL DEFAULT 'reserved',
  "idempotency_key" text,
  "created_at" text NOT NULL DEFAULT (datetime('now')),
  "updated_at" text NOT NULL DEFAULT (datetime('now'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_usage_reservations_scope" ON "usage_reservations" ("tenant_id", "user_id", "period");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_usage_reservations_idempotency" ON "usage_reservations" ("tenant_id", "user_id", "period", "action", "idempotency_key");
--> statement-breakpoint
INSERT OR IGNORE INTO "usage_counters" ("id", "tenant_id", "user_id", "period", "action", "used_units", "reserved_units", "limit_units", "created_at", "updated_at")
SELECT "id", "tenant_id", "user_id", "period", "action", "used_units", "reserved_units", "limit_units", "created_at", "updated_at" FROM "hosted_usage_counters"
WHERE "tenant_id" IN (SELECT "id" FROM "tenants") AND "user_id" IN (SELECT "id" FROM "users");
--> statement-breakpoint
INSERT OR IGNORE INTO "usage_reservations" ("id", "tenant_id", "user_id", "period", "action", "reserved_units", "used_units", "refunded_units", "status", "idempotency_key", "created_at", "updated_at")
SELECT "id", "tenant_id", "user_id", "period", "action", "reserved_units", "used_units", "refunded_units", "status", "idempotency_key", "created_at", "updated_at" FROM "hosted_usage_reservations"
WHERE "tenant_id" IN (SELECT "id" FROM "tenants") AND "user_id" IN (SELECT "id" FROM "users");
