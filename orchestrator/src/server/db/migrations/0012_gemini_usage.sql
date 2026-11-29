CREATE TABLE IF NOT EXISTS "gemini_usage" (
  "id" integer PRIMARY KEY NOT NULL,
  "tenant_id" text NOT NULL REFERENCES "tenants" ("id") ON DELETE CASCADE,
  "user_id" text REFERENCES "users" ("id") ON DELETE CASCADE,
  "day" text NOT NULL,
  "model" text NOT NULL,
  "total_tokens" integer,
  "estimated_cost_nanos" integer
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_gemini_usage_scope_day" ON "gemini_usage" ("tenant_id", "user_id", "day");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_gemini_usage_day" ON "gemini_usage" ("day");
