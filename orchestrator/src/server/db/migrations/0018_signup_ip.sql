ALTER TABLE "users" ADD COLUMN "signup_ip_hash" text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_users_signup_ip_hash" ON "users" ("signup_ip_hash", "created_at");
