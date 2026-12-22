CREATE TABLE IF NOT EXISTS "billing_plans" (
  "plan" text PRIMARY KEY NOT NULL,
  "price_cents" integer NOT NULL,
  "credit_mills" integer NOT NULL,
  "stripe_price_id" text,
  "previous_price_ids" text NOT NULL DEFAULT '[]',
  "updated_at" text NOT NULL DEFAULT (datetime('now'))
);
--> statement-breakpoint
INSERT OR IGNORE INTO "billing_plans" ("plan", "price_cents", "credit_mills")
VALUES ('free', 0, 500), ('starter', 1000, 10000), ('pro', 2000, 20000);
