CREATE TABLE IF NOT EXISTS "agent_keys" (
  "id" text PRIMARY KEY NOT NULL,
  "tenant_id" text NOT NULL REFERENCES "tenants" ("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "token_hash" text NOT NULL,
  "hint" text NOT NULL,
  "client_id" text,
  "refresh_hash" text,
  "expires_at" integer,
  "last_used_at" integer,
  "created_at" integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_agent_keys_token" ON "agent_keys" ("token_hash");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_agent_keys_refresh" ON "agent_keys" ("refresh_hash");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_agent_keys_user" ON "agent_keys" ("tenant_id", "user_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "oauth_clients" (
  "id" text PRIMARY KEY NOT NULL,
  "name" text NOT NULL,
  "redirect_uris_json" text NOT NULL,
  "created_at" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "oauth_codes" (
  "code_hash" text PRIMARY KEY NOT NULL,
  "client_id" text NOT NULL REFERENCES "oauth_clients" ("id") ON DELETE CASCADE,
  "tenant_id" text NOT NULL REFERENCES "tenants" ("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE,
  "redirect_uri" text NOT NULL,
  "code_challenge" text NOT NULL,
  "expires_at" integer NOT NULL
);
